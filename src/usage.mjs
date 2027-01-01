import { fields, fail } from './task-store.mjs'
import { attemptsFor } from './attempts.mjs'
import { pathKey } from './workspace.mjs'

// One cumulative reading per settled attempt. Neither a reservation nor a
// missing price is a zero-cost observation.
const metrics = ['tokens', 'costUsd', 'queueMs', 'waitMs', 'runMs']
// Fixed 10^-8 USD units avoid threshold misses such as 0.7 + 0.1 < 0.8.
const units = n => Math.round(n * 100_000_000)
const dollars = n => n / 100_000_000
const amount = (key, n) => n >= 0 && (key === 'costUsd'
  ? Number.isFinite(n) && Number.isSafeInteger(units(n)) && (n === 0 || units(n) > 0) : Number.isSafeInteger(n))

export function readMeter(value, attempt, runId, verification) {
  fields(value, ['taskId', 'runId', 'source', ...metrics])
  if (!attempt?.taskId || value.taskId !== attempt.taskId || !runId || value.runId !== runId ||
      verification !== 'confirmed' || !attempt.actual ||
      !['succeeded', 'failed', 'stopped'].includes(attempt.state) ||
      !['reported', 'estimated'].includes(value.source) ||
      !metrics.some(key => Object.hasOwn(value, key)) ||
      metrics.some(key => Object.hasOwn(value, key) && !amount(key, value[key]))) {
    fail('METER_MISMATCH', '用量须属于同一已核实的任务、回合和实际模型，缺失的值请省略。')
  }
  return Object.fromEntries(['source', ...metrics].filter(k => Object.hasOwn(value, k)).map(k => [k, value[k]]))
}

export function meteredAttempts(db, request, attempts = attemptsFor(db, request)) {
  if (!attempts.length) return []
  const meters = new Map()
  const rows = db.prepare("SELECT receipt FROM bot_operations WHERE request=? AND operation IN ('host.bind','host.observe','host.usage') ORDER BY rowid").all(request)
  for (const row of rows) {
    const { meter, attempt, attemptId } = JSON.parse(row.receipt)
    if (meter) meters.set(attemptId ?? attempt.id, meter)
  }
  return attempts.filter(a => a.channel !== 'local').map(a => ({ ...a, meter: meters.get(a.id) }))
}

export function summarizeUsage(rows) {
  const count = state => rows.filter(a => a.state === state).length
  let start = Infinity, end = -Infinity
  for (const a of rows) {
    start = Math.min(start, Date.parse(a.created))
    end = Math.max(end, Date.parse(a.updated))
  }
  const result = { reservations: rows.length, calls: rows.filter(a => a.state !== 'not_sent' && (a.taskId || (a.channel === 'native' && a.workerId))).length,
    reserved: count('reserved'), unknown: count('unknown'), running: count('running'),
    failed: count('failed'), stopped: count('stopped'), notSent: count('not_sent'),
    completed: count('succeeded'), rework: rows.filter(a => a.attempt > 1).length,
    observedMs: rows.length ? Math.max(0, end - start) : null, reported: {}, estimated: {}, missing: {} }
  const possible = rows.filter(a => a.state !== 'not_sent')
  for (const key of metrics) {
    for (const source of ['reported', 'estimated']) {
      const values = possible.filter(a => a.meter?.source === source && a.meter[key] != null)
      const money = key === 'costUsd'
      const sum = values.reduce((n, a) => n + (money ? units(a.meter[key]) : a.meter[key]), 0)
      result[source][key] = values.length && Number.isSafeInteger(sum) ? (money ? dollars(sum) : sum) : null
    }
    result.missing[key] = possible.filter(a => a.meter?.[key] == null).length
  }
  return result
}

function roles(rows) {
  return Array.from(Map.groupBy(rows, a => a.role), ([name, members]) => ({ name, ...summarizeUsage(members) }))
}

export function usageReport(db, ctx, requestId) {
  const requests = db.prepare('SELECT r.id,b.root FROM requests r JOIN bot_requests b ON b.request=r.id WHERE r.project=? AND b.user_id=?')
    .all(ctx.project, ctx.userId).filter(r => pathKey(r.root) === pathKey(ctx.root))
  const all = requests.flatMap(r => meteredAttempts(db, r.id))
  const rows = all.filter(a => a.requestId === requestId)
  return {
    project: summarizeUsage(all), roles: roles(all),
    task: summarizeUsage(rows), taskRoles: roles(rows),
    executions: rows.map(a => ({ attemptId: a.id, role: a.role, state: a.state,
      instance: a.actual?.instanceId ?? null, model: a.actual?.model ?? null, meter: a.meter ?? null,
      observedMs: Date.parse(a.updated) - Date.parse(a.created) })),
  }
}

// Historical rows are evidence counts. Only the recorded delivery verdict
// confers acceptance; a successful attempt alone is never a quality score.
export function qualityHistory({ artifact, attempts, evidence, criteria, outcome }) {
  const versions = new Set([artifact, ...attempts.map(a => a.artifact), ...evidence.map(e => e.artifact)])
  return [...versions].filter(Boolean).map(version => {
    const proofs = evidence.filter(e => e.artifact === version && e.kind !== 'note')
    const tested = new Set(proofs.filter(e => e.kind === 'tool').map(e => e.criterion))
    const checks = proofs.filter(e => e.kind === 'tool' || e.kind === 'review')
    return { artifact: version, current: artifact === version,
      delivered: outcome?.artifact === version ? outcome.items : null,
      failed: checks.filter(e => e.passed === false).map(e => e.id),
      retests: checks.filter(e => e.attemptId && attempts.some(a => a.id === e.attemptId && a.attempt > 1)).length,
      uncovered: criteria.filter(c => !tested.has(c)), evidence: proofs.map(e => e.id) }
  })
}

export function budgetWarnings(db, ctx, requestId, limits, role) {
  if (limits === undefined) return []
  fields(limits, ['project', 'implement', 'review'])
  const report = usageReport(db, ctx, requestId)
  const warnings = []
  for (const [scope, values] of Object.entries(limits)) {
    fields(values, ['calls', 'tokens', 'costUsd'])
    const usage = scope === 'project' ? report.project : report.roles.find(r => r.name === scope) ?? summarizeUsage([])
    for (const [key, limit] of Object.entries(values)) {
      if (!amount(key, limit)) fail('INVALID_POLICY', '累计用量提醒必须使用非负数。')
      if (scope !== 'project' && scope !== role) continue
      const scale = key === 'costUsd' ? units : n => n
      const value = key === 'calls' ? usage.reservations + 1 : scale(usage.reported[key] ?? 0) + scale(usage.estimated[key] ?? 0)
      if (value >= scale(limit) || usage.missing[key]) warnings.push({ scope, key, limit,
        reason: value >= scale(limit) ? 'threshold' : 'incomplete', missing: usage.missing[key] ?? 0 })
    }
  }
  return warnings
}
