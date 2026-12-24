import { isDeepStrictEqual } from 'node:util'
import { id, text } from './store.mjs'
import { normalizeSelection } from './catalog.mjs'

// The caller owns the write transaction and checks the request's state,
// project, controller and revision. No host work happens in this module.
export function installAttempts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_attempts (
      position INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE, request TEXT NOT NULL REFERENCES requests(id),
      step TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt >= 1),
      owner TEXT NOT NULL, reserved_revision INTEGER NOT NULL, settled_revision INTEGER,
      role TEXT NOT NULL CHECK(role IN ('implement','review','other')),
      channel TEXT NOT NULL CHECK(channel IN ('t3','native','local')),
      artifact TEXT NOT NULL, requested TEXT, actual TEXT,
      state TEXT NOT NULL CHECK(state IN ('reserved','running','unknown','succeeded','failed','stopped','not_sent')),
      worker_id TEXT, task_id TEXT, checked TEXT, summary TEXT,
      revision INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL, updated TEXT NOT NULL,
      CHECK((state IN ('succeeded','failed','stopped','not_sent')) = (settled_revision IS NOT NULL)),
      CHECK(settled_revision IS NULL OR settled_revision > reserved_revision),
      UNIQUE(request, step, attempt), UNIQUE(request, task_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS bot_attempts_by_request ON bot_attempts(request, position);
  `)
}

const terminal = new Set(['succeeded', 'failed', 'stopped', 'not_sent'])

function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

function requireInput(condition, message) {
  if (!condition) fail('INVALID_ATTEMPT', message)
}

function fields(value, names) {
  requireInput(value && typeof value === 'object' && !Array.isArray(value) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).every(key => names.includes(key)), '执行记录字段不符合要求。')
}

function string(value, label, limit = 1000) {
  requireInput(typeof value === 'string' && value.isWellFormed(), label + '必须为有效文本。')
  try {
    return text(value, label, limit)
  } catch (error) {
    fail('INVALID_ATTEMPT', error.message)
  }
}

function identifier(value, label) {
  const result = string(value, label, 300)
  requireInput(value === result && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(result),
    label + '必须是不含边界空白的单行标识。')
  return result
}

function selection(value) {
  fields(value, ['instanceId', 'model', 'options'])
  if (Object.hasOwn(value, 'options')) {
    requireInput(value.options && typeof value.options === 'object' && !Array.isArray(value.options),
      '模型参数应为键值对象。')
  }
  let ref
  try {
    ref = normalizeSelection(value)
  } catch {
    fail('INVALID_ATTEMPT', '模型记录需要明确的实例、模型和合法的参数。')
  }
  identifier(ref.instanceId, '模型实例')
  identifier(ref.model, '模型标识')
  for (const [name, option] of Object.entries(ref.options)) {
    const key = identifier(name, '模型参数名').replace(/[-._\s]/g, '').toLowerCase()
    requireInput(!/^(?:apikey|clientsecret|password|secret|privatekey|authorization|credentials|cookie|(?:access|auth|refresh|bearer)?token)$/.test(key),
      '模型参数不能包含凭据。')
    requireInput(typeof option === 'boolean' || option.isWellFormed(), '模型参数值必须为有效文本或布尔值。')
  }
  requireInput(JSON.stringify(ref).length <= 4096, '模型记录过长。')
  return ref
}

function dto(r) {
  return {
    requestId: r.request, id: r.id, step: r.step, attempt: r.attempt, owner: r.owner,
    role: r.role, channel: r.channel, artifact: r.artifact, state: r.state,
    requested: JSON.parse(r.requested), actual: JSON.parse(r.actual),
    workerId: r.worker_id, taskId: r.task_id, checked: r.checked, summary: r.summary,
    reservedRevision: r.reserved_revision, settledRevision: r.settled_revision,
    revision: r.revision, created: r.created, updated: r.updated,
  }
}

export function attemptsFor(db, requestId) {
  return db.prepare('SELECT * FROM bot_attempts WHERE request=? ORDER BY position').all(requestId).map(dto)
}

export function reserveAttempt(db, row, input) {
  fields(input, ['step', 'attempt', 'artifact', 'role', 'channel', 'requested'])
  const { attempt, role = 'other', channel = 'local' } = input
  const step = identifier(input.step, '执行步骤')
  const artifact = identifier(input.artifact, '成果版本')
  const requested = Object.hasOwn(input, 'requested') ? selection(input.requested) : null
  requireInput(Number.isSafeInteger(attempt) && attempt >= 1, '执行代次必须为正整数。')
  requireInput(['implement', 'review', 'other'].includes(role), '执行角色无效。')
  requireInput(['t3', 'native', 'local'].includes(channel), '执行通道无效。')

  const existing = db.prepare('SELECT * FROM bot_attempts WHERE request=? AND step=? AND attempt=?')
    .get(row.id, step, attempt)
  if (existing) {
    if (existing.role !== role || existing.channel !== channel || existing.artifact !== artifact ||
        !isDeepStrictEqual(JSON.parse(existing.requested), requested)) {
      fail('ATTEMPT_CONFLICT', '同一执行代次已绑定其他参数，请先核实原记录。')
    }
    return { ...dto(existing), reused: true, mayDispatch: false }
  }

  const prior = db.prepare('SELECT * FROM bot_attempts WHERE request=? AND step=? ORDER BY attempt DESC LIMIT 1')
    .get(row.id, step)
  if (prior && !terminal.has(prior.state)) {
    if (prior.state === 'unknown') fail('EFFECT_UNKNOWN', '原执行结果未知，请先核实现场，不能再次派工。')
    fail('ATTEMPT_PENDING', '原执行仍待核实或尚未停止，不能再次派工。')
  }
  if (attempt !== (prior?.attempt ?? 0) + 1) fail('ATTEMPT_SEQUENCE', '执行代次必须从 1 开始连续递增。')
  if (prior && prior.role !== role) fail('ATTEMPT_CONFLICT', '同一执行步骤不能改变角色。')

  const now = new Date().toISOString()
  const saved = db.prepare(`INSERT INTO bot_attempts
    (id,request,step,attempt,owner,reserved_revision,role,channel,artifact,requested,state,created,updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,'reserved',?,?) RETURNING *`)
    .get(id(), row.id, step, attempt, row.owner, row.revision, role, channel, artifact,
      requested && JSON.stringify(requested), now, now)
  return { ...dto(saved), reused: false, mayDispatch: true }
}

function validateTransition(db, row, before, next, checked) {
  if (terminal.has(before.state)) fail('ATTEMPT_CLOSED', '该代执行已结束，迟到的回执不能改写结论。')
  const transferred = before.owner !== row.owner || db.prepare(
    'SELECT 1 FROM transfers WHERE request=? AND revision>=? LIMIT 1'
  ).get(row.id, before.reserved_revision)
  const { state, workerId, taskId, actual } = next
  if (transferred && !['stopped', 'not_sent'].includes(state)) {
    fail('ATTEMPT_OWNER_CHANGED', '主控已移交，仅可核实原执行已停止或未发送。')
  }
  if (!checked && ((before.state === 'unknown' && state !== 'unknown') ||
      ['not_sent', 'stopped', 'failed'].includes(state))) {
    fail('ATTEMPT_CHECK_REQUIRED', '请提供本次核实依据 checked，再确认执行结果。')
  }
  if (state === 'not_sent' && (workerId || taskId || actual || before.state === 'running')) {
    fail('ATTEMPT_TRANSITION', '已有派工依据，不能再标为未发送。')
  }
  if (state === 'running' || state === 'succeeded') {
    requireInput(workerId || taskId, '运行中的执行需要真实的执行者或任务标识。')
    if (before.channel === 't3') requireInput(taskId, 'T3 执行需要真实的任务标识。')
    if (state === 'succeeded') requireInput(workerId, '成功回执需要可核对的执行者标识。')
  }
  if (taskId && db.prepare('SELECT 1 FROM bot_attempts WHERE request=? AND task_id=? AND id!=?')
    .get(row.id, taskId, before.id)) {
    fail('ATTEMPT_IDENTITY', '该任务标识已绑定另一条执行记录。')
  }
}

export function recordAttempt(db, row, input) {
  fields(input, ['attemptId', 'state', 'workerId', 'taskId', 'actual', 'checked', 'summary'])
  const attemptId = identifier(input.attemptId, '执行记录标识')
  const { state } = input
  requireInput(terminal.has(state) || state === 'running' || state === 'unknown', '回执状态无效。')
  const before = db.prepare('SELECT * FROM bot_attempts WHERE request=? AND id=?').get(row.id, attemptId)
  if (!before) fail('ATTEMPT_NOT_FOUND', '当前需求中找不到该执行记录。')

  const original = dto(before)
  // A previous status note (e.g., missing receipt) is not the new outcome.
  const next = { ...original, state, summary: state === original.state ? original.summary : null }
  for (const name of ['workerId', 'taskId', 'actual']) {
    if (!Object.hasOwn(input, name)) continue
    const value = name === 'actual' ? selection(input.actual) : identifier(input[name], name)
    if (original[name] !== null && !isDeepStrictEqual(original[name], value)) {
      fail('ATTEMPT_IDENTITY', '回执与已绑定的执行者、任务或实际模型不符。')
    }
    next[name] = value
  }
  if (Object.hasOwn(input, 'checked')) next.checked = string(input.checked, '核实依据')
  if (Object.hasOwn(input, 'summary')) next.summary = string(input.summary, '执行摘要', 2000)
  if (isDeepStrictEqual(next, original)) return { ...original, reused: true, mayDispatch: false }
  validateTransition(db, row, before, next, Object.hasOwn(input, 'checked'))

  // The caller journals this transition at the next request revision, in this transaction.
  const settledRevision = terminal.has(state) ? row.revision + 1 : null
  const saved = db.prepare(`UPDATE bot_attempts SET state=?,worker_id=?,task_id=?,actual=?,checked=?,summary=?,
    settled_revision=?,revision=revision+1,updated=? WHERE id=? AND revision=? RETURNING *`)
    .get(state, next.workerId, next.taskId, next.actual && JSON.stringify(next.actual), next.checked,
      next.summary, settledRevision, new Date().toISOString(), before.id, before.revision)
  if (!saved) fail('REVISION_CONFLICT', '执行记录已更新，请重新核实。')
  return { ...dto(saved), reused: false, mayDispatch: false }
}
