import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { recoverHost, runHost } from '../src/host.mjs'
import { identify } from '../src/projects.mjs'
import { openStore, write } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'

const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
const path = 'examples/host-fixture.json'
const sample = JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'))
const A = sample.policy.controllerId
const B = 'fixture-next'
const dispatchId = 'dispatch'
const checked = '已核对原调用和执行现场'

function noAction(result) {
  assert.equal(result.action, null)
  assert.equal(result.mayDispatch, false)
}

function fixture(t, route = 'delegate') {
  const db = openStore(':memory:')
  t.after(() => db.close())
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  const project = identify(db, { root, identity: null, repository: null }).tag
  const context = owner => ({ project, root, userId: 'offline', owner })
  let ctx = context(A)
  const task = message => runTask(db, ctx, message)
  const start = operationId => task({ v: 1, op: 'request.start', operationId,
    input: { goal: operationId, paths: [path], criteria: ['核实移交前的执行'] } })
  const { requestId, artifact } = start('first')
  const queuedId = start('next').requestId
  const status = (id = requestId) => task({ v: 1, op: 'request.status', requestId: id })
  const recover = () => recoverHost(db, ctx, requestId)
  const msg = (op, operationId, input) => ({
    v: 1, op, operationId, input, requestId, expectedRevision: status().revision,
  })
  const { policy, snapshot, destination, brief, receipt } = structuredClone(sample)
  policy.requestId = requestId
  destination.project.workspaceRoot = root
  const thread = route === 'thread'
  if (thread) {
    const threadId = 'fixture-standalone'
    const { instanceId: providerInstanceId, model } = snapshot.selected
    Object.assign(policy, { route, threadId })
    Object.assign(destination.thread, { threadId, providerInstanceId, model, status: 'idle',
      activeRunId: null, latestRunId: null, runCount: 0, itemCount: 0 })
    Object.assign(destination.selection, { threadId, modelSelection: snapshot.selected })
  }
  // Only inspect the returned action. All receipts come from the offline fixture.
  const grant = () => ({ ...policy, controllerId: ctx.owner })
  const host = (packet, approval = grant(), actor = ctx) => runHost(db, actor, approval, packet)
  const dispatch = { snapshot, destination, message: msg('host.dispatch', dispatchId,
    { step: 'review', role: 'review', attempt: 1, artifact, brief }) }
  const ticket = host(dispatch)
  assert.equal(ticket.action.method, thread ? 't3_thread_send' : 'delegate_task')
  const bind = () => host({ message: msg('host.bind', 'bind', { dispatchId, clientRequestId: ticket.clientRequestId }),
    receipt: thread ? { threadId: policy.threadId, runId: receipt.childRunId, delivery: 'started', status: 'starting' }
      : receipt })
  const cancel = () => task(msg('request.cancel', 'cancel', { reason: '结束离线演练', stopped: true }))
  const resolve = state => ({ message: msg('host.resolve', 'resolve', { dispatchId, state, checked }) })

  function transfer(owner) {
    const next = context(owner)
    const moved = runTask(db, { ...next, previousOwner: ctx.owner, previousState: 'inactive' },
      msg('request.takeover', 'to-' + owner, { stopped: true, checked: '已核实原主控停止写入' }))
    assert.equal(moved.mine, true)
    assert.equal(status().mine, false)
    ctx = next
    assert.equal(status().mine, true)
    noAction(recover())
  }

  function refuse(fn, label) {
    const before = status()
    const count = () => db.prepare('SELECT count(*) AS n FROM bot_operations').get().n
    const operations = count()
    assert.throws(fn, error => typeof error.code === 'string' && error.action == null && !error.mayDispatch, label)
    assert.deepEqual(status(), before, label)
    assert.equal(count(), operations, label)
    assert.equal(status(queuedId).state, 'queued')
    noAction(recover())
  }

  function settle(state) {
    const before = status().attempts[0]
    const packet = resolve(state)
    const result = host(packet)
    noAction(result)
    assert.equal(result.next, 'settled')
    assert.equal(result.attempt.state, state)
    assert.equal(result.attempt.checked, checked)
    assert.equal(result.attempt.owner, A)
    for (const key of ['id', 'taskId', 'workerId', 'actual']) assert.deepEqual(result.attempt[key], before[key])
    assert.deepEqual(status().attempts, [result.attempt])
    assert.deepEqual(status().recovery, [])
    assert.equal(recover().attempts[0].next, 'settled')
    noAction(host(packet))
    assert.equal(status(queuedId).state, 'queued')
    assert.equal(cancel().state, 'cancelled')
    assert.equal(status(queuedId).state, 'active')
  }
  return { task, context, policy, status, msg, grant, host, dispatch, ticket, bind, cancel, resolve,
    transfer, refuse, settle }
}

