import test from 'node:test'
import assert from 'node:assert/strict'
import { fromT3 } from '../src/t3-adapter.mjs'

const privateField = 'PRIVATE-SENTINEL'
const ref = { instanceId: 'test-instance', model: 'example', options: { strict: false } }

function snapshot() {
  return {
    environmentId: 'sample',
    capabilities: {
      runtimeMode: 'full-access',
      inheritedProviderInstanceId: 'previous-instance',
      inheritedModel: 'previous',
      inheritedOptions: [{ id: 'effort', value: 'low' }],
      parentThreadId: privateField,
      providers: [{
        providerInstanceId: ref.instanceId,
        driverKind: 'sample-engine',
        canRunChildTask: true,
        canRunCrossProviderChildTask: true,
        constraints: [],
        apiKey: privateField,
        models: [{ id: ref.model, notes: privateField, options: [
          { id: 'strict', values: [false, true], secret: privateField },
        ] }],
      }],
    },
    thread: {
      threadId: privateField, messages: [privateField],
      runtimeMode: 'approval-required',
      modelSelection: { ...ref, account: privateField },
    },
    project: {
      id: privateField, workspaceRoot: privateField,
      defaultModelSelection: {
        ...ref, options: [{ id: 'strict', value: false, other: privateField }],
      },
    },
    selected: { ...ref, token: privateField },
    aliases: { verify: { ...ref, server: privateField } },
    policies: { request: {
      version: 1, mode: 'hybrid', scope: 'request',
      roles: { review: { alias: 'verify', independent: true } },
      limits: { maxConcurrentChildren: 2 },
    } },
    allowedInstances: ['test-instance'],
    access: { 'test-instance': 'summary' },
    prompt: '主控跟随当前线程，这次用我选的模型审查',
    credentials: privateField,
  }
}

test('只投影预览请求，线程模式优先，选型参数接受数组和键值对象', () => {
  const input = snapshot()
  const original = structuredClone(input)
  const output = fromT3(input)
  assert.equal(output.v, 1)
  assert.equal(output.op, 'policy.resolve')
  assert.equal(output.environmentId, 'sample')
  assert.equal(output.capabilities.runtimeMode, 'approval-required')
  assert.equal(output.capabilities.providers[0].providerInstanceId, ref.instanceId)
  assert.deepEqual(output.currentThread, ref)
  assert.deepEqual(output.projectDefault, ref)
  assert.deepEqual(output.selected, ref)
  assert.deepEqual(output.aliases, { verify: ref })
  for (const key of ['policies', 'allowedInstances', 'access', 'prompt']) {
    assert.deepEqual(output[key], input[key])
  }
  assert.ok(!JSON.stringify(output).includes(privateField))
  output.policies.request.roles.review.alias = 'changed'
  output.aliases.verify.options.strict = true
  output.allowedInstances.pop()
  output.access['test-instance'] = 'project'
  assert.deepEqual(input, original)
})

test('线程未提供时允许继承，项目默认选择和用户选择缺省时保留空值', () => {
  const { capabilities } = snapshot()
  const output = fromT3({ capabilities })
  assert.equal(output.environmentId, 'local')
  assert.deepEqual(output.currentThread, {
    instanceId: 'previous-instance', model: 'previous', options: { effort: 'low' },
  })
  assert.equal(output.capabilities.runtimeMode, 'full-access')
  assert.equal(output.projectDefault, null)
  assert.equal(output.selected, null)
  assert.ok(!Object.hasOwn(output, 'policies'))
})

test('线程已清空模型时不能意外恢复继承值', () => {
  const input = snapshot()
  input.thread.modelSelection = null
  input.project.defaultModelSelection = null
  const result = fromT3(input)
  assert.equal(result.currentThread, null)
  assert.equal(result.projectDefault, null)
  assert.ok(!JSON.stringify(result).includes('previous-instance'))
})

test('未知规则和错误格式不能悄悄丢弃后改用默认选型', () => {
  for (const invalid of [
    { policies: { requests: { roles: {} } } },
    { policies: { request: { roles: { reviewer: { source: 'projectDefault' } } } } },
    { policies: { project: { roles: { review: { apiKey: privateField } } } } },
    { policies: { project: { roles: { review: { source: 'selected', alias: 'verify' } } } } },
    { access: { 'test-instance': privateField } }, { allowedInstances: [{ id: privateField }] },
    { aliases: [] }, { thread: ['bad'] }, { project: 'bad' },
    { thread: { runtimeMode: {} } }, { selected: { model: 'missing-instance' } },
  ]) {
    assert.throws(() => fromT3({ ...snapshot(), ...invalid }), error =>
      error instanceof TypeError && !error.message.includes(privateField))
  }
})
