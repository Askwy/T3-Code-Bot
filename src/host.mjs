import { isDeepStrictEqual } from 'node:util'
import { consumeWorkspace } from './worktree-approval.mjs'
import { projectChild } from './t3-observation.mjs'
import { checkoutIdentity } from './parallel-git.mjs'
import { advanceCheckout } from './merge-git.mjs'
import { parallelPlan, prepareWorktree, integrate, observeCheckout, reviewResults } from './parallel.mjs'
import { usageReport, budgetWarnings, readMeter, qualityHistory } from './usage.mjs'
import { normalizeSelection } from './catalog.mjs'
import { authorizeDispatch } from './host-policy.mjs'
import { verifyDestination, checkWorkspace } from './host-scope.mjs'
import { normalizeReceipt, cancelReceipt } from './host-receipt.mjs'
import { threadStarted, threadReceipt } from './host-thread.mjs'
import { prepareSwitch, verifySwitch } from './host-switch.mjs'
import { pendingSwitch } from './host-state.mjs'
import { fail, fields, fingerprint, identifier } from './task-store.mjs'
import { hostTransaction, readTaskSnapshot } from './tasks.mjs'
import { text } from './store.mjs'
import { withHostPreferences } from './preferences.mjs'

const policyFields = ['environmentId', 'allowedInstances', 'access', 'maxCalls',
  'maxConcurrentChildren', 'maxReviewRounds', 'maxCost', 'maxTokens', 'allowHistory']
const open = new Set(['reserved', 'running', 'unknown'])
const operations = new Set(['host.dispatch', 'host.bind', 'host.observe', 'host.lost',
  'host.cancel', 'host.cancelAck', 'host.resolve', 'host.integrate', 'host.merge', 'host.abortMerge', 'host.accept', 'host.usage', 'host.switch', 'host.verify', 'host.settle'])

export function validateHostMessage(message) {
  fields(message, ['v', 'op', 'operationId', 'requestId', 'expectedRevision', 'input'])
  if (message.v !== 1 || !operations.has(message.op)) fail('INVALID_HOST_OP', '不支持这个宿主操作。')
  identifier(message.requestId, '需求号')
  identifier(message.operationId, '操作号')
  if (!Number.isSafeInteger(message.expectedRevision) || message.expectedRevision < 1) {
    fail('REVISION_REQUIRED', '请提供当前任务修订号。')
  }
}

function permissions(ctx, policy, requestId, op) {
  fields(policy, [...policyFields, 'v', 'requestId', 'route', 'threadId', 'controllerId',
    'projectId', 'approvedModels', 'allowSwitch', 'runtimeMode', 'parallel', 'results', 'warn', 'merge'])
  if (policy.v !== 1 || policy.requestId !== requestId || policy.controllerId !== ctx.owner ||
      !['delegate', 'thread'].includes(policy.route) ||
      (!['host.resolve', 'host.settle'].includes(op) && (policy.route === 'delegate') !== (policy.threadId === ctx.owner))) {
    fail('HOST_SCOPE', '请在原主控中核实本次需求的环境、项目和目标线程。')
  }
  for (const key of ['threadId', 'controllerId', 'projectId', 'environmentId']) identifier(policy[key], '授权范围')
  // Revocation stops new work. It must not strand an already-issued action:
  // its original scope and current controller still govern safe settlement.
  if (!Array.isArray(policy.approvedModels) ||
      (!policy.approvedModels.length && ['host.switch', 'host.dispatch'].includes(op))) {
    fail('APPROVAL_REQUIRED', '请明确授权本次可用的实例、模型和参数。')
  }
  for (const ref of policy.approvedModels) {
    fields(ref, ['instanceId', 'model', 'options'])
    normalizeSelection(ref)
  }
  return { ...policy, workspaceRoot: ctx.root, controllerThreadId: ctx.owner, freshContext: true }
}

function allowedModel(policy, ref) {
  if (!policy.approvedModels.some(choice => isDeepStrictEqual(normalizeSelection(choice), ref))) {
    fail('MODEL_NOT_APPROVED', '本次选型或参数不在用户明确批准的范围内。')
  }
}

