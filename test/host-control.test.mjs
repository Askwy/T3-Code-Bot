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
const sample = JSON.parse(readFileSync(new URL('../examples/host-fixture.json', import.meta.url), 'utf8'))
const dispatchId = 'dispatch'
const cancelId = 'cancel-host'
const ends = { reason: '停止离线演练', stopped: true }

function memory() {
  const db = openStore(':memory:')
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  return db
}

// Drop all live database handles. Reload only committed rows, including their
// order, into a fresh in-memory journal. No host side effects are executed.
function restart(db) {
  const tables = ['projects', 'locations', 'requests', 'activity', 'bot_requests', 'bot_attempts', 'bot_operations']
  const saved = tables.map(name => [name, db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all()])
  db.close()
  const restored = memory()
  write(restored, () => {
    for (const [name, rows] of saved) {
      for (const row of rows) {
        const values = Object.values(row)
        restored.prepare('INSERT INTO ' + name + ' VALUES (' + values.map(() => '?').join(',') + ')').run(...values)
      }
    }
  })
  assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(), [])
  return restored
}

function fixture(t, route) {
  let db = memory()
  t.after(() => db.close())
  const { policy, snapshot, destination, receipt, final, brief } = structuredClone(sample)
  const thread = route === 'thread'
  const { instanceId: providerInstanceId, model } = snapshot.selected
  const runId = receipt.childRunId
  const threadId = thread ? 't3-standalone' : receipt.childThreadId
  destination.project.workspaceRoot = root
  if (thread) {
    Object.assign(policy, { route, threadId })
    Object.assign(destination.thread, { threadId, providerInstanceId, model, status: 'idle', activeRunId: null,
      runCount: 0, itemCount: 0, latestRunId: null })
    Object.assign(destination.selection, { threadId, modelSelection: snapshot.selected })
  }
  const project = identify(db, { root, identity: null, repository: null }).tag
  const ctx = { project, root, owner: policy.controllerId, userId: 'fixture-user' }
  const task = (message, context = ctx) => runTask(db, context, message)
  function start(key) {
    return task({ v: 1, op: 'request.start', operationId: key, input: {
      goal: key, criteria: ['停止后接力'], paths: ['examples/host-fixture.json'],
    } })
  }
  const { requestId, artifact } = start('first')
  policy.requestId = requestId
  const queuedId = start('next').requestId
  const status = (id = requestId) => task({ v: 1, op: 'request.status', requestId: id })
  const message = (op, operationId, input) => ({
    v: 1, op, operationId, requestId, expectedRevision: status().revision, input,
  })
  const host = (envelope, grant = policy) => runHost(db, ctx, grant, envelope)
  const stop = () => task(message('request.cancel', 'cancel-request', ends))
  const recover = () => recoverHost(db, ctx, requestId)
  const dispatch = { snapshot, destination, message: message('host.dispatch', dispatchId,
    { step: 'review', role: 'review', attempt: 1, artifact, brief }) }
  const ticket = host(dispatch)
  const first = thread ? { threadId, runId, delivery: 'started', status: 'starting' } : receipt
  const taskId = thread ? runId : receipt.taskId
  const bind = (value = first, clientRequestId = ticket.clientRequestId) => host({
    message: message('host.bind', 'bind', { dispatchId, clientRequestId }), receipt: value,
  })
  const cancel = (id = cancelId) => ({ message: message('host.cancel', id, { dispatchId }) })
  const ack = thread ? { threadId, runId, status: 'interrupt_requested' } :
    { taskId, status: 'cancel_requested' }
  const acknowledge = (id, clientRequestId, receipt = ack) => host({
    message: message('host.cancelAck', id, { dispatchId, cancelId, clientRequestId }), receipt,
  })
  const terminal = thread ? {
    thread: { ...destination.thread, latestRunId: runId, runCount: 1, status: 'interrupted' },
    recentRuns: [{ threadId, runId, providerInstanceId, model, status: 'interrupted' }],
  } : { ...final, status: 'cancelled', latestTerminalStatus: 'cancelled', executedModel: null }
  const observe = (id, value = terminal) => host({
    message: message('host.observe', id, { dispatchId }), receipt: value,
  })
  const reload = () => { db = restart(db) }
  const queueState = () => status(queuedId).state
  return { policy, status, queueState, message, task, host, recover, dispatch, ticket, first, taskId, threadId,
    bind, stop, cancel, ack, acknowledge, terminal, observe, reload }
}

