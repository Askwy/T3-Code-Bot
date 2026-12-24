import { userInfo } from 'node:os'
import { parseArgs } from 'node:util'
import { managedSite, detect } from './trees.mjs'
import { checkPreviousThread, workspace, pathKey } from './workspace.mjs'
import { prepareTaskHome } from './task-migration.mjs'
import { fail, fingerprint, identifier, installTaskSchema, openTaskHome } from './task-store.mjs'
import { runTask, validateMessage } from './tasks.mjs'
import { showTasks, showStatus, showCheck } from './task-view.mjs'

const guide = `bot task · 本机任务记录

  bot task demo [--json]                       用内存演练重发、确认与验收
  bot task init --home 新目录                   新建独立的版本 4 任务库
  bot task migrate --from 旧目录 --home 新目录  验证并复制版本 3，保留原库
  bot task list --home 目录                     当前项目的任务
  bot task status 需求号 --home 目录             查看执行记录与待核实操作
  bot task check 需求号 --home 目录              核对当前成果能否交付
  bot task - --home 目录 [--root 工程] [--actor 会话名]
                                              标准输入一条 v1 JSON，输出一份回执

查询支持 --json、--root 和 --actor。普通终端请指定 --actor。T3 主对话使用宿主提供的会话身份。
提交 request.start 需要 operationId、目标、成果文件清单和验收项。
后续写入还需 requestId 和 expectedRevision。查询使用 request.status 或 delivery.check。
这里只记录执行事实，不启动外部任务、不执行记录里的命令。`

function parse(args) {
  let parsed
  try {
    parsed = parseArgs({ args, strict: true, allowPositionals: true, tokens: true, options: {
      home: { type: 'string' }, from: { type: 'string' }, root: { type: 'string' },
      actor: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } })
  } catch {
    fail('INVALID_ARGUMENT', '请使用 bot task --help 查看参数。')
  }
  const { values, positionals, tokens } = parsed
  if (!args.length || values.help) return { cmd: 'help' }
  const [cmd, requestId] = positionals
  const workspaceFlags = ['home', 'root', 'actor']
  const allowed = new Map([['demo', []], ['init', ['home']], ['migrate', ['home', 'from']],
    ['-', workspaceFlags], ['list', workspaceFlags], ['status', workspaceFlags], ['check', workspaceFlags]])
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name)
  const arity = ['status', 'check'].includes(cmd) ? 2 : 1
  if (positionals.length !== arity || !allowed.has(cmd) || new Set(flags).size !== flags.length ||
      flags.some(k => k !== 'json' && !allowed.get(cmd).includes(k))) {
    fail('INVALID_ARGUMENT', '请使用 bot task --help 查看可用操作和参数。')
  }
  if (cmd !== 'demo' && !values.home?.trim()) fail('HOME_REQUIRED', '任务操作必须用 --home 明确指定独立目录。')
  if (cmd === 'migrate' && !values.from?.trim()) fail('SOURCE_REQUIRED', '复制旧库需指定 --from。')
  if (values.root !== undefined && !values.root.trim()) fail('INVALID_ARGUMENT', '项目目录不能为空。')
  return { cmd, requestId, ...values }
}

// Use trusted local identity, never fields supplied inside the operation.
// A shared account would need an authenticated user identity from its host.
export function workspaceContext(db, args) {
  const current = workspace(args.root ?? '.', { actor: args.actor })
  if (current.child) fail('CHILD_THREAD', '子任务请将结果交回主控。')
  if (args.actor !== undefined && current.owner !== args.actor) {
    fail('OWNER_OVERRIDE', '不能通过 --actor 覆盖 T3 会话身份。')
  }
  const owner = identifier(current.owner, '主控身份。普通终端请用 --actor 指定会话名。')
  const entry = detect(db, current.root)
  if (['excluded', 'unknown'].includes(entry.source)) fail('PROJECT_UNAVAILABLE', '当前目录未获准或归属无法确认。')
  const site = managedSite(current, entry)
  const user = userInfo()
  // Bind the principal to the actual T3 identity at enrollment. The projects
  // table may later associate a previously terminal-only directory with T3.
  const userId = fingerprint([user.username, user.uid, user.homedir, site.identity ?? null])
  return { site, owner, userId }
}