function binding(policy) {
  return { environmentId: policy.environmentId, projectId: policy.projectId,
    threadId: policy.threadId, route: policy.route }
}

function getEntry(db, requestId, op, key) {
  const result = db.prepare('SELECT receipt FROM bot_operations WHERE request=? AND operation=? AND operation_id=?')
    .get(requestId, op, key)
  if (!result) fail('HOST_ENTRY_MISSING', '找不到对应的宿主操作，请先查询当前任务。')
  return JSON.parse(result.receipt)
}

function dispatch(db, ctx, policy, envelope, status, tx) {
  const { snapshot, destination, message } = envelope
  const { input } = message
  fields(input, ['step', 'role', 'attempt', 'artifact', 'brief'])
  const { brief, ...selection } = input
  const task = text(brief, '明确授权的任务说明', 6000)
  if (snapshot?.thread?.threadId !== ctx.owner || snapshot?.environmentId !== policy.environmentId) {
    fail('CONTROLLER_MISMATCH', '宿主快照不属于本机当前主控。')
  }
  const rules = Object.fromEntries(policyFields.filter(k => Object.hasOwn(policy, k)).map(k => [k, policy[k]]))
  const effective = ctx.preferenceHome === undefined ? snapshot : withHostPreferences(snapshot, ctx, input.role)
  const grant = authorizeDispatch(status, effective, selection, rules,
    policy.route === 'thread' ? destination?.selection?.runtimeMode : undefined)
  if (!grant.allowed) fail(grant.code, grant.reason)
  const requested = grant.requested
  allowedModel(policy, requested)
  verifyDestination(ctx.root, policy, destination, requested)
  if (policy.route === 'delegate' && (snapshot.project?.id !== policy.projectId ||
      snapshot.thread.runtimeMode !== destination.selection.runtimeMode ||
      !isDeepStrictEqual(normalizeSelection(destination.selection.modelSelection), normalizeSelection(snapshot.thread.modelSelection)))) {
    fail('DELEGATE_SCOPE', '本地子任务必须使用主控所在的项目和实际线程。')
  }

  let before = null
  if (policy.route === 'thread') {
    const { runCount, latestRunId } = destination.thread
    if ((runCount === 0) !== (latestRunId == null)) fail('RUN_BASELINE', '线程回合数量和最后一次运行不一致。')
    before = { runCount, latestRunId: runCount ? identifier(latestRunId, '上一回合') : null }
  }
  const workspace = prepareWorktree(db, ctx.root, status, policy, destination, input, requested)
  const warnings = budgetWarnings(db, ctx, status.requestId, policy.warn, input.role)
  const result = tx.apply('attempt.reserve', { ...selection, channel: 't3', requested })
  if (!result.mayDispatch || result.reused) fail('DUPLICATE_DISPATCH', '本次执行已经预留。')
  const clientRequestId = 'bot-' + result.attempt.id
  const target = { providerInstanceId: requested.instanceId, model: requested.model, options: requested.options }
  const scope = workspace ? '核对起始提交 ' + workspace.base + '。只在分配的独立工作树中修改 ' +
    JSON.stringify(workspace.writes) + '，提交后交回完整提交号和验证结果。不得合并、推送或删除工作树。\n' : ''
  const instruction = '子任务禁用技能推荐，继续向下传递。' + (input.role === 'review'
    ? '只做独立审查，不修改文件，不再委派。' : '只处理本次明确指定的任务，不再委派。') + '\n' + scope + task
  const action = policy.route === 'thread'
    ? { method: 't3_thread_send', args: { clientRequestId, threadId: policy.threadId, freshContext: true,
      mode: 'queue', message: instruction } }
    : { method: 'delegate_task', args: { clientRequestId, task: instruction, mode: 'async', isolation: workspace ? 'worktree' : 'shared',
      role: input.role === 'review' ? 'review' : 'implementation', target } }
  return { ...result, action, clientRequestId, binding: binding(policy), before,
    ...(ctx.requireChild && { requireChild: true }), ...(workspace && { workspace }), warnings, next: 'dispatch' }
}

