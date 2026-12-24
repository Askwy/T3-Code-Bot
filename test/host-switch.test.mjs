import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSwitch, verifySwitch } from '../src/host-switch.mjs'

const current = { instanceId: 'one', model: 'alpha', options: { strict: false } }
const next = { instanceId: 'one', model: 'alpha', options: { strict: true } }
const other = { instanceId: 'two', model: '["vendor","next"]', options: { level: 'high' } }
const userOverride = { ...other, options: { level: 'low' } }

function fixture() {
  const status = {
    v: 1, op: 'request.status', requestId: 'r', artifact: 'v1', revision: 5, mine: true, state: 'active',
    goal: 'PRIVATE-goal', paths: ['PRIVATE-path'], criteria: ['PRIVATE-check'],
    progress: { done: ['PRIVATE-done'], pending: ['PRIVATE-pending'], locations: [], next: 'PRIVATE-next' },
    recovery: [], attempts: [], decisions: [],
  }
  const policy = {
    environmentId: 'local', projectId: 'p', threadId: 't', controllerId: 'main', route: 'thread',
    workspaceRoot: 'D:/PRIVATE-work/App', access: { one: 'project', two: 'project' },
    allowedInstances: ['one', 'two'], approvedModels: structuredClone([current, next, other]),
    allowHistory: true, allowSwitch: true,
  }
  const host = {
    environmentId: 'local', project: { id: 'p', workspaceRoot: 'd:\\PRIVATE-work\\APP\\' },
    thread: {
      threadId: 't', projectId: 'p', status: 'idle', activeRunId: null, pendingRequestCount: 0,
      parentThreadId: null, providerInstanceId: 'one', model: 'alpha', runtimeMode: 'approval-required',
      messages: ['PRIVATE-chat'],
    },
    selection: {
      threadId: 't', runtimeMode: 'approval-required',
      modelSelection: { ...current, options: [{ id: 'strict', value: false }] },
    },
    capabilities: {
      runtimeMode: 'full-access',
      providers: [current, other].map((s, i) => ({
        providerInstanceId: s.instanceId, driverKind: 'any', displayName: '同名实例',
        canRunChildTask: true, canRunCrossProviderChildTask: true, constraints: [],
        models: [{
          id: s.model, label: 'PRIVATE-label',
          options: i ? [{ id: 'level', values: ['low', 'high'] }] : [{ id: 'strict', values: [false, true] }],
        }],
      })),
    },
  }
  function select(ref) {
    host.selection.modelSelection = structuredClone(ref)
    Object.assign(host.thread, { providerInstanceId: ref.instanceId, model: ref.model })
  }
  const plan = (target = other) => prepareSwitch(status, policy, host, { target })
  const verify = candidate => verifySwitch(status, policy, host, candidate)
  return { status, policy, host, plan, select, verify }
}

function blocked(result) {
  assert.ok(['blocked', 'wait'].includes(result.state), JSON.stringify(result))
  assert.equal(result.modelSelection, null)
  assert.match(result.code, /^[A-Z_]+$/)
  assert.match(result.reason, /\p{Script=Han}/u)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE-/)
}

test('T3 独立线程 · 选型按完整参数授权，主控的权限模式不会被转入配置', () => {
  const { status, host, policy, plan, select, verify } = fixture()
  const before = structuredClone({ status, host, policy })
  const ready = plan()
  assert.equal(ready.state, 'ready')
  assert.equal(ready.timing, 'after_idle')
  assert.deepEqual(ready.modelSelection, other)
  assert.deepEqual({ status, host, policy }, before)
  assert.doesNotMatch(JSON.stringify(ready), /PRIVATE-|full-access|approval-required/)
  assert.equal(verify(ready).state, 'unchanged')
  assert.equal(plan(current).state, 'unchanged')
  select(other)
  const ok = verify(JSON.parse(JSON.stringify(ready)))
  assert.equal(ok.state, 'confirmed')
  assert.equal(ok.modelSelection, undefined)
  select(userOverride)
  assert.equal(verify(ready).state, 'superseded')
  assert.doesNotMatch(JSON.stringify(verify(ready)), /PRIVATE-/)
})

