import { isProxy } from 'node:util/types'
import { runHost, previewParallel, delegateForNotice } from './host.mjs'
import { projectDelegate, projectChild } from './t3-observation.mjs'
import { verifyCheckout, attestWorkspace } from './worktree-approval.mjs'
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
    'latestTerminalRunId', 'latestTerminalStatus'],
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

function callbackFor(tools, name) {
  const fn = own(tools, name)
  if (typeof fn !== 'function' || isProxy(fn)) fail('HOST_TOOL_REQUIRED', '缺少可信的宿主接口。')
  return fn
}

function dataOf(response) {
  if (!response || own(response, 'isError')) fail('HOST_RESPONSE_MISSING', '缺少宿主回执。')
  return Object.hasOwn(response, 'structuredContent') ? own(response, 'structuredContent') : response
}

// A worktree is an independent checkout, not a file permission mechanism.
// verifyWorktreeScope is a local guard supplied by an enforcing integration.
// It is deliberately NOT a made-up T3 tool or a flag copied from a prompt.
async function verifyParallelHost(ctx, policy, plan, message, tools) {
  const step = message.input.step
  const job = plan.jobs.find(j => j.step === step)
  if (!job || plan.budget.unsupportedHardLimit) return null
  callbackFor(tools, 'delegate_task')
  const getStatus = callbackFor(tools, 't3_worktree_status')
  const getList = callbackFor(tools, 't3_worktree_list')
  callbackFor(tools, 't3_thread_read')
  callbackFor(tools, 'task_status')
  callbackFor(tools, 'task_cancel')
  const status = dataOf(await getStatus({}))
  const listed = dataOf(await getList({ limit: 100 }))
  const target = verifyCheckout(ctx, status, listed)
  if (!target) return null
  const guard = callbackFor(tools, 'verifyWorktreeScope')
  const actual = await guard({ requestId: policy.requestId, controllerId: ctx.owner,
    environmentId: policy.environmentId, projectId: policy.projectId, root: ctx.root, base: plan.base,
    step, model: structuredClone(job.model), read: 'project', writes: [...job.writes] })
  return attestWorkspace(ctx, policy, message, status, listed, target, actual)
}

async function readChild(tools, receipt, policy) {
  const read = callbackFor(tools, 't3_thread_read')
  const child = await read({ threadId: receipt.childThreadId, runLimit: 1, limit: 1, maxCharsPerItem: 1 })
  // Confirm the full projection before forwarding even a provisional location.
  projectChild(child, receipt, policy)
  return child
}

/**
 * Execute at most one mutating tool callback provided by a trusted T3 controller.
 * Bind its acknowledgement only. The controller owns fresh reads and all
 * later observations; there is no polling, implicit retry or model fallback.
 */