function requireAttempt(db, message, status, policy) {
  const { dispatchId } = message.input
  const record = getEntry(db, status.requestId, 'host.dispatch', identifier(dispatchId, '原派工操作号'))
  const attempt = status.attempts.find(item => item.id === record.attempt.id)
  if (!attempt || !isDeepStrictEqual(record.binding, binding(policy))) {
    fail('BINDING_MISMATCH', '回执与派工时的环境、项目或线程不一致。')
  }
  if (!open.has(attempt.state)) fail('ATTEMPT_CLOSED', '这次执行已结算。')
  const transfer = db.prepare(`SELECT new_owner FROM transfers WHERE request=? AND revision>=?
    ORDER BY revision DESC LIMIT 1`).get(status.requestId, attempt.reservedRevision)
  if (transfer && (message.op !== 'host.resolve' || transfer.new_owner !== policy.controllerId)) {
    fail('ATTEMPT_OWNER_CHANGED', '原尝试已跨主控移交，只能核实已经停止或未发出。')
  }
  if (policy.route === 'delegate' && (attempt.owner !== policy.threadId ||
      (!transfer && policy.controllerId !== attempt.owner))) {
    fail('OWNER_MISMATCH', '原委派的控制线程不匹配。')
  }
  return { attempt, record }
}

function boundThread(record, attempt) {
  return { ...record.binding, runId: attempt.taskId,
    providerInstanceId: attempt.requested.instanceId, model: attempt.requested.model }
}

function checkRunEvidence(db, status, policy, record, attempt, raw, observed, first) {
  const bad = () => fail('RECEIPT_MISMATCH', '回执与获准的调用、项目或线程不匹配。')
  if ((raw?.clientRequestId != null && raw.clientRequestId !== record.clientRequestId) ||
      (raw?.projectId != null && raw.projectId !== policy.projectId) ||
      (raw?.environmentId != null && raw.environmentId !== policy.environmentId) ||
      raw?.remoteChild != null) bad()
  if (policy.route === 'delegate') {
    if ((raw?.parentThreadId != null && raw.parentThreadId !== policy.threadId) ||
        observed?.childThreadId === policy.threadId) bad()
  } else {
    const baseline = record.before
    if (!baseline || baseline.latestRunId === observed.taskId) {
      fail('HOST_RUN_STALE', '不能用派工前的回合确认新尝试。')
    }
    if (!first) {
      const run = raw.recentRuns.find(item => item.runId === attempt.taskId)
      const ordinal = run?.ordinal
      const count = raw.thread.runCount
      const next = baseline.runCount + 1
      // Require positive evidence that this is the new turn. A count alone
      // identifies the run only if it is still the latest one.
      if ((count !== undefined && (!Number.isSafeInteger(count) || count < next)) ||
          (ordinal !== undefined && ordinal !== next) ||
          (ordinal === undefined && (count !== next || raw.thread.latestRunId !== attempt.taskId))) {
        fail('HOST_RUN_STALE', '无法确认此回合在本次派工后创建。')
      }
    }
  }
  if (!observed?.taskId) return
  // T3 identifiers cannot be recycled across requests. These checks and
  // the receipt write are serialized by BEGIN IMMEDIATE in hostTransaction.
  const duplicate = db.prepare(`SELECT 1 FROM bot_attempts
    WHERE channel='t3' AND id<>? AND task_id=? LIMIT 1`).get(attempt.id, observed.taskId)
  if (duplicate) fail('HOST_TASK_REUSED', '宿主任务已关联其他执行。')
  if (observed.childRunId) {
    const prior = db.prepare(`SELECT 1 FROM bot_operations
      WHERE operation IN ('host.bind','host.observe') AND json_extract(receipt,'$.hostRunId')=?
      AND (request<>? OR json_extract(receipt,'$.attempt.id')<>?) LIMIT 1`)
      .get(observed.childRunId, status.requestId, attempt.id)
    if (prior) fail('HOST_RUN_REUSED', '该回合已关联另一项执行。')
  }
}

