import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const root = new URL('../', import.meta.url)

test('发布清单仅包含四个指定的离线样例，并包含各阶段的协议声明与指南', () => {
  const installer = readFileSync(new URL('Install-DynamicDev.ps1', root), 'utf8')
  const manifest = installer.match(/^\$files\s*=\s*@\(([^)]*)\)/m)
  assert.ok(manifest, '找不到静态发布清单')
  const files = [...manifest[1].matchAll(/'([^']+)'/g)].map(item => item[1])
  const samples = files.filter(file => file.startsWith('examples/'))
  assert.deepEqual(samples.sort(), [
    'examples/demo.json', 'examples/host-fixture.json', 'examples/incompatible.json', 'examples/structured.json',
  ])
  for (const path of ['docs/dynamic-dev/GUIDE.md', 'docs/dynamic-dev/TASKS.md', 'docs/dynamic-dev/HOST.md',
    'src/contracts.d.ts', 'src/task-contracts.d.ts', 'src/host-contracts.d.ts']) {
    assert.ok(files.includes(path), path)
  }
  for (const path of samples) {
    const sample = JSON.parse(readFileSync(new URL(path, root), 'utf8'))
    if (path === 'examples/host-fixture.json') {
      assert.equal(sample.policy.v, 1)
      assert.equal(sample.snapshot.environmentId, 'demo')
      assert.equal(sample.destination.project.workspaceRoot, '.')
      assert.equal(sample.final.taskId, sample.receipt.taskId)
      continue
    }
    assert.equal(sample.op, 'policy.resolve')
    assert.equal(sample.v, 1)
  }
})

test('打包宿主演练只读取发行目录，使用内存和模拟回执，不发起操作', () => {
  const installer = readFileSync(new URL('Install-DynamicDev.ps1', root), 'utf8')
  const preview = installer.indexOf('$cli bot demo --json')
  const journal = installer.indexOf('$cli bot task demo --json')
  const selfCheck = installer.indexOf('$cli bot host demo --json')
  assert.ok(preview > 0 && preview < journal && journal < selfCheck)
  assert.ok(selfCheck < installer.indexOf('$launcher ='))
  const guard = [
    "import { registerHooks } from 'node:module'",
    "const deny = () => process.exit(97)",
    "globalThis.fetch = globalThis.WebSocket = globalThis.EventSource = deny",
    "const external = new Set(['net', 'tls', 'dns', 'dgram', 'http', 'https', 'http2'])",
    "registerHooks({ resolve(name, ctx, next) {",
    "  if (external.has(name.replace(/^node:/, '').split('/')[0])) deny()",
    "  return next(name, ctx)",
    "}})",
  ].join('\n')
  const result = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=.', '--disable-warning=ExperimentalWarning',
    '--import', 'data:text/javascript,' + encodeURIComponent(guard),
    'src/cli.mjs', 'bot', 'host', 'demo', '--json',
  ], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 5000,
    env: { SystemRoot: process.env.SystemRoot, DYNAMIC_DEV_HOME: 'examples/demo.json' },
  })
  assert.ifError(result.error)
  assert.notEqual(result.status, 97, '宿主演练尝试访问网络')
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const demo = JSON.parse(result.stdout)
  assert.equal(demo.storage, 'memory')
  assert.equal(demo.example, true)
  assert.equal(demo.simulatedReceipts, true)
  assert.equal(demo.executed, false)
  assert.equal(demo.state, 'completed')
  assert.equal(demo.duplicateDispatch, false)
  assert.equal(demo.recoveryDispatch, false)
  assert.ok(!Object.hasOwn(demo, 'action'))
})

test('发布自检仅需读取源模块和 demo.json，无需可用的数据目录或当前项目', () => {
  const result = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=src', '--allow-fs-read=examples/demo.json',
    'src/cli.mjs', 'bot', 'demo', '--json',
  ], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 5000,
    env: { SystemRoot: process.env.SystemRoot, DYNAMIC_DEV_HOME: 'examples/demo.json' },
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const resultJson = JSON.parse(result.stdout)
  assert.equal(resultJson.preview, true)
  assert.equal(resultJson.executed, false)
  assert.equal(resultJson.status, 'planned')
})
