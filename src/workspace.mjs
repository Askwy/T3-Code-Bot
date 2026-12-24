import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function pathKey(value) {
  const normalized = path.resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function folder(value) {
  const root = realpathSync.native(path.resolve(value))
  if (!statSync(root).isDirectory() || path.parse(root).root === root) {
    throw new Error('请选择具体的项目文件夹')
  }
  return root
}

export function contains(parent, child) {
  const part = path.relative(pathKey(parent), pathKey(child))
  return !path.isAbsolute(part) && part !== '..' && !part.startsWith('..' + path.sep)
}

export function repository(root) {
  const result = spawnSync('git', [
    '--no-optional-locks', 'rev-parse', '--path-format=absolute', '--git-common-dir',
  ], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 8000 })
  if (result.status !== 0) return null
  const directory = result.stdout.trimEnd()
  return directory && existsSync(directory) ? pathKey(realpathSync.native(directory)) : null
}

function validThreadId(id) {
  // T3 delegates can carry percent-encoded segments in their opaque IDs.
  return typeof id === 'string' && id.length <= 200 && /^\w(?:[\w.:-]|%[0-9A-Fa-f]{2})*$/.test(id)
}

function threadCommand(current) {
  const t3Home = process.env.T3CODE_HOME || path.join(os.homedir(), '.t3')
  const args = ['thread', 'show', current, '--messages', '0', '--json', '--base-dir', t3Home]
  const env = { ...process.env }
  let binary = env.T3CODE_CLI_PATH || (process.platform === 'win32' ? path.join(t3Home, 'bin', 't3.cmd') : 't3')
  if (process.platform === 'win32' && /\.cmd$/i.test(binary)) {
    // Pass arguments to the installed T3 executable without involving cmd.exe.
    const launcher = readFileSync(binary, 'utf8')
    const match = /^"([^"\r\n]+\.exe)"\s+"([^"\r\n]+[\\/]bin\.mjs)"\s+%\*\s*$/im.exec(launcher)
    if (!match) throw new Error('无法识别本机 T3 命令，请检查 t3 的安装')
    binary = match[1]
    args.unshift(match[2])
    env.ELECTRON_RUN_AS_NODE = '1'
    env.T3CODE_DESKTOP_CLI_LAUNCHER = '1'
  }
  return { binary, args, env }
}

function nativeThread(current) {
  if (!validThreadId(current)) throw new Error('无效的 T3 对话标识')
  const { binary, args, env } = threadCommand(current)
  const result = spawnSync(binary, args, { env, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  if (result.error || result.status !== 0) throw new Error('无法核对当前 T3 对话的项目归属，请确认本机服务在线后重试')
  const { thread } = JSON.parse(result.stdout)
  if (thread?.threadId !== current || typeof thread.projectId !== 'string' || !thread.projectId.trim()) {
    throw new Error('当前 T3 对话的项目信息不完整')
  }
  return thread
}

const execute = promisify(execFile)

// The panel only asks for metadata for the owner and explicitly linked agents.
export async function threadStatus(id, projectId, parent) {
  if (!validThreadId(id)) return null
  const { binary, args, env } = threadCommand(id)
  const { stdout } = await execute(binary, args, { env, windowsHide: true, timeout: 6500 })
  const { thread } = JSON.parse(stdout)
  if (thread?.threadId !== id || (projectId && thread.projectId !== projectId)) return null
  if (parent !== undefined && thread.parentThreadId !== parent) return null
  return {
    state: thread.pendingRequestCount ? 'waiting' : thread.status,
    model: typeof thread.model === 'string' ? thread.model : null,
  }
}

const activeStates = new Set(['preparing', 'queued', 'starting', 'running', 'waiting', 'active', 'pending'])
const inactiveStates = new Set(['idle', 'completed', 'stopped', 'interrupted', 'cancelled', 'failed'])

// Read metadata only. An inactive parent is not proof that all its workers
// stopped, so takeover also requires a fresh revision and field verification.
export function checkPreviousThread(owner) {
  if (!process.env.T3CODE_THREAD_ID) return
  let thread
  try {
    thread = nativeThread(owner)
  } catch {
    return 'unknown'
  }
  const { status, activeRunId, pendingRequestCount } = thread
  if (activeStates.has(status) || (typeof activeRunId === 'string' && activeRunId.trim()) ||
      (Number.isInteger(pendingRequestCount) && pendingRequestCount > 0)) {
    throw new Error('原主控仍有活动任务或待处理请求，请先核实并协调原会话')
  }
  // Missing fields cannot prove that the host has no active run or requests.
  if (inactiveStates.has(status) && activeRunId === null && pendingRequestCount === 0) return 'inactive'
  return 'unknown'
}

// A shell may run with cwd set to a different project, especially from a
// scratch chat. Only inherit the thread's binding inside its own worktree.
export function threadScope(directory, cwd, worktree) {
  if (!contains(directory, cwd)) return false
  if (!worktree) return true
  const base = existsSync(worktree) ? realpathSync.native(worktree) : worktree
  return contains(base, directory)
}

export function workspace(root, options = {}) {
  const directory = folder(root)
  const t3Home = process.env.T3CODE_HOME || path.join(os.homedir(), '.t3')
  const current = process.env.T3CODE_THREAD_ID
  const owner = current || options.actor
  const thread = current ? nativeThread(current) : null
  const inChat = thread && threadScope(directory, realpathSync.native(process.cwd()), thread.worktreePath)
  const scratch = contains(path.join(t3Home, 'scratch'), directory)
  // All loose T3 scratch chats share one synthetic project. Treat each such
  // folder independently unless an actual project was explicitly selected.
  const nativeId = inChat && !scratch ? thread.projectId : null
  const projectId = options.projectId || nativeId
  const environmentFile = path.join(t3Home, 'userdata', 'environment-id')
  const environment = existsSync(environmentFile) ? readFileSync(environmentFile, 'utf8').trim() : pathKey(t3Home)
  const identity = projectId ? JSON.stringify([environment, projectId]) : null
  return {
    root: directory, identity, owner, repository: repository(directory),
    child: Boolean(thread?.parentThreadId), worktree: inChat ? thread.worktreePath : null,
  }
}
