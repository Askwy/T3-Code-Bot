import { randomUUID } from 'node:crypto'
import { checkMergeIdle } from './merge-git.mjs'
import { list, text, write } from './store.mjs'
import { enqueue, status, transition } from './queue.mjs'
import { identifyInTransaction } from './projects.mjs'
import { pathKey } from './workspace.mjs'
import { snapshotArtifact, normalizePaths } from './artifacts.mjs'
import { checkIntegration, hasWorktrees, validationTree, invalidAttempt } from './parallel.mjs'
import { pendingMerge, pendingSwitch } from './host-state.mjs'
import { attemptsFor, reserveAttempt, recordAttempt } from './attempts.mjs'
import { openDecision, answerDecision, invalidateDecision, decisionsFor } from './decisions.mjs'
import { addEvidence, deliveryCheck, evidenceFor } from './evidence.mjs'
import { fields, fail, fingerprint, identifier, receipt, remember } from './task-store.mjs'

const reads = new Set(['request.status', 'delivery.check'])
const mutations = new Set(['attempt.reserve', 'attempt.record', 'decision.open', 'decision.answer',
  'evidence.add', 'request.checkpoint', 'request.report', 'request.cancel', 'request.finish', 'request.takeover'])
const unsettled = new Set(['reserved', 'running', 'unknown'])

export function validateMessage(message) {
  fields(message, ['v', 'op', 'requestId', 'operationId', 'expectedRevision', 'input'])
  if (message.v !== 1) fail('INVALID_REQUEST', '任务接口只支持 v=1。')
  const { op, operationId, requestId, expectedRevision, input } = message
  if (reads.has(op)) {
    fields(message, ['v', 'op', 'requestId'])
    identifier(requestId, '需求号')
    return 'read'
  }
  if (op === 'request.start') {
    fields(message, ['v', 'op', 'operationId', 'input'])
    fields(input, ['goal', 'risk', 'paths', 'criteria'])
  } else {
    if (!mutations.has(op)) fail('INVALID_REQUEST', '不支持此任务操作。')
    identifier(requestId, '需求号')
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      fail('REVISION_REQUIRED', '请提交最新的 expectedRevision。')
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_REQUEST', '缺少 input 对象。')
  }
  identifier(operationId, '操作标识')
  return 'write'
}

function loadRequest(db, ctx, requestId) {
  const row = db.prepare(`SELECT r.*, b.paths, b.criteria, b.root FROM requests r
    JOIN bot_requests b ON r.id=b.request WHERE r.project=? AND r.id=? AND b.user_id=?`)
    .get(ctx.project, requestId, ctx.userId)
  if (!row || pathKey(row.root) !== pathKey(ctx.root)) fail('REQUEST_NOT_FOUND', '当前项目和用户下找不到该任务。')
  return { ...row, paths: JSON.parse(row.paths), criteria: JSON.parse(row.criteria) }
}

function enroll(db, ctx, message, hash) {
  const { operationId, input } = message
  // The same ingress event may reappear after its original request has ended.
  const key = 'bot:' + fingerprint([ctx.userId, operationId])
  const prior = db.prepare('SELECT id FROM requests WHERE project=? AND request_key=?').get(ctx.project, key)
  if (prior) {
    const row = loadRequest(db, ctx, prior.id)
    if (ctx.owner !== row.owner) fail('NOT_OWNER', '这项需求已由其他主控持有。')
    const replay = receipt(db, row, message, hash)
    if (!replay) fail('OPERATION_CONFLICT', '该请求标识已有记录，请核对原始需求。')
    return response(row, ctx, message, replay)
  }

  const criteria = list(input.criteria, '验收项')
  if (!criteria.length || criteria.length !== input.criteria.length) fail('INVALID_REQUEST', '请提供不重复的验收项。')
  for (const item of criteria) identifier(item, '验收项')
  const paths = normalizePaths(input.paths)
  const { artifact } = snapshotArtifact(ctx.root, paths)
  const request = enqueue(db, ctx.project, ctx.owner, {
    goal: input.goal, key, risk: input.risk,
  }, [ctx.root])
  db.prepare(`INSERT INTO bot_requests(request,user_id,root,criteria,paths,created)
    VALUES (?,?,?,?,?,?)`).run(request.id, ctx.userId, ctx.root, JSON.stringify(criteria), JSON.stringify(paths),
      new Date().toISOString())
  const row = loadRequest(db, ctx, request.id)
  remember(db, row, message, hash, { artifact })
  return response(row, ctx, message, { artifact })
}

