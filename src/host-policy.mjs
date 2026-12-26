import { safeSelection } from './model-fields.mjs'
import { parseIntent } from './intent.mjs'
import { preview } from './preview.mjs'
import { fromT3 } from './t3-adapter.mjs'

const denied = (code, reason) => ({ allowed: false, code, reason })
const integer = v => Number.isSafeInteger(v) && v >= 0
const id = v => typeof v === 'string' && v.length > 0 && v.length <= 300 && v.trim() === v &&
  v.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(v)
const object = v => !!v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))
const keys = (v, names) => object(v) && Object.keys(v).every(k => names.includes(k))
const terminal = new Set(['succeeded', 'failed', 'not_sent', 'stopped'])
const runtimeModes = ['approval-required', 'auto-accept-edits', 'auto', 'full-access']

function validPolicy(p) {
  return keys(p, ['allowedInstances', 'access', 'maxCalls', 'maxConcurrentChildren', 'maxReviewRounds',
    'allowHistory', 'maxCost', 'maxTokens', 'environmentId']) &&
    Array.isArray(p.allowedInstances) && p.allowedInstances.every(id) &&
    object(p.access) && Object.entries(p.access).every(([key, value]) =>
      id(key) && ['project', 'summary', 'none', 'unknown'].includes(value)) &&
    [p.maxCalls, p.maxConcurrentChildren, p.maxReviewRounds].every(integer) &&
    (!Object.hasOwn(p, 'allowHistory') || typeof p.allowHistory === 'boolean') &&
    (!Object.hasOwn(p, 'environmentId') || id(p.environmentId))
}

// Trust is supplied by the host, never inferred from role preferences or chat.
// A snapshot can only narrow access. Missing policy grants are always unknown.
function restrict(request, policy) {
  const allowedInstances = policy.allowedInstances.filter(key =>
    request.allowedInstances == null || request.allowedInstances.includes(key))
  const levels = ['none', 'unknown', 'summary', 'project']
  const access = Object.fromEntries(allowedInstances.map(key => {
    const ceiling = Object.hasOwn(policy.access, key) ? policy.access[key] : 'unknown'
    const grant = Object.hasOwn(request.access ?? {}, key) ? request.access[key] : ceiling
    return [key, levels[Math.min(levels.indexOf(ceiling), levels.indexOf(grant))]]
  }))
  return { ...request, allowedInstances, access }
}

function ledgerIssue(status, input, limits) {
  const { attempts, recovery } = status
  if (!Array.isArray(attempts) || !Array.isArray(recovery)) {
    return denied('HISTORY_REQUIRED', '缺少执行或恢复记录，请重新读取完整任务。')
  }
  let calls = 0, reviews = 0, running = 0, prior = 0
  for (const item of attempts) {
    if (!object(item) || item.requestId !== status.requestId || !id(item.step) ||
        !integer(item.attempt) || item.attempt === 0 || !['t3', 'native', 'local'].includes(item.channel) ||
        !['implement', 'review', 'other'].includes(item.role)) {
      return denied('HISTORY_REQUIRED', '执行记录不完整或不属于本需求。')
    }
    if (item.state === 'reserved' || item.state === 'unknown') {
      return denied('EFFECT_UNKNOWN', '有尚未核实的预留或执行结果，请先查明外部动作。')
    }
    if (item.state === 'running') running++
    else if (!terminal.has(item.state)) return denied('HISTORY_REQUIRED', '执行状态未知，无法核实预算。')
    // A failed, stopped or reportedly unsent attempt must not refill the budget.
    if (item.channel === 't3') {
      calls++
      if (item.role === 'review') reviews++
    }
    if (item.step === input.step) {
      if (item.role !== input.role || item.state === 'running') {
        return denied('ATTEMPT_CONFLICT', '该步骤已有执行者或已绑定其他角色。')
      }
      prior = Math.max(prior, item.attempt)
    }
  }
  if (recovery.some(r => r?.state !== 'running') || recovery.length > running) {
    return denied('EFFECT_UNKNOWN', '尚有无法核实的执行，请先完成恢复。')
  }
  if (input.attempt !== prior + 1) return denied('ATTEMPT_SEQUENCE', '执行代次须从 1 开始连续递增，不能重复派工。')
  if (calls >= limits.maxCalls) return denied('CALL_LIMIT', '本次需求的调用次数已达上限。')
  if (running >= limits.maxConcurrentChildren) return denied('CONCURRENCY_LIMIT', '当前并发数已达上限。')
  if (input.role === 'review' && reviews >= limits.maxReviewRounds) return denied('REVIEW_LIMIT', '本次需求的审查轮数已达上限。')
  return null
}