for (const route of ['delegate', 'thread']) {
  const thread = route === 'thread'
  test(route + ' · 回执丢失时先核实，未绑定不能停止，迟到的首份回执不能触发重发', t => {
    const f = fixture(t, route)
    assert.equal(f.ticket.mayDispatch, true)
    assert.equal(f.ticket.action.method, thread ? 't3_thread_send' : 'delegate_task')
    assert.throws(() => f.host(f.cancel()), { code: 'UNBOUND_TASK' })
    assert.throws(() => f.bind(f.first, 'other-client'), { code: 'RECEIPT_UNBOUND' })
    const lost = f.host({ message: f.message('host.lost', 'lost', { dispatchId }) })
    assert.equal(lost.attempt.state, 'unknown')
    f.reload()
    const recovery = f.recover()
    assert.equal(recovery.action, null)
    assert.equal(recovery.attempts[0].next, 'verify_effect')
    assert.equal(recovery.attempts[0].mayDispatch, false)
    assert.doesNotMatch(JSON.stringify(recovery), /图钉|工作区|fixture-running/)
    const duplicate = f.host(f.dispatch)
    assert.equal(duplicate.reused, true)
    assert.equal(duplicate.action, null)
    assert.equal(duplicate.mayDispatch, false)
    assert.throws(() => f.stop(), { code: 'EFFECT_UNKNOWN' })
    const bound = f.bind()
    assert.equal(bound.attempt.taskId, f.taskId)
    assert.equal(bound.attempt.workerId, f.threadId)
    assert.equal(bound.attempt.state, 'unknown')
    assert.equal(bound.action, null)
    assert.equal(f.queueState(), 'queued')
  })

  test(route + ' · 取消意图和简报不能释放写入权，完整终态到达后才允许接力', t => {
    const f = fixture(t, route)
    assert.equal(f.bind().attempt.state, 'running')
    const operation = f.cancel()
    const sent = f.host(operation)
    const clientRequestId = sent.clientRequestId
    assert.deepEqual(sent.action, thread
      ? { method: 't3_thread_interrupt', args: { clientRequestId, threadId: f.threadId, runId: f.taskId } }
      : { method: 'task_cancel', args: { clientRequestId, taskId: f.taskId } })
    assert.equal(sent.next, 'cancel_pending')
    f.reload()
    const retry = f.host(operation)
    assert.equal(retry.reused, true)
    assert.equal(retry.action, null)
    assert.equal(retry.mayDispatch, false)
    assert.throws(() => f.host(f.cancel('again')), { code: 'CANCEL_PENDING' })
    assert.throws(() => f.stop(), { code: 'ATTEMPT_PENDING' })
    assert.equal(f.acknowledge('ack', clientRequestId).next, 'cancel_pending')
    f.acknowledge('short-final', clientRequestId, { ...f.ack, status: 'cancelled' })
    assert.throws(() => f.stop(), { code: 'ATTEMPT_PENDING' })
    assert.throws(() => f.task(f.message('attempt.record', 'manual', {
      attemptId: f.ticket.attempt.id, state: 'stopped', checked: '人工自述',
    })), { code: 'HOST_RECEIPT_REQUIRED' })
    const incomplete = structuredClone(f.terminal)
    if (thread) incomplete.thread.pendingBackgroundTasks = [{ taskId: 'still-active' }]
    else incomplete.hasPendingChildRuns = true
    f.observe('pending-work', incomplete)
    f.reload()
    const after = f.recover()
    assert.equal(after.action, null)
    assert.equal(after.attempts[0].next, 'verify_stopped')
    assert.equal(after.attempts[0].taskId, f.taskId)
    assert.throws(() => f.stop(), { code: 'ATTEMPT_PENDING' })
    assert.equal(f.queueState(), 'queued')
    const ended = f.observe('terminal')
    assert.equal(ended.attempt.state, 'stopped')
    assert.equal(ended.next, 'settled')
    assert.equal(f.recover().attempts[0].next, 'settled')
    assert.throws(() => f.observe('late'), { code: 'ATTEMPT_CLOSED' })
    assert.throws(() => f.acknowledge('late-ack', clientRequestId), { code: 'ATTEMPT_CLOSED' })
    assert.equal(f.queueState(), 'queued')
    assert.equal(f.stop().state, 'cancelled')
    assert.equal(f.queueState(), 'active')
    assert.equal(f.host(operation).action, null)
  })

  test(route + ' · 错误授权、跨线程或串任务的终态不改变原任务', t => {
    const f = fixture(t, route)
    f.bind()
    assert.throws(() => f.host(f.cancel(), { ...f.policy, projectId: 'wrong-project' }), { code: 'BINDING_MISMATCH' })
    const { clientRequestId } = f.host(f.cancel())
    const before = f.status()
    const mismatched = thread ? [{ threadId: 'wrong-thread' }, { runId: 'wrong-run' }] : [{ taskId: 'wrong-task' }]
    for (const patch of mismatched) {
      assert.throws(() => f.acknowledge('bad', clientRequestId, { ...f.ack, ...patch }), { code: 'CANCEL_MISMATCH' })
    }
    assert.throws(() => f.acknowledge('bad', 'wrong-client'), { code: 'CANCEL_MISMATCH' })
    if (thread) {
      for (const patch of [{ threadId: 'other' }, { projectId: 'other' }, { activeRunId: 'different-run' }]) {
        assert.throws(() => f.observe('wrong', { ...f.terminal, thread: { ...f.terminal.thread, ...patch } }))
      }
      const other = structuredClone(f.terminal)
      other.recentRuns[0].runId = other.thread.latestRunId = 'wrong-run'
      assert.throws(() => f.observe('wrong', other), { code: 'RUN_NOT_FOUND' })
    } else {
      for (const patch of [{ taskId: 'other' }, { childThreadId: 'other' }]) {
        assert.throws(() => f.observe('wrong', { ...f.terminal, ...patch }), { code: 'RECEIPT_MISMATCH' })
      }
      for (const patch of [{ latestTerminalRunId: 'other' }, { latestTerminalRunId: 'other', childRunId: 'other' }]) {
        assert.throws(() => f.observe('wrong', { ...f.terminal, ...patch }), { code: 'HOST_RUN_MISMATCH' })
      }
    }
    assert.deepEqual(f.status(), before)
    assert.equal(f.queueState(), 'queued')
    assert.equal(f.recover().attempts[0].next, 'verify_stopped')
  })

  test(route + ' · 真实完成赶在取消前到达，仍保留成功事实，不把简报当成终态', t => {
    const f = fixture(t, route)
    f.bind()
    const { clientRequestId } = f.host(f.cancel())
    f.acknowledge('already-finished', clientRequestId, { ...f.ack, status: 'completed' })
    assert.throws(() => f.stop(), { code: 'ATTEMPT_PENDING' })
    f.reload()
    const completed = thread ? {
      thread: { ...f.terminal.thread, status: 'completed' },
      recentRuns: f.terminal.recentRuns.map(run => ({ ...run, status: 'completed', executedModel: run.model })),
    } : sample.final
    const result = f.observe('complete', completed)
    assert.equal(result.attempt.state, 'succeeded')
    assert.equal(result.verification, 'confirmed')
    assert.throws(() => f.observe('stopped-after-finish'), { code: 'ATTEMPT_CLOSED' })
    assert.equal(f.status().attempts[0].state, 'succeeded')
    assert.equal(f.queueState(), 'queued')
    assert.equal(f.stop().state, 'cancelled')
  })
}

