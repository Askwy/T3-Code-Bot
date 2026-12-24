import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { installTaskSchema, openTaskHome } from '../src/task-store.mjs'
import { identify } from '../src/projects.mjs'
import { status } from '../src/queue.mjs'
import { runTask } from '../src/tasks.mjs'

const checked = '已检查工作目录、宿主和相关进程'
const cancel = { stopped: true, reason: '测试完成，保留原文件' }

function command(request, op, operationId, input) {
  return { v: 1, op, operationId, requestId: request.requestId, expectedRevision: request.revision, input }
}

async function fixture(t) {
  const base = realpathSync.native(tmpdir())
  const temp = mkdtempSync(path.join(base, 'bot-task-recovery-'))
  let db
  t.after(() => {
    if (db?.isOpen) db.close()
    const resolved = realpathSync.native(temp)
    assert.equal(resolved, temp)
    assert.equal(path.dirname(resolved), base)
    assert.ok(path.basename(resolved).startsWith('bot-task-recovery-'))
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = path.join(temp, '用户工程')
  const home = path.join(temp, 'bot home')
  mkdirSync(root)
  const file = path.join(root, 'sample.txt')
  writeFileSync(file, 'local changes\n')
  const init = await prepareTaskHome(home, { install: installTaskSchema })
  assert.equal(init.schema, 4)
  db = openTaskHome(home)
  const project = identify(db, { root, identity: null, repository: null }).tag
  const ctx = { project, owner: 'lead', userId: 'user', root }
  const send = (message, as = ctx) => runTask(db, as, message)
  const read = ({ requestId }, as, op = 'request.status') => send({ v: 1, op, requestId }, as)
  const start = operationId => send({
    v: 1, op: 'request.start', operationId,
    input: { goal: operationId, paths: ['sample.txt'], criteria: ['check'] },
  })
  const reopen = () => {
    if (db.isOpen) db.close()
    db = openTaskHome(home)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  }
  const queued = ({ requestId }) => status(db, project, ctx.owner, requestId)
  const close = () => db.close()
  return { temp, ctx, file, home, send, start, read, reopen, queued, close }
}

// Lose the reply *after* runTask committed, without exercising a provider or
// asking the child process to close SQLite gracefully. Only the DB survives.
function dropReceipt(f, message) {
  f.close()
  const script = `
    import { readFileSync } from 'node:fs'
    import { openTaskHome } from './src/task-store.mjs'
    import { runTask } from './src/tasks.mjs'
    const { home, ctx, message } = JSON.parse(readFileSync(0, 'utf8'))
    const reply = runTask(openTaskHome(home), ctx, message)
    process.exit(reply.mayDispatch && !reply.reused ? 77 : 78)
  `
  const child = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=src', '--allow-fs-read=' + f.temp, '--allow-fs-write=' + f.home,
    '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script,
  ], {
    cwd: new URL('../', import.meta.url), windowsHide: true, encoding: 'utf8', timeout: 15000,
    input: JSON.stringify({ home: f.home, ctx: f.ctx, message }),
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  })
  assert.ifError(child.error)
  assert.equal(child.status, 77, child.stderr)
  assert.equal(child.stdout, '')
  f.reopen()
}

