import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { stagePackage } from '../scripts/install.mjs'
import { compareDeployment } from '../src/deployment.mjs'
import { identify } from '../src/projects.mjs'
import { change, start } from '../src/queue.mjs'
import { openStore } from '../src/store.mjs'

const installer = fileURLToPath(new URL('../scripts/install.mjs', import.meta.url))
const legacy = ['@echo off', 'rem dynamic-dev local CLI', 'setlocal EnableExtensions DisableDelayedExpansion',
  'node --disable-warning=ExperimentalWarning "%~dp0..\\dynamic-dev\\releases\\9a85b2114f22aad7\\src\\cli.mjs" %*',
  'exit /b %errorlevel%', ''].join('\r\n')
const unrelated = 'PRIVATE-existing-user-file'
const forbidden = 'throw new Error("PRIVATE-simulated-payload-must-not-run")\n'
const dbFile = home => path.join(home, 'state.sqlite')
const read = file => readFileSync(file, 'utf8')

function writeNew(file, content) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content, { flag: 'wx' })
}

// Ensure the original v3 file, user data and other CLI are untouched by
// operations on the synthetic T3 installation. No command executes a stub.
function fixture(t, { fresh = false } = {}) {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(parent, 'bot-install-PRIVATE-'))
  const initial = lstatSync(dir, { bigint: true })
  t.after(() => {
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), parent)
    const current = lstatSync(dir, { bigint: true })
    assert.ok(current.isDirectory() && initial.dev === current.dev && initial.ino === current.ino)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })
  const t3 = path.join(dir, '独立 T3')
  const compiled = path.join(dir, '模拟程序')
  const old = path.join(t3, 'dynamic-dev')
  const bot = path.join(t3, 'bot')
  const backup = path.join(bot, 'backup')
  const records = path.join(bot, 'records')
  const program = path.join(bot, 'program')
  const launcher = path.join(t3, 'bin', 'dynamic-dev.cmd')
  const entry = path.join(t3, 'bin', 'bot.cmd')
  const oldCli = path.join(old, 'releases', '9a85b2114f22aad7', 'src', 'cli.mjs')
  const app = path.join(t3, 'bin', 't3.cmd')
  const userData = path.join(t3, 'userdata', 'note.txt')
  writeNew(app, unrelated)
  writeNew(userData, unrelated)
  writeNew(path.join(compiled, 'package.json'), JSON.stringify({ name: 'bot', version: '1.0.0' }))
  writeNew(path.join(compiled, 'src', 'bot.mjs'), forbidden)
  writeNew(path.join(compiled, 'src', 'cli.mjs'), forbidden)
  writeNew(path.join(compiled, 'panel', 'DynamicDevPanel.exe'), 'PRIVATE-not-an-executable')
  const root = path.join(dir, '工作区')
  mkdirSync(root)
  if (!fresh) {
    writeNew(launcher, legacy)
    writeNew(oldCli, forbidden)
    const db = openStore(old)
    try {
      const project = identify(db, { root, identity: 'PRIVATE-project', repository: null }).tag
      const item = start(db, project, 'PRIVATE-owner', { goal: 'PRIVATE-history' }, [root])
      change(db, project, item.owner, item.id, 'finish',
        { result: 'PRIVATE-result', verified: ['PRIVATE-evidence'], stopped: true })
      db.prepare('INSERT INTO managed_trees VALUES (?,?)').run(root, root)
    } finally { db.close() }
  }

  const poison = path.join(dir, 'PRIVATE-no-default')
  const env = { HOME: dir, USERPROFILE: dir, PATH: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
    T3CODE_HOME: poison, DYNAMIC_DEV_HOME: poison, DYNAMIC_DEV_CODEX_DIR: poison, CODEX_HOME: poison }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  function cli(cmd, expected) {
    const failing = expected === 'reject'
    const args = ['--disable-warning=ExperimentalWarning', '--permission', '--allow-fs-read=*',
      '--allow-fs-write=' + dir, installer, cmd, '--t3', t3]
    const child = spawnSync(process.execPath, args, { env, cwd: dir, windowsHide: true, timeout: 12000,
      encoding: 'utf8', input: '' })
    assert.ifError(child.error)
    assert.equal(child.signal, null)
    assert.equal(child.status, failing ? 2 : 0, child.stderr || child.stdout)
    assert.equal(failing ? child.stdout : child.stderr, '')
    const raw = failing ? child.stderr : child.stdout
    assert.doesNotMatch(raw, /PRIVATE-|node:internal|ERR_ACCESS_DENIED|MODULE_NOT_FOUND/)
    const result = JSON.parse(raw)
    if (failing) assert.ok(result.error)
    else {
      assert.equal(result.ok, true)
      assert.equal(result.state, expected)
    }
    assert.equal(existsSync(poison), false)
    assert.equal(read(app), unrelated)
    assert.equal(read(userData), unrelated)
    if (!fresh) assert.equal(read(oldCli), forbidden)
    return result
  }

  const stage = () => stagePackage(t3, compiled)
  function oldOnly() {
    assert.equal(read(launcher), legacy)
    assert.equal(existsSync(entry), false)
  }
  return { dir, t3, compiled, old, records, backup, program, launcher, entry, cli, stage, oldOnly }
}

