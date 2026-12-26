import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { test as nodeTest } from 'node:test'
import { fileURLToPath } from 'node:url'
import { archiveScope, endpoint, seal, unseal } from '../src/archive-wire.mjs'
import { openBoard } from '../src/board-store.mjs'
import { identify } from '../src/projects.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { fingerprint, installTaskSchema, openTaskHome } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'
import { pathKey } from '../src/workspace.mjs'

const test = (name, body) => nodeTest(name, { timeout: 30000 }, body)
const bot = fileURLToPath(new URL('../src/bot.mjs', import.meta.url))
const read = board => board.run({ op: 'board.read' })
const draft = { id: 'private-operation', title: '松手后保存字号', detail: '拖动时预览\n松手时仅保存一次', source: '会议室 · 独立评审' }
const forStore = (storeId, ledgerId=null) => (patch = {}) => ({ op: 'board.register', storeId, ledgerId, draft: { ...draft, ...patch } })
const identityOf = scope => JSON.stringify([scope.environmentId, scope.projectId])
const binding = scope => Buffer.from(identityOf(scope)).toString('base64url')
const criterion = '松手后仅保存一次'
const filename = '示例.txt'

test('C02 · 登记回执丢失后换同项目的另一个库，旧预留不能在新库登记',async t=>{
  const {a,open,home,base}=await fixture(t)
  const secondHome=path.join(base,'隔离记录二')
  await prepareTaskHome(secondHome,{install:installTaskSchema})
  const first=await open(), second=await open({...a,home:secondHome})
  const original=read(first).storeId
  assert.match(original,/^[a-f0-9]{64}$/)
  assert.notEqual(read(second).storeId,original)
  const operation=forStore(original)()
  const receipt=first.run(operation)
  assert.throws(()=>second.run(operation),e=>e.definitelyRejected===true)
  assert.throws(()=>second.run({op:'board.register',draft}),e=>e.definitelyRejected===true)
  assert.equal(read(second).tasks.length,0)
  assert.equal(existsSync(path.join(secondHome,'board.sqlite')),false)
  assert.deepEqual((await open({...a,home})).run(operation),receipt)
})

async function fixture(t) {
  const parent = realpathSync.native(tmpdir())
  const base = mkdtempSync(path.join(parent, 'bot-board-'))
  const info = lstatSync(base, { bigint: true })
  const stores = []
  let db
  t.after(() => {
    for (const store of stores) store.close()
    db?.close()
    const now = lstatSync(base, { bigint: true })
    assert.equal(realpathSync.native(base), base)
    assert.equal(path.dirname(base), parent)
    assert.ok(now.isDirectory() && !now.isSymbolicLink() && now.dev === info.dev && now.ino === info.ino)
    rmSync(base, { recursive: true, maxRetries: 4 })
  })
  const home = path.join(base, '隔离记录')
  const a = { home, root: path.join(base, '项目甲'), environmentId: 'fictional-env', projectId: 'one' }
  const b = { ...a, root: path.join(base, '项目乙'), projectId: 'two' }
  for (const { root } of [a, b]) {
    mkdirSync(root)
    writeFileSync(path.join(root, filename), 'PRIVATE-FILE-CONTENT')
  }
  await prepareTaskHome(home, { install: installTaskSchema })
  const main = path.join(home, 'state.sqlite')
  const local = path.join(home, 'board.sqlite')
  async function open(scope = a) {
    const board = await openBoard(scope)
    stores.push(board)
    return board
  }
  // Create genuine v4 rows only in the temporary fixture. The principal is
  // derived exactly as in task-cli, so no T3, git or host account is needed.
  function start(scope = a, { goal = '虚构播放器', otherUser = false, terminal = false, paths = [filename], risk, root } = {}) {
    db ??= openTaskHome(home)
    const identity = terminal ? null : identityOf(scope)
    const project = identify(db, { root: scope.root, identity, repository: null }, { separate: !terminal }).tag
    const user = userInfo()
    const userId = otherUser ? 'fictional-other' : fingerprint([user.username, user.uid, user.homedir, identity])
    const ctx = { userId, owner: 'PRIVATE-CONTROLLER', root: root ?? scope.root, project }
    const first = runTask(db, ctx, { v: 1, op: 'request.start', operationId: randomUUID(),
      input: { goal, paths, criteria: [criterion], ...(risk && { risk }) } })
    const { artifact, requestId } = first
    let revision = first.revision
    function send(op, input) {
      const result = runTask(db, ctx, { v: 1, op, input, requestId, operationId: randomUUID(), expectedRevision: revision })
      revision = result.revision
      return result
    }
    function attempt(role = 'implement') {
      const { id } = send('attempt.reserve', { artifact, step: '阶段工作', attempt: 1, role }).attempt
      send('attempt.record', { attemptId: id, workerId: 'PRIVATE-WORKER', taskId: 'PRIVATE-HOST-TASK',
        state: 'succeeded', summary: 'PRIVATE-RECEIPT' })
      return id
    }
    const evidence = (input, version = artifact) => send('evidence.add', { criterion, artifact: version, ...input })
    const finish = (version = artifact) => send('request.finish', { artifact: version, stopped: true, result: '虚构交付' })
    return { artifact, requestId, send, attempt, evidence, finish, db, ctx }
  }
  return { base, a, b, home, main, local, open, start }
}