test('B04 · 提交后丢失回执，重启时仅核实原执行，不重复派工或应用迟到回执', async t => {
  const f = await fixture(t)
  const first = f.start('build')
  const plan = { step: 'edit', attempt: 1, role: 'implement', artifact: first.artifact }
  const reserve = command(first, 'attempt.reserve', 'send', plan)
  dropReceipt(f, reserve)
  const pending = f.read(first)
  assert.equal(pending.revision, first.revision + 1)
  assert.equal(pending.attempts.length, 1)
  const attemptId = pending.attempts[0].id
  assert.deepEqual(pending.recovery, [
    { attemptId, step: 'edit', state: 'reserved', next: 'verify_effect', mayDispatch: false },
  ])
  for (const message of [reserve, command(pending, 'attempt.reserve', 'another-key', plan)]) {
    const replay = f.send(message)
    assert.equal(replay.mayDispatch, false)
    assert.equal(replay.reused, true)
    assert.equal(replay.attempt.id, attemptId)
    assert.equal(replay.revision, pending.revision)
  }
  assert.throws(() => f.send({ ...reserve, input: { ...plan, step: 'other' } }), { code: 'OPERATION_CONFLICT' })
  const unknown = f.send(command(pending, 'attempt.record', 'lost', { attemptId, state: 'unknown' }))
  f.reopen()
  const replay = f.send(reserve)
  assert.equal(replay.appliedRevision, pending.revision)
  assert.equal(replay.revision, unknown.revision)
  assert.equal(replay.mayDispatch, false)
  assert.equal(f.read(first).recovery[0].state, 'unknown')
  const second = { ...plan, attempt: 2 }
  const receipt = { attemptId, state: 'succeeded', workerId: 'actual' }
  assert.throws(() => f.send(command(unknown, 'attempt.reserve', 'retry', second)), { code: 'EFFECT_UNKNOWN' })
  assert.throws(() => f.send(command(unknown, 'request.cancel', 'stop', cancel)), { code: 'EFFECT_UNKNOWN' })
  assert.throws(() => f.send(command(unknown, 'attempt.record', 'verify', receipt)), { code: 'ATTEMPT_CHECK_REQUIRED' })
  assert.equal(f.read(first).revision, unknown.revision)
  const verified = f.send(command(unknown, 'attempt.record', 'verify', { ...receipt, checked }))
  assert.equal(verified.revision, unknown.revision + 1)
  const retry = f.send(command(verified, 'attempt.reserve', 'retry', second))
  assert.equal(retry.mayDispatch, true)
  assert.notEqual(retry.attempt.id, attemptId)
  assert.throws(() => f.send(command(retry, 'attempt.record', 'late',
    { attemptId, state: 'failed', checked })), { code: 'ATTEMPT_CLOSED' })
  f.reopen()
  const now = f.read(first)
  assert.deepEqual(now.attempts.map(a => a.state), ['succeeded', 'reserved'])
  assert.equal(now.revision, retry.revision)
  assert.equal(now.recovery[0].attemptId, retry.attempt.id)
  assert.equal(f.send(reserve).mayDispatch, false)
})

// A real writer holds an untracked fixture file open until the test closes its
// stdin. The child can only write this newly created file, not the DB or source.
async function withWriter(f, check) {
  const output = path.join(f.ctx.root, 'worker.txt')
  const script = `
    import { openSync, writeSync, closeSync } from 'node:fs'
    const fd = openSync(process.argv[1], 'wx')
    writeSync(fd, 'started')
    process.stdin.once('end', () => { writeSync(fd, ' stopped'); closeSync(fd) })
    process.stdin.resume()
    process.stdout.write('+')
  `
  const child = spawn(process.execPath, [
    '--permission', '--allow-fs-write=' + output, '--input-type=module', '-e', script, output,
  ], {
    cwd: f.ctx.root, windowsHide: true, timeout: 15000,
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  })
  let errors = ''
  child.stderr.on('data', chunk => { errors += chunk })
  const closed = once(child, 'close')
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), closed])
    assert.equal(ready?.toString(), '+', errors)
    const result = check('local-' + child.pid)
    assert.equal(child.exitCode, null)
    return result
  } finally {
    child.stdin.end()
    assert.deepEqual(await closed, [0, null], errors)
    assert.equal(readFileSync(output, 'utf8'), 'started stopped')
  }
}

test('B05 · 停止一个写入者仍不能释放其他步骤，全部停稳后取消并按顺序授予', async t => {
  const f = await fixture(t)
  const first = f.start('one')
  const second = f.start('two')
  const third = f.start('three')
  assert.equal(second.state, 'queued')
  assert.equal(f.read(third).ahead, 2)
  const reserve = { step: 'edit', attempt: 1, artifact: first.artifact }
  const message = command(first, 'attempt.reserve', 'edit', reserve)
  const edit = f.send(message)
  const tests = await withWriter(f, workerId => {
    const open = f.send(command(edit, 'attempt.record', 'running', {
      attemptId: edit.attempt.id, state: 'running', workerId,
    }))
    const pending = f.send(command(open, 'attempt.reserve', 'test', { ...reserve, step: 'test' }))
    f.reopen()
    assert.deepEqual(f.read(first).recovery.map(a => a.next), ['verify_worker', 'verify_effect'])
    const delivery = f.read(first, f.ctx, 'delivery.check').delivery
    assert.equal(delivery.ready, false)
    assert.equal(delivery.blockers.filter(b => b.code === 'ATTEMPT_PENDING').length, 2)
    const finish = { stopped: true, result: '完成', artifact: first.artifact }
    assert.throws(() => f.send(command(pending, 'request.finish', 'finish', finish)), { code: 'ATTEMPT_PENDING' })
    assert.throws(() => f.send(command(pending, 'request.cancel', 'cancel', cancel)), { code: 'ATTEMPT_PENDING' })
    assert.throws(() => f.send(command(second, 'attempt.reserve', 'blocked', reserve)), { code: 'NOT_ACTIVE' })
    assert.equal(f.queued(second).ahead, 1)
    return pending
  })
  assert.throws(() => f.send(command(tests, 'request.cancel', 'cancel', cancel)), { code: 'ATTEMPT_PENDING' })
  const stop = f.send(command(tests, 'attempt.record', 'stopped', {
    attemptId: edit.attempt.id, state: 'stopped', checked,
  }))
  assert.throws(() => f.send(command(stop, 'request.cancel', 'cancel', cancel)), { code: 'ATTEMPT_PENDING' })
  assert.equal(f.queued(second).ahead, 1)
  const done = f.send(command(stop, 'attempt.record', 'never-sent', {
    attemptId: tests.attempt.id, state: 'not_sent', checked,
  }))
  assert.equal(f.queued(second).state, 'queued')
  const cancelled = f.send(command(done, 'request.cancel', 'cancel', cancel))
  assert.equal(cancelled.state, 'cancelled')
  f.reopen()
  assert.equal(f.send(message).mayDispatch, false)
  assert.equal(f.read(first).state, 'cancelled')
  const active = f.read(second)
  assert.equal(active.state, 'active')
  assert.equal(active.revision, second.revision + 1)
  assert.equal(f.read(third).ahead, 1)
  assert.throws(() => f.send(command(second, 'request.cancel', 'stale', cancel)), { code: 'REVISION_CONFLICT' })
  f.send(command(active, 'request.cancel', 'next', cancel))
  assert.equal(f.read(third).state, 'active')
  assert.equal(readFileSync(f.file, 'utf8'), 'local changes\n')
})

