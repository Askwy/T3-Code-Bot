import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const sample = JSON.parse(readFileSync(new URL('../examples/host-fixture.json', import.meta.url), 'utf8'))
const marker = 'PRIVATE-HOST-BRIEF'

function noPayload(text) {
  for (const token of [sample.brief, marker, sample.snapshot.prompt, sample.final.summary,
    'delegate_task', 'PRIVATE-FILE-CONTENT']) {
    assert.ok(!text.includes(token), '不应保留任务说明、原始快照、回调正文或可执行动作')
  }
}

function checkStoredFiles(home) {
  for (const entry of readdirSync(home, { withFileTypes: true })) {
    assert.ok(entry.isFile())
    noPayload(readFileSync(path.join(home, entry.name)))
  }
}

function noAction(result) {
  assert.equal(result.action, null)
  assert.equal(result.mayDispatch, false)
  noPayload(JSON.stringify(result))
}

async function fixture(t) {
  const base = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(base, 'bot-host-cli-'))
  const original = lstatSync(dir, { bigint: true })
  t.after(() => {
    const resolved = realpathSync.native(dir)
    assert.ok(path.isAbsolute(resolved))
    assert.equal(resolved, dir)
    assert.equal(path.dirname(resolved), base)
    assert.ok(path.basename(resolved).startsWith('bot-host-cli-'))
    const now = lstatSync(resolved, { bigint: true })
    assert.ok(now.isDirectory() && now.dev === original.dev && now.ino === original.ino)
    rmSync(resolved, { recursive: true, maxRetries: 3 })
  })
  const home = path.join(dir, 'task home')
  const root = path.join(dir, '测试 工程')
  const other = path.join(dir, '测试 工程副本')
  const policyFile = path.join(dir, '主控授权.json')
  for (const project of [root, other]) {
    mkdirSync(project)
    writeFileSync(path.join(project, '成果.txt'), 'PRIVATE-FILE-CONTENT')
  }
  // Explicit allowlist: no inherited T3CODE_THREAD_ID, launcher, provider or Git environment.
  const env = {
    HOME: dir, USERPROFILE: dir, PATH: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
    T3CODE_HOME: path.join(dir, 't3'), DYNAMIC_DEV_HOME: path.join(dir, 'legacy'),
    DYNAMIC_DEV_CODEX_DIR: path.join(dir, 'codex'), CODEX_HOME: path.join(dir, 'codex'),
  }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  assert.equal(Object.hasOwn(env, 'T3CODE_THREAD_ID'), false)

  async function batch(count, args, input, error) {
    const flags = ['--permission', '--disable-warning=SecurityWarning', '--disable-warning=ExperimentalWarning',
      '--allow-fs-read=' + path.dirname(cli)]
    if (args[0] !== '-') {
      // Only init must stat every ancestor of the new home. Preview needs source access alone.
      if (args[1] === 'init') flags.push('--allow-fs-read=*')
      else flags.push('--allow-child-process', '--allow-fs-read=' + dir)
      if (args[1] !== 'recover') flags.push('--allow-fs-write=' + dir)
    }
    const body = JSON.stringify(input)
    const jobs = Array.from({ length: count }, () => {
      const child = spawn(process.execPath, [...flags, cli, 'bot', ...args], {
        env, cwd: root, windowsHide: true, timeout: 30000,
      })
      let stdout = '', stderr = '', failure
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
      child.on('error', err => { failure = err })
      child.stdin.on('error', err => { failure = err })
      const closed = new Promise(resolve => child.on('close', (code, signal) =>
        resolve({ code, signal, stdout, stderr, failure })))
      return { child, closed }
    })
    // Release stdin together. Do not let an assertion trigger cleanup while another process is writing.
    for (const { child } of jobs) child.stdin.end(body)
    const results = await Promise.all(jobs.map(job => job.closed))
    return results.map(({ code, signal, stdout, stderr, failure }) => {
      assert.ifError(failure)
      assert.equal(signal, null)
      assert.doesNotMatch(stdout + stderr, /PRIVATE-FILE-CONTENT|ERR_ACCESS_DENIED|MODULE_NOT_FOUND|SQLITE_BUSY/)
      assert.equal(code, error ? 2 : 0, stderr || stdout)
      assert.equal(error ? stdout : stderr, '')
      const result = JSON.parse(error ? stderr : stdout)
      if (error) {
        assert.equal(result.error, error)
        if (args[0] === 'host') noAction(result)
        else noPayload(stderr)
      }
      return result
    })
  }
  const call = async (...args) => (await batch(1, ...args))[0]
  const scope = (project = root, actor = 'fixture-lead') => ['--root', project, '--actor', actor]
  const host = ({ file = policyFile, project, actor } = {}) =>
    ['host', '-', '--home', home, ...(file === null ? [] : ['--policy', file]), ...scope(project, actor)]
  await call(['task', 'init', '--home', home])
  const first = await call(['task', '-', '--home', home, ...scope()], {
    v: 1, op: 'request.start', operationId: 'start',
    input: { goal: '核对虚构样例', paths: ['成果.txt'], criteria: ['复核计算'] },
  })
  const { requestId, revision, artifact } = first
  const policy = { ...sample.policy, requestId }
  writeFileSync(policyFile, JSON.stringify(policy))
  const destination = structuredClone(sample.destination)
  destination.project.workspaceRoot = root
  const dispatch = {
    snapshot: structuredClone(sample.snapshot), destination,
    message: { v: 1, op: 'host.dispatch', operationId: 'dispatch', requestId, expectedRevision: revision,
      input: { step: 'audit', attempt: 1, role: 'review', artifact, brief: sample.brief + marker } },
  }
  const recover = (project, actor, error) =>
    call(['host', 'recover', requestId, '--home', home, ...scope(project, actor)], undefined, error)
  return { call, batch, host, recover, dispatch, policy, policyFile, root, other, home, env, first }
}

