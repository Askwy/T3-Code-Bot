import assert from 'node:assert/strict'
import fs, { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { board } from '../src/board.mjs'
import { runHost } from '../src/host.mjs'
import { snapshot } from '../src/panel.mjs'
import { identify } from '../src/projects.mjs'
import { start } from '../src/queue.mjs'
import { openStore, write } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'
import { pathKey } from '../src/workspace.mjs'

const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
const file = 'examples/host-fixture.json'
const sample = JSON.parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8'))
const identity = JSON.stringify([sample.policy.environmentId, sample.policy.projectId])
const criterion = '核对边界'
const step = '复核结果'

function fixture(t, { route = 'delegate', projectIdentity = identity, criteria = [criterion] } = {}) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  const { tag: project } = identify(db, { root, identity: projectIdentity, repository: null })
  const { policy, snapshot: models, destination, receipt, final } = structuredClone(sample)
  const ctx = { project, root, userId: 'private-user', owner: policy.controllerId }
  const apply = m => runTask(db, ctx, m)
  const create = (operationId, actor = ctx, goal = '样例验收') => runTask(db, actor, { v: 1, op: 'request.start', operationId,
    input: { goal, paths: [file], criteria } })
  const { requestId, artifact } = create('initial')
  Object.assign(policy, { requestId, route })
  destination.project.workspaceRoot = root
  const external = route === 'thread'
  if (external) {
    policy.threadId = 'fixture-independent'
    Object.assign(destination.thread, { threadId: policy.threadId, providerInstanceId: models.selected.instanceId,
      model: models.selected.model, runCount: 0, itemCount: 0, status: 'idle', activeRunId: null, latestRunId: null })
    Object.assign(destination.selection, { threadId: policy.threadId, modelSelection: models.selected })
  }
  const view = () => board(db, { root, selected: project })
  const job = () => view().data.tasks.find(j => j.id === requestId)
  const bot = () => job().bot
  const links = () => view().links.filter(l => l.attemptId)
  let serial = 0
  const message = (op, input, operationId = 'op-' + ++serial) => ({
    v: 1, op, requestId, operationId, input, expectedRevision:
      db.prepare('SELECT revision FROM requests WHERE id=?').get(requestId).revision,
  })
  const send = (op, input) => apply(message(op, input))
  const host = (op, input, extra = {}, key) =>
    runHost(db, ctx, policy, { message: message(op, input, key), ...extra })
  const dispatchId = 'private-dispatch'
  const reserve = () => host('host.dispatch', {
    step, role: 'review', attempt: 1, artifact, brief: 'private-assignment',
  }, { destination, snapshot: models }, dispatchId)
  const bind = () => {
    const ticket = reserve()
    return host('host.bind', { dispatchId, clientRequestId: ticket.clientRequestId }, {
      receipt: external ? { threadId: policy.threadId, runId: receipt.childRunId, status: 'starting', delivery: 'started' } :
        { ...receipt, executedModel: receipt.model, summary: 'private-early-summary' },
    })
  }
  const observe = patch => host('host.observe', { dispatchId }, { receipt: { ...final, ...patch } })
  const proof = data => send('evidence.add', { criterion, artifact, summary: '可核对的依据', ...data }).evidence.id
  return { db, ctx, requestId, artifact, job, bot, links, view, create, send, host, bind, observe,
    policy, models, destination, receipt, proof, dispatchId }
}

test('旧版和未使用增强记录的需求没有 bot 附加字段', t => {
  const db = openStore(':memory:')
  t.after(() => db.close())
  const { tag } = identify(db, { root, identity: null, repository: null })
  start(db, tag, 'terminal', { goal: '旧版' }, [root])
  const read = () => board(db, { root, selected: tag }).data.tasks[0]
  const prior = read()
  assert.equal(Object.hasOwn(prior, 'bot'), false)
  assert.throws(() => board(db, { root, selected: tag, viewerId: 'viewer' }))
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  assert.deepEqual(read(), prior)
  assert.deepEqual(board(db, { root, selected: tag, viewerId: 'viewer' }).data.tasks, [])
})

