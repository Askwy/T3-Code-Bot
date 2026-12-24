import { normalizePaths } from './artifacts.mjs'
import { pendingSwitch } from './host-state.mjs'
import { hasPrivateText } from './public-text.mjs'

const settled = new Set(['succeeded', 'failed', 'stopped'])
const hostId = value => typeof value === 'string' && value.length <= 200 &&
  /^\w(?:[\w.:-]|%[0-9a-f]{2})*$/i.test(value)

export function hostProject(identity) {
  if (!identity) return null
  try {
    const pair = JSON.parse(identity)
    if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && pair[0] && hostId(pair[1])) {
      return { environmentId: pair[0], projectId: pair[1] }
    }
  } catch {
    // A legacy terminal registration may have no T3 identity.
  }
  return null
}

const privatePath = /(?:[a-z]:[\\/]|\\\\|(?:^|[\s"'=（(：])(?:\/|~[\\/])|:\/\/|(?:thread|task|run|node|mcp):)/iu
const credential = /(?:api[-_.]?key|authorization|password|secret|token|credentials|threadId|taskId|userId)["']?\s*[=:]|bearer\s+\S+|sk-[\w-]{10,}|-----BEGIN .*KEY/iu
const sensitive = value => hasPrivateText(value) || privatePath.test(value) || credential.test(value)

export function panelText(value) {
  return typeof value === 'string' && sensitive(value) ? '含敏感信息，已隐藏' : value
}

// Report IDs are opaque and may themselves be raw worker or thread IDs.
// Assign aliases before building live links so the UI uses one local namespace.
export function panelAgentIds(agents, next) {
  const source = new Set(agents.map(agent => agent.id))
  const aliases = new Map([['main', 'main'], ['user', 'user']])
  let serial = 0
  for (const agent of agents) {
    if (agent.id === 'main') continue
    let alias
    do { alias = 'agent-' + ++serial } while (source.has(alias))
    aliases.set(agent.id, alias)
    agent.id = alias
  }
  if (next) next.to = next.to.map(id => aliases.get(id)).filter(Boolean)
}

// A display hint only. Do not open a file or follow any links from the panel.
function location(value) {
  if (!value || sensitive(value) || /[%#&=]/.test(value)) return null
  try {
    const [name] = normalizePaths([value])
    if (name.split('/').some(part => /^\.(?:env|git|ssh|t3|codex)\b|^(?:credentials|secrets?)\b|\.(?:pem|key|pfx|p12)$/i.test(part))) {
      return null
    }
    return name
  } catch {
    return null
  }
}

export function panelProgress(progress) {
  if (!progress) return progress
  return {
    done: progress.done.map(panelText), pending: progress.pending.map(panelText),
    locations: progress.locations.map(location).filter(Boolean), next: panelText(progress.next),
  }
}

function model(instance, name) {
  if (!instance || !name || sensitive(instance) || sensitive(name) || /^[\[{]/.test(instance) ||
      name.startsWith('{')) return null
  // Some ACP models are opaque JSON pairs. Show both parts, never options.
  if (name.startsWith('[')) {
    try {
      const parts = JSON.parse(name)
      if (!Array.isArray(parts) || parts.length !== 2 ||
          parts.some(v => typeof v !== 'string' || !v || sensitive(v) || /[\x00-\x1f]/.test(v))) return null
      name = parts.join(' / ')
    } catch {
      return null
    }
  }
  return instance + ' / ' + name
}

// A model reported by a local attempt.record, an in-flight observation or a
// configuration read is not independent execution evidence.
function projectAttempt(a, record, job, identity, links) {
  const { dispatch: sent, observation: seen } = record ?? {}
  const delegate = sent?.route === 'delegate'
  const correlated = a.channel === 't3' && sent && seen && sent.owner === a.owner &&
    seen.owner === a.owner && sent.instance === a.instance && sent.model === a.model &&
    sent.artifact === a.artifact && seen.artifact === a.artifact &&
    seen.task === a.task && seen.worker === a.worker && !!a.task &&
    (delegate ? sent.thread === a.owner && a.worker !== a.owner :
      sent.route === 'thread' && sent.thread === a.worker && a.task === seen.run) &&
    (!identity || (sent.environment === identity.environmentId && sent.project === identity.projectId))
  const confirmed = correlated && settled.has(a.state) && a.state === seen.state &&
    seen.next === 'settled' && seen.verification === 'confirmed' &&
    a.actualInstance === a.instance && a.actualModel === a.model &&
    seen.actualInstance === a.actualInstance && seen.actualModel === a.actualModel
  const actual = confirmed ? model(a.actualInstance, a.actualModel) : null
  if (correlated && identity && hostId(identity.environmentId) &&
      job.state === 'active' && a.state === 'running' && a.owner === job.owner &&
      !a.transferred && seen.state === 'running' && seen.next === 'wait' && hostId(a.worker) &&
      (!delegate || hostId(a.owner))) {
    links.push({
      request: job.id, attemptId: a.id, threadId: a.worker,
      projectId: identity.projectId, parent: delegate ? a.owner : null,
    })
  }
  return {
    id: a.id, step: panelText(a.step), attempt: a.attempt, role: a.role, channel: a.channel,
    state: a.state, requested: model(a.instance, a.model), actual,
    verification: actual ? 'confirmed' : correlated && seen.verification === 'mismatch' ? 'mismatch' : 'unverified',
    updated: a.updated, cost: { kind: 'unknown' },
  }
}

function guidance(job, switching, runs, records, criteria, failures) {
  if (job.state === 'completed' || job.state === 'cancelled') return { blockers: [], next: null }
  if (job.state === 'queued') return {
    blockers: [job.ahead ? '前方有 ' + job.ahead + ' 项需求占用或等待写入权' : '等待取得写入权'],
    next: '取得写入权后核对工作区',
  }
  if (job.state === 'waiting') return job.needsNewDecision
    ? { blockers: ['原问题已失效'], next: '由新主控重新提问' }
    : { blockers: ['等待用户决定'], next: '核对问题后答复' }
  const blockers = []
  let next = null
  if (switching) {
    blockers.push('配置变更尚未核实')
    next = '读回并核对线程配置'
  }
  let running = false
  let cancelling = false
  for (const a of runs) {
    if (a.state === 'unknown' || a.state === 'reserved') {
      blockers.push(a.step + ' · ' + (a.state === 'reserved' ? '仅预留，发送情况待查' : '结果待核实'))
      next ??= '核实原执行与回执，避免重复派工'
    } else if (a.state === 'running') {
      running = true
      const stop = records.get(a.id)?.cancelling
      cancelling ||= !!stop
      blockers.push(a.step + ' · ' + (stop ? '待确认停止' : '执行尚未结束'))
    }
  }
  if (running) next ??= cancelling ? '核实宿主完整终态' : '等待宿主回执'
  for (const kind of failures) blockers.push(kind + '有失败记录，需核实当前版本')
  if (failures.size) next ??= '运行 bot task check 核实当前版本'
  const missing = criteria.filter(c => c.status === 'missing').length
  if (missing) blockers.push(missing + ' 项缺少验收依据')
  next ??= missing ? '补齐当前成果的验证证据' : '运行 bot task check 核对当前成果'
  return { blockers, next }
}

// Called inside board()'s existing read transaction. Select only the fields
// needed for the panel. No file snapshots, command text or full host receipts.
export function taskProjection(db) {
  if (db.prepare('PRAGMA user_version').get().user_version !== 4) return () => null
  const spec = db.prepare('SELECT criteria FROM bot_requests WHERE request=?')
  const attempts = db.prepare(`SELECT id,step,attempt,role,channel,state,updated,owner,artifact,task_id AS task,worker_id AS worker,
    json_extract(requested,'$.instanceId') AS instance,json_extract(requested,'$.model') AS model,
    json_extract(actual,'$.instanceId') AS actualInstance,json_extract(actual,'$.model') AS actualModel,
    EXISTS (SELECT 1 FROM transfers WHERE request=a.request AND revision>=a.reserved_revision) AS transferred
    FROM bot_attempts a WHERE request=? ORDER BY position`)
  const receipts = db.prepare(`SELECT operation,owner,
    COALESCE(json_extract(receipt,'$.attempt.id'),json_extract(receipt,'$.attemptId')) AS id,
    json_extract(receipt,'$.binding.route') AS route,json_extract(receipt,'$.binding.threadId') AS thread,
    json_extract(receipt,'$.binding.environmentId') AS environment,json_extract(receipt,'$.binding.projectId') AS project,
    json_extract(receipt,'$.attempt.requested.instanceId') AS instance,json_extract(receipt,'$.attempt.requested.model') AS model,
    json_extract(receipt,'$.attempt.actual.instanceId') AS actualInstance,json_extract(receipt,'$.attempt.actual.model') AS actualModel,
    json_extract(receipt,'$.attempt.taskId') AS task,json_extract(receipt,'$.attempt.workerId') AS worker,
    json_extract(receipt,'$.attempt.artifact') AS artifact,
    json_extract(receipt,'$.hostRunId') AS run,json_extract(receipt,'$.attempt.state') AS state,
    json_extract(receipt,'$.verification') AS verification,json_extract(receipt,'$.next') AS next
    FROM bot_operations WHERE request=? AND operation IN ('host.dispatch','host.bind','host.observe','host.cancel')
    ORDER BY rowid`)
  const evidence = db.prepare(`SELECT id,kind,criterion,summary,passed,location,created
    FROM bot_evidence WHERE request=? ORDER BY position`)

  return (job, identity, links) => {
    const bound = spec.get(job.id)
    if (!bound) return null
    const records = new Map()
    for (const row of receipts.iterate(job.id)) {
      const group = records.get(row.id) ?? {}
      if (row.operation === 'host.dispatch') group.dispatch = row
      else if (row.operation === 'host.cancel') group.cancelling = true
      else group.observation = row
      records.set(row.id, group)
    }
    const runs = attempts.all(job.id).map(a => projectAttempt(a, records.get(a.id), job, identity, links))
    const byCriterion = new Map(JSON.parse(bound.criteria).map(name => [name, { ids: [] }]))
    const proofs = evidence.all(job.id).map(e => {
      const group = byCriterion.get(e.criterion)
      if (group) {
        group.ids.push(e.id)
        // Records are ordered by insertion. A later test does not resolve a
        // review, and neither can establish the current artifact's verdict.
        if (e.kind === 'tool' || e.kind === 'gap') group.check = e.passed
        if (e.kind === 'review') group.review = e.passed
      }
      return { id: e.id, kind: e.kind, criterion: panelText(e.criterion), summary: panelText(e.summary),
        passed: e.passed === null ? null : Boolean(e.passed), location: location(e.location), created: e.created }
    })
    const delivered = new Map((job.outcome?.items ?? []).map(item => [item.criterion, item]))
    const failures = new Set()
    const criteria = [...byCriterion].map(([name, { ids, check, review }]) => {
      const final = delivered.get(name)
      if (final) return { name: panelText(name), status: final.status,
        evidenceIds: [final.evidenceId, final.reviewEvidenceId].filter(id => id && ids.includes(id)) }
      if (check === 0) failures.add('工具验证')
      if (review === 0) failures.add('独立复核')
      return { name: panelText(name), status: check === undefined ? 'missing' : 'recorded', evidenceIds: ids }
    })
    const switching = job.state === 'active' && !!pendingSwitch(db, job.id)
    return {
      holdsWrite: job.state === 'active' || job.state === 'waiting',
      ...guidance(job, switching, runs, records, criteria, failures), pendingSwitch: switching,
      attempts: runs, criteria, evidence: proofs, deliveredArtifact: job.outcome?.artifact ?? null,
    }
  }
}
