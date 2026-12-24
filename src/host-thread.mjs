import { isProxy } from 'node:util/types'

const active = new Set(['preparing', 'queued', 'starting', 'running', 'waiting'])
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted'])

function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

function invalid() {
  fail('INVALID_THREAD_METADATA', '线程或执行回合的元数据不完整，请重新核实。')
}

// Never invoke accessors or copy untrusted host objects, even for run arrays.
function field(source, name) {
  const desc = Object.getOwnPropertyDescriptor(source, name)
  if (desc && !Object.hasOwn(desc, 'value')) invalid()
  return desc?.value
}

function pick(source, keys) {
  if (!source || typeof source !== 'object' || isProxy(source) || Array.isArray(source) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(source))) invalid()
  const result = Object.create(null)
  for (const key of keys) result[key] = field(source, key)
  return result
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 &&
    value.trim() === value && value.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(value)
}

function hostId(value) {
  return identifier(value) && !/[\\/]/u.test(value)
}

function bindingOf(binding, starting = false) {
  const b = pick(binding, ['threadId', 'projectId', 'runId', 'providerInstanceId', 'model'])
  if (!hostId(b.threadId) || !hostId(b.projectId) || !identifier(b.providerInstanceId) || !identifier(b.model) ||
      (b.runId == null ? !starting : !hostId(b.runId))) {
    fail('INVALID_THREAD_BINDING', '请先核实获准的线程、项目、回合和模型绑定。')
  }
  return b
}

function listSize(list) {
  if (isProxy(list) || !Array.isArray(list)) invalid()
  return list.length
}

function receipt(b, runId, status) {
  return {
    taskId: runId, childRunId: runId, childThreadId: b.threadId,
    providerInstanceId: b.providerInstanceId, model: b.model, executedModel: null,
    status: status === 'preparing' ? 'starting' : status, workState: 'working',
    hasPendingChildRuns: false, hasPendingQuestion: false, pendingApproval: null, waitTimedOut: false,
    latestTerminalRunId: null, latestTerminalStatus: null,
  }
}

/** Bind a new isolated turn. A send acknowledgement alone never settles it. */
export function threadStarted(binding, sendResult) {
  const b = bindingOf(binding, true)
  const s = pick(sendResult, ['threadId', 'projectId', 'parentThreadId', 'runId', 'status', 'delivery', 'taskId'])
  if (s.threadId !== b.threadId || (s.projectId !== undefined && s.projectId !== b.projectId) ||
      !hostId(s.runId) || (b.runId != null && s.runId !== b.runId) ||
      s.taskId != null || s.parentThreadId != null || !['started', 'queued'].includes(s.delivery) ||
      (!active.has(s.status) && !terminal.has(s.status))) {
    fail('INVALID_THREAD_SEND', '发送回执无法确认独立的新回合，请核实原线程。')
  }
  return receipt(b, s.runId, terminal.has(s.status) ? 'waiting' : s.status)
}

function boundRun(b, thread, runs) {
  const count = listSize(runs)
  const seen = new Set()
  let target, latest
  for (let index = 0; index < count; index++) {
    const source = field(runs, index)
    const { runId, status } = pick(source, ['runId', 'status'])
    if (!hostId(runId) || seen.has(runId) ||
        (!active.has(status) && !terminal.has(status) && status !== 'rolled_back')) invalid()
    seen.add(runId)
    if (runId === thread.latestRunId) latest = status
    if (runId === b.runId) {
      target = pick(source, ['runId', 'status', 'threadId', 'projectId', 'providerInstanceId', 'model', 'executedModel'])
    } else if (active.has(status)) {
      fail('OTHER_RUN_ACTIVE', '线程中还有其他活动回合，请先核实执行情况。')
    }
  }
  if (!target) fail('RUN_NOT_FOUND', '近期运行记录中找不到指定回合，请核实原记录。')
  if ((target.threadId !== undefined && target.threadId !== b.threadId) ||
      (target.projectId !== undefined && target.projectId !== b.projectId)) {
    fail('RUN_MISMATCH', '指定回合的线程或项目与原绑定不一致。')
  }
  if (!latest || latest === 'rolled_back' || target.status === 'rolled_back' ||
      (terminal.has(thread.status) && thread.status !== latest)) invalid()
  if (target.providerInstanceId !== b.providerInstanceId || target.model !== b.model) {
    fail('RUN_SELECTION_MISMATCH', '指定回合的实例或请求模型与原绑定不一致。')
  }
  if (target.executedModel != null && !identifier(target.executedModel)) invalid()
  return target
}

