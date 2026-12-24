#Requires -Version 7.0
[CmdletBinding()]
param(
  [string] $BuildDirectory,
  [switch] $Check,
  [switch] $Reuse,
  [switch] $Diagnose,
  [switch] $Json,
  [ValidateSet('b4b620e1445f8589d65af3269d372353a6230e51','62611089b92bf7d378cbec5692f8f6c2e58570e8',IgnoreCase=$false)]
  [string] $UpstreamCommit,
  [string] $PreviousFrontend
)
# Prepare a separate, pinned copy of the host. No running T3 instance or
# registry/desktop settings are used, and nothing in an existing tree is replaced.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Panel-Checks.ps1')
if ($Json -and !$Diagnose) { throw '-Json 仅用于只读诊断，请同时指定 -Diagnose。' }
$root = [IO.Path]::GetDirectoryName($PSScriptRoot)
$automatic = !$PSBoundParameters.ContainsKey('BuildDirectory')
if ($automatic) { $BuildDirectory = Join-Path $HOME 'T3-Code-Bot-build' }
$dependencies = @(Get-PanelDependencies)
$desktop = Get-PanelDesktop
# Resolve the pinned checkout once for diagnostics, reuse decisions and builds.
$sourceChoice = 'fallback'
if ($UpstreamCommit) {
  $commit = $UpstreamCommit
  $sourceChoice = 'manual'
} elseif ($desktop -ceq '0.1.18-nightly.20261223.6701') {
  $commit = '62611089b92bf7d378cbec5692f8f6c2e58570e8'
  $sourceChoice = 'desktop-match'
} else {
  $commit = 'b4b620e1445f8589d65af3269d372353a6230e51'
}
$patch = if ($commit -ceq '62611089b92bf7d378cbec5692f8f6c2e58570e8') {
  't3/patches/host-6261108.patch'
} else { 't3/patches/preserve-usage.patch' }
$globalBot = (Get-Command bot.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
$parentBot = Join-Path ([IO.Path]::GetDirectoryName($root)) 'bot.cmd'
try {
  $inputs = Get-PanelInputs $root $commit
  $target = Resolve-PanelDirectory $BuildDirectory
  if ($target.StartsWith($root + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw '请使用解压后的 Bot 目录之外的独立构建目录。'
  }
  if ($PreviousFrontend) { $PreviousFrontend = Resolve-PanelDirectory $PreviousFrontend }
  $state = Get-PanelBuildState $target $inputs $desktop
  $initialState = $state
  if ($automatic -and $state -ne 'new' -and !($Reuse -and $state -eq 'reusable')) {
    $stem = "$target-$($inputs.botVersion)-$($inputs.modules.Substring(0,10))"
    for ($i=0; $i -lt 100; $i++) {
      $target = if (!$i) { $stem } else { "$stem-$i" }
      Assert-PanelPath $target
      $state = Get-PanelBuildState $target $inputs $desktop
      if ($state -eq 'new' -or ($Reuse -and $state -eq 'reusable')) { break }
    }
  }
  $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($target))
  $free = [Math]::Round($drive.AvailableFreeSpace / 1GB, 2)
} catch {
  if (!$Json) { throw }
  [ordered]@{ ok=$false; error='无法核实构建包、目标路径或磁盘，请检查是否完整解压并选择普通本机目录。' } | ConvertTo-Json
  return
}
$missing = @($dependencies | Where-Object { !$_.available } | ForEach-Object { $_.name })
$previousOK = Test-PanelLayout $PreviousFrontend
$canReuse = $Reuse -and $state -eq 'reusable'
$plan = [ordered]@{
  ok = $canReuse -or ($state -eq 'new' -and !$missing.Count -and $free -gt 0)
  bot = $inputs.botVersion
  parentBot = Get-PanelBotEntry $parentBot $root
  globalBot = Get-PanelBotEntry $globalBot $root
  desktop = $desktop
  compatibility = 'unverified'
  upstream = $commit
  sourceChoice = $sourceChoice
  patch = $patch
  patchSha256 = $inputs[$patch]
  patchHashes = [ordered]@{
    'preserve-usage.patch' = $inputs['t3/patches/preserve-usage.patch']
    'host-6261108.patch' = $inputs['t3/patches/host-6261108.patch']
  }
  dependencies = $dependencies
  missing = $missing
  freeGiB = $free
  initialBuild = $initialState
  selectedBuild = $state
  reuse = $canReuse
  previousLayout = if (!$PreviousFrontend) { 'unspecified' } elseif ($previousOK) { 'present' } else { 'invalid' }
}
if ($Json) { $plan | ConvertTo-Json -Depth 5; return }
"T3 Code Bot $($plan.bot) · 桌面版 $($desktop ?? '未识别') · 兼容性未验证"
"上游源码 $commit · $sourceChoice"
"目标补丁 $patch"
foreach ($file in $plan.patchHashes.Keys) { "包内补丁 $file · SHA-256 $($plan.patchHashes[$file])" }
if ($sourceChoice -eq 'fallback') { '未匹配到当前桌面版本，使用固定的基线源码。请先核实兼容性再启用。' }
"父目录入口 $($plan.parentBot.source) $($plan.parentBot.version) · 全局入口 $($plan.globalBot.source) $($plan.globalBot.version)"
if ($plan.parentBot.source -eq 'other-checkout' -or ($plan.globalBot.version -and $plan.globalBot.version -ne $plan.bot)) {
  '注意：入口来源或版本不同。安装面板不需要切换命令行或迁移任务库。'
}
foreach ($dep in $dependencies) {
  if (!$dep.available) { "缺少 $($dep.name)，请安装并加入 PATH 后重试。" }
  else { "$($dep.name) $($dep.version ?? '版本未知')" }
}
"建议按上游使用 Node.js 26.14.0、pnpm 12.26.0。目标磁盘可用 $free GiB。"
if ($free -lt 5) { '可用空间较少，请为源码、依赖和临时文件预留更多空间。' }
"目标目录 $target · $state"
if ($state -ne $initialState) { "原目录状态 $initialState，已选择其他目录，原文件保留。" }
$rollback = '需要回退时，在 T3 的 View 菜单重新选择旧前端或恢复内置前端。'
if ($PreviousFrontend) {
  if ($previousOK) { $rollback = "回退候选（仅核对目录结构） $PreviousFrontend" }
  else { '指定的旧前端缺少 index.html 或 assets，请先确认恢复位置。' }
}
$rollback
if ($Diagnose) {
  if (!$canReuse -and $state -ne 'new') { '该目录已存在，请指定新目录，或加 -Reuse 校验复用。' }
  '本次只读检查未执行构建。已选前端请在 T3 中确认，脚本不读取桌面设置。'
  return
}
if ($canReuse) {
  '已复核本机已检查的产物、源码与宿主标识，未重新构建。请另行核实来源。'
  Join-Path $target 'dist'
  return
}
if ($state -ne 'new') { throw '请选择新的构建目录。已有目录不会被修改。' }
if ($missing.Count -or $free -le 0) { throw '缺少构建依赖或空间，请按上方提示处理。' }
$vars = @('T3CODE_HOME','T3CODE_THREAD_ID','T3CODE_WEB_SOURCEMAP','CI','VITE_HTTP_URL','VITE_WS_URL','GIT_LFS_SKIP_SMUDGE','NODE_OPTIONS')
$before = @{}
foreach ($key in $vars) { $before[$key] = [Environment]::GetEnvironmentVariable($key) }
try {
  $env:T3CODE_HOME = Join-Path $target '.test-t3'
  $env:T3CODE_THREAD_ID = $null
  $env:T3CODE_WEB_SOURCEMAP = 'false'
  $env:CI = '1'
  $env:VITE_HTTP_URL = $null
  $env:VITE_WS_URL = $null
  $env:GIT_LFS_SKIP_SMUDGE = '1'
  $env:NODE_OPTIONS = '--max-old-space-size=8192'
  $source = Join-Path $target 'source'
  [void](New-Item -ItemType Directory -Path $target)
  git init --quiet $source
  if ($LASTEXITCODE -ne 0) { throw 'Could not initialize the build checkout.' }
  git -C $source remote add origin https://github.com/pingdotgg/t3code.git
  if ($LASTEXITCODE -ne 0) { throw 'Could not configure the upstream repository.' }
  git -C $source -c http.version=HTTP/1.1 fetch --no-tags --depth=1 origin $commit
  if ($LASTEXITCODE -ne 0) { throw 'Could not fetch the pinned T3 Code commit.' }
  git -C $source checkout --quiet --detach $commit
  if ($LASTEXITCODE -ne 0 -or (git -C $source rev-parse HEAD) -cne $commit) { throw 'T3 source does not match the verified release.' }
  node (Join-Path $PSScriptRoot 'prepare.mjs') $source
  if ($LASTEXITCODE -ne 0) { throw 'Could not apply the Bot extension.' }
  Push-Location -LiteralPath $source
  try {
    pnpm --filter '@t3tools/web...' --filter '@t3tools/monorepo' install --frozen-lockfile --ignore-scripts --prefer-offline
    if ($LASTEXITCODE -ne 0) { throw 'Dependency setup failed.' }
  } finally { Pop-Location }
  $web = Join-Path $source 'apps/web'
  Push-Location -LiteralPath $web
  try {
    if ($Check) {
      & ../../node_modules/.bin/effect-tsgo.cmd tsc --noEmit -p tsconfig.json --pretty false
      if ($LASTEXITCODE -ne 0) { throw 'Type check failed.' }
      & ./node_modules/.bin/vp.cmd test run --project unit src/bot src/components/sidebar/usage src/components/sidebar/agents
      if ($LASTEXITCODE -ne 0) { throw 'Component checks failed.' }
    }
    & ./node_modules/.bin/vp.cmd build
    if ($LASTEXITCODE -ne 0) { throw 'Web build failed.' }
  } finally { Pop-Location }
  $dist = Join-Path $target 'dist'
  $staging = Join-Path $target 'dist.pending'
  $built = Join-Path $web 'dist'
  $license = Join-Path $target 'LICENSE-T3.txt'
  if (!(Test-PanelLayout $built)) { throw '构建产物不完整，请保留原有前端。' }
  $fingerprint = Get-PanelTreeHash $built
  if ((Get-PanelInputs $root $commit | ConvertTo-Json -Compress) -cne ($inputs | ConvertTo-Json -Compress)) {
    throw '构建过程中源码发生变化，请重新构建。'
  }
  Assert-PanelPath $target
  if ((Test-Path -LiteralPath $dist) -or (Test-Path -LiteralPath $staging)) { throw 'The destination changed while building.' }
  Copy-Item -LiteralPath $built -Destination $staging -Recurse -Force
  if ((Get-PanelTreeHash $staging) -cne $fingerprint) { throw '产物校验失败，请勿切换前端。' }
  [IO.File]::Copy((Join-Path $source 'LICENSE'),$license,$false)
  $record = [ordered]@{
    format = 1; inputs = $inputs; desktop = $desktop; checked = [bool]$Check
    distSha256 = $fingerprint; licenseSha256 = Get-PanelFileHash $license
  }
  $record | ConvertTo-Json -Depth 5 | Out-File -LiteralPath (Join-Path $target 'bot-build.json') -NoClobber -Encoding utf8
  [IO.Directory]::Move($staging,$dist)
  "Bot custom frontend ready for T3 Code"
  "请先保存草稿并核实来源，再在 T3 选择 Alt -> View -> Use Custom Frontend..."
  $dist
  $rollback
} finally {
  foreach ($key in $vars) { [Environment]::SetEnvironmentVariable($key,$before[$key]) }
}