test('C02 · 仅明确登记写独立待办，同一请求重开后重试只返回原编号，改动必须重新确认', async t => {
  const { a, b, home, open, local, main } = await fixture(t)
  const before = readFileSync(main)
  const board = await open()
  const register = forStore(read(board).storeId)
  assert.equal(board.scope, await archiveScope(a))
  assert.deepEqual(read(board).tasks, [])
  for (const bad of [
    null, [], {}, { op: 'read' }, { op: 'board.read', draft }, { op: 'request.start', input: {} },
    { op: 'board.register' }, { ...register(), root: a.root }, { ...register(), userId: 'fake' },
    register({ execute: true }), register({ command: 'echo PRIVATE' }), register({ permission: 'write' }),
    register({ title: ' ' }), register({ title: '换\n行' }), register({ source: '过长'.repeat(61) }),
    register({ id: '' }), register({ detail: undefined }), register({ detail: '坏字符\ud800' }),
    register({ detail: 'Authorization: Bearer PRIVATE' }), register({ detail: '查看 /private/data' }),
    register({ detail: 'auth=PRIVATE' }), register({ source: '线程标识：PRIVATE' }),
    register({ title: 'C:\\private\\hidden.txt' }), register({ source: '12345.' + 'a'.repeat(64) }),
  ]) assert.throws(() => board.run(bad), { code: 'INVALID_REQUEST' })
  assert.equal(existsSync(local), false)
  const receipt = board.run(register())
  assert.deepEqual(Object.keys(receipt), ['id','ledgerId','storeId'])
  assert.equal(receipt.storeId,read(board).storeId)
  assert.equal(receipt.ledgerId,read(board).ledgerId)
  assert.notEqual(receipt.id, draft.id)
  const task = read(board).tasks[0]
  assert.ok(Number.isSafeInteger(task.updated))
  assert.deepEqual(task, { ...draft, id: receipt.id, updated: task.updated, state: 'registered', acceptance: 'pending' })
  board.close()
  assert.throws(() => read(board))
  const again = await open()
  assert.deepEqual(again.run(register()), receipt)
  for (const patch of [{ title: '改动' }, { detail: '改动' }, { source: '改动' }])
    assert.throws(() => again.run(register(patch)), /操作号/)
  for (const scope of [b, { ...a, environmentId: 'different' }, { ...a, projectId: 'different' }, { ...a, root: b.root }]) {
    const alternate = await open(scope)
    assert.deepEqual(read(alternate).tasks, [])
    assert.notEqual(alternate.run(register()).id, receipt.id)
  }
  assert.deepEqual(read(again).tasks, [task])
  assert.deepEqual(readFileSync(main), before)
  assert.equal(readFileSync(local).includes(Buffer.from(draft.id)), false)
  const db = openTaskHome(home, { readOnly: true })
  try {
    for (const table of ['requests', 'projects', 'bot_requests', 'bot_attempts', 'bot_operations'])
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0)
  } finally { db.close() }
})

const tool = { kind: 'tool', command: 'echo PRIVATE-COMMAND', location: 'C:\\PRIVATE-LOCATION',
  summary: '滑块回归测试', exitCode: 0 }

