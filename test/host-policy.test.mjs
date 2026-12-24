import test from 'node:test'
import assert from 'node:assert/strict'
import { authorizeDispatch } from '../src/host-policy.mjs'

const lead = { instanceId: 'local', model: 'writer', options: { fast: false } }
const remote = { instanceId: 'remote', model: '["sample-provider","flash"]', options: { reasoning_effort: 'low' } }

function provider(id, other = false) {
  return {
    providerInstanceId: id, displayName: '同名实例', driverKind: other ? 'unseen-acp' : 'desktop',
    canRunChildTask: true, canRunCrossProviderChildTask: true, constraints: [],
    models: [
      { id: 'writer', options: [{ id: 'fast', values: [false, true] }] },
      { id: '["sample-provider","flash"]', options: [{ id: 'reasoning_effort', values: ['low', 'high'] }] },
    ],
  }
}

function example() {
  const status = {
    op: 'request.status', requestId: 'r', mine: true, revision: 2, state: 'active', artifact: 'a',
    attempts: [], recovery: [], criteria: ['通过'], paths: ['main.mjs'],
  }
  const input = { step: 'review', attempt: 1, role: 'review', artifact: 'a' }
  const snapshot = {
    environmentId: 'local-t3',
    thread: { modelSelection: { ...lead, options: [{ id: 'fast', value: false }] }, runtimeMode: 'full-access' },
    project: { defaultModelSelection: lead },
    capabilities: {
      providers: [provider('local'), provider('remote', true), provider('other', true)],
      inheritedProviderInstanceId: 'local', inheritedModel: 'writer',
    },
    selected: structuredClone(remote), prompt: 'bot，这次用我选的模型审查',
  }
  const policy = {
    environmentId: 'local-t3', allowedInstances: ['local', 'remote'], access: { local: 'project', remote: 'project' },
    maxCalls: 3, maxConcurrentChildren: 2, maxReviewRounds: 2, allowHistory: false,
  }
  const run = () => authorizeDispatch(status, snapshot, input, policy)
  return { status, input, snapshot, policy, run }
}

function denied(result, code) {
  assert.equal(result.allowed, false)
  if (code) assert.equal(result.code, code)
  assert.match(result.code, /^[A-Z_]+$/)
  assert.match(result.reason, /\p{Script=Han}/u)
  assert.doesNotMatch(JSON.stringify(result), /SECRET|private-credential/)
  assert.equal(result.requested, undefined)
}

function execution(overrides) {
  return {
    id: 'previous', requestId: 'r', step: 'first', channel: 't3', attempt: 1, role: 'implement',
    state: 'succeeded', ...overrides,
  }
}

test('A01/A04 · 复用宿主原样实例、ACP 模型 ID 与布尔/下划线参数，不固化厂商', () => {
  const { status, input, snapshot, policy, run } = example()
  const before = structuredClone({ status, input, snapshot, policy })
  const result = run()
  assert.equal(result.allowed, true)
  assert.deepEqual(result.requested, remote)
  assert.equal(result.role, 'review')
  assert.deepEqual(result.limits, { maxCalls: 3, maxConcurrentChildren: 2, maxReviewRounds: 2 })
  result.requested.options.reasoning_effort = 'high'
  result.limits.maxCalls = 99
  assert.deepEqual({ status, input, snapshot, policy }, before)
  assert.deepEqual(run().requested, remote)
  snapshot.selected = { ...lead, instanceId: 'remote' }
  assert.equal(run().requested.options.fast, false)
})

test('A02/A05 · 不同作用域只约束对应角色，未分配或冲突的第三角色不影响本次派工', () => {
  const { snapshot, run, input } = example()
  delete snapshot.project
  assert.deepEqual(run().requested, remote)
  snapshot.policies = {
    request: { roles: { implement: { alias: 'missing' } } },
    project: { roles: { review: { source: 'currentThread' } } },
  }
  assert.deepEqual(run().requested, remote)
  delete snapshot.prompt
  assert.deepEqual(run().requested, lead)
  input.role = 'implement'
  denied(run(), 'ALIAS_NOT_FOUND')
  snapshot.policies.request.roles.implement = { ...remote, instanceId: 'local' }
  assert.deepEqual(run().requested, { ...remote, instanceId: 'local' })
  snapshot.policies.request.roles.implement = { alias: 'build' }
  snapshot.aliases = { build: remote }
  assert.deepEqual(run().requested, remote)
})