test('用户面板只接受显式登记且精确匹配的项目或工作目录，不回退到同名、上级或其他项目', t => {
  const { db, ctx, requestId } = fixture(t)
  const viewer = { root, selected: ctx.project, viewerId: ctx.userId }
  const other = identify(db, { root: root + '-other', identity: null, repository: null })
  const checkout = path.join(root, 'examples')
  for (const patch of [
    { selected: undefined }, { selected: '@current' }, { selected: 'unknown' }, { selected: other.tag },
    { root: undefined }, { root: checkout }, { root: path.dirname(root) }, { root: other.root, projectId: sample.policy.projectId },
    { viewerId: null }, { viewerId: '' }, { viewerId: ' ' },
  ]) {
    assert.throws(() => board(db, { ...viewer, ...patch }), { code: 'PROJECT_UNAVAILABLE' })
    assert.equal(db.isTransaction, false)
  }
  db.prepare('DELETE FROM locations WHERE project=?').run(ctx.project)
  assert.equal(board(db, viewer).data.tasks[0].id, requestId)
  db.prepare('INSERT INTO locations(project,folder) VALUES (?,?)').run(ctx.project, pathKey(checkout))
  const local = runTask(db, { ...ctx, root: checkout }, { v: 1, op: 'request.start', operationId: 'checkout',
    input: { goal: '同一项目的另一目录', paths: ['host-fixture.json'], criteria: [criterion] } })
  const alternate = board(db, { ...viewer, root: checkout })
  assert.equal(alternate.data.selected, ctx.project)
  assert.deepEqual(alternate.data.tasks.map(j => j.id), [local.requestId])
  assert.equal(alternate.data.projects[0].open, 1)
  assert.deepEqual(alternate.links, [])
  assert.deepEqual(board(db, viewer).data.tasks.map(j => j.id), [requestId])
  if (process.platform === 'win32') {
    assert.deepEqual(board(db, { ...viewer, root: checkout.toUpperCase() }).data.tasks, alternate.data.tasks)
  }
  assert.throws(() => board(db, { ...viewer, root: checkout, selected: other.tag }))
})

test('用户面板按绑定身份隔离任务、排队计数、项目和实时链接，未绑定记录仅旧面板可见', t => {
  const { db, ctx, requestId, bind, create, view } = fixture(t)
  const other = { ...ctx, userId: 'another-user', owner: 'another-owner' }
  bind()
  const foreign = create('other', other, '他人的需求')
  const unbound = start(db, ctx.project, 'terminal', { goal: '旧版未绑定' }, [root])
  const mine = create('mine')
  const sibling = identify(db, { root, identity: 'sibling', repository: null }, { separate: true })
  create('sibling', { ...ctx, project: sibling.tag }, '另一个项目')
  const scoped = viewerId => board(db, { root, selected: ctx.project, viewerId })
  db.exec('PRAGMA query_only=ON')
  const a = scoped(ctx.userId)
  assert.deepEqual(a.data.projects, [{ id: ctx.project, name: path.basename(root), open: 2 }])
  assert.deepEqual(a.data.tasks.map(j => j.id), [requestId, mine.requestId])
  assert.ok(a.data.tasks.every(j => j.bot))
  assert.match(a.data.tasks[1].owners.join(''), /1 项/)
  assert.match(a.data.tasks[1].bot.blockers.join(''), /1 项/)
  assert.ok(a.links.some(l => l.attemptId))
  assert.ok(a.links.every(l => l.request === requestId))
  assert.doesNotMatch(JSON.stringify(a.data), /他人的需求|旧版未绑定|另一个项目|another-user|private-user/)
  const b = scoped(other.userId)
  assert.deepEqual(b.data.tasks.map(j => j.id), [foreign.requestId])
  assert.equal(b.data.projects[0].open, 1)
  assert.doesNotMatch([...b.data.tasks[0].owners, ...b.data.tasks[0].bot.blockers].join(''), /\d+ 项/)
  assert.deepEqual(b.links, [])
  const empty = scoped('unknown-user')
  assert.deepEqual(empty.links, [])
  assert.deepEqual(empty.data.tasks, [])
  assert.deepEqual(empty.data.projects, [{ id: ctx.project, name: path.basename(root), open: 0 }])
  const legacy = view().data
  assert.equal(legacy.projects.length, 2)
  assert.equal(legacy.projects.find(p => p.id === ctx.project).path, root)
  assert.deepEqual(legacy.tasks.map(j => j.id), [requestId, foreign.requestId, unbound.id, mine.requestId])
})

