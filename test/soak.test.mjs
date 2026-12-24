import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const script = fileURLToPath(new URL('../scripts/soak.mjs', import.meta.url))
const guard = `
  import fs from 'node:fs'
  import os from 'node:os'
  import { registerHooks, syncBuiltinESMExports } from 'node:module'
  const deny = () => process.exit(97)
  os.userInfo = os.homedir = deny
  globalThis.fetch = globalThis.WebSocket = globalThis.EventSource = deny
  registerHooks({ resolve(specifier, context, next) {
    if (/^(?:node:)?(?:net|dns|tls|dgram|https?|http2)(?:\\/|$)/.test(specifier)) deny()
    return next(specifier, context)
  } })
  const write = fs.writeFileSync
  fs.writeFileSync = (name, ...args) => {
    if (process.env.FAIL_SAMPLE && String(name).endsWith('sample.txt')) {
      throw Object.assign(new Error('PRIVATE-FAILURE'), { code: 'EACCES' })
    }
    return write(name, ...args)
  }
  syncBuiltinESMExports()
`

function fixture(t) {
  const parent = realpathSync.native(tmpdir())
  const base = mkdtempSync(path.join(parent, 'PRIVATE-soak-'))
  const original = lstatSync(base, { bigint: true })
  t.after(() => {
    assert.equal(path.dirname(base), parent)
    assert.equal(realpathSync.native(base), base)
    const now = lstatSync(base, { bigint: true })
    assert.ok(now.isDirectory() && !now.isSymbolicLink() && original.dev === now.dev && original.ino === now.ino)
    rmSync(base, { recursive: true, maxRetries: 3 })
  })
  const dir = path.join(base, '隔离 测试')
  function invoke(args, status = 0, failSample = false) {
    const env = { HOME: base, USERPROFILE: base, TEMP: base, TMP: base, TMPDIR: base, PATH: base,
      T3CODE_HOME: path.join(base, 'PRIVATE-host'), T3CODE_THREAD_ID: 'PRIVATE-thread',
      DYNAMIC_DEV_HOME: path.join(base, 'PRIVATE-default'), DYNAMIC_DEV_CODEX_DIR: path.join(base, 'PRIVATE-codex') }
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
    if (failSample) env.FAIL_SAMPLE = '1'
    const child = spawnSync(process.execPath, ['--permission', '--disable-warning=ExperimentalWarning',
      '--allow-fs-read=*', '--allow-fs-write=' + base, '--import', 'data:text/javascript,' + encodeURIComponent(guard),
      script, ...args], { cwd: base, env, windowsHide: true, timeout: 30000, encoding: 'utf8' })
    assert.ifError(child.error)
    assert.equal(child.signal, null)
    assert.equal(child.status, status, child.stderr || child.stdout)
    assert.doesNotMatch(child.stdout + child.stderr, /PRIVATE-|隔离 测试|当前轮次|thread-a|project-a/)
    for (const key of ['T3CODE_HOME', 'DYNAMIC_DEV_HOME', 'DYNAMIC_DEV_CODEX_DIR']) assert.ok(!existsSync(env[key]))
    if (args[0] === '--help') return child.stdout
    assert.equal(status === 2 ? child.stdout : child.stderr, '')
    const report = JSON.parse(status === 2 ? child.stderr : child.stdout)
    if (status !== 2) {
      for (const file of ['progress.json', 'result.json']) {
        assert.deepEqual(JSON.parse(readFileSync(path.join(dir, file), 'utf8')), report)
        assert.ok(!existsSync(path.join(dir, file + '.tmp')))
      }
    }
    return report
  }
  return { base, dir, invoke }
}

test('长时验证 · 快速模式覆盖真实数据库读写、重开、角色记忆和模拟失联恢复', t => {
  const { dir, invoke } = fixture(t)
  const n = 22
  const result = invoke(['--dir', dir, '--cycles', String(n)])
  assert.equal(result.status, 'passed')
  assert.equal(result.phase, 'complete')
  assert.equal(result.errors, 0)
  assert.equal(result.cycles, n)
  assert.ok(result.offline && result.simulatedHost)
  assert.deepEqual(result.checks, {
    roleWrites: n, roleReads: n, preferenceWrites: n, scopeChecks: n, taskWrites: n, replayChecks: n,
    databaseReopens: 3, panelReads: n, simulatedDisconnects: n, recoveries: n, integrityChecks: 1,
  })
  for (const data of Object.values(result.memoryBytes)) {
    assert.ok(data.start > 0 && data.peak >= data.start && data.peak >= data.current)
    assert.equal(data.delta, data.current - data.start)
  }
  const db = new DatabaseSync(path.join(dir, 'tasks', 'state.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4)
    assert.deepEqual(db.prepare('SELECT state FROM requests').all().map(row => row.state), ['cancelled'])
    assert.equal(db.prepare('SELECT count(*) n FROM bot_operations').get().n, n + 2)
  } finally { db.close() }
})

test('长时验证 · 指定秒数使用真实单调计时，不用面板的模拟时钟抵扣', t => {
  const { dir, invoke } = fixture(t)
  const start = performance.now()
  const result = invoke(['--dir', dir, '--seconds', '1', '--interval-ms', '250'])
  assert.ok(performance.now() - start >= 1000)
  assert.ok(result.elapsedMs >= 1000 && result.cycles >= 1)
  assert.equal(result.wallMs, Date.parse(result.checkedAt) - Date.parse(result.startedAt))
  assert.equal(result.status, 'passed')
  assert.equal(result.checks.recoveries, result.cycles)
})

test('长时验证 · 参数冲突或无效时不创建目录，拒绝覆盖原目录和文件', t => {
  const { dir, invoke } = fixture(t)
  assert.match(invoke(['--help']), /--seconds.*--cycles/)
  for (const args of [[], ['--seconds', '0'], ['--cycles', ''], ['--cycles', '1', '--seconds', '1'],
    ['--cycles', '1', '--cycles', '2'], ['--cycles', '2', '--interval-ms', '0']]) {
    const report = invoke(['--dir', dir, ...args], 2)
    assert.equal(report.errors, 1)
    assert.equal(report.status, 'failed')
    assert.ok(!existsSync(dir))
  }
  mkdirSync(dir)
  assert.equal(invoke(['--dir', dir, '--cycles', '1'], 2).error, 'EEXIST')
  assert.deepEqual(readdirSync(dir), [])
  const marker = path.join(dir, 'progress.json')
  writeFileSync(marker, 'keep')
  invoke(['--dir', dir, '--cycles', '1'], 2)
  assert.equal(readFileSync(marker, 'utf8'), 'keep')
  assert.deepEqual(readdirSync(dir), ['progress.json'])
})

test('长时验证 · 目录链接不得把样本落到其他位置', t => {
  const { base, dir, invoke } = fixture(t)
  const link = path.join(base, 'link')
  mkdirSync(dir)
  symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    invoke(['--dir', path.join(link, 'blocked'), '--cycles', '1'], 2)
    assert.deepEqual(readdirSync(dir), [])
  } finally { unlinkSync(link) }
})

test('长时验证 · 样本写入失败保留失败报告，非零退出且不回显底层异常', t => {
  const { dir, invoke } = fixture(t)
  const report = invoke(['--dir', dir, '--cycles', '1'], 1, true)
  assert.equal(report.phase, 'setup')
  assert.equal(report.status, 'failed')
  assert.equal(report.error, 'EACCES')
  assert.equal(report.errors, 1)
  assert.equal(report.cycles, 0)
})
