import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { authorizeDispatch } from '../src/host-policy.mjs'
import { normalizeReceipt, cancelReceipt } from '../src/host-receipt.mjs'
import { verifyDestination } from '../src/host-scope.mjs'
import { preview } from '../src/preview.mjs'
import { fromT3 } from '../src/t3-adapter.mjs'

const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
const sample = JSON.parse(readFileSync(new URL('../examples/host-fixture.json', import.meta.url), 'utf8'))
const status = {
  v: 1, op: 'request.status', requestId: 'fixture-request', state: 'active',
  mine: true, revision: 2, artifact: 'fixture-version', attempts: [], recovery: [],
}
const input = { step: 'check', attempt: 1, role: 'review', artifact: status.artifact }

// The host binding includes additional constraints. Pass only the fields
// that the pure, per-attempt eligibility check accepts.
function authorize(snapshot, policy) {
  const { environmentId, allowedInstances, access, maxCalls, maxConcurrentChildren,
    maxReviewRounds, allowHistory } = policy
  return authorizeDispatch(status, snapshot, input, {
    environmentId, allowedInstances, access, maxCalls, maxConcurrentChildren, maxReviewRounds, allowHistory,
  })
}

test('离线示例 · 同项目授权，主控与默认选型保持不变，审查用另一实例', () => {
  const { snapshot, policy, destination } = structuredClone(sample)
  const plan = preview(fromT3(snapshot), { example: true })
  assert.equal(plan.status, 'planned')
  assert.equal(plan.executed, false)
  assert.equal(policy.controllerId, snapshot.thread.threadId)
  assert.equal(policy.projectId, snapshot.project.id)
  assert.equal(policy.route, 'delegate')
  assert.equal(policy.allowHistory, false)
  assert.equal(policy.allowSwitch, false)
  assert.deepEqual(plan.roles.lead.selected, snapshot.thread.modelSelection)
  assert.deepEqual(plan.roles.implement.selected, snapshot.project.defaultModelSelection)
  assert.deepEqual(plan.roles.review.selected, snapshot.selected)
  assert.notEqual(plan.roles.review.selected.instanceId, plan.roles.lead.selected.instanceId)
  assert.ok(policy.approvedModels.some(ref => ref.instanceId === snapshot.selected.instanceId &&
    ref.model === snapshot.selected.model))
  const authorization = authorize(snapshot, policy)
  assert.equal(authorization.allowed, true)
  assert.deepEqual(authorization.requested, snapshot.selected)
  assert.deepEqual(authorization.limits, { maxCalls: 2, maxReviewRounds: 2, maxConcurrentChildren: 1 })
  assert.equal(destination.project.workspaceRoot, '.')
  destination.project.workspaceRoot = root
  const checked = verifyDestination(root, policy, destination, authorization.requested)
  assert.equal(checked.route, 'delegate')
  assert.equal(checked.threadId, policy.threadId)
  assert.equal(checked.projectId, policy.projectId)
  assert.equal(checked.environmentId, policy.environmentId)
  assert.deepEqual(snapshot, sample.snapshot)
  assert.deepEqual(policy, sample.policy)
})

test('离线示例 · 启动仅绑定任务和执行者，最终回执才核实实际模型', () => {
  const { policy, snapshot, receipt, final } = sample
  const grant = authorize(snapshot, policy)
  const attempt = { id: 'fixture-attempt', channel: 't3', requested: grant.requested, state: 'reserved' }
  const start = normalizeReceipt(attempt, receipt)
  assert.equal(start.next, 'wait')
  assert.equal(start.verification, 'unverified')
  assert.equal(start.input.state, 'running')
  assert.equal(start.input.taskId, final.taskId)
  assert.equal(start.input.workerId, final.childThreadId)
  assert.equal(start.input.actual, undefined)
  const bound = { ...attempt, ...start.input }
  assert.equal(cancelReceipt(bound, { status: 'cancel_requested', taskId: receipt.taskId }).input, null)
  const complete = normalizeReceipt(bound, final)
  assert.equal(complete.next, 'settled')
  assert.equal(complete.verification, 'confirmed')
  assert.equal(complete.input.state, 'succeeded')
  assert.deepEqual(complete.input.actual, snapshot.selected)
  assert.ok(!JSON.stringify(complete).includes(final.summary))
  assert.equal(normalizeReceipt(bound, { ...final, taskId: 'fixture-other' }).input, null)
  assert.equal(normalizeReceipt(bound, { ...final, executedModel: null }).next, 'verify')
})

test('离线示例 · 未授权的资料范围、额度或项目归属均不能派工', () => {
  const { snapshot, policy, destination } = structuredClone(sample)
  const allowed = authorize(snapshot, policy)
  assert.equal(allowed.allowed, true)
  for (const patch of [
    { access: { ...policy.access, [snapshot.selected.instanceId]: 'summary' } },
    { allowedInstances: [snapshot.thread.modelSelection.instanceId] },
    { maxCalls: 0 }, { maxReviewRounds: 0 }, { maxConcurrentChildren: 0 },
  ]) {
    assert.equal(authorize(snapshot, { ...policy, ...patch }).allowed, false)
  }
  destination.project.workspaceRoot = root
  destination.thread.projectId = 'fixture-other'
  assert.throws(() => verifyDestination(root, policy, destination, allowed.requested), { code: 'PROJECT_MISMATCH' })
})