test('W04 · 看板只暴露分工和统计，不推断缺失的费用，活动中的执行不算阻塞', async t => {
  const { open, start } = await fixture(t)
  const job = start()
  const board = await open()
  const current = () => read(board).tasks.find(row => row.id === job.requestId)
  const { attempt } = job.send('attempt.reserve', { artifact: job.artifact, step: '样式', attempt: 1,
    channel: 'native', role: 'implement' })
  assert.equal(current().roleUsage[0].reserved, 1)
  assert.equal(current().usage.calls, 0)
  job.send('attempt.record', { attemptId: attempt.id, state: 'running', workerId: 'PRIVATE-WORKER',
    taskId: 'PRIVATE-TASK' })
  assert.equal(current().blocker, undefined)
  assert.deepEqual(current().usage, { calls: 1, unknown: 0, tokens: null, costUsd: null })
  job.send('attempt.record', { attemptId: attempt.id, state: 'succeeded' })
  assert.equal(current().roleUsage[0].missing.costUsd, 1)
  assert.equal(current().ready, false)
  assert.doesNotMatch(JSON.stringify(current()), /PRIVATE|workerId|taskId|receipt|controller/i)
})

test('C04 · 执行成功和验证失败分开显示，变更成果后旧依据失效，完成后也会重新核对', async t => {
  const { a, open, start } = await fixture(t)
  const job = start()
  const attemptId = job.attempt()
  job.send('request.report', { stage: '核对保存次数', agents: [
    { id: 'PRIVATE-AGENT', state: 'active', role: '开发', name: '阿泽', work: 'PRIVATE-WORK', threadId: 'PRIVATE-THREAD' },
    { id: 'reviewer', state: 'planned', role: '审查', name: '北辰', work: '复核' },
  ], handoff: { to: 'reviewer', task: '复核结果' } })
  const board = await open()
  const current = () => read(board).tasks.find(row => row.id === job.requestId)
  const task = current()
  assert.equal(task.owner, '阿泽')
  assert.equal(task.step, '核对保存次数')
  assert.equal(task.next, '北辰 · 复核结果')
  assert.equal(task.artifact, job.artifact)
  assert.deepEqual(task.scope, [filename])
  assert.ok(Number.isSafeInteger(task.updated) && Number.isSafeInteger(task.attempts[0].updated))
  assert.deepEqual(task.attempts, [{ id: attemptId, state: 'succeeded', updated: task.attempts[0].updated }])
  assert.equal(task.acceptance, 'pending')
  job.evidence({ ...tool, exitCode: 1, attemptId })
  assert.equal(current().acceptance, 'failed')
  assert.match(current().evidence[0], /当前版本.*未通过.*滑块回归测试/)
  assert.doesNotMatch(JSON.stringify(current()), /PRIVATE|fictional-env|项目甲|userId|host|ownerId|taskId|command|receipt|threadId/)
  const file = path.join(a.root, filename)
  writeFileSync(file, '第二版')
  const changed = current()
  assert.notEqual(changed.artifact, job.artifact)
  assert.match(changed.evidence[0], /旧版本.*不适用于当前成果.*未通过/)
  assert.equal(changed.acceptance, 'pending')
  job.evidence(tool, changed.artifact)
  assert.equal(current().acceptance, 'pending')
  assert.equal(current().ready, true)
  job.finish(changed.artifact)
  assert.equal(current().state, 'completed')
  assert.equal(current().acceptance, 'verified')
  writeFileSync(file, '第三版')
  const stale = current()
  assert.equal(stale.state, 'completed')
  assert.equal(stale.ready, false)
  assert.equal(stale.acceptance, 'pending')
  assert.match(stale.blocker, /成果已变化/)
  assert.ok(stale.evidence.every(line => line.includes('旧版本')))
})

test('当前用户、T3 身份和真实根目录共同限定任务，私有字段和未验证结果不出桥', async t => {
  const { a, b, start, open } = await fixture(t)
  const primary = start(a, { goal: '检查 D:\\PRIVATE\\workspace', paths: ['.env', filename] })
  primary.send('request.report', { stage: 'token=PRIVATE', agents: [
    { id: 'temp', state: 'active', name: 'PRIVATE-THREAD', role: '协作', work: '处理', threadId: 'PRIVATE-THREAD' },
  ], handoff: { to: 'temp', task: '查看 /root/PRIVATE' } })
  primary.evidence({ kind: 'note', summary: '密码：PRIVATE' })
  start(a, { otherUser: true, goal: 'PRIVATE-FOREIGN-USER' })
  start(a, { root: b.root, goal: 'PRIVATE-FOREIGN-ROOT' })
  start(b, { goal: 'PRIVATE-SIBLING' })
  start({ ...a, projectId: 'other-project' }, { goal: 'PRIVATE-SAME-ROOT' })
  const queued = start(a, { goal: '下一项' })
  const queue = () => primary.db.prepare('SELECT id,owner,state,revision FROM requests ORDER BY position').all()
  const before = queue()
  const board = await open()
  const register = forStore(read(board).storeId)
  const { tasks, updated } = read(board)
  assert.ok(Number.isSafeInteger(updated) && updated >= tasks[0].updated)
  assert.equal(tasks.length, 2)
  assert.equal(tasks.find(task => task.id === queued.requestId).state, 'queued')
  const view = tasks.find(task => task.id === primary.requestId)
  assert.deepEqual(view.scope, [filename])
  assert.equal(view.artifact, undefined)
  assert.equal(view.acceptance, 'pending')
  assert.doesNotMatch(JSON.stringify(tasks), /PRIVATE|\.env|项目甲|项目乙|[a-z]:\\/i)
  assert.deepEqual(read(await open({ ...a, environmentId: 'elsewhere' })).tasks, [])
  await assert.rejects(open({ ...a, root: b.root }))
  const id = board.run(register()).id
  assert.equal(read(board).tasks.find(task => task.id === id).state, 'registered')
  assert.deepEqual(queue(), before)
})

