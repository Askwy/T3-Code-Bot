import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { installTaskSchema } from '../src/task-store.mjs'

const source = fileURLToPath(new URL('../', import.meta.url))
const guard = `
  import children from 'node:child_process'
  import { registerHooks, syncBuiltinESMExports } from 'node:module'
  const deny = () => process.exit(97)
  globalThis.fetch = globalThis.WebSocket = globalThis.EventSource = deny
  registerHooks({ resolve(name, ctx, next) {
    if (/^(node:)?(net|tls|dns|dgram|https?|http2)(\\/|$)/u.test(name)) deny()
    return next(name, ctx)
  } })
  children.spawnSync = name => name === 'git' ? { status: 1 } : deny()
  children.spawn = children.execFile = deny
  syncBuiltinESMExports()
`

function fixture(t) {
  const base = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(base, 'PRIVATE-installed-'))
  const original = lstatSync(dir, { bigint: true })
  t.after(() => {
    const check = lstatSync(dir, { bigint: true })
    assert.ok(check.isDirectory() && !check.isSymbolicLink() && check.ino === original.ino && check.dev === original.dev)
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), base)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })
  const home = path.join(dir, 'PRIVATE-正式库')
  const project = path.join(dir, '测试 工程')
  mkdirSync(project)
  const old = path.join(dir, 'PRIVATE-unused')
  const env = { PATH: dir, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
    T3CODE_HOME: old, DYNAMIC_DEV_HOME: old, T3CODE_CLI_PATH: old }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot

  function call(args, { root = source, vars = {}, error, input, write = false } = {}) {
    const flags = ['--permission', '--disable-warning=ExperimentalWarning',
      '--allow-fs-read=' + root, '--allow-fs-read=' + dir, '--import', 'data:text/javascript,' + encodeURIComponent(guard)]
    if (write) flags.push('--allow-fs-write=' + home)
    const result = spawnSync(process.execPath, [...flags, path.join(root, 'src', 'cli.mjs'), 'bot', ...args], {
      cwd: project, env: { ...env, ...vars }, windowsHide: true,
      encoding: 'utf8', input: JSON.stringify(input), timeout: 15000,
    })
    assert.ifError(result.error)
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE-|node:internal|ERR_ACCESS_DENIED|https?:\/\//u)
    assert.equal(result.status, error ? 2 : 0, result.stderr || result.stdout)
    assert.equal(error ? result.stdout : result.stderr, '')
    assert.ok(!existsSync(old))
    const body = (error ? result.stderr : result.stdout).trimEnd()
    if (!args.includes('--json') && !input && !error) return body
    const reply = JSON.parse(body)
    if (error) assert.equal(reply.error, error, body)
    return reply
  }
  return { dir, project, home, call }
}

function versionPackage(dir) {
  const root = path.join(dir, 'PRIVATE-package')
  mkdirSync(path.join(root, 'src'), { recursive: true })
  for (const name of ['cli.mjs', 'bot.mjs']) copyFileSync(path.join(source, 'src', name), path.join(root, 'src', name))
  return { root, file: path.join(root, 'package.json') }
}

test('版本号固定从程序根清单读取，支持短命令和 JSON，不加载任务及模型模块', t => {
  const { call, dir, project } = fixture(t)
  const { root, file } = versionPackage(dir)
  writeFileSync(path.join(project, 'package.json'), '{"name":"bot","version":"9.9.9"}')
  const pkg = { name: 'bot', version: '1.2.3-rc.1+build.5' }
  writeFileSync(file, JSON.stringify({ ...pkg, description: 'PRIVATE-description' }))
  assert.equal(call(['--version'], { root }), 'bot ' + pkg.version)
  assert.equal(call(['-v'], { root }), 'bot ' + pkg.version)
  assert.deepEqual(call(['--json', '--version'], { root }), pkg)
  assert.deepEqual(call(['-v', '--json'], { root }), pkg)
  call(['-v', '--version', '--json'], { root, error: 'INVALID_ARGUMENT' })
  call(['--version', 'PRIVATE-unknown', '--json'], { root, error: 'INVALID_ARGUMENT' })
})

