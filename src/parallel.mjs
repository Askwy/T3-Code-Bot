import { isDeepStrictEqual } from 'node:util'
import { mergeTarget, prepareCommit, verifyMergeState } from './merge-git.mjs'
import { normalizePaths } from './artifacts.mjs'
import { normalizeSelection } from './catalog.mjs'
import { fields, identifier, fail, fingerprint } from './task-store.mjs'
import { checkoutIdentity, gitBaseline, inspectIntegration, matchesIntegration } from './parallel-git.mjs'

function requirePlan(ok, message) {
  if (!ok) fail('PARALLEL_BLOCKED', message)
}

// Only the controller's separate policy can opt in. A destination observation
// verifies enforcement for this job; approval mode alone cannot supply it.
export function parallelPlan(root, status, policy) {
  const plan = policy.parallel
  fields(plan, ['base', 'integrator', 'read', 'jobs'])
  requirePlan(policy.route === 'delegate' && plan.integrator === policy.controllerId &&
    plan.read === 'project' && Array.isArray(plan.jobs) && plan.jobs.length && plan.jobs.length <= 16,
  '请指定本项目主控整合、项目读取权限及 1 到 16 个独立任务。')
  const jobs = new Map()
  const scopes = []
  for (const job of plan.jobs) {
    fields(job, ['step', 'writes', 'model', 'after'])
    const step = identifier(job.step, '并行步骤')
    const writes = normalizePaths(job.writes)
    requirePlan(!jobs.has(step) && Array.isArray(job.after) && new Set(job.after).size === job.after.length &&
      job.after.every(id => jobs.has(id)), '步骤不得重复，依赖必须列在当前步骤之前。')
    fields(job.model, ['instanceId', 'model', 'options'])
    const model = normalizeSelection(job.model)
    requirePlan(policy.approvedModels.some(m => isDeepStrictEqual(normalizeSelection(m), model)) &&
      Array.isArray(policy.allowedInstances) && policy.allowedInstances.includes(model.instanceId) &&
      policy.access?.[model.instanceId] === 'project',
    '请核实每位执行者的模型与项目授权。')
    for (const file of writes) {
      const key = file.normalize().toUpperCase()
      requirePlan(status.paths.includes(file) && !/(^|\/)(?:\.git|git~1)(\/|$)/i.test(file),
        '每个可写文件都必须在本需求成果清单内。')
      requirePlan(!scopes.some(k => k === key || k.startsWith(key + '/') || key.startsWith(k + '/')),
        '存在重叠的写入范围，请将共用文件分配给唯一整合人，或改为串行。')
      scopes.push(key)
    }
    jobs.set(step, { step, writes, model, after: job.after })
  }
  requirePlan(gitBaseline(root) === plan.base, '主目录基线已变化，请重新制定计划。')
  return { base: plan.base, integrator: plan.integrator, read: plan.read, jobs: [...jobs.values()],
    budget: { calls: policy.maxCalls, concurrency: policy.maxConcurrentChildren, reviews: policy.maxReviewRounds,
      unsupportedHardLimit: Object.hasOwn(policy, 'maxCost') || Object.hasOwn(policy, 'maxTokens') },
    action: null, mayDispatch: false }
}

function records(db, id) {
  return db.prepare("SELECT operation,operation_id,receipt,revision FROM bot_operations WHERE request=? AND operation IN ('host.dispatch','host.integrate','host.accept') ORDER BY rowid")
    .all(id).map(r => ({ ...JSON.parse(r.receipt), op: r.operation, id: r.operation_id, revision: r.revision }))
}

export function prepareWorktree(db, root, status, policy, destination, input, requested) {
  const history = records(db, status.requestId)
  const prior = history.filter(r => r.workspace)
  if (!prior.length && policy.parallel === undefined) {
    requirePlan(destination.worktree === undefined, '本次授权没有并行计划，不能改用共享目录。')
    return null
  }
  if (input.role === 'review') {
    requirePlan(prior.length && history.some(r => r.op === 'host.accept') &&
      !integrationIssue(db, status.requestId, root, status.artifact), '请先完成整合，再审查主目录的最终版本。')
    return null
  }
  requirePlan(policy.parallel && !history.some(r => r.op === 'host.accept') &&
    status.attempts.every(a => a.role !== 'implement' || prior.some(r => r.attempt.id === a.id)),
  '不能混用其他实现路径，或继续修改已整合的批次。')
  const plan = parallelPlan(root, status, policy)
  const planId = fingerprint(policy.parallel)
  const job = plan.jobs.find(j => j.step === input.step)
  requirePlan(job && isDeepStrictEqual(job.model, requested) && prior.every(r => r.workspace.planId === planId),
    '计划、步骤或模型与首次批准不一致。')
  requirePlan(job.after.every(step => {
    const done = status.attempts.findLast(a => a.step === step)
    return done?.state === 'succeeded' && prior.some(r => r.attempt.id === done.id)
  }), '请等待依赖步骤核实成功。')
  requirePlan(!prior.some(r => r.attempt.step === job.step &&
    status.attempts.some(a => a.id === r.attempt.id && a.state === 'succeeded')), '此步骤已成功，请勿重复派工。')
  const proof = destination.worktree
  requirePlan(proof?.isolated === true && proof.base === plan.base && proof.read === 'project' &&
    proof.enforced === true && isDeepStrictEqual(proof.writes, job.writes),
  '宿主未确认独立工作区、基线和可落实的读写权限，仅保留计划。')
  return { planId, base: plan.base, read: plan.read, step: job.step, writes: job.writes,
    after: job.after, integrator: plan.integrator }
}