test('bot host 只接受工程外的独立授权，错误主控、角色和项目均不产生预留', async t => {
  const { call, host, recover, dispatch, policy, policyFile, root, other, first } = await fixture(t)
  const inside = path.join(root, '工程内授权.json')
  const unbound = policyFile + '.unbound'
  writeFileSync(inside, JSON.stringify(policy))
  writeFileSync(unbound, JSON.stringify(sample.policy))
  await call(host({ file: null }), dispatch, 'INVALID_ARGUMENT')
  await call(host({ file: inside }), dispatch, 'POLICY_PATH')
  await call(host({ file: unbound }), dispatch, 'HOST_SCOPE')
  await call(host(), { ...dispatch, policy }, 'INVALID_REQUEST')
  await call(host({ actor: 'viewer' }), dispatch, 'HOST_SCOPE')
  await call(host({ project: other }), dispatch, 'REQUEST_NOT_FOUND')
  await recover(root, 'viewer', 'NOT_OWNER')
  await recover(other, 'fixture-lead', 'REQUEST_NOT_FOUND')
  const badRole = structuredClone(dispatch)
  badRole.message.input.role = 'lead'
  await call(host(), badRole, 'INVALID_INPUT')
  const wrongProject = structuredClone(dispatch)
  wrongProject.destination.project.id = 'another-project'
  await call(host(), wrongProject, 'PROJECT_MISMATCH')
  const wrongRoot = structuredClone(dispatch)
  wrongRoot.destination.project.workspaceRoot = other
  await call(host(), wrongRoot, 'WORKSPACE_MISMATCH')
  const current = await recover()
  noAction(current)
  assert.equal(current.revision, first.revision)
  assert.deepEqual(current.attempts, [])
})

test('偏好只影响新派工，撤销授权不能被偏好恢复，提交后改选也不会重复授权', async t => {
  const { call, host, home, dispatch, policy, policyFile, first, recover } = await fixture(t)
  delete dispatch.snapshot.prompt
  const selected = [...host(), '--prefs', home]
  const choose = target => call(['use', 'review', target, '--prefs', home, '--save', '--t3', '--json'], dispatch.snapshot)
  await call(selected, dispatch, 'PREFERENCE_NOT_FOUND')
  await choose('iris-b/audit-1')
  writeFileSync(policyFile, JSON.stringify({ ...policy, approvedModels: policy.approvedModels.slice(0, 1) }))
  await call(selected, dispatch, 'MODEL_NOT_APPROVED')
  writeFileSync(policyFile, JSON.stringify(policy))
  const restricted = structuredClone(dispatch)
  restricted.snapshot.capabilities.features.appOwnedSubagents = false
  await call(selected, restricted, 'DELEGATION_UNAVAILABLE')
  const before = await recover()
  assert.equal(before.revision, first.revision)
  assert.deepEqual(before.attempts, [])
  const original = await call(selected, dispatch)
  assert.equal(original.mayDispatch, true)
  assert.deepEqual(original.attempt.requested, sample.snapshot.selected)
  await choose('studio/guide-1')
  const again = await call(selected, dispatch)
  noAction(again)
  assert.deepEqual(again.attempt.requested, original.attempt.requested)
  assert.equal((await recover()).attempts.length, 1)
  await choose('reset')
  noAction(await call(selected, dispatch))
})

