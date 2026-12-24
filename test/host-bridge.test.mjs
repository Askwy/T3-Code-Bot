import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

function snapshot() {
  const providers = ['desk', 'bench'].map(providerInstanceId => ({
    providerInstanceId, driverKind: 'fixture', displayName: '同名实例',
    canRunChildTask: true, canRunCrossProviderChildTask: true,
    runtimeModes: ['approval-required'], constraints: [], log: 'PRIVATE-log',
    models: [{ id: 'writer', options: [{ id: 'strict', values: [false, true] }] }],
  }))
  return {
    environmentId: 'offline',
    capabilities: {
      providers, runtimeMode: 'full-access', parentThreadId: 'PRIVATE-parent',
      inheritedProviderInstanceId: 'desk', inheritedModel: 'writer',
      inheritedOptions: [{ id: 'strict', value: true }],
    },
    thread: {
      threadId: 'PRIVATE-thread', messages: ['PRIVATE-message'], runtimeMode: 'approval-required',
      modelSelection: { instanceId: 'desk', model: 'writer', options: [{ id: 'strict', value: false }] },
    },
    project: {
      id: 'PRIVATE-project', workspaceRoot: 'PRIVATE-root',
      defaultModelSelection: { instanceId: 'bench', model: 'writer', options: { strict: true } },
    },
    logs: ['PRIVATE-activity'],
  }
}

function bridge(input, args = ['-', '--t3'], expectedExit = 0) {
  const result = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=src', 'src/cli.mjs', 'bot', ...args,
  ], {
    cwd: new URL('../', import.meta.url), input: JSON.stringify(input), encoding: 'utf8',
    windowsHide: true, timeout: 5000, env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  })
  assert.ifError(result.error)
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE-|ERR_ACCESS_DENIED/)
  assert.equal(result.status, expectedExit, result.stderr)
  assert.equal(expectedExit ? result.stdout : result.stderr, '')
  return expectedExit ? result.stderr : result.stdout
}

test('T3 管道两种 JSON 入口一致，线程模式优先，保留数组和对象中的布尔选项', () => {
  const input = snapshot()
  const json = JSON.parse(bridge(input, ['preview', '-', '--t3', '--json']))
  assert.deepEqual(json, JSON.parse(bridge(input)))
  assert.equal(json.status, 'planned')
  assert.equal(json.executed, false)
  assert.equal(json.preview, true)
  assert.equal(json.example, false)
  assert.deepEqual(json.roles.lead.selected, { instanceId: 'desk', model: 'writer', options: { strict: false } })
  assert.deepEqual(json.roles.implement.selected, input.project.defaultModelSelection)
  const text = bridge(input, ['preview', '-', '--t3'])
  assert.match(text, /只读预览/)
  assert.match(text, /主控.*desk.*writer/)
  assert.match(text, /编码.*bench.*writer/)
})

test('T3 省略线程选择可继承，显式清空后不能恢复上次模型', () => {
  const input = snapshot()
  delete input.thread.modelSelection
  assert.deepEqual(JSON.parse(bridge(input)).roles.lead.selected.options, { strict: true })
  input.thread.modelSelection = null
  const output = JSON.parse(bridge(input))
  assert.equal(output.status, 'needs_input')
  assert.equal(output.roles.lead.code, 'CURRENT_THREAD_MISSING')
  assert.equal(output.roles.lead.selected, null)
})

test('缺少项目默认时要求选择，显式 --prompt 可改用当前线程和指定模型', () => {
  const input = snapshot()
  input.selected = input.project.defaultModelSelection
  delete input.project.defaultModelSelection
  const initial = JSON.parse(bridge(input))
  assert.equal(initial.roles.implement.code, 'PROJECT_DEFAULT_MISSING')
  assert.equal(initial.roles.review.selected, null)
  input.prompt = '这次用我选的模型编码'
  const plan = JSON.parse(bridge(input, ['preview', '-', '--t3', '--json',
    '--prompt', '编码沿用当前线程，这次用我选的模型审查']))
  assert.equal(plan.status, 'planned')
  assert.deepEqual(plan.roles.implement.selected, plan.roles.lead.selected)
  assert.deepEqual(plan.roles.review.selected, input.selected)
  assert.equal(plan.roles.review.scope, 'request')
})

test('先应用 --prompt，旧快照中的自由文本不能阻止有效预览', () => {
  const input = { ...snapshot(), prompt: 'PRIVATE-stale-freeform' }
  const result = JSON.parse(bridge(input, ['-', '--t3', '--prompt', '编码沿用当前线程']))
  assert.equal(result.status, 'planned')
  assert.equal(result.roles.implement.origin, 'currentThread')
  assert.deepEqual(result.roles.implement.selected, result.roles.lead.selected)
})

test('T3 模式下拒绝写操作和未知版本，错误流不带宿主内容', () => {
  for (const fields of [{ op: 'policy.set' }, { op: 'attempt.record' }, { v: 2 }]) {
    const error = bridge({ ...snapshot(), ...fields }, ['-', '--t3'], 2)
    assert.equal(JSON.parse(error).error, 'INVALID_PREVIEW')
  }
})

test('宿主限制要求核实时不把原始限制文字写入预览', () => {
  const input = snapshot()
  input.capabilities.providers[1].constraints = ['PRIVATE-host-constraint']
  const output = JSON.parse(bridge(input))
  assert.equal(output.roles.review.code, 'HOST_CONSTRAINT')
  assert.equal(output.roles.review.status, 'needs_input')
  assert.equal(output.roles.review.selected, null)
})

test('T3 项目默认模型不能越过许可范围，摘要授权要求先核实隔离', () => {
  for (const restriction of [{ allowedInstances: ['desk'] }, { access: { bench: 'none' } }]) {
    const text = bridge({ ...snapshot(), ...restriction })
    assert.doesNotMatch(text, /bench/)
    const { roles, status } = JSON.parse(text)
    assert.equal(status, 'blocked')
    assert.equal(roles.implement.code, 'INSTANCE_NOT_ALLOWED')
    assert.equal(roles.implement.selected, null)
  }
  const output = JSON.parse(bridge({ ...snapshot(), access: { bench: 'summary' } }))
  assert.equal(output.roles.review.code, 'ISOLATION_REQUIRED')
  assert.equal(output.roles.review.selected, null)
})
