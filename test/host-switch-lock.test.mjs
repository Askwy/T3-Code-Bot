import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runHost, recoverHost } from '../src/host.mjs'
import { identify } from '../src/projects.mjs'
import { openStore, write } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'

const directory = name => realpathSync.native(fileURLToPath(new URL(name, import.meta.url)))
const sample = JSON.parse(readFileSync(new URL('../examples/host-fixture.json', import.meta.url), 'utf8'))
const settled = { stopped: true, checked: '人工核对宿主无待定配置操作，保留用户现状' }
const lock = { code: 'SWITCH_PENDING' }

function fixture(t, route = 'delegate', { shared, root = directory('../'), file = 'package.json' } = {}) {
  const db = shared ?? openStore(':memory:')
  if (!shared) {
    t.after(() => db.close())
    write(db, () => {
      installTaskSchema(db)
      db.exec('PRAGMA user_version=4')
    })
  }
  const { snapshot, policy, destination } = structuredClone(sample)
  const ctx = { project: identify(db, { root, identity: null, repository: null }).tag,
    root, owner: policy.controllerId, userId: 'local' }
  const task = (msg, actor = ctx) => runTask(db, actor, msg)
  const start = operationId => task({ v: 1, op: 'request.start', operationId,
    input: { goal: operationId, paths: [file], criteria: ['模拟验收'] } })
  const { requestId, artifact } = start('original')
  const queued = start('next')
  const read = (id = requestId) => task({ v: 1, op: 'request.status', requestId: id })
  let ordinal = 0
  const msg = (op, input) => ({ v: 1, op, requestId, expectedRevision: read().revision,
    operationId: 'step-' + ++ordinal, input })
  // The evidence is already complete. Only the pending switch may block delivery.
  task(msg('request.checkpoint', { done: ['模拟准备完成'], pending: [], locations: [], next: '复核选型' }))
  task(msg('evidence.add', { artifact, criterion: '模拟验收', kind: 'tool', command: 'fixture',
    summary: '仅模拟成功回执', location: 'fixture', exitCode: 0 }))
  assert.equal(task({ v: 1, op: 'delivery.check', requestId }).delivery.ready, true)
  const current = route === 'delegate' ? snapshot.thread.modelSelection : snapshot.selected
  const target = { ...current, options: { effort: 'high' } }
  const overridden = { ...current, options: { effort: 'normal' } }
  const provider = snapshot.capabilities.providers.find(p => p.providerInstanceId === current.instanceId)
  provider.models[0].options = [{ id: 'effort', values: ['high', 'normal'] }]
  destination.capabilities = snapshot.capabilities
  destination.project.workspaceRoot = root
  if (route === 'thread') {
    policy.threadId = 'standalone'
    Object.assign(destination.thread, { threadId: policy.threadId, status: 'idle', activeRunId: null,
      runCount: 0, itemCount: 0, latestRunId: null, providerInstanceId: current.instanceId, model: current.model })
    Object.assign(destination.selection, { threadId: policy.threadId, modelSelection: current })
  }
  Object.assign(policy, { route, requestId, allowSwitch: true })
  policy.approvedModels.push(target, overridden)
  const host = (envelope, grant = policy, actor = ctx) => runHost(db, actor, grant, envelope)
  const prepare = (chosen = target) => ({ message: msg('host.switch', { target: chosen }),
    destination: structuredClone(destination) })
  const verify = (planId, choice = target) => {
    const observation = structuredClone(destination)
    observation.selection.modelSelection = choice
    if (route === 'delegate') observation.thread.activeRunId = 'fixture-next-turn'
    return { message: msg('host.verify', { planId }), destination: observation }
  }
  const settle = (planId, patch = {}) => ({ message: msg('host.settle', { planId, ...settled, ...patch }) })
  const dispatch = () => ({ snapshot, destination, message: msg('host.dispatch', {
    step: 'review', role: 'review', artifact, attempt: 1, brief: sample.brief,
  }) })
  const finish = () => task(msg('request.finish', { result: '模拟完成', stopped: true, artifact }))
  const cancel = () => task(msg('request.cancel', { reason: '结束模拟', stopped: true }))
  const nextState = () => read(queued.requestId).state
  const recover = (actor = ctx) => recoverHost(db, actor, requestId)
  const delivery = () => task({ v: 1, op: 'delivery.check', requestId }).delivery
  const issue = () => {
    const request = prepare()
    const response = host(request)
    assert.equal(response.plan.state, 'ready')
    assert.equal(response.action.method, 't3_thread_configure')
    assert.equal(response.action.args.threadId, policy.threadId)
    assert.deepEqual(response.action.args.modelSelection, target)
    return request.message.operationId
  }
  return { db, ctx, policy, task, msg, host, read, prepare, verify, settle, dispatch, finish, cancel, nextState,
    recover, delivery, issue, current, target, overridden }
}

