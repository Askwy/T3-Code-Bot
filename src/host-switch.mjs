import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isProxy } from 'node:util/types'
import { normalizeCatalog, normalizeSelection } from './catalog.mjs'
import { safeSelection } from './model-fields.mjs'
import { capabilityIssue } from './policy.mjs'
import { planHandoff, checkHandoff } from './host-handoff.mjs'

const idle = new Set(['idle', 'completed', 'stopped', 'interrupted', 'cancelled', 'failed'])
const working = new Set(['preparing', 'queued', 'starting', 'running'])
const modes = new Set(['approval-required', 'auto-accept-edits', 'auto', 'full-access'])
const object = v => !!v && typeof v === 'object' && !isProxy(v) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v)) &&
  Object.getOwnPropertyNames(v).every(k => Object.hasOwn(Object.getOwnPropertyDescriptor(v, k), 'value'))
const id = s => typeof s === 'string' && s.length > 0 && s.length <= 300 && s.trim() === s &&
  s.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(s)
const empty = v => v == null || (Array.isArray(v) && v.length === 0)
const blocked = (code, reason) => ({ state: 'blocked', code, reason, modelSelection: null })
const stale = () => ({ state: 'stale', code: 'SWITCH_STALE', reason: '授权、目标线程、权限或可用选型已变化，请重新核对。' })

