#!/usr/bin/env node
// Per-user installation. The program is staged offline. Only a verified
// change of launcher selects a different database for future processes.
import { createHash, randomUUID } from 'node:crypto'
import { constants, copyFileSync, fsyncSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { backup, DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { tmpdir } from 'node:os'
import { compareDeployment, withVerifiedCutover } from '../src/deployment.mjs'
import { installTaskSchema, probeTaskHome, taskHomePath, taskPathStat } from '../src/task-store.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { openStore } from '../src/store.mjs'
import { contains } from '../src/workspace.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const message = {
  DEPLOYMENT_ACTIVE: '仍有未结需求，请先停止写入并处理所有正在运行、等待或排队的任务。',
  INVALID_INSTALL_ARGS: '使用 node scripts/install.mjs prepare|activate|install|status|rollback --t3 目录。',
  INSTALL_UNSAFE: '请使用已存在的本机 T3 目录，避开链接和特殊路径。',
  INSTALL_CONFLICT: '目录或启动器已有其他内容，请保留原文件，核实版本后继续。',
  INSTALL_INVALID: '无法核验程序、备份或入口，请停止切换并保留现场。',
  INSTALL_BUILD_FAILED: '隔离构建未通过。请检查 Windows x64、PowerShell 7、编译器和 WebView2 开发包。',
  INSTALL_NOT_READY: '请先准备安装程序。已回退的安装会保留两库，核对后再决定是否切换。',
  INSTALL_IO: '无法完成本机安装。保留现有文件并核对命令入口、权限和磁盘空间。',
}
function requireThat(ok, code = 'INSTALL_INVALID') {
  if (!ok) throw Object.assign(new Error(message[code]), { code })
}
const sha = content => createHash('sha256').update(content).digest('hex')
const join = path.join
const file = name => taskPathStat(name, { file: true })
function directory(name, optional = false) {
  const parent = path.dirname(name)
  if (parent !== name) directory(parent)
  const info = taskPathStat(name)
  requireThat(info?.isDirectory() || (!info && optional), 'INSTALL_UNSAFE')
  return info
}
function homePath(value) {
  const home = taskHomePath(value)
  requireThat(home, 'INSTALL_UNSAFE')
  directory(home)
  return home
}
function layout(value) {
  const t3 = homePath(value)
  const base = join(t3, 'bot'), bin = join(t3, 'bin'), original = join(t3, 'dynamic-dev')
  for (const folder of [base, bin, original]) directory(folder, true)
  return { t3, base, bin, original, target: join(base, 'records'), program: join(base, 'program'),
    core: join(bin, 'dynamic-dev.cmd'), bot: join(bin, 'bot.cmd'), manifest: join(base, 'installation.json'),
    old: join(base, 'previous.cmd'), saved: join(base, 'backup') }
}

const dispatcher = Buffer.from([
  '@echo off', 'rem bot managed v1', 'setlocal EnableExtensions DisableDelayedExpansion',
  'for %%I in ("%~dp0..\\bot\\records") do set "BOT_INSTALL_HOME=%%~fI"',
  'if not defined DYNAMIC_DEV_HOME set "DYNAMIC_DEV_HOME=%BOT_INSTALL_HOME%"',
  'node --disable-warning=ExperimentalWarning "%~dp0..\\bot\\program\\src\\cli.mjs" %*',
  'exit /b %errorlevel%', '',
].join('\r\n'), 'ascii')
const bridge = Buffer.from([
  '@echo off', 'rem bot managed v1', 'setlocal EnableExtensions DisableDelayedExpansion',
  '"%~dp0dynamic-dev.cmd" bot %*', '',
].join('\r\n'), 'ascii')

function matches(name, bytes) {
  const s = file(name)
  if (bytes === null) return !s
  return !!s && s.size === BigInt(bytes.length) && readFileSync(name).equals(bytes)
}

function legacy(p) {
  const launcher = file(p.core)
  const db = file(join(p.original, 'state.sqlite'))
  if (!launcher && !db) return null
  requireThat(launcher && db && launcher.size < 8192n, 'INSTALL_CONFLICT')
  const previous = readFileSync(p.core)
  const rows = previous.toString('utf8').split(/\r?\n/u)
  if (rows.at(-1) === '') rows.pop()
  if (rows[3] === 'if not defined DYNAMIC_DEV_HOME set "DYNAMIC_DEV_HOME=%~dp0..\\dynamic-dev"') rows.splice(3, 1)
  requireThat(rows.length === 5 && rows[0] === '@echo off' && rows[1] === 'rem dynamic-dev local CLI' &&
    rows[2] === 'setlocal EnableExtensions DisableDelayedExpansion' && rows[4] === 'exit /b %errorlevel%' &&
    /^node --disable-warning=ExperimentalWarning "%~dp0\.\.\\dynamic-dev\\releases\\[0-9a-f]{16}\\src\\cli\.mjs" %\*$/u.test(rows[3]),
  'INSTALL_CONFLICT')
  return previous
}

function digest(dir, to = null) {
  const manifest = []
  function visit(folder, prefix) {
    directory(folder)
    if (to) mkdirSync(join(to, prefix), { mode: 0o700 })
    for (const name of readdirSync(folder).sort()) {
      const f = join(folder, name), key = prefix + name
      if (taskPathStat(f)?.isDirectory()) visit(f, key + '/')
      else {
        requireThat(file(f) && !/^(?:SOUL|MEMORY)\.md$|\.sqlite|\.env$|\.lock$/iu.test(name), 'INSTALL_UNSAFE')
        const hash = sha(readFileSync(f))
        if (to) {
          copyFileSync(f, join(to, key), constants.COPYFILE_EXCL)
          requireThat(sha(readFileSync(join(to, key))) === hash)
        }
        manifest.push([key, hash])
      }
    }
  }
  visit(dir, '')
  for (const name of ['src/cli.mjs', 'src/bot.mjs', 'panel/DynamicDevPanel.exe', 'package.json']) {
    requireThat(file(join(dir, name))?.size > 0n)
  }
  return sha(JSON.stringify(manifest))
}

function writeNew(name, bytes) {
  const fd = openSync(name, 'wx', 0o600)
  try {
    writeFileSync(fd, bytes)
    if (!process.permission) fsyncSync(fd)
  } finally { closeSync(fd) }
}

function removeScratch(name, parent, identity) {
  const info = directory(name, true)
  if (!info) return
  requireThat(info.dev === identity.dev && info.ino === identity.ino && path.dirname(name) === parent &&
    /^\.bot-(stage|compile)-[a-zA-Z0-9]+$/u.test(path.basename(name)), 'INSTALL_UNSAFE')
  function inspect(folder) {
    for (const f of readdirSync(folder)) {
      const child = join(folder, f)
      if (taskPathStat(child)?.isDirectory()) inspect(child)
      else requireThat(file(child), 'INSTALL_UNSAFE')
    }
  }
  inspect(name)
  rmSync(name, { recursive: true, maxRetries: 3 })
}

// The input is the trusted, self-checked program produced by the installer.
// The stage never becomes an active database until the separate activation.
export function stagePackage(t3, compiled) {
  const p = layout(t3), source = homePath(compiled)
  requireThat(!contains(source, p.t3) && !contains(p.base, source), 'INSTALL_UNSAFE')
  requireThat(!taskPathStat(p.base) && !file(p.bot), 'INSTALL_CONFLICT')
  const previous = legacy(p)
  const scratch = mkdtempSync(join(p.t3, '.bot-stage-')), info = directory(scratch)
  try {
    const program = join(scratch, 'program')
    const hash = digest(source, program)
    const { name, version } = JSON.parse(readFileSync(join(program, 'package.json'), 'utf8'))
    requireThat(name === 'bot' && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(version))
    if (previous) writeNew(join(scratch, 'previous.cmd'), previous)
    else openStore(join(scratch, 'empty')).close()
    writeNew(join(scratch, 'installation.json'), JSON.stringify({
      format: 1, version, hash, original: previous ? sha(previous) : null,
    }) + '\n')
    requireThat(!taskPathStat(p.base) && !file(p.bot) && matches(p.core, previous), 'INSTALL_CONFLICT')
    renameSync(scratch, p.base)
    return { ok: true, state: 'prepared', version }
  } finally { removeScratch(scratch, p.t3, info) }
}

function validate(p) {
  requireThat(directory(p.base, true), 'INSTALL_NOT_READY')
  requireThat(file(p.manifest)?.size < 4096n)
  const meta = JSON.parse(readFileSync(p.manifest, 'utf8'))
  requireThat(meta.format === 1 && meta.hash === digest(p.program) &&
    JSON.parse(readFileSync(join(p.program, 'package.json'), 'utf8')).version === meta.version)
  const fresh = meta.original === null
  if (!fresh) requireThat(file(p.old)?.size < 8192n)
  const previous = fresh ? null : readFileSync(p.old)
  requireThat(!previous || sha(previous) === meta.original)
  const installed = matches(p.core, dispatcher)
  requireThat(installed ? matches(p.bot, bridge) : matches(p.core, previous) && !file(p.bot), 'INSTALL_CONFLICT')
  if (installed) probeTaskHome(p.target)
  return { installed, previous, version: meta.version, source: fresh ? join(p.base, 'empty') : p.original }
}

function replaceCore(p, before, after) {
  requireThat(matches(p.core, before), 'INSTALL_CONFLICT')
  if (!after) return unlinkSync(p.core)
  if (!before) return writeNew(p.core, after)
  const stage = join(p.bin, '.bot-entry-' + randomUUID())
  writeNew(stage, after)
  try {
    requireThat(matches(p.core, before), 'INSTALL_CONFLICT')
    renameSync(stage, p.core)
  } finally { if (matches(stage, after)) unlinkSync(stage) }
}

function swap(p, previous, rollback) {
  if (!rollback) {
    requireThat(!file(p.bot), 'INSTALL_CONFLICT')
    writeNew(p.bot, bridge)
    try { replaceCore(p, previous, dispatcher) }
    catch (error) {
      if (matches(p.bot, bridge)) unlinkSync(p.bot)
      throw error
    }
  } else {
    requireThat(matches(p.bot, bridge), 'INSTALL_CONFLICT')
    replaceCore(p, dispatcher, previous)
    try { unlinkSync(p.bot) }
    catch (error) { replaceCore(p, previous, dispatcher); throw error }
  }
}

async function saveBaseline(p, source) {
  if (directory(p.saved, true)) {
    compareDeployment(p.saved, p.target)
    return
  }
  mkdirSync(p.saved, { mode: 0o700 })
  const db = new DatabaseSync(pathToFileURL(join(source, 'state.sqlite')).href + '?mode=ro', { readOnly: true })
  try {
    await backup(db, join(p.saved, 'state.sqlite'))
  } finally { db.close() }
  compareDeployment(p.saved, p.target)
}

export async function changeInstallation(t3, cmd) {
  const p = layout(t3)
  const { installed, previous, version, source } = validate(p)
  const result = state => ({ ok: true, state, version })
  if (cmd === 'status' || (cmd === 'activate' && installed)) return result(installed ? 'installed' : 'prepared')
  requireThat(cmd === 'activate' || (cmd === 'rollback' && installed), 'INSTALL_NOT_READY')
  const rollback = cmd === 'rollback'
  if (!rollback && !directory(p.target, true)) {
    // Never publish a migration copied while the old queue was still in use.
    const temp = join(p.base, '.candidate-' + randomUUID())
    await prepareTaskHome(temp, { from: source, install: installTaskSchema })
    try {
      const summary = compareDeployment(source, temp)
      requireThat(!summary.unfinished, 'DEPLOYMENT_ACTIVE')
      requireThat(!taskPathStat(p.target), 'INSTALL_CONFLICT')
      renameSync(temp, p.target)
    } finally {
      // This private scratch copy was never selected by either launcher.
      if (directory(temp, true)) {
        const f = join(temp, 'state.sqlite')
        if (file(f) && readdirSync(temp).length === 1) { unlinkSync(f); rmdirSync(temp) }
      }
    }
  }
  if (!directory(p.bin, true)) mkdirSync(p.bin, { mode: 0o700 })
  if (!rollback) await saveBaseline(p, source)
  else compareDeployment(p.saved, p.target)
  const report = withVerifiedCutover(source, p.target, () => swap(p, previous, rollback))
  return { ...result(rollback ? 'rolled_back' : 'installed'), counts: report.counts }
}

function buildAndPrepare(t3, cached) {
  requireThat(process.platform === 'win32' && process.arch === 'x64', 'INSTALL_BUILD_FAILED')
  const p = layout(t3)
  requireThat(!taskPathStat(p.base) && !file(p.bot), 'INSTALL_CONFLICT')
  legacy(p)
  const installer = join(root, 'Install-DynamicDev.ps1')
  const version = /^\$webViewVersion = '([\d.]+)'/mu.exec(readFileSync(installer, 'utf8'))?.[1]
  requireThat(version, 'INSTALL_BUILD_FAILED')
  const packageName = 'microsoft.web.webview2.' + version + '.nupkg'
  const parent = homePath(tmpdir())
  const work = mkdtempSync(join(parent, '.bot-compile-')), info = directory(work)
  try {
    const src = cached ? path.resolve(cached) : join(p.original, 'packages', packageName)
    if (cached || taskPathStat(src)) {
      directory(path.dirname(src))
      requireThat(file(src), 'INSTALL_BUILD_FAILED')
      const dest = join(work, 'dynamic-dev', 'packages')
      mkdirSync(dest, { recursive: true })
      copyFileSync(src, join(dest, packageName), constants.COPYFILE_EXCL)
    }
    const env = { ...process.env, T3CODE_HOME: work, DYNAMIC_DEV_HOME: join(work, 'dynamic-dev') }
    delete env.T3CODE_THREAD_ID
    const proc = spawnSync('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', installer,
      '-T3Directory', work], { env, windowsHide: true, cwd: root, encoding: 'utf8', timeout: 180000 })
    requireThat(proc.status === 0, 'INSTALL_BUILD_FAILED')
    const releases = join(work, 'dynamic-dev', 'releases')
    const entries = readdirSync(releases)
    requireThat(entries.length === 1 && /^[a-f0-9]{16}$/u.test(entries[0]), 'INSTALL_BUILD_FAILED')
    return stagePackage(t3, join(releases, entries[0]))
  } finally { removeScratch(work, parent, info) }
}

async function cli() {
  const { positionals, tokens, values } = parseArgs({ tokens: true, allowPositionals: true,
    options: { t3: { type: 'string' }, package: { type: 'string' } } })
  const [cmd] = positionals
  requireThat(positionals.length === 1 && values.t3 && tokens.filter(t => t.kind === 'option').length ===
    Object.keys(values).length && ['install', 'prepare', 'status', 'activate', 'rollback'].includes(cmd) &&
    (!values.package || ['install', 'prepare'].includes(cmd)), 'INVALID_INSTALL_ARGS')
  if (['install', 'prepare'].includes(cmd)) {
    const result = buildAndPrepare(values.t3, values.package)
    if (cmd === 'prepare') return result
  }
  return changeInstallation(values.t3, cmd === 'install' ? 'activate' : cmd)
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await cli())) }
  catch (error) {
    const code = Object.hasOwn(message, error.code) || /^(?:TASK_|DEPLOYMENT_)[A-Z_]+$/u.test(error.code)
      ? error.code : 'INSTALL_IO'
    console.error(JSON.stringify({ error: code, message: message[code] ?? error.message }))
    process.exitCode = 2
  }
}
