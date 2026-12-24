import assert from 'node:assert/strict'
import test from 'node:test'
import { planHandoff, checkHandoff } from '../src/host-handoff.mjs'

const selection = (instanceId, model, options = {}) => ({ instanceId, model, options })
const current = selection('alpha', 'a', { effort: 'fast' })
const next = selection('alpha', 'b', { strict: false, effort: 'deep' })
const other = selection('beta', '["example","other"]', { effort: 'deep' })
const thread = (modelSelection, threadId = 'main') => ({
  modelSelection, threadId, runtimeMode: 'PRIVATE-mode', history: ['PRIVATE-history'],
})
const request = () => ({
  op: 'request.status', state: 'active', mine: true, requestId: 'req', revision: 8,
  goal: 'PRIVATE-goal', criteria: ['PRIVATE-check'], paths: ['PRIVATE/path'], artifact: 'artifact-A',
  progress: { done: ['PRIVATE-done'], pending: ['PRIVATE-check'], locations: ['PRIVATE/path'], next: 'PRIVATE-next' },
  attempts: [{ state: 'succeeded', workerId: 'PRIVATE-worker', summary: 'PRIVATE-log' }],
  decisions: [{ state: 'answered', userId: 'PRIVATE-user' }], recovery: [],
})
const policy = () => ({
  environmentId: 'local', allowedInstances: ['alpha', 'beta'], access: { alpha: 'project', beta: 'project' },
  allowHistory: true, busy: false,
})

test('A05 · 完全相同的选型无需写配置，审查者偏好不得改变主控', () => {
  const status = request()
  const plan = planHandoff(status, current, current, policy())
  assert.equal(plan.state, 'unchanged')
  assert.equal(plan.modelSelection, null)
  assert.equal(checkHandoff(plan, status, current).state, 'unchanged')
  const review = planHandoff(status, current, other, { ...policy(), role: 'review' })
  assert.equal(review.state, 'blocked')
  assert.equal(review.modelSelection, null)
})

test('A06 · 忙碌期间可计划同一实例换模，下一回合核实，选项保留类型并忽略顺序', () => {
  const status = request()
  const proposed = selection('alpha', 'b', [{ id: 'effort', value: 'deep' }, { id: 'strict', value: false }])
  const plan = planHandoff(status, thread(current), proposed, { ...policy(), busy: true, allowHistory: false })
  assert.equal(plan.state, 'ready')
  assert.equal(plan.timing, 'next_turn')
  assert.match(plan.reason, /下一回合/)
  assert.deepEqual(plan.modelSelection, next)
  assert.equal(checkHandoff(plan, status, thread(current)).state, 'unchanged')
  assert.equal(checkHandoff(plan, status, { ...thread(next), status: 'idle', activeRunId: null }).state, 'confirmed')
  assert.equal(checkHandoff(plan, status, thread(selection('alpha', 'b', { strict: 'false', effort: 'deep' }))).state, 'superseded')
  const paramsOnly = planHandoff(status, current, selection('alpha', 'a', { effort: 'deep' }), policy())
  assert.equal(paramsOnly.state, 'ready')
  assert.equal(paramsOnly.timing, 'next_turn')
})

test('A07 · 跨实例必须等待明确空闲，等待时没有可执行配置，空闲时重新制定计划', () => {
  const status = request()
  for (const busy of [true, undefined, null, 'false', 0]) {
    const deferred = planHandoff(status, current, other, { ...policy(), busy })
    assert.equal(deferred.state, 'wait')
    assert.equal(deferred.modelSelection, null)
    assert.match(deferred.reason, /空闲/)
    assert.equal(checkHandoff(deferred, status, other).state, 'stale')
  }
  const plan = planHandoff(status, current, other, policy())
  assert.equal(plan.state, 'ready')
  assert.equal(plan.timing, 'after_idle')
  assert.deepEqual(plan.modelSelection, other)
  assert.equal(plan.resume.doneCount, 1)
  assert.equal(plan.resume.pendingCount, 1)
  const result = checkHandoff(JSON.parse(JSON.stringify(plan)), status, other)
  assert.equal(result.state, 'confirmed')
  assert.doesNotMatch(JSON.stringify([plan, result]), /PRIVATE-/)
})

test('跨实例计划遇到矛盾的宿主状态时，优先保留当前线程', () => {
  for (const observed of [
    { status: 'running' }, { status: 'unknown' }, { activeRunId: 'working' },
    { pendingRequestCount: 1 }, { hasPendingChildRuns: true }, { busy: true },
    { pendingBackgroundTasks: [{ taskId: 'a' }] }, { blockedOnThreadWait: true }, { waitTimedOut: true },
    { pendingQuestionRequestIds: ['b'] }, { workState: 'waiting_for_children' }, { workState: 'working' },
  ]) {
    const plan = planHandoff(request(), { ...thread(current), ...observed }, other, policy())
    assert.equal(plan.state, 'wait')
    assert.equal(plan.modelSelection, null)
  }
  const idle = { ...thread(current), status: 'idle', activeRunId: null, pendingRequestCount: 0 }
  assert.equal(planHandoff(request(), idle, other, policy()).state, 'ready')
})

