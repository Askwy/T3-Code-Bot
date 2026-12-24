import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isProxy } from 'node:util/types'
import { normalizeSelection } from './catalog.mjs'

const inactive = new Set(['idle', 'completed', 'failed', 'cancelled', 'interrupted', 'stopped'])
const modes = new Set(['approval-required', 'auto-accept-edits', 'auto', 'full-access'])

function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

function invalid() {
  fail('INVALID_DESTINATION', '缺少可核实的目标授权或宿主快照。')
}

// Project only the required data properties. Never invoke host accessors,
// serialize an entire snapshot or copy provider logs into an error.
function field(source, key) {
  const property = Object.getOwnPropertyDescriptor(source, key)
  if (property && !Object.hasOwn(property, 'value')) invalid()
  return property?.value
}

function pick(source, keys) {
  if (!source || typeof source !== 'object' || isProxy(source) || Array.isArray(source) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(source))) invalid()
  const result = Object.create(null)
  for (const key of keys) result[key] = field(source, key)
  return result
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 &&
    value.trim() === value && value.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(value)
}

function scopeId(value) {
  return identifier(value) && !/[\\/]/.test(value)
}

// P2 supplies a real, local project root. Refuse aliases and traversal before
// probing a host path, then compare the actual directory even on Windows.
function directory(value, expected) {
  if (typeof value !== 'string' || !value.isWellFormed() || !path.isAbsolute(value) ||
      value.includes('\0') || value.startsWith('//') ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value)) ||
      value.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..')) return
  const name = path.resolve(value)
  if (name === path.parse(name).root || (expected && path.relative(expected.name, name) !== '')) return
  try {
    const info = lstatSync(name, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink()) return
    const real = realpathSync.native(name)
    if (path.relative(name, real) !== '' ||
        (expected && (info.dev !== expected.dev || info.ino !== expected.ino))) return
    return { name: real, dev: info.dev, ino: info.ino }
  } catch {
    // Native filesystem errors can include a path. The caller reports only a scope error.
    return
  }
}

export function checkWorkspace(root, project, worktree, authorizedRoot) {
  const base = directory(root)
  if (!base || !directory(project.workspaceRoot, base) ||
      (authorizedRoot !== undefined && authorizedRoot !== root && !directory(authorizedRoot, base))) {
    fail('WORKSPACE_MISMATCH', '无法确认宿主工作区与当前项目的真实根目录一致。')
  }
  const folders = project.trackedFolders
  if (folders !== undefined && (isProxy(folders) || !Array.isArray(folders) || folders.length > 1 ||
      (folders.length === 1 && !directory(pick(field(folders, 0), ['path']).path, base)))) {
    fail('TRACKED_FOLDERS_MISMATCH', '项目含额外或无法核实的跟踪目录。')
  }
  if (worktree != null && !directory(worktree, base)) {
    fail('WORKTREE_MISMATCH', '线程工作树与当前项目根目录不一致。')
  }
}

function selection(value, requested = false) {
  try {
    const ref = pick(value, ['instanceId', 'model', 'options'])
    if (!identifier(ref.model) || (requested && !identifier(ref.instanceId)) || isProxy(ref.options)) return
    if (Array.isArray(ref.options)) {
      for (let i = 0; i < ref.options.length; i++) {
        const row = field(ref.options, i)
        if (!row || typeof row !== 'object' || isProxy(row)) return
      }
    }
    const result = normalizeSelection(value)
    if (identifier(result.instanceId) && Object.entries(result.options).every(([key, option]) =>
      identifier(key) && (typeof option === 'boolean' || option.isWellFormed()))) return result
  } catch {
    // Normalize catalog and shape errors without exposing the supplied selection.
    return
  }
}

function emptyList(value) {
  return value == null || (!isProxy(value) && Array.isArray(value) && value.length === 0)
}

