import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runHost, recoverHost } from '../src/host.mjs'
import { identify } from '../src/projects.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'
import { normalizeReceipt, cancelReceipt } from '../src/host-receipt.mjs'
import { openStore, write } from '../src/store.mjs'
import { attemptsFor, installAttempts, recordAttempt, reserveAttempt } from '../src/attempts.mjs'

const model = '["lab-provider","demo-model"]'
const provider = 'lab'
const taskId = 'node:delegated-task:command%3Amcp%3AT'
const workerId = 'thread:delegated-task:command%3Amcp%3AT'
const requested = { instanceId: provider, model, options: { effort: 'low' } }
const actual = { instanceId: provider, model, options: {} }
const pending = {
  taskId, childThreadId: workerId, childNodeId: taskId, childRunId: 'run-1',
  providerInstanceId: provider, model, executedModel: null,
  status: 'starting', workState: 'working', hasPendingChildRuns: false,
  pendingApproval: null, hasPendingQuestion: false, waitTimedOut: false,
  latestTerminalRunId: null, latestTerminalStatus: null,
}
const final = {
  ...pending, status: 'completed', executedModel: model, workState: 'result_available',
  latestTerminalStatus: 'completed', latestTerminalRunId: 'run-1',
}
const initial = { id: 'a', channel: 't3', requested, state: 'reserved', taskId: null, workerId: null, actual: null }
const running = { ...initial, state: 'running', taskId, workerId }
const ended = { ...running, state: 'succeeded', actual }
const secret = 'PRIVATE-VALUE-DO-NOT-ECHO'

function noSuccess(result) {
  assert.notEqual(result.input?.state, 'succeeded')
  assert.notEqual(result.next, 'settled')
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE-VALUE-DO-NOT-ECHO/)
}

test('真实 ID 按字面匹配，回执严格投影，未把目录和请求参数写成实际模型参数', () => {
  const attempt = Object.freeze(structuredClone(initial))
  const started = normalizeReceipt(attempt, Object.freeze({ ...pending,
    options: [{ id: 'effort', value: 'low' }], summary: secret, link: secret }))
  assert.equal(started.next, 'wait')
  assert.equal(started.verification, 'unverified')
  assert.deepEqual(started.input, { attemptId: 'a', state: 'running', taskId, workerId })
  assert.doesNotMatch(JSON.stringify(started), /PRIVATE-VALUE/)
  const receipt = Object.freeze({ ...final, summary: secret, raw: secret,
    latestTerminalSummary: secret, options: [{ id: 'access_token', value: secret }] })
  const end = normalizeReceipt(running, receipt)
  assert.equal(end.next, 'settled')
  assert.equal(end.verification, 'confirmed')
  assert.equal(end.input.state, 'succeeded')
  assert.deepEqual(end.input.actual, actual)
  assert.doesNotMatch(JSON.stringify(end), /PRIVATE-VALUE|effort/)
  assert.deepEqual(attempt, initial)
  assert.deepEqual(normalizeReceipt(running, receipt), end)
})

test('目录选型、请求值和早期观察不能替代当前完整终态的 executedModel', () => {
  for (const executedModel of [null, undefined, '', ' ', ['x'], 9]) {
    for (const a of [running, { ...running, actual }]) {
      const r = normalizeReceipt(a, { ...final, executedModel })
      noSuccess(r)
      assert.equal(r.next, 'verify')
      assert.equal(r.verification, 'unverified')
      assert.equal(r.input?.actual, undefined)
    }
  }
  for (const executedModel of ['DEMO-MODEL', 'demo-model', '["lab-provider", "demo-model"]', secret]) {
    const r = normalizeReceipt(running, { ...final, executedModel })
    noSuccess(r)
    assert.equal(r.verification, 'mismatch')
    assert.equal(r.input?.actual, undefined)
  }
})

test('其他任务、线程和实例的回执不写入，已绑定的真实模型不被替换', () => {
  for (const entry of [
    { taskId: secret }, { childThreadId: secret }, { providerInstanceId: secret },
    { childRunId: 'another', latestTerminalRunId: 'run-1' }, { latestTerminalStatus: 'cancelled' },
  ]) {
    const r = normalizeReceipt(running, { ...final, ...entry })
    noSuccess(r)
    assert.equal(r.input, null)
    assert.equal(r.verification, 'mismatch')
  }
  const previous = { ...running, actual: { ...actual, model: 'other' } }
  assert.equal(normalizeReceipt(previous, final).input, null)
  for (const ref of [null, {}, 'raw-json', [], { ...final, taskId: null },
    { ...final, providerInstanceId: null }, { ...final, childThreadId: '\n' + secret }]) {
    const r = normalizeReceipt(initial, ref)
    assert.equal(r.input, null)
    noSuccess(r)
  }
  for (const a of [null, {}, { ...initial, channel: 'native' }, { ...running, requested: null }]) {
    assert.equal(normalizeReceipt(a, final).input, null)
  }
})

