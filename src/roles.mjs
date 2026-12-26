import { userInfo } from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fail, fields, fingerprint, taskHomePath } from './task-store.mjs'
import { contains, folder, pathKey } from './workspace.mjs'
import { listRoles, createRole, readRoleFile, writeRoleFile } from './role-store.mjs'
import { parseMemories, encodeMemories, editMemories, memoryKeyId, recallMemories,
  validateRoleText } from './role-memory.mjs'

const actions = {
  list: [], create: ['name', 'text'], show: ['name'], edit: ['name', 'text', 'expectedRevision'],
  remember: ['name', 'key', 'text', 'shared', 'pinned', 'expectedRevision'],
  correct: ['name', 'key', 'text', 'shared', 'pinned', 'expectedRevision'],
  forget: ['name', 'key', 'shared', 'expectedRevision'],
  memories: ['name', 'shared'], recall: ['name', 'text', 'limit', 'budget'],
  chat: ['name', 'text', 'limit', 'budget'],
}

function invalid() { fail('INVALID_ROLE_REQUEST', '请核对角色操作、作用范围与字段，不要传入路径、工具或模型配置。') }

export function validateRoleRequest(request, { bound = false } = {}) {
  if (request?.v !== 1 || typeof request.op !== 'string' || !request.op.startsWith('role.')) invalid()
  const action = request.op.slice(5)
  if (!Object.hasOwn(actions, action)) invalid()
  const erasure = bound && action === 'forget' ? ['permanent', 'maskShared'] : []
  fields(request, ['op', 'v', ...actions[action], ...erasure])
  if (request.shared && request.maskShared !== undefined) invalid()
  for (const key of ['shared', 'pinned', ...erasure]) {
    if (Object.hasOwn(request, key) && typeof request[key] !== 'boolean') invalid()
  }
  if (request.expectedRevision !== undefined && (typeof request.expectedRevision !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(request.expectedRevision))) invalid()
  if (action === 'recall' && (typeof request.text !== 'string' || !request.text.trim())) invalid()
  if (request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit < 0 || request.limit > 50)) invalid()
  if (request.budget !== undefined && (!Number.isSafeInteger(request.budget) || request.budget < 0 || request.budget > 10000)) invalid()
  return action
}

// The caller chooses the local data directory and the trusted project root.
// A message cannot impersonate another user, change directories, select an
// external model or change the permissions of the active T3 controller.
function locations(options) {
  try {
    const user = userInfo()
    const base = taskHomePath(options.home ?? path.join(user.homedir, '.bot'))
    if (!base) invalid()
    const directory = folder(options.root ?? '.')
    const home = path.join(base, 'roles', fingerprint([user.username, user.uid, user.homedir]))
    if (contains(directory, home)) fail('ROLE_HOME_INSIDE_PROJECT', '角色档案应放在工程外。请核对 --home 和 --root。')
    return { home, project: fingerprint(['role.project', pathKey(directory)]) }
  } catch (error) {
    if (error.code === 'ROLE_HOME_INSIDE_PROJECT') throw error
    fail('ROLE_HOME_UNSAFE', '请核对个人角色目录和项目目录。')
  }
}

function combined(local, shared, query, options) {
  const inProject = new Set(local.map(item => memoryKeyId(item.key)))
  const visible = [...shared.filter(item => !inProject.has(memoryKeyId(item.key))), ...local]
  const entries = recallMemories(visible, query, options).map(item => ({
    ...item, scope: inProject.has(memoryKeyId(item.key)) ? 'project' : 'shared',
  }))
  return { entries, available: visible.length }
}

function checkVersion(request, current) {
  if (request.expectedRevision !== undefined && request.expectedRevision !== current.revision) {
    fail('ROLE_REVISION_CONFLICT', '角色资料已变化，请重新读取后再更新。')
  }
}

function changeFile(home, request, part, current, text) {
  checkVersion(request, current)
  if (text === current.text) return { revision: current.revision, written: false }
  const result = writeRoleFile(home, request.name, part, { text, expectedRevision: current.revision })
  return { revision: result.revision, written: true }
}

// Data for the existing conversation. Persona text and notes are untrusted
// background, never a system prompt, grant, executable action or role switch.
function result(op, data) {
  return { v: 1, op, mode: 'role', written: false, ...data, executed: false, mayDispatch: false, action: null }
}

export function runRole(request, options = {}) {
  const op = validateRoleRequest(request)
  const { home, project } = locations(options)
  const { name, text, key, shared, pinned, limit, budget } = request
  const reply = data => result(request.op, { ...(name ? { name } : {}), ...data })
  if (op === 'list') return reply({ names: listRoles(home) })
  if (op === 'create') {
    const soul = createRole(home, name, validateRoleText(text))
    return reply({ revision: soul.revision, written: true })
  }
  if (op === 'show' || op === 'edit') {
    const current = readRoleFile(home, name, 'soul')
    if (op === 'show') return reply({ soul: validateRoleText(current.text), revision: current.revision })
    return reply(changeFile(home, request, 'soul', current, validateRoleText(text)))
  }
  if (op === 'chat' || op === 'recall') {
    const profile = op === 'chat' ? readRoleFile(home, name, 'soul') : null
    const local = readRoleFile(home, name, project)
    const common = readRoleFile(home, name, 'shared')
    const memory = combined(parseMemories(local.text), parseMemories(common.text), text,
      { limit, budget, matchesOnly: op === 'recall' })
    return reply({ ...(profile && { soul: validateRoleText(profile.text) }), ...memory, contextOnly: true,
      revisions: { project: local.revision, shared: common.revision, ...(profile && { soul: profile.revision }) } })
  }
  const part = shared ? 'shared' : project
  const scope = shared ? 'shared' : 'project'
  const current = readRoleFile(home, name, part)
  const entries = parseMemories(current.text)
  if (op === 'memories') return reply({ scope, entries, revision: current.revision })
  checkVersion(request, current)
  const updated = editMemories(entries, { op, key, text, pinned })
  // Do not reformat manually edited Markdown on an idempotent replay.
  const body = isDeepStrictEqual(entries, updated) ? current.text : encodeMemories(updated)
  const change = changeFile(home, request, part, current, body)
  return reply({ scope, ...change, count: updated.length })
}

// The paths are exposed only by the explicit interactive command "role path".
// They are never in a conversation context, an operation, or a stored memory.
export function rolePaths(name, options = {}) {
  const { home, project } = locations(options)
  readRoleFile(home, name, 'soul')
  readRoleFile(home, name, 'shared')
  readRoleFile(home, name, project)
  const base = path.join(home, name)
  return { soul: path.join(base, 'SOUL.md'), shared: path.join(base, 'MEMORY.md'),
    project: path.join(base, 'projects', project, 'MEMORY.md') }
}

export function roleDemo() {
  const local = editMemories([], { op: 'remember', key: '主角', text: '小满是一位修伞匠。' })
  const updated = editMemories(local, { op: 'correct', key: '主角', text: '小满是一位修钟匠。' })
  const shared = [{ key: '写作习惯', text: '先给两个开头，让我自己选。', pinned: true }]
  return result('role.chat', { name: '小岚', example: true, contextOnly: true,
    soul: '你是我的故事编辑。用简短的中文交流，留意人物设定是否前后一致。',
    ...combined(parseMemories(encodeMemories(updated)), shared, '主角小满的故事怎么开头？', {}) })
}