function assertArtifact(row, artifact) {
  const current = snapshotArtifact(row.root, row.paths)
  if (current.artifact !== artifact) {
    fail('ARTIFACT_CHANGED', '成果已变化，请先读取状态，按当前内容重新验证。')
  }
  return current
}

function assessment(db, row, userId, artifact, risk = {}) {
  const attempts = attemptsFor(db, row.id)
  const decisions = decisionsFor(db, row.id)
  const previous = db.prepare('SELECT previous_owner FROM transfers WHERE request=?').all(row.id)
  const implementers = [row.owner, ...previous.map(t => t.previous_owner),
    ...attempts.filter(a => a.role === 'implement' && a.workerId).map(a => a.workerId)]
  return { artifact, criteria: row.criteria, userId, attempts, decisions, implementers,
    highRisk: risk.highRisk === true, weakEvidence: risk.weakEvidence === true }
}

function pending(attempts) {
  return attempts.filter(a => unsettled.has(a.state))
}

function mustBeSettled(db, row) {
  const open = pending(attemptsFor(db, row.id))
  if (open.some(a => a.state === 'unknown')) fail('EFFECT_UNKNOWN', '执行结果未知，请先核实现场，暂不释放写入权。')
  if (open.length) fail('ATTEMPT_PENDING', '仍有预留或运行中的操作，请核实已停止并记录回执。')
}

function checkDelivery(db, row, ctx, artifact, flags) {
  const context = assessment(db, row, ctx.userId, artifact, flags)
  const check = checkIntegration(db, row, row.root, artifact, context.attempts, deliveryCheck(db, row, context))
  if (pendingMerge(db, row.id)) check.blockers.push({ code: 'MERGE_PENDING', message: '自动整合待核实。' })
  if (pendingSwitch(db, row.id)) {
    check.blockers.push({ code: 'SWITCH_PENDING', message: '模型切换尚未核实，暂不能释放写入权。' })
  }
  if (row.state !== 'active') check.blockers.push({ code: 'NOT_ACTIVE', message: '当前需求不在可交付状态。' })
  if (row.owner !== ctx.owner) check.blockers.push({ code: 'NOT_OWNER', message: '当前会话尚未取得写入权。' })
  for (const a of pending(context.attempts)) {
    check.blockers.push({ code: a.state === 'unknown' ? 'EFFECT_UNKNOWN' : 'ATTEMPT_PENDING',
      message: '仍有待核实的执行记录。', attemptId: a.id })
  }
  return { ...check, ready: check.blockers.length === 0 && check.ready }
}

function response(row, ctx, message, data = {}) {
  return {
    v: 1, op: message.op, requestId: row.id, state: row.state, mine: row.owner === ctx.owner,
    revision: row.revision, ...(message.operationId ? { operationId: message.operationId } : {}),
    reused: false, mayDispatch: false, ...data,
  }
}

function inspect(db, ctx, message) {
  const row = loadRequest(db, ctx, message.requestId)
  if (message.op === 'delivery.check') {
    const { artifact } = snapshotArtifact(row.root, row.paths)
    return response(row, ctx, message, { artifact, delivery: checkDelivery(db, row, ctx, artifact) })
  }
  // A file locked by an editor must not hide the identifiers needed for recovery.
  let snapshot
  try { snapshot = snapshotArtifact(row.root, row.paths) } catch (error) {
    snapshot = { artifact: null, artifactError: error.code ?? 'ARTIFACT_IO' }
  }
  const info = status(db, ctx.project, ctx.owner, row.id)
  const attempts = attemptsFor(db, row.id)
  const decisions = decisionsFor(db, row.id)
  const recovery = pending(attempts).map(a => ({
    attemptId: a.id, step: a.step, state: a.state,
    next: a.state === 'running' ? 'verify_worker' : 'verify_effect', mayDispatch: false,
  }))
  return response(row, ctx, message, {
    ...snapshot, goal: info.goal, risk: row.risk, criteria: row.criteria, paths: row.paths,
    progress: info.progress, report: info.report, outcome: info.outcome, waitingFor: info.waitingFor,
    ...(info.state === 'queued' ? { ahead: info.ahead, blockedByOtherProject: info.blockedByOtherProject } : {}),
    attempts, decisions, evidence: evidenceFor(db, row.id), recovery,
    pendingSwitch: pendingSwitch(db, row.id), pendingMerge: pendingMerge(db, row.id),
    needsNewDecision: info.needsNewDecision ?? false,
    changedSinceDelivery: info.outcome?.artifact && snapshot.artifact
      ? info.outcome.artifact !== snapshot.artifact : null,
  })
}

