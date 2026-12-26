import { isProxy } from 'node:util/types'

const active = new Set(['queued', 'starting', 'running', 'waiting'])
const finished = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
const open = new Set(['reserved', 'running', 'unknown'])

// Project only the host fields required for correlation. Do not consult raw
// logs, options, prompts, links, summary text or provider-specific metadata.
function pick(value, names) {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null
  const fields = {}
  for (const key of names) {
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (desc && !Object.hasOwn(desc, 'value')) return null
    fields[key] = desc?.value
  }
  return fields
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 &&
    value.trim() === value && value.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(value)
}

function inspect(attempt) {
  const a = pick(attempt, ['id', 'state', 'channel', 'requested', 'actual', 'workerId', 'taskId'])
  if (!a || a.channel !== 't3' || !identifier(a.id) ||
      [a.workerId, a.taskId].some(id => id != null && !identifier(id))) return null
  a.requested = pick(a.requested, ['instanceId', 'model'])
  if (!identifier(a.requested?.instanceId) || !identifier(a.requested?.model)) return null
  if (a.actual != null) {
    a.actual = pick(a.actual, ['instanceId', 'model'])
    if (a.actual?.instanceId !== a.requested.instanceId || a.actual.model !== a.requested.model) return null
  }
  return a
}

function verify(reason, verification = 'unverified') {
  return { input: null, next: 'verify', verification, reason }
}

function record(a, r, state, next, verification, reason) {
  const input = { attemptId: a.id, state, taskId: r.taskId }
  if (r.childThreadId != null) input.workerId = r.childThreadId
  if (next === 'settled' && verification === 'confirmed' && !a.actual) {
    input.actual = { instanceId: r.providerInstanceId, model: r.executedModel, options: {} }
  }
  if (['stopped', 'failed'].includes(state) || (a.state === 'unknown' && state !== 'unknown')) {
    input.checked = reason
  }
  const changed = a.state !== state || !a.taskId || (!a.workerId && input.workerId) || input.actual
  // A run id may arrive after task/worker binding, with no P2 state change.
  // Only the correlated metadata path can supply this identifier.
  return { input: changed ? input : null, next, verification, reason, hostRunId: r.childRunId ?? null }
}

/**
 * Convert one delegate_task or task_status result to an attempt.record input.
 * The caller must associate an initial, not-yet-bound response with its
 * reservation. A task_status report alone does not authorize new work.
 */
export function normalizeReceipt(attempt, receipt) {
  const a = inspect(attempt)
  const r = pick(receipt, ['taskId', 'childThreadId', 'providerInstanceId', 'executedModel',
    'status', 'workState', 'hasPendingChildRuns', 'hasPendingQuestion', 'pendingApproval',
    'waitTimedOut', 'childRunId', 'latestTerminalRunId', 'latestTerminalStatus'])
  if (!a || !r || !identifier(r.taskId) || !identifier(r.providerInstanceId) ||
      (r.childThreadId != null && !identifier(r.childThreadId))) return verify('任务或宿主身份不完整，请核实原记录。')
  if (a.requested.instanceId !== r.providerInstanceId || (a.taskId && a.taskId !== r.taskId) ||
      (a.workerId && r.childThreadId && a.workerId !== r.childThreadId)) {
    return verify('回执与原任务、执行者或服务商实例不一致，不能覆盖。', 'mismatch')
  }
  if (!open.has(a.state)) return verify('该次尝试已结束或状态不明，不能用迟到回执改写。')
  if (!active.has(r.status) && !finished.has(r.status)) return verify('未识别宿主状态，需先核实。')
  if ([r.childRunId, r.latestTerminalRunId].some(id => id != null && !identifier(id))) {
    return verify('执行回合标识无效，请核实完整回执。')
  }

  const pending = active.has(r.status) || r.hasPendingChildRuns === true ||
    r.hasPendingQuestion === true || r.pendingApproval != null || r.waitTimedOut === true ||
    r.workState === 'working' || r.workState === 'waiting_for_children'
  if (pending) {
    // A provisional executedModel may still change or be missing at completion.
    // Bind the task, worker and run now, but never freeze an early model claim.
    if (a.state === 'unknown') {
      return record(a, r, 'unknown', 'verify', 'unverified',
        '任务仍待核实，请按原标识核对最后一次完整回执。')
    }
    return record(a, r, 'running', 'wait', 'unverified', '宿主仍有未结工作或正在等待，请保留执行记录并等待宿主通知。')
  }
  if (!r.childRunId) return verify('缺少可核实的实际回合编号，不能结算。')
  if (r.hasPendingChildRuns !== false || r.hasPendingQuestion !== false || r.pendingApproval !== null ||
      r.waitTimedOut !== false || r.workState !== 'result_available') {
    return verify('尚未确认全部工作结束，请核实完整回执。')
  }
  if ((r.latestTerminalStatus != null && r.latestTerminalStatus !== r.status) ||
      (r.childRunId != null && r.latestTerminalRunId != null && r.childRunId !== r.latestTerminalRunId)) {
    return verify('终态与当前执行回合不一致，请核对最新回执。', 'mismatch')
  }

  const verified = identifier(r.executedModel)
    ? r.executedModel === a.requested.model ? 'confirmed' : 'mismatch'
    : 'unverified'
  if (r.status !== 'completed') {
    if (!a.taskId && !r.childThreadId) return verify('缺少可核对的终止任务身份。')
    return r.status === 'failed'
      ? record(a, r, 'failed', 'settled', verified, '宿主已确认任务失败且没有未结工作。')
      : record(a, r, 'stopped', 'settled', verified, '宿主已确认任务取消或中断且没有未结工作。')
  }
  if (!r.childThreadId || verified !== 'confirmed') {
    const verification = verified === 'mismatch' ? 'mismatch' : 'unverified'
    return record(a, r, 'unknown', 'verify', verification, verified === 'mismatch'
      ? '实际执行模型与指定模型不一致，请核实执行结果。'
      : '缺少实际执行模型或子线程身份，暂不能确认成功。')
  }
  return record(a, r, 'succeeded', 'settled', verified, '宿主已确认本次任务、模型与执行者，且没有未结工作。')
}

/** task_cancel describes the cancellation request, never a complete host receipt. */
export function cancelReceipt(attempt, receipt) {
  const a = inspect(attempt)
  const r = pick(receipt, ['taskId', 'status'])
  if (!a?.taskId || !open.has(a.state) || !identifier(r?.taskId)) return verify('请核对原任务身份及当前状态。')
  if (r.taskId !== a.taskId) return verify('取消回执与原任务不一致。', 'mismatch')
  if (r.status === 'cancel_requested') {
    return { input: null, next: 'cancel_pending', verification: 'unverified',
      reason: '宿主已收到取消请求，仍须等候完整终态。' }
  }
  return verify(finished.has(r.status)
    ? '取消接口仅提供状态简报，仍须用完整任务回执核实。'
    : '取消结果未明确，请核实任务状态。')
}