test('A06/A07 · 同实例参数调整下一回合生效，跨实例等待，旧 wait 不构成授权', () => {
  const { host, policy, plan, select, verify } = fixture()
  policy.route = 'delegate'
  policy.controllerId = 't'
  host.capabilities.runtimeMode = 'approval-required'
  Object.assign(host.thread, { status: 'running', activeRunId: 'live' })
  const same = plan(next)
  assert.equal(same.state, 'ready')
  assert.equal(same.timing, 'next_turn')
  assert.deepEqual(same.modelSelection, next)
  const wait = plan()
  assert.equal(wait.state, 'wait')
  blocked(wait)
  Object.assign(host.thread, { status: 'idle', activeRunId: null })
  select(next)
  assert.equal(verify(same).state, 'confirmed')
  assert.equal(verify(wait).state, 'stale')
  assert.equal(plan().state, 'ready')
})

test('A06 · 原回合内配置虽已改变，仍须等原回合结束或下一回合读回', () => {
  const f = fixture()
  Object.assign(f.host.thread, { status: 'running', activeRunId: 'PRIVATE-original' })
  const issued = f.plan(next)
  assert.equal(issued.state, 'ready')
  assert.doesNotMatch(JSON.stringify(issued), /PRIVATE-/)
  f.select(next)
  const early = f.verify(issued)
  assert.equal(early.state, 'unchanged')
  assert.equal(early.code, 'NEXT_TURN_PENDING')
  assert.match(early.reason, /原回合/)
  assert.match(issued.priorRunBinding, /^[a-f0-9]{64}$/)
  const altered = structuredClone(issued)
  delete altered.priorRunBinding
  assert.equal(f.verify(altered).state, 'stale')
  assert.equal(f.verify({ ...issued, priorRunBinding: 'a'.repeat(64) }).state, 'stale')
  f.host.thread.activeRunId = 'PRIVATE-later'
  assert.equal(f.verify(issued).state, 'confirmed')
  Object.assign(f.host.thread, { status: 'idle', activeRunId: null })
  assert.equal(f.verify(issued).state, 'confirmed')
  const fromIdle = f.plan(current)
  f.select(current)
  Object.assign(f.host.thread, { status: 'running', activeRunId: 'PRIVATE-later' })
  assert.equal(f.verify(fromIdle).state, 'confirmed')
})

test('核对当前、目标、批准清单及读回中的敏感标识和选型，不把名单当作授权字段白名单', () => {
  const marker = 'PRIVATE-option'
  for (const key of ['userToken', 'sessionId', 'vendor_api_key', 'authorizationHeader', 'allowSwitch', 'approvalMode', '运行权限']) {
    for (const where of ['current', 'target', 'approval', 'verify']) {
      const f = fixture()
      const original = f.plan()
      const ref = { ...(where === 'current' ? current : other), options: { [key]: marker } }
      const provider = f.host.capabilities.providers[where === 'current' ? 0 : 1]
      provider.models[0].options.push({ id: key, values: [marker] })
      if (where === 'current' || where === 'verify') f.select(ref)
      if (where === 'verify') {
        assert.equal(f.verify(original).state, 'stale')
      } else {
        if (where === 'target' || where === 'approval') f.policy.approvedModels.push(ref)
        blocked(f.plan(where === 'target' ? ref : other))
      }
    }
  }
  const f = fixture()
  const valid = { ...next, options: { max_tokens: '1024' } }
  f.policy.approvedModels.push(valid)
  f.host.capabilities.providers[0].models[0].options.push({ id: 'max_tokens', values: ['1024'] })
  assert.equal(f.plan(valid).state, 'ready')
})

test('A08 · 任一资料范围、凭据、线程、目录或授权漂移会使读回失效', () => {
  const changes = [
    ({ policy }) => { policy.allowSwitch = false },
    ({ policy }) => { policy.allowHistory = false },
    ({ policy }) => { policy.access.two = 'summary' },
    ({ policy }) => { policy.allowedInstances = ['one'] },
    ({ policy }) => { policy.approvedModels = [current, next] },
    ({ policy }) => { policy.environmentId = 'remote' },
    ({ host }) => { host.project.id = 'moved' },
    ({ host }) => { host.project.workspaceRoot = 'D:/PRIVATE-work/other' },
    ({ host }) => { host.project.trackedFolders = [{ path: 'D:/PRIVATE-work/other' }] },
    ({ host }) => { host.thread.threadId = 'different' },
    ({ host }) => { host.selection.threadId = 'different' },
    ({ host }) => { host.thread.parentThreadId = 'child' },
    ({ host }) => { host.thread.runtimeMode = host.selection.runtimeMode = 'full-access' },
    ({ host }) => { host.capabilities.providers[1].constraints = ['PRIVATE-constraint'] },
    ({ host }) => { host.capabilities.providers[1].models[0].options[0].values = ['low'] },
    ({ status }) => { status.artifact = 'changed' },
    ({ status }) => { status.progress = null },
  ]
  for (const change of changes) {
    const sample = fixture()
    const ready = sample.plan()
    sample.select(other)
    change(sample)
    const result = sample.verify(ready)
    assert.equal(result.state, 'stale', change.toString())
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE-/)
  }
})