test('已接受缺口需要本版本的用户答复和独立复核，等待期间不假报通过', async t => {
  const { open, start } = await fixture(t)
  const job = start()
  const board = await open()
  const current = () => read(board).tasks[0]
  job.evidence({ kind: 'gap', summary: '缺少旧机实测' })
  const { decision } = job.send('decision.open', { artifact: job.artifact, criterion, purpose: 'gap',
    question: '接受旧机尚未验证吗？' })
  assert.equal(current().state, 'waiting')
  assert.equal(current().blocker, decision.question)
  assert.equal(current().decisionId, decision.id)
  assert.equal(current().acceptance, 'pending')
  job.send('decision.answer', { decisionId: decision.id, answer: 'accept' })
  assert.equal(current().acceptance, 'pending')
  job.evidence({ kind: 'review', attemptId: job.attempt('review'), summary: '已复核缺口', passed: true })
  job.finish()
  assert.equal(current().acceptance, 'gap')
})

test('C04 · 审查失败、交付依据缺失或成果无法读取时不显示已核验', async t => {
  const { a, b, start, open } = await fixture(t)
  const rejected = start(a, { risk: 'high' })
  rejected.evidence(tool)
  rejected.evidence({ kind: 'review', attemptId: rejected.attempt('review'), summary: '独立复核未通过', passed: false })
  assert.equal(read(await open()).tasks[0].acceptance, 'failed')

  const done = start(b)
  done.evidence(tool)
  done.finish()
  const board = await open(b)
  const status = () => read(board).tasks[0]
  assert.equal(status().acceptance, 'verified')
  // Simulate an unavailable file, then a partial restore of this fictional journal.
  const file = path.join(b.root, filename)
  const saved = path.join(b.root, '旧文件')
  renameSync(file, saved)
  mkdirSync(file)
  assert.equal(status().acceptance, 'pending')
  assert.equal(status().artifact, undefined)
  assert.match(status().evidence[0], /版本待核实/)
  renameSync(file, path.join(b.root, '空目录'))
  renameSync(saved, file)
  assert.equal(status().acceptance, 'verified')
  done.db.prepare('DELETE FROM bot_evidence WHERE request=?').run(done.requestId)
  assert.equal(status().state, 'completed')
  assert.equal(status().acceptance, 'pending')
})

function invocation(scope) {
  const base = path.dirname(scope.root)
  const args = ['--disable-warning=ExperimentalWarning', bot, 'board']
  const serve = ['serve', '--binding', binding(scope), '--root', scope.root, '--home', scope.home]
  const env = { HOME: base, USERPROFILE: base, PATH: base, TEMP: base, TMP: base, TMPDIR: base,
    DYNAMIC_DEV_HOME: path.join(base, 'disabled'), T3CODE_HOME: path.join(base, 'isolated') }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  return { args, serve, options: { cwd: scope.root, env, windowsHide: true } }
}

