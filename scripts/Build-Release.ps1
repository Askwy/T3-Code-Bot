#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string] $OutputDirectory,
    [switch] $Windows,
    [switch] $Panel,
    [string] $WebView2Package
)

$ErrorActionPreference = 'Stop'
$sourceRoot = [IO.Path]::GetDirectoryName($PSScriptRoot)

function Resolve-BuildPath([string] $Value) {
    if ([string]::IsNullOrWhiteSpace($Value)) { throw 'A local filesystem path is required.' }
    $provider = $drive = $null
    $path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath(
        $Value, [ref]$provider, [ref]$drive)
    if ($provider.Name -ne 'FileSystem' -or ($IsWindows -and
            ($path -notmatch '^[A-Za-z]:\\' -or $path.Substring(2).Contains(':')))) {
        throw 'Use a local filesystem path.'
    }
    return [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($path))
}

function Assert-ReleaseItem([string] $Path, [bool] $Directory) {
    $item = Get-Item -Force -LiteralPath $Path
    if ($item.PSIsContainer -ne $Directory -or $item.LinkType -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a regular file or directory without links: $Path"
    }
}

# Check ancestors before entering a source, output or cache directory.
function Assert-BuildDirectory([string] $Path) {
    $parent = [IO.Path]::GetDirectoryName($Path)
    if ($parent) { Assert-BuildDirectory $parent }
    Assert-ReleaseItem $Path $true
}