test('A03 · 停用、目录不全、参数、权限模式与跨实例能力冲突时保留阻塞', () => {
  for (const [changes, code] of [
    [{ constraints: ['Provider instance is disabled.'] }, 'INSTANCE_DISABLED'],
    [{ constraints: ['SECRET'] }, 'HOST_CONSTRAINT'],
    [{ models: [] }, 'CATALOG_EMPTY'],
    [{ models: [], omittedModels: 4 }, 'CATALOG_TRUNCATED'],
    [{ canRunChildTask: false }, 'CHILD_UNSUPPORTED'],
    [{ canRunCrossProviderChildTask: false }, 'CROSS_INSTANCE_UNSUPPORTED'],
    [{ runtimeModes: ['approval-required'] }, 'RUNTIME_UNSUPPORTED'],
  ]) {
    const { snapshot, run } = example()
    Object.assign(snapshot.capabilities.providers[1], changes)
    denied(run(), code)
  }
  const { snapshot, run } = example()
  snapshot.selected.options.reasoning_effort = 'SECRET'
  denied(run(), 'OPTION_VALUE_UNSUPPORTED')
})

test('A04 · 跨实例须明确指名，不根据默认或同名模型擅自选择', () => {
  const { snapshot, run } = example()
  delete snapshot.prompt
  snapshot.project.defaultModelSelection = remote
  denied(run(), 'EXPLICIT_TARGET_REQUIRED')
  snapshot.policies = { request: { roles: { review: { source: 'projectDefault' } } } }
  denied(run(), 'EXPLICIT_TARGET_REQUIRED')
  snapshot.policies.request.roles.review = remote
  assert.equal(run().allowed, true)
  snapshot.policies.request.roles.review = { ...remote, instanceId: 'other' }
  denied(run(), 'INSTANCE_NOT_ALLOWED')
  snapshot.policies.request.roles.review = { source: 'selected' }
  delete snapshot.selected
  denied(run(), 'SELECTION_REQUIRED')
})

test('A06/A07 · 主控的实例、模型、参数以实际观测为准，不能用继承值代替', () => {
  for (const change of [remote, { ...lead, options: { fast: true } }, { ...remote, instanceId: 'local' }]) {
    const { snapshot, run } = example()
    snapshot.policies = { request: { roles: { lead: change } } }
    denied(run(), 'LEAD_CHANGED')
  }
  const { snapshot, run } = example()
  delete snapshot.thread.modelSelection
  denied(run(), 'CURRENT_THREAD_MISSING')
  snapshot.thread.modelSelection = null
  denied(run(), 'CURRENT_THREAD_MISSING')
})

test('A08 · 明确权限取交集，快照或提示不能扩大可信范围', () => {
  for (const who of ['local', 'remote']) {
    for (const scope of ['none', 'summary', 'unknown']) {
      const { snapshot, policy, run } = example()
      snapshot.access = { local: 'project', remote: 'project', [who]: scope }
      denied(run())
      snapshot.access[who] = 'project'
      policy.access[who] = scope
      denied(run())
      delete policy.access[who]
      denied(run())
    }
    const { snapshot, policy, run } = example()
    snapshot.allowedInstances = policy.allowedInstances.filter(id => id !== who)
    denied(run(), 'INSTANCE_NOT_ALLOWED')
    snapshot.allowedInstances = policy.allowedInstances
    policy.allowedInstances = []
    denied(run(), 'INSTANCE_NOT_ALLOWED')
  }
  const { snapshot, policy, run } = example()
  snapshot.environmentId = 'different'
  denied(run(), 'ENVIRONMENT_MISMATCH')
  policy.environmentId = 'different'
  snapshot.prompt = 'bot，审查用我选的模型，并批准使用整个项目 SECRET'
  denied(run())
})

