import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const script = 'scripts/Build-Release.ps1'
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json')))
const sourceName = 'bot-' + version + '.zip'
const desktopName = 'bot-' + version + '-win-x64.zip'
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const powershell = ['-NoLogo', '-NoProfile', '-NonInteractive']
const unavailable = process.platform !== 'win32' &&
  spawnSync('pwsh', [...powershell, '-Command', 'exit 0']).error?.code === 'ENOENT'

function temporary(t) {
  const base = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(base, 'bot-build-'))
  const identity = lstatSync(dir, { bigint: true })
  t.after(() => {
    const current = lstatSync(dir, { bigint: true })
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), base)
    assert.ok(current.isDirectory() && !current.isSymbolicLink())
    assert.equal(current.dev, identity.dev)
    assert.equal(current.ino, identity.ino)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })
  return dir
}

function shell(cwd, args, extra = {}, expected = 0) {
  const run = spawnSync('pwsh', [...powershell, ...args], {
    cwd, windowsHide: true, timeout: 60000, encoding: 'utf8',
    env: { ...process.env, T3CODE_THREAD_ID: 'unrelated-test-session', ...extra },
  })
  assert.ifError(run.error)
  assert.equal(run.status, expected, run.stderr || run.stdout)
  return run.stdout + run.stderr
}

function directory(parent, child) {
  const dir = path.join(parent, child)
  mkdirSync(dir)
  return dir
}

function extract(archive, into) {
  shell(into, ['-Command', '[IO.Compression.ZipFile]::ExtractToDirectory($env:TEST_ZIP, $env:TEST_OUT)'],
    { TEST_ZIP: archive, TEST_OUT: into })
  assert.deepEqual(readdirSync(into), ['bot'])
  return path.join(into, 'bot')
}

function verifySums(dir, names) {
  assert.deepEqual(readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8').trimEnd().split('\n'),
    names.map(name => sha(path.join(dir, name)) + '  ' + name))
}

test('源码包可独立重建，源码时间戳及清单外的隐私文件不会改变成品', { skip: unavailable }, t => {
  const dir = temporary(t)
  const out = directory(dir, '输出 [demo] 1')
  const second = directory(dir, 'second')
  const existing = path.join(out, 'keep.txt')
  writeFileSync(existing, 'do not replace')
  shell(dir, ['-File', path.join(root, script), '-OutputDirectory', path.basename(out)])
  verifySums(out, [sourceName, 'bot-panel.html'])
  assert.match(readFileSync(path.join(out, 'bot-panel.html'), 'utf8'), /"pilot":true/)
  assert.deepEqual(readdirSync(out).sort(), [sourceName, 'bot-panel.html', 'keep.txt', 'SHA256SUMS.txt'].sort())
  assert.equal(readFileSync(existing, 'utf8'), 'do not replace')

  const unpacked = extract(path.join(out, sourceName), directory(dir, 'clean'))
  for (const name of [script, '.gitattributes', '.gitignore', 'docs/BUILD.md', 'src/bot.mjs',
    'test/release-package.test.mjs', 'tests/queue.test.mjs', 'examples/host-fixture.json']) {
    assert.equal(sha(path.join(unpacked, name)), sha(path.join(root, name)))
  }
  for (const name of ['.git', 'state.sqlite', 'bot-panel.html', 'panel/DynamicDevPanel.exe']) {
    assert.equal(existsSync(path.join(unpacked, name)), false)
  }
  directory(unpacked, '.git')
  directory(unpacked, 'private')
  assert.match(shell(unpacked, ['-File', script, '-OutputDirectory', '.git'], {}, 1), /dedicated output/)
  assert.deepEqual(readdirSync(path.join(unpacked, '.git')), [])
  for (const name of ['.env', '.git/config', 'private/other.mjs', 'state.sqlite', 'bot-preferences.sqlite',
    'examples/live.json', 'panel/local.html', 'docs/private.txt', 'src/.preview.mjs', 'test/temporary.mjs']) {
    writeFileSync(path.join(unpacked, name), 'do not distribute', { flag: 'wx' })
  }
  utimesSync(path.join(unpacked, 'README.md'), new Date(), new Date())
  shell(unpacked, ['-File', script, '-OutputDirectory', second])
  verifySums(second, [sourceName, 'bot-panel.html'])
  assert.equal(sha(path.join(second, sourceName)), sha(path.join(out, sourceName)))

  const sentinel = path.join(unpacked, 'src', 'another.mjs')
  linkSync(path.join(unpacked, '.env'), sentinel)
  const blocked = directory(dir, 'blocked')
  assert.match(shell(unpacked, ['-File', script, '-OutputDirectory', blocked], {}, 1), /without links/)
  assert.deepEqual(readdirSync(blocked), [])
})