test('六进程重放 host.dispatch 仅返回一次动作，绑定模拟回执后恢复只读取原执行', async t => {
  const { batch, call, host, recover, dispatch, first, home, root } = await fixture(t)
  const results = await batch(6, host(), dispatch)
  checkStoredFiles(home)
  const grants = results.filter(r => r.action !== null)
  assert.equal(grants.length, 1)
  const [grant] = grants
  assert.equal(grant.mayDispatch, true)
  assert.equal(grant.reused, false)
  assert.equal(grant.next, 'dispatch')
  assert.equal(grant.revision, first.revision + 1)
  // Inspect the action as data only. Never invoke its method or run its task.
  assert.equal(grant.action.method, 'delegate_task')
  assert.equal(grant.action.args.role, 'review')
  assert.ok(grant.clientRequestId && grant.attempt.id)
  assert.equal(grant.action.args.clientRequestId, grant.clientRequestId)
  assert.ok(grant.action.args.task.includes(dispatch.message.input.brief))
  assert.deepEqual(grant.attempt.requested, sample.snapshot.selected)
  for (const r of results) {
    assert.equal(r.op, 'host.dispatch')
    assert.equal(r.requestId, first.requestId)
    assert.equal(r.operationId, dispatch.message.operationId)
    assert.equal(r.attempt.id, grant.attempt.id)
    assert.equal(r.clientRequestId, grant.clientRequestId)
    assert.equal(r.revision, grant.revision)
    if (r === grant) continue
    noAction(r)
    assert.equal(r.reused, true)
    assert.equal(r.next, 'recover')
  }
  const changed = structuredClone(dispatch)
  changed.message.input.brief += '已修改'
  await call(host(), changed, 'OPERATION_CONFLICT')
  const reserved = await recover()
  noAction(reserved)
  assert.equal(reserved.attempts.length, 1)
  assert.equal(reserved.attempts[0].next, 'verify_effect')

  const bind = {
    message: { v: 1, op: 'host.bind', requestId: first.requestId, operationId: 'callback',
      expectedRevision: grant.revision, input: { dispatchId: grant.operationId, clientRequestId: grant.clientRequestId } },
    receipt: sample.receipt,
  }
  const unrelated = structuredClone(bind)
  unrelated.message.input.clientRequestId = 'unrelated-callback'
  await call(host(), unrelated, 'RECEIPT_UNBOUND')
  assert.deepEqual(await recover(), reserved)
  const bound = await call(host(), bind)
  noAction(bound)
  assert.equal(bound.attempt.state, 'running')
  const current = await recover()
  noAction(current)
  assert.equal(current.revision, bound.revision)
  assert.equal(current.attempts.length, 1)
  const [attempt] = current.attempts
  assert.equal(attempt.attemptId, grant.attempt.id)
  assert.equal(attempt.clientRequestId, grant.clientRequestId)
  assert.equal(attempt.taskId, sample.receipt.taskId)
  assert.equal(attempt.workerId, sample.receipt.childThreadId)
  assert.equal(attempt.hostRunId, sample.receipt.childRunId)
  assert.equal(attempt.mayDispatch, false)
  assert.ok(attempt.action == null)
  assert.equal(attempt.next, 'wait')
  noAction(await call(host(), bind))
  noAction(await call(host(), dispatch))
  assert.deepEqual(await recover(), current)

  const done = await call(host(), {
    message: { v: 1, op: 'host.observe', requestId: first.requestId, operationId: 'observe',
      expectedRevision: bound.revision, input: { dispatchId: grant.operationId } },
    receipt: sample.final,
  })
  noAction(done)
  const settled = await recover()
  noAction(settled)
  assert.equal(settled.attempts[0].state, 'succeeded')
  assert.equal(settled.attempts[0].next, 'settled')

  const db = new DatabaseSync(path.join(home, 'state.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare("SELECT fingerprint,receipt FROM bot_operations WHERE operation='host.dispatch'").all()
    assert.equal(rows.length, 1)
    assert.match(rows[0].fingerprint, /^[0-9a-f]{64}$/)
    const stored = JSON.parse(rows[0].receipt)
    assert.equal(stored.mayDispatch, false)
    assert.equal(stored.attempt.id, grant.attempt.id)
    assert.ok(!stored.action)
  } finally { db.close() }
  checkStoredFiles(home)
  assert.equal(readFileSync(path.join(root, '成果.txt'), 'utf8'), 'PRIVATE-FILE-CONTENT')
})

test('旧版 bot - 仍只做预览，不能通过预览入口提交宿主操作', async t => {
  const { call, dispatch, recover, env } = await fixture(t)
  const before = await recover()
  const demo = JSON.parse(readFileSync(new URL('../examples/demo.json', import.meta.url), 'utf8'))
  const preview = await call(['-'], demo)
  assert.equal(preview.op, 'policy.resolve')
  assert.equal(preview.preview, true)
  assert.equal(preview.executed, false)
  assert.ok(!Object.hasOwn(preview, 'action'))
  await call(['-'], dispatch, 'INVALID_PREVIEW')
  assert.deepEqual(await recover(), before)
  for (const folder of [env.T3CODE_HOME, env.DYNAMIC_DEV_HOME, env.CODEX_HOME]) assert.equal(existsSync(folder), false)
})
