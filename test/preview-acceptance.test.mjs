import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const root = new URL('../', import.meta.url)

// Node 24 的 --permission 限制写入和子进程，网络入口另行拦截。
// 用独立退出码，以免把拦截误判为 CLI 正常拒绝了非法输入。
const guard = `
  import { registerHooks } from 'node:module'
  function denied() { process.exit(96) }
  globalThis.fetch = globalThis.WebSocket = globalThis.EventSource = denied
  const external = new Set(['net', 'tls', 'dns', 'dgram', 'http', 'https', 'http2'])
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (external.has(specifier.replace(/^node:/, '').split('/')[0])) denied()
      return nextResolve(specifier, context)
    },
  })
`

function run(input) {
  const result = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=src', '--import', 'data:text/javascript,' + encodeURIComponent(guard),
    'src/cli.mjs', 'preview', '-', '--json',
  ], {
    cwd: root, input, encoding: 'utf8', timeout: 5000, windowsHide: true,
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  assert.notEqual(result.status, 96, '预览尝试加载网络模块或调用网络接口')
  assert.doesNotMatch(result.stderr, /ERR_ACCESS_DENIED|MODULE_NOT_FOUND/)
  return result
}

function preview(input) {
  const { status, stdout, stderr } = run(JSON.stringify(input))
  assert.equal(status, 0, stderr || stdout)
  const output = JSON.parse(stdout)
  assert.equal(output.op, 'policy.resolve')
  assert.equal(output.preview, true)
  for (const name of ['lead', 'implement', 'review']) {
    const role = output.roles[name]
    assert.equal(role.role, name)
    assert.match(role.scope, /\S/)
    assert.match(role.code, /\S/)
    assert.match(role.reason, /\p{Script=Han}/u)
    assert.ok(Array.isArray(role.candidates))
    if (role.status !== 'planned') assert.equal(role.selected, null)
  }
  return output
}

function ref(instanceId, model, options = {}) {
  return { instanceId, model, options }
}

function provider({ instanceId, model }, driverKind = 'seaglass') {
  return {
    providerInstanceId: instanceId, displayName: driverKind, driverKind,
    canRunChildTask: true, canRunCrossProviderChildTask: true, constraints: [],
    models: [{ id: model, label: model, options: [{ id: 'depth', values: ['low', 'high'] }] }],
  }
}

function policy(scope, alias) {
  return { version: 1, scope, mode: 'hybrid', roles: { review: { alias } } }
}

function sample() {
  const currentThread = ref('desk', 'ink')
  const projectDefault = ref('build', 'clay')
  const twin = ref('pond-a', 'reed-27')
  const selected = ref('pond-b', 'reed-27', { depth: 'high' })
  return {
    v: 1, op: 'policy.resolve', environmentId: 'demo',
    capabilities: {
      providers: [provider(currentThread, 'desk'), provider(projectDefault, 'bench'), provider(twin), provider(selected)],
      inheritedProviderInstanceId: currentThread.instanceId, inheritedModel: currentThread.model,
    },
    currentThread, projectDefault, selected,
    aliases: { 'review-choice': selected, twin },
    policies: { request: policy('request', 'review-choice') },
  }
}

test('A01 · 只读预览支持新服务商和新模型，按中文指令分配三个角色', () => {
  const input = sample()
  input.policies = {}
  input.prompt = '主控跟随当前线程，这次用我选的模型审查'
  const { status, roles } = preview(input)
  assert.equal(status, 'planned')
  assert.deepEqual(roles.lead.selected, input.currentThread)
  assert.deepEqual(roles.implement.selected, input.projectDefault)
  assert.deepEqual(roles.review.selected, input.selected)
  assert.equal(roles.review.scope, 'request')
  assert.ok(roles.review.candidates.length > 0)
})

test('A02 · 同名同模型的实例按 ID 选择，逐层撤销偏好后恢复下一层', () => {
  const input = sample()
  input.policies.thread = policy('thread', 'twin')
  input.policies.project = policy('project', 'review-choice')
  input.policies.global = policy('global', 'twin')
  for (const scope of ['request', 'thread', 'project', 'global']) {
    const expected = input.aliases[input.policies[scope].roles.review.alias]
    const { status, roles } = preview(input)
    assert.equal(status, 'planned')
    assert.equal(roles.review.scope, scope)
    assert.deepEqual(roles.review.selected, expected)
    assert.deepEqual(roles.lead.selected, input.currentThread)
    assert.deepEqual(roles.implement.selected, input.projectDefault)
    delete input.policies[scope]
  }
  assert.deepEqual(preview(input).roles.review.selected, input.projectDefault)
})

function rejectedReview(change) {
  const input = sample()
  input.policies.thread = policy('thread', 'twin')
  const target = input.capabilities.providers.find(p => p.providerInstanceId === input.selected.instanceId)
  change(target, input.aliases['review-choice'])
  const { status, roles } = preview(input)
  assert.ok(['blocked', 'needs_input'].includes(status), roles.review.reason)
  assert.equal(roles.review.status, status)
  assert.equal(roles.review.scope, 'request')
  assert.equal(roles.review.selected, null)
  assert.deepEqual(roles.implement.selected, input.projectDefault)
  return roles.review
}

test('A03 · 停用、目录待核实、参数不兼容有不同诊断，均不回退到同名实例', () => {
  const disabled = rejectedReview(p => {
    p.constraints = ['Provider instance is disabled.']
    p.canRunChildTask = p.canRunCrossProviderChildTask = false
  })
  const truncated = rejectedReview(p => {
    p.omittedModels = 3
    p.models[0].id = 'other'
  })
  const incompatible = rejectedReview((_, choice) => { choice.options.depth = 'medium' })
  assert.equal(truncated.status, 'needs_input')
  assert.equal(new Set([disabled.code, truncated.code, incompatible.code]).size, 3)
})

test('A03 · 空目录、未知实例、未知模型和缺少所需选项都不能静默改选', () => {
  rejectedReview(p => { p.models = [] })
  rejectedReview((_, choice) => { choice.instanceId = 'absent' })
  rejectedReview((_, choice) => { choice.model = 'absent' })
  rejectedReview(p => { p.models[0].options = [] })
})

test('显式指定的审查者也必须满足子任务和跨服务商权限', () => {
  rejectedReview(p => { p.canRunChildTask = false })
  rejectedReview(p => { p.canRunCrossProviderChildTask = false })
})

test('损坏的 JSON、未知操作和修改策略的请求以非零退出', () => {
  assert.notEqual(run('{').status, 0)
  for (const op of ['unknown.op', 'policy.set']) {
    assert.notEqual(run(JSON.stringify({ ...sample(), op })).status, 0, op)
  }
})