// This is a pure eligibility check. Only the first receipt of a successful
// P2 reservation at this same revision can grant permission to dispatch.
export function authorizeDispatch(status, snapshot, input, policy, childRuntimeMode) {
  if (!keys(input, ['step', 'attempt', 'role', 'artifact']) || !id(input.step) || !id(input.artifact) ||
      !integer(input.attempt) || !input.attempt || !['implement', 'review'].includes(input.role)) {
    return denied('INVALID_INPUT', '请明确提供角色、步骤、代次及成果版本。')
  }
  if (!object(status) || !id(status.requestId) || !integer(status.revision) || !status.revision ||
      (status.op !== undefined && status.op !== 'request.status') || (status.v !== undefined && status.v !== 1)) {
    return denied('INVALID_STATUS', '需要本次需求的有效标识、版本和完整状态。')
  }
  if (status.mine !== true || status.state !== 'active') {
    return denied('NOT_ACTIVE', '仅持有当前需求写入权的活动主控可以派工。')
  }
  if (status.needsNewDecision || status.waitingFor || (status.decisions !== undefined &&
      (!Array.isArray(status.decisions) || Array.from(status.decisions).some(d => !['answered', 'invalidated'].includes(d?.state))))) {
    return denied('DECISION_PENDING', '需要先核实待答问题。')
  }
  if (status.artifactError != null || status.artifact !== input.artifact) {
    return denied('ARTIFACT_CHANGED', '成果版本无法确认或已变化，请重新核对。')
  }
  if (!validPolicy(policy)) return denied('INVALID_POLICY', '需要明确的实例授权、资料范围和整数预算。')
  if (Object.hasOwn(policy, 'maxTokens')) {
    return denied('TOKENS_UNVERIFIED', '无法保证硬性 Token 上限，已停止新增调用。')
  }
  if (Object.hasOwn(policy, 'maxCost')) {
    return denied('COST_UNVERIFIED', '无法保证硬性金额上限。请明确选择可执行的次数预算或停止。')
  }

  let result, intent
  try {
    if (!snapshot?.thread?.modelSelection) {
      return denied('CURRENT_THREAD_MISSING', '缺少当前线程的实际模型配置，不能依据继承值派工。')
    }
    const request = restrict(fromT3(snapshot), policy)
    if (policy.environmentId !== undefined && request.environmentId !== policy.environmentId) {
      return denied('ENVIRONMENT_MISMATCH', '当前环境与授权环境不一致。')
    }
    const currentMode = request.capabilities.runtimeMode
    if (!runtimeModes.includes(currentMode) ||
        (childRuntimeMode !== undefined && !runtimeModes.includes(childRuntimeMode))) {
      return denied('RUNTIME_UNVERIFIED', '当前线程的权限模式无法确认。')
    }
    // Only equal permissions, a strictly supervised destination or a reduction
    // from full access are portable across heterogeneous providers.
    if (childRuntimeMode !== undefined && childRuntimeMode !== currentMode &&
        childRuntimeMode !== 'approval-required' && currentMode !== 'full-access') {
      return denied('RUNTIME_ESCALATION', '目标权限超出当前主控可确认的权限范围。')
    }
    if (snapshot.capabilities.features?.appOwnedSubagents === false) {
      return denied('DELEGATION_UNAVAILABLE', '当前宿主未开放委派能力。')
    }
    result = preview(request, { childRuntimeMode })
    if (request.prompt !== undefined) intent = parseIntent(request.prompt)
  } catch (error) {
    if (error.code === 'INVALID_SELECTION') return denied(error.code, error.message)
    return denied('INVALID_SNAPSHOT', '模型目录或选择信息无效，请重新获取宿主快照。')
  }

  const { lead } = result.roles
  const role = result.roles[input.role]
  // Another role can lack a default without affecting this assignment.
  for (const item of [lead, role]) {
    if (item.status !== 'planned') return denied(item.code, item.reason)
    if (item.access !== 'project') return denied('ACCESS_UNVERIFIED', '主控与目标实例均需明确的项目资料授权。')
    if (!safeSelection(item.selected)) return denied('INVALID_SELECTION', '选型不能包含凭据、权限或非法参数。')
    if (intent?.roles[item.role] && item.scope !== intent.scope) {
      return denied('SELECTION_SHADOWED', '本次选择被优先级更高的设置覆盖，请先核实生效的模型。')
    }
  }
  if (lead.code !== 'LEAD_CURRENT') return denied('LEAD_CHANGED', '计划主控与当前线程不一致，请先完成换模并读回确认。')
  if (lead.selected.instanceId !== role.selected.instanceId &&
      !['selected', 'alias', 'explicit'].includes(role.origin)) {
    return denied('EXPLICIT_TARGET_REQUIRED', '跨实例派工须明确指名目标，不能自动沿用项目默认模型。')
  }
  const limits = {
    maxCalls: policy.maxCalls,
    maxConcurrentChildren: Math.min(policy.maxConcurrentChildren, result.limits.maxConcurrentChildren ?? Infinity),
    maxReviewRounds: Math.min(policy.maxReviewRounds, result.limits.maxReviewRounds ?? Infinity),
  }
  return ledgerIssue(status, input, limits) ??
    { allowed: true, role: input.role, requested: role.selected, limits }
}