// Lexical comparison only. The controller verifies physical directory identity
// against the P2 workspace before issuing a command.
function directory(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\0-\x1f]/u.test(value)) return null
  const win = /^[a-z]:[\\/]/i.test(value)
  const impl = win ? path.win32 : path.posix
  if (!impl.isAbsolute(value) || value.startsWith('//') ||
      value.split(/[\\/]/).includes('..') || (win && /[<>:"|?*]|[. ](?:[\\/]|$)/u.test(value.slice(2)))) return null
  const name = impl.normalize(value)
  if (impl.parse(name).root === name) return null
  return win ? name.toLowerCase().replace(/\\$/, '') : name.replace(/\/$/, '')
}

function explicit(raw) {
  if (!object(raw) || !id(raw.instanceId) || !id(raw.model) ||
      Object.keys(raw).some(k => !['instanceId', 'model', 'options'].includes(k))) return null
  const ref = normalizeSelection(raw)
  return safeSelection(ref) ? ref : null
}

function available(catalog, ref, runtimeMode) {
  const provider = catalog.providers.find(p => p.providerInstanceId === ref.instanceId)
  if (!provider || capabilityIssue(provider, 'lead', null, runtimeMode)) return false
  const model = provider.models.find(m => m.id === ref.model)
  return !!model && Object.entries(ref.options).every(([k, v]) =>
    model.options.some(option => option.id === k && option.values.includes(v)))
}

function hasGrant(policy, ref) {
  return policy.allowedInstances.includes(ref.instanceId) && Object.hasOwn(policy.access, ref.instanceId) &&
    policy.access[ref.instanceId] === 'project'
}

// Bind authorizations, the exact thread and its permission mode separately
// from the handoff's task and checkpoint binding. No project paths are copied.
function hostBinding(policy, approved, root, mode, binding) {
  const keys = Object.keys(policy.access).sort()
  const models = approved.map(ref => JSON.stringify([ref.instanceId, ref.model,
    Object.keys(ref.options).sort().map(k => [k, ref.options[k]])])).sort()
  const data = [policy.environmentId, policy.projectId, policy.threadId, policy.controllerId, policy.route, policy.runtimeMode,
    root, mode, policy.allowHistory, [...policy.allowedInstances].sort(), keys.map(k => [k, policy.access[k]]),
    models, binding]
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

function inspect(status, p, host, target) {
  if (!object(p) || p.allowSwitch !== true || typeof p.allowHistory !== 'boolean' ||
      (p.v !== undefined && p.v !== 1) || (p.requestId !== undefined && p.requestId !== status.requestId) ||
      ![p.environmentId, p.projectId, p.threadId, p.controllerId].every(s => id(s) && !/[\\/]/u.test(s)) ||
      !['thread', 'delegate'].includes(p.route) || (p.route === 'delegate') !== (p.threadId === p.controllerId) ||
      !object(p.access) || !Object.entries(p.access).every(([key, value]) =>
        id(key) && ['project', 'summary', 'unknown', 'none'].includes(value)) ||
      !Array.isArray(p.allowedInstances) || !Array.from(p.allowedInstances).every(id) ||
      !Array.isArray(p.approvedModels)) {
    return blocked('SWITCH_NOT_ALLOWED', '需要明确的换模授权、线程绑定和可用模型清单。')
  }
  if (!object(host)) return blocked('HOST_MISMATCH', '请提供实时宿主快照。')
  const { project, thread: t, selection: cfg } = host
  if (![project, t, cfg, host.capabilities].every(object) || host.environmentId !== p.environmentId ||
      [project, t, cfg, host.capabilities].some(o => o.environmentId !== undefined && o.environmentId !== p.environmentId) ||
      project.id !== p.projectId || t.projectId !== p.projectId ||
      (cfg.projectId !== undefined && cfg.projectId !== p.projectId) ||
      t.threadId !== p.threadId || cfg.threadId !== p.threadId || t.parentThreadId !== null ||
      t.delegatedFrom != null || t.relationshipToParent != null || t.archivedAt != null || t.deletedAt != null ||
      [t.readOnly, t.archived].some(v => v != null && v !== false) ||
      host.capabilities.features?.threadManagement === false ||
      project.archivedAt != null || project.deletedAt != null) {
    return blocked('HOST_MISMATCH', '不能确认授权的环境、项目和可操作的独立线程。')
  }
  const root = directory(p.workspaceRoot)
  const folders = project.trackedFolders
  if (!root || directory(project.workspaceRoot) !== root ||
      (t.worktreePath != null && directory(t.worktreePath) !== root) ||
      (folders !== undefined && (!Array.isArray(folders) || folders.length > 1 ||
        (folders.length === 1 && directory(folders[0]?.path) !== root)))) {
    return blocked('WORKSPACE_MISMATCH', '目标工作区或附加目录超出已核实的范围。')
  }
  const mode = cfg.runtimeMode
  if (!modes.has(mode) || (t.runtimeMode !== undefined && t.runtimeMode !== mode) ||
      (p.runtimeMode !== undefined && p.runtimeMode !== mode)) {
    return blocked('RUNTIME_MISMATCH', '线程权限模式无法确认或与授权不符。')
  }
  const busy = working.has(t.status)
  if ((!busy && !idle.has(t.status)) || (busy ? !id(t.activeRunId) : t.activeRunId !== null) ||
      (t.busy != null && t.busy !== busy) ||
      (t.workState != null && t.workState !== (busy ? 'working' : 'result_available')) ||
      (cfg.activeRunId !== undefined && cfg.activeRunId !== t.activeRunId) ||
      t.pendingRequestCount !== 0 || !empty(t.pendingBackgroundTasks) || !empty(t.pendingQuestionRequestIds) ||
      t.pendingApproval != null || [t.hasPendingChildRuns, t.hasPendingQuestion, t.blockedOnThreadWait, t.waitTimedOut]
        .some(v => v != null && v !== false)) {
    return blocked('THREAD_UNSETTLED', '线程有待处理请求、后台工作或状态无法核实。')
  }
  // An inherited default is not an observation of the selected thread.
  const current = object(cfg.modelSelection) && Object.hasOwn(cfg.modelSelection, 'model')
    ? normalizeSelection(cfg.modelSelection) : null
  const approved = Array.from(p.approvedModels, explicit)
  if (!current || !safeSelection(current) || !target || approved.some(ref => !ref) ||
      !approved.some(ref => isDeepStrictEqual(ref, target)) ||
      (t.providerInstanceId !== undefined && t.providerInstanceId !== current.instanceId) ||
      (t.model !== undefined && t.model !== current.model)) {
    return blocked('MODEL_NOT_APPROVED', '目标选型及全部参数须明确获准，当前选型须与线程一致。')
  }
  if (!hasGrant(p, current) || !hasGrant(p, target)) {
    return blocked('ACCESS_REQUIRED', '原实例和目标实例均需项目资料授权。仅限摘要时不能切换原线程。')
  }
  const catalog = normalizeCatalog(host.capabilities, p.environmentId)
  if (!available(catalog, current, mode) || !available(catalog, target, mode)) {
    return blocked('MODEL_UNAVAILABLE', '无法从当前宿主目录确认所需实例、模型、参数和权限模式。')
  }
  return { current, busy, bind: binding => hostBinding(p, approved, root, mode, binding) }
}

export function prepareSwitch(status, policy, host, input) {
  if (!object(status) || !status.progress) return blocked('CHECKPOINT_REQUIRED', '请先保存任务检查点，再准备切换。')
  try {
    if (!object(input) || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'target')) {
      return blocked('INVALID_TARGET', '单次换模请求仅接受明确的目标选型。')
    }
    const target = explicit(input.target)
    const verified = inspect(status, policy, host, target)
    if (verified.state) return verified
    const current = { ...verified.current, activeRunId: host.thread.activeRunId }
    const plan = planHandoff(status, current, target, {
      environmentId: policy.environmentId, threadId: policy.threadId, busy: verified.busy,
      allowedInstances: policy.allowedInstances, access: policy.access, allowHistory: policy.allowHistory,
    })
    if (plan.state === 'blocked') return plan
    return { ...plan, hostBinding: verified.bind(plan.binding) }
  } catch {
    return blocked('INVALID_SWITCH', '宿主快照、目标选型或授权数据不完整。')
  }
}

export function verifySwitch(status, policy, host, plan) {
  if (!object(status) || !status.progress || !object(plan) || !['ready', 'unchanged'].includes(plan.state)) return stale()
  try {
    const verified = inspect(status, policy, host, explicit(plan.target))
    if (verified.state || verified.bind(plan.binding) !== plan.hostBinding) return stale()
    return checkHandoff(plan, status, { ...host.selection, activeRunId: host.thread.activeRunId })
  } catch {
    return stale()
  }
}