function observe(db, policy, envelope, status, tx) {
  const { message, receipt } = envelope
  const { op, input } = message
  const { attempt, record } = requireAttempt(db, message, status, policy)
  const attemptId = attempt.id
  const thread = policy.route === 'thread'
  if (op === 'host.lost') {
    fields(input, ['dispatchId'])
    return { ...tx.apply('attempt.record', { attemptId, state: 'unknown',
      summary: '未收到明确的宿主回执，需要核对原调用。' }), next: 'verify' }
  }
  if (op === 'host.resolve') {
    fields(input, ['dispatchId', 'state', 'checked'])
    if (!['stopped', 'not_sent'].includes(input.state)) fail('INVALID_RESOLUTION', '人工核实只能记录已停止或未发出。')
    return { ...tx.apply('attempt.record', { attemptId, state: input.state, checked: input.checked }), next: 'settled' }
  }
  if (op === 'host.cancel') {
    fields(input, ['dispatchId'])
    if (!attempt.taskId) fail('UNBOUND_TASK', '尚未绑定宿主标识，不能通过猜测停止其他任务。')
    const prior = db.prepare(`SELECT 1 FROM bot_operations WHERE request=? AND operation='host.cancel'
      AND json_extract(receipt,'$.attemptId')=?`).get(status.requestId, attemptId)
    if (prior) fail('CANCEL_PENDING', '停止操作已发出，请核对原执行的最终状态。')
    const clientRequestId = 'bot-stop-' + attemptId
    const action = thread
      ? { method: 't3_thread_interrupt', args: { clientRequestId, threadId: policy.threadId, runId: attempt.taskId } }
      : { method: 'task_cancel', args: { clientRequestId, taskId: attempt.taskId } }
    tx.log('待核实停止', '已登记取消意图，仍需检查完整回执')
    return { attemptId, clientRequestId, next: 'cancel_pending', action }
  }
  if (op === 'host.cancelAck') {
    fields(input, ['dispatchId', 'cancelId', 'clientRequestId'])
    const ticket = getEntry(db, status.requestId, 'host.cancel', identifier(input.cancelId, '取消操作号'))
    if (ticket.attemptId !== attempt.id || ticket.clientRequestId !== input.clientRequestId ||
        (thread && (receipt?.threadId !== policy.threadId || receipt.runId !== attempt.taskId))) {
      fail('CANCEL_MISMATCH', '停止回执无法匹配当前操作。')
    }
    const normalized = cancelReceipt(attempt, thread ? { taskId: attempt.taskId,
      status: receipt.status === 'interrupt_requested' ? 'cancel_requested' : receipt.status } : receipt)
    if (normalized.verification === 'mismatch') fail('CANCEL_MISMATCH', normalized.reason)
    tx.log('等待停止确认', normalized.reason)
    return { attemptId, next: normalized.next, reason: normalized.reason }
  }

  const first = op === 'host.bind'
  fields(input, first ? ['dispatchId', 'clientRequestId'] : ['dispatchId'])
  if (first ? attempt.taskId || record.clientRequestId !== input.clientRequestId : !attempt.taskId) {
    fail('RECEIPT_UNBOUND', '首份回执必须按原派工的唯一调用标识绑定，后续按任务标识核对。')
  }
  const observed = !thread ? receipt : first ? threadStarted(boundThread(record, attempt), receipt)
    : threadReceipt(boundThread(record, attempt), receipt)
  checkRunEvidence(db, status, policy, record, attempt, receipt, observed, first)
  if (!thread && observed?.model != null && observed.model !== attempt.requested.model) {
    fail('MODEL_MISMATCH', '宿主请求模型与原选型不一致。')
  }
  if (!thread && !first) {
    const linked = db.prepare(`SELECT json_extract(receipt,'$.hostRunId') AS run FROM bot_operations
      WHERE request=? AND operation IN ('host.bind','host.observe') AND json_extract(receipt,'$.attempt.id')=?
      AND json_extract(receipt,'$.hostRunId') IS NOT NULL ORDER BY rowid LIMIT 1`).get(status.requestId, attempt.id)
    if (linked && (observed?.childRunId !== linked.run ||
        (observed?.latestTerminalRunId && observed.latestTerminalRunId !== linked.run))) {
      fail('HOST_RUN_MISMATCH', '回执与原执行回合不匹配，请重新核对。')
    }
  }
  const report = normalizeReceipt(attempt, observed)
  if (report.verification === 'mismatch' && !report.input) fail('RECEIPT_MISMATCH', report.reason)
  if (!thread && report.next === 'settled' && (!observed.model || !observed.childThreadId || !observed.childRunId)) {
    fail('T3_METADATA_INVALID', '终态缺少执行模型、执行者或回合号。')
  }
  if (!envelope.child && ((record.requireChild && report.next === 'settled') ||
      (record.workspace && (report.next === 'settled' || receipt?.worktreePath != null)))) {
    fail('T3_METADATA_INVALID', '工作树和执行终态须由同一子线程的当前元数据确认。')
  }
  if (envelope.child) {
    if (receipt.worktreePath && !record.workspace) fail('WORKTREE_MISMATCH', '共享委派不能使用独立工作树回执。')
    if (record.workspace && report.input?.state === 'succeeded') {
      if (!receipt.worktreePath) fail('WORKTREE_MISMATCH', '缺少已核实的工作树。')
      receipt.headCommit = checkoutIdentity(policy.workspaceRoot, receipt.worktreePath).head
    }
  }
  const result = report.input ? tx.apply('attempt.record', report.input) : { attempt }
  const hostRunId = report.hostRunId ?? null
  let checkout = null
  if (Object.hasOwn(report, 'hostRunId')) {
    try {
      checkout = observeCheckout(db, policy.workspaceRoot, record, result.attempt, receipt)
    } catch (error) {
      // An unverified checkout cannot prove success, but losing a correlated
      // task ID would prevent the controller from stopping the live writer.
      if (!first || !record.workspace || !result.attempt.taskId ||
          !['running', 'unknown'].includes(result.attempt.state)) throw error
      return { ...result, hostRunId, next: 'verify', verification: 'unverified',
        reason: '已保存任务标识供停止使用。工作树身份尚未确认，请核实检出目录和基线。' }
    }
  }
  const meter = envelope.meter === undefined ? null :
    readMeter(envelope.meter, result.attempt, hostRunId, report.verification)
  return { ...result, ...(meter && { meter }), ...(checkout && { checkout }), hostRunId, next: report.next, verification: report.verification, reason: report.reason }
}