async function service(scope) {
  const { args, serve, options } = invocation(scope)
  const child = spawn(process.execPath, [...args, ...serve], { ...options, timeout: 18000 })
  const closed = once(child, 'close')
  const stop = async () => {
    if (child.exitCode === null) child.kill()
    await closed
  }
  try {
    let code
    for await (const line of createInterface({ input: child.stdout })) {
      if (/^\d+\.[a-f0-9]{64}$/.test(line)) { code = line; break }
    }
    assert.ok(code, '本机桥未产生可用连接码')
    const [port, secret] = code.split('.')
    async function exchange(message, target = scope) {
      const requestId = randomUUID()
      const body = await seal(secret, 'request', { requestId, binding: await archiveScope(target), message })
      const response = await fetch('http://127.0.0.1:' + port + endpoint, { method: 'POST', body,
        headers: { Origin: 't3code://app', 'Content-Type': 'application/octet-stream', Connection: 'close' },
        redirect: 'error', signal: AbortSignal.timeout(4500) })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
      return unseal(secret, 'reply:' + requestId, new Uint8Array(await response.arrayBuffer()))
    }
    return { exchange, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

test('C02 · 两个真实回环服务并发登记同一操作，错绑或跨用档案命令不能写入', async t => {
  const { a, b, local, main, start } = await fixture(t)
  const before = readFileSync(main)
  const first = await service(a)
  const register = forStore((await first.exchange({op:'board.read'})).storeId)
  let second
  try {
    const denied = await first.exchange(register(), b)
    assert.ok(denied.error && !denied.id)
    const unknown = await first.exchange({ op: 'apply', edit: { kind: 'profile', soul: 'PRIVATE' } })
    assert.ok(unknown.error && !unknown.roles)
    const bad = await first.exchange(register({ title: 'token=PRIVATE' }))
    assert.ok(bad.error)
    assert.doesNotMatch(JSON.stringify([denied, unknown, bad]), /PRIVATE|项目甲|项目乙|fictional-env/)
    assert.equal(existsSync(local), false)
    second = await service(a)
    const [left, right] = await Promise.all([first.exchange(register()), second.exchange(register())])
    assert.ok(left.id)
    assert.deepEqual(left, right)
    const conflict = await second.exchange(register({ title: '不同的内容' }))
    assert.ok(conflict.error && !conflict.id)
    assert.equal(conflict.code,'REJECTED')
    const data = await first.exchange({ op: 'board.read' })
    assert.deepEqual(data.tasks.map(row => row.id), [left.id])
    assert.equal(data.tasks[0].state, 'registered')
    assert.equal(data.tasks[0].detail, draft.detail)
    const conflictRace = await Promise.all([first.exchange(register({ id: 'race', title: '甲' })),
      second.exchange(register({ id: 'race', title: '乙' }))])
    assert.equal(conflictRace.filter(result => result.id).length, 1)
    assert.equal(conflictRace.filter(result => result.error?.includes('操作号')).length, 1)
    const after = await second.exchange({ op: 'board.read' })
    assert.equal(after.tasks.length, 2)
    assert.equal(after.tasks.find(task => task.id !== left.id).title, conflictRace[0].id ? '甲' : '乙')
    assert.deepEqual(readFileSync(main), before)
    start(a, { terminal: true, goal: 'PRIVATE-TERMINAL' })
    const live = start(a)
    const refresh = await first.exchange({ op: 'board.read' })
    assert.equal(refresh.tasks.length, 3)
    assert.equal(refresh.tasks.find(row => row.id === live.requestId).artifact, live.artifact)
    assert.doesNotMatch(JSON.stringify(refresh), /PRIVATE|项目甲/)
  } finally {
    await first.stop()
    await second?.stop()
  }
  await assert.rejects(first.exchange({ op: 'board.read' }))
})

test('必须显式指定三个启动参数，参数错误不回显输入、不创建数据库', async t => {
  const { a, home, local } = await fixture(t)
  const { args, serve, options } = invocation(a)
  const run = words => {
    const result = spawnSync(process.execPath, [...args, ...words], { ...options, encoding: 'utf8', timeout: 4000 })
    assert.ifError(result.error)
    return result
  }
  const help = run(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /serve --binding .* --root .* --home /)
  const missing = path.join(home, 'PRIVATE')
  for (const words of [
    ['serve'], ['read', ...serve.slice(1)], ['serve', ...serve.slice(3)], [...serve, '--root', a.root],
    [...serve.slice(0, 3), ...serve.slice(5)], serve.slice(0, 5), [...serve.slice(0, 6), missing],
    ['serve', '--binding', 'PRIVATE!', ...serve.slice(3)], [...serve, '--installed'],
  ]) {
    const bad = run(words)
    assert.equal(bad.status, 2)
    assert.equal(bad.stdout, '')
    assert.doesNotMatch(bad.stderr, /PRIVATE|项目甲|bot-board-/)
  }
  assert.equal(existsSync(local), false)
  assert.equal(existsSync(missing), false)
  assert.equal(existsSync(options.env.DYNAMIC_DEV_HOME), false)
})

test('C06 · 任务库移走、目录被替换或待办文件含硬链接时停止操作', async t => {
  const { a, main, home, base, local, open } = await fixture(t)
  await assert.rejects(open({ ...a, root: base }))
  await assert.rejects(open({ ...a, home: undefined }))
  const board = await open()
  const register = forStore(read(board).storeId)
  renameSync(a.root, path.join(base, '旧目录'))
  mkdirSync(a.root)
  assert.throws(() => board.run(register()), /重连/)
  assert.equal(existsSync(local), false)
  const replacement = await open()
  const target = path.join(base, '不应写入的文件')
  writeFileSync(target, 'PRIVATE')
  linkSync(target, local)
  assert.throws(() => replacement.run(register()), /重连/)
  assert.equal(readFileSync(target, 'utf8'), 'PRIVATE')
  renameSync(main, path.join(home, '移走的库'))
  assert.throws(() => read(replacement), /重连/)
  assert.throws(() => replacement.run(register()), /重连/)
  assert.equal(existsSync(main), false)
})

test('C06 · 不在记录丢失后重新登记，连接期间重新核对项目排除规则', async t => {
  const { base, a, home, local, start, open } = await fixture(t)
  const job = start()
  const board = await open()
  const register = forStore(read(board).storeId)
  const receipt = board.run(register())
  const backup = path.join(home, '原登记库')
  renameSync(local, backup)
  assert.throws(() => read(board), /重连/)
  assert.throws(() => board.run(register()), /重连/)
  assert.equal(existsSync(local), false)
  renameSync(backup, local)
  assert.deepEqual(board.run(register()), receipt)
  job.db.prepare('INSERT INTO managed_trees(folder,root) VALUES(?,?)').run(pathKey(base), base)
  job.db.prepare('INSERT INTO tree_exclusions(tree,folder,root) VALUES(?,?,?)').run(pathKey(base), pathKey(a.root), a.root)
  assert.throws(() => read(board), /重连/)
  assert.throws(() => board.run(register({ id: 'blocked' })), /重连/)
  await assert.rejects(open(), /重连/)
})

test('C02 · 关闭服务后登记库丢失或换成其他文件，只能查询回执，绝不能补写',async t=>{
  const {open,local,home}=await fixture(t)
  const origin=await open()
  const {storeId,ledgerId}=read(origin)
  assert.equal(ledgerId,null)
  const first=forStore(storeId)()
  const ack=origin.run(first)
  const retry={...first,retry:true}
  const originalLedger=read(origin).ledgerId
  assert.equal(originalLedger,ack.ledgerId)
  assert.deepEqual(origin.run(retry),ack)
  origin.close()
  const backup=path.join(home,'previous-board')
  renameSync(local,backup)
  const empty=await open()
  assert.throws(()=>empty.run(retry),/原登记/)
  assert.equal(existsSync(local),false)
  empty.run(forStore(storeId)({id:'different'}))
  const replacement=await open()
  assert.notEqual(read(replacement).ledgerId,originalLedger)
  assert.throws(()=>replacement.run({...retry,ledgerId:originalLedger}),/登记库/)
  assert.throws(()=>replacement.run(retry),/原登记/)
  assert.equal(read(replacement).tasks.length,1)
})

test('C02 · 登记库临时日志在核对时消失，保留原回执且仍拒绝附属文件硬链接', async t => {
  const { open, local, base } = await fixture(t)
  const board = await open()
  const register = forStore(read(board).storeId)
  const receipt = board.run(register())
  const journal = local + '-journal'
  // Reproduce the exact ordering of a concurrent SQLite commit. Only remove
  // the empty journal we just created in the isolated test directory.
  writeFileSync(journal, '', { flag: 'wx' })
  const original = realpathSync.native
  let removed = false
  const hook = t.mock.method(realpathSync, 'native', (file, ...args) => {
    if (file === journal && !removed) {
      removed = true
      unlinkSync(journal)
    }
    return original(file, ...args)
  })
  try {
    assert.deepEqual(board.run(register()), receipt)
    assert.equal(removed, true)
  } finally { hook.mock.restore() }
  assert.equal(read(board).tasks.length, 1)
  const sentinel = path.join(base, 'unrelated')
  writeFileSync(sentinel, 'preserve', { flag: 'wx' })
  linkSync(sentinel, journal)
  assert.throws(() => read(board))
  assert.equal(readFileSync(sentinel, 'utf8'), 'preserve')
})