test('拒绝越界和未获准的完整模型或参数，不能回退到同名候选', () => {
  for (const patch of [
    { allowSwitch: false }, { allowSwitch: undefined }, { allowSwitch: 'true' },
    { controllerId: '' }, { controllerId: 't' }, { route: 'delegate' }, { route: 'unknown' },
    { environmentId: 'other' }, { projectId: 'p2' }, { threadId: 't2' },
    { approvedModels: [] }, { approvedModels: [current, userOverride] },
    { access: { one: 'project', two: 'summary' } }, { access: { two: 'project' } },
    { workspaceRoot: 'D:/' }, { workspaceRoot: 'D:/PRIVATE-work/stale/../App' },
  ]) {
    const { policy, plan } = fixture()
    Object.assign(policy, patch)
    blocked(plan())
  }
  const { status, policy, host, plan } = fixture()
  blocked(plan(userOverride))
  blocked(plan({ ...other, options: {} }))
  blocked(plan({ ...other, runtimeMode: 'full-access' }))
  blocked(prepareSwitch(status, policy, host, { target: other, extra: 'PRIVATE-text' }))
  policy.approvedModels.push({ ...other, options: { level: true } })
  blocked(plan({ ...other, options: { level: true } }))
  host.capabilities.providers[1].runtimeModes = ['full-access']
  blocked(plan())
})

test('宿主元数据矛盾、待处理批准、未结后台任务或非顶层线程不能输出设置', () => {
  for (const patch of [
    { status: 'idle', activeRunId: 'run' }, { status: 'running', activeRunId: null },
    { status: 'unknown' }, { activeRunId: undefined }, { pendingRequestCount: undefined },
    { pendingRequestCount: 1 }, { pendingApproval: { token: 'PRIVATE-permission' } },
    { pendingBackgroundTasks: [{ taskId: 'PRIVATE-task' }] }, { pendingQuestionRequestIds: ['ask'] },
    { waitTimedOut: true }, { waitTimedOut: 'false' }, { workState: 'working' },
    { workState: 'waiting_for_children' }, { workState: 'future' }, { busy: true },
    { hasPendingChildRuns: true }, { blockedOnThreadWait: true }, { hasPendingQuestion: true },
    { projectId: 'elsewhere' }, { threadId: 'elsewhere' }, { parentThreadId: 'p' },
    { parentThreadId: undefined }, { relationshipToParent: 'fork' }, { readOnly: true },
    { delegatedFrom: {} }, { archived: true }, { archivedAt: 'old' }, { deletedAt: 'old' }, { runtimeMode: 'full-access' },
    { worktreePath: 'D:/PRIVATE-work/elsewhere' }, { model: 'different' }, { providerInstanceId: 'two' },
  ]) {
    const { host, plan } = fixture()
    Object.assign(host.thread, patch)
    blocked(plan())
    blocked(plan(next))
  }
  const { host, plan } = fixture()
  host.thread.pendingBackgroundTasks = null
  host.thread.pendingQuestionRequestIds = []
  host.project.trackedFolders = [{ path: 'D:/private-work/app' }]
  assert.equal(plan().state, 'ready')
})

test('检查点未落盘、未结操作和记录过期都会停止切换，不能以更新后的策略替换原意', () => {
  const { status, policy, plan, verify } = fixture()
  const ready = plan()
  policy.approvedModels.reverse()
  policy.allowedInstances.reverse()
  assert.equal(verify(ready).state, 'unchanged')
  policy.approvedModels.push(userOverride)
  assert.equal(verify(ready).state, 'stale')
  status.recovery.push({ state: 'unknown' })
  blocked(plan())
  status.recovery = []
  status.progress = null
  blocked(plan())
})