function checkoutRecord(db, request, attemptId) {
  const row = db.prepare("SELECT receipt FROM bot_operations WHERE request=? AND operation IN ('host.bind','host.observe') AND json_extract(receipt,'$.attempt.id')=? AND json_extract(receipt,'$.checkout') IS NOT NULL ORDER BY rowid DESC LIMIT 1")
    .get(request, attemptId)
  return row && JSON.parse(row.receipt).checkout
}

// Record the actual host checkout on the first live observation, before any
// result exists. A later results file can locate that checkout but cannot name
// a different checkout or a replacement commit.
export function observeCheckout(db, root, record, attempt, raw) {
  if (!record.workspace) return null
  const terminal = ['succeeded', 'failed', 'stopped'].includes(attempt.state)
  const prior = checkoutRecord(db, attempt.requestId, attempt.id)
  const success = attempt.state === 'succeeded'
  const live = ['queued', 'starting', 'running', 'waiting'].includes(raw.status)
  if (!terminal && (!live || raw.worktreePath == null || !attempt.taskId || !attempt.workerId)) return prior ?? null
  requirePlan(attempt.taskId && attempt.workerId && (!terminal || prior),
    '未核实原检出身份，不能仅凭终态自动结算。请核查写入者和工作区。')
  requirePlan(raw.taskId === attempt.taskId && raw.childThreadId === attempt.workerId &&
    raw.providerInstanceId === attempt.requested.instanceId, '工作树缺少同一任务、执行者和实例的当前回执。')
  requirePlan(typeof raw.worktreePath === 'string', '须核实回执的真实检出目录。')
  const { identity, head } = checkoutIdentity(root, raw.worktreePath)
  const location = fingerprint(identity)
  if (!prior) {
    requirePlan(live && ['running', 'unknown'].includes(attempt.state) && head === record.workspace.base,
      '须在任务运行中核对实际检出目录和初始提交，不能用终态补认工作树。')
    const other = db.prepare("SELECT 1 FROM bot_operations WHERE request=? AND operation IN ('host.bind','host.observe') AND json_extract(receipt,'$.checkout.location')=? AND json_extract(receipt,'$.attempt.id')<>?").get(attempt.requestId, location, attempt.id)
    requirePlan(!other, '工作树已被另一执行尝试绑定。')
  } else requirePlan(prior.location === location, '工作树身份与首次观察不符。')
  requirePlan(!success || (raw.headCommit === head && head !== record.workspace.base),
    '终态回执须带有实际工作树当前提交。')
  return { location, base: record.workspace.base, commit: success ? head : null }
}

