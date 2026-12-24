import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { preview } from '../src/preview.mjs'
import { fromT3 } from '../src/t3-adapter.mjs'

const root = new URL('../', import.meta.url)
const load = (file = 'demo') => JSON.parse(readFileSync(new URL('examples/' + file + '.json', root), 'utf8'))
function input() {
  const r = load()
  delete r.prompt
  delete r.policies
  return r
}

function cli(data, ...args) {
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=src',
    'src/cli.mjs', 'bot', 'preview', '-', ...args], {
    cwd: root, timeout: 5000, windowsHide: true, encoding: 'utf8',
    input: typeof data === 'string' ? data : JSON.stringify(data),
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}

test('用户指定编码的项目偏好时，快捷选模不能悄悄改成这次审查', () => {
  const r = input()
  r.prompt = 'bot，本项目用我选的模型编码'
  const result = cli(r, '--pick', 'kite/glide-1', '--json')
  assert.equal(result.status, 0, result.stderr)
  const { roles } = JSON.parse(result.stdout)
  assert.equal(roles.implement.scope, 'project')
  assert.equal(roles.implement.selected.instanceId, 'kite')
  assert.deepEqual(roles.review.selected, r.projectDefault)
  delete r.prompt
  r.policies = { request: { roles: { lead: { source: 'selected' } } } }
  const other = JSON.parse(cli(r, '--pick', 'kite/glide-1', '--json').stdout)
  assert.equal(other.roles.lead.code, 'LEAD_AFTER_IDLE')
  assert.deepEqual(other.roles.review.selected, r.projectDefault)
})

test('快捷选模没有绑定角色或组合标识有歧义时拒绝，不猜测实例', () => {
  const unused = cli(input(), '--prompt', '主控跟随当前线程', '--pick', 'kite/glide-1')
  assert.equal(unused.status, 2)
  assert.match(unused.stderr, /我选的模型/)
  const r = load()
  const provider = structuredClone(r.capabilities.providers.at(-1))
  provider.providerInstanceId = 'iris-b/area'
  provider.models[0].id = 'audit-1'
  r.capabilities.providers.push(provider)
  r.capabilities.providers[2].models[0].id = 'area/audit-1'
  const bad = cli(r, '--pick', 'iris-b/area/audit-1')
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /歧义|不唯一/)
  r.access = { 'iris-b/area': 'none' }
  assert.throws(() => preview(r, { pick: 'iris-b/area/audit-1' }), /歧义|不唯一/)
  delete r.access
  r.selected = { instanceId: 'iris-b/area', model: 'audit-1' }
  assert.equal(preview(r).roles.review.selected.instanceId, 'iris-b/area')
})

test('只换审查时，其他策略中同样引用 selected 的角色保留原选择', () => {
  const r = input()
  r.selected = r.currentThread
  r.policies = { global: { roles: { lead: { source: 'selected' } } } }
  r.prompt = 'bot，这次只换审查模型为我选的模型'
  const { roles } = preview(r, { pick: 'iris-b/audit-1' })
  assert.equal(roles.review.selected.instanceId, 'iris-b')
  assert.equal(roles.lead.code, 'LEAD_CURRENT')
  assert.deepEqual(roles.lead.selected, r.selected)
  r.prompt = '编码用当前模型'
  assert.throws(() => preview(r, { pick: 'iris-b/audit-1' }), /生效的角色/)
  r.prompt = '本项目审查用我选的模型'
  r.policies.thread = { roles: { review: { source: 'projectDefault' } } }
  assert.throws(() => preview(r, { pick: 'iris-b/audit-1' }), /生效的角色/)
})

test('更高优先级覆盖预览指令时解释实际作用域，且不影响其余角色', () => {
  const r = input()
  r.prompt = '本项目审查用 @review-choice'
  r.policies = { thread: { roles: { review: { source: 'currentThread' } } } }
  const p = preview(r)
  assert.equal(p.roles.review.scope, 'thread')
  assert.deepEqual(p.roles.review.selected, r.currentThread)
  assert.ok(p.notices.some(s => /审查/.test(s) && /线程/.test(s) && /项目/.test(s)))
  assert.deepEqual(p.roles.implement.selected, r.projectDefault)
})

test('摘要权限要求另行隔离，不能当成可直接使用的候选', () => {
  const r = load()
  r.access = { 'iris-b': 'summary', studio: 'project', 'iris-a': 'none' }
  const result = preview(r, { models: true })
  assert.equal(result.status, 'needs_input')
  assert.equal(result.roles.review.code, 'ISOLATION_REQUIRED')
  assert.equal(result.roles.review.selected, null)
  assert.equal(result.roles.lead.access, 'project')
  assert.equal(result.roles.review.access, 'summary')
  assert.ok(result.providers.some(p => p.instanceId === 'iris-b' && p.access === 'summary'))
  assert.ok(!result.roles.review.candidates.some(x => x.instanceId === 'iris-b'))
  assert.ok(!JSON.stringify(result).includes('iris-a'))
  const models = spawnSync(process.execPath, ['src/bot.mjs', 'models', '-'], {
    input: JSON.stringify(r), encoding: 'utf8', cwd: root, windowsHide: true, timeout: 5000,
  })
  assert.equal(models.status, 0, models.stderr)
  assert.match(models.stdout, /摘要/)
  assert.doesNotMatch(models.stdout, /iris-a/)
})