test('委派排队、启动、运行、等待均保留未结状态，不能沿用前一轮结果', () => {
  for (const status of ['queued', 'starting', 'running', 'waiting']) {
    const result = normalizeReceipt(initial, { ...pending, status,
      latestTerminalStatus: 'completed', latestTerminalRunId: 'run-0' })
    assert.equal(result.next, 'wait')
    assert.equal(result.input.state, 'running')
    assert.equal(result.input.taskId, taskId)
    assert.equal(result.input.actual, undefined)
    noSuccess(result)
  }
  const lateThread = normalizeReceipt(initial, { ...pending, childThreadId: null })
  assert.equal(lateThread.input.taskId, taskId)
  assert.equal(lateThread.input.workerId, undefined)
})

test('父回合结束但存在任一未结信号时，不能据此放行', () => {
  for (const status of ['completed', 'failed', 'cancelled', 'interrupted']) {
    for (const extra of [
      { hasPendingChildRuns: true }, { workState: 'working' }, { workState: 'waiting_for_children' },
      { hasPendingQuestion: true }, { pendingApproval: { requestId: secret } }, { waitTimedOut: true },
    ]) {
      const r = normalizeReceipt(running, { ...final, status, latestTerminalStatus: status, ...extra })
      noSuccess(r)
      assert.equal(r.next, 'wait')
      assert.equal(r.verification, 'unverified')
      assert.equal(r.input?.actual, undefined)
      assert.equal(r.hostRunId, final.childRunId)
      assert.ok(!r.input || r.input.state === 'running')
    }
  }
})

test('活动回执的模型名只是中间值，迟到的 runId 仍要绑定，实际模型只能由完整终态确认', () => {
  for (const status of ['queued', 'starting', 'running', 'waiting']) {
    const early = { ...pending, status, executedModel: model }
    const binding = normalizeReceipt(initial, early)
    assert.equal(binding.verification, 'unverified')
    assert.equal(binding.hostRunId, early.childRunId)
    assert.deepEqual(binding.input, { attemptId: initial.id, state: 'running', taskId, workerId })
    const later = normalizeReceipt(running, early)
    assert.equal(later.verification, 'unverified')
    assert.equal(later.input, null)
    assert.equal(later.hostRunId, early.childRunId)
  }
  const done = normalizeReceipt(running, final)
  assert.equal(done.verification, 'confirmed')
  assert.deepEqual(done.input.actual, actual)
})

for (const executedModel of [null, 'not-the-authorized-model']) {
  test('终态模型' + (executedModel ? '不符' : '缺失') + '后人工核实停止，恢复时不展示早期模型', t => {
    const db = openStore(':memory:')
    t.after(() => db.close())
    write(db, () => {
      installTaskSchema(db)
      db.exec('PRAGMA user_version=4')
    })
    const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
    const path = 'examples/host-fixture.json'
    const sample = JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'))
    sample.destination.project.workspaceRoot = root
    const project = identify(db, { root, identity: null, repository: null }).tag
    const ctx = { project, root, owner: sample.policy.controllerId, userId: 'fixture-user' }
    const first = runTask(db, ctx, { v: 1, op: 'request.start', operationId: 'start',
      input: { goal: '执行模型核实', criteria: ['不误报'], paths: [path] } })
    const { requestId, artifact } = first
    const policy = { ...sample.policy, requestId }
    let revision = first.revision
    function send(op, operationId, input, extra) {
      const message = { v: 1, requestId, expectedRevision: revision, op, operationId, input }
      const result = runHost(db, ctx, policy, { message, ...extra })
      revision = result.revision
      return result
    }
    const dispatchId = 'dispatch'
    const grant = send('host.dispatch', dispatchId,
      { step: 'review', attempt: 1, role: 'review', artifact, brief: sample.brief },
      { snapshot: sample.snapshot, destination: sample.destination })
    const bind = send('host.bind', 'bind', { dispatchId, clientRequestId: grant.clientRequestId },
      { receipt: { ...sample.receipt, executedModel: sample.snapshot.selected.model } })
    const end = send('host.observe', 'end', { dispatchId }, { receipt: { ...sample.final, executedModel } })
    const stopped = send('host.resolve', 'resolve',
      { dispatchId, state: 'stopped', checked: '离线演练，已核实没有运行中的任务' })
    const [saved] = recoverHost(db, ctx, requestId).attempts
    assert.equal(saved.state, 'stopped')
    assert.equal(saved.hostRunId, sample.final.childRunId)
    assert.equal(saved.actual, null)
    assert.equal(saved.verification, executedModel ? 'mismatch' : 'unverified')
    assert.equal(bind.verification, 'unverified')
    assert.equal(end.attempt.state, 'unknown')
    assert.equal(stopped.attempt.state, 'stopped')
    for (const phase of [bind, end, stopped]) assert.equal(phase.attempt.actual, null)
  })
}