export function integrate(db, root, status, policy, message, tx) {
  const { input } = message
  requirePlan(!status.recovery.length && !status.pendingSwitch && status.artifact && policy.route === 'delegate',
    '核对所有待审批、运行中和失联的任务并保存成果后再整合。')
  const history = records(db, status.requestId)
  const last = history.at(-1)
  if (message.op === 'host.merge') return reserveMerge(db, root, status, policy, message, last, tx)
  const pending = status.pendingMerge
  if (pending || message.op === 'host.abortMerge') {
    const takeover = pending && db.prepare('SELECT new_owner FROM transfers WHERE request=? AND revision>=? ORDER BY revision DESC LIMIT 1')
      .get(status.requestId, pending.revision)
    const authorized = takeover ? takeover.new_owner === policy.controllerId :
      pending?.controller === policy.controllerId && pending?.revision === status.revision
    requirePlan(pending && pending.mergeId === input.mergeId && authorized &&
      pending.projectId === policy.projectId && pending.environmentId === policy.environmentId,
    '须核对原主控或已确认的接管者、项目和待处理的整合记录。')
    if (message.op === 'host.abortMerge') {
      fields(input, ['mergeId', 'checked', 'stopped'])
      requirePlan(input.stopped === true, '须确认原写入进程已经停止。')
      const checked = identifier(input.checked, '核实依据')
      verifyMergeState(root, pending, false)
      tx.log('已核实整合未写入', checked)
      return { mergeId: pending.mergeId, next: 'preview' }
    }
  }
  if (message.op === 'host.accept') {
    fields(input, pending ? ['previewId', 'tree', 'mergeId'] : ['previewId', 'tree'])
    requirePlan(last?.op === 'host.integrate' && last.id === input.previewId && last.preview.ready &&
      last.integrator === (pending?.controller ?? policy.controllerId) && last.projectId === policy.projectId &&
      last.target && isDeepStrictEqual(mergeTarget(root), last.target) &&
      last.environmentId === policy.environmentId && input.tree === last.preview.tree &&
      matchesIntegration(root, input.tree, last.preview.base),
    '主目录须干净且实际提交的目录树与最近一次预合并完全相同。')
    if (pending) {
      requirePlan(pending.previewId === input.previewId && pending.tree === input.tree, '整合记录与预览不一致。')
      verifyMergeState(root, pending, true)
    }
    tx.log('已核对整合成果', input.tree)
    return { tree: input.tree, base: last.preview.base, artifact: status.artifact, previewId: last.id,
      target: last.target ?? null, commit: gitBaseline(root),
      ...(pending && { mergeId: pending.mergeId, merged: pending }), next: 'retest' }
  }
  fields(input, [])
  requirePlan(!history.some(r => r.op === 'host.accept'), '此批次已整合。')
  const checked = reviewResults(db, root, status, policy)
  tx.log('工作区预合并', checked.preview.ready ? checked.preview.tree : '存在冲突，保留各工作区')
  return checked
}

export function reviewResults(db, root, status, policy) {
  const history = records(db, status.requestId)
  const plan = parallelPlan(root, status, policy)
  const planId = fingerprint(policy.parallel)
  requirePlan(Array.isArray(policy.results) && policy.results.length === plan.jobs.length, '请完整提供并行成果。')
  const jobs = plan.jobs.map(job => {
    const observation = policy.results.find(j => j?.step === job.step)
    fields(observation, ['step', 'dispatchId', 'taskId', 'workerId', 'worktree', 'commit', 'base'])
    const record = history.find(r => r.id === observation.dispatchId && r.workspace?.planId === planId)
    const attempt = status.attempts.findLast(a => a.step === job.step)
    requirePlan(attempt?.state === 'succeeded' && attempt.actual && attempt.id === record?.attempt.id &&
      record.binding.environmentId === policy.environmentId && record.binding.projectId === policy.projectId &&
      observation.base === plan.base && attempt.workerId === observation.workerId && attempt.taskId === observation.taskId,
    '每个提交都需要匹配原派工、实际执行者、任务号和成功回执。')
    const checkout = checkoutRecord(db, status.requestId, attempt.id)
    requirePlan(checkout?.commit === observation.commit && checkout?.location ===
      fingerprint(checkoutIdentity(root, observation.worktree).identity), '成果提交或工作树已偏离本次执行的回执。')
    return { id: job.step, worker: attempt.workerId, location: checkout.location, exact: true, writes: job.writes,
      worktree: observation.worktree, commit: observation.commit }
  })
  const preview = inspectIntegration(root, { base: plan.base, jobs })
  const target = preview.ready ? mergeTarget(root) : null
  if (preview.ready && !target) {
    preview.ready = false
    preview.tree = null
    preview.conflicts.push({ kind: 'detached', path: '', workers: ['主目录'], message: '请选择本地分支后重新预检。' })
  }
  return { preview, sourceArtifact: status.artifact, target, planId,
    integrator: plan.integrator, projectId: policy.projectId, environmentId: policy.environmentId,
    workspaces: jobs.map(j => ({ step: j.id, location: j.location })), next: preview.ready ? 'merge' : 'resolve' }
}

function reserveMerge(db, root, status, policy, message, last, tx) {
  fields(message.input, ['previewId', 'tree'])
  const grant = policy.merge
  fields(grant, ['approved', 'stopped', 'operationId', 'previewId', 'revision', 'branch', 'base', 'tree'])
  requirePlan(last?.op === 'host.integrate' && last.preview.ready && last.target &&
    grant.approved === true && grant.stopped === true && grant.operationId === message.operationId &&
    grant.revision === last.revision && last.revision === status.revision &&
    last.id === grant.previewId && last.id === message.input.previewId &&
    grant.branch === last.target.ref && grant.base === last.preview.base &&
    grant.tree === last.preview.tree && message.input.tree === grant.tree,
  '自动整合需要对当前预览、分支、版本及本次操作号的明确批准，并确认写入者已停止。')
  const checked = reviewResults(db, root, status, policy)
  requirePlan(checked.preview.ready && Object.keys(checked).every(k => isDeepStrictEqual(checked[k], last[k])),
    '工作树、任务、提交或预合并结果已经变化，请保留各份成果。')
  const affected = new Set(checked.preview.files)
  const unchangedBytes = status.files.reduce((sum, file) => sum + (affected.has(file.path) ? 0 : file.size ?? 0), 0)
  const binding = { base: grant.base, tree: grant.tree, unchangedBytes, files: checked.preview.files, target: checked.target,
    controller: policy.controllerId, environmentId: policy.environmentId, projectId: policy.projectId,
    previewId: last.id, reviewId: fingerprint(checked) }
  const commit = prepareCommit(root, binding)
  tx.log('已登记一次整合授权', commit)
  return { merge: { ...binding, commit }, next: 'merge_pending' }
}