test('历史上限在用户和目录过滤后生效，其他用户或目录的二十多条新记录不挤掉自己的历史', t => {
  const { db, ctx, requestId, send, create } = fixture(t)
  const cancel = { reason: '结束', stopped: true }
  send('request.cancel', cancel)
  const other = { ...ctx, userId: 'another-user', owner: 'another-owner' }
  const checkout = path.join(root, 'examples')
  db.prepare('INSERT INTO locations(project,folder) VALUES (?,?)').run(ctx.project, pathKey(checkout))
  const history = (viewerId, folder = root) =>
    board(db, { root: folder, selected: ctx.project, viewerId }).data.tasks.map(j => j.id)
  for (const actor of [other, { ...ctx, root: checkout }]) {
    const ids = []
    for (let i = 0; i < 21; ++i) {
      const created = create('history-' + i, actor)
      ids.push(created.requestId)
      runTask(db, actor, { v: 1, op: 'request.cancel', operationId: 'cancel',
        requestId: created.requestId, expectedRevision: created.revision, input: cancel })
    }
    assert.deepEqual(history(ctx.userId), [requestId])
    assert.deepEqual(history(actor.userId, actor.root), ids.reverse().slice(0, 20))
  }
})

test('bot 分工与交接仅展示任务内代号，实时链接使用相同目标，保留 main 和 user', t => {
  const { db, ctx, send, bind, receipt, view, artifact } = fixture(t)
  bind()
  const raw = 'private-opaque-worker'
  const { attempt } = send('attempt.reserve', { step: '本地验证', role: 'other', attempt: 1, artifact })
  send('attempt.record', { attemptId: attempt.id, workerId: raw, state: 'succeeded' })
  const roles = ['thread:private-agent', raw, receipt.childThreadId, 'agent-1']
  send('request.report', {
    stage: '联合验证', agents: roles.map((id, index) => ({
      id, role: '审查员' + index, work: '复核', state: 'active',
      ...(id === receipt.childThreadId ? { threadId: receipt.childThreadId } : {}),
    })),
    handoff: { to: [raw, 'main', roles[0], 'user', roles[2], roles[3]], task: '联合确认' },
  })
  const scoped = () => board(db, { root, selected: ctx.project, viewerId: ctx.userId })
  const { data, links } = scoped()
  const [job] = data.tasks
  const ids = job.agents.map(a => a.id)
  assert.equal(ids[0], 'main')
  assert.equal(new Set(ids).size, 5)
  assert.ok(roles.every(id => !ids.includes(id)))
  assert.deepEqual(job.next.to, [ids[2], 'main', ids[1], 'user', ids[3], ids[4]])
  assert.equal(links.find(l => l.agent && l.threadId === receipt.childThreadId).agent, ids[3])
  assert.ok(links.filter(l => l.agent).every(l => ids.includes(l.agent)))
  assert.doesNotMatch(JSON.stringify(data), /private-agent|private-opaque-worker|fixture-review/)
  assert.deepEqual(scoped().data, data)
  assert.deepEqual(view().data.tasks, data.tasks)
})

test('待答时保留写入权，排队者、移交与取消提示各自符合主控现场', t => {
  const { bot, send, create, view } = fixture(t)
  const next = create('second')
  const queued = () => view().data.tasks.find(item => item.id === next.requestId).bot
  assert.equal(bot().holdsWrite, true)
  assert.equal(bot().criteria[0].status, 'missing')
  assert.equal(queued().holdsWrite, false)
  assert.match(queued().next, /写入权/)
  send('decision.open', { question: '是否继续', choices: ['继续', '结束'] })
  assert.equal(bot().holdsWrite, true)
  assert.match(bot().blockers.join(''), /用户/)
  send('request.cancel', { reason: '取消', stopped: true })
  assert.equal(bot().holdsWrite, false)
  assert.deepEqual(bot().blockers, [])
  assert.equal(bot().next, null)
  assert.equal(queued().holdsWrite, true)
})

