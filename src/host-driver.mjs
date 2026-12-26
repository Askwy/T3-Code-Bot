import { isProxy } from 'node:util/types'
import { runHost } from './host.mjs'
import { normalizeReceipt } from './host-receipt.mjs'
import { threadStarted } from './host-thread.mjs'
import { fail, fields } from './task-store.mjs'

// Select from a closed set before reserving anything. A caller's message can
// never provide the callback name, an action, or the arguments to a tool.
function methodFor(op, route) {
  if (route !== 'thread' && route !== 'delegate') fail('HOST_SCOPE', '需要明确的宿主执行通道。')
  switch (op) {
    case 'host.dispatch': return route === 'thread' ? 't3_thread_send' : 'delegate_task'
    case 'host.cancel': return route === 'thread' ? 't3_thread_interrupt' : 'task_cancel'
    case 'host.switch': return 't3_thread_configure'
    default: fail('INVALID_HOST_OP', '仅支持派工、取消和切换。')
  }
}

function own(obj, key) {
  if (!obj || typeof obj !== 'object' || isProxy(obj)) return
  const prop = Object.getOwnPropertyDescriptor(obj, key)
  if (prop && !Object.hasOwn(prop, 'value')) fail('HOST_DATA_INVALID', '回调和回执仅接受普通字段。')
  return prop?.value
}

const keys = {
  delegate_task: ['taskId', 'childThreadId', 'childRunId', 'providerInstanceId', 'model', 'executedModel',
    'status', 'workState', 'hasPendingChildRuns', 'hasPendingQuestion', 'pendingApproval', 'waitTimedOut',
    'latestTerminalRunId', 'latestTerminalStatus', 'worktreePath', 'headCommit'],
  t3_thread_send: ['threadId', 'runId', 'taskId', 'delivery', 'status'],
  task_cancel: ['taskId', 'status'],
  t3_thread_interrupt: ['threadId', 'runId', 'status'],
}

// Never fingerprint a raw MCP envelope or carry user messages, next-action
// text, logs, approval payloads or provider-specific extras into the journal.
function metadata(result, method) {
  if (own(result, 'isError')) return null
  const data = result && !isProxy(result) && Object.hasOwn(result, 'structuredContent')
    ? own(result, 'structuredContent') : result
  const projected = {}
  for (const key of ['clientRequestId', 'projectId', 'parentThreadId', 'environmentId', ...keys[method]]) {
    let value = own(data, key)
    if (value === undefined) continue
    if (key === 'pendingApproval' && value !== null) value = true
    if (value !== null && !['string', 'boolean'].includes(typeof value)) return null
    if (key.endsWith('Id') && value != null &&
        (typeof value !== 'string' || !value || /[\\/\s]/u.test(value))) return null
    projected[key] = value
  }
  const remote = own(data, 'remoteChild')
  if (remote !== undefined) {
    projected.remoteChild = remote === null ? null :
      { environmentId: own(remote, 'environmentId'), threadId: own(remote, 'threadId') }
  }
  return projected.status && (projected.taskId || projected.runId) ? projected : null
}

// A wrong-scope reply must not supply even provisional recovery identifiers.
function matchesScope(reply, policy, clientRequestId) {
  return reply.remoteChild == null &&
    (reply.clientRequestId === undefined || reply.clientRequestId === clientRequestId) &&
    (reply.environmentId === undefined || reply.environmentId === policy.environmentId) &&
    (reply.projectId === undefined || reply.projectId === policy.projectId) &&
    (reply.parentThreadId === undefined ||
      reply.parentThreadId === (policy.route === 'thread' ? null : policy.controllerId))
}

function summary(entry) {
  const { op, operationId, requestId, revision, reused, clientRequestId, attemptId, attempt, hostRunId } = entry
  const stop = op === 'host.cancel' ? entry.action?.args : null
  return {
    op, operationId, requestId, revision, reused, clientRequestId,
    ...(entry.warnings?.length && { warnings: entry.warnings }), attemptId: attemptId ?? attempt?.id,
    attemptState: attempt?.state, taskId: attempt?.taskId ?? stop?.taskId ?? stop?.runId,
    workerId: attempt?.workerId ?? stop?.threadId, runId: hostRunId ?? stop?.runId,
    planState: entry.plan?.state, verification: entry.verification, action: null, mayDispatch: false,
  }
}