function ensureWritable(row, op) {
  if (row.state === 'completed' || row.state === 'cancelled') fail('REQUEST_CLOSED', '需求已结束，不能再写入。')
  if (op === 'request.cancel' || op === 'request.takeover') return
  if (row.state === 'queued') fail('NOT_ACTIVE', '仍在等待写入权，请先核对队列。')
  if (row.state === 'waiting' && !['decision.open', 'decision.answer'].includes(op)) {
    fail('DECISION_PENDING', '请先处理当前问题。接管后的旧问题必须重新提出。')
  }
}

function apply(db, row, ctx, { op, input }, trustedHost = false) {
  const update = (action, data, delivery) => transition(db, ctx.project, ctx.owner, row.id, action,
    { ...data, revision: row.revision }, delivery)
  const journal = (label, detail) => update('journal', { op, label, detail: detail.slice(0, 700) })
  ensureWritable(row, op)
  const merge = pendingMerge(db, row.id)
  if (merge && op !== 'request.takeover') fail('MERGE_PENDING', '原整合尚未核实，不能变更任务或释放写入权。')
  if (op !== 'request.takeover' && pendingSwitch(db, row.id)) {
    fail('SWITCH_PENDING', '模型配置仍待核对，请先读回宿主选型或核实未决操作已停止。')
  }
  switch (op) {
    case 'request.takeover': {
      fields(input, merge ? ['checked', 'stopped', 'confirmedByUser', 'mergeId'] : ['checked', 'stopped', 'confirmedByUser'])
      if (merge) {
        if (input.mergeId !== merge.mergeId || input.stopped !== true || input.confirmedByUser !== true ||
            ![undefined, 'inactive', 'unknown'].includes(ctx.previousState)) {
          fail('MERGE_PENDING', '整合移交需用户确认、原主控已停和原整合操作号。接管后只可核实原操作。')
        }
        checkMergeIdle(row.root, merge)
      }
      if (row.owner === ctx.owner) fail('ALREADY_OWNER', '当前会话已持有需求。')
      if (ctx.previousOwner !== row.owner) fail('OWNER_UNVERIFIED', '接管前必须核实原会话及其写入现场。')
      if (![undefined, 'inactive', 'unknown'].includes(ctx.previousState)) {
        fail('OWNER_UNVERIFIED', '原主控仍在运行或状态无效，不能接管。')
      }
      if (ctx.previousState === 'unknown' && input.confirmedByUser !== true) {
        fail('OWNER_UNVERIFIED', '无法确认原线程，需要用户明确同意移交。')
      }
      invalidateDecision(db, row, '主控已移交，请重新提问')
      update('takeover', input)
      return { needsNewDecision: row.state === 'waiting' }
    }
    case 'request.cancel':
      fields(input, ['reason', 'stopped'])
      mustBeSettled(db, row)
      invalidateDecision(db, row, '需求已取消')
      return { outcome: update('cancel', input).outcome }
    case 'request.finish': {
      fields(input, ['artifact', 'result', 'stopped', 'highRisk', 'weakEvidence', 'limits', 'retro'])
      mustBeSettled(db, row)
      const { artifact } = assertArtifact(row, input.artifact)
      const check = checkDelivery(db, row, ctx, artifact, input)
      if (!check.ready) fail('DELIVERY_BLOCKED', '验收仍有阻塞，写入权已保留。', { blockers: check.blockers })
      const { verified, gaps, review, userDecision, items } = check
      const evidenceIds = [...new Set(items.flatMap(i => [i.evidenceId, i.reviewEvidenceId]).filter(Boolean))]
      const { outcome } = update('finish', { ...input, verified, gaps, review, userDecision },
        { artifact, items, evidenceIds })
      return { artifact, outcome }
    }
    case 'request.checkpoint':
      fields(input, ['done', 'pending', 'locations', 'next', 'report'])
      return { progress: update('checkpoint', input).progress }
    case 'request.report':
      fields(input, ['stage', 'agents', 'handoff'])
      return { report: update('report', input).report }
    case 'decision.open': {
      mustBeSettled(db, row)
      if (input.criterion !== undefined && !row.criteria.includes(input.criterion)) {
        fail('UNKNOWN_CRITERION', '该验收项不属于当前需求。')
      }
      if (input.artifact !== undefined) assertArtifact(row, input.artifact)
      if (input.purpose === 'gap') {
        const latest = evidenceFor(db, row.id).findLast(e => e.artifact === input.artifact &&
          e.criterion === input.criterion && ['tool', 'gap'].includes(e.kind))
        if (latest?.kind !== 'gap') fail('GAP_REQUIRED', '请先在当前成果版本登记相应的验收缺口。')
      }
      const decision = openDecision(db, row, input, ctx.userId)
      update('hold', { reason: decision.question })
      return { decision }
    }
    case 'decision.answer': {
      const decision = answerDecision(db, row, input, ctx.userId)
      if (decision.artifact) assertArtifact(row, decision.artifact)
      update('resume', { checked: '已按问题编号和版本确认 ' + decision.id })
      return { decision }
    }
    case 'attempt.reserve':
    case 'attempt.record': {
      const reserve = op === 'attempt.reserve'
      if (!trustedHost && !reserve && typeof input.attemptId === 'string' &&
          db.prepare(`SELECT 1 FROM bot_operations WHERE request=? AND operation='host.dispatch'
            AND json_extract(receipt,'$.attempt.id')=? LIMIT 1`).get(row.id, input.attemptId)) {
        fail('HOST_RECEIPT_REQUIRED', '受管派工请用 bot host 核实宿主回执，不能直接填写执行结果。')
      }
      if (reserve && !trustedHost && (input.role === 'implement' || input.channel === 't3') && hasWorktrees(db, row.id)) {
        fail('HOST_RECEIPT_REQUIRED', '并行批次的实现及 T3 调用需要原主控核对工作树授权。')
      }
      if (reserve) assertArtifact(row, input.artifact)
      const validatedTree = reserve ? validationTree(db, row, input.artifact) :
        input.state === 'succeeded' ? validationTree(db, row,
          attemptsFor(db, row.id).find(a => a.id === input.attemptId)?.artifact, input.attemptId) : null
      if (validatedTree && !reserve) {
        const original = attemptsFor(db, row.id).find(a => a.id === input.attemptId)
        assertArtifact(row, original.artifact)
      }
      const { reused, mayDispatch, ...attempt } = reserve
        ? reserveAttempt(db, row, input) : recordAttempt(db, row, input)
      if (!reused) journal(reserve ? '已预留执行' : '已登记执行回执',
        attempt.step + ' · 第 ' + attempt.attempt + ' 次 · ' + attempt.state)
      return { attempt, reused, mayDispatch, ...(validatedTree && { validatedTree }) }
    }
    case 'evidence.add': {
      const validatedTree = input.kind === 'note' ? null :
        validationTree(db, row, input.artifact, input.attemptId)
      const { artifact } = assertArtifact(row, input.artifact)
      const evidence = addEvidence(db, row, input, assessment(db, row, ctx.userId, artifact))
      journal('已登记验收证据', evidence.criterion + ' · ' + evidence.summary)
      return { evidence, ...(validatedTree && { validatedTree }) }
    }
    default:
      fail('INVALID_REQUEST', '未知任务操作。')
  }
}