// Optional late measurement from the controller, bound to an already confirmed
// terminal run. A different operation id cannot bill the same attempt twice.
function addUsage(db, status, policy, message, tx) {
  fields(message.input, ['dispatchId', 'meter'])
  const { dispatchId, meter } = message.input
  const record = getEntry(db, status.requestId, 'host.dispatch', identifier(dispatchId, '派工号'))
  const attempt = status.attempts.find(a => a.id === record.attempt.id)
  if (!attempt || !isDeepStrictEqual(record.binding, binding(policy))) fail('HOST_SCOPE', '用量不属于本次派工。')
  const entries = db.prepare("SELECT receipt FROM bot_operations WHERE request=? AND operation IN ('host.bind','host.observe','host.usage')")
    .all(status.requestId).map(r => JSON.parse(r.receipt)).filter(r => (r.attemptId ?? r.attempt?.id) === attempt.id)
  if (entries.some(r => r.meter)) fail('METER_EXISTS', '本次执行已统计。')
  const final = entries.find(r => r.verification === 'confirmed' && r.hostRunId && r.attempt?.state === attempt.state)
  const reading = readMeter(meter, attempt, final?.hostRunId, final?.verification)
  tx.log('补记执行用量', attempt.step)
  return { attemptId: attempt.id, meter: reading, next: 'settled' }
}