function held(f) {
  const before = f.read()
  assert.ok(before.pendingSwitch?.planId)
  const delivery = f.delivery()
  assert.equal(delivery.ready, false)
  assert.ok(delivery.blockers.some(item => item.code === 'SWITCH_PENDING'))
  assert.throws(() => f.host(f.prepare()), lock)
  assert.throws(() => f.host(f.dispatch()), lock)
  assert.throws(f.finish, lock)
  assert.throws(f.cancel, lock)
  assert.equal(f.nextState(), 'queued')
  assert.deepEqual(f.read(), before)
  assert.equal(f.recover().action, null)
}

test('原回合内看到新设置不会释放切换锁，下一回合再核实后才能交付', t => {
  const f = fixture(t)
  const planId = f.issue()
  const early = f.verify(planId)
  early.destination.thread.activeRunId = f.prepare().destination.thread.activeRunId
  const response = f.host(early)
  assert.equal(response.check.code, 'NEXT_TURN_PENDING')
  assert.equal(response.next, 'verify')
  assert.equal(response.action, null)
  held(f)
  assert.equal(f.host(early).reused, true)
  const verified = f.host(f.verify(planId))
  assert.equal(verified.check.state, 'confirmed')
  assert.equal(f.read().pendingSwitch, null)
  assert.equal(f.finish().state, 'completed')
})

for (const route of ['delegate', 'thread']) {
  test(route + ' · 配置命令未核实前不能重复换模、派工、交付或释放队列', t => {
    const f = fixture(t, route)
    const id = f.issue()
    held(f)
    const confirmation = f.verify(id)
    const verified = f.host(confirmation)
    assert.equal(verified.check.state, 'confirmed')
    assert.equal(verified.action, null)
    const replay = f.host(confirmation)
    assert.equal(replay.action, null)
    assert.equal(replay.reused, true)
    assert.equal(f.read().pendingSwitch, null)
    assert.equal(f.delivery().ready, true)
    assert.equal(f.finish().state, 'completed')
    assert.equal(f.nextState(), 'active')
  })

  test(route + ' · 未生效、另行改选和观察失效均保留待核实状态，确认后才可派工', t => {
    const f = fixture(t, route)
    const id = f.issue()
    const wrong = f.verify(id)
    wrong.destination.selection.runtimeMode = 'full-access'
    for (const [req, state] of [
      [f.verify(id, f.current), 'unchanged'], [f.verify(id, f.overridden), 'superseded'], [wrong, 'stale'],
    ]) {
      const result = f.host(req)
      assert.equal(result.check.state, state)
      assert.equal(result.action, null)
      assert.equal(f.recover().handoff.state, state)
      assert.equal(f.read().pendingSwitch.planId, id)
      held(f)
    }
    const confirmation = f.host(f.verify(id))
    assert.equal(confirmation.check.state, 'confirmed')
    assert.equal(f.read().pendingSwitch, null)
    const dispatched = f.host(f.dispatch())
    assert.equal(dispatched.action.method, route === 'delegate' ? 'delegate_task' : 't3_thread_send')
  })

  test(route + ' · 人工结清核对原绑定、主控授权与停止依据，不能释放另一项切换', t => {
    const f = fixture(t, route)
    const id = f.issue()
    const initial = f.read()
    for (const patch of [
      { stopped: false }, { stopped: 'true' }, { checked: ' ' }, { checked: null }, { planId: 'unknown' },
    ]) assert.throws(() => f.host(f.settle(id, patch)))
    for (const changes of [
      { environmentId: 'another-env' }, { projectId: 'another-project' }, { threadId: 'another-thread' },
      { controllerId: 'different' }, { requestId: 'unrelated' },
    ]) assert.throws(() => f.host(f.settle(id), { ...f.policy, ...changes }))
    assert.deepEqual(f.read(), initial)
    const observation = f.verify(id, f.overridden)
    assert.equal(f.host(observation).check.state, 'superseded')
    const request = f.settle(id)
    const result = f.host(request)
    assert.equal(result.action, null)
    assert.equal(result.check.state, 'resolved')
    assert.equal(result.mayDispatch, false)
    assert.equal(f.read().pendingSwitch, null)
    assert.equal(f.recover().handoff.state, 'resolved')

    const next = f.issue()
    assert.notEqual(id, next)
    for (const previous of [request, observation]) {
      const replay = f.host(previous)
      assert.equal(replay.reused, true)
      assert.equal(replay.action, null)
      assert.equal(f.read().pendingSwitch.planId, next)
    }
    assert.throws(() => f.host(f.settle(id)), { code: 'SWITCH_UNVERIFIED' })
    assert.throws(() => f.host(f.verify(id)), { code: 'SWITCH_UNVERIFIED' })
    held(f)
    assert.equal(f.host(f.settle(next)).action, null)
    assert.equal(f.cancel().state, 'cancelled')
    assert.equal(f.nextState(), 'active')
  })

  test(route + ' · 收窄选型权限后仍可结清原配置和停止已绑定执行，但不能生成新配置或派工', t => {
    const f = fixture(t, route)
    const id = f.issue()
    const narrowed = { ...f.policy, allowSwitch: false, approvedModels: [] }
    const settlement = f.settle(id)
    const cleared = f.host(settlement, narrowed)
    assert.equal(cleared.action, null)
    assert.equal(cleared.check.state, 'resolved')
    assert.equal(f.host(settlement, narrowed).action, null)
    assert.equal(f.read().pendingSwitch, null)
    assert.throws(() => f.host(f.prepare(), narrowed))
    assert.throws(() => f.host(f.dispatch(), narrowed))
    assert.equal(f.read().attempts.length, 0)

    // Only the unmodified original grant can authorize a new execution.
    const request = f.dispatch()
    const ticket = f.host(request)
    const dispatchId = request.message.operationId
    const receipt = route === 'delegate' ? sample.receipt : {
      threadId: f.policy.threadId, runId: 'test-run', status: 'starting', delivery: 'started',
    }
    const result = f.host({ message: f.msg('host.bind', { dispatchId, clientRequestId: ticket.clientRequestId }),
      receipt })
    const stop = f.host({ message: f.msg('host.cancel', { dispatchId }) }, narrowed)
    assert.equal(stop.action.method, route === 'delegate' ? 'task_cancel' : 't3_thread_interrupt')
    assert.equal(stop.action.args.taskId ?? stop.action.args.runId, result.attempt.taskId)
    assert.throws(f.cancel, { code: 'ATTEMPT_PENDING' })
    const resolved = f.host({ message: f.msg('host.resolve', {
      dispatchId, state: 'stopped', checked: '演练中核实原执行已经停止',
    }) }, narrowed)
    assert.equal(resolved.action, null)
    assert.equal(resolved.attempt.state, 'stopped')
    assert.equal(f.cancel().state, 'cancelled')
  })

  test(route + ' · 接管不代替选型确认，只有新主控能在原线程范围结清', t => {
    const f = fixture(t, route)
    const id = f.issue()
    const owner = 'next-controller'
    const actor = { ...f.ctx, owner, previousOwner: f.ctx.owner, previousState: 'inactive' }
    const grant = { ...f.policy, controllerId: owner }
    const transfer = f.task(f.msg('request.takeover', { stopped: true, checked: '演练中确认旧主控已停' }), actor)
    assert.equal(transfer.mine, true)
    assert.equal(f.read().pendingSwitch.planId, id)
    assert.throws(() => f.host(f.settle(id)), { code: 'NOT_OWNER' })
    assert.throws(() => f.host(f.settle(id), { ...grant, threadId: owner }, actor), { code: 'SWITCH_UNVERIFIED' })
    const cancel = () => f.task(f.msg('request.cancel', { reason: '交接完成', stopped: true }), actor)
    assert.throws(cancel, lock)
    assert.equal(f.nextState(), 'queued')
    const result = f.host(f.settle(id), grant, actor)
    assert.equal(result.action, null)
    assert.equal(result.check.state, 'resolved')
    assert.equal(f.recover(actor).handoff.state, 'resolved')
    assert.equal(cancel().state, 'cancelled')
    assert.equal(f.nextState(), 'active')
  })
}

