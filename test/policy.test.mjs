import assert from 'node:assert/strict'
import test from 'node:test'
import { resolvePolicy } from '../src/policy.mjs'

const ref = (instanceId, model = 'base', options = {}) => ({ instanceId, model, options })

function provider(id, changes = {}) {
  return {
    providerInstanceId: id,
    displayName: '同名服务商',
    driverKind: 'example',
    canRunChildTask: true,
    canRunCrossProviderChildTask: true,
    constraints: [],
    runtimeModes: null,
    omittedModels: 0,
    models: [
      { id: 'base', label: '同名模型', options: [] },
      { id: 'plus', label: '高级模型', options: [
        { id: 'effort', values: ['fast', 'deep'], default: 'fast' },
        { id: 'strict', values: [true, false] },
      ] },
    ],
    ...changes,
  }
}

function input() {
  return {
    catalog: {
      environmentId: 'local',
      providers: [provider('one'), provider('two')],
      inherited: ref('one'),
      runtimeMode: 'approval-required',
    },
    currentThread: ref('one'),
    projectDefault: ref('two'),
    selected: null,
    aliases: { second: ref('two', 'plus', { strict: false }) },
    allowedInstances: null,
    policies: {},
  }
}

function previewReview(rule, tweak = () => {}) {
  const data = input()
  data.policies.request = { roles: { review: rule } }
  tweak(data)
  return resolvePolicy(data).roles.review
}

test('默认按角色沿用线程和项目设置，同名显示不参与选择', () => {
  const result = resolvePolicy(input())
  assert.equal(result.status, 'planned')
  const { lead, implement, review } = result.roles
  assert.deepEqual(lead.selected, ref('one'))
  assert.deepEqual(implement.selected, ref('two'))
  assert.deepEqual(review.selected, ref('two'))
  assert.equal(lead.scope, 'default')
  assert.equal(lead.origin, 'currentThread')
  assert.equal(implement.origin, 'projectDefault')
  assert.equal(review.independent, true)
  assert.equal(implement.independent, false)
  assert.deepEqual(review.candidates, [
    { instanceId: 'one', model: 'base' }, { instanceId: 'one', model: 'plus' },
    { instanceId: 'two', model: 'base' }, { instanceId: 'two', model: 'plus' },
  ])
})

test('按角色解析请求、线程、项目和全局偏好，移除临时偏好后恢复', () => {
  const d = input()
  d.selected = ref('one', 'plus', { effort: 'deep' })
  d.policies = {
    global: { roles: { review: ref('two'), implement: ref('one', 'plus') } },
    project: { roles: { review: { alias: 'second' } } },
    thread: { roles: { review: { source: 'currentThread' } } },
    request: { roles: { review: { source: 'selected' } } },
  }
  for (const [scope, expected] of [
    ['request', d.selected], ['thread', d.currentThread], ['project', d.aliases.second],
    ['global', ref('two')], ['default', d.projectDefault],
  ]) {
    const { lead, implement, review } = resolvePolicy(d).roles
    assert.equal(review.scope, scope)
    assert.deepEqual(review.selected, expected)
    assert.equal(lead.scope, 'default')
    assert.equal(implement.scope, scope === 'default' ? 'default' : 'global')
    delete d.policies[scope]
  }
})

test('未见过的厂商可根据实例和新模型选项匹配，不需要改写路由', () => {
  const target = ref('new-id', 'new-series-1', { sampling: 'wide' })
  const review = previewReview(target, d => {
    d.catalog.providers.push(provider('new-id', {
      driverKind: 'new-driver',
      models: [{ id: 'new-series-1', label: '任意名称', options: [{ id: 'sampling', values: ['wide'] }] }],
    }))
  })
  assert.equal(review.status, 'planned')
  assert.equal(review.origin, 'explicit')
  assert.deepEqual(review.selected, target)
})

test('无法满足高优先级选择时保留该作用域，不回退到可用默认值', () => {
  const d = input()
  d.policies.thread = { roles: { review: ref('one') } }
  d.policies.request = { roles: { review: { source: 'selected' } } }
  const result = resolvePolicy(d)
  assert.equal(result.status, 'needs_input')
  assert.equal(result.roles.review.scope, 'request')
  assert.equal(result.roles.review.origin, 'selected')
  assert.equal(result.roles.review.selected, null)
  assert.equal(result.roles.implement.status, 'planned')
  assert.equal(previewReview({ alias: 'toString' }).status, 'needs_input')
  assert.equal(previewReview({ source: 'projectDefault' }, x => { x.projectDefault = null }).status, 'needs_input')
})