test('未知状态、终态字段缺失和类型错误不产生成功或停止回执', () => {
  for (const patch of [
    { status: 'unknown' }, { status: '' }, { status: null }, { status: 'COMPLETED' },
    { hasPendingChildRuns: 'false' }, { hasPendingQuestion: undefined },
    { pendingApproval: undefined }, { waitTimedOut: 0 }, { workState: null },
    { childThreadId: null }, { taskId: '' },
  ]) {
    const result = normalizeReceipt(running, { ...final, ...patch })
    noSuccess(result)
    assert.notEqual(result.input?.state, 'stopped')
  }
})

test('绑定任务的失败或中断可收尾，但取消回执本身不能终结执行', () => {
  for (const status of ['failed', 'interrupted', 'cancelled']) {
    const r = normalizeReceipt(running, { ...final, status, latestTerminalStatus: status,
      executedModel: null, summary: secret })
    assert.equal(r.next, 'settled')
    assert.equal(r.input.state, status === 'failed' ? 'failed' : 'stopped')
    assert.ok(r.input.checked)
    assert.equal(r.verification, 'unverified')
    assert.doesNotMatch(JSON.stringify(r), /PRIVATE-VALUE/)
  }
  for (const status of ['cancel_requested', 'cancelled', 'interrupted', 'failed', 'completed']) {
    const r = cancelReceipt(running, { status, taskId })
    assert.equal(r.input, null)
    assert.equal(r.next, status === 'cancel_requested' ? 'cancel_pending' : 'verify')
    assert.equal(r.verification, 'unverified')
  }
  for (const receipt of [{ status: 'cancel_requested', taskId: secret }, null, {}, { status: 'bad', taskId }]) {
    const r = cancelReceipt(running, receipt)
    assert.equal(r.input, null)
    assert.equal(r.next, 'verify')
    noSuccess(r)
  }
  assert.equal(cancelReceipt(initial, { status: 'cancel_requested', taskId }).next, 'verify')
})

test('晚到、重复、乱序回执均不能改写已结束的尝试', () => {
  for (const state of ['succeeded', 'failed', 'stopped', 'not_sent']) {
    for (const receipt of [pending, final, { ...final, status: 'failed' }]) {
      assert.equal(normalizeReceipt({ ...ended, state }, receipt).input, null)
    }
    assert.equal(cancelReceipt({ ...ended, state }, { taskId, status: 'cancel_requested' }).input, null)
  }
  assert.equal(normalizeReceipt(running, pending).input, null)
})

test('未知或矛盾的回合与身份不能成为已核实结果，数据对象不执行访问器', () => {
  for (const patch of [
    { childRunId: 8, latestTerminalRunId: 8 },
    { latestTerminalRunId: '' }, { childRunId: ' ' },
    { latestTerminalRunId: undefined, childRunId: {} },
  ]) noSuccess(normalizeReceipt(running, { ...final, ...patch }))
  const withMissingWorker = normalizeReceipt(running, { ...final, childThreadId: null })
  assert.equal(withMissingWorker.verification, 'unverified')
  assert.equal(withMissingWorker.input?.actual, undefined)
  let readings = 0
  const forbidden = { get() { readings++; return secret } }
  const value = Object.defineProperties({ ...final }, { summary: forbidden, options: forbidden })
  assert.equal(normalizeReceipt(running, value).input.state, 'succeeded')
  for (const name of ['taskId', 'providerInstanceId', 'executedModel', 'childRunId']) {
    noSuccess(normalizeReceipt(running, Object.defineProperty({ ...final }, name, forbidden)))
  }
  noSuccess(normalizeReceipt(running, new Proxy(final, { get: forbidden.get })))
  assert.equal(readings, 0)
})