/**
 * Project an already-authorized t3_thread_read structuredContent observation.
 * A thread's current selection can change after dispatch. Only the exact run
 * can attest to its requested selection and its actual execution model.
 */
export function threadReceipt(binding, metadata) {
  const b = bindingOf(binding)
  const { thread, recentRuns } = pick(metadata, ['thread', 'recentRuns'])
  const t = pick(thread, ['threadId', 'projectId', 'parentThreadId', 'relationshipToParent',
    'readOnly', 'delegatedFrom', 'providerInstanceId', 'activeRunId', 'latestRunId', 'status',
    'pendingRequestCount', 'pendingBackgroundTasks', 'pendingQuestionRequestIds', 'blockedOnThreadWait',
    'pendingApproval', 'hasPendingChildRuns', 'hasPendingQuestion', 'waitTimedOut', 'workState'])
  if (t.threadId !== b.threadId) fail('THREAD_MISMATCH', '线程与原绑定不一致。')
  if (t.projectId !== b.projectId) fail('PROJECT_MISMATCH', '线程所属项目与原绑定不一致。')
  if (t.parentThreadId !== null || t.relationshipToParent != null || t.delegatedFrom != null ||
      (t.readOnly != null && t.readOnly !== false)) {
    fail('THREAD_NOT_ISOLATED', '仅可核对已获准的独立顶层线程。')
  }
  if (!identifier(t.providerInstanceId) || !hostId(t.latestRunId) ||
      (t.activeRunId !== null && !hostId(t.activeRunId)) ||
      !Number.isSafeInteger(t.pendingRequestCount) || t.pendingRequestCount < 0 ||
      [t.blockedOnThreadWait, t.hasPendingQuestion, t.hasPendingChildRuns, t.waitTimedOut]
        .some(flag => flag != null && typeof flag !== 'boolean') ||
      (t.workState != null && !['working', 'waiting_for_children', 'result_available'].includes(t.workState)) ||
      (t.status !== 'idle' && !active.has(t.status) && !terminal.has(t.status))) invalid()
  if (t.activeRunId !== null && t.activeRunId !== b.runId) {
    fail('OTHER_RUN_ACTIVE', '线程中还有其他活动回合，请先核实执行情况。')
  }

  const run = boundRun(b, t, recentRuns)
  const result = receipt(b, run.runId, run.status)
  result.executedModel = run.executedModel ?? null
  const questions = t.pendingQuestionRequestIds == null ? 0 : listSize(t.pendingQuestionRequestIds)
  const background = t.pendingBackgroundTasks == null ? 0 : listSize(t.pendingBackgroundTasks)
  result.hasPendingQuestion = questions > 0 || t.hasPendingQuestion === true
  // Keep unclassified requests blocking without copying approval details.
  result.pendingApproval = t.pendingApproval != null || t.pendingRequestCount > questions ? true : null
  result.hasPendingChildRuns = background > 0 || t.blockedOnThreadWait === true ||
    t.hasPendingChildRuns === true || t.workState === 'waiting_for_children'
  result.waitTimedOut = t.waitTimedOut === true
  if (result.hasPendingChildRuns) result.workState = 'waiting_for_children'
  else if (terminal.has(run.status) && !active.has(t.status) && t.activeRunId === null &&
           !result.hasPendingQuestion && result.pendingApproval === null && !result.waitTimedOut &&
           t.workState !== 'working') {
    result.workState = 'result_available'
    result.latestTerminalRunId = run.runId
    result.latestTerminalStatus = run.status
  }
  return result
}