test('未获授权的实例与空授权列表都不能产生分配或候选', () => {
  const d = input()
  d.allowedInstances = ['one']
  const { roles, status } = resolvePolicy(d)
  assert.equal(status, 'blocked')
  assert.equal(roles.review.code, 'INSTANCE_NOT_ALLOWED')
  assert.equal(roles.review.selected, null)
  assert.ok(roles.lead.candidates.every(c => c.instanceId === 'one'))
  d.allowedInstances = []
  for (const role of Object.values(resolvePolicy(d).roles)) {
    assert.equal(role.status, 'blocked')
    assert.deepEqual(role.candidates, [])
  }
})

test('空目录、截断目录和完整目录中不存在的模型有不同诊断', () => {
  const target = ref('two', 'unknown')
  const empty = previewReview(target, d => { d.catalog.providers[1].models = [] })
  const partial = previewReview(target, d => { d.catalog.providers[1].omittedModels = 8 })
  const missing = previewReview(target)
  assert.equal(empty.status, 'needs_input')
  assert.equal(partial.status, 'needs_input')
  assert.equal(missing.status, 'blocked')
  assert.equal(new Set([empty.code, partial.code, missing.code]).size, 3)
  const known = previewReview(ref('two'), d => { d.catalog.providers[1].omittedModels = 1 })
  assert.equal(known.status, 'planned')
})

test('停用实例即使仍列出模型，也从所有角色候选中移除', () => {
  const d = input()
  d.catalog.providers[1] = provider('two', {
    canRunChildTask: false, canRunCrossProviderChildTask: false,
    constraints: ['Provider instance is disabled.'],
  })
  d.policies.request = { roles: { lead: ref('two') } }
  for (const role of Object.values(resolvePolicy(d).roles)) {
    assert.equal(role.status, 'blocked')
    assert.ok(!role.candidates.some(c => c.instanceId === 'two'))
  }
})

test('无效来源、失效实例和已禁用实例均不沿用下级偏好', () => {
  assert.equal(previewReview({ source: 'futureSource' }).code, 'INVALID_SOURCE')
  assert.equal(previewReview(ref('old-account')).code, 'INSTANCE_NOT_FOUND')
  const disabled = previewReview(ref('two'), d => { d.catalog.providers[1].constraints = ['实例已停用'] })
  assert.equal(disabled.code, 'INSTANCE_DISABLED')
  assert.equal(disabled.selected, null)
})

test('跨实例以目标主控和实例标识判断，同驱动或同名不改变约束', () => {
  const d = input()
  d.catalog.providers[1].canRunCrossProviderChildTask = false
  const first = resolvePolicy(d)
  assert.equal(first.roles.review.status, 'blocked')
  assert.ok(first.roles.review.candidates.every(c => c.instanceId === 'one'))
  d.policies.thread = { roles: { lead: ref('two') } }
  assert.equal(resolvePolicy(d).roles.review.status, 'planned')
  d.catalog.providers[1].canRunChildTask = false
  assert.equal(resolvePolicy(d).roles.review.status, 'blocked')
})

test('运行模式不兼容时阻止选择，不能擅自改权限', () => {
  const result = previewReview(ref('two'), d => { d.catalog.providers[1].runtimeModes = ['full-access'] })
  assert.equal(result.status, 'blocked')
  assert.ok(result.candidates.every(c => c.instanceId === 'one'))
})

test('选项按该模型的列表精确校验，布尔 false 是有效值，错误值不回显', () => {
  const valid = ref('two', 'plus', { strict: false, effort: 'fast' })
  assert.deepEqual(previewReview(valid).selected, valid)
  for (const opts of [{ strict: 'false' }, { effort: 'not-for-echo' }, { unknownKey: true }]) {
    const result = previewReview(ref('two', 'plus', opts))
    assert.equal(result.status, 'blocked')
    assert.equal(result.selected, null)
    assert.doesNotMatch(JSON.stringify(result), /not-for-echo/)
  }
})