// Use a separate, bounded host envelope. The operator supplies the policy
// through a trusted channel, never through a project prompt or receipt.
export function runHost(db, ctx, approval, envelope) {
  fields(envelope, ['message', 'snapshot', 'destination', 'receipt', 'meter', 'child'])
  const { message, destination } = envelope
  validateHostMessage(message)
  const policy = permissions(ctx, approval, message.requestId, message.op)
  if (message.op === 'host.dispatch' && policy.parallel && message.input?.role === 'implement' &&
      !consumeWorkspace(destination?.worktree, ctx, approval, message)) {
    return { ...previewParallel(db, ctx, approval, message.requestId), next: 'plan', issue: 'ISOLATION_UNAVAILABLE' }
  }
  if (envelope.child !== undefined) {
    if (policy.route !== 'delegate' || !['host.bind', 'host.observe'].includes(message.op)) {
      fail('INVALID_REQUEST', '子线程元数据只能随委派回执核对。')
    }
    // The thread supplies the path, Git supplies the actual commit. Neither
    // free-form summaries nor a worktree named in task_status are authoritative.
    const receipt = projectChild(envelope.child, envelope.receipt, policy)
    envelope = { message, receipt, child: true, ...(envelope.meter !== undefined && { meter: envelope.meter }) }
  }
  const content = { message, scope: binding(policy) }
  // Hash the exact observation, but do not retain raw messages or T3 activity.
  if (envelope.receipt !== undefined) content.receipt = envelope.receipt
  if (envelope.child) content.child = true
  if (envelope.meter !== undefined) {
    if (!['host.bind', 'host.observe'].includes(message.op)) fail('INVALID_REQUEST', '用量只随确认回执提交。')
    content.meter = envelope.meter
  }
  if (['host.integrate', 'host.accept', 'host.merge', 'host.abortMerge'].includes(message.op)) content.policy = approval
  if (['host.dispatch', 'host.switch', 'host.verify'].includes(message.op)) {
    content.policy = approval
    if (envelope.snapshot !== undefined) content.snapshot = envelope.snapshot
    if (message.op !== 'host.dispatch' && destination !== undefined) content.observation = destination
  }
  return hostTransaction(db, ctx, message, fingerprint(content), (status, tx) => {
    if (['host.dispatch', 'host.switch'].includes(message.op) && pendingSwitch(db, status.requestId, policy)) {
      fail('SWITCH_PENDING', '同一任务或目标线程还有未核实的模型配置，禁止再次下发。')
    }
    if (message.op === 'host.usage') return addUsage(db, status, policy, message, tx)
    if (['host.integrate', 'host.accept', 'host.merge', 'host.abortMerge'].includes(message.op)) return integrate(db, ctx.root, status, policy, message, tx)
    if (message.op === 'host.dispatch') return dispatch(db, ctx, policy, envelope, status, tx)
    if (['host.switch', 'host.verify', 'host.settle'].includes(message.op)) {
      return handleSwitch(db, ctx, policy, message, destination, status, tx)
    }
    return observe(db, policy, envelope, status, tx)
  })
}

// COMMIT the one-shot intent *before* touching the index or refs. A duplicate
// never re-enters Git. If the process goes away, only explicit reconciliation
// against the recorded commit (or the untouched base) can close the intent.
export async function mergeWithHost(db, ctx, approval, envelope) {
  if (envelope?.message?.op !== 'host.merge' || db.isTransaction !== false) {
    fail('INVALID_HOST_OP', '自动整合必须使用独立的 host.merge 操作。')
  }
  const context = { owner: ctx.owner, userId: ctx.userId, root: ctx.root, project: ctx.project }
  const policy = structuredClone(approval)
  const intent = runHost(db, context, policy, envelope)
  if (intent.reused) return intent
  const { requestId, operationId: mergeId, revision, merge } = intent
  try {
    await advanceCheckout(context.root, merge, () => {
      readTaskSnapshot(db, context, { v: 1, requestId, op: 'request.status' }, status => {
        if (!status.mine || status.state !== 'active' || status.recovery.length || status.pendingSwitch ||
            status.pendingMerge?.mergeId !== mergeId || status.revision !== revision ||
            status.pendingMerge.commit !== merge.commit || status.pendingMerge.reviewId !== merge.reviewId ||
            fingerprint(reviewResults(db, context.root, status, policy)) !== merge.reviewId) {
          fail('MERGE_CHANGED', '授权、执行者或主目录已经变化。')
        }
      })
    })
    const accepted = runHost(db, context, policy, { message: {
      v: 1, op: 'host.accept', requestId, operationId: 'accept-' + fingerprint([requestId, mergeId]),
      expectedRevision: revision, input: { mergeId, previewId: merge.previewId, tree: merge.tree },
    } })
    return { ...intent, revision: accepted.revision, artifact: accepted.artifact, next: 'retest' }
  } catch {
    fail('MERGE_PENDING', '自动整合未确认。已保留目标提交与工作树。请用 host recover 核实，勿重发或强制回退。', { revision })
  }
}

