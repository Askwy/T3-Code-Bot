import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openStore } from '../src/store.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { installTaskSchema, openTaskHome } from '../src/task-store.mjs'

const source = fileURLToPath(new URL('../', import.meta.url))
const guard = `
  import { registerHooks } from 'node:module'
  if (process.env.TEST_VERSION) Object.defineProperty(process.versions, 'node', { value: process.env.TEST_VERSION })
  const deny = () => process.exit(97)
  globalThis.fetch = globalThis.WebSocket = globalThis.EventSource = deny
  registerHooks({ resolve(name, ctx, next) {
    if (/^(?:node:)?(?:net|tls|dns|dgram|https?|http2)(?:\\/|$)/.test(name)) deny()
    if (name === 'node:sqlite' && process.env.BLOCK_SQLITE) throw new Error('PRIVATE-故障')
    return next(name, ctx)
  } })
`

function fixture(t) {
  const temp = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(temp, 'PRIVATE-doctor-'))
  const initial = lstatSync(dir, { bigint: true })
  t.after(() => {
    const current = lstatSync(dir, { bigint: true })
    assert.ok(current.isDirectory() && !current.isSymbolicLink())
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), temp)
    assert.equal(current.dev, initial.dev)
    assert.equal(current.ino, initial.ino)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })
  const home = path.join(dir, 'PRIVATE-任务库')
  const bin = path.join(dir, 'PRIVATE-bin')
  const base = path.join(dir, 'PRIVATE-default')
  mkdirSync(bin)
  const env = { PATH: bin, HOME: dir, USERPROFILE: dir, T3CODE_HOME: dir,
    T3CODE_THREAD_ID: 'PRIVATE-thread', DYNAMIC_DEV_HOME: base, TEMP: dir, TMP: dir, TMPDIR: dir }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  function invoke(args, { root = source, status = 0, usage = false, vars } = {}) {
    // No filesystem writes, child processes, or network. In particular,
    // a PATH hit must never launch even a dummy t3 executable.
    const run = spawnSync(process.execPath, ['--permission', '--disable-warning=ExperimentalWarning',
      '--allow-fs-read=' + root, '--allow-fs-read=' + dir,
      '--import', 'data:text/javascript,' + encodeURIComponent(guard), path.join(root, 'src', 'cli.mjs'),
      'bot', 'doctor', ...args], {
      cwd: dir, encoding: 'utf8', timeout: 15000, windowsHide: true, env: { ...env, ...vars },
    })
    assert.ifError(run.error)
    assert.equal(run.signal, null)
    assert.doesNotMatch(run.stdout + run.stderr, /PRIVATE-|[A-Za-z]:[\\/]|node:internal|Error:|https?:\/\//)
    assert.equal(run.status, status, run.stderr || run.stdout)
    assert.equal(usage ? run.stdout : run.stderr, '')
    assert.equal(existsSync(base), false)
    const output = usage ? run.stderr : run.stdout
    if (!args.includes('--json')) return output
    const result = JSON.parse(output)
    assert.equal(result.ok, status === 0)
    const items = Object.fromEntries(result.checks.map(c => [c.id, c]))
    assert.equal(Object.keys(items).length, result.checks.length)
    for (const c of result.checks) {
      assert.ok(['ok', 'warning', 'error'].includes(c.status))
      assert.ok(c.message)
    }
    return { ...result, items }
  }
  return { dir, bin, home, invoke }
}

function packageCopy(dir) {
  const root = path.join(dir, 'PRIVATE-copy')
  mkdirSync(root)
  copyFileSync(path.join(source, 'package.json'), path.join(root, 'package.json'))
  for (const name of ['src', 'examples', 'panel']) {
    mkdirSync(path.join(root, name))
    const files = name === 'src' ? readdirSync(path.join(source, name)).filter(f => f.endsWith('.mjs'))
      : name === 'panel' ? ['view.html'] : ['demo.json', 'structured.json', 'incompatible.json', 'host-fixture.json']
    for (const file of files) copyFileSync(path.join(source, name, file), path.join(root, name, file))
  }
  return root
}

function snapshot(home) {
  return readdirSync(home).sort().map(name => [name, readFileSync(path.join(home, name))])
}