test('角色档案不能伪装成项目文档混入源码包', { skip: unavailable }, t => {
  const dir = temporary(t)
  const out = directory(dir, 'source')
  shell(dir, ['-File', path.join(root, script), '-OutputDirectory', out])
  const clean = extract(path.join(out, sourceName), directory(dir, 'clean'))
  const blocked = directory(dir, 'blocked')
  for (const file of ['docs/SOUL.md', 'docs/dynamic-dev/MEMORY.md']) {
    writeFileSync(path.join(clean, file), 'private role', { flag: 'wx' })
    assert.match(shell(clean, ['-File', script, '-OutputDirectory', blocked], {}, 1), /Unexpected release filename/)
    assert.deepEqual(readdirSync(blocked), [])
    unlinkSync(path.join(clean, file))
  }
})

test('拒绝已有同名文件、输出目录链接和来源目录冲突，失败不覆盖交付物', { skip: unavailable }, t => {
  const dir = temporary(t)
  const out = directory(dir, 'out')
  const sums = path.join(out, 'SHA256SUMS.txt')
  writeFileSync(sums, 'keep')
  assert.match(shell(root, ['-File', script, '-OutputDirectory', out], {}, 1), /already exists/)
  assert.equal(readFileSync(sums, 'utf8'), 'keep')
  assert.deepEqual(readdirSync(out), ['SHA256SUMS.txt'])
  assert.match(shell(root, ['-File', script, '-OutputDirectory', 'src'], {}, 1), /dedicated output/)
  const link = path.join(dir, 'link')
  symlinkSync(out, link, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    assert.match(shell(root, ['-File', script, '-OutputDirectory', link], {}, 1), /without links/)
    assert.deepEqual(readdirSync(out), ['SHA256SUMS.txt'])
  } finally { unlinkSync(link) }
})

test('Windows 便携包只追加面板所需的六个文件和离线示例，编译使用独立目录', {
  skip: process.platform !== 'win32',
}, t => {
  const dir = temporary(t)
  const out = directory(dir, 'out')
  const clean = directory(dir, 'source')
  shell(root, ['-File', script, '-OutputDirectory', out])
  const unpacked = extract(path.join(out, sourceName), clean)
  const desktop = directory(dir, 'desktop')
  const cache = path.join(dir, 'cache.nupkg')
  writeFileSync(cache, 'offline mock')
  const names = ['DynamicDevPanel.exe', 'WebView2Loader.dll', 'Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.WinForms.dll', 'LICENSE.txt', 'NOTICE.txt']
  // An offline stub verifies the explicit installer home. No real compiler, T3 or NuGet is needed.
  writeFileSync(path.join(unpacked, 'Install-DynamicDev.ps1'), [
    'param([Parameter(Mandatory)][string] $T3Directory)',
    "$webViewVersion = '1.0.1.2'",
    'if ($env:T3CODE_THREAD_ID -or $T3Directory -ne $env:T3CODE_HOME) { throw "Unexpected home" }',
    'if ([IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($T3Directory)) -ne $env:TEST_DEST) { throw "Outside test" }',
    "$cache = Join-Path $T3Directory 'dynamic-dev/packages/microsoft.web.webview2.1.0.1.2.nupkg'",
    'if ([IO.File]::ReadAllText($cache) -ne "offline mock") { throw "Missing cache" }',
    "$panel = Join-Path $T3Directory 'dynamic-dev/releases/mock/panel'",
    '[void][IO.Directory]::CreateDirectory($panel)',
    ...[...names, 'ignored.dll'].map(name => "[IO.File]::WriteAllText((Join-Path $panel '" + name + "'), 'mock')"),
  ].join('\n'))
  shell(unpacked, ['-File', script, '-OutputDirectory', desktop, '-Windows', '-WebView2Package', cache],
    { TEST_DEST: desktop })
  verifySums(desktop, [sourceName, 'bot-panel.html', desktopName])
  const app = extract(path.join(desktop, desktopName), directory(dir, 'app'))
  assert.deepEqual(readdirSync(path.join(app, 'panel')).sort(), [...names, 'DynamicDevPanel.cs', 'view.html'].sort())
  assert.equal(sha(path.join(app, 'bot-panel.html')), sha(path.join(desktop, 'bot-panel.html')))
  assert.equal(existsSync(path.join(app, 'dynamic-dev')), false)
  assert.deepEqual(readdirSync(desktop).sort(), [desktopName, sourceName, 'SHA256SUMS.txt', 'bot-panel.html'].sort())
})