test('显式选项筛除不兼容候选，按原类型匹配，不自动调整选择', () => {
  const chosen = ref('one', 'plus', { strict: false, effort: 'deep' })
  const result = previewReview({ source: 'selected' }, d => {
    d.selected = chosen
    d.catalog.providers[0].models[1].options[1].values = ['false']
  })
  assert.equal(result.status, 'blocked')
  assert.equal(result.selected, null)
  assert.deepEqual(result.candidates, [{ instanceId: 'two', model: 'plus' }])
  assert.match(result.reason, /候选.*选项/)
  const alias = previewReview({ alias: 'second' })
  assert.equal(alias.origin, 'alias')
  assert.deepEqual(alias.candidates, [
    { instanceId: 'one', model: 'plus' }, { instanceId: 'two', model: 'plus' },
  ])
  assert.match(alias.reason, /别名/)
})

test('继承的参数和未授权目标的参数都不影响其他可选模型', () => {
  const d = input()
  d.projectDefault = ref('one', 'plus', { strict: true })
  d.currentThread = ref('one', 'plus', { effort: 'fast' })
  d.allowedInstances = ['one']
  const base = resolvePolicy(d)
  for (const role of Object.values(base.roles)) assert.equal(role.candidates.length, 2)
  assert.match(base.roles.implement.reason, /项目默认/)
  assert.match(base.roles.implement.reason, /权限模式.*核实/)
  d.policies.request = { roles: { review: { alias: 'second' } } }
  const a = resolvePolicy(d)
  d.aliases.second.options = { unknown: true }
  assert.deepEqual(a, resolvePolicy(d))
  assert.deepEqual(a.roles.review.candidates, base.roles.review.candidates)
})

test('缺少当前线程时不把目录样例或继承值当作真实线程', () => {
  const d = input()
  d.currentThread = null
  assert.equal(resolvePolicy(d).roles.lead.status, 'needs_input')
  d.policies.request = { roles: { lead: { alias: 'second' } } }
  assert.equal(resolvePolicy(d).roles.lead.status, 'needs_input')
  d.catalog.providers[1].canRunCrossProviderChildTask = false
  const result = resolvePolicy(d)
  assert.equal(result.roles.implement.status, 'needs_input')
  assert.deepEqual(result.roles.implement.candidates.map(x => x.instanceId), ['one', 'one'])
})

test('主控更换模型或参数要到下一回合，跨实例须空闲和交接', () => {
  const d = input()
  d.policies.request = { roles: { lead: ref('one', 'plus') } }
  assert.match(resolvePolicy(d).roles.lead.reason, /下一回合/)
  d.currentThread = ref('one', 'plus', { effort: 'deep' })
  assert.match(resolvePolicy(d).roles.lead.reason, /下一回合/)
  d.policies.request.roles.lead = ref('two')
  const lead = resolvePolicy(d).roles.lead
  assert.match(lead.reason, /空闲/)
  assert.match(lead.reason, /历史|上下文/)
  assert.match(lead.reason, /检查点/)
  assert.match(lead.reason, /仅本次/)
  assert.doesNotMatch(lead.reason, /已切换/)
})

test('选项顺序无关，当前线程未变时不提示切换', () => {
  const d = input()
  d.currentThread = ref('one', 'plus', { strict: false, effort: 'fast' })
  d.catalog.providers[0].runtimeModes = ['approval-required']
  d.policies.request = { roles: { lead: ref('one', 'plus', { effort: 'fast', strict: false }) } }
  const lead = resolvePolicy(d).roles.lead
  assert.equal(lead.code, 'LEAD_CURRENT')
  assert.doesNotMatch(lead.reason, /权限模式.*核实|仅本次/)
})

test('预览结果确定且无共享可变引用，不改写调用方数据', () => {
  const d = input()
  d.policies.request = { roles: { review: { alias: 'second' } } }
  const copy = structuredClone(d)
  const a = resolvePolicy(d)
  const b = resolvePolicy(d)
  assert.deepEqual(a, b)
  a.roles.review.selected.options.strict = true
  a.roles.review.candidates.pop()
  assert.deepEqual(d, copy)
  assert.deepEqual(resolvePolicy(d), b)
})