test('doctor 在无 T3 的源码包离线检查预览，不查询默认库或暴露路径和账户', t => {
  const { invoke, dir } = fixture(t)
  const root = packageCopy(dir)
  const result = invoke(['--json'], { root })
  for (const key of ['node', 'sqlite', 'package', 'preview', 'desktop']) assert.equal(result.items[key].status, 'ok')
  assert.match(result.items.desktop.message, /源码/)
  assert.equal(result.items.t3.status, 'warning')
  assert.equal(result.items.taskHome, undefined)
  assert.match(invoke([], { root }), /提示.*T3.*离线/)
  assert.match(invoke(['-h']), /--home.*任务库/)
  assert.match(invoke(['--help', '--json']).help, /--json/)
})

test('doctor 能发现延迟加载的宿主核心模块丢失', t => {
  const { invoke, dir } = fixture(t)
  const root = packageCopy(dir)
  unlinkSync(path.join(root, 'src', 'host.mjs'))
  const result = invoke(['--json'], { status: 2, root })
  assert.equal(result.items.package.status, 'error')
  assert.equal(result.items.preview.status, 'ok')
})

test('doctor 检查发行清单、部署模块，不执行升级代码', t => {
  const { invoke, dir } = fixture(t)
  const root = packageCopy(dir)
  unlinkSync(path.join(root, 'package.json'))
  assert.equal(invoke(['--json'], { status: 2, root }).items.package.status, 'error')
  copyFileSync(path.join(source, 'package.json'), path.join(root, 'package.json'))
  unlinkSync(path.join(root, 'src', 'deployment.mjs'))
  assert.equal(invoke(['--json'], { status: 2, root }).items.package.status, 'error')
})

test('doctor 不执行 PATH 或显式指定的 T3，不把发现入口显示为已登录', t => {
  const { invoke, bin } = fixture(t)
  const name = path.join(bin, process.platform === 'win32' ? 't3.cmd' : 't3')
  writeFileSync(name, 'PRIVATE-LAUNCHER', { mode: 0o700 })
  for (const vars of [{}, { PATH: '', T3CODE_CLI_PATH: name }]) {
    const result = invoke(['--json'], { vars })
    assert.equal(result.items.t3.status, 'ok')
    assert.match(result.items.t3.message, /未检查登录/)
  }
  assert.equal(invoke(['--json'], { vars: { T3CODE_CLI_PATH: name + '.missing' } }).items.t3.status, 'warning')
})

test('doctor 区分最低要求与旧版本，完整的桌面文件不会触发应用启动', t => {
  const { dir, invoke } = fixture(t)
  const root = packageCopy(dir)
  for (const name of ['DynamicDevPanel.exe', 'WebView2Loader.dll', 'Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.WinForms.dll', 'LICENSE.txt', 'NOTICE.txt']) {
    writeFileSync(path.join(root, 'panel', name), 'PRIVATE-placeholder')
  }
  const old = invoke(['--json'], { root, status: 2, vars: { TEST_VERSION: '24.1.9' } })
  assert.equal(old.items.node.status, 'error')
  const current = invoke(['--json'], { root, vars: { TEST_VERSION: '24.2.0' } })
  assert.equal(current.items.node.status, 'ok')
  assert.equal(current.items.desktop.status, process.platform === 'win32' ? 'ok' : 'warning')
})

test('doctor 桌面组件缺失只提示，核心文件、演示或 SQLite 不可用则失败且隐藏底层报错', t => {
  const { dir, invoke } = fixture(t)
  const root = packageCopy(dir)
  writeFileSync(path.join(root, 'panel', 'DynamicDevPanel.exe'), 'PRIVATE-placeholder')
  assert.equal(invoke(['--json'], { root }).items.desktop.status, 'warning')
  const opts = { root, status: 2 }
  const sqlite = invoke(['--json'], { ...opts, vars: { BLOCK_SQLITE: 'yes' } })
  assert.equal(sqlite.items.sqlite.status, 'error')
  assert.equal(sqlite.items.preview.status, 'ok')
  writeFileSync(path.join(root, 'examples', 'demo.json'), 'PRIVATE-invalid')
  assert.equal(invoke(['--json'], opts).items.preview.status, 'error')
  unlinkSync(path.join(root, 'src', 'host-cli.mjs'))
  assert.equal(invoke(['--json'], opts).items.package.status, 'error')
  unlinkSync(path.join(root, 'src', 'preview.mjs'))
  assert.equal(invoke(['--json'], opts).items.preview.status, 'error')
})