function sameSite(site, row) {
  // Both queries already filter by the immutable user/host binding.
  return pathKey(site.root) === pathKey(row.root)
}

function listTasks(db, { site, owner, userId }) {
  const rows = db.prepare(`SELECT r.id,r.goal,r.state,r.revision,r.owner,b.root,r.updated,
    (SELECT count(*) FROM bot_attempts a WHERE a.request=r.id AND
      a.state IN ('reserved','running','unknown')) AS pending
    FROM bot_requests b JOIN requests r ON r.id=b.request
    WHERE b.user_id=? ORDER BY r.updated DESC, r.position DESC`).all(userId)
  return rows.filter(row => sameSite(site, row)).map(row => ({
    requestId: row.id, goal: row.goal, state: row.state, revision: row.revision,
    updated: row.updated, mine: row.owner === owner, openAttempts: row.pending,
  }))
}

export function identity(db, { site, owner, userId }, message) {
  if (message.op === 'request.start') {
    return { site, userId, root: site.root, owner }
  }
  // Querying a task must not register an unrelated directory or rebind a project.
  const row = db.prepare(`SELECT r.project,r.owner,b.root FROM requests r
    JOIN bot_requests b ON r.id=b.request
    WHERE r.id=? AND b.user_id=?`).get(message.requestId, userId)
  if (!row || !sameSite(site, row)) {
    fail('REQUEST_NOT_FOUND', '当前项目和用户下找不到该任务。')
  }
  const ctx = { project: row.project, userId, root: site.root, owner }
  if (message.op === 'request.takeover' && row.owner !== owner) {
    ctx.previousOwner = row.owner
    ctx.previousState = checkPreviousThread(row.owner)
  }
  return ctx
}

async function execute(args, readInput) {
  if (args.cmd === 'help') return guide
  if (args.cmd === 'demo') {
    const { demoTasks } = await import('./task-demo.mjs')
    return demoTasks(args.json)
  }
  if (args.cmd === 'init' || args.cmd === 'migrate') {
    const report = await prepareTaskHome(args.home, { from: args.from, install: installTaskSchema })
    return { v: 1, op: 'task.' + args.cmd, ...report }
  }
  const message = args.cmd === '-' ? readInput('-') : args.cmd === 'list' ? null
    : { v: 1, op: args.cmd === 'status' ? 'request.status' : 'delivery.check', requestId: args.requestId }
  const readOnly = !message || validateMessage(message) === 'read'
  const db = openTaskHome(args.home, { readOnly })
  try {
    const current = workspaceContext(db, args)
    if (!message) {
      const tasks = listTasks(db, current)
      return args.json ? { v: 1, op: 'request.list', tasks } : showTasks(tasks)
    }
    const ctx = identity(db, current, message)
    const result = runTask(db, ctx, message)
    if (args.json || args.cmd === '-') return result
    return args.cmd === 'status' ? showStatus(result) : showCheck(result)
  } finally {
    db.close()
  }
}

export async function runTaskCommand(args, readInput) {
  try {
    const result = await execute(parse(args), readInput)
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2))
  } catch (error) {
    const system = error.errno !== undefined || error.syscall || error.code?.startsWith('ERR_')
    const busy = error.errcode === 5 || error.errcode === 6
    const code = busy ? 'STORE_BUSY' : system ? 'STORE_UNAVAILABLE' : error.code || 'INVALID_TASK'
    const message = busy ? '任务库忙，请保留原操作标识重试。'
      : system ? '无法安全访问数据目录或项目，请核对路径、版本和权限。' : error.message
    console.error(JSON.stringify({ error: code, message, revision: error.revision, blockers: error.blockers,
      recoverable: ['STORE_BUSY', 'REVISION_CONFLICT', 'EFFECT_UNKNOWN', 'ATTEMPT_PENDING', 'DELIVERY_BLOCKED',
        'ARTIFACT_CHANGED', 'DECISION_STALE', 'OWNER_UNVERIFIED', 'NOT_ACTIVE', 'DECISION_PENDING'].includes(code) }))
    process.exitCode = 2
  }
}
