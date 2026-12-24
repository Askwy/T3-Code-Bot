import { id } from './store.mjs'
import { acceptedGap } from './decisions.mjs'

// The controller owns the transaction, verifies the request revision and
// computes the artifact. Evidence fields are records, never shell commands.
export function installEvidence(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_evidence (
      position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
      request TEXT NOT NULL REFERENCES requests(id),
      owner TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
      artifact TEXT NOT NULL, criterion TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('tool','review','note','gap')),
      summary TEXT NOT NULL, location TEXT, command TEXT, exit_code INTEGER,
      attempt_id TEXT, reviewer TEXT, passed INTEGER CHECK(passed IN (0,1)),
      created TEXT NOT NULL,
      CHECK((kind IN ('review','tool')) = (passed IS NOT NULL)),
      CHECK(kind != 'review' OR (attempt_id IS NOT NULL AND reviewer IS NOT NULL)),
      CHECK(kind != 'tool' OR (command IS NOT NULL AND location IS NOT NULL AND
        exit_code IS NOT NULL AND (passed=0 OR exit_code=0)))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS bot_evidence_by_request ON bot_evidence(request,position);
    CREATE UNIQUE INDEX IF NOT EXISTS bot_evidence_verdict
      ON bot_evidence(request,attempt_id,criterion) WHERE attempt_id IS NOT NULL;
  `)
}

function dto(item) {
  const { position, request, attempt_id, exit_code, passed, ...rest } = item
  return { ...rest, requestId: request, attemptId: attempt_id, exitCode: exit_code,
    passed: passed === null ? null : passed === 1 }
}

export function evidenceFor(db, requestId) {
  return db.prepare('SELECT * FROM bot_evidence WHERE request=? ORDER BY position').all(requestId).map(dto)
}

function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

function valid(test, message) {
  if (!test) fail('INVALID_EVIDENCE', message)
}

function value(s, label, max = 1000) {
  valid(typeof s === 'string' && s.length > 0 && s.length <= max && s.trim() === s &&
    s.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(s),
    label + '必须为有效的非空单行文本。')
  return s
}

function validateContext(context) {
  value(context.artifact, '当前成果版本')
  valid(Array.isArray(context.criteria) && context.criteria.length > 0 &&
    context.criteria.length <= 80 && new Set(context.criteria).size === context.criteria.length,
    '请提供 1 至 80 个不重复的验收项。')
  for (const criterion of context.criteria) value(criterion, '验收项')
}

// An attempt ID alone is not a review. Check again at delivery, since a new
// attempt, a controller transfer or later implementation can revoke it.
function attemptFor(row, context, attemptId, kind, passed) {
  const attempts = context.attempts ?? []
  const current = attempts.find(item => item.id === attemptId && item.requestId === row.id)
  if (!current || current.artifact !== context.artifact ||
      (current.state !== 'succeeded' && !(kind === 'tool' && !passed && current.state === 'failed'))) {
    fail('ATTEMPT_MISMATCH', '尝试不属于当前需求与成果版本，或回执状态不支持该证据。')
  }
  if (passed && attempts.some(a => a.requestId === row.id && a.step === current.step && a.attempt > current.attempt)) {
    fail('ATTEMPT_STALE', '该步骤已有更新的执行代次，请重新核实。')
  }
  if (kind === 'tool') {
    if (current.role === 'review') fail('ATTEMPT_MISMATCH', '审查回执不能代替测试记录。')
    return current
  }
  const excluded = new Set([row.owner, ...(context.implementers ?? [])])
  for (const a of attempts) {
    if (a.requestId !== row.id) continue
    excluded.add(a.owner)
    if (a.role === 'implement') {
      excluded.add(a.workerId)
      excluded.add(a.taskId)
    }
  }
  if (current.role !== 'review' || !current.workerId || excluded.has(current.workerId)) {
    fail('REVIEW_NOT_INDEPENDENT', '审查必须由未参与实现或主控的另一位执行者完成。')
  }
  return current
}

// Evidence may be reported in a different order than the work completed.
// A pass can supersede a failure only if it started after the failure AND
// every check overlapping that failure had settled. Never discard an
// overlapping verdict just because its receipt arrived second.
function verdict(records, attempts) {
  let failed, lastFailureEnd = 0, unboundFailure = 0
  let latest, latestStart = -1, boundPass, bestStart = -1
  const intervals = []
  for (const entry of records) {
    const attempt = attempts.get(entry.attemptId)
    const start = entry.attemptId ? attempt?.reservedRevision : entry.revision
    const end = entry.attemptId ? attempt?.settledRevision : entry.revision
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        (entry.attemptId && (start < 1 || end <= start || end >= entry.revision))) {
      return { invalid: true, effective: entry }
    }
    if (!entry.passed) {
      if (end > lastFailureEnd) { lastFailureEnd = end; failed = entry }
      if (!entry.attemptId) unboundFailure = Math.max(unboundFailure, end)
      continue
    }
    if (start > latestStart) { latestStart = start; latest = entry }
    if (attempt) {
      intervals.push({ start, end })
      if (start > bestStart) { bestStart = start; boundPass = entry }
    }
  }
  if (!failed) return { effective: latest }
  let cutoff = lastFailureEnd
  for (const interval of intervals) {
    if (interval.start < lastFailureEnd) cutoff = Math.max(cutoff, interval.end)
  }
  return {
    effective: bestStart >= cutoff ? boundPass : failed,
    failed, cutoff, unboundFailure,
    conflict: cutoff > lastFailureEnd || (bestStart >= 0 && bestStart < lastFailureEnd),
  }
}

function histories(db, row, context, criterion = null) {
  const records = db.prepare(`SELECT * FROM bot_evidence WHERE request=? AND artifact=?
    AND kind!='note' AND (? IS NULL OR criterion=?) ORDER BY position`)
    .iterate(row.id, context.artifact, criterion, criterion)
  const groups = new Map()
  const attempts = new Map(context.attempts.filter(a => a.requestId === row.id).map(a => [a.id, a]))
  for (const raw of records) {
    const group = groups.get(raw.criterion) ?? { checks: [], reviews: [] }
    const item = dto(raw)
    if (item.kind === 'review') group.reviews.push(item)
    else if (item.kind === 'gap') {
      group.gap = item
      group.checks.length = 0
    } else group.checks.push(item)
    groups.set(raw.criterion, group)
  }
  for (const group of groups.values()) {
    group.tools = verdict(group.checks, attempts)
    group.audits = verdict(group.reviews, attempts)
    group.check = group.tools.effective ?? group.gap
    group.review = group.audits.effective
  }
  return groups
}

function stale() {
  fail('ATTEMPT_STALE', '验证尝试早于当前结论或时间顺序无法核实，请重新验证。')
}

function validateOrder(row, context, entry, history) {
  const { attemptId, kind, passed, revision, criterion } = entry
  const group = kind === 'review' ? history.audits : history.tools
  if (!attemptId) {
    if (kind === 'tool' && passed && (group?.failed || history.gap)) {
      fail('NEW_ATTEMPT_REQUIRED', '已知失败或验收缺口须补充新的测试尝试，不能仅用未绑定的通过声明覆盖。')
    }
    return null
  }
  const attempt = attemptFor(row, context, attemptId, kind, passed)
  const { reservedRevision: start, settledRevision: end } = attempt
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 1 || start >= end || end >= revision) stale()
  if (kind === 'review' && history.check?.kind === 'gap' && start < history.check.revision) {
    fail('REVIEW_STALE', '审查早于本项最新缺口，请针对该缺口重新独立复核。')
  }
  if (kind === 'tool') {
    if (passed && history.gap && start < history.gap.revision) stale()
    if (passed && group?.unboundFailure && end <= group.unboundFailure) stale()
    const rejected = (context.decisions ?? []).some(d => d.requestId === row.id && d.project === row.project &&
      d.purpose === 'gap' && d.state === 'answered' && d.answer === 'reject' &&
      d.artifact === context.artifact && d.criterion === criterion && d.revision >= start)
    if (rejected) stale()
  }
  if (passed && group?.failed?.attemptId) {
    const failure = context.attempts.find(a => a.id === group.failed.attemptId)
    // Only a pass which ended before the failure even started is obsolete.
    // Overlaps are retained so a third parallel pass cannot hide the conflict.
    if (failure && end <= failure.reservedRevision) stale()
  }
  return attempt
}

const extras = {
  note: [], gap: [], review: ['attemptId', 'passed'],
  tool: ['attemptId', 'command', 'exitCode', 'passed'],
}

export function addEvidence(db, row, input, context) {
  validateContext(context)
  valid(input && typeof input === 'object' && !Array.isArray(input) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(input)) &&
    typeof input.kind === 'string' && Object.hasOwn(extras, input.kind), '证据类型无效。')
  const { kind, artifact, criterion } = input
  const fields = ['kind', 'artifact', 'criterion', 'summary', 'location', ...extras[kind]]
  valid(Object.keys(input).every(k => fields.includes(k)), '证据含未知字段或与类型不符的字段。')
  if (artifact !== context.artifact) fail('ARTIFACT_MISMATCH', '成果版本已变更，请重新验证。')
  if (!context.criteria.includes(criterion)) fail('UNKNOWN_CRITERION', '验收项不属于当前需求。')
  const summary = value(input.summary, '证据摘要')
  const location = kind === 'tool' || Object.hasOwn(input, 'location')
    ? value(input.location, '证据位置', 2000) : null
  const attemptId = kind === 'review' || Object.hasOwn(input, 'attemptId')
    ? value(input.attemptId, '执行记录标识', 300) : null
  if (kind === 'review' || Object.hasOwn(input, 'passed')) {
    valid(typeof input.passed === 'boolean', '请明确证据是否通过。')
  }
  let passed = null
  if (kind === 'tool') {
    value(input.command, '测试命令', 2000)
    valid(Number.isSafeInteger(input.exitCode), '请提供整数退出码。')
    valid(input.exitCode === 0 || input.passed !== true, '非零退出码不能标记为通过。')
    passed = input.exitCode === 0 && input.passed !== false
  }
  if (kind === 'review') passed = input.passed

  if (attemptId && db.prepare(`SELECT 1 FROM bot_evidence
    WHERE request=? AND attempt_id=? AND criterion=? AND artifact=? AND kind=?`)
    .get(row.id, attemptId, criterion, artifact, kind)) {
    fail('VERDICT_EXISTS', '该次执行已登记本项结论。重测或重审应使用新尝试。')
  }
  const history = histories(db, row, context, criterion).get(criterion) ?? {}
  if (kind === 'gap' && history.check?.passed === false) {
    fail('KNOWN_FAILURE', '已经验证失败的项目不能改记为缺口，请先重测。')
  }
  const attempt = validateOrder(row, context, { attemptId, kind, passed, criterion, revision: row.revision + 1 }, history)
  const record = db.prepare(`INSERT INTO bot_evidence
    (id,request,owner,revision,artifact,criterion,kind,summary,location,command,exit_code,
     attempt_id,reviewer,passed,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`)
    .get(id(), row.id, row.owner, row.revision + 1, artifact, criterion, kind, summary, location,
      input.command ?? null, input.exitCode ?? null, attemptId, kind === 'review' ? attempt.workerId : null,
      passed == null ? null : Number(passed), new Date().toISOString())
  return dto(record)
}

function description(item) {
  const result = item.criterion + ' · ' + item.summary
  return result.length <= 1000 ? result : item.criterion
}

export function deliveryCheck(db, row, context) {
  validateContext(context)
  const blockers = []
  const verified = []
  const gaps = []
  const items = []
  const decisions = []
  const history = histories(db, row, context)
  const reviewAll = row.risk !== 'normal' || context.highRisk || context.weakEvidence

  let review = null
  let latestReview = -1
  for (const criterion of context.criteria) {
    const group = history.get(criterion) ?? {}
    const { check: item, review: finding, tools, audits } = group
    const result = { criterion, status: 'missing', evidenceId: item?.id ?? null }
    if (tools?.invalid || audits?.invalid) {
      blockers.push({ code: 'ATTEMPT_STALE', criterion, message: '无法核实相关执行的时间顺序。' })
      result.status = 'stale'
      items.push(result)
      continue
    }
    if (!finding && (reviewAll || item?.kind === 'gap')) {
      blockers.push({ code: 'REVIEW_MISSING', criterion, message: '此验收项需要当前版本的独立审查。' })
    } else if (finding && !finding.passed) {
      blockers.push({ code: 'REVIEW_FAILED', criterion, message: audits.conflict
        ? '审查结论存在冲突，请在相关审查都结束后重新独立复核。' : '独立审查未通过，需要解决问题并重新审查。' })
    } else if (finding) {
      try {
        const attempt = validateOrder(row, context, finding, group)
        if (attempt.workerId !== finding.reviewer) fail('REVIEW_STALE', '审查者身份已变化。')
        result.reviewEvidenceId = finding.id
        if (finding.revision > latestReview) {
          review = { by: finding.reviewer, independent: true, conclusion: finding.summary }
          latestReview = finding.revision
        }
      } catch (error) {
        blockers.push({ code: error.code, message: error.message, criterion })
      }
    }

    if (!item) {
      blockers.push({ code: 'EVIDENCE_MISSING', criterion, message: '缺少当前版本的工具验证或明确的验证缺口。' })
    } else if (item.kind === 'gap') {
      const answer = acceptedGap(db, row, context.artifact, criterion, context.userId, item.revision, context.decisions)
      gaps.push(description(item))
      result.status = answer ? 'accepted_gap' : 'pending_gap'
      if (answer) {
        result.decisionId = answer.id
        decisions.push(answer.id)
      } else {
        blockers.push({ code: 'GAP_NOT_ACCEPTED', criterion, message: '缺少用户对本次验证缺口的明确接受。' })
      }
    } else if (!item.passed) {
      result.status = 'failed'
      blockers.push({ code: 'TOOL_FAILED', criterion, message: tools.conflict
        ? '并行验证结论冲突，请在相关检查都结束后重新验证。' : '当前版本的工具验证未通过。' })
      if (tools.conflict) blockers.push({ code: 'ATTEMPT_STALE', criterion,
        message: '已有通过记录未满足重验所需的开始版本。' })
    } else {
      try {
        validateOrder(row, context, item, group)
        result.status = 'passed'
        verified.push(description(item))
      } catch (error) {
        result.status = 'stale'
        blockers.push({ code: error.code, message: error.message, criterion })
      }
    }
    items.push(result)
  }
  const userDecision = decisions.length && decisions.length === gaps.length
    ? '用户已逐项接受 ' + decisions.length + ' 项缺口。答复记录见 ' + decisions.slice(0, 3).join('、') +
      (decisions.length > 3 ? ' 等，完整编号见各验收项。' : '。') : null
  return { ready: !blockers.length, artifact: context.artifact, blockers, verified, gaps, review, userDecision, items }
}