test('B06 · 已登记写入者的主控移交保留现场，旧会话不能改写或重放', async t => {
  const f = await fixture(t)
  const first = f.start('handoff')
  const progress = { done: ['已定位'], pending: ['回归验证'], locations: ['sample.txt'], next: '核验任务' }
  const checkpoint = f.send(command(first, 'request.checkpoint', 'progress', progress))
  const plan = { step: 'edit', attempt: 1, artifact: first.artifact }
  const reserve = command(checkpoint, 'attempt.reserve', 'send', plan)
  const edit = f.send(reserve)
  const attemptId = edit.attempt.id
  const running = f.send(command(edit, 'attempt.record', 'running', { attemptId, state: 'running', workerId: 'writer' }))
  const takeover = command(running, 'request.takeover', 'handoff-1', { stopped: true, checked })
  const next = { ...f.ctx, owner: 'next', previousOwner: f.ctx.owner, previousState: 'inactive' }
  assert.throws(() => f.send(takeover, { ...next, previousOwner: 'wrong' }), { code: 'OWNER_UNVERIFIED' })
  assert.throws(() => f.send(takeover, { ...next, previousState: 'unknown' }), { code: 'OWNER_UNVERIFIED' })
  for (const previousState of ['running', 'unexpected-state']) {
    const confirmed = { ...takeover, input: { ...takeover.input, confirmedByUser: true } }
    assert.throws(() => f.send(confirmed, { ...next, previousState }), { code: 'OWNER_UNVERIFIED' })
    assert.equal(f.read(first).revision, running.revision)
  }
  assert.throws(() => f.send({ ...takeover, expectedRevision: edit.revision }, next), { code: 'REVISION_CONFLICT' })
  const moved = f.send(takeover, next)
  assert.equal(moved.mine, true)
  assert.equal(moved.revision, running.revision + 1)
  f.reopen()
  assert.equal(f.queued(first).owner, next.owner)
  assert.equal(f.read(first).mine, false)
  assert.equal(f.read(first, next).mine, true)
  assert.deepEqual(f.read(first, next).progress, progress)
  assert.throws(() => f.send(reserve), { code: 'NOT_OWNER' })
  assert.throws(() => f.send(command(moved, 'request.cancel', 'old', cancel)), { code: 'NOT_OWNER' })
  assert.throws(() => f.read(first, { ...next, userId: 'another' }), { code: 'REQUEST_NOT_FOUND' })
  assert.throws(() => f.send(command(moved, 'attempt.record', 'adopt',
    { attemptId, state: 'succeeded', checked }), next), { code: 'ATTEMPT_OWNER_CHANGED' })
  assert.throws(() => f.send(command(moved, 'request.cancel', 'cancel', cancel), next), { code: 'ATTEMPT_PENDING' })
  const stop = f.send(command(moved, 'attempt.record', 'stopped', { attemptId, state: 'stopped', checked }), next)
  assert.equal(stop.attempt.owner, f.ctx.owner)
  const retry = f.send(command(stop, 'attempt.reserve', 'retry', { ...plan, attempt: 2 }), next)
  assert.equal(retry.mayDispatch, true)
  assert.equal(retry.attempt.owner, next.owner)
})
