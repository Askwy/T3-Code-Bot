import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeCatalog, normalizeSelection } from '../src/catalog.mjs'

function provider(extra = {}) {
  return {
    providerInstanceId: 'cloud-a',
    driverKind: 'agent-kind',
    displayName: '同名服务',
    canRunChildTask: true,
    canRunCrossProviderChildTask: true,
    constraints: [],
    models: [{ id: 'family/engine:1.0' }],
    ...extra,
  }
}
const catalog = extra => normalizeCatalog({ providers: [provider(extra)] })
const ref = { instanceId: 'cloud-a', model: 'family/engine:1.0' }

function invalid(invoke) {
  assert.throws(invoke, error =>
    error instanceof TypeError && /[\u4e00-\u9fa5]/u.test(error.message) &&
    !error.message.includes('PRIVATE-TEST'))
}

test('目录保留实例归属、布尔参数与空目录，不依赖服务商白名单', () => {
  const input = {
    runtimeMode: 'approval-required',
    inheritedProviderInstanceId: 'cloud-a',
    inheritedModel: ref.model,
    inheritedOptions: [{ id: 'cache', value: false, extra: 'PRIVATE-TEST' }],
    parentThreadId: 'PRIVATE-TEST',
    providers: [
      provider({
        runtimeModes: ['approval-required'],
        omittedModels: 7,
        models: [{
          id: ref.model,
          label: '主模型',
          options: [
            { id: 'cache', values: [true, false], default: false },
            { id: 'tier', values: ['brief', 'deep'], default: null },
          ],
          secret: 'PRIVATE-TEST',
        }],
      }),
      provider({ providerInstanceId: 'cloud-b', models: [] }),
      provider({
        providerInstanceId: 'future-instance',
        driverKind: 'future-engine',
        canRunChildTask: false,
        canRunCrossProviderChildTask: false,
        constraints: ['Provider instance is disabled.'],
      }),
    ],
  }
  const copy = structuredClone(input)
  const output = normalizeCatalog(input, 'my-env')
  assert.deepEqual(input, copy)
  assert.equal(output.environmentId, 'my-env')
  assert.equal(output.runtimeMode, 'approval-required')
  assert.deepEqual(output.inherited, { ...ref, options: { cache: false } })
  assert.ok(!JSON.stringify(output).includes('PRIVATE-TEST'))
  const [a, b, c] = output.providers
  assert.equal(a.omittedModels, 7)
  assert.deepEqual(a.runtimeModes, ['approval-required'])
  assert.deepEqual(a.models[0], {
    id: ref.model, label: '主模型',
    options: [
      { id: 'cache', values: [true, false], default: false },
      { id: 'tier', values: ['brief', 'deep'] },
    ],
  })
  assert.equal(a.displayName, b.displayName)
  assert.notEqual(a.providerInstanceId, b.providerInstanceId)
  assert.deepEqual(b.models, [])
  assert.equal(c.canRunChildTask, false)
  assert.equal(c.canRunCrossProviderChildTask, false)
  assert.equal(c.driverKind, 'future-engine')
  assert.deepEqual(c.constraints, ['Provider instance is disabled.'])
  a.runtimeModes.push('auto')
  a.models[0].options[0].values.pop()
  c.constraints.pop()
  assert.deepEqual(input, copy)
})

test('空列表、截断和缺省值互相独立，不凭空构造模型或授予能力', () => {
  assert.deepEqual(normalizeCatalog({ providers: [] }), {
    environmentId: 'local', providers: [], inherited: null, runtimeMode: null,
  })
  const [plain] = catalog({
    displayName: null, runtimeModes: null, omittedModels: null, constraints: undefined,
    models: [{ id: ref.model, label: null, options: null }],
  }).providers
  assert.equal(plain.displayName, plain.providerInstanceId)
  assert.equal(plain.runtimeModes, null)
  assert.equal(plain.omittedModels, 0)
  assert.deepEqual(plain.constraints, [])
  assert.deepEqual(plain.models, [{ id: ref.model, label: ref.model, options: [] }])
  const [empty] = catalog({ runtimeModes: [], models: [], omittedModels: 8 }).providers
  assert.deepEqual(empty.runtimeModes, [])
  assert.equal(empty.omittedModels, 8)
  assert.deepEqual(empty.models, [])
})

test('模型和参数标识只在其所属实例、模型内部要求唯一', () => {
  const option = { id: 'mode', values: ['a', 'b'] }
  const model = id => ({ id, options: [option] })
  const a = provider({ models: [model('one'), model('two')] })
  const b = provider({ providerInstanceId: 'other', models: [model('one')] })
  assert.equal(normalizeCatalog({ providers: [a, b] }).providers.length, 2)
  invalid(() => normalizeCatalog({ providers: [a, a] }))
  invalid(() => catalog({ models: [model('one'), model('one')] }))
  invalid(() => catalog({ models: [{ id: 'one', options: [option, option] }] }))
})

