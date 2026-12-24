import assert from 'node:assert/strict'
import {
  constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { backup } from 'node:sqlite'
import test from 'node:test'
import { board } from '../src/board.mjs'
import { recoverHost, runHost } from '../src/host.mjs'
import { learn, lesson } from '../src/memory.mjs'
import { identify } from '../src/projects.mjs'
import { change, start } from '../src/queue.mjs'
import { openStore } from '../src/store.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { installTaskSchema, openTaskHome } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'

const sample = JSON.parse(readFileSync(new URL('../examples/host-fixture.json', import.meta.url), 'utf8'))
const criterion = '保留用户草稿'
const draft = '用户尚未提交的第一行\r\n第二行'
const files = home => readdirSync(home).sort().map(name => [name, readFileSync(path.join(home, name))])

async function baseline(t) {
  const parent = realpathSync.native(tmpdir())
  const base = mkdtempSync(path.join(parent, 'bot-pilot-'))
  const initial = lstatSync(base, { bigint: true })
  t.after(() => {
    const real = realpathSync.native(base)
    assert.equal(real, base)
    assert.equal(path.dirname(real), parent)
    const current = lstatSync(base, { bigint: true })
    assert.ok(current.isDirectory() && !current.isSymbolicLink())
    assert.equal(current.dev, initial.dev)
    assert.equal(current.ino, initial.ino)
    rmSync(real, { recursive: true, maxRetries: 3 })
  })

  const root = path.join(base, '试点工程')
  const from = path.join(base, 'v3')
  const home = path.join(base, 'v4')
  const saved = path.join(base, 'before.sqlite')
  const file = path.join(root, 'draft.txt')
  mkdirSync(root)
  writeFileSync(file, draft)
  const old = { base, root, from, home, saved, file }
  {
    using db = openStore(from)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
    const project = identify(db, { root, identity: null, repository: null }).tag
    const first = start(db, project, 'old', { goal: '复核草稿' }, [root])
    change(db, project, 'old', first.id, 'hold', { reason: '是否保留两行？' })
    const next = start(db, project, 'old', { goal: '检查换行' }, [root])
    assert.equal(next.state, 'queued')
    const item = learn(db, project, { title: '保留草稿', tags: ['回退'], conditions: '升级',
      practice: '另存一致性备份', evidence: '核对原文', source: first.id })
    Object.assign(old, { project, first: first.id, next: next.id, view: board(db, { root }).data,
      memory: lesson(db, project, item.id) })
    await backup(db, saved)
  }
  const original = files(from)
  old.unchanged = () => {
    assert.deepEqual(files(from), original)
    assert.equal(readFileSync(file, 'utf8'), draft)
  }
  return old
}

test('B10 · 建表后故障且尚未切换，另址恢复一致性备份并继续原队列', async t => {
  const old = await baseline(t)
  const { base, from, home, saved, root, project, first, next } = old
  let installed = false
  await assert.rejects(prepareTaskHome(home, { from, install(db) {
    installTaskSchema(db)
    installed = true
    throw new Error('模拟发布前中断')
  } }), { code: 'TASK_INSTALL_FAILED' })
  assert.ok(installed)
  assert.equal(existsSync(home), false)
  old.unchanged()

  const restored = path.join(base, 'restored')
  mkdirSync(restored)
  copyFileSync(saved, path.join(restored, 'state.sqlite'), constants.COPYFILE_EXCL)
  using db = openStore(restored)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.deepEqual(board(db, { root }).data, old.view)
  assert.deepEqual(lesson(db, project, old.memory.id), old.memory)
  change(db, project, 'old', first, 'resume', { checked: '确认保留两行' })
  change(db, project, 'old', first, 'finish', { stopped: true, result: '保留原文', verified: [criterion] })
  const tasks = board(db, { root }).data.tasks
  assert.equal(tasks.find(row => row.id === next).state, 'active')
  old.unchanged()
})

async function pilot(t) {
  const old = await baseline(t)
  const { from, home, project, root, first, next } = old
  const report = await prepareTaskHome(home, { from, install: installTaskSchema })
  assert.equal(report.schema, 4)
  assert.equal(report.migrated, true)
  assert.equal(report.counts.requests, 2)
  assert.equal(report.counts.lessons, 1)
  old.unchanged()
  using db = openTaskHome(home)
  change(db, project, 'old', first, 'resume', { checked: '确认保留两行' })
  for (const id of [first, next]) {
    change(db, project, 'old', id, 'finish', { stopped: true, result: '已核对原文与换行', verified: [criterion] })
  }
  const ctx = { project, root, owner: sample.policy.controllerId, userId: 'pilot-user' }
  const job = runTask(db, ctx, { v: 1, op: 'request.start', operationId: 'pilot-start',
    input: { goal: '试点后核对草稿', paths: ['draft.txt'], criteria: [criterion] } })
  assert.equal(job.state, 'active')
  const { requestId, artifact } = job
  const read = (db, op = 'request.status') => runTask(db, ctx, { v: 1, op, requestId })
  const message = (op, operationId, expectedRevision, input) =>
    ({ v: 1, op, requestId, operationId, expectedRevision, input })
  return { ...old, ctx, job, requestId, artifact, read, message }
}

test('停用选型后只核实原操作，不重派、不提前释放，手工结清仍写入同一份记录', async t => {
  const { home, root, ctx, requestId, artifact, job, read, message, unchanged } = await pilot(t)
  const { policy, snapshot, destination, brief } = structuredClone(sample)
  policy.requestId = requestId
  destination.project.workspaceRoot = root
  const dispatchId = 'review'
  const input = { step: 'review', role: 'review', attempt: 1, artifact, brief }
  let ticket
  {
    using db = openTaskHome(home)
    // 只取本地预留，绝不执行返回的动作。
    ticket = runHost(db, ctx, policy, { snapshot, destination,
      message: message('host.dispatch', dispatchId, job.revision, input) })
    assert.equal(ticket.mayDispatch, true)
    runHost(db, ctx, policy, { message: message('host.lost', 'lost', ticket.revision, { dispatchId }) })
  }

  const manual = { ...policy, approvedModels: [], allowSwitch: false }
  using db = openTaskHome(home)
  const status = read(db)
  const recovery = recoverHost(db, ctx, requestId)
  assert.equal(recovery.action, null)
  assert.equal(recovery.mayDispatch, false)
  assert.equal(recovery.attempts.length, 1)
  assert.equal(recovery.attempts[0].clientRequestId, ticket.clientRequestId)
  assert.equal(recovery.attempts[0].next, 'verify_effect')
  assert.equal(status.attempts[0].state, 'unknown')
  assert.throws(() => runTask(db, ctx, message('request.cancel', 'early', status.revision,
    { stopped: true, reason: '停用选型' })), { code: 'EFFECT_UNKNOWN' })
  const resolve = fields => runHost(db, ctx, manual,
    { message: message('host.resolve', 'resolve', status.revision, { dispatchId, ...fields }) })
  assert.throws(() => resolve({ state: 'not_sent' }), { code: 'INVALID_ATTEMPT', message: /核实依据/ })
  assert.throws(() => resolve({ state: 'succeeded', checked: '未经核实' }), { code: 'INVALID_RESOLUTION' })
  const checked = '核对本地演练，预留后从未调用宿主'
  const result = resolve({ state: 'not_sent', checked })
  assert.equal(result.action, null)
  assert.equal(result.attempt.id, ticket.attempt.id)
  assert.equal(result.attempt.state, 'not_sent')
  assert.equal(read(db).attempts[0].checked, checked)
  assert.equal(recoverHost(db, ctx, requestId).attempts[0].next, 'settled')
  for (const [op, args] of [['host.dispatch', { ...input, attempt: 2 }], ['host.switch', { target: snapshot.selected }]]) {
    assert.throws(() => runHost(db, ctx, manual, { snapshot, destination,
      message: message(op, op, result.revision, args) }), { code: 'APPROVAL_REQUIRED' })
  }
  const checkpoint = runTask(db, ctx, message('request.checkpoint', 'manual', result.revision,
    { done: [checked], pending: [criterion], locations: ['draft.txt'], next: '人工核对原文' }))
  assert.equal(checkpoint.state, 'active')
  assert.equal(read(db).progress.next, '人工核对原文')
  assert.equal(read(db, 'delivery.check').delivery.ready, false)
  unchanged()
})

test('已有新问题时保护两库，按原问题和当前证据在版本 4 手工交付', async t => {
  const { base, home, from, root, ctx, job, file, view, requestId, artifact, read, message, unchanged } = await pilot(t)
  let waiting
  {
    using db = openTaskHome(home)
    waiting = runTask(db, ctx, message('decision.open', 'ask', job.revision,
      { question: '保留当前草稿吗？', choices: ['保留', '另存'], artifact }))
  }
  const current = files(home)
  const unused = path.join(base, 'invalid-copy')
  const migrate = (source, target) => prepareTaskHome(target, { from: source, install: installTaskSchema })
  await assert.rejects(migrate(from, from), { code: 'TASK_HOME_INSIDE_SOURCE' })
  await assert.rejects(migrate(home, from), { code: 'TASK_HOME_EXISTS' })
  await assert.rejects(migrate(from, home), { code: 'TASK_HOME_EXISTS' })
  await assert.rejects(migrate(home, unused), { code: 'TASK_SOURCE_VERSION' })
  assert.equal(existsSync(unused), false)
  assert.deepEqual(files(home), current)
  unchanged()

  using db = openTaskHome(home)
  const pending = read(db)
  assert.equal(pending.state, 'waiting')
  assert.deepEqual(pending.decisions, [waiting.decision])
  assert.throws(() => change(db, ctx.project, ctx.owner, requestId, 'resume', { checked: '手工继续' }), /bot task/)
  const finish = revision => runTask(db, ctx, message('request.finish', 'done', revision,
    { artifact, stopped: true, result: '已保留草稿' }))
  assert.throws(() => finish(pending.revision), { code: 'DECISION_PENDING' })
  const answered = runTask(db, ctx, message('decision.answer', 'answer', pending.revision,
    { decisionId: waiting.decision.id, answer: '保留' }))
  assert.throws(() => finish(answered.revision), { code: 'DELIVERY_BLOCKED' })
  assert.equal(readFileSync(file, 'utf8'), draft)
  const proof = runTask(db, ctx, message('evidence.add', 'proof', answered.revision,
    { artifact, criterion, kind: 'tool', command: 'assert.equal(readFileSync(file, "utf8"), draft)',
      exitCode: 0, location: 'test/pilot-rollback.test.mjs', summary: '两行及换行均与原文一致' }))
  assert.equal(read(db, 'delivery.check').delivery.ready, true)
  assert.equal(finish(proof.revision).state, 'completed')
  const done = read(db)
  assert.equal(done.decisions[0].answer, '保留')
  assert.deepEqual(done.outcome.evidenceIds, [proof.evidence.id])
  const after = board(db, { root }).data.tasks
  // 旧快照会把两项已办工作重新排入队列，还会漏掉这次交付。
  assert.deepEqual(view.tasks.map(row => row.state), ['waiting', 'queued'])
  assert.deepEqual(after.map(row => row.id).sort(), [...view.tasks.map(row => row.id), requestId].sort())
  assert.ok(after.every(row => row.state === 'completed'))
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4)
  unchanged()
})
