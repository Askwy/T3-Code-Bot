import { id, list, text, write } from './store.mjs'
import { contains, pathKey } from './workspace.mjs'
import { lastReport, logActivity } from './tracking.mjs'

export function exclusive(left, right) {
  if (left.project === right.project) return true
  return left.roots.some(a => right.roots.some(b => contains(a, b) || contains(b, a)))
}

function requests(db, conflictsOnly = false) {
  const fields = conflictsOnly ? 'id, project, position, state, roots' : '*'
  return db.prepare(`SELECT ${fields} FROM requests WHERE state IN ('queued','active','waiting') ORDER BY position`)
    .all().map(row => ({ ...row, roots: JSON.parse(row.roots) }))
}

function conflictsBefore(rows, item) {
  return rows.filter(row => row.id !== item.id &&
    (row.state !== 'queued' || row.position < item.position) && exclusive(row, item))
}

// A queued request for both A and B reserves its place on both paths.
// Unrelated projects can keep working without allowing later writers to jump ahead.
function grant(db, newRequest) {
  const rows = requests(db)
  const acquire = db.prepare("UPDATE requests SET state='active', revision=revision+1, updated=? WHERE id=?")
  for (const row of rows) {
    if (row.state === 'queued' && !conflictsBefore(rows, row).length) {
      row.updated = new Date().toISOString()
      acquire.run(row.updated, row.id)
      row.state = 'active'
      row.revision++
      if (row.id !== newRequest) logActivity(db, row, 'grant')
    }
  }
}

export function withProjectFree(db, project, root, callback) {
  return write(db, () => {
    const entry = { project, roots: [root] }
    if (requests(db).some(row => exclusive(entry, row))) throw new Error('该项目或重叠目录有未结束的需求，请结束后再调整入口')
    return callback()
  })
}

function lookup(db, project, requestId) {
  const row = db.prepare('SELECT * FROM requests WHERE id=? AND project=?').get(requestId, project)
  if (!row) throw new Error('当前项目中找不到这项需求')
  return { ...row, roots: JSON.parse(row.roots) }
}

function summarize(row, owner) {
  return {
    id: row.id, goal: row.goal, state: row.state, mine: row.owner === owner,
    risk: row.risk, revision: row.revision, updated: row.updated,
    ...(row.hold_reason ? { waitingFor: row.hold_reason } : {}),
  }
}

function tracked(db, requestId) {
  return db.prepare('PRAGMA user_version').get().user_version === 4 &&
    !!db.prepare('SELECT 1 FROM bot_requests WHERE request=?').get(requestId)
}

function details(db, row, owner, readQueue = requests) {
  const result = {
    ...summarize(row, owner), owner: row.owner, roots: row.roots,
    progress: JSON.parse(row.progress), outcome: JSON.parse(row.outcome), report: lastReport(db, row.id),
  }
  if (row.state === 'queued') {
    const prior = conflictsBefore(readQueue(db), row)
    result.ahead = prior.length
    result.blockedByOtherProject = prior.some(other => other.project !== row.project)
  }
  if (row.state === 'waiting' && tracked(db, row.id)) {
    result.needsNewDecision = !db.prepare("SELECT 1 FROM bot_decisions WHERE request=? AND state='open'").get(row.id)
  }
  return result
}

export function queue(db, project, owner) {
  return requests(db).filter(row => row.project === project).map(row => summarize(row, owner))
}

export function status(db, project, owner, requestId) {
  return details(db, lookup(db, project, requestId), owner)
}

// A panel renders one project inside one read transaction. All its queued
// rows see the same writers, including conflicting work in other projects.
export function projectStatusReader(db, project, owner) {
  let rows
  const readQueue = () => rows ??= requests(db, true)
  return requestId => details(db, lookup(db, project, requestId), owner, readQueue)
}

export function start(db, project, owner, input, roots) {
  return write(db, () => enqueue(db, project, owner, input, roots))
}

// Also used by the task journal, which commits the queue entry, its constraints
// and the receipt in one transaction.
export function enqueue(db, project, owner, input, roots) {
  if (!db.isTransaction) throw new Error('登记需要事务')
  text(owner, '主控身份')
  const goal = text(input.goal, '开发目标')
  const key = input.key === undefined ? null : text(input.key, '请求标识', 300)
  const risk = input.risk ?? 'normal'
  if (!['normal', 'high', 'weak'].includes(risk)) throw new Error('risk 需为 normal、high 或 weak')
  const scope = JSON.stringify([...new Set(roots.map(pathKey))].sort())
  if (!roots.length) throw new Error('写入目录不能为空')
  const earlier = key
    ? db.prepare('SELECT * FROM requests WHERE project=? AND request_key=?').get(project, key)
    : db.prepare(`SELECT * FROM requests WHERE project=? AND owner=? AND goal=?
                   AND state IN ('queued','active','waiting')`).get(project, owner, goal)
  if (earlier) {
    if (earlier.goal !== goal || earlier.roots !== scope || earlier.risk !== risk) {
      throw new Error('已有同名请求的范围或风险不同，请先核对现有需求')
    }
    return { ...status(db, project, owner, earlier.id), isNew: false }
  }
  const now = new Date().toISOString()
  const requestId = id()
  db.prepare(`INSERT INTO requests (id,project,owner,request_key,goal,roots,state,risk,created,updated)
    VALUES (?,?,?,?,?,?,'queued',?,?,?)`).run(requestId, project, owner, key, goal, scope, risk, now, now)
  grant(db, requestId)
  const row = lookup(db, project, requestId)
  logActivity(db, row, row.state === 'queued' ? 'queued' : 'start', input)
  return { ...details(db, row, owner), isNew: true }
}