function update(home, sql) {
  const db = new DatabaseSync(dbFile(home), { timeout: 0 })
  try { db.exec(sql) } finally { db.close() }
}

test('安装 · 准备、切换、状态与无损回退均走隔离目录，恢复原启动器并保留两库', t => {
  const { compiled, old, records, backup, program, launcher, entry, cli, stage, oldOnly } = fixture(t)
  const history = readFileSync(dbFile(old))
  assert.equal(stage().state, 'prepared')
  assert.throws(stage)
  cli('status', 'prepared')
  oldOnly()
  assert.equal(existsSync(dbFile(records)), false)
  assert.equal(existsSync(dbFile(backup)), false)
  for (const file of ['src/cli.mjs', 'src/bot.mjs', 'panel/DynamicDevPanel.exe', 'package.json']) {
    assert.deepEqual(readFileSync(path.join(compiled, file)), readFileSync(path.join(program, file)))
  }
  cli('activate', 'installed')
  cli('status', 'installed')
  cli('activate', 'installed')
  assert.notEqual(read(launcher), legacy)
  assert.match(read(launcher), /bot\\records/iu)
  assert.match(read(entry), /dynamic-dev\.cmd" bot %\*/iu)
  const stats = compareDeployment(old, records)
  assert.equal(stats.counts.requests, 1)
  assert.deepEqual(compareDeployment(backup, records), stats)
  assert.deepEqual(readFileSync(dbFile(old)), history)
  const migrated = readFileSync(dbFile(records))
  cli('rollback', 'rolled_back')
  oldOnly()
  assert.deepEqual(readFileSync(dbFile(old)), history)
  assert.deepEqual(readFileSync(dbFile(records)), migrated)
  assert.equal(compareDeployment(old, records).unfinished, 0)
  assert.deepEqual(compareDeployment(backup, records), stats)
})

test('安装 · 首次安装无旧程序时从空库激活，回退只撤销本次新增入口', t => {
  const { old, records, backup, launcher, entry, cli, stage } = fixture(t, { fresh: true })
  stage()
  cli('status', 'prepared')
  assert.equal(existsSync(launcher), false)
  assert.equal(existsSync(entry), false)
  cli('activate', 'installed')
  assert.equal(compareDeployment(backup, records).counts.requests, 0)
  cli('rollback', 'rolled_back')
  assert.equal(existsSync(launcher), false)
  assert.equal(existsSync(entry), false)
  assert.equal(existsSync(dbFile(old)), false)
  assert.equal(compareDeployment(backup, records).counts.requests, 0)
})

test('安装 · 原版签名不能代替模板核对，拒绝认领用户自行扩展的启动器', t => {
  const { t3, launcher, entry, stage } = fixture(t)
  const customized = legacy.replace('node --disable', 'echo PRIVATE-user-tool\r\nnode --disable')
  writeFileSync(launcher, customized)
  assert.throws(stage)
  assert.equal(read(launcher), customized)
  assert.equal(existsSync(entry), false)
  assert.equal(existsSync(path.join(t3, 'bot')), false)
})

test('安装 · 带原版数据目录默认值的启动器也可升级，无变更回退后可再启用', t => {
  const { launcher, entry, cli, stage } = fixture(t)
  const full = legacy.replace('node --disable',
    'if not defined DYNAMIC_DEV_HOME set "DYNAMIC_DEV_HOME=%~dp0..\\dynamic-dev"\r\nnode --disable')
  writeFileSync(launcher, full)
  stage()
  for (let pass = 0; pass < 2; pass++) {
    cli('activate', 'installed')
    cli('rollback', 'rolled_back')
    assert.equal(read(launcher), full)
    assert.equal(existsSync(entry), false)
  }
})

test('安装 · 旧库与新库仍相同但备份已改变时也拒绝回退', t => {
  for (const changed of ['backup', 'both']) {
    const { old, records, backup, launcher, entry, cli, stage } = fixture(t)
    stage()
    cli('activate', 'installed')
    for (const home of changed === 'backup' ? [backup] : [old, records]) {
      update(home, "UPDATE projects SET overview='PRIVATE-do-not-revert'")
    }
    assert.equal(compareDeployment(old, records).ok, true)
    const paths = [dbFile(old), dbFile(records), dbFile(backup), launcher, entry]
    const before = paths.map(p => readFileSync(p))
    cli('rollback', 'reject')
    assert.deepEqual(paths.map(p => readFileSync(p)), before)
  }
})

test('安装 · 伪装成人设、数据库或授权档案的程序包参数不得污染安装目录', t => {
  const { compiled, t3, stage, oldOnly } = fixture(t)
  for (const name of ['SOUL.md', 'MEMORY.md', 'state.sqlite', '.env', 'session.lock']) {
    const file = path.join(compiled, name)
    writeNew(file, unrelated)
    assert.throws(stage)
    oldOnly()
    assert.equal(read(file), unrelated)
    assert.equal(existsSync(path.join(t3, 'bot')), false)
    assert.ok(!readdirSync(t3).some(n => n.startsWith('.bot-stage-')))
    unlinkSync(file)
  }
})

test('安装 · 其他项目有待办或旧库已被锁定时不切换', t => {
  for (const state of ['waiting', 'queued', 'active', 'locked']) {
    const { old, cli, stage, oldOnly } = fixture(t)
    stage()
    if (state === 'locked') {
      const writer = new DatabaseSync(dbFile(old))
      try {
        writer.exec('BEGIN IMMEDIATE')
        cli('activate', 'reject')
      } finally { writer.close() }
    } else {
      update(old, "UPDATE requests SET state='" + state + "'")
      const before = readFileSync(dbFile(old))
      cli('activate', 'reject')
      assert.deepEqual(readFileSync(dbFile(old)), before)
    }
    oldOnly()
  }
})

test('安装 · 任一库出现新增或更改的用户记录都不允许静默回退', t => {
  for (const side of ['old', 'records', 'bot-task']) {
    const { old, records, launcher, entry, cli, stage } = fixture(t)
    stage()
    cli('activate', 'installed')
    if (side === 'bot-task') {
      update(records, "INSERT INTO bot_requests SELECT id,'u','r','[]','[]','now' FROM requests")
    } else {
      update(side === 'old' ? old : records, "UPDATE projects SET overview='PRIVATE-new-note'")
    }
    const paths = [dbFile(old), dbFile(records), launcher, entry]
    const before = paths.map(p => readFileSync(p))
    cli('rollback', 'reject')
    assert.deepEqual(paths.map(p => readFileSync(p)), before)
  }
})

test('安装 · 准备后出现同名启动器、被改动的程序或已有记录时保留原件', t => {
  for (const item of ['bot', 'legacy', 'program', 'records']) {
    const { records, launcher, entry, program, cli, stage } = fixture(t)
    stage()
    const file = { bot: entry, legacy: launcher, program: path.join(program, 'src', 'bot.mjs'),
      records: dbFile(records) }[item]
    if (item === 'legacy' || item === 'program') writeFileSync(file, unrelated)
    else writeNew(file, unrelated)
    cli('activate', 'reject')
    assert.equal(read(file), unrelated)
    if (item !== 'legacy') assert.equal(read(launcher), legacy)
    if (item !== 'bot') assert.equal(existsSync(entry), false)
  }
})

test('安装 · 回退时若启动器被其他程序替换，两个入口都不改动', t => {
  for (const changed of ['entry', 'launcher']) {
    const { launcher, entry, cli, stage } = fixture(t)
    stage()
    cli('activate', 'installed')
    writeFileSync(changed === 'entry' ? entry : launcher, unrelated)
    const before = [read(launcher), read(entry)]
    cli('rollback', 'reject')
    assert.deepEqual([read(launcher), read(entry)], before)
  }
})

test('安装 · 拒绝链接替换及入口硬链接，未覆盖指向的外部内容', t => {
  const { dir, launcher, program, entry, cli, stage, oldOnly } = fixture(t)
  stage()
  const alias = path.join(dir, 'PRIVATE-alias')
  linkSync(launcher, alias)
  try {
    cli('activate', 'reject')
    assert.equal(read(alias), legacy)
    oldOnly()
  } finally { unlinkSync(alias) }
  const outside = path.join(dir, 'PRIVATE-external')
  const panel = path.join(program, 'panel')
  const foreign = path.join(outside, 'DynamicDevPanel.exe')
  renameSync(panel, outside)
  symlinkSync(outside, panel, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    cli('activate', 'reject')
    oldOnly()
    assert.deepEqual(readdirSync(outside), ['DynamicDevPanel.exe'])
    assert.equal(read(foreign), 'PRIVATE-not-an-executable')
    assert.equal(existsSync(entry), false)
  } finally { unlinkSync(panel) }
})