test('只有可执行配置产生待核实操作，保持原选型或等待空闲都不占用额外权限', t => {
  const f = fixture(t)
  const unchanged = f.host(f.prepare(f.current))
  assert.equal(unchanged.plan.state, 'unchanged')
  assert.equal(unchanged.action, null)
  const waiting = f.host(f.prepare(sample.snapshot.selected), { ...f.policy, allowHistory: true })
  assert.equal(waiting.plan.state, 'wait')
  assert.equal(waiting.action, null)
  assert.equal(f.read().pendingSwitch, null)
  assert.equal(f.delivery().ready, true)
  assert.equal(f.cancel().state, 'cancelled')
})

test('同一宿主线程的未决配置跨需求阻止重复下发，原需求结清后才允许接续', t => {
  const first = fixture(t, 'thread', { root: directory('../src/'), file: 'host.mjs' })
  const second = fixture(t, 'thread', { shared: first.db, root: directory('../examples/'), file: 'host-fixture.json' })
  assert.notEqual(first.ctx.project, second.ctx.project)
  assert.equal(first.policy.threadId, second.policy.threadId)
  assert.equal(first.policy.environmentId, second.policy.environmentId)
  assert.equal(second.read().state, 'active')
  const firstId = first.issue()
  const before = second.read()
  const request = second.prepare()
  assert.throws(() => second.host(request), lock)
  assert.throws(() => second.host(second.dispatch()), lock)
  assert.deepEqual(second.read(), before)
  assert.equal(first.host(first.settle(firstId)).check.state, 'resolved')
  const secondId = request.message.operationId
  assert.equal(second.host(request).action.method, 't3_thread_configure')
  // Operation identifiers are scoped to one request even when they coincide.
  assert.equal(firstId, secondId)
  assert.equal(second.read().pendingSwitch.planId, secondId)
  assert.equal(second.host(second.verify(secondId)).check.state, 'confirmed')
  assert.equal(second.read().pendingSwitch, null)
})
