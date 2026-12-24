import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runHost, recoverHost } from '../src/host.mjs'
import { identify } from '../src/projects.mjs'
import { openStore, write } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'

const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
const path = 'examples/host-fixture.json'

function fixture(t) {
  const sample = JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'))
  const db = openStore(':memory:')
  t.after(() => db.close())
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  const project = identify(db, { root, identity: null, repository: null }).tag
  const ctx = { project, root, owner: sample.policy.controllerId, userId: 'offline' }
  const task = message => runTask(db, ctx, message)
  const first = task({ v: 1, op: 'request.start', operationId: 'start',
    input: { goal: '核对宿主回执', paths: [path], criteria: ['交叉复核'] } })
  const { requestId, artifact } = first
  const policy = { ...sample.policy, requestId }
  sample.destination.project.workspaceRoot = root
  const status = () => task({ v: 1, op: 'request.status', requestId })
  const recover = () => recoverHost(db, ctx, requestId)
  const msg = (op, operationId, input) =>
    ({ v: 1, op, operationId, input, requestId, expectedRevision: status().revision })
  const dispatch = (operationId = 'job', attempt = 1) => ({
    snapshot: sample.snapshot, destination: sample.destination,
    message: msg('host.dispatch', operationId, { step: 'audit', role: 'review', attempt, artifact, brief: sample.brief }),
  })
  const send = (packet, rules = policy, controller = ctx) => runHost(db, controller, rules, packet)
  const bind = (grant, receipt = sample.receipt) => ({
    message: msg('host.bind', 'attach', { dispatchId: grant.operationId, clientRequestId: grant.clientRequestId }),
    receipt,
  })
  const observe = (receipt = sample.final, id = 'result') =>
    ({ message: msg('host.observe', id, { dispatchId: 'job' }), receipt })
  // Failed authorizations may not leave a new reservation, log or operation key.
  function refuse(fn, code) {
    const before = status()
    const n = db.prepare('SELECT count(*) n FROM bot_operations').get().n
    assert.throws(fn, { code })
    assert.deepEqual(status(), before)
    assert.equal(db.prepare('SELECT count(*) n FROM bot_operations').get().n, n)
  }
  return { db, first, ctx, sample, policy, status, task, recover, msg, dispatch, send, bind, observe, refuse }
}

function noAction(value) {
  assert.equal(value.mayDispatch, false)
  assert.equal(value.action, null)
}

test('首次派工才携带动作，重复提交同一操作号只给原回执，跨接口不能复用标识', t => {
  const { send, dispatch, task, msg, recover, status, refuse, first } = fixture(t)
  const pkt = dispatch()
  const grant = send(pkt)
  assert.equal(grant.mayDispatch, true)
  assert.equal(grant.action.args.clientRequestId, grant.clientRequestId)
  assert.equal(grant.attempt.channel, 't3')
  assert.equal(grant.revision, first.revision + 1)
  for (let i = 0; i < 10; i++) {
    const replay = send(structuredClone(pkt))
    noAction(replay)
    assert.equal(replay.attempt.id, grant.attempt.id)
    assert.equal(replay.reused, true)
  }
  const altered = structuredClone(pkt)
  altered.message.input.brief = '另一件工作'
  refuse(() => send(altered), 'OPERATION_CONFLICT')
  refuse(() => task(msg('request.cancel', 'job', { reason: '旧操作号', stopped: true })), 'OPERATION_CONFLICT')
  assert.equal(status().attempts.length, 1)
  assert.equal(status().revision, grant.revision)
  noAction(recover())
  assert.equal(recover().attempts[0].next, 'verify_effect')
})

test('主控、身份、修订号与明确的模型批准都不可省略，失败不消费原操作号', t => {
  const { send, dispatch, ctx, policy, first, status, refuse, sample } = fixture(t)
  const pkt = dispatch()
  const other = { ...ctx, owner: 'other' }
  refuse(() => send(pkt, { ...policy, controllerId: other.owner, threadId: other.owner }, other), 'NOT_OWNER')
  refuse(() => send(pkt, policy, { ...ctx, userId: 'other' }), 'REQUEST_NOT_FOUND')
  refuse(() => send(pkt, { ...policy, approvedModels: [sample.snapshot.thread.modelSelection] }), 'MODEL_NOT_APPROVED')
  const old = structuredClone(pkt)
  old.message.expectedRevision--
  refuse(() => send(old), 'REVISION_CONFLICT')
  assert.equal(status().revision, first.revision)
  assert.equal(send(pkt).mayDispatch, true)
})

