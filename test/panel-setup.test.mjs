import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const windows = { skip: process.platform !== 'win32' }
const baseline = 'b4b620e1445f8589d65af3269d372353a6230e51'
const current = '62611089b92bf7d378cbec5692f8f6c2e58570e8'
const powershell = ['-NoLogo', '-NoProfile', '-NonInteractive']

function fixture(t) {
  const temp = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(temp, 'bot-panel-setup-'))
  t.after(() => {
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), temp)
    rmSync(dir, { force: true, recursive: true, maxRetries: 3 })
  })
  const pkg = path.join(dir, 'bot')
  const tools = path.join(dir, 'tools')
  const target = path.join(dir, 'build [1]')
  const script = path.join(pkg, 't3/Build-Frontend.ps1')
  function put(relative, text) {
    const file = path.join(dir, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  for (const name of ['t3/Build-Frontend.ps1','t3/Panel-Checks.ps1','t3/prepare.mjs',
    'src/public-text.mjs','src/role-memory.mjs','src/knowledge.mjs','src/archive-wire.mjs',
    't3/patches/preserve-usage.patch','t3/patches/host-6261108.patch','package.json']) {
    put('bot/' + name, readFileSync(path.join(root,name)))
  }
  put('bot/t3/src/core/component.ts','mock')
  put('bot/t3/port-current.mjs','// fixture only')
  put('dynamic-dev-bot/package.json', '{"name":"bot","version":"0.0.2"}')
  put('bot.cmd', 'node "%~dp0dynamic-dev-bot\\src\\bot.mjs" %*\r\n')
  put('tools/bot.cmd', '"%~dp0dynamic-dev.cmd" bot %*\r\n')
  put('tools/dynamic-dev.cmd', 'node "%~dp0..\\bot\\program\\src\\cli.mjs" %*\r\n')
  put('bot/program/package.json', '{"name":"bot","version":"0.0.1"}')
  const pwsh = spawnSync('pwsh', [...powershell, '-Command', '(Get-Process -Id $PID).Path'], { encoding: 'utf8', windowsHide: true })
  assert.equal(pwsh.status, 0, pwsh.stderr)
  const exe = pwsh.stdout.trim()
  function run(args, expected = 0, extra = {}) {
    const env = { ...process.env, ...extra }
    // Restrict command lookup to fixtures. No host, package manager, git or compiler is invoked.
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key]
    env.Path = tools
    const entry = extra.BOT_SETUP_HOME
      ? ['-Command', 'Set-Variable -Name HOME -Value $env:BOT_SETUP_HOME -Scope Global -Force; ' +
        'if ($HOME -cne $env:BOT_SETUP_HOME) { throw "Home mismatch" }; ' +
        '& .\\bot\\t3\\Build-Frontend.ps1 -Diagnose -Reuse -Json']
      : ['-File', script, '-BuildDirectory', target, ...args]
    const result = spawnSync(exe, [...powershell, ...entry],
      { cwd: dir, windowsHide: true, env, encoding: 'utf8', timeout: 45000 })
    assert.ifError(result.error)
    assert.equal(result.status, expected, result.stderr + result.stdout)
    return result.stdout
  }
  function inspect(...args) {
    const raw = run(['-Diagnose','-Json','-Reuse',...args])
    assert.ok(!raw.includes(dir) && !raw.includes(path.basename(dir)), 'diagnostic contains an absolute path')
    return JSON.parse(raw)
  }
  function mockBuild() {
    // Use the local PS binary as a version-resource fixture. The copied file is never run.
    const desktop = path.join(tools,'T3 Code.exe')
    copyFileSync(exe, desktop)
    put('tools/t3.cmd', 'if exist "' + desktop + '" goto run\r\nexit /b 1\r\n')
    put('tools/git.ps1', [
      "if ($env:BOT_FAIL_FETCH -and ($args -contains 'fetch')) { exit 55 }",
      "if ($args[0] -eq 'init') { [void][IO.Directory]::CreateDirectory($args[-1]) }",
      "if ($args -contains 'rev-parse') { '" + baseline + "' }",
      'exit 0',
    ].join('\n'))
    put('tools/node.ps1', 'exit 0')
    put('tools/pnpm.ps1', [
      "foreach ($leaf in 'node_modules/.bin','apps/web/node_modules/.bin','apps/web/dist/assets') {",
      "  [void][IO.Directory]::CreateDirectory((Join-Path $PWD $leaf))",
      '}',
      "foreach ($file in 'node_modules/.bin/effect-tsgo.cmd','apps/web/node_modules/.bin/vp.cmd') {",
      "  [IO.File]::WriteAllText((Join-Path $PWD $file),'@exit /b 0')",
      '}',
      "foreach ($file in 'LICENSE','apps/web/dist/index.html','apps/web/dist/assets/ui.js') {",
      "  [IO.File]::WriteAllText((Join-Path $PWD $file),'mock fixture')",
      '}',
      'exit 0',
    ].join('\n'))
  }
  return { run, inspect, mockBuild, target, put, dir }
}