for (const [initial, bound, outcome] of [
  ['reserved', false, 'not_sent'], ['reserved', false, 'stopped'],
  ['running', true, 'stopped'], ['unknown', true, 'stopped'],
  ['unknown', false, 'not_sent'], ['unknown', false, 'stopped'],
]) {
  test('delegate · A→B ' + initial + (bound ? ' 已绑定' : ' 未绑定') + '，核实 ' + outcome + ' 后释放队列', t => {
    const f = fixture(t)
    if (bound) assert.equal(f.bind().attempt.state, 'running')
    if (initial === 'unknown') f.host({ message: f.msg('host.lost', 'lost', { dispatchId }) })
    f.transfer(B)
    assert.equal(f.status().attempts[0].state, initial)
    assert.equal(f.grant().controllerId, B)
    assert.equal(f.grant().threadId, A)
    f.refuse(f.cancel, '未结清不能释放')
    f.refuse(() => f.task(f.msg('attempt.record', 'manual', {
      attemptId: f.ticket.attempt.id, state: outcome, checked,
    })), 'P2 不接受手填回执')
    f.refuse(() => f.host({ message: f.msg('host.resolve', 'unchecked', { dispatchId, state: outcome }) }), '缺少核实依据')
    f.refuse(() => f.host({ message: f.msg('host.resolve', 'blank', {
      dispatchId, state: outcome, checked: '   ',
    }) }), '空白核实依据')
    if (bound) f.refuse(() => f.host(f.resolve('not_sent')), '已绑定不能改为未发出')
    f.settle(outcome)
  })
}

test('delegate · 核实必须由现主控授权，仍绑定原线程、项目、环境和派工路径', t => {
  const f = fixture(t)
  f.bind()
  f.transfer(B)
  const packet = f.resolve('stopped')
  f.refuse(() => f.host(packet, f.policy, f.context(A)), '旧主控')
  f.refuse(() => f.host(packet, f.grant(), f.context('other')), '其他主控冒用 B 的授权')
  f.refuse(() => f.host(packet, f.policy), 'B 沿用 A 的授权')
  for (const patch of [{ controllerId: 'other' }, { threadId: B }, { threadId: 'wrong-thread' },
    { projectId: 'wrong-project' }, { environmentId: 'wrong-environment' }, { route: 'thread' }]) {
    f.refuse(() => f.host(packet, { ...f.grant(), ...patch }), JSON.stringify(patch))
  }
  f.settle('stopped')
})

test('delegate · 接管后旧预留不能重发、补绑成功回执或跳过核实', t => {
  const f = fixture(t)
  f.transfer(B)
  f.refuse(() => f.host(f.dispatch), '重放原派工')
  f.refuse(() => f.host({ ...f.dispatch, message: f.msg('host.dispatch', 'resend', f.dispatch.message.input) }), '重发')
  f.refuse(() => f.host({ message: f.msg('host.bind', 'late', {
    dispatchId, clientRequestId: f.ticket.clientRequestId,
  }), receipt: sample.final }), '迟到的成功回执')
  for (const state of ['succeeded', 'failed', 'running', 'unknown']) {
    f.refuse(() => f.host(f.resolve(state)), state)
  }
})

for (const route of ['delegate', 'thread']) {
  test(route + ' · 接管后只能核实，不能拿旧绑定取消任务或登记失联', t => {
    const f = fixture(t, route)
    f.bind()
    f.transfer(B)
    for (const op of ['host.cancel', 'host.lost']) {
      f.refuse(() => f.host({ message: f.msg(op, op, { dispatchId }) }), op)
    }
  })
}

test('delegate · 移交前已请求取消，B 不能凭取消简报或终态回执代替核实', t => {
  const f = fixture(t)
  f.bind()
  const cancelId = 'cancel-host'
  const { clientRequestId } = f.host({ message: f.msg('host.cancel', cancelId, { dispatchId }) })
  f.transfer(B)
  f.refuse(() => f.host({ message: f.msg('host.cancelAck', 'ack', { dispatchId, cancelId, clientRequestId }),
    receipt: { taskId: sample.receipt.taskId, status: 'cancel_requested' } }), '取消简报')
  const stopped = { ...sample.final, status: 'cancelled', latestTerminalStatus: 'cancelled', executedModel: null }
  for (const receipt of [sample.final, stopped]) {
    f.refuse(() => f.host({ message: f.msg('host.observe', 'observe', { dispatchId }), receipt }), receipt.status)
  }
  f.settle('stopped')
})

test('delegate · A→B→A 后，即使主控标识相同也不能把原执行确认为成功', t => {
  const f = fixture(t)
  f.bind()
  f.transfer(B)
  f.transfer(A)
  assert.deepEqual(f.grant(), f.policy)
  f.refuse(() => f.host({ message: f.msg('host.observe', 'observe', { dispatchId }), receipt: sample.final }))
  f.refuse(() => f.host(f.resolve('succeeded')))
  noAction(f.host(f.dispatch))
  f.settle('stopped')
})

test('delegate · A→B→A 后不得再次使用原执行身份发出取消动作', t => {
  const f = fixture(t)
  f.bind()
  f.transfer(B)
  f.transfer(A)
  f.refuse(() => f.host({ message: f.msg('host.cancel', 'cancel-host', { dispatchId }) }))
})

test('thread · B 保留独立线程和原回合的绑定，核实已停止后可以释放', t => {
  const f = fixture(t, 'thread')
  const running = f.bind().attempt
  assert.equal(running.workerId, f.policy.threadId)
  assert.equal(running.taskId, sample.receipt.childRunId)
  f.transfer(B)
  for (const threadId of [A, B, 'wrong-thread']) {
    f.refuse(() => f.host(f.resolve('stopped'), { ...f.grant(), threadId }), threadId)
  }
  f.refuse(() => f.host(f.resolve('not_sent')))
  f.settle('stopped')
})