test('完整授权仅适用于当前需求，拒绝继承值替代配置回读或伪造其他环境的能力', () => {
  const changes = [
    ({ policy }) => { policy.requestId = 'wrong-request' },
    ({ policy }) => { policy.v = 2 },
    ({ host }) => { host.capabilities.environmentId = 'remote' },
    ({ host }) => { host.capabilities.features = { threadManagement: false } },
    ({ host }) => { host.selection.modelSelection = {
      inheritedProviderInstanceId: 'one', inheritedModel: 'alpha',
      inheritedOptions: [{ id: 'strict', value: false }],
    } },
    ({ host }) => { host.thread.pendingApproval = { kind: 'command' } },
    ({ host }) => { host.thread.pendingRequestCount = undefined },
    ({ host }) => { host.project.trackedFolders = null },
    ({ host }) => { host.thread.hasPendingQuestion = 0 },
  ]
  for (const mutate of changes) {
    const sample = fixture()
    const ready = sample.plan()
    mutate(sample)
    blocked(sample.plan())
    assert.equal(sample.verify(ready).state, 'stale', mutate.toString())
  }
})

test('目录和模型选项类型错误时输出静态拒绝说明，不包含底层信息', () => {
  const { host, plan, verify } = fixture()
  const ready = plan()
  host.capabilities.providers[1].models.push({ id: 'PRIVATE-duplicate', options: { mode: 'PRIVATE-mode' } })
  blocked(plan())
  const observed = verify(ready)
  assert.equal(observed.state, 'stale')
  assert.doesNotMatch(JSON.stringify(observed), /PRIVATE-/)
})

test('选型内部字段不应触发读取器，权限与线程是静态结构化输入', () => {
  const f = fixture()
  const plan = f.plan()
  let calls = 0
  Object.defineProperty(f.host.selection.modelSelection, 'model', {
    get() { calls++; return current.model },
  })
  blocked(f.plan())
  assert.equal(f.verify(plan).state, 'stale')
  assert.equal(calls, 0)
})

test('不调用宿主快照上的读取器，也不把额外原始字段复制给目标', () => {
  const { host, policy, plan, verify } = fixture()
  const original = plan()
  let calls = 0
  const getter = { get() { calls++; return 'PRIVATE-raw-data' } }
  Object.defineProperty(host.thread, 'pendingRequestCount', getter)
  blocked(plan())
  assert.equal(verify(original).state, 'stale')
  Object.defineProperty(policy, 'access', getter)
  blocked(plan())
  assert.equal(calls, 0)
})

test('独立线程用 P2 同一份需求演练完整交接，不真实发出命令', async t => {
  const { realpathSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { openStore, write } = await import('../src/store.mjs')
  const { installTaskSchema } = await import('../src/task-store.mjs')
  const { runTask } = await import('../src/tasks.mjs')
  const { runHost, recoverHost } = await import('../src/host.mjs')
  const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
  const db = openStore(':memory:')
  t.after(() => db.close())
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  const { host, policy, select } = fixture()
  host.project.workspaceRoot = root
  const ctx = { owner: policy.controllerId, userId: 'fixture', root, site: { root, identity: null, repository: null } }
  const initial = runTask(db, ctx, { v: 1, op: 'request.start', operationId: 'start',
    input: { goal: 'PRIVATE-requirement', paths: ['package.json'], criteria: ['PRIVATE-scope'] } })
  ctx.project = db.prepare('SELECT project FROM requests WHERE id=?').get(initial.requestId).project
  const requestId = initial.requestId
  const mark = runTask(db, ctx, {
    v: 1, requestId, op: 'request.checkpoint', operationId: 'checkpoint', expectedRevision: initial.revision,
    input: { done: [], pending: ['PRIVATE-case'], locations: [], next: 'PRIVATE-next' },
  })
  const { workspaceRoot, ...grant } = policy
  Object.assign(grant, { v: 1, requestId })
  const request = { message: { v: 1, op: 'host.switch', requestId, operationId: 'plan',
    expectedRevision: mark.revision, input: { target: next } }, destination: host }
  const result = runHost(db, ctx, grant, request)
  assert.equal(result.plan.state, 'ready')
  assert.equal(result.action.method, 't3_thread_configure')
  assert.equal(result.action.args.threadId, policy.threadId)
  assert.deepEqual(result.action.args.modelSelection, next)
  assert.ok(!Object.hasOwn(result.action.args, 'runtimeMode'))
  assert.equal(runHost(db, ctx, grant, request).action, null)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE-|package\.json/)
  select(next)
  const verify = { message: { v: 1, op: 'host.verify', requestId, operationId: 'read',
    expectedRevision: result.revision, input: { planId: 'plan' } }, destination: host }
  const confirmed = runHost(db, ctx, grant, verify)
  assert.equal(confirmed.check.state, 'confirmed')
  assert.equal(confirmed.action, null)
  assert.equal(recoverHost(db, ctx, requestId).handoff.state, 'confirmed')
})