test('面板诊断只读、区分三处入口和两种源码，不默认宣称宿主兼容', windows, t => {
  const { inspect, target, put, dir, run } = fixture(t)
  const old = inspect()
  assert.equal(old.sourceChoice,'fallback')
  assert.equal(old.upstream, baseline)
  assert.equal(old.compatibility,'unverified')
  assert.deepEqual(old.parentBot, { source:'other-checkout', version:'0.0.2' })
  assert.deepEqual(old.globalBot, { source:'installed', version:'0.0.1' })
  assert.deepEqual(old.missing, ['git','node','pnpm'])
  assert.equal(old.ok,false)
  assert.equal(old.selectedBuild,'new')
  put('old/dist/index.html','old')
  put('old/dist/assets/ui.js','stable')
  const next = inspect('-UpstreamCommit',current,'-PreviousFrontend',path.join(dir,'old/dist'))
  assert.equal(next.sourceChoice,'manual')
  assert.equal(next.upstream,current)
  assert.notEqual(old.patchSha256,next.patchSha256)
  assert.equal(next.patchHashes['preserve-usage.patch'],old.patchSha256)
  assert.equal(next.patchHashes['host-6261108.patch'],next.patchSha256)
  assert.equal(next.previousLayout,'present')
  assert.equal(next.compatibility,'unverified')
  run(['-UpstreamCommit','bad-commit'],1)
  assert.equal(existsSync(target),false)
  assert.equal(readFileSync(path.join(dir,'old/dist/assets/ui.js'),'utf8'),'stable')
})

test('面板构建与复用要求已检查、精确的来源、宿主和完整资产', windows, t => {
  const { run, inspect, mockBuild, target, put, dir } = fixture(t)
  mockBuild()
  run(['-Check'])
  assert.equal(inspect().reuse,true)
  run(['-Reuse','-Check'],0,{ BOT_FAIL_FETCH:'1' })
  const manifest = path.join(target,'bot-build.json')
  const raw = readFileSync(manifest,'utf8')
  assert.ok(!raw.includes(path.basename(dir)))
  const record = JSON.parse(raw)
  assert.equal(record.checked,true)
  for (const name of ['t3/patches/host-6261108.patch','t3/patches/preserve-usage.patch','src/archive-wire.mjs','src/knowledge.mjs','t3/port-current.mjs']) {
    assert.match(record.inputs[name],/^[a-f0-9]{64}$/)
  }
  assert.equal(inspect('-UpstreamCommit',current).selectedBuild,'source-changed')
  put('bot/t3/src/core/component.ts','new')
  assert.equal(inspect().selectedBuild,'source-changed')
  put('bot/t3/src/core/component.ts','mock')
  writeFileSync(manifest, JSON.stringify({ ...record, desktop: 'none' }))
  assert.equal(inspect().selectedBuild,'host-unmatched')
  writeFileSync(manifest, JSON.stringify({ ...record, checked: false }))
  assert.equal(inspect().selectedBuild,'unchecked')
  writeFileSync(manifest, JSON.stringify({ ...record, inputs:{ ...record.inputs, modules:true } }))
  assert.equal(inspect().selectedBuild,'invalid')
  writeFileSync(manifest, raw)
  put('build [1]/dist/assets/ui.js','changed')
  assert.equal(inspect().selectedBuild,'damaged')
  run(['-Reuse','-Check'],1)
  assert.equal(readFileSync(path.join(target,'dist/assets/ui.js'),'utf8'),'changed')
})

test('自动目标保留旧目录并预览独立的新构建位置', windows, t => {
  const { run, put, dir } = fixture(t)
  put('home/T3-Code-Bot-build/dist/index.html','old-ui')
  const data = JSON.parse(run([],0,{ BOT_SETUP_HOME:path.join(dir,'home') }))
  assert.equal(data.initialBuild,'unmanaged')
  assert.equal(data.selectedBuild,'new')
  assert.equal(readFileSync(path.join(dir,'home/T3-Code-Bot-build/dist/index.html'),'utf8'),'old-ui')
})

test('下载失败保留旧前端，避免复用半成品或链接目录', windows, t => {
  const { run, inspect, mockBuild, dir, target, put } = fixture(t)
  mockBuild()
  put('old/dist/index.html','previous')
  put('old/dist/assets/a.js','ok')
  run(['-Check','-PreviousFrontend',path.join(dir,'old/dist')],1,{ BOT_FAIL_FETCH:'1' })
  assert.ok(!existsSync(path.join(target,'dist')) && !existsSync(path.join(target,'bot-build.json')))
  assert.equal(inspect().selectedBuild,'unmanaged')
  assert.equal(readFileSync(path.join(dir,'old/dist/index.html'),'utf8'),'previous')
  const link = path.join(dir,'bot/t3/src/linked')
  symlinkSync(path.join(dir,'old'),link,'junction')
  try { assert.equal(inspect().ok,false) } finally { unlinkSync(link) }
})