test('无执行权限时按最严格上限阻止派工，所有请求都不会改变原对象', () => {
  const r = load()
  r.policies.global = { roles: {}, limits: { maxReviewRounds: 0 } }
  const orig = structuredClone(r)
  const p = preview(r)
  assert.equal(p.status, 'blocked')
  assert.equal(p.roles.review.code, 'LIMIT_REACHED')
  assert.equal(p.limits.maxReviewRounds, 0)
  assert.equal(p.roles.implement.status, 'planned')
  assert.deepEqual(r, orig)
  r.policies.global.limits.maxConcurrentChildren = 0
  assert.equal(preview(r).roles.implement.code, 'LIMIT_REACHED')
  r.allowedInstances = []
  const empty = preview(r, { models: true })
  assert.deepEqual(empty.providers, [])
  assert.ok(Object.values(empty.roles).every(role => !role.selected && !role.candidates.length))
})

test('额外宿主约束有待核实，不将原始身份、限制原文或凭据传给用户', () => {
  const r = load()
  const secret = 'private-value-not-for-output'
  r.capabilities.providers[2].constraints = [secret]
  const projected = fromT3({
    ...r, thread: { modelSelection: r.currentThread, threadId: secret },
    project: { defaultModelSelection: r.projectDefault, workspaceRoot: secret },
  })
  const p = preview(projected, { models: true })
  assert.equal(p.roles.review.code, 'HOST_CONSTRAINT')
  assert.equal(p.status, 'needs_input')
  assert.ok(!JSON.stringify(p).includes(secret))
})

test('宿主没有提供实例时提示核实，不把缺目录误判为选错了实例', () => {
  const r = load()
  r.capabilities.providers = []
  const plan = preview(r, { models: true })
  assert.equal(plan.status, 'needs_input')
  assert.equal(plan.roles.lead.code, 'CATALOG_ABSENT')
  assert.deepEqual(plan.providers, [])
  assert.equal(plan.roles.review.selected, null)
})

test('目录显示可用参数名，未知模型标识与错误枚举分开解释', () => {
  const result = preview(load('incompatible'), { models: true })
  const item = result.providers.find(p => p.instanceId === 'iris-a')
  assert.deepEqual(item.models[0].optionNames, ['effort'])
  assert.match(result.roles.review.reason, /effort/)
  assert.doesNotMatch(result.roles.review.reason, /high/)
  const missing = preview(load(), { pick: 'new-instance/unknown-model' })
  assert.equal(missing.roles.review.code, 'INSTANCE_NOT_FOUND')
})

test('作用域拼错、混选、负数、不可用模式和危险原型键必须整体拒绝', () => {
  const invalid = [
    { v: 2 }, { op: 'policy.set' }, { access: { one: 'full' } }, { allowedInstances: 'studio' },
    { aliases: { bad: null } }, { aliases: { constructor: input().selected } },
    { policies: { threads: { roles: {} } } },
    ...[{ scope: 'thread' }, { mode: 'auto' }, { mode: 'manual' }, { onUnavailable: 'first' },
        { limits: { maxReviewRounds: -1 } }, { roles: { lead: { alias: 'a', source: 'currentThread' } } },
        { roles: { review: { alias: 'a', independent: 'false' } } }, { roles: { reviewer: { alias: 'b' } } }]
      .map(p => ({ policies: { request: { roles: {}, ...p } } })),
  ]
  for (const patch of invalid) assert.throws(() => preview({ ...input(), ...patch }), TypeError)
  assert.throws(() => preview({ ...input(), ...JSON.parse('{"__proto__":{}}') }), TypeError)
})

test('合法模板、纯策略和参数冲突样例可重现，手动和混合模式均不执行', () => {
  const a = preview(load())
  const b = load('structured')
  b.policies.request.mode = 'manual'
  const result = preview(b)
  for (const role of ['lead', 'implement', 'review']) {
    assert.deepEqual(a.roles[role].selected, result.roles[role].selected)
  }
  assert.equal(a.status, 'planned')
  assert.equal(result.executed, false)
  assert.equal(preview(load('incompatible')).roles.review.code, 'OPTION_VALUE_UNSUPPORTED')
})

test('输入损坏、未知操作与命令错误不会回显用户数据', () => {
  for (const [data, args] of [['{"password":"private-test"', []], [input(), ['--not-supported', 'private-test']],
    [input(), ['--prompt', 'private-test']], [input(), ['--prompt', 'a', '--prompt', 'b']]]) {
    const result = cli(data, ...args, '--json')
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, /private-test|password/)
    assert.equal(JSON.parse(result.stderr).error, 'INVALID_PREVIEW')
  }
})