function acceptedTree(root, accepted) {
  if (!accepted.merged) {
    try {
      return !!accepted.target && isDeepStrictEqual(mergeTarget(root), accepted.target) &&
        gitBaseline(root) === accepted.commit &&
        matchesIntegration(root, accepted.tree, accepted.base)
    } catch { return false }
  }
  try { verifyMergeState(root, accepted.merged, true); return true } catch { return false }
}

export function integrationIssue(db, id, root, artifact, evidence = []) {
  const history = records(db, id)
  if (!history.some(r => r.workspace)) return null
  const accepted = history.findLast(r => r.op === 'host.accept')
  if (!accepted || accepted.artifact !== artifact || !acceptedTree(root, accepted)) {
    return { code: 'INTEGRATION_PENDING', message: '整合成果未核对或主目录已有变化，请保留工作区。' }
  }
  if (evidence.some(e => e.revision <= accepted.revision || e.tree !== accepted.tree || (e.kind === 'tool' && !e.attemptId) ||
      (e.attemptId && (e.start < accepted.revision || invalidAttempt(db, id, e.attemptId))))) {
    return { code: 'RETEST_REQUIRED', message: '旧证据不能交付，请在整合确认后重新验证。' }
  }
  return null
}

export function invalidAttempt(db, requestId, attemptId) {
  return !!db.prepare("SELECT 1 FROM bot_operations WHERE request=? AND operation='validation.invalidated' AND json_extract(receipt,'$.attemptId')=? LIMIT 1")
    .get(requestId, attemptId)
}

// Persist a tree binding on the actual reservation, terminal observation and
// evidence operation. A later clean checkout cannot repair missing observations.
export function validationTree(db, row, artifact, attemptId) {
  const accepted = db.prepare("SELECT receipt,revision FROM bot_operations WHERE request=? AND operation='host.accept'").get(row.id)
  if (!accepted) return null
  const confirmation = JSON.parse(accepted.receipt)
  const { tree, artifact: expected } = confirmation
  const bound = !attemptId || db.prepare("SELECT 1 FROM bot_operations WHERE request=? AND operation IN ('host.dispatch','attempt.reserve') AND revision>? AND json_extract(receipt,'$.attempt.id')=? AND json_extract(receipt,'$.validatedTree')=?")
    .get(row.id, accepted.revision, attemptId, tree)
  if (!bound || (attemptId && invalidAttempt(db, row.id, attemptId))) {
    fail('RETEST_REQUIRED', '原执行已失效，请核实停止后重新预留并执行验证。')
  }
  if (artifact !== expected || !acceptedTree(row.root, confirmation)) {
    fail('INTEGRATION_CHANGED', '整合树已变化，本次验证不能用于交付。请核实停止，重新预留并测试。',
      { invalidAttemptId: attemptId })
  }
  return tree
}

export function hasWorktrees(db, requestId) {
  return !!db.prepare("SELECT 1 FROM bot_operations WHERE request=? AND operation='host.dispatch' AND json_extract(receipt,'$.workspace') IS NOT NULL LIMIT 1").get(requestId)
}

export function checkIntegration(db, row, root, artifact, attempts, check) {
  if (!hasWorktrees(db, row.id)) return check
  const proofs = check.items.flatMap(i => [i.evidenceId, i.reviewEvidenceId]).filter(Boolean)
  const evidence = proofs.map(id => {
    const e = db.prepare(`SELECT e.revision,e.attempt_id,e.kind,
      json_extract(o.receipt,'$.validatedTree') AS tree FROM bot_evidence e LEFT JOIN bot_operations o
      ON o.request=e.request AND o.operation='evidence.add' AND o.revision=e.revision
      AND json_extract(o.receipt,'$.evidence.id')=e.id WHERE e.request=? AND e.id=?`).get(row.id, id)
    return { kind: e.kind, tree: e.tree, revision: e.revision, attemptId: e.attempt_id, start: attempts.find(a => a.id === e.attempt_id)?.reservedRevision ?? -1 }
  })
  const issue = integrationIssue(db, row.id, root, artifact, evidence)
  if (issue) {
    check.ready = false
    check.blockers.push(issue)
  }
  return check
}
