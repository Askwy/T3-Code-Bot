import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const request = {
  v: 1, op: 'request.start', operationId: 'start-1',
  input: { goal: '检查中文任务', paths: ['成果.txt'], criteria: ['内容一致'] },
}

function fixture(t) {
  const base = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(base, 'bot-task-cli-'))
  t.after(() => {
    const resolved = realpathSync.native(dir)
    assert.equal(resolved, dir)
    assert.equal(path.dirname(resolved), base)
    assert.ok(path.basename(resolved).startsWith('bot-task-cli-'))
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 })
  })
  const home = path.join(dir, 'task home')
  const root = path.join(dir, '工程 甲')
  const other = path.join(dir, '工程 甲副本')
  for (const folder of [root, other]) {
    mkdirSync(folder)
    writeFileSync(path.join(folder, '成果.txt'), 'PRIVATE-CONTENT')
  }
  // No inherited T3 thread ID, provider environment, Git, or real data home.
  const env = {
    HOME: dir, USERPROFILE: dir, PATH: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
    T3CODE_HOME: path.join(dir, 't3'), DYNAMIC_DEV_HOME: path.join(dir, 'legacy'),
    DYNAMIC_DEV_CODEX_DIR: path.join(dir, 'codex'),
  }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot

  function call(args, { input, error, write = false } = {}) {
    const flags = ['--permission', '--allow-fs-read=*', '--allow-child-process', '--disable-warning=SecurityWarning']
    if (write) flags.push('--allow-fs-write=' + dir)
    const r = spawnSync(process.execPath, [...flags, cli, 'bot', 'task', ...args], {
      cwd: root, env, input: typeof input === 'string' ? input : JSON.stringify(input),
      windowsHide: true, encoding: 'utf8', timeout: 15000,
    })
    assert.ifError(r.error)
    assert.equal(r.signal, null)
    assert.doesNotMatch(r.stdout + r.stderr, /PRIVATE-CONTENT|PRIVATE-INVALID|ERR_ACCESS_DENIED|MODULE_NOT_FOUND/)
    assert.equal(r.status, error ? 2 : 0, r.stderr || r.stdout)
    if (!error) {
      assert.equal(r.stderr, '')
      return r.stdout.trimEnd()
    }
    assert.equal(r.stdout, '')
    const data = JSON.parse(r.stderr)
    assert.equal(data.error, error)
    assert.match(data.message, /\p{Script=Han}/u)
    return data
  }
  const scope = (folder = root, actor = 'lead') => ['--home', home, '--root', folder, '--actor', actor]
  const init = () => JSON.parse(call(['init', '--home', home], { write: true }))
  const send = input => JSON.parse(call(['-', ...scope()], { input, write: true }))
  const query = (...args) => JSON.parse(call([...args, ...scope(), '--json']))
  return { home, other, env, scope, init, send, query, call }
}

test('任务命令必须指定独立目录，不隐式建库，错误只写一份 JSON 到 stderr', t => {
  const { home, env, call, init } = fixture(t)
  for (const args of [['init'], ['list'], ['status', 'x'], ['check', 'x'], ['-', '--actor', 'lead']]) {
    call(args, { input: request, error: 'HOME_REQUIRED' })
  }
  assert.equal(existsSync(home), false)
  for (const name of ['DYNAMIC_DEV_HOME', 'T3CODE_HOME', 'DYNAMIC_DEV_CODEX_DIR']) {
    assert.equal(existsSync(env[name]), false)
  }
  const created = init()
  assert.equal(created.op, 'task.init')
  assert.equal(created.schema, 4)
  assert.equal(created.migrated, false)
  call(['init', '--home', home], { write: true, error: 'TASK_HOME_EXISTS' })
  call(['list', '--home', home], { error: 'INVALID_REQUEST' })
  call(['status', '--home', home], { error: 'INVALID_ARGUMENT' })
  call(['-', '--home', home, '--actor', 'lead'], { input: '{"PRIVATE-INVALID":', error: 'INVALID_TASK' })
})