test('只有完整且匹配的宿主终态可确认实际型号，面板投影不包含私有回执', t => {
  const { bot, links, bind, observe, view, receipt, policy, requestId, host, dispatchId } = fixture(t)
  const { attempt } = bind()
  const running = bot().attempts[0]
  assert.equal(running.requested, 'iris-b / audit-1')
  assert.equal(running.actual, null)
  assert.equal(running.verification, 'unverified')
  assert.deepEqual(running.cost, { kind: 'unknown' })
  assert.match(bot().blockers.join(''), /执行/)
  assert.deepEqual(links(), [{
    request: requestId, attemptId: attempt.id, threadId: receipt.childThreadId,
    projectId: policy.projectId, parent: policy.controllerId,
  }])
  host('host.cancel', { dispatchId })
  assert.match(bot().blockers.join(''), /停止/)
  observe({ summary: 'private-receipt', latestTerminalSummary: 'private-summary' })
  const done = bot().attempts[0]
  assert.equal(done.state, 'succeeded')
  assert.equal(done.actual, 'iris-b / audit-1')
  assert.equal(done.verification, 'confirmed')
  assert.deepEqual(links(), [])
  const output = JSON.stringify(view().data.tasks)
  assert.doesNotMatch(output, /private-|fixture-review|fixture-lead|childThreadId|workerId|taskId|options|command|hostRunId/)
})

test('仅允许原环境与项目内宿主绑定的活跃执行，手填线程不进入实时查询', t => {
  for (const projectIdentity of [null, 'terminal', '["other-env","fixture-project"]', '["demo","different"]']) {
    const { links, bind } = fixture(t, { projectIdentity })
    bind()
    assert.deepEqual(links(), [])
  }
  const { send, bot, view, links, artifact } = fixture(t)
  send('request.report', { stage: '单测', agents: [
    { id: 'fake', role: '审查', state: 'active', work: '伪记录', threadId: 'fake-id' },
  ] })
  const ref = { instanceId: 'demo', model: '["vendor","s-1"]', options: { someOption: 'private-value' } }
  const r = send('attempt.reserve', { role: 'review', channel: 't3', step, artifact, attempt: 1, requested: ref })
  assert.match(bot().blockers.join(''), /预留/)
  const ids = { attemptId: r.attempt.id, taskId: 'private-task', workerId: 'private-worker', actual: ref }
  send('attempt.record', { ...ids, state: 'running' })
  assert.deepEqual(links(), [])
  assert.ok(!view().links.some(l => l.threadId === 'fake-id'))
  send('attempt.record', { ...ids, state: 'succeeded' })
  const result = bot().attempts[0]
  assert.equal(result.requested, 'demo / vendor / s-1')
  assert.equal(result.actual, null)
  assert.equal(result.verification, 'unverified')
  assert.doesNotMatch(JSON.stringify(bot()), /someOption|private-|fake-id/)
})

test('独立线程只关联被授权的具体项目与线程，不把控制线程当父线程', t => {
  const { bind, bot, host, links, policy, receipt, dispatchId } = fixture(t, { route: 'thread' })
  const { attempt } = bind()
  assert.deepEqual(links(), [{ request: policy.requestId, attemptId: attempt.id,
    threadId: policy.threadId, projectId: policy.projectId, parent: null }])
  host('host.lost', { dispatchId })
  assert.match(bot().blockers.join(''), /待核实/)
  assert.equal(bot().attempts[0].actual, null)
  assert.deepEqual(links(), [])
  assert.ok(!JSON.stringify(bot()).includes(receipt.childRunId))
})

test('实际型号缺失和冲突各自标注，人工结清不能改成已确认', t => {
  for (const model of [null, 'unexpected']) {
    const { bind, observe, bot, host, dispatchId } = fixture(t)
    bind()
    observe({ executedModel: model })
    assert.equal(bot().attempts[0].state, 'unknown')
    assert.equal(bot().attempts[0].verification, model ? 'mismatch' : 'unverified')
    host('host.resolve', { dispatchId, state: 'stopped', checked: 'private-checked' })
    assert.equal(bot().attempts[0].actual, null)
    assert.equal(bot().attempts[0].verification, model ? 'mismatch' : 'unverified')
    assert.equal(bot().attempts[0].state, 'stopped')
  }
})

