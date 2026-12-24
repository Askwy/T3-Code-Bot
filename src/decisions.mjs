import { id } from './store.mjs'

const gapChoices = ['accept', 'reject']

function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

function valid(condition, message) {
  if (!condition) fail('DECISION_INVALID', message)
}

function fields(input, allowed) {
  valid(input !== null && typeof input === 'object' && !Array.isArray(input) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(input)) &&
    Object.keys(input).every(k => allowed.includes(k)), '请提供约定的确认字段。')
}

// Identifiers and answers must survive a SQLite round trip unchanged. In
// particular, never coerce, case-fold or trim an answer into "accept".
function value(s, label, max = 2000) {
  valid(typeof s === 'string' && s.length > 0 && s.length <= max && s.trim() === s &&
    s.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(s),
    label + '必须是有效的非空单行文本。')
  return s
}

export function installDecisions(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_decisions (
      id TEXT PRIMARY KEY, request TEXT NOT NULL REFERENCES requests(id),
      project TEXT NOT NULL REFERENCES projects(tag), owner TEXT NOT NULL, user_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision > 0),
      purpose TEXT NOT NULL CHECK(purpose IN ('question','gap')),
      artifact TEXT, criterion TEXT, question TEXT NOT NULL, choices TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('open','answered','invalidated')),
      answer TEXT, created TEXT NOT NULL, consumed TEXT, invalidated TEXT, reason TEXT,
      UNIQUE(request, revision),
      CHECK(purpose != 'gap' OR (artifact IS NOT NULL AND criterion IS NOT NULL
        AND choices = '["accept","reject"]' AND (answer IS NULL OR answer IN ('accept','reject')))),
      CHECK((state = 'answered') = (answer IS NOT NULL)),
      CHECK((state = 'answered') = (consumed IS NOT NULL)),
      CHECK((state = 'invalidated') = (invalidated IS NOT NULL)),
      CHECK((state = 'invalidated') = (reason IS NOT NULL))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS bot_decisions_open ON bot_decisions(request) WHERE state='open';
  `)
}

function dto(record) {
  if (!record) return null
  const { request, user_id, choices, ...decision } = record
  return { ...decision, requestId: request, userId: user_id, choices: JSON.parse(choices) }
}

function stale() {
  fail('DECISION_STALE', '待答问题已变更、已消费或不属于当前身份，请重新读取任务。')
}

function isCurrent(db, row) {
  return db.prepare(`SELECT 1 FROM requests
    WHERE id=? AND project=? AND owner=? AND state=? AND revision=?`)
    .get(row.id, row.project, row.owner, row.state, row.revision)
}

// The caller changes requests.state/revision in the same write transaction.
// Decisions retain the revision of the question, including after consumption.
export function openDecision(db, row, input, userId) {
  if (!['active', 'waiting'].includes(row.state)) fail('DECISION_STATE', '仅活动或等待中的任务可提问。')
  fields(input, ['question', 'choices', 'purpose', 'artifact', 'criterion'])
  const { question, purpose = 'question', artifact = null, criterion = null } = input
  const choices = input.choices === undefined && purpose === 'gap' ? gapChoices : input.choices
  valid(purpose === 'question' || purpose === 'gap', '不支持该问题用途。')
  value(userId, '用户身份')
  value(question, '问题')
  if (purpose === 'gap' || artifact !== null) value(artifact, '成果版本')
  if (purpose === 'gap' || criterion !== null) value(criterion, '验收项')
  valid(Array.isArray(choices) && choices.length > 0 && choices.length <= 80 &&
    new Set(choices).size === choices.length, '需提供 1 到 80 个不重复选项。')
  for (const choice of choices) value(choice, '选项', 1000)
  if (purpose === 'gap') {
    valid(choices.length === 2 && gapChoices.every((s, i) => choices[i] === s),
      '验收缺口只能按顺序使用 accept 和 reject 选项。')
  }
  if (!isCurrent(db, row)) stale()
  if (row.state === 'waiting') invalidateDecision(db, row, '问题已替换')
  const record = db.prepare(`INSERT INTO bot_decisions
    (id,request,project,owner,user_id,revision,purpose,artifact,criterion,question,choices,state,created)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'open',?) ON CONFLICT DO NOTHING RETURNING *`)
    .get(id(), row.id, row.project, row.owner, userId, row.revision + 1, purpose, artifact, criterion,
      question, JSON.stringify(choices), new Date().toISOString())
  if (!record) stale()
  return dto(record)
}

export function answerDecision(db, row, input, userId) {
  if (row.state !== 'waiting') fail('DECISION_STATE', '当前任务没有等待答复。')
  fields(input, ['decisionId', 'answer'])
  const decisionId = value(input.decisionId, '问题标识')
  const answer = value(input.answer, '答复', 1000)
  value(userId, '用户身份')
  if (!isCurrent(db, row)) stale()
  const decision = db.prepare(`SELECT choices FROM bot_decisions
    WHERE id=? AND request=? AND project=? AND owner=? AND user_id=? AND revision=? AND state='open'`)
    .get(decisionId, row.id, row.project, row.owner, userId, row.revision)
  if (!decision) stale()
  valid(JSON.parse(decision.choices).includes(answer), '请选择当前问题中列出的选项。')
  const result = db.prepare(`UPDATE bot_decisions SET state='answered', answer=?, consumed=?
    WHERE id=? AND state='open' RETURNING *`).get(answer, new Date().toISOString(), decisionId)
  if (!result) stale()
  return dto(result)
}

export function invalidateDecision(db, row, reason) {
  value(reason, '失效原因')
  if (!isCurrent(db, row)) stale()
  return dto(db.prepare(`UPDATE bot_decisions SET state='invalidated', reason=?, invalidated=?
    WHERE request=? AND project=? AND state='open' RETURNING *`)
    .get(reason, new Date().toISOString(), row.id, row.project))
}

export function decisionsFor(db, requestId) {
  return db.prepare('SELECT * FROM bot_decisions WHERE request=? ORDER BY revision')
    .all(requestId).map(dto)
}

export function acceptedGap(db, row, artifact, criterion, userId, afterRevision = 0, history) {
  // Check the latest question first. A rejection or a replacement must not
  // expose an older acceptance, even if the newer owner or user is different.
  if (!history && !isCurrent(db, row)) return null
  const answer = (history ?? decisionsFor(db, row.id)).findLast(d =>
    d.requestId === row.id && d.project === row.project && d.purpose === 'gap' &&
    d.artifact === artifact && d.criterion === criterion)
  if (answer?.state !== 'answered' || answer.answer !== 'accept' || answer.owner !== row.owner ||
      !answer.userId || (userId !== undefined && userId !== answer.userId) ||
      !(answer.revision > afterRevision && answer.revision < row.revision)) return null
  // A transfer back to the same owner must not revive an earlier acceptance.
  const transferred = db.prepare('SELECT 1 FROM transfers WHERE request=? AND revision>=? LIMIT 1')
    .get(row.id, answer.revision)
  return transferred ? null : answer
}
