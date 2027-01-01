import { isProxy } from 'node:util/types'

const active = new Set(['queued', 'starting', 'running', 'waiting'])
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
const states = new Set(['working', 'waiting_for_children', 'result_available'])
const flags = ['hasPendingChildRuns', 'hasPendingQuestion', 'waitTimedOut']
const optionalIds = ['clientRequestId', 'environmentId', 'projectId', 'parentThreadId', 'childNodeId']

function invalid() {
  throw Object.assign(new Error('缺少有效的 T3 任务或回合元数据。'), { code: 'T3_METADATA_INVALID' })
}

function wrongScope() {
  throw Object.assign(new Error('T3 子任务与获准的环境、项目或执行者不匹配。'), { code: 'T3_SCOPE_MISMATCH' })
}

function wrongRun() {
  throw Object.assign(new Error('T3 回合与当前任务不一致或仍有未结工作。'), { code: 'T3_RUN_MISMATCH' })
}

function plain(value) {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))) invalid()
  return value
}

// Read only named, own data properties. Never traverse content, messages,
// summaries, options, approval payloads, or provider-specific logs.
function field(source, key) {
  const prop = Object.getOwnPropertyDescriptor(source, key)
  if (prop && !Object.hasOwn(prop, 'value')) invalid()
  return prop?.value
}

function pick(source, keys) {
  plain(source)
  const result = Object.create(null)
  for (const key of keys) {
    const value = field(source, key)
    if (value !== undefined) result[key] = value
  }
  return result
}

function payload(result) {
  plain(result)
  const data = Object.hasOwn(result, 'structuredContent') ? plain(field(result, 'structuredContent')) : result
  for (const value of [result, data]) {
    const error = field(value, 'isError')
    if (error !== undefined && error !== false) invalid()
    if (field(value, 'remoteChild') != null || field(value, 'movedTo') != null) wrongScope()
  }
  return data
}

function text(value, limit = 300) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit &&
    value.trim() === value && value.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(value)
}

function id(value) {
  return text(value) && !/[\\/\s]/u.test(value)
}

/** Project a local delegate_task or task_status reply. It cannot attest a checkout. */
export function projectDelegate(result) {
  const r = pick(payload(result), ['taskId', 'childThreadId', 'childRunId', 'providerInstanceId',
    'model', 'executedModel', 'status', 'workState', ...flags, 'pendingApproval',
    'latestTerminalRunId', 'latestTerminalStatus', ...optionalIds])
  if (!id(r.taskId) || !id(r.providerInstanceId) ||
      optionalIds.some(k => r[k] !== undefined && !id(r[k])) ||
      [r.childThreadId, r.childRunId, r.latestTerminalRunId].some(v => v !== null && !id(v)) ||
      (r.model !== null && !text(r.model)) || (r.executedModel != null && !text(r.executedModel)) ||
      (!active.has(r.status) && !terminal.has(r.status)) || !states.has(r.workState) ||
      (r.latestTerminalStatus !== null && !terminal.has(r.latestTerminalStatus)) ||
      flags.some(k => typeof r[k] !== 'boolean')) invalid()
  if (r.pendingApproval !== null && r.pendingApproval !== true) {
    plain(r.pendingApproval)
    r.pendingApproval = true
  }
  if (active.has(r.status)) {
    if (r.workState === 'result_available') wrongRun()
  } else if (r.workState === 'result_available' &&
      (r.latestTerminalRunId !== r.childRunId || r.latestTerminalStatus !== r.status ||
       (r.status === 'completed' && (!r.childThreadId || !r.childRunId || !r.model)))) wrongRun()
  return { ...r }
}

function listSize(value) {
  if (isProxy(value) || !Array.isArray(value)) invalid()
  return value.length
}

function currentRun(runs, thread, receipt) {
  const size = listSize(runs)
  if (!Number.isSafeInteger(thread.runCount) || thread.runCount < size || !size || size > 50) invalid()
  const seen = new Set(), ordinals = new Set()
  let current
  for (let index = 0; index < size; index++) {
    const run = pick(field(runs, index), ['runId', 'ordinal', 'status', 'completedAt', 'threadId', 'projectId',
      'environmentId', 'providerInstanceId', 'model', 'executedModel'])
    if (!id(run.runId) || seen.has(run.runId) || !Number.isSafeInteger(run.ordinal) ||
        run.ordinal < 1 || run.ordinal > thread.runCount || ordinals.has(run.ordinal)) invalid()
    seen.add(run.runId)
    ordinals.add(run.ordinal)
    if (run.runId === receipt.childRunId) current = run
    else if (!terminal.has(run.status) && run.status !== 'rolled_back') wrongRun()
  }
  if (!current || current.ordinal !== thread.runCount || current.status !== thread.status) wrongRun()
  return current
}