function checkpoint(input) {
  return {
    done: list(input.done, '已完成工作 done'),
    pending: list(input.pending, '待验证项 pending'),
    locations: list(input.locations, '成果位置 locations'),
    next: text(input.next, '下一步 next'),
  }
}

function requireStopped(input) {
  if (input.stopped !== true) throw new Error('请核实所有相关写入者均已停止，再明确填写 stopped 为 true')
}

function outcome(row, input) {
  for (const key of ['highRisk', 'weakEvidence']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new Error(key + ' 必须是布尔值')
  }
  const gaps = list(input.gaps ?? [], '关键验证缺口 gaps')
  const checks = list(input.verified ?? [], '验证结果 verified')
  const critical = row.risk !== 'normal' || input.highRisk === true || input.weakEvidence === true || gaps.length > 0
  if (!checks.length && !gaps.length) throw new Error('请提供验证证据或明确列出关键验证缺口')
  if (critical && !input.review) throw new Error('高风险、证据薄弱或缺少关键验证时，必须独立审查')
  let review = null
  if (input.review) {
    const by = text(input.review.by, '独立审查者')
    if (by === row.owner || input.review.independent !== true) throw new Error('审查者须独立于实现者，且由另一名智能体担任')
    review = { by, independent: true, conclusion: text(input.review.conclusion, '审查结论') }
  }
  const userDecision = gaps.length ? text(input.userDecision, '用户明确接受验证缺口的决定') : null
  return {
    result: text(input.result, '交付结果'), verified: checks, gaps, userDecision, review,
    limits: list(input.limits ?? [], '辅助检查限制'),
    retro: input.retro ? text(input.retro, '复盘摘要') : null,
  }
}

export function change(db, project, owner, requestId, action, input = {}) {
  return write(db, () => {
    // Only journal-aware operations may transition an enrolled request. This
    // also blocks plain-text resume, a second hold, and legacy finish/cancel.
    if (tracked(db, requestId)) {
      throw new Error('该需求已绑定 bot 任务记录，请使用 bot task 和最新修订号')
    }
    return transition(db, project, owner, requestId, action, input)
  })
}

export function transition(db, project, owner, requestId, action, input = {}, verifiedDelivery) {
  if (!db.isTransaction) throw new Error('状态转换需要事务')
  text(owner, '主控身份')
  const row = lookup(db, project, requestId)
  if (row.owner !== owner && action !== 'takeover') throw new Error('仅当前主控可操作，跨会话移交须先核实现场')
  if ((action === 'finish' && row.state === 'completed') || (action === 'cancel' && row.state === 'cancelled')) {
    return details(db, row, owner)
  }
  if (row.state === 'completed' || row.state === 'cancelled') throw new Error('此需求已经结束')
  if (row.state === 'queued' && !['cancel', 'takeover'].includes(action)) throw new Error('仍在排队，尚未取得写入权')
  if ((action === 'takeover' || input.revision !== undefined) && input.revision !== row.revision) {
    throw new Error('请读取最新状态并核对 revision，移交时必须提供刚核对的修订号')
  }
  const now = new Date().toISOString()
  switch (action) {
    case 'journal':
      break
    case 'report':
      break
    case 'checkpoint':
      row.progress = JSON.stringify(checkpoint(input))
      break
    case 'hold':
      row.hold_reason = text(input.reason, '等待原因')
      row.state = 'waiting'
      break
    case 'resume':
      if (row.state !== 'waiting') throw new Error('只有等待中的需求需要 resume')
      text(input.checked, '现场核对依据')
      row.state = 'active'
      row.hold_reason = null
      break
    case 'takeover':
      requireStopped(input)
      if (row.owner === owner) throw new Error('当前对话已经持有此需求')
      db.prepare(`INSERT INTO transfers (request,revision,previous_owner,new_owner,reason,created)
        VALUES (?,?,?,?,?,?)`).run(row.id, row.revision, row.owner, owner, text(input.checked, '移交核对依据'), now)
      row.owner = owner
      if (row.state === 'waiting' && tracked(db, row.id)) row.hold_reason = '主控已移交，请重新提问'
      break
    case 'finish':
      if (row.state !== 'active') throw new Error('请先核对等待事项并恢复需求')
      requireStopped(input)
      row.outcome = JSON.stringify({ ...outcome(row, input), ...verifiedDelivery })
      row.state = 'completed'
      break
    case 'cancel':
      if (row.state !== 'queued') requireStopped(input)
      row.outcome = JSON.stringify({ reason: text(input.reason, '取消原因') })
      row.state = 'cancelled'
      row.hold_reason = null
      break
    default:
      throw new Error('未知的需求操作')
  }
  db.prepare(`UPDATE requests SET state=?, owner=?, progress=?, hold_reason=?, outcome=?, updated=?,
    revision=revision+1 WHERE id=?`)
    .run(row.state, row.owner, row.progress, row.hold_reason, row.outcome, now, row.id)
  const current = lookup(db, project, requestId)
  if (action === 'journal') {
    db.prepare('INSERT INTO activity(request,revision,action,label,detail,created) VALUES (?,?,?,?,?,?)')
      .run(current.id, current.revision, input.op, input.label, input.detail, current.updated)
  } else {
    logActivity(db, current, action, input)
  }
  if (row.state === 'completed' || row.state === 'cancelled') grant(db)
  return details(db, current, owner)
}