test('拒绝可疑类型、隐式布尔转换、负数截断量及无效参数值', () => {
  for (const value of [undefined, null, 'false', 1, [], {}]) {
    invalid(() => catalog({ canRunChildTask: value }))
    invalid(() => catalog({ canRunCrossProviderChildTask: value }))
  }
  for (const value of [-1, 1.2, 2 ** 54, '2', NaN]) invalid(() => catalog({ omittedModels: value }))
  for (const bad of [
    { providerInstanceId: '' }, { driverKind: 123 }, { displayName: {} },
    { constraints: ['ok', false] }, { constraints: null }, { runtimeModes: [true] }, { models: null },
    { models: [{ id: '   ' }] }, { models: [{ id: 'm', options: {} }] },
    { models: [{ id: 'm', options: [{ id: 'effort', values: [7] }] }] },
    { models: [{ id: 'm', options: [{ id: 'effort', values: [], default: {} }] }] },
  ]) invalid(() => catalog(bad))
  for (const bad of [null, false, {}, [], { providers: {} }, { providers: [null] }]) {
    invalid(() => normalizeCatalog(bad))
  }
  invalid(() => normalizeCatalog({ providers: [] }, ''))
})

test('线程、项目和继承选择的参数表、键值对象归一为相同值', () => {
  const options = { count: 'two', cache: false }
  const pairs = Object.entries(options).map(([id, value]) => ({ id, value }))
  const expected = { ...ref, options }
  assert.deepEqual(normalizeSelection({ ...ref, options, extra: 'PRIVATE-TEST' }), expected)
  assert.deepEqual(normalizeSelection({ ...ref, options: pairs }), expected)
  assert.deepEqual(normalizeSelection({
    providerInstanceId: ref.instanceId, model: ref.model, options: pairs,
  }), expected)
  assert.deepEqual(normalizeSelection({
    inheritedProviderInstanceId: ref.instanceId, inheritedModel: ref.model,
    inheritedOptions: pairs,
  }), expected)
  assert.deepEqual(normalizeSelection({ ...ref, options: null }), { ...ref, options: {} })
  assert.equal(normalizeSelection(null), null)
  assert.equal(normalizeSelection(undefined), null)
  assert.equal(normalizeSelection({ inheritedProviderInstanceId: null, inheritedModel: null }), null)
})

test('缺少实例或模型、参数含重复标识、非法参数均拒绝', () => {
  for (const input of [
    {}, false, [], { model: 'm' }, { instanceId: 'x' }, { ...ref, model: 123 },
    { ...ref, providerInstanceId: 'different' }, { ...ref, options: 'PRIVATE-TEST' },
    { ...ref, options: { effort: null } }, { ...ref, options: { effort: 1 } },
    { ...ref, options: [{ id: 'a', value: true }, { id: 'a', value: false }] },
    { ...ref, options: [{ id: ' ', value: true }] },
    { ...ref, options: [{ id: 'a' }] }, { ...ref, options: [null] },
    { ...ref, model: 'bad\nPRIVATE-TEST' },
  ]) invalid(() => normalizeSelection(input))
})

test('不接受原型链伪造的身份或参数，不把污染键写入结果', () => {
  const inherited = Object.create(ref)
  invalid(() => normalizeSelection(inherited))
  for (const id of ['__proto__', 'constructor', 'prototype']) {
    invalid(() => normalizeSelection({ ...ref, options: { [id]: 'PRIVATE-TEST' } }))
    invalid(() => normalizeSelection({ ...ref, options: [{ id, value: true }] }))
    invalid(() => catalog({ models: [{ id: 'plain', options: [{ id, values: ['x'] }] }] }))
  }
  assert.equal(Object.prototype.polluted, undefined)
})

test('未知字段和访问器不被执行，稀疏列表明确拒绝', () => {
  let reads = 0
  const get = () => { reads++; return 'PRIVATE-TEST' }
  const raw = Object.defineProperty(provider(), 'otherMetadata', { get, enumerable: true })
  assert.deepEqual(normalizeCatalog({ providers: [raw] }), catalog())
  const options = Object.defineProperty({}, 'effort', { get, enumerable: true })
  invalid(() => normalizeSelection({ ...ref, options }))
  invalid(() => normalizeCatalog({ providers: new Array(1) }))
  invalid(() => normalizeSelection({ ...ref, options: new Array(2) }))
  assert.equal(reads, 0)
})

test('无歧义标识原样保留，混用显式与继承选型不会悄悄改选', () => {
  const explicit = Object.freeze({ ...ref, providerInstanceId: ref.instanceId })
  assert.deepEqual(normalizeSelection(explicit), { ...ref, options: {} })
  invalid(() => normalizeSelection({ ...ref, inheritedModel: 'different', inheritedProviderInstanceId: 'other' }))
  invalid(() => normalizeSelection({ provider: 'driver-name', model: ref.model }))
  invalid(() => normalizeSelection({ ...ref, model: ' apparent-match' }))
  invalid(() => normalizeSelection({ ...ref, model: 'model\u2028PRIVATE-TEST' }))
  invalid(() => normalizeSelection({ ...ref, model: 'model\u202ePRIVATE-TEST' }))
})