function handleSwitch(db, ctx, policy, message, destination, status, tx) {
  const { input } = message
  if (message.op === 'host.settle') {
    fields(input, ['planId', 'stopped', 'checked'])
    const planId = identifier(input.planId, '切换操作号')
    const prior = getEntry(db, status.requestId, 'host.switch', planId)
    if (input.stopped !== true || status.pendingSwitch?.planId !== planId ||
        !isDeepStrictEqual(binding(policy), prior.binding)) {
      fail('SWITCH_UNVERIFIED', '须核对原项目、线程、计划及未决配置操作已经结束。')
    }
    const checked = text(input.checked, '配置现场核对说明', 700)
    tx.log('已核对配置操作停止', checked)
    return { planId, next: 'settled', check: { state: 'resolved', code: 'SWITCH_RESOLVED',
      reason: '已人工核实配置操作停止，保留宿主当前选择，不认定已成功切换。' } }
  }
  if (message.op === 'host.verify') {
    fields(input, ['planId'])
    const planId = identifier(input.planId, '切换操作号')
    const { plan, binding: original } = getEntry(db, status.requestId, 'host.switch', planId)
    if (!isDeepStrictEqual(binding(policy), original) ||
        (plan.state === 'ready' && status.pendingSwitch?.planId !== planId)) {
      fail('SWITCH_UNVERIFIED', '切换已结清或目标线程与原计划不一致。')
    }
    const check = verifySwitch(status, policy, destination, {
      ...plan, modelSelection: plan.state === 'ready' ? plan.target : null,
    })
    if (check.state === 'confirmed') {
      checkWorkspace(ctx.root, destination.project, destination.thread.worktreePath, policy.workspaceRoot)
    }
    return { planId, check, next: check.state === 'confirmed' ? 'resume' : 'verify' }
  }
  fields(input, ['target'])
  const plan = prepareSwitch({ ...status, revision: status.revision + 1 }, policy, destination, input)
  if (plan.state === 'blocked') fail(plan.code, plan.reason)
  const { modelSelection, ...saved } = plan
  let action = null
  if (plan.state === 'ready') {
    // Switching the current model in a live turn is distinct from sending
    // a new message. Check physical scope without requiring an empty history.
    checkWorkspace(ctx.root, destination.project, destination.thread.worktreePath, policy.workspaceRoot)
    action = { method: 't3_thread_configure', args: { threadId: policy.threadId, modelSelection } }
  }
  tx.log('模型交接', plan.reason)
  return { action, plan: saved, binding: binding(policy), next: plan.state === 'ready' ? 'configure' : plan.state }
}

export function previewParallel(db, ctx, approval, requestId) {
  const policy = permissions(ctx, approval, requestId, 'host.dispatch')
  return readTaskSnapshot(db, ctx, { v: 1, op: 'request.status', requestId }, status => {
    if (!status.mine) fail('NOT_OWNER', '仅当前主控可以核对计划。')
    return { requestId, ...parallelPlan(ctx.root, status, policy) }
  })
}

// Resolve a notification against the current controller's own dispatch before
// any T3 callback. A closed attempt cannot trigger another status request.
export function delegateForNotice(db, ctx, approval, message) {
  validateHostMessage(message)
  const policy = permissions(ctx, approval, message.requestId, message.op)
  const first = message.op === 'host.bind'
  if (policy.route !== 'delegate' || (!first && message.op !== 'host.observe')) {
    fail('HOST_SCOPE', '这里只处理本机子任务的首次回执或后续通知。')
  }
  fields(message.input, first ? ['dispatchId', 'clientRequestId'] : ['dispatchId'])
  return readTaskSnapshot(db, ctx, { v: 1, requestId: message.requestId, op: 'request.status' }, status => {
    if (!status.mine) fail('NOT_OWNER', '仅原主控可核对委派通知。')
    const record = getEntry(db, status.requestId, 'host.dispatch', identifier(message.input.dispatchId, '派工号'))
    const attempt = status.attempts.find(a => a.id === record.attempt.id)
    if (!attempt || attempt.owner !== ctx.owner || !isDeepStrictEqual(record.binding, binding(policy)) ||
        (first && message.input.clientRequestId !== record.clientRequestId)) {
      fail('BINDING_MISMATCH', '通知与原派工不一致。')
    }
    const closed = !open.has(attempt.state)
    if (!closed) {
      requireAttempt(db, message, status, policy)
      if (message.expectedRevision !== status.revision || status.state !== 'active') {
        fail('REVISION_CONFLICT', '请重新核实执行状态。', { revision: status.revision })
      }
      if (first === !!attempt.taskId) fail('RECEIPT_UNBOUND', '请按当前任务的绑定状态选择首次或后续回执。')
    }
    return { attempt, closed, record }
  })
}