test('旧版计划不含原回合标记时不能在活动回合中直接确认，空闲后可核实', () => {
  const status = request()
  const old = planHandoff(status, thread(current), next, { ...policy(), busy: true })
  assert.equal(old.priorRunBinding, undefined)
  assert.equal(checkHandoff(old, status, thread(next)).state, 'stale')
  const now = { ...thread(next), activeRunId: 'new-or-old', status: 'running' }
  assert.equal(checkHandoff(old, status, now).code, 'NEXT_TURN_PENDING')
  assert.equal(checkHandoff(old, status, { ...now, status: 'idle', activeRunId: null }).state, 'confirmed')
})

test('独立观察遇到超时、回合信息缺失或矛盾时不能认定新配置生效', () => {
  const status = request()
  const running = { ...thread(current), activeRunId: 'PRIVATE-old', status: 'running' }
  const plan = planHandoff(status, running, next, { ...policy(), busy: true })
  assert.equal(plan.state, 'ready')
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE-old/)
  for (const readback of [
    { status: 'idle', activeRunId: null, waitTimedOut: true },
    { status: 'idle', activeRunId: 'other' },
    { status: 'running' },
  ]) assert.equal(checkHandoff(plan, status, { ...thread(next), ...readback }).state, 'stale')
  assert.equal(checkHandoff(plan, status, { ...running, modelSelection: next }).code, 'NEXT_TURN_PENDING')
  assert.equal(checkHandoff(plan, status, { ...running, activeRunId: 'next', modelSelection: next }).state, 'confirmed')
})

test('独立交接不接受继承值冒充回读，敏感模型和选项不能出现在交接计划中', () => {
  const status = request()
  const allowed = planHandoff(status, thread(current), next, policy())
  const inherited = { inheritedModel: next.model, inheritedProviderInstanceId: next.instanceId,
    inheritedOptions: next.options }
  const values = [inherited, selection('alpha', 'C:\\PRIVATE-model'),
    selection('alpha', 'a', { mode: 'Authorization: PRIVATE-option' }),
    ...['allowHistory', 'authorizationHeader', 'apiKeyValue', 'ACCESS_TOKEN_VALUE', 'clientSecretValue', 'session_id']
      .map(key => selection('alpha', 'a', [{ id: key, value: 'PRIVATE-option' }]))]
  for (const value of values) {
    const blocked = planHandoff(status, thread(current), value, policy())
    assert.equal(blocked.state, 'blocked')
    assert.equal(planHandoff(status, thread(value), next, policy()).state, 'blocked')
    assert.equal(checkHandoff(allowed, status, thread(value)).state, 'stale')
    assert.doesNotMatch(JSON.stringify(blocked), /PRIVATE-/)
  }
})

test('A08 · 历史和项目资料都须明确授权，摘要、未授权或继承伪造均不输出切换配置', () => {
  const status = request()
  for (const patch of [
    { access: { beta: 'summary' } }, { access: { beta: 'none' } }, { access: { beta: 'unknown' } },
    { access: null }, { access: Object.create({ beta: 'project' }) },
    { allowedInstances: [] }, { allowedInstances: ['alpha'] }, { allowedInstances: null },
    { allowedInstances: ['beta'] }, { access: { alpha: 'none', beta: 'project' } },
    { allowHistory: false }, { allowHistory: undefined }, { allowHistory: 'true' },
    { environmentId: '' }, { environmentId: undefined },
  ]) {
    const plan = planHandoff(status, current, other, { ...policy(), ...patch })
    assert.equal(plan.state, 'blocked')
    assert.equal(plan.modelSelection, null)
    assert.equal(checkHandoff(plan, status, other).state, 'stale')
    assert.doesNotMatch(JSON.stringify(plan), /PRIVATE-/)
  }
})

test('读取器提供的伪造当前选型不能触发交接或配置确认', () => {
  const status = request()
  const snapshot = { threadId: 'main' }
  let calls = 0
  Object.defineProperty(snapshot, 'modelSelection', { get() { calls++; return next } })
  const issued = planHandoff(status, thread(current), next, policy())
  assert.equal(planHandoff(status, snapshot, other, policy()).state, 'blocked')
  assert.equal(checkHandoff(issued, status, snapshot).state, 'stale')
  assert.equal(calls, 0)
})

test('所有者变更、非活动状态、存在未结执行或无法核实版本时拒绝切换和确认', () => {
  const status = request()
  const ready = planHandoff(status, current, next, policy())
  for (const change of [
    { mine: false }, { mine: 'true' }, { state: 'queued' }, { state: 'waiting' }, { state: 'completed' },
    { state: 'cancelled' }, { requestId: '' }, { revision: 0 }, { artifact: null }, { artifactError: 'IO' },
    { recovery: undefined }, { recovery: [{ next: 'verify_worker' }] },
    ...['running', 'unknown', 'reserved', 'future'].map(state => ({ attempts: [{ state }] })),
    { decisions: [{ state: 'open' }] }, { needsNewDecision: true }, { paths: [] }, { criteria: [] },
    { v: 2 }, { op: 'request.start' }, { progress: { next: 'missing' } }, { paths: new Array(1) },
  ]) {
    const invalid = { ...status, ...change }
    const plan = planHandoff(invalid, current, next, policy())
    assert.equal(plan.state, 'blocked', JSON.stringify(change))
    assert.equal(plan.modelSelection, null)
    assert.equal(checkHandoff(ready, invalid, next).state, 'stale')
  }
})

