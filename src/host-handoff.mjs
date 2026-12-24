import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isProxy } from 'node:util/types'
import { normalizeSelection } from './catalog.mjs'
import { safeSelection } from './model-fields.mjs'

const settled = new Set(['succeeded', 'failed', 'stopped', 'not_sent'])
const idle = new Set(['idle', 'completed', 'stopped', 'interrupted', 'cancelled', 'failed'])

function object(x) {
  return x != null && typeof x === 'object' && !isProxy(x) && !Array.isArray(x) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(x)) &&
    Object.getOwnPropertyNames(x).every(k => Object.hasOwn(Object.getOwnPropertyDescriptor(x, k), 'value'))
}

function identifier(s) {
  return typeof s === 'string' && s.length > 0 && s.length <= 300 && s.trim() === s &&
    s.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(s)
}

function selection(value) {
  if (!object(value)) return null
  try {
    const wrapped = Object.hasOwn(value, 'modelSelection')
    if (wrapped && ['instanceId', 'providerInstanceId', 'model', 'options'].some(k => Object.hasOwn(value, k))) return null
    const raw = wrapped ? value.modelSelection : value
    // Inherited defaults describe the catalog, not this thread's selection.
    if (!object(raw) || !Object.hasOwn(raw, 'model')) return null
    const ref = normalizeSelection(raw)
    return ref && safeSelection(ref) ? ref : null
  } catch {
    return null
  }
}

function textList(xs, required = false) {
  return Array.isArray(xs) && (!required || xs.length > 0) &&
    Array.from(xs).every(s => typeof s === 'string' && s.trim().length && s.isWellFormed())
}

function taskIssue(status) {
  if (!object(status) || (status.v !== undefined && status.v !== 1) ||
      (status.op !== undefined && status.op !== 'request.status') ||
      !identifier(status.requestId) || !Number.isSafeInteger(status.revision) || status.revision < 1) {
    return ['INVALID_STATUS', '缺少可核实的需求号或修订号。']
  }
  if (status.state !== 'active' || status.mine !== true) return ['NOT_OWNER', '仅持有写入权的活动主控可以准备交接。']
  if (!identifier(status.artifact) || status.artifactError != null) return ['ARTIFACT_UNAVAILABLE', '请先核实当前成果版本。']
  if (!Array.isArray(status.recovery) || status.recovery.length ||
      (status.attempts !== undefined && (!Array.isArray(status.attempts) || Array.from(status.attempts).some(a => !settled.has(a?.state))))) {
    return ['ATTEMPT_PENDING', '请先核对所有未结执行，不能直接换模。']
  }
  if (status.needsNewDecision || status.waitingFor || (status.decisions !== undefined &&
      (!Array.isArray(status.decisions) || Array.from(status.decisions).some(d => !['answered', 'invalidated'].includes(d?.state))))) {
    return ['DECISION_PENDING', '请先处理待答问题。']
  }
  const p = status.progress
  if (!textList([status.goal]) || !textList(status.paths, true) || !textList(status.criteria, true) ||
      (p != null && (!object(p) || !textList(p.done) || !textList(p.pending) || !textList(p.locations) || !textList([p.next])))) {
    return ['INVALID_SCOPE', '请先核实任务范围和检查点。']
  }
  return null
}

// A compact thread configuration may omit live metadata. Do not let a
// caller-supplied idle flag override contradictory information from T3.
function confirmedIdle(policy, current) {
  return policy.busy === false && (current.status === undefined || idle.has(current.status)) &&
    current.activeRunId == null && (current.pendingRequestCount ?? 0) === 0 &&
    current.pendingApproval == null && (current.workState == null || current.workState === 'result_available') &&
    [current.busy, current.hasPendingChildRuns, current.hasPendingQuestion, current.blockedOnThreadWait,
      current.waitTimedOut].every(value => value == null || value === false) &&
    [current.pendingBackgroundTasks, current.pendingQuestionRequestIds].every(value =>
      value == null || (Array.isArray(value) && !value.length))
}