test('doctor 只在明确传入时检查 v4 任务库，不生成旁文件，不修改在线 WAL', async t => {
  const { home, invoke } = fixture(t)
  await prepareTaskHome(home, { install: installTaskSchema })
  const verify = () => {
    const before = snapshot(home)
    assert.equal(invoke(['--json', '--home', home]).items.taskHome.status, 'ok')
    const vars = { BOT_INSTALL_HOME: home }
    assert.equal(invoke(['--json'], { vars }).items.taskHome, undefined)
    assert.equal(invoke(['--installed', '--json'], { vars }).items.taskHome.status, 'ok')
    assert.deepEqual(snapshot(home), before)
  }
  verify()
  const db = openTaskHome(home)
  try {
    db.exec("INSERT INTO projects(tag,root,created) VALUES('PRIVATE-tag','PRIVATE-root','today')")
    assert.ok(existsSync(path.join(home, 'state.sqlite-wal')))
    verify()
  } finally { db.close() }
})

test('doctor 仅接受安装器提供的绝对目录，缺失、不安全和旧库均不创建或迁移', async t => {
  const { home, dir, invoke } = fixture(t)
  const reject = vars => {
    const bad = invoke(['--installed', '--json'], { status: 2, vars })
    assert.equal(bad.items.taskHome.status, 'error')
  }
  reject({})
  reject({ BOT_INSTALL_HOME: home })
  assert.equal(existsSync(home), false)
  await prepareTaskHome(home, { install: installTaskSchema })
  const before = snapshot(home)
  reject({ BOT_INSTALL_HOME: path.relative(dir, home), DYNAMIC_DEV_HOME: home })
  reject({ BOT_INSTALL_HOME: ' ' + home })
  reject({ BOT_INSTALL_HOME: '' })
  if (process.platform === 'win32') reject({ BOT_INSTALL_HOME: home.slice(2) })
  assert.deepEqual(snapshot(home), before)
  const old = path.join(dir, 'PRIVATE-legacy')
  openStore(old).close()
  const legacy = snapshot(old)
  reject({ BOT_INSTALL_HOME: old })
  assert.deepEqual(snapshot(old), legacy)
})

test('doctor 拒绝缺失、错误或旧库，既不创建目录也不迁移数据库', t => {
  const { home, dir, invoke } = fixture(t)
  const reject = () => {
    const result = invoke(['--home', home, '--json'], { status: 2 })
    assert.equal(result.items.taskHome.status, 'error')
    assert.match(result.items.taskHome.message, /未初始化或迁移/)
  }
  reject()
  assert.deepEqual(readdirSync(dir), ['PRIVATE-bin'])
  openStore(home).close()
  const legacy = snapshot(home)
  reject()
  assert.deepEqual(snapshot(home), legacy)
  writeFileSync(path.join(home, 'state.sqlite'), 'PRIVATE-无效内容')
  const damaged = snapshot(home)
  reject()
  assert.deepEqual(snapshot(home), damaged)
})

test('doctor 不信任版本号，拒绝结构不完整和含异常日志的版本 4 库', async t => {
  const { home, invoke } = fixture(t)
  await prepareTaskHome(home, { install: installTaskSchema })
  const reject = message => {
    const before = snapshot(home)
    const result = invoke(['--home', home, '--json'], { status: 2 })
    assert.match(result.items.taskHome.message, message)
    assert.deepEqual(snapshot(home), before)
  }
  const journal = path.join(home, 'state.sqlite-journal')
  writeFileSync(journal, 'PRIVATE-模拟未核实写入')
  reject(/日志不安全/)
  unlinkSync(journal)
  const db = openTaskHome(home)
  try { db.exec('DROP TABLE bot_operations') } finally { db.close() }
  reject(/无法核实任务库结构/)
})

test('doctor 拒绝重复选项、空目录和多余参数，不回显无效输入', t => {
  const { invoke } = fixture(t)
  for (const args of [['--home'], ['--home', ' '], ['--home', 'PRIVATE-a', '--home', 'PRIVATE-b'],
    ['--installed', '--home', 'PRIVATE-a'], ['--home=PRIVATE-a', '--installed'], ['--installed', '--installed'],
    ['--json'], ['--PRIVATE-secret'], ['PRIVATE-value']]) {
    const bad = invoke(['--json', ...args], { status: 2, usage: true })
    assert.equal(bad.error, 'INVALID_ARGUMENT')
    assert.equal(bad.items.arguments.status, 'error')
  }
})