function trial(t) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  const row = { id: 'r', owner: 'main', revision: 1 }
  const apply = fn => {
    const result = write(db, () => fn(db, row))
    if (!result.reused) row.revision++
    return result
  }
  write(db, () => {
    installAttempts(db)
    db.exec(`INSERT INTO projects (tag,root,created) VALUES ('p','work','now');
      INSERT INTO requests (id,project,owner,goal,roots,state,risk,created,updated)
      VALUES ('r','p','main','检查','[]','active','normal','now','now')`)
  })
  apply(() => reserveAttempt(db, row, { step: 'review', attempt: 1, artifact: 'v1',
    channel: 't3', role: 'review', requested }))
  const read = () => attemptsFor(db, row.id)[0]
  const accept = r => {
    const observation = normalizeReceipt(read(), r)
    if (observation.input) apply(() => recordAttempt(db, row, observation.input))
    return observation
  }
  return { read, accept }
}

test('P2 实际写入 · 启动、重复、模型未知、核实恢复，最后拒绝晚到回执', t => {
  const { read, accept } = trial(t)
  accept(pending)
  const bound = read()
  assert.equal(bound.state, 'running')
  assert.equal(bound.taskId, taskId)
  assert.equal(bound.workerId, workerId)
  assert.equal(bound.actual, null)
  assert.equal(accept(pending).input, null)
  assert.equal(accept({ ...final, childThreadId: secret }).input, null)
  assert.deepEqual(read(), bound)
  const unknown = accept({ ...final, executedModel: null })
  assert.equal(unknown.next, 'verify')
  assert.equal(read().state, 'unknown')
  assert.equal(read().actual, null)
  const result = accept(final)
  assert.equal(result.next, 'settled')
  assert.ok(result.input.checked)
  const settled = read()
  assert.equal(settled.state, 'succeeded')
  assert.deepEqual(settled.actual, actual)
  assert.deepEqual(settled.requested, requested)
  for (const duplicate of [pending, final]) assert.equal(accept(duplicate).input, null)
  assert.deepEqual(read(), settled)
})

test('P2 实际写入 · 取消简报和仍有后续工作的父回合均不能释放', t => {
  const { read, accept } = trial(t)
  accept(pending)
  assert.equal(cancelReceipt(read(), { taskId, status: 'cancel_requested' }).input, null)
  const stop = { ...final, status: 'cancelled', latestTerminalStatus: 'cancelled', executedModel: null }
  assert.equal(accept({ ...stop, hasPendingChildRuns: true }).next, 'wait')
  assert.equal(read().state, 'running')
  const stopped = accept(stop)
  assert.equal(stopped.next, 'settled')
  assert.equal(read().state, 'stopped')
  assert.equal(read().actual, null)
})

test('迟到的启动通知或超时等待不能把已经待核实的执行重新标为运行', t => {
  const { read, accept } = trial(t)
  accept(pending)
  accept({ ...final, executedModel: null })
  const unknown = read()
  for (const late of [pending, { ...final, waitTimedOut: true }]) {
    const observed = accept(late)
    assert.equal(observed.input, null)
    assert.deepEqual(read(), unknown)
  }
  assert.equal(accept(final).next, 'settled')
})

test('已知任务缺少子线程时可核实取消或失败，未知任务不能凭同名模型被认领', () => {
  const result = { ...final, status: 'failed', latestTerminalStatus: 'failed',
    childThreadId: null, executedModel: null }
  assert.equal(normalizeReceipt(initial, result).input, null)
  assert.equal(normalizeReceipt(running, result).input.state, 'failed')
  assert.equal(cancelReceipt(running, { status: 'wait', taskId }).next, 'verify')
  const known = { ...running, actual: { ...actual, options: { behavior: false } } }
  assert.equal(normalizeReceipt(known, final).input.actual, undefined)
})

test('1.5.2 · 只有任务号而缺少回合的终态不能用于确认成功', () => {
  noSuccess(normalizeReceipt(initial, { ...final, childRunId: null, latestTerminalRunId: null }))
})
