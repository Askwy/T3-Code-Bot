import { isDeepStrictEqual } from 'node:util'
import { mergeTarget } from './merge-git.mjs'
import { previewBaseMatches } from './parallel-git.mjs'
import { normalizePaths, snapshotArtifact } from './artifacts.mjs'
import { meteredAttempts, summarizeUsage } from './usage.mjs'
import { checkIntegration } from './parallel.mjs'
import { attemptsFor } from './attempts.mjs'
import { boardQueries, checkedText } from './board-read.mjs'
import { decisionsFor } from './decisions.mjs'
import { deliveryCheck } from './evidence.mjs'
import { pendingSwitch } from './host-state.mjs'
import { panelProgress, panelText } from './panel-task.mjs'
import { validateRoleText } from './role-memory.mjs'
import { lastReport } from './tracking.mjs'
import { pathKey } from './workspace.mjs'

const hidden = '含敏感信息，已隐藏'
const privateValue = /\b\d{4,5}\.[a-f0-9]{64}\b|\b(?:Basic\s+[A-Za-z0-9+/=]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)|(?:pairing(?:Code|Key)|连接码|授权码|token)\s*["']?\s*[:=：]/iu

export function boardText(value) {
  if (value === '') return value
  try {
    validateRoleText(value)
    return privateValue.test(value.normalize('NFKC')) ? hidden : panelText(value)
  } catch { return hidden }
}

function timestamp(iso) {
  const value = Date.parse(iso)
  if (!Number.isSafeInteger(value) || value <= 0) throw Error()
  return value
}

function recordId(value) {
  if (typeof value !== 'string' || !/^[\w.-]{1,128}$/.test(value) || boardText(value) !== value) throw Error()
  return value
}

function evidenceLine(item, artifact, display) {
  const version = !artifact ? '版本待核实' : item.artifact === artifact ? '当前版本' : '旧版本，不适用于当前成果'
  const digest = /^sha256:[\da-f]{64}$/.test(item.artifact) ? item.artifact.slice(7, 19) : ''
  const kind = { tool: '工具验证', review: '独立审查', gap: '缺口', note: '备注' }[item.kind]
  const verdict = item.passed === null ? '' : item.passed ? '通过' : '未通过'
  return [version, digest, kind, verdict, display(item.criterion), display(item.summary)].filter(Boolean).join(' · ')
}

// Recompute the v4 verdict against the files in the *bound* root. Neither an
// attempt's success nor a historical finish is proof about today's contents.
function acceptance(db, row, root, userId, artifact, attempts, decisions) {
  const pending = { verdict: 'pending', ready: false, changed: !artifact }
  if (!artifact) return pending
  const criteria = JSON.parse(row.criteria)
  const previous = db.prepare('SELECT previous_owner FROM transfers WHERE request=?').all(row.id)
  const check = deliveryCheck(db, row, { artifact, criteria, userId, attempts, decisions,
    implementers: previous.map(item => item.previous_owner) })
  checkIntegration(db, row, root, artifact, attempts, check)
  pending.changed = check.blockers.some(b => b.code === 'INTEGRATION_PENDING')
  if (check.blockers.some(b => b.code === 'TOOL_FAILED' || b.code === 'REVIEW_FAILED')) {
    return { ...pending, verdict: 'failed' }
  }
  if (!check.ready || attempts.some(a => unfinished.has(a.state)) || pendingSwitch(db, row.id)) return pending
  if (row.state === 'active') return { verdict: 'pending', ready: true, hasGap: check.gaps.length > 0 }
  if (row.state !== 'completed' || row.delivered !== artifact) return pending
  const items = JSON.parse(row.deliveredItems)
  if (!Array.isArray(items) || items.length !== check.items.length || !check.items.every((item, i) =>
    ['criterion', 'status', 'evidenceId', 'reviewEvidenceId', 'decisionId'].every(key =>
      items[i]?.[key] === item[key]))) return pending
  return { verdict: check.gaps.length ? 'gap' : 'verified', ready: false }
}

const stages = { queued: '排队中', active: '进行中', waiting: '等待确认', completed: '已完成', cancelled: '已取消' }
const unfinished = new Set(['reserved', 'unknown', 'running'])

function progress(db, row, attempts, decisions, report, display) {
  const active = row.state === 'active'
  const waiting = row.state === 'waiting'
  const agents = report?.agents ?? []
  const label = agent => display(agent?.name || agent?.role)
  const names = agents.filter(a => a.state === 'active').map(label)
  const owner = active || waiting ? names.join('、') || '主控' : undefined
  const open = attempts.filter(a => unfinished.has(a.state))
  const step = active && (report?.stage || open.at(-1)?.step)
  const info = { ...(owner && { owner }), step: step ? display(step) : stages[row.state] }
  if (row.state === 'queued') return { ...info, blocker: '等待取得写入权', next: '由主控核对工作区' }
  if (waiting) {
    const question = decisions.find(d => d.state === 'open')
    return { ...info, ...(question && {decisionId:recordId(question.id)}),
      blocker: question ? display(question.question) : '原问题已失效',
      next: question ? '等待用户答复' : '由新主控重新提问' }
  }
  if (!active) return info
  if (pendingSwitch(db, row.id)) return { ...info, blocker: '配置变更待核实', next: '由主控核对配置' }
  if (open.length) {
    const uncertain = open.some(a => a.state !== 'running')
    return { ...info, ...(uncertain && { blocker: '执行结果待核实' }), next: '由主控核对宿主回执' }
  }
  const handoff = report?.handoff
  if (handoff) {
    const to = handoff.to.map(id => id === 'user' ? '用户' : id === 'main' ? '主控' :
      label(agents.find(a => a.id === id))).join('、')
    info.next = to + ' · ' + display(handoff.task)
  } else if (row.next) info.next = display(row.next)
  return info
}

// Keep paths, checkout fingerprints, executable receipts and actor IDs out
// of the board. It exposes only derived status for the bound request.
function integrationState(db, row, root, artifact, verdict, ready, changed, hasGap) {
  if (row.state === 'cancelled') return
  const last = db.prepare(`SELECT operation, json_extract(receipt,'$.preview.ready') AS ok,
    json_extract(receipt,'$.sourceArtifact') AS artifact, json_extract(receipt,'$.target') AS target,
    json_extract(receipt,'$.preview.base') AS base FROM bot_operations
    WHERE request=? AND operation IN ('host.integrate','host.accept','host.merge','host.abortMerge')
    ORDER BY rowid DESC LIMIT 1`).get(row.id)
  if (!last || last.operation === 'host.abortMerge') return
  if (last.operation === 'host.merge') return 'pending'
  if (last.operation === 'host.integrate') {
    if (!last.ok) return 'conflict'
    if (!artifact || last.artifact !== artifact || !last.target) return 'changed'
    try {
      const target = JSON.parse(last.target)
      return isDeepStrictEqual(mergeTarget(root), target) && previewBaseMatches(root, last.base) ? 'ready' : 'changed'
    } catch { return 'changed' }
  }
  if (changed) return 'changed'
  if (hasGap || verdict === 'gap') return 'gap'
  return ready || verdict === 'verified' ? 'verified' : 'retest'
}

function projectTask(db, row, root, userId, versions, check) {
  const attempts = attemptsFor(db, row.id)
  const decisions = decisionsFor(db, row.id)
  const report = lastReport(db, row.id)
  const privateIds = [row.owner, userId, ...attempts.flatMap(a => [a.owner, a.workerId, a.taskId]),
    ...(report?.agents ?? []).flatMap(a => [a.threadId, a.id])].filter(Boolean)
  const display = text => privateIds.some(id => text === id || (id.length >= 8 && text?.includes(id)))
    ? hidden : check(text)
  const paths = normalizePaths(JSON.parse(row.paths))
  const scope = panelProgress({ done: [], pending: [], locations: paths }).locations
    .filter(name => display(name) === name)
  let artifact
  if (scope.length === paths.length) {
    // Tasks sharing a file list share one snapshot within this refresh only.
    const key = JSON.stringify(paths)
    if (!versions.has(key)) {
      try { versions.set(key, snapshotArtifact(root, paths).artifact) } catch { versions.set(key, undefined) }
    }
    artifact = versions.get(key)
  }
  const proofs = db.prepare('SELECT kind,criterion,summary,passed,artifact FROM bot_evidence WHERE request=? ORDER BY position')
    .all(row.id)
  const { verdict, ready, changed, hasGap } = acceptance(db, row, root, userId, artifact, attempts, decisions)
  const integration = integrationState(db, row, root, artifact, verdict, ready, changed, hasGap)
  const stopping = new Set(db.prepare("SELECT json_extract(receipt,'$.attemptId') AS id FROM bot_operations WHERE request=? AND operation='host.cancel'").all(row.id).map(r => r.id))
  const metered = meteredAttempts(db, row.id, attempts)
  const usage = summarizeUsage(metered)
  const roleUsage = Array.from(Map.groupBy(metered, a => a.role), ([role, entries]) => {
    const u = summarizeUsage(entries)
    return { role, calls: u.calls, reserved: u.reserved, unknown: u.unknown, failed: u.failed, stopped: u.stopped,
      rework: u.rework, observedMs: u.observedMs, reported: u.reported, estimated: u.estimated, missing: u.missing }
  })
  const info = progress(db, row, attempts, decisions, report, display)
  if (integration === 'pending') {
    info.blocker = '整合结果待核实'
    info.next = '请主控回读原整合记录，勿重新执行'
  } else if (integration === 'conflict') info.blocker = '需由主控检查冲突和工作区'
  else if (integration === 'changed') info.blocker = '整合版本与当前工作区不一致'
  else if (integration === 'ready') info.next = '等待主控核对预览和授权'
  else if (attempts.some(a => unfinished.has(a.state) && stopping.has(a.id))) info.next = '等待宿主确认执行者已停止'
  if (!artifact) info.blocker ??= '无法核对当前成果版本'
  else if (row.delivered && row.delivered !== artifact) info.blocker = '交付后成果已变化，需重新验证'
  else if (verdict === 'failed') {
    info.blocker ??= '当前版本的检查未通过'
    info.next ??= '修正后重新验证'
  }
  return {
    id: recordId(row.id), title: display(row.goal), source: '本机 v4 任务库',
    state: row.state, updated: timestamp(row.updated), ...info, scope, ...(artifact && { artifact }),
    ...(integration && { integration }),
    attempts: attempts.map(a => ({ id: recordId(a.id), state: a.state, updated: timestamp(a.updated),
      ...(unfinished.has(a.state) && stopping.has(a.id) && { stopPending: true }) })),
    ready, ...(roleUsage.length && { roleUsage, usage: { calls: usage.calls, unknown: usage.unknown + usage.reserved,
      tokens: usage.missing.tokens || usage.estimated.tokens !== null ? null : usage.reported.tokens,
      costUsd: usage.missing.costUsd || usage.estimated.costUsd !== null ? null : usage.reported.costUsd } }),
    acceptance: verdict, evidence: proofs.map(proof => evidenceLine(proof, artifact, display)),
  }
}

export function boardTasks(db, { project, root, userId }) {
  if (!project) return []
  // Restrict the query to one enrolled principal, project and worktree. Never
  // return host receipts, controller IDs, options, commands, file data or links.
  db.function('board_path_key', { directOnly: true, deterministic: true }, pathKey)
  const queries = boardQueries(db)
  const check = checkedText(boardText)
  const versions = new Map()
  const rows = db.prepare(`SELECT r.id,r.project,r.goal,r.state,r.updated,r.owner,r.revision,r.risk,b.paths,b.criteria,
    json_extract(r.progress,'$.next') AS next, json_extract(r.outcome,'$.artifact') AS delivered,
    json_extract(r.outcome,'$.items') AS deliveredItems FROM requests r JOIN bot_requests b ON b.request=r.id
    WHERE r.project=? AND b.user_id=? AND board_path_key(b.root)=? ORDER BY r.updated DESC,r.position DESC`)
  return rows.all(project, userId, pathKey(root)).map(row => projectTask(queries, row, root, userId, versions, check))
}