// A concurrent revision change can prevent binding a real reply. Give the
// controller only correlated identifiers for manual reconciliation.
function indices(ticket, data) {
  if (ticket.op !== 'host.dispatch' || !data) return null
  try {
    const { attempt, binding } = ticket
    if (binding.route === 'thread') {
      if (data.runId === ticket.before?.latestRunId) return null
      const started = threadStarted({ ...binding,
        providerInstanceId: attempt.requested.instanceId, model: attempt.requested.model }, data)
      return { taskId: started.taskId, workerId: started.childThreadId, runId: started.childRunId }
    }
    if (data.childThreadId === binding.threadId || (data.model != null && data.model !== attempt.requested.model)) return null
    const report = normalizeReceipt(attempt, data)
    if (!report.input || report.verification === 'mismatch') return null
    return { taskId: report.input.taskId, workerId: report.input.workerId, runId: report.hostRunId }
  } catch {
    return null
  }
}

/**
 * Execute at most one tool callback provided by a trusted T3 controller.
 * Bind its acknowledgement only. The controller owns fresh reads and all
 * later observations; there is no polling, implicit retry or model fallback.
 */
export async function executeWithHost(db, ctx, policy, envelope, tools) {
  fields(envelope, ['message', 'destination', 'snapshot'])
  const op = own(own(envelope, 'message'), 'op')
  const method = methodFor(op, own(policy, 'route'))
  const callback = own(tools, method)
  if (typeof callback !== 'function' || isProxy(callback)) fail('HOST_TOOL_REQUIRED', '所需的宿主回调不可用。')
  if (db.isTransaction !== false) fail('HOST_TRANSACTION', '不能在事务内执行宿主动作。')

  // Snapshot the local identity and grant across the asynchronous boundary.
  const context = { owner: ctx.owner, root: ctx.root, project: ctx.project, userId: ctx.userId,
    preferenceHome: own(ctx, 'preferenceHome') }
  const approval = structuredClone(policy)
  const dispatchId = op === 'host.cancel' ? envelope.message.input?.dispatchId : envelope.message.operationId
  const ticket = runHost(db, context, approval, envelope)
  const operation = summary(ticket)
  const outcome = { operation, receipt: null, next: ticket.next, invoked: false }
  if (ticket.reused || !ticket.action) return outcome
  if (ticket.action.method !== method || (op === 'host.dispatch' && !ticket.mayDispatch) ||
      db.isTransaction !== false) fail('HOST_ACTION_INVALID', '宿主动作未通过执行条件校验。')

  outcome.invoked = true
  let data
  try {
    const result = await Reflect.apply(callback, tools, [structuredClone(ticket.action.args)])
    if (op !== 'host.switch') data = metadata(result, method)
    if (op === 'host.switch' ? !result || own(result, 'isError') : !data) outcome.issue = 'HOST_RESPONSE_MISSING'
  } catch {
    outcome.issue = 'HOST_CALLBACK_FAILED'
  }

  // A configure result cannot prove the next turn's actual configuration.
  if (op === 'host.switch') return { ...outcome, next: 'verify' }
  if (data && !matchesScope(data, approval, ticket.clientRequestId)) {
    data = null
    outcome.issue = 'HOST_SCOPE_MISMATCH'
  }
  if (op === 'host.cancel' && !data) return { ...outcome, next: 'verify_stopped' }

  const { requestId, revision: expectedRevision, clientRequestId } = operation
  const followup = op === 'host.cancel' ? 'host.cancelAck' : data ? 'host.bind' : 'host.lost'
  const input = { dispatchId }
  if (data) input.clientRequestId = clientRequestId
  if (op === 'host.cancel') input.cancelId = operation.operationId
  const message = { v: 1, op: followup, requestId, operationId: followup + '-' + clientRequestId,
    expectedRevision, input }
  try {
    const saved = runHost(db, context, approval, data ? { message, receipt: data } : { message })
    return { ...outcome, receipt: summary(saved), next: saved.next }
  } catch (error) {
    // The tool may have taken effect. Never exchange the stale revision for a
    // new one automatically, even if the callback appeared to fail.
    const concurrent = error?.code === 'REVISION_CONFLICT'
    return { ...outcome, next: 'recover', recovery: concurrent ? indices(ticket, data) : null,
      issue: concurrent ? 'REVISION_CONFLICT' : 'HOST_RECEIPT_UNSAVED' }
  }
}