test('版本清单缺失、损坏、超长或为链接会拒绝且不回显内容', t => {
  const { call, dir } = fixture(t)
  const { root, file } = versionPackage(dir)
  const reject = () => call(['--version', '--json'], { root, error: 'VERSION_UNAVAILABLE' })
  reject()
  for (const contents of ['PRIVATE-invalid', '{"name":"PRIVATE-test","version":"1.0.0"}',
    '{"name":"bot","version":"PRIVATE-info"}', '{"name":"bot","version":"1.0.0\\nPRIVATE-info"}',
    ' '.repeat(2 * 1024 * 1024) + '{"name":"bot","version":"1.0.0"}']) {
    writeFileSync(file, contents)
    reject()
  }
  unlinkSync(file)
  const other = path.join(dir, 'PRIVATE-file')
  writeFileSync(other, '{"name":"bot","version":"1.0.0"}')
  linkSync(other, file)
  reject()
})

test('明确使用 --installed 时只读查询与显式路径结果相同，分隔符后的文字仍是查询', async t => {
  const { call, home, project } = fixture(t)
  await prepareTaskHome(home, { install: installTaskSchema })
  writeFileSync(path.join(project, 'note.txt'), 'synthetic')
  const request = { v: 1, op: 'request.start', operationId: 'sample', input: {
    goal: '核对安装入口', paths: ['note.txt'], criteria: ['能读取状态'],
  } }
  const { requestId } = call(['task', '-', '--home', home, '--actor', 'local'], { input: request, write: true })
  const vars = { BOT_INSTALL_HOME: home }
  const file = path.join(home, 'state.sqlite')
  const before = readFileSync(file)
  for (const op of [['list'], ['status', requestId], ['check', requestId]]) {
    const args = ['--actor', 'local', '--json']
    const normal = call(['task', ...op, '--home', home, ...args])
    assert.deepEqual(call(['task', ...op, '--installed', ...args], { vars }), normal)
  }
  const panel = call(['panel', '--installed', '--json'], { vars })
  assert.equal(panel.tasks[0].id, requestId)
  assert.equal(call(['find', '--installed', '查询', '--json'], { vars }).demo, false)
  assert.equal(call(['find', '--home', home, '--json', '--', '--installed']).demo, false)
  assert.equal(call(['task', '--installed', 'list', '--actor', 'local', '--json'], { vars }).tasks.length, 1)
  assert.deepEqual(readFileSync(file), before)
})

test('禁止安装库隐式载入、无安装绑定回落、写命令和示例借用正式库', async t => {
  const { call, home, dir } = fixture(t)
  await prepareTaskHome(home, { install: installTaskSchema })
  const vars = { BOT_INSTALL_HOME: home }
  const before = readdirSync(home).map(name => [name, readFileSync(path.join(home, name))])
  call(['task', 'list', '--json'], { vars, error: 'HOME_REQUIRED' })
  call(['panel', '--json'], { vars, error: 'HOME_REQUIRED' })
  call(['find', '存档', '--json'], { vars, error: 'HOME_REQUIRED' })
  for (const args of [['task', 'list'], ['panel'], ['find', '存档']]) {
    call([...args, '--installed', '--json'], { error: 'INSTALL_HOME_REQUIRED' })
    call([...args, '--installed', '--json'], { vars: { BOT_INSTALL_HOME: '../' + path.basename(home) },
      error: 'INSTALL_HOME_REQUIRED' })
    call([...args, '--home', dir, '--installed', '--json'], { vars, error: 'INVALID_ARGUMENT' })
    call([...args, '--installed', '--installed', '--json'], { vars, error: 'INVALID_ARGUMENT' })
  }
  for (const args of [['task', '-'], ['task', '--actor', 'list', '-'], ['task', 'init'],
    ['task', 'migrate', '--from', dir], ['task', 'demo'], ['panel', 'demo'], ['find', '--demo', '文字'],
    ['host', 'recover', 'fake', '--home', home]]) {
    call([...args, '--installed', '--json'], { vars, error: 'INVALID_ARGUMENT' })
  }
  assert.deepEqual(readdirSync(home).map(name => [name, readFileSync(path.join(home, name))]), before)
})