test('绑定前后拒绝普通 attempt.record，错误回执不会改变任务或中止合法回执', t => {
  const { send, dispatch, task, msg, bind, observe, refuse, sample, status } = fixture(t)
  const grant = send(dispatch())
  const forge = () => task(msg('attempt.record', 'direct', {
    attemptId: grant.attempt.id, state: 'succeeded', workerId: 'forged', taskId: 'forged', actual: sample.snapshot.selected,
  }))
  refuse(forge, 'HOST_RECEIPT_REQUIRED')
  refuse(() => send(observe()), 'RECEIPT_UNBOUND')
  refuse(() => send(bind({ ...grant, clientRequestId: 'wrong' })), 'RECEIPT_UNBOUND')
  const initial = bind(grant)
  const running = send(initial)
  assert.equal(running.attempt.state, 'running')
  assert.equal(running.attempt.actual, null)
  assert.equal(running.attempt.taskId, sample.receipt.taskId)
  assert.equal(running.attempt.workerId, sample.receipt.childThreadId)
  noAction(send(initial))
  refuse(forge, 'HOST_RECEIPT_REQUIRED')
  for (const patch of [{ taskId: 'wrong' }, { childThreadId: 'wrong' }, { providerInstanceId: 'wrong' }]) {
    refuse(() => send(observe({ ...sample.final, ...patch })), 'RECEIPT_MISMATCH')
  }
  refuse(() => send(observe({ ...sample.final, model: 'wrong' })), 'MODEL_MISMATCH')
  const completed = observe()
  const confirmed = send(completed)
  assert.equal(confirmed.verification, 'confirmed')
  assert.deepEqual(confirmed.attempt.actual, sample.snapshot.selected)
  assert.equal(confirmed.attempt.state, 'succeeded')
  noAction(send(completed))
  refuse(() => send(observe(sample.final, 'late')), 'ATTEMPT_CLOSED')
  assert.equal(status().revision, confirmed.revision)
})

test('宿主说明、原始摘要与日志不保存在回执、事件、任务或恢复结果中', t => {
  const { db, sample, send, dispatch, bind, observe, recover, status } = fixture(t)
  const secret = 'only-in-memory-private-fixture'
  sample.snapshot.metadata = { internal: secret }
  sample.receipt.trace = { remote: secret }
  sample.final.summary = secret
  sample.final.latestTerminalSummary = secret
  const pkt = dispatch()
  pkt.message.input.brief += secret
  const grant = send(pkt)
  assert.ok(grant.action.args.task.includes(secret))
  const running = send(bind(grant))
  const done = send(observe())
  const outputs = [running, done, send(pkt), recover(), status()]
  for (const value of outputs) {
    assert.ok(!JSON.stringify(value).includes(secret))
    assert.ok(!JSON.stringify(value).includes(sample.brief))
  }
  for (const table of ['requests', 'activity', 'bot_operations', 'bot_attempts', 'bot_requests']) {
    const stored = JSON.stringify(db.prepare('SELECT * FROM ' + table).all())
    assert.ok(!stored.includes(secret), table)
    assert.ok(!stored.includes(sample.brief), table)
    assert.ok(!stored.includes('delegate_task'), table)
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('回执丢失后先核实，恢复不重派，未发出记录仍计入原调用预算', t => {
  const { send, dispatch, msg, policy, recover, refuse, status } = fixture(t)
  policy.maxCalls = 1
  const grant = send(dispatch())
  const lost = send({ message: msg('host.lost', 'lost', { dispatchId: grant.operationId }) })
  assert.equal(lost.attempt.state, 'unknown')
  noAction(recover())
  assert.equal(recover().attempts[0].next, 'verify_effect')
  refuse(() => send(dispatch('next', 2)), 'EFFECT_UNKNOWN')
  const resolve = state => send({ message: msg('host.resolve', 'resolve', {
    state, dispatchId: grant.operationId, checked: '本地模拟核实未发出',
  }) })
  refuse(() => resolve('succeeded'), 'INVALID_RESOLUTION')
  assert.equal(resolve('not_sent').attempt.state, 'not_sent')
  refuse(() => send(dispatch('next', 2)), 'CALL_LIMIT')
  assert.equal(status().attempts.length, 1)
  assert.equal(recover().attempts[0].next, 'settled')
})

test('绑定后失联不等于失败，缺少实际模型或子任务未停止时保留未知状态', t => {
  const { send, dispatch, bind, msg, sample, recover, observe, status, refuse } = fixture(t)
  const grant = send(dispatch())
  send(bind(grant))
  send({ message: msg('host.lost', 'lost', { dispatchId: 'job' }) })
  const missing = send(observe({ ...sample.final, executedModel: null }, 'missing'))
  assert.equal(missing.verification, 'unverified')
  assert.equal(status().attempts[0].state, 'unknown')
  assert.equal(recover().attempts[0].next, 'verify_model')
  const pending = send(observe({ ...sample.final, hasPendingChildRuns: true }, 'pending'))
  assert.equal(pending.attempt.state, 'unknown')
  refuse(() => send({ message: msg('host.resolve', 'skip', {
    dispatchId: 'job', state: 'not_sent', checked: '不能抹去已绑定的宿主任务',
  }) }), 'ATTEMPT_TRANSITION')
  const end = send(observe())
  assert.equal(end.attempt.state, 'succeeded')
  assert.equal(recover().attempts[0].next, 'settled')
  assert.deepEqual(end.attempt.actual, grant.attempt.requested)
})

test('宿主显示完成但没有实际执行模型时，不能伪造通过或释放队列', t => {
  const { send, dispatch, bind, observe, msg, task, refuse, sample, recover } = fixture(t)
  const grant = send(dispatch())
  send(bind(grant))
  const result = send(observe({ ...sample.final, executedModel: null }))
  assert.equal(result.next, 'verify')
  assert.equal(result.attempt.state, 'unknown')
  assert.equal(result.attempt.actual, null)
  refuse(() => task(msg('request.cancel', 'cancel', { reason: '停止', stopped: true })), 'EFFECT_UNKNOWN')
  const confirmed = send({ message: msg('host.resolve', 'checked', {
    dispatchId: 'job', state: 'stopped', checked: '独立核对模拟任务已停止',
  }) })
  assert.equal(confirmed.attempt.state, 'stopped')
  assert.equal(recover().attempts[0].state, 'stopped')
  noAction(confirmed)
})