function checkIdle(source, freshContext) {
  const t = pick(source, ['status', 'activeRunId', 'pendingRequestCount', 'pendingBackgroundTasks',
    'pendingQuestionRequestIds', 'blockedOnThreadWait', 'pendingApproval', 'hasPendingChildRuns',
    'hasPendingQuestion', 'workState', 'waitTimedOut', 'runCount', 'itemCount', 'latestRunId'])
  if (!inactive.has(t.status) || t.activeRunId !== null || t.pendingRequestCount !== 0 ||
      !emptyList(t.pendingBackgroundTasks) || !emptyList(t.pendingQuestionRequestIds) ||
      t.pendingApproval != null || (t.workState != null && t.workState !== 'result_available') ||
      [t.blockedOnThreadWait, t.hasPendingChildRuns, t.hasPendingQuestion, t.waitTimedOut]
        .some(flag => flag != null && flag !== false)) {
    fail('THREAD_BUSY', '目标线程仍有未结工作或无法确认空闲，请先核实。')
  }
  if (![t.runCount, t.itemCount].every(n => Number.isSafeInteger(n) && n >= 0) ||
      (freshContext !== undefined && typeof freshContext !== 'boolean')) invalid()
  if (freshContext !== true && (t.status !== 'idle' || t.runCount || t.itemCount || t.latestRunId != null)) {
    fail('FRESH_CONTEXT_REQUIRED', '目标线程已有历史，仅可使用明确隔离上下文的新回合。')
  }
}

/**
 * Check supplied T3 observations against a trusted single-task binding.
 * For delegation, bind the P2 owner via threadId or the trusted controller.
 * The sender must apply freshContext itself. This check never sends or reserves.
 */
export function verifyDestination(root, policy, host, requested) {
  const p = pick(policy, ['route', 'environmentId', 'projectId', 'threadId', 'controllerId',
    'controllerThreadId', 'workspaceRoot', 'freshContext', 'runtimeMode'])
  const { route, environmentId, projectId } = p
  // The trusted adapter binds the thread under inspection. During an approved
  // model switch the original task owner (controllerId) can be a different thread.
  const controller = p.controllerThreadId === undefined ? p.controllerId : p.controllerThreadId
  const threadId = route === 'delegate' && p.threadId === undefined ? controller : p.threadId
  if (!['delegate', 'thread'].includes(route) || ![environmentId, projectId, threadId].every(scopeId)) invalid()
  const h = pick(host, ['environmentId', 'project', 'thread', 'selection'])
  const project = pick(h.project, ['id', 'environmentId', 'workspaceRoot', 'trackedFolders', 'archivedAt', 'deletedAt'])
  const t = pick(h.thread, ['threadId', 'projectId', 'environmentId', 'parentThreadId', 'relationshipToParent',
    'delegatedFrom', 'readOnly', 'archived', 'archivedAt', 'deletedAt', 'worktreePath',
    'providerInstanceId', 'model', 'runtimeMode'])
  const config = pick(h.selection, ['threadId', 'projectId', 'environmentId', 'modelSelection', 'runtimeMode'])
  if (h.environmentId !== environmentId || [project, t, config].some(o =>
    o.environmentId !== undefined && o.environmentId !== environmentId)) {
    fail('ENVIRONMENT_MISMATCH', '宿主环境与本次授权不一致。')
  }
  if (project.id !== projectId || t.projectId !== projectId || project.archivedAt != null || project.deletedAt != null ||
      (config.projectId !== undefined && config.projectId !== projectId)) {
    fail('PROJECT_MISMATCH', '项目或线程归属与本次授权不一致。')
  }
  if (t.threadId !== threadId || config.threadId !== threadId ||
      (controller !== undefined && (!scopeId(controller) ||
        (route === 'delegate' ? controller !== threadId : controller === threadId)))) {
    fail('THREAD_MISMATCH', '线程与本次授权或主控身份不一致。')
  }
  if (t.parentThreadId !== null || t.relationshipToParent != null || t.delegatedFrom != null ||
      t.archivedAt != null || t.deletedAt != null || (t.archived != null && t.archived !== false) ||
      (t.readOnly != null && t.readOnly !== false)) {
    fail('THREAD_NOT_ISOLATED', '无法确认目标是可用的独立顶层线程。')
  }
  checkWorkspace(root, project, t.worktreePath, p.workspaceRoot)
  if (!modes.has(t.runtimeMode) || config.runtimeMode !== t.runtimeMode ||
      (p.runtimeMode !== undefined && p.runtimeMode !== t.runtimeMode)) {
    fail('RUNTIME_MISMATCH', '无法确认线程权限模式与配置及授权一致。')
  }
  const target = selection(requested, true)
  const observed = selection(config.modelSelection)
  if (!target || !observed) fail('INVALID_SELECTION', '需要可核实的实例、模型和参数。')
  if (t.providerInstanceId !== observed.instanceId || t.model !== observed.model ||
      (route === 'thread' && !isDeepStrictEqual(observed, target))) {
    fail('SELECTION_MISMATCH', '线程实例、模型或参数与本次选型不一致。')
  }
  if (route === 'thread') checkIdle(h.thread, p.freshContext)
  return { route, environmentId, projectId, threadId }
}