function New-BotArchive([string] $Path, [hashtable] $Entries) {
    $zip = [IO.Compression.ZipFile]::Open($Path, [IO.Compression.ZipArchiveMode]::Create)
    try {
        $names = [string[]]$Entries.Keys
        [array]::Sort($names, [StringComparer]::Ordinal)
        foreach ($name in $names) {
            $entry = $zip.CreateEntry("bot/$name", [IO.Compression.CompressionLevel]::Optimal)
            # Keep source builds independent of checkout order and local file times.
            $entry.LastWriteTime = [DateTimeOffset]::new(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
            $inputFile = [IO.File]::OpenRead($Entries[$name])
            try {
                $stream = $entry.Open()
                try { $inputFile.CopyTo($stream) } finally { $stream.Dispose() }
            } finally { $inputFile.Dispose() }
        }
    } finally { $zip.Dispose() }
}

function Get-DesktopAssets([string] $Source, [string] $InstallRoot, [string] $Package) {
    $installer = Join-Path $Source 'Install-DynamicDev.ps1'
    if ($Package) {
        # Derive the pinned version from the same installer that verifies the cached SHA-256.
        $match = [regex]::Match([IO.File]::ReadAllText($installer), '(?m)^\$webViewVersion\s*=\s*''([\d.]+)''\s*$')
        if (!$match.Success) { throw 'WebView2 version not found in the installer.' }
        $cache = Join-Path $InstallRoot 'dynamic-dev/packages'
        [void][IO.Directory]::CreateDirectory($cache)
        [IO.File]::Copy($Package, (Join-Path $cache "microsoft.web.webview2.$($match.Groups[1].Value).nupkg"), $false)
    }
    & $installer -T3Directory $InstallRoot | Out-Null
    $releases = @(Get-ChildItem -LiteralPath (Join-Path $InstallRoot 'dynamic-dev/releases') -Directory)
    if ($releases.Count -ne 1) { throw 'Expected one isolated desktop build.' }
    $panel = Join-Path $releases[0].FullName 'panel'
    Assert-BuildDirectory $panel
    $assets = @{}
    foreach ($name in 'DynamicDevPanel.exe', 'WebView2Loader.dll', 'Microsoft.Web.WebView2.Core.dll',
        'Microsoft.Web.WebView2.WinForms.dll', 'LICENSE.txt', 'NOTICE.txt') {
        $file = Join-Path $panel $name
        Assert-ReleaseItem $file $false
        $assets["panel/$name"] = $file
    }
    return $assets
}

$dest = Resolve-BuildPath $OutputDirectory
Assert-BuildDirectory $sourceRoot
Assert-BuildDirectory $dest
if (!$IsWindows -and $Windows) { throw 'The Windows desktop build requires Windows.' }
if ($PSBoundParameters.ContainsKey('WebView2Package')) {
    if (!$Windows) { throw '-WebView2Package requires -Windows.' }
    $WebView2Package = Resolve-BuildPath $WebView2Package
    Assert-BuildDirectory ([IO.Path]::GetDirectoryName($WebView2Package))
    Assert-ReleaseItem $WebView2Package $false
}

$manifestPath = Join-Path $sourceRoot 'package.json'
Assert-ReleaseItem $manifestPath $false
$manifest = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
if ($manifest.name -cne 'bot' -or $manifest.version -isnot [string] -or
    $manifest.version -cnotmatch '\A[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?\z') { throw 'Invalid bot release version.' }

# Include the local guides linked from the panel, collaboration and rollback instructions.
$panelDocs = @('docs/PERFORMANCE.md', 'docs/ARCHIVE.md', 'docs/KNOWLEDGE.md', 'docs/COLLABORATION.md', 'docs/PANEL-SETUP.md',
    'docs/dynamic-dev/DOCTOR.md', 'docs/dynamic-dev/GLOSSARY.md', 'docs/dynamic-dev/GUIDE.md',
    'docs/dynamic-dev/HOST.md', 'docs/dynamic-dev/INSTALL.md', 'docs/dynamic-dev/MODELS.md',
    'docs/dynamic-dev/PILOT.md', 'docs/dynamic-dev/ROLES.md', 'docs/dynamic-dev/ROLLBACK.md',
    'docs/dynamic-dev/TASKS.md', 'docs/dynamic-dev/WORKFLOW.md')
# Only known directories and specific offline samples are eligible. Do not walk the checkout.
$fixed = $panelDocs + @('.gitignore', '.gitattributes', 'AGENTS.md', 'bot.cmd', 'GLOSSARY-MAP.md',
    'Install-DynamicDev.ps1', 'package.json', 'README.md', 'scripts/Build-Release.ps1', 'scripts/evaluate-recall.mjs',
    'scripts/benchmark-performance.mjs',
    'docs/BUILD.md', 'docs/P0.md', 'docs/P2.md', 'docs/P3.md', 'docs/P4.md', 'docs/P5.md', 'docs/SOAK.md', 'docs/V1.md',
    'docs/role-workspace.png', 'docs/role-dock.png', 'docs/role-split.png', 'docs/role-float.png',
    'examples/README.md', 'examples/demo.json', 'examples/structured.json',
    'examples/incompatible.json', 'examples/host-fixture.json', 'panel/DynamicDevPanel.cs', 'panel/view.html')
$patterns = @{
    'src' = '\.(mjs|d\.ts)$'
    'test' = '\.test\.mjs$'
    'tests' = '\.test\.mjs$'
}
foreach ($folder in (@($patterns.Keys) + @('docs', 'docs/dynamic-dev', 'examples', 'panel', 'scripts'))) {
    Assert-BuildDirectory (Join-Path $sourceRoot $folder)
}
# Keep the explicit role-profile warning even though only named guides can enter the archive.
foreach ($folder in 'docs', 'docs/dynamic-dev') {
    foreach ($name in 'SOUL.md', 'MEMORY.md') {
        if (Test-Path -LiteralPath (Join-Path $sourceRoot $folder $name)) {
            throw "Unexpected release filename: $name"
        }
    }
}
$relative = [IO.Path]::GetRelativePath($sourceRoot, $dest).Replace('\', '/')
if ($dest -eq [IO.Path]::GetPathRoot($dest) -or $dest -match '(^|[\\/])\.git([\\/]|$)' -or
    $relative -match '^(\.|src|test|tests|docs|examples|panel|scripts|t3)(/|$)') {
    throw 'Choose a dedicated output directory outside the source files.'
}
foreach ($name in 'README.en.md', 'CHANGELOG.md', 'SECURITY.md', 'KNOWN_ISSUES.md', 'LICENSE', 'scripts/soak.mjs', 'scripts/install.mjs') {
    if (Test-Path -LiteralPath (Join-Path $sourceRoot $name)) { $fixed += $name }
}
# Only the extension layer is distributed here. Do not collect upstream,
# local browser profiles, captured conversations or a user's active frontend.
foreach ($folder in 't3','t3/src','t3/src/core','t3/patches') {
    Assert-BuildDirectory (Join-Path $sourceRoot $folder)
}
$fixed += @('t3/README.md','t3/prepare.mjs','t3/Build-Frontend.ps1','t3/Build-Panel.cmd','t3/LICENSE-T3.txt',
    't3/Panel-Checks.ps1','t3/port-current.mjs','t3/patches/host-6261108.patch',
    't3/src/archive.ts','t3/src/ArchiveDialog.tsx','t3/src/core/archive-wire.d.mts','t3/src/archive.browser.test.tsx',
    't3/src/core/knowledge.d.mts','t3/src/KnowledgeEditor.tsx','t3/src/Knowledge.browser.test.tsx',
    't3/src/Recall.tsx','t3/src/Recall.browser.test.tsx','t3/src/knowledge.test.ts',
    't3/src/modelDefaults.tsx','t3/src/modelDefaults.css','t3/src/modelDefaults.test.ts','t3/src/modelDefaults.browser.test.tsx',
    't3/src/recovery.ts','t3/src/recovery.test.ts',
    't3/src/HandoffDialog.tsx','t3/src/handoff.ts','t3/src/handoff.css',
    't3/src/handoff.test.ts','t3/src/handoff.browser.test.tsx',
    't3/src/PortfolioPanel.tsx','t3/src/ProjectPortfolio.tsx','t3/src/Portfolio.browser.test.tsx','t3/src/portfolio.ts','t3/src/portfolio.css',
    't3/src/portfolio.test.ts','t3/src/PortfolioBridge.browser.test.tsx',
    't3/src/Board.tsx','t3/src/boardState.ts','t3/src/boardBridge.ts','t3/src/board.css',
    't3/src/board.test.ts','t3/src/Board.browser.test.tsx',
    't3/src/collaboration.ts','t3/src/collaboration.test.ts','t3/src/collaboration.css','t3/src/Collaboration.browser.test.tsx',
    't3/patches/preserve-usage.patch','t3/patches/README.md','t3/src/core/role-memory.d.mts',
    't3/src/Avatar.tsx','t3/src/avatars.svg','t3/src/entry.css','t3/src/entry.tsx','t3/src/host.ts',
    't3/src/host.test.ts','t3/src/Inspector.tsx','t3/src/inspector.css','t3/src/RoleChat.tsx',
    't3/src/rooms.ts','t3/src/storage.ts','t3/src/storage.test.ts','t3/src/workspace.css',
    't3/src/Workspace.tsx','t3/src/Bot.browser.test.tsx','t3/src/Rooms.browser.test.tsx')
# The direct question UI and group meetings share the same source modules.
$fixed += @('t3/src/Meeting.tsx','t3/src/meeting.css','t3/src/meetingState.ts','t3/src/meeting.test.ts',
    't3/src/autoMeeting.ts', 't3/src/autoMeeting.test.ts', 't3/src/MeetingSetup.tsx', 't3/src/MeetingRoom.tsx',
    't3/src/MeetingRecords.tsx', 't3/src/meetingJournal.ts', 't3/src/meetingJournal.test.ts', 't3/src/AutoMeeting.browser.test.tsx',
    't3/src/RoundTable.tsx', 't3/src/roundTable.css', 't3/src/MeetingCompare.tsx', 't3/src/MeetingCompare.browser.test.tsx',
    't3/src/meetingCompare.css', 't3/src/meetingDusk.svg',
    't3/src/Meeting.browser.test.tsx','t3/src/discussion.ts','t3/src/discussion.test.ts')
foreach ($folder in $patterns.Keys) {
    foreach ($file in Get-ChildItem -LiteralPath (Join-Path $sourceRoot $folder) -Force -File) {
        if ($file.Name -cnotmatch $patterns[$folder] -or $file.Name.StartsWith('.')) { continue }
        if ($file.Name -notmatch '\A[\p{L}\p{N}][\p{L}\p{N} ._-]*\z' -or
            $file.Name -match '(^|\.)(tmp|temp|bak|private|local|snapshot)\.') {
            throw "Unexpected release filename: $($file.Name)"
        }
        $fixed += "$folder/$($file.Name)"
    }
}
$missing = $fixed.Where({ ![IO.File]::Exists((Join-Path $sourceRoot $_)) })
if ('src/knowledge.mjs' -notin $fixed) { throw 'Missing release files: src/knowledge.mjs' }
if ($missing.Count) { throw "Missing release files: $($missing -join ', ')" }
$files = @{}
foreach ($name in $fixed) {
    $file = Join-Path $sourceRoot $name
    Assert-ReleaseItem $file $false
    $files.Add($name, $file)
}

$sourceName = "bot-$($manifest.version).zip"
$desktopName = "bot-$($manifest.version)-win-x64.zip"
$artifacts = @($sourceName, 'bot-panel.html')
if ($Windows) { $artifacts += $desktopName }
if ($Panel) {
    $panelName = "bot-$($manifest.version)-t3.zip"
    $artifacts += $panelName
}
$allNames = $artifacts + 'SHA256SUMS.txt'
foreach ($name in $allNames) {
    if (Test-Path -LiteralPath (Join-Path $dest $name)) { throw "Output already exists: $name" }
}

$work = Join-Path $dest ('.bot-release-' + [guid]::NewGuid().ToString('N'))
$previous = @{}
[void](New-Item -Path $work -ItemType Directory)
try {
    $archive = Join-Path $work $sourceName
    New-BotArchive $archive $files
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $work)
    $tree = Join-Path $work 'bot'
    foreach ($name in $fixed) {
        $unpacked = Join-Path $tree $name
        if ((Get-FileHash -LiteralPath $files[$name]).Hash -ne (Get-FileHash -LiteralPath $unpacked).Hash) {
            throw "Source changed during packaging: $name"
        }
        $files[$name] = $unpacked
    }

    $isolated = Join-Path $work 't3'
    $environment = @{
        'T3CODE_HOME' = $isolated
        'T3CODE_THREAD_ID' = $null
        'DYNAMIC_DEV_HOME' = (Join-Path $work 'data')
        'DYNAMIC_DEV_CODEX_DIR' = (Join-Path $work 'codex')
    }
    foreach ($key in $environment.Keys) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key)
        [Environment]::SetEnvironmentVariable($key, $environment[$key])
    }

    $sample = Join-Path $work 'bot-panel.html'
    $node = Get-Command node -CommandType Application | Select-Object -First 1 -ExpandProperty Source
    $cliVersion = & $node --permission "--allow-fs-read=$tree" $files['src/bot.mjs'] --version
    if ($LASTEXITCODE -ne 0 -or $cliVersion -isnot [string] -or $cliVersion -cne "bot $($manifest.version)") {
        throw 'Packaged CLI version does not match the release manifest.'
    }
    & $node --disable-warning=ExperimentalWarning --permission "--allow-fs-read=$tree" "--allow-fs-write=$sample" `
        $files['src/bot.mjs'] panel demo --snapshot $sample | Out-Null
    if ($LASTEXITCODE -ne 0 -or ![IO.File]::Exists($sample)) { throw 'Offline panel export failed.' }
    if ($Windows) {
        $assets = Get-DesktopAssets $tree $isolated $WebView2Package
        $assets['bot-panel.html'] = $sample
        New-BotArchive (Join-Path $work $desktopName) ($files + $assets)
    }

    if ($Panel) {
        # Include the source CLI so optional pairing always uses this version.
        $bundle = @{}
        foreach ($name in $files.Keys) {
            if ($name -match '^(t3/|src/|examples/)' -or $name -in $panelDocs -or $name -in @(
                'LICENSE','bot.cmd','package.json','SECURITY.md','KNOWN_ISSUES.md','panel/view.html','scripts/evaluate-recall.mjs',
                'scripts/benchmark-performance.mjs'
            )) { $bundle[$name] = $files[$name] }
        }
        New-BotArchive (Join-Path $work $panelName) $bundle
    }

    $sums = foreach ($name in $artifacts) {
        $hash = (Get-FileHash -LiteralPath (Join-Path $work $name) -Algorithm SHA256).Hash.ToLowerInvariant()
        "$hash  $name"
    }
    [IO.File]::WriteAllText((Join-Path $work 'SHA256SUMS.txt'), ($sums -join "`n") + "`n")
    foreach ($name in $allNames) {
        # File.Move with two arguments never replaces an existing destination.
        [IO.File]::Move((Join-Path $work $name), (Join-Path $dest $name))
    }
    $sums
} finally {
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key, $previous[$key]) }
    Assert-BuildDirectory $work
    $actual = (Resolve-Path -LiteralPath $work).ProviderPath
    if ($actual -ne $work -or [IO.Path]::GetDirectoryName($actual) -ne $dest -or
        [IO.Path]::GetFileName($actual) -cnotmatch '^\.bot-release-[a-f0-9]{32}$' -or
        (Get-ChildItem -LiteralPath $actual -Recurse -Force -Attributes ReparsePoint)) {
        throw 'Refusing to remove an unexpected staging path.'
    }
    Remove-Item -LiteralPath $actual -Force -Recurse
}