export async function executeWithHost(db, ctx, policy, envelope, tools) {
  fields(envelope, ['message', 'destination', 'snapshot'])
  const op = own(own(envelope, 'message'), 'op')
  const method = methodFor(op, own(policy, 'route'))
  const callback = own(tools, method)
  if (db.isTransaction !== false) fail('HOST_TRANSACTION', '不能在事务内执行宿主动作。')

  // Snapshot the local identity and grant across the asynchronous boundary.
  const context = { owner: ctx.owner, root: ctx.root, project: ctx.project, userId: ctx.userId,
    preferenceHome: own(ctx, 'preferenceHome'), requireChild: method === 'delegate_task' }
  const approval = structuredClone(policy)
  if (op === 'host.dispatch' && approval.parallel && envelope.message.input?.role === 'implement') {
    envelope = structuredClone(envelope)
    const plan = previewParallel(db, context, approval, envelope.message.requestId)
    const workspace = await verifyParallelHost(context, approval, plan, envelope.message, tools).catch(() => null)
    if (!workspace || typeof callback !== 'function' || isProxy(callback)) return { invoked: false, next: 'plan', issue: 'ISOLATION_UNAVAILABLE',
      operation: null, receipt: null, plan }
    envelope.destination = { ...envelope.destination, worktree: workspace }
  }
  if (typeof callback !== 'function' || isProxy(callback)) fail('HOST_TOOL_REQUIRED', '所需的宿主回调不可用。')
  const dispatchId = op === 'host.cancel' ? envelope.message.input?.dispatchId : envelope.message.operationId
  const ticket = runHost(db, context, approval, envelope)
  const operation = summary(ticket)
  const outcome = { operation, receipt: null, next: ticket.next, invoked: false }
  if (ticket.reused || !ticket.action) return outcome
  if (ticket.action.method !== method || (op === 'host.dispatch' && !ticket.mayDispatch) ||
      db.isTransaction !== false) fail('HOST_ACTION_INVALID', '宿主动作未通过执行条件校验。')

  outcome.invoked = true
  let data, child
  try {
    const result = await Reflect.apply(callback, tools, [structuredClone(ticket.action.args)])
    if (ticket.workspace) data = projectDelegate(result)
    else if (op !== 'host.switch') data = metadata(result, method)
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

  if (data && method === 'delegate_task') {
    const provisional = ['queued', 'starting', 'running', 'waiting'].includes(data.status)
    const identified = data.childThreadId && data.childRunId &&
      data.providerInstanceId === ticket.attempt.requested.instanceId && data.model === ticket.attempt.requested.model
    if (identified && (!provisional || ticket.workspace || own(tools, 't3_thread_read'))) {
      try { child = await readChild(tools, data, approval) }
      catch { outcome.issue = 'CHECKOUT_UNCONFIRMED' }
    }
    // Only a live acknowledgment may preserve a cancellation handle on its
    // own. A missing or contradictory observation can never close a task.
    if (!provisional && !child) {
      outcome.issue = 'CHECKOUT_UNCONFIRMED'
      data = null
    }
  }
  const { requestId, revision: expectedRevision, clientRequestId } = operation
  const followup = op === 'host.cancel' ? 'host.cancelAck' : data ? 'host.bind' : 'host.lost'
  const input = { dispatchId }
  if (data) input.clientRequestId = clientRequestId
  if (op === 'host.cancel') input.cancelId = operation.operationId
  const message = { v: 1, op: followup, requestId, operationId: followup + '-' + clientRequestId,
    expectedRevision, input }
  try {
    const saved = runHost(db, context, approval, data ? { message, receipt: data, ...(child && { child }) } : { message })
    return { ...outcome, receipt: summary(saved), next: saved.next }
  } catch (error) {
    // The tool may have taken effect. Never exchange the stale revision for a
    // new one automatically, even if the callback appeared to fail.
    const concurrent = error?.code === 'REVISION_CONFLICT'
    return { ...outcome, next: 'recover', recovery: concurrent || ticket.workspace ? indices(ticket, data) : null,
      issue: concurrent ? 'REVISION_CONFLICT' : 'HOST_RECEIPT_UNSAVED' }
  }
}

// Accept a late, correlated binding or one completion notification. Never poll
// a running task. A notification cannot select an arbitrary task or thread.
export async function observeWithHost(db, ctx, policy, envelope, tools) {
  fields(envelope, ['message', 'receipt', 'completionTaskId', 'meter'])
  if (db.isTransaction !== false) fail('HOST_TRANSACTION', '不能在事务内读取外部回执。')
  const message = structuredClone(envelope.message)
  const context = { root: ctx.root, owner: ctx.owner, project: ctx.project, userId: ctx.userId }
  const approval = structuredClone(policy)
  const { attempt, closed, record } = delegateForNotice(db, context, approval, message)
  const completion = envelope.completionTaskId
  const meter = structuredClone(envelope.meter)
  if (completion !== undefined && (envelope.receipt !== undefined || !attempt.taskId || completion !== attempt.taskId ||
    message.op !== 'host.observe')) fail('RECEIPT_MISMATCH', '完成通知不属于已绑定的任务。')
  if (closed) {
    if (!completion) fail('ATTEMPT_CLOSED', '执行已结算，请回读原记录。')
    return { reused: true, attemptState: attempt.state, next: 'settled', action: null, mayDispatch: false }
  }
  const raw = completion ? await callbackFor(tools, 'task_status')({ taskId: attempt.taskId }) : envelope.receipt
  const receipt = projectDelegate(raw)
  if (!matchesScope(receipt, approval, record.clientRequestId) ||
      (attempt.taskId && receipt.taskId !== attempt.taskId) ||
      (attempt.workerId && receipt.childThreadId !== attempt.workerId) ||
      receipt.providerInstanceId !== attempt.requested.instanceId || receipt.model !== attempt.requested.model ||
      !receipt.childThreadId || !receipt.childRunId) fail('RECEIPT_MISMATCH', '无法核实原子任务、实例或执行者。')
  const child = await readChild(tools, receipt, approval)
  const result = runHost(db, context, approval, { message, receipt, child, ...(meter !== undefined && { meter }) })
  return { ...summary(result), next: result.next }
}
