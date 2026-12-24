# PowerShell helpers for Build-Frontend.ps1. Never execute detected launchers or inspect user settings.
function Assert-PanelPath([string] $Path) {
  if (!$Path -or ![IO.Path]::IsPathFullyQualified($Path) -or
      ($IsWindows -and ($Path -notmatch '^[A-Za-z]:\\' -or $Path.Substring(2).Contains(':')))) {
    throw '请选择本机磁盘中的绝对路径。'
  }
  $item = $Path
  while ($item) {
    if ([IO.Path]::GetFileName($item) -match '[. ]$') { throw '路径不能以点或空格结尾。' }
    $info = Get-Item -LiteralPath $item -Force -ErrorAction SilentlyContinue
    if ($info -and ($info.LinkType -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
      throw '路径包含链接，请改用独立的普通目录。'
    }
    $item = [IO.Path]::GetDirectoryName($item)
  }
}

function Resolve-PanelDirectory([string] $Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { throw '请指定本地目录。' }
  $provider = $drive = $null
  $path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Value, [ref]$provider, [ref]$drive)
  if ($provider.Name -ne 'FileSystem') { throw '请指定本地文件系统目录。' }
  $path = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($path))
  Assert-PanelPath $path
  if ($path -eq [IO.Path]::GetPathRoot($path) -or $path -match '(^|[\\/])\.git([\\/]|$)') {
    throw '不能在磁盘根目录或 Git 元数据目录中构建。'
  }
  $parent = $path
  while ($parent) {
    if ([IO.File]::Exists($parent)) { throw '目标路径包含普通文件，请改用独立目录。' }
    $parent = [IO.Path]::GetDirectoryName($parent)
  }
  return $path
}

function Get-PanelPackageVersion([string] $Directory) {
  try {
    $file = Join-Path $Directory 'package.json'
    Assert-PanelPath $file
    if (![IO.File]::Exists($file) -or ([IO.FileInfo]$file).Length -gt 65536) { return $null }
    $package = [IO.File]::ReadAllText($file) | ConvertFrom-Json -ErrorAction Stop
    if ($package.name -is [string] -and $package.name -ceq 'bot' -and $package.version -is [string] -and
        $package.version -cmatch '^\d+\.\d+\.\d+(?:-[\w.-]+)?$') {
      return [string]$package.version
    }
  } catch { return $null }
}

function Get-PanelLauncherText([string] $File) {
  if (!$File -or ![IO.File]::Exists($File) -or ([IO.FileInfo]$File).Length -gt 8192) { return '' }
  try {
    Assert-PanelPath $File
    return [IO.File]::ReadAllText($File)
  } catch { return '' }
}

function Get-PanelBotEntry([string] $File, [string] $Root) {
  $status = [ordered]@{ source = 'missing'; version = $null }
  if (!$File -or ![IO.File]::Exists($File)) { return $status }
  $status.source = 'unknown'
  $text = Get-PanelLauncherText $File
  $base = [IO.Path]::GetDirectoryName($File)
  if ($text -match '(?m)^node "%~dp0(dynamic-dev-bot\\)?src\\bot\.mjs" %\*\r?$') {
    if ($Matches[1]) { $base = Join-Path $base 'dynamic-dev-bot' }
    $status.source = if ($base -eq $Root) { 'this-package' } else { 'other-checkout' }
  } elseif ($text -match '(?m)^"%~dp0dynamic-dev\.cmd" bot %\*\r?$' -and
      (Get-PanelLauncherText (Join-Path $base 'dynamic-dev.cmd')) -match '"%~dp0\.\.\\bot\\program\\src\\cli\.mjs" %\*') {
    $base = [IO.Path]::GetFullPath((Join-Path $base '../bot/program'))
    $status.source = 'installed'
  } else { return $status }
  $status.version = Get-PanelPackageVersion $base
  return $status
}

function Get-PanelDesktop {
  # Read the bundled executable's version resource without starting Electron.
  $launcher = (Get-Command t3.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  $text = Get-PanelLauncherText $launcher
  if ($text -match '(?m)^if exist "([a-z]:\\[^"\r\n]*\\T3 Code(?: \(Nightly\))?\.exe)" goto run\r?$') {
    $exe = $Matches[1]
    try {
      Assert-PanelPath $exe
      $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe).FileVersion
      if ($version -cmatch '^\d+\.\d+\.\d+[\w.+-]*$') { return $version }
    } catch { return $null }
  }
}

function Get-PanelDependencies {
  foreach ($name in 'git','node','pnpm') {
    $tool = Get-Command $name -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
    $version = $null
    if ($tool -and $tool.Path -match '\.exe$') { $version = $tool.Version.ToString(3) }
    if ($tool -and $name -eq 'pnpm') {
      # Do not run pnpm --version. A shim can install another pnpm into its cache.
      $pkg = Join-Path ([IO.Path]::GetDirectoryName($tool.Path)) 'node_modules/pnpm/package.json'
      try {
        Assert-PanelPath $pkg
        if ([IO.File]::Exists($pkg)) {
          $info = [IO.File]::ReadAllText($pkg) | ConvertFrom-Json
          if ($info.name -ceq 'pnpm' -and $info.version -is [string] -and $info.version -cmatch '^\d+\.\d+\.\d+$') {
            $version = $info.version
          }
        }
      } catch { $version = $null }
    }
    [ordered]@{ name = $name; available = [bool]$tool; version = $version }
  }
  [ordered]@{ name = 'pwsh'; available = $true; version = $PSVersionTable.PSVersion.ToString() }
}