// A version mismatch is itself an observation. Roll back the rejected operation,
// then durably invalidate its attempt before reporting the error. The worker must
// still be settled explicitly; an error never releases the writer lock.
function verifiedWrite(db, ctx, message, run) {
  const result = write(db, () => {
    db.exec('SAVEPOINT verification')
    try {
      const value = run()
      db.exec('RELEASE verification')
      return value
    } catch (error) {
      const attemptId = error.invalidAttemptId
      if (error.code !== 'INTEGRATION_CHANGED' || !attemptId) throw error
      db.exec('ROLLBACK TO verification; RELEASE verification')
      const row = loadRequest(db, ctx, message.requestId)
      if (row.owner !== ctx.owner || row.state !== 'active' || invalidAttempt(db, row.id, attemptId) ||
          !db.prepare('SELECT 1 FROM bot_attempts WHERE request=? AND id=?').get(row.id, attemptId)) throw error
      const op = 'validation.invalidated'
      transition(db, ctx.project, ctx.owner, row.id, 'journal', {
        op, revision: row.revision, label: '验证版本已失效', detail: '请核对停止并重新测试 · ' + attemptId })
      const updated = loadRequest(db, ctx, message.requestId)
      remember(db, updated, { op, operationId: randomUUID() }, fingerprint([op, attemptId]), { attemptId })
      error.revision = updated.revision
      return error
    }
  })
  if (result instanceof Error) throw result
  return result
}