function checkState(r, t, run) {
  if (!Number.isSafeInteger(t.pendingRequestCount) || t.pendingRequestCount < 0 ||
      [...flags, 'blockedOnThreadWait'].some(k => t[k] != null && typeof t[k] !== 'boolean') ||
      (t.workState != null && !states.has(t.workState))) invalid()
  const pending = [t.pendingBackgroundTasks, t.pendingQuestionRequestIds]
    .some(list => list != null && listSize(list) > 0)
  if (active.has(r.status)) {
    // The worker can progress from starting to running between the two reads.
    if ((!active.has(run.status) && run.status !== 'preparing') || t.settled !== false ||
        run.completedAt != null || t.settledAt != null ||
        [r.executedModel, run.executedModel].some(model => model != null && model !== r.model) ||
        t.activeRunId !== r.childRunId || t.workState === 'result_available') wrongRun()
    return
  }
  if (run.status !== r.status || t.activeRunId !== null || t.settled !== true ||
      t.pendingRequestCount || pending || t.blockedOnThreadWait || t.pendingApproval != null ||
      flags.some(k => r[k] || t[k]) || r.pendingApproval !== null || r.workState !== 'result_available' ||
      (t.workState != null && t.workState !== 'result_available') ||
      (run.executedModel ?? null) !== (r.executedModel ?? null) ||
      (r.status === 'completed' && r.executedModel !== r.model)) wrongRun()
}

// Only the observed thread may name the checkout. The caller must still
// verify the registered local Git worktree, its identity and its actual HEAD.
function checkout(value) {
  if (value === null) return null
  if (!text(value, 32767) || !/^(?:[a-z]:[\\/]|\/(?![\\/]))./iu.test(value) ||
      value.split(/[\\/]/u).some(part => part === '.' || part === '..')) invalid()
  return value
}

/** Correlate a fresh t3_thread_read from the same environment with the exact delegated run. */
export function projectChild(result, receipt, scope) {
  const { environmentId, projectId, controllerId } = pick(scope, ['environmentId', 'projectId', 'controllerId'])
  if (![environmentId, projectId, controllerId].every(id)) invalid()
  const r = projectDelegate(receipt)
  const data = pick(payload(result), ['thread', 'recentRuns', 'environmentId', 'projectId', 'threadId'])
  const t = pick(data.thread, ['threadId', 'environmentId', 'projectId', 'parentThreadId', 'relationshipToParent',
    'delegatedFrom', 'movedTo', 'readOnly', 'archived', 'archivedAt', 'deletedAt', 'worktreePath',
    'model', 'providerInstanceId', 'latestRunId', 'activeRunId', 'runCount', 'status', 'settled', 'settledAt',
    'pendingRequestCount', 'pendingBackgroundTasks', 'pendingQuestionRequestIds', 'blockedOnThreadWait',
    'workState', 'pendingApproval', ...flags])
  const wrongOwner = row => (row.environmentId !== undefined && row.environmentId !== environmentId) ||
    (row.projectId !== undefined && row.projectId !== projectId) ||
    (row.threadId !== undefined && row.threadId !== r.childThreadId)
  if (!r.childThreadId || r.childThreadId === controllerId || t.threadId !== r.childThreadId ||
      t.projectId !== projectId || t.parentThreadId !== controllerId || t.relationshipToParent !== 'subagent' ||
      (r.parentThreadId !== undefined && r.parentThreadId !== controllerId) || [data, t, r].some(wrongOwner) ||
      t.movedTo != null || t.archived !== false || t.archivedAt != null || t.deletedAt != null ||
      (t.readOnly != null && t.readOnly !== false) || t.providerInstanceId !== r.providerInstanceId ||
      !r.model || t.model !== r.model) wrongScope()
  if (t.delegatedFrom != null) {
    const parent = pick(t.delegatedFrom, ['environmentId', 'threadId'])
    if (parent.environmentId !== environmentId || parent.threadId !== controllerId) wrongScope()
  }
  if (!r.childRunId || t.latestRunId !== r.childRunId) wrongRun()
  const run = currentRun(data.recentRuns, t, r)
  if (wrongOwner(run) || run.providerInstanceId !== r.providerInstanceId || run.model !== r.model) wrongScope()
  if (run.executedModel != null && !text(run.executedModel)) invalid()
  checkState(r, t, run)
  return { ...r, environmentId, projectId, parentThreadId: controllerId, worktreePath: checkout(t.worktreePath) }
}