test('list/status/check 中文与 JSON 同步反映预留、待核实与交付条件，不改变修订号', t => {
  const { call, scope, init, send, query } = fixture(t)
  init()
  assert.match(call(['list', ...scope()]), /当前项目没有登记的任务/)
  const start = send(request)
  const id = start.requestId
  const reserve = send({
    v: 1, op: 'attempt.reserve', requestId: id, operationId: 'reserve', expectedRevision: start.revision,
    input: { step: '验证', attempt: 1, artifact: start.artifact },
  })
  assert.equal(reserve.mayDispatch, true)
  const list = query('list')
  assert.equal(list.op, 'request.list')
  assert.equal(list.tasks.length, 1)
  assert.equal(list.tasks[0].requestId, id)
  assert.equal(list.tasks[0].openAttempts, 1)
  assert.equal(list.tasks[0].mine, true)
  assert.match(call(['list', ...scope()]), /检查中文任务.*待核实 1 项执行/)
  const current = query('status', id)
  assert.equal(current.revision, reserve.revision)
  assert.equal(current.recovery[0].mayDispatch, false)
  assert.equal(current.recovery[0].attemptId, reserve.attempt.id)
  const status = call(['status', id, ...scope()])
  for (const text of [id, '待核实', '不能直接重发', reserve.attempt.id, '内容一致']) assert.ok(status.includes(text))
  const check = query('check', id)
  assert.equal(check.op, 'delivery.check')
  assert.equal(check.delivery.ready, false)
  assert.ok(check.delivery.blockers.some(b => b.code === 'ATTEMPT_PENDING'))
  assert.match(call(['check', id, ...scope()]), /当前不可交付[\s\S]*内容一致 · 缺少当前证据/)
  for (const response of [current, check]) {
    const input = { v: 1, op: response.op, requestId: id }
    assert.deepEqual(JSON.parse(call(['-', ...scope()], { input })), response)
  }
  const done = send({
    v: 1, op: 'attempt.record', requestId: id, operationId: 'result', expectedRevision: reserve.revision,
    input: { attemptId: reserve.attempt.id, state: 'succeeded', workerId: 'test-worker' },
  })
  const proof = send({
    v: 1, op: 'evidence.add', requestId: id, operationId: 'proof', expectedRevision: done.revision,
    input: { artifact: start.artifact, criterion: '内容一致', kind: 'tool', summary: '测试记录',
      location: 'report.txt', command: 'fixture-only', exitCode: 0, attemptId: reserve.attempt.id },
  })
  const ready = query('check', id)
  assert.equal(ready.revision, proof.revision)
  assert.equal(ready.delivery.ready, true)
  assert.equal(ready.state, 'active')
  assert.match(call(['check', id, ...scope()]), /验收条件满足，尚未交付[\s\S]*内容一致 · 已验证/)
  assert.equal(query('list').tasks[0].openAttempts, 0)
})

test('错误工程看不到需求，查询不绑定工程，不同主控只能查看原任务', t => {
  const { call, scope, home, other, init, send, query } = fixture(t)
  init()
  const first = send(request)
  const id = first.requestId
  const file = path.join(home, 'state.sqlite')
  const before = readFileSync(file)
  assert.deepEqual(JSON.parse(call(['list', '--json', ...scope(other)])).tasks, [])
  assert.match(call(['list', ...scope(other)]), /^bot · 当前项目没有登记的任务。$/)
  for (const cmd of ['status', 'check']) {
    for (const flags of [[], ['--json']]) {
      const missing = call([cmd, id, ...scope(other), ...flags], { error: 'REQUEST_NOT_FOUND' })
      const text = JSON.stringify(missing)
      assert.ok(!text.includes(id))
      assert.doesNotMatch(text, /检查中文任务|内容一致|成果\.txt/)
    }
  }
  assert.match(call(['status', id, ...scope(undefined, 'viewer')]), /不是任务所有者/)
  const viewer = JSON.parse(call(['list', '--json', ...scope(undefined, 'viewer')]))
  assert.equal(viewer.tasks[0].mine, false)
  const cancel = {
    v: 1, op: 'request.cancel', operationId: 'cancel', requestId: id, expectedRevision: first.revision,
    input: { stopped: true, reason: '撤销' },
  }
  call(['-', ...scope(undefined, 'viewer')], { input: cancel, error: 'NOT_OWNER', write: true })
  call(['-', ...scope(other)], { input: cancel, error: 'REQUEST_NOT_FOUND', write: true })
  assert.equal(query('status', id).revision, first.revision)
  assert.deepEqual(readFileSync(file), before)
})