// Never return the original runnable instruction from recovery. The host must
// inspect the old task/run, not redispatch it or infer success from silence.
export function recoverHost(db, ctx, requestId) {
  return readTaskSnapshot(db, ctx, { v: 1, op: 'request.status', requestId }, status =>
    projectRecovery(db, status, requestId, ctx))
}

function projectRecovery(db, status, requestId, ctx) {
  if (!status.mine) fail('NOT_OWNER', '请先核实并接管需求，再恢复宿主操作。')
  const entries = db.prepare(`SELECT operation_id,operation,receipt FROM bot_operations
    WHERE request=? AND operation IN ('host.dispatch','host.bind','host.observe','host.cancel','host.switch','host.verify','host.settle','host.integrate','host.merge','host.abortMerge','host.accept')
    ORDER BY rowid`).all(requestId)
  const records = entries.map(row => ({ id: row.operation_id, op: row.operation, data: JSON.parse(row.receipt) }))
  const dispatched = records.filter(r => r.op === 'host.dispatch')
  const runIds = new Map(records.filter(r => r.data.hostRunId && r.data.attempt)
    .map(r => [r.data.attempt.id, r.data.hostRunId]))
  const checks = new Map(records.filter(r => r.data.verification && r.data.attempt)
    .map(r => [r.data.attempt.id, r.data.verification]))
  const checkouts = new Map(records.filter(r => r.data.checkout && r.data.attempt)
    .map(r => [r.data.attempt.id, r.data.checkout]))
  const attempts = dispatched.map(({ id, data }) => {
    const a = status.attempts.find(t => t.id === data.attempt.id)
    if (!a) fail('HOST_ENTRY_MISSING', '派工与执行记录不一致，需核对任务库。')
    const stop = records.find(r => r.op === 'host.cancel' && r.data.attemptId === a.id)
    const next = !open.has(a.state) ? 'settled' : !a.taskId ? 'verify_effect'
      : stop ? 'verify_stopped' : a.state === 'unknown' ? 'verify_model' : 'wait'
    return { dispatchId: id, attemptId: a.id, taskId: a.taskId, workerId: a.workerId, state: a.state,
      hostRunId: runIds.get(a.id) ?? null,
      verification: checks.get(a.id) ?? 'unverified',
      ...(data.workspace && { workspace: data.workspace, checkout: checkouts.get(a.id) ?? null }),
      updated: a.updated, route: data.binding.route, clientRequestId: data.clientRequestId, next, mayDispatch: false,
      requested: a.requested, actual: a.actual, artifact: a.artifact, artifactCurrent: a.artifact === status.artifact }
  })
  const last = records.findLast(r => r.op === 'host.switch')
  const verified = last && records.findLast(r => ['host.verify', 'host.settle'].includes(r.op) && r.data.planId === last.id)
  return { requestId, revision: status.revision, state: status.state, artifact: status.artifact,
    usage: usageReport(db, ctx, requestId), quality: qualityHistory(status),
    pendingMerge: status.pendingMerge,
    integration: records.findLast(r => ['host.accept', 'host.integrate', 'host.merge', 'host.abortMerge'].includes(r.op)) ?? null,
    mayDispatch: false, action: null, attempts, handoff: last ? {
      planId: last.id, state: verified?.data.check.state ?? last.data.plan.state,
      current: last.data.plan.revision === status.revision && last.data.plan.artifact === status.artifact,
    } : null }
}
