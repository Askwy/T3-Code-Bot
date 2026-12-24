import { userInfo } from 'node:os'
import { realpathSync } from 'node:fs'
import { contains, folder, pathKey } from './workspace.mjs'
import { fingerprint, fail } from './task-store.mjs'
import { normalizeRequest } from './request.mjs'
import { fromT3 } from './t3-adapter.mjs'
import { readPreferences } from './preference-store.mjs'

const layers = ['global', 'project', 'thread']

// The snapshot supplies a catalog namespace, never the OS principal, workspace
// path or thread. Reading preferences cannot invoke T3 or register a project.
export function loadPreferences(home, root, environmentId) {
  if (typeof environmentId !== 'string' || !environmentId.trim()) {
    fail('PREFERENCE_ENVIRONMENT_REQUIRED', '读取偏好需要快照显式提供 environmentId。')
  }
  let context
  try {
    const workspace = folder(root ?? '.')
    if (contains(workspace, realpathSync.native(home))) {
      fail('PREFERENCE_HOME_UNSAFE', '请在目标工程外选择可信的个人偏好目录。')
    }
    const user = userInfo()
    context = {
      userId: fingerprint([user.username, user.uid, user.homedir]),
      environmentId,
      projectId: fingerprint(pathKey(workspace)),
      threadId: process.env.T3CODE_THREAD_ID || null,
    }
  } catch (error) {
    if (error.code === 'PREFERENCE_HOME_UNSAFE') throw error
    fail('PREFERENCE_HOME_UNSAFE', '请指定已存在的偏好目录和工程目录。')
  }
  return { context, settings: readPreferences(home, context) }
}

// A saved choice fills an unspecified role at its own layer. Explicit host
// input wins within a layer. Never merge grants, budgets or a saved request.
export function applyPreferences(request, saved) {
  normalizeRequest(request) // don't let saved roles repair an invalid manual policy
  const policies = { ...request.policies }
  for (const scope of layers) {
    if (!saved[scope]) continue
    const layer = policies[scope]
    policies[scope] = { ...layer, roles: { ...saved[scope].roles, ...layer?.roles } }
  }
  return { ...request, policies }
}

// This is called only for a NEW host.dispatch, after the original operation
// key was checked. Replays keep their first receipt even if the user changed
// a preference, removed a store or revoked this optional local integration.
export function withHostPreferences(snapshot, ctx, role) {
  if (process.env.T3CODE_THREAD_ID && process.env.T3CODE_THREAD_ID !== ctx.owner) {
    fail('PREFERENCE_THREAD_MISMATCH', '当前线程与派工主控不一致，不能读取该线程的模型偏好。')
  }
  const { settings } = loadPreferences(ctx.preferenceHome, ctx.root, snapshot.environmentId)
  if (!layers.some(scope => settings.policies[scope]?.roles[role])) {
    fail('PREFERENCE_NOT_FOUND', '未找到该角色在当前范围的偏好。请核对用户、目录和实例，或明确改用原始选型。')
  }
  let policies
  try {
    policies = applyPreferences(fromT3(snapshot), settings.policies).policies
  } catch {
    fail('INVALID_SNAPSHOT', '模型目录或选择信息无效，请重新获取宿主快照。')
  }
  // Keep all host features (including negative capability flags) verbatim.
  return { ...snapshot, policies }
}