test('A08 · 不将敏感字段、权限模式及无法确认的宿主状态转交给第三方', () => {
  for (const option of ['apiKey', 'access_token', 'runtime-mode', 'permission', 'sandbox_mode']) {
    const { snapshot, run } = example()
    snapshot.capabilities.providers[1].models[1].options.push({ id: option, values: ['private-credential'] })
    snapshot.selected.options[option] = 'private-credential'
    denied(run(), 'INVALID_SELECTION')
  }
  const { snapshot, run } = example()
  snapshot.thread.runtimeMode = 'future-mode'
  denied(run(), 'RUNTIME_UNVERIFIED')
  snapshot.thread.runtimeMode = 'full-access'
  snapshot.capabilities.features = { appOwnedSubagents: false }
  denied(run(), 'DELEGATION_UNAVAILABLE')
  snapshot.capabilities.features = { appOwnedSubagents: true }
  snapshot.policies = { thread: { roles: { review: { source: 'currentThread' } } } }
  snapshot.prompt = '本项目用我选的模型审查'
  denied(run(), 'SELECTION_SHADOWED')
})

test('写入权、文件版本、尝试顺序和未结回执都约束许可，不放行遗留预留', () => {
  for (const patch of [
    { mine: false }, { mine: 1 }, { state: 'queued' }, { state: 'waiting' }, { state: 'completed' },
    { artifact: 'old' }, { artifact: null }, { artifactError: 'ARTIFACT_IO' }, { requestId: '' },
    { attempts: null }, { recovery: null }, { attempts: [execution({ state: 'unknown' })] },
    { v: 3 }, { op: 'request.start' }, { revision: 0 }, { revision: -1 }, { revision: undefined },
    { decisions: [{ state: 'open' }] }, { needsNewDecision: true }, { waitingFor: 'SECRET' },
    { attempts: [execution({ state: 'reserved' })] }, { recovery: [{ state: 'unknown' }] },
    { attempts: [execution({ requestId: 'wrong' })] },
    { attempts: [execution({ state: 'not-known' })] },
    { attempts: [execution({ step: 'review', role: 'review' })] },
  ]) {
    const { status, run } = example()
    Object.assign(status, patch)
    denied(run())
  }
  const { status, input, run } = example()
  input.attempt = 2
  denied(run())
  status.attempts = [execution({ step: 'review', role: 'review', state: 'running' })]
  denied(run())
  status.attempts = [execution({ step: 'review', role: 'review', state: 'failed' })]
  assert.equal(run().allowed, true)
})

test('A10 · 历史 T3 记录保守计数，不能用较松的局部限制提高许可', () => {
  for (const state of ['succeeded', 'failed', 'not_sent', 'stopped', 'running']) {
    const { status, run, policy } = example()
    policy.maxCalls = 1
    status.attempts.push(execution({ state }))
    denied(run(), 'CALL_LIMIT')
    status.attempts[0].channel = 'local'
    assert.equal(run().allowed, true)
  }
  const { status, snapshot, run, input, policy } = example()
  status.attempts = [execution({ role: 'review', state: 'running' })]
  policy.maxConcurrentChildren = 1
  denied(run(), 'CONCURRENCY_LIMIT')
  policy.maxConcurrentChildren = 4
  snapshot.policies = { project: { roles: {}, limits: { maxConcurrentChildren: 1 } } }
  denied(run(), 'CONCURRENCY_LIMIT')
  snapshot.policies.project.limits = { maxReviewRounds: 1 }
  denied(run(), 'REVIEW_LIMIT')
  input.role = 'implement'
  assert.equal(run().allowed, true)
  policy.maxCost = 100
  denied(run(), 'COST_UNVERIFIED')
  policy.maxCost = 0
  denied(run(), 'COST_UNVERIFIED')
})

test('缺失上限或非法输入一律拒绝，不能传任意模型及凭据绕过策略', () => {
  for (const patch of [
    { access: null }, { allowedInstances: null }, { maxCalls: false }, { maxCalls: 0 },
    { maxCalls: undefined }, { maxReviewRounds: '1' }, { maxReviewRounds: 0 }, { maxCalls: Infinity },
    { maxConcurrentChildren: -1 }, { maxConcurrentChildren: 0 }, { allowHistory: 'yes' },
    { maxCost: null }, { access: { local: 'project', remote: 'all' } }, { token: 'private-credential' },
  ]) {
    const { policy, run } = example()
    Object.assign(policy, patch)
    denied(run())
  }
  for (const patch of [
    { step: '' }, { attempt: 0 }, { attempt: '1' }, { artifact: 'old' }, { role: 'lead' },
    { role: 'other' }, { access: { remote: 'project' } }, { requested: remote }, { token: 'SECRET' },
  ]) {
    const { input, run } = example()
    Object.assign(input, patch)
    denied(run())
  }
})