test('切换未核实时明确阻塞，人工核实后回到验收流程', t => {
  const { send, host, destination, models, policy, bot, job } = fixture(t)
  send('request.checkpoint', { done: [], pending: ['检查'], locations: [], next: '核对版本' })
  Object.assign(policy, { allowSwitch: true, allowHistory: true })
  destination.capabilities = models.capabilities
  Object.assign(destination.thread, { status: 'idle', activeRunId: null })
  const action = host('host.switch', { target: models.selected }, { destination }, 'plan')
  assert.equal(action.plan.state, 'ready')
  assert.equal(bot().pendingSwitch, true)
  assert.match(bot().next, /配置/)
  assert.ok(!JSON.stringify(bot()).includes(policy.controllerId))
  assert.equal(job().state, 'active')
  host('host.settle', { planId: 'plan', checked: '未发出', stopped: true })
  assert.equal(bot().pendingSwitch, false)
})

test('实际交付固定在完成时的版本和对应证据，记录不代表已通过，明确接受的缺口单列', t => {
  const { db, send, bot, artifact, proof, bind, observe, view } = fixture(t)
  const note = proof({ kind: 'note', location: 'irrelevant.txt' })
  assert.equal(bot().criteria[0].status, 'missing')
  const gap = proof({ kind: 'gap', location: 'reports\\test.txt' })
  assert.equal(bot().criteria[0].status, 'recorded')
  const q = send('decision.open', { question: '接受验证缺口吗？', artifact, purpose: 'gap', criterion })
  send('decision.answer', { decisionId: q.decision.id, answer: 'accept' })
  const { attempt } = bind()
  observe()
  const review = proof({ kind: 'review', attemptId: attempt.id, passed: true })
  send('request.finish', { artifact, result: '只接受缺口', stopped: true })
  db.exec('PRAGMA query_only=ON')
  const result = bot()
  assert.equal(result.holdsWrite, false)
  assert.equal(result.deliveredArtifact, artifact)
  assert.deepEqual(result.criteria, [{ name: criterion, status: 'accepted_gap', evidenceIds: [gap, review] }])
  assert.equal(result.evidence[1].location, 'reports/test.txt')
  assert.equal(result.evidence[0].id, note)
  assert.equal(result.evidence[2].passed, true)
  assert.doesNotMatch(JSON.stringify(result), /decisionId|attemptId|workerId|reviewer|taskId|private-user|fixture-lead/)
  assert.deepEqual(view().data.tasks[0].bot, result)
})

test('在快照中筛除敏感进度及伪装成模型标识的原始数据', t => {
  const { job, send, artifact, bot, view } = fixture(t)
  send('request.checkpoint', { done: ['正常记录', 'Authorization: private-value'], pending: ['检查'],
    next: 'C:\\private-checkpoint', locations: ['reports/readme.txt', '../private', '/tmp/private'] })
  assert.deepEqual(job().progress.locations, ['reports/readme.txt'])
  const names = ['[private-invalid', '["demo",{"token":"private-option"}]', '{"id":"private-model"}',
    'C:\\private-model']
  for (const [i, name] of names.entries()) {
    send('attempt.reserve', { step: '模型' + i, attempt: 1, artifact, role: 'other',
      requested: { instanceId: 'demo', model: name } })
  }
  assert.ok(bot().attempts.every(a => a.requested === null))
  assert.doesNotMatch(JSON.stringify(view().data.tasks), /private|Authorization/)
})

test('面板刷新无需重读清单文件，也不会写入任务库', t => {
  const { db, bot, bind } = fixture(t)
  bind()
  const before = db.prepare('SELECT total_changes() n').get().n
  const open = fs.openSync
  const calls = t.mock.method(fs, 'openSync', (...args) => open(...args))
  db.exec('PRAGMA query_only=ON')
  const first = bot()
  assert.deepEqual(bot(), first)
  assert.equal(db.prepare('SELECT total_changes() n').get().n, before)
  assert.ok(!calls.mock.calls.some(c => String(c.arguments[0]).includes('host-fixture.json')))
})