// Only retain a comparison key. Even a null run ID is useful evidence that
// the host was idle when the configuration change was prepared.
function runBinding(plan, runId) {
  return createHash('sha256').update(JSON.stringify([plan.environmentId, plan.threadId, runId])).digest('hex')
}

// Keep raw paths, progress, goals, and conversation history in the local journal.
// This detects changed inputs across JSON round trips. It is not a grant of access.
function binding(status, plan) {
  const { requestId, revision, artifact, goal, paths, criteria, risk, progress: p } = status
  const model = ref => [ref.instanceId, ref.model, Object.keys(ref.options).sort().map(k => [k, ref.options[k]])]
  const data = [
    requestId, revision, artifact, goal, paths, criteria, risk, p && [p.done, p.pending, p.locations, p.next],
    plan.environmentId, plan.threadId, model(plan.current), model(plan.target), plan.state, plan.timing,
  ]
  if (Object.hasOwn(plan, 'priorRunBinding')) data.push(plan.priorRunBinding)
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

/** Plan a change to the lead only. The controller must check its live T3 catalog and permissions. */
export function planHandoff(status, current, target, policy) {
  const blocked = (code, reason) => ({
    state: 'blocked', code, reason, modelSelection: null, current: null, target: null,
    requestId: identifier(status?.requestId) ? status.requestId : null,
    revision: Number.isSafeInteger(status?.revision) ? status.revision : null,
    artifact: identifier(status?.artifact) ? status.artifact : null,
  })
  const issue = taskIssue(status)
  if (issue) return blocked(...issue)
  if (!object(policy) || !identifier(policy.environmentId)) return blocked('ENVIRONMENT_REQUIRED', '请先核实 T3 环境。')
  if (policy.role !== undefined && policy.role !== 'lead') {
    return blocked('NOT_LEAD', '只更换后续执行者时应调整该角色偏好，主控保持不变。')
  }
  const from = selection(current)
  const to = selection(target)
  if (!from || !to) return blocked('INVALID_SELECTION', '请提供有效的当前选型和目标选型，不含凭据或权限设置。')
  const threadId = policy.threadId ?? current.threadId ?? null
  if ((threadId !== null && !identifier(threadId)) ||
      [current, target].some(ref => (ref.threadId !== undefined && ref.threadId !== threadId) ||
        (ref.environmentId !== undefined && ref.environmentId !== policy.environmentId))) {
    return blocked('HOST_MISMATCH', '选型与当前环境或线程不一致。')
  }
  if (!Array.isArray(policy.allowedInstances) ||
      ![from, to].every(ref => policy.allowedInstances.includes(ref.instanceId))) {
    return blocked('INSTANCE_NOT_ALLOWED', '原实例和目标实例均须获准参与此次交接。')
  }
  const access = object(policy.access) && Object.hasOwn(policy.access, to.instanceId) && policy.access[to.instanceId]
  if (access !== 'project') {
    return access === 'summary'
      ? blocked('ISOLATION_REQUIRED', '仅允许摘要，不能在已有历史和项目访问权的原线程中切换。')
      : blocked('ACCESS_REQUIRED', '请先核实目标实例的项目资料授权。')
  }
  if (!Object.hasOwn(policy.access, from.instanceId) || policy.access[from.instanceId] !== 'project') {
    return blocked('ACCESS_REQUIRED', '请先核实原实例的项目资料授权。')
  }
  const cross = from.instanceId !== to.instanceId
  if (cross && policy.allowHistory !== true) {
    return blocked('HISTORY_NOT_ALLOWED', '跨实例切换可能传递对话历史，请先明确允许的范围。')
  }
  const { requestId, revision, artifact, progress } = status
  const plan = {
    requestId, revision, artifact, environmentId: policy.environmentId, threadId,
    current: from, target: to, modelSelection: null,
    resume: { source: 'request.status', hasCheckpoint: !!progress,
      doneCount: progress?.done.length ?? 0, pendingCount: progress?.pending.length ?? 0 },
  }
  if (isDeepStrictEqual(from, to)) {
    Object.assign(plan, { state: 'unchanged', timing: 'none', code: 'LEAD_CURRENT', reason: '当前线程已使用该选型，无需更改。' })
  } else if (cross && !confirmedIdle(policy, current)) {
    Object.assign(plan, { state: 'wait', timing: 'after_idle', code: 'WAIT_FOR_IDLE',
      reason: '先保留当前检查点，待 T3 确认线程空闲后重新核对选型。' })
  } else {
    Object.assign(plan, { state: 'ready', timing: cross ? 'after_idle' : 'next_turn',
      code: cross ? 'LEAD_AFTER_IDLE' : 'LEAD_NEXT_TURN', modelSelection: structuredClone(to),
      reason: cross ? '线程空闲后可在 T3 切换，下一回合读回配置并核对检查点。'
        : '当前回合保持原选型，更改配置后于下一回合核对。' })
    if (!cross && current.activeRunId !== undefined) {
      if (current.activeRunId !== null && !identifier(current.activeRunId)) {
        return blocked('HOST_MISMATCH', '当前回合标识无效，请先核实宿主状态。')
      }
      plan.priorRunBinding = runBinding(plan, current.activeRunId)
    }
  }
  return { ...plan, binding: binding(status, plan) }
}

/** Match a later T3 configuration observation, never infer execution or resubmit anything. */
export function checkHandoff(plan, status, observed) {
  const stale = reason => ({ state: 'stale', code: 'HANDOFF_STALE', reason })
  if (!object(plan) || !['ready', 'unchanged'].includes(plan.state)) return stale('此计划不能用于确认，请重新制定交接计划。')
  const issue = taskIssue(status)
  if (issue) return stale(issue[1])
  const current = selection(plan.current)
  const target = selection(plan.target)
  if (!current || !target || plan.requestId !== status.requestId || plan.revision !== status.revision ||
      plan.artifact !== status.artifact || plan.binding !== binding(status, { ...plan, current, target }) ||
      !isDeepStrictEqual(plan.modelSelection, plan.state === 'ready' ? target : null)) {
    return stale('任务、成果、检查点或原计划已变更。请核对现场后重算。')
  }
  const actual = selection(observed)
  if (!actual || (observed.waitTimedOut != null && observed.waitTimedOut !== false) ||
      (plan.threadId != null && observed.threadId !== plan.threadId) ||
      (observed.environmentId !== undefined && observed.environmentId !== plan.environmentId)) {
    return stale('尚无同一环境和线程的有效配置回读。')
  }
  if (isDeepStrictEqual(current, actual)) {
    return { state: 'unchanged', code: 'LEAD_CURRENT', reason: '回读仍为原选型。' }
  }
  if (isDeepStrictEqual(target, actual)) {
    if (plan.timing === 'next_turn') {
      const run = observed.activeRunId
      if ((run === undefined && (plan.priorRunBinding || !idle.has(observed.status))) ||
          (run != null && (!identifier(run) || idle.has(observed.status)))) {
        return stale('无法核实原回合是否已经结束，请重新读取宿主状态。')
      }
      // T3 may expose the next configuration while the original run still
      // uses the old model. A legacy record without a run key needs idle proof.
      if ((run != null && (!plan.priorRunBinding || plan.priorRunBinding === runBinding(plan, run))) ||
          (run == null && observed.status !== undefined && !idle.has(observed.status))) {
        return { state: 'unchanged', code: 'NEXT_TURN_PENDING',
          reason: '已读到新配置，尚未确认原回合结束，请在回合结束或下一回合重新核对。' }
      }
    }
    return { state: 'confirmed', code: 'SELECTION_CONFIRMED', reason: '宿主配置与目标选型一致。实际执行仍以运行回执为准。' }
  }
  return { state: 'superseded', code: 'SELECTION_SUPERSEDED', reason: '当前选型已另行调整，保留最新选择，不覆盖。' }
}