function Get-PanelFileHash([string] $File) {
  $inFile = [IO.File]::OpenRead($File)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash($inFile)).Replace('-','').ToLowerInvariant() }
  finally { $inFile.Dispose(); $sha.Dispose() }
}

function Get-PanelTreeHash([string] $Directory) {
  Assert-PanelPath $Directory
  if (![IO.Directory]::Exists($Directory)) { throw '缺少用于校验的目录。' }
  $lines = [Collections.Generic.List[string]]::new()
  foreach ($file in Get-ChildItem -LiteralPath $Directory -File -Force -Recurse) {
    if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '不支持链接文件。' }
    $name = [IO.Path]::GetRelativePath($Directory,$file.FullName).Replace('\','/')
    $lines.Add("$name" + [char]0 + (Get-PanelFileHash $file.FullName))
  }
  foreach ($folder in Get-ChildItem -LiteralPath $Directory -Directory -Force -Recurse) {
    if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '不支持链接目录。' }
  }
  if (!$lines.Count) { throw '目录没有可用文件。' }
  $lines.Sort([StringComparer]::Ordinal)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes(($lines -join [char]0)))).Replace('-','').ToLowerInvariant() }
  finally { $sha.Dispose() }
}

function Get-PanelInputs([string] $Root, [string] $Commit) {
  $version = Get-PanelPackageVersion $Root
  if (!$version) { throw '缺少本版 package.json，请重新完整解压构建包。' }
  $inputs = [ordered]@{
    format = 1
    botVersion = $version
    upstream = $Commit
    modules = Get-PanelTreeHash (Join-Path $Root 't3/src')
  }
  foreach ($name in 't3/Build-Frontend.ps1','t3/Panel-Checks.ps1','t3/prepare.mjs','t3/port-current.mjs',
      't3/patches/preserve-usage.patch','t3/patches/host-6261108.patch',
      'src/role-memory.mjs','src/knowledge.mjs','src/public-text.mjs','src/archive-wire.mjs') {
    $file = Join-Path $Root $name
    Assert-PanelPath $file
    if (![IO.File]::Exists($file)) { throw "缺少 $name，请完整解压构建包。" }
    $inputs[$name] = Get-PanelFileHash $file
  }
  return $inputs
}

function Test-PanelLayout([string] $Dist) {
  if (!$Dist) { return $false }
  return [IO.File]::Exists((Join-Path $Dist 'index.html')) -and [IO.Directory]::Exists((Join-Path $Dist 'assets'))
}

function Get-PanelBuildState([string] $Target, $Inputs, [string] $Desktop) {
  if (!(Test-Path -LiteralPath $Target)) { return 'new' }
  try {
    $path = Join-Path $Target 'bot-build.json'
    Assert-PanelPath $path
    if (![IO.File]::Exists($path)) { return 'unmanaged' }
    if (([IO.FileInfo]$path).Length -gt 32768) { return 'invalid' }
    $record = [IO.File]::ReadAllText($path) | ConvertFrom-Json -AsHashtable -NoEnumerate
    if ($record -isnot [Collections.IDictionary] -or
        ($record.format -isnot [long] -and $record.format -isnot [int]) -or $record.format -ne 1 -or
        $record.inputs -isnot [Collections.IDictionary] -or $record.inputs.Count -ne $Inputs.Count -or
        $record.checked -isnot [bool] -or $record.distSha256 -isnot [string] -or
        $record.licenseSha256 -isnot [string]) { return 'invalid' }
    if (!$record.checked) { return 'unchecked' }
    if (!$Desktop -or $record.desktop -isnot [string] -or $Desktop -cne $record.desktop) { return 'host-unmatched' }
    foreach ($key in $Inputs.Keys) {
      $value = $record.inputs[$key]
      if ($key -ceq 'format') {
        if ($value -isnot [long] -and $value -isnot [int]) { return 'invalid' }
      } elseif ($value -isnot [string]) { return 'invalid' }
      if ($value -cne $Inputs[$key]) { return 'source-changed' }
    }
    $dist = Join-Path $Target 'dist'
    $license = Join-Path $Target 'LICENSE-T3.txt'
    Assert-PanelPath $license
    if (!(Test-PanelLayout $dist) -or (Get-PanelTreeHash $dist) -cne $record.distSha256 -or
        (Get-PanelFileHash $license) -cne $record.licenseSha256) { return 'damaged' }
    return 'reusable'
  } catch { return 'invalid' }
}