test('工具失败和独立复核未通过分别提示核实当前版本，后续记录不替代交付验收', t => {
  const { db, ctx, requestId, bot, send, proof, artifact } = fixture(t)
  const tool = { kind: 'tool', command: 'private-test', location: 'checks.txt' }
  const worker = (role, attempt) => {
    const result = send('attempt.reserve', { step: role, role, attempt, artifact })
    const attemptId = result.attempt.id
    send('attempt.record', { attemptId, state: 'succeeded', workerId: 'private-' + role })
    return attemptId
  }
  const check = () => runTask(db, ctx, { v: 1, op: 'delivery.check', requestId }).delivery
  const warnings = () => bot().blockers.join(' ')
  proof({ ...tool, exitCode: 1 })
  assert.ok(check().blockers.some(b => b.code === 'TOOL_FAILED'))
  assert.match(warnings(), /工具验证有失败记录，需核实当前版本/)
  assert.equal(bot().criteria[0].status, 'recorded')
  proof({ kind: 'review', passed: false, attemptId: worker('review', 1) })
  proof({ kind: 'note' })
  assert.ok(check().blockers.some(b => b.code === 'REVIEW_FAILED'))
  assert.match(warnings(), /工具验证有失败记录/)
  assert.match(warnings(), /独立复核有失败记录，需核实当前版本/)
  assert.doesNotMatch(warnings(), /当前版本.*未通过|仍失败|已过期|已解决/)
  proof({ ...tool, exitCode: 0, attemptId: worker('other', 1) })
  assert.doesNotMatch(warnings(), /工具验证有失败记录/)
  assert.match(warnings(), /独立复核有失败记录/)
  proof({ kind: 'review', passed: true, attemptId: worker('review', 2) })
  assert.equal(check().ready, true)
  assert.deepEqual(bot().blockers, [])
  assert.equal(bot().criteria[0].status, 'recorded')
  assert.match(bot().next, /bot task check/)
  assert.deepEqual(bot().evidence.map(e => e.passed), [false, false, null, true, true])
})

test('别的验收项通过不会覆盖失败提示，核实提示不读取成果文件', t => {
  const second = '二次核对'
  const { db, ctx, proof } = fixture(t, { criteria: [criterion, second] })
  const tool = { kind: 'tool', command: 'private-command', location: 'checks.txt', exitCode: 0 }
  proof({ ...tool, passed: false })
  proof({ ...tool, criterion: second })
  db.exec('PRAGMA query_only=ON')
  const open = fs.openSync
  const calls = t.mock.method(fs, 'openSync', (...args) => open(...args))
  const [job] = board(db, { root, selected: ctx.project, viewerId: ctx.userId }).data.tasks
  assert.match(job.bot.blockers.join(''), /有失败记录，需核实当前版本/)
  assert.deepEqual(job.bot.criteria.map(c => c.status), ['recorded', 'recorded'])
  assert.ok(!calls.mock.calls.some(c => String(c.arguments[0]).includes('host-fixture.json')))
})

test('展示证据摘要与安全的相对位置，隐藏绝对路径、凭据、命令和其他项目记录', t => {
  const { bot, proof, send, view, artifact } = fixture(t)
  for (const path of ['D:/private-user/test.txt', '/home/private-file', '\\\\server\\data', 'file:///C:/private',
    '../secrets/a', 'logs/../../private', 'http://localhost:9888/abc', '.env.production', '.git/HEAD',
    'name:a', 'a%2fb', 'dir/credentials.json', 'apiKey=private']) {
    proof({ kind: 'note', location: path })
  }
  proof({ kind: 'note', summary: 'token=private-sensitive' })
  const tool = proof({ kind: 'tool', command: 'private-command', exitCode: 0, location: '测试日志/回归记录.txt' })
  assert.equal(bot().criteria[0].status, 'recorded')
  assert.match(bot().next, /check/)
  send('request.finish', { artifact, result: '检查通过', stopped: true })
  const result = bot()
  assert.equal(result.criteria[0].status, 'passed')
  assert.deepEqual(result.criteria[0].evidenceIds, [tool])
  assert.ok(result.evidence.slice(0, -1).every(e => e.location === null))
  assert.equal(result.evidence.at(-1).location, '测试日志/回归记录.txt')
  const html = snapshot(view().data)
  assert.doesNotMatch(JSON.stringify(view().data.tasks), /private-|credentials\.json|apiKey|token=|file:\/\/\//)
  assert.ok(!html.includes('private-user') && !html.includes('private-command') && !html.includes('private-sensitive'))
})