for (const loseReceipt of [false, true]) {
  test('delegate · ' + (loseReceipt ? '失联后' : '运行中') + '首次读到回合标识，即使状态未变也必须保留关联', t => {
    const f = fixture(t, 'delegate')
    const first = f.bind({ ...f.first, childRunId: null })
    assert.equal(first.attempt.state, 'running')
    if (loseReceipt) f.host({ message: f.message('host.lost', 'lost', { dispatchId }) })
    const expected = loseReceipt ? 'unknown' : 'running'
    const seen = f.observe('first-run', { ...f.first, status: 'running' })
    assert.equal(seen.attempt.state, expected)
    assert.equal(f.recover().attempts[0].hostRunId, f.first.childRunId)
    f.host(f.cancel())
    f.reload()
    const before = f.status()
    assert.throws(() => f.observe('different', {
      ...f.terminal, childRunId: 'different-run', latestTerminalRunId: 'different-run',
    }), { code: 'HOST_RUN_MISMATCH' })
    assert.deepEqual(f.status(), before)
    assert.equal(f.queueState(), 'queued')
    assert.equal(f.observe('correct').attempt.state, 'stopped')
    assert.equal(f.stop().state, 'cancelled')
    assert.equal(f.queueState(), 'active')
  })
}

test('delegate · 初始回执和活动回执都没有回合标识时，匹配的完整终态可首次给出标识', t => {
  const f = fixture(t, 'delegate')
  const early = { ...f.first, childRunId: null }
  assert.equal(f.bind(early).attempt.state, 'running')
  assert.equal(f.observe('still-running', { ...early, status: 'running' }).attempt.state, 'running')
  f.host(f.cancel())
  f.reload()
  assert.throws(() => f.stop(), { code: 'ATTEMPT_PENDING' })
  assert.throws(() => f.observe('wrong-worker', { ...f.terminal, childThreadId: 'unrelated' }),
    { code: 'RECEIPT_MISMATCH' })
  const result = f.observe('first-terminal')
  assert.equal(result.hostRunId, f.terminal.childRunId)
  assert.equal(result.attempt.state, 'stopped')
  assert.equal(f.stop().state, 'cancelled')
})