// A host action shares the v4 queue transaction and operation keys. Raw host
// data and executable arguments are deliberately excluded from stored receipts.
export function hostTransaction(db, ctx, message, hash, handler) {
  return verifiedWrite(db, ctx, message, () => {
    const row = loadRequest(db, ctx, message.requestId)
    if (row.owner !== ctx.owner) fail('NOT_OWNER', '只有当前主控可以处理宿主操作。')
    const prior = receipt(db, row, message, hash)
    if (prior) return response(row, ctx, message, { ...prior, action: null, next: 'recover' })
    if (message.expectedRevision !== row.revision) {
      fail('REVISION_CONFLICT', '请核实最新任务和宿主状态。', { revision: row.revision })
    }
    if (row.state !== 'active') fail('NOT_ACTIVE', '只有已取得写入权的活动需求可处理宿主操作。')
    const view = inspect(db, ctx, { v: 1, op: 'request.status', requestId: row.id })
    if (view.pendingMerge && !['host.accept', 'host.abortMerge'].includes(message.op)) {
      fail('MERGE_PENDING', '原整合尚未核实，请核对主分支、提交和工作区后再继续。')
    }
    const { action = null, ...data } = handler(view, {
      apply: (op, input) => apply(db, row, ctx, { op, input }, true),
      log: (label, detail) => transition(db, ctx.project, ctx.owner, row.id, 'journal',
        { op: message.op, revision: row.revision, label, detail }),
    })
    const after = loadRequest(db, ctx, row.id)
    remember(db, after, message, hash, data)
    return response(after, ctx, message, { ...data, action })
  })
}

function mutate(db, ctx, message) {
  const hash = fingerprint(message)
  if (message.op === 'request.start') return enroll(db, ctx, message, hash)
  const row = loadRequest(db, ctx, message.requestId)
  const takeover = message.op === 'request.takeover'
  if (!takeover && row.owner !== ctx.owner) fail('NOT_OWNER', '仅当前主控可更改任务。')
  // Check identity before a receipt, but allow exact retries even if the
  // original success already moved the request to a new revision or state.
  const replay = receipt(db, row, message, hash)
  if (replay) {
    if (row.owner !== ctx.owner) fail('NOT_OWNER', '本次接管不属于当前主控。')
    return response(row, ctx, message, replay)
  }
  if (row.revision !== message.expectedRevision) {
    fail('REVISION_CONFLICT', '修订号已变化，请刷新后重新核对。', { revision: row.revision })
  }
  const data = apply(db, row, ctx, message)
  const after = loadRequest(db, ctx, row.id)
  remember(db, after, message, hash, data)
  return response(after, ctx, message, data)
}

// ctx is trusted host metadata. It must not be copied from a message.
export function runTask(db, ctx, message) {
  identifier(ctx.owner, '主控')
  identifier(ctx.userId, '用户')
  const mode = validateMessage(message)
  if (message.op === 'request.start' && ctx.site) {
    // A failed start must roll back a new registration or identity binding
    // together with the queue entry. Never claim a writer in a foreign project.
    return write(db, () => {
      const { site } = ctx
      const { tag } = identifyInTransaction(db, { ...site, managed: true }, { exact: true })
      const project = db.prepare('SELECT identity FROM projects WHERE tag=?').get(tag)
      if (project.identity && project.identity !== site.identity) {
        fail('PROJECT_MISMATCH', '当前目录属于其他 T3 项目，请在原项目中登记。')
      }
      return mutate(db, { ...ctx, project: tag, root: site.root }, message)
    })
  }
  identifier(ctx.project, '项目')
  if (mode === 'write') return verifiedWrite(db, ctx, message, () => mutate(db, ctx, message))
  return readTaskSnapshot(db, ctx, message, value => value)
}

// The journal and the P2 state must reflect the same committed revision.
export function readTaskSnapshot(db, ctx, message, project) {
  db.exec('BEGIN')
  try {
    const result = project(inspect(db, ctx, message))
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