test('读取不同环境、不同线程、不同需求或已变更范围时，旧计划失效，不恢复原偏好', () => {
  const status = request()
  const plan = planHandoff(status, current, other, { ...policy(), threadId: 'main' })
  const changed = thread(other)
  assert.equal(checkHandoff(plan, status, changed).state, 'confirmed')
  assert.equal(checkHandoff(plan, status, thread(next)).state, 'superseded')
  for (const observed of [thread(other, 'new'), other, null, { ...changed, environmentId: 'different' },
    thread(null), thread({ model: 'missing-instance' })]) {
    assert.equal(checkHandoff(plan, status, observed).state, 'stale')
  }
  for (const patch of [
    { requestId: 'other' }, { revision: 9 }, { artifact: 'another-artifact' },
    { paths: ['changed'] }, { criteria: ['another'] }, { goal: 'new' },
    { progress: { ...status.progress, next: 'changed' } },
  ]) assert.equal(checkHandoff(plan, { ...status, ...patch }, changed).state, 'stale')
  const mismatch = planHandoff(status, thread(current), other, { ...policy(), threadId: 'different' })
  assert.equal(mismatch.state, 'blocked')
  assert.equal(mismatch.modelSelection, null)
})

test('只输出模型配置，不传递权限、历史或凭据，输入坏格式必须保守拒绝', () => {
  const status = request()
  for (const source of [current, null, { model: 'missing-instance' }]) {
    for (const target of [null, {}, selection('beta', 'b', { api_key: 'PRIVATE-secret' }),
      selection('beta', 'b', { permissionMode: 'full-access' }),
      selection('beta', 'b', { runtimeMode: 'full-access' }),
      selection('beta', 'b', [{ id: 'effort', value: '1' }, { id: 'effort', value: '2' }])]) {
      const blocked = planHandoff(status, source, target, policy())
      assert.equal(blocked.state, 'blocked')
      assert.equal(blocked.modelSelection, null)
      assert.doesNotMatch(JSON.stringify(blocked), /PRIVATE-|full-access/)
    }
  }
  const target = { ...other, runtimeMode: 'full-access', detail: 'PRIVATE-detail' }
  const opts = policy()
  const before = structuredClone([status, current, target, opts])
  const plan = planHandoff(status, current, target, opts)
  assert.deepEqual([status, current, target, opts], before)
  assert.deepEqual(plan.modelSelection, other)
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE-|full-access/)
  plan.modelSelection.model = 'different'
  assert.deepEqual(target, before[2])
  assert.equal(checkHandoff(plan, status, other).state, 'stale')
})

test('内存任务保存真实检查点后才能确认同一版本的交接，执行预留立即使交接失效', async t => {
  const { realpathSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { openStore, write } = await import('../src/store.mjs')
  const { installTaskSchema } = await import('../src/task-store.mjs')
  const { runTask } = await import('../src/tasks.mjs')
  const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
  const db = openStore(':memory:')
  t.after(() => db.close())
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  const ctx = { owner: 'fixture', userId: 'local', root, site: { root, identity: null, repository: null } }
  const { requestId } = runTask(db, ctx, { v: 1, op: 'request.start', operationId: 'start',
    input: { goal: 'PRIVATE-goal', paths: ['package.json'], criteria: ['PRIVATE-check'] } })
  ctx.project = db.prepare('SELECT project FROM requests WHERE id=?').get(requestId).project
  const read = () => runTask(db, ctx, { v: 1, op: 'request.status', requestId })
  const before = planHandoff(read(), thread(current), other, policy())
  assert.equal(before.resume.hasCheckpoint, false)
  runTask(db, ctx, {
    v: 1, requestId, op: 'request.checkpoint', operationId: 'step', expectedRevision: before.revision,
    input: { done: ['PRIVATE-done'], pending: ['PRIVATE-check'], locations: ['package.json'], next: 'PRIVATE-next' },
  })
  const status = read()
  assert.equal(checkHandoff(before, status, thread(other)).state, 'stale')
  const plan = planHandoff(status, thread(current), other, policy())
  assert.equal(plan.resume.hasCheckpoint, true)
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE-|package\.json/)
  assert.equal(checkHandoff(plan, read(), thread(other)).state, 'confirmed')
  runTask(db, ctx, {
    v: 1, requestId, op: 'attempt.reserve', operationId: 'attempt', expectedRevision: plan.revision,
    input: { step: 'review', attempt: 1, role: 'review', artifact: plan.artifact },
  })
  assert.equal(checkHandoff(plan, read(), thread(other)).state, 'stale')
  assert.equal(planHandoff(read(), thread(current), other, policy()).state, 'blocked')
})
