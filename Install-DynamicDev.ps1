[CmdletBinding()]
param(
    [string] $T3Directory = $(if ($env:T3CODE_HOME) { $env:T3CODE_HOME } else { Join-Path $env:USERPROFILE '.t3' })
)

$ErrorActionPreference = 'Stop'
$base = [System.IO.Path]::GetFullPath($T3Directory)
$toolDirectory = Join-Path $base 'dynamic-dev'
$commandDirectory = Join-Path $base 'bin'
$commandFile = Join-Path $commandDirectory 'dynamic-dev.cmd'
if (Test-Path -LiteralPath (Join-Path $base 'bot\installation.json')) {
    throw 'This installation is managed by bot. Use scripts/install.mjs status or rollback first.'
}
$nodePath = (Get-Command node.exe -CommandType Application).Source
$signature = 'rem dynamic-dev local CLI'
if (Test-Path -LiteralPath $commandFile) {
    $previous = Get-Item -LiteralPath $commandFile -Force
    if ($previous.LinkType -or !(Get-Content -LiteralPath $commandFile -Encoding UTF8).Contains($signature)) {
        throw "An unrelated command already exists at $commandFile"
    }
}

# Only ship these offline examples, never local provider snapshots.
# Use an immutable release and switch the launcher only after its self-check.
$files = @('docs/dynamic-dev/GUIDE.md', 'docs/dynamic-dev/WORKFLOW.md', 'docs/dynamic-dev/GLOSSARY.md',
           'docs/dynamic-dev/TASKS.md', 'docs/dynamic-dev/HOST.md', 'docs/dynamic-dev/ROLLBACK.md',
           'docs/dynamic-dev/PILOT.md', 'docs/dynamic-dev/DOCTOR.md', 'docs/dynamic-dev/MODELS.md',
           'docs/dynamic-dev/ROLES.md', 'src/role-contracts.d.ts',
           'package.json', 'LICENSE', 'docs/dynamic-dev/INSTALL.md',
           'src/contracts.d.ts', 'src/task-contracts.d.ts', 'src/host-contracts.d.ts',
           'examples/demo.json', 'examples/structured.json', 'examples/incompatible.json', 'examples/host-fixture.json',
           'panel/view.html', 'panel/DynamicDevPanel.cs')
$webViewVersion = '1.0.4402.50'
$packageHash = 'CE932A5FC2E49A050839434EEC3D31F8FF0B7CB8E2FFCC79CB541B256F4B1F2B'
$modules = Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'src') -File -Filter '*.mjs' | Sort-Object Name
foreach ($module in $modules) {
    & $nodePath --check $module.FullName
    if ($LASTEXITCODE -ne 0) { throw "Syntax check failed for $($module.Name)" }
    $files += "src/$($module.Name)"
}

$manifest = foreach ($file in $files) {
    $checksum = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $file) -Algorithm SHA256).Hash
    "$file $checksum"
}
$digest = [System.Security.Cryptography.SHA256]::Create()
try {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes(($manifest -join "`n") + $packageHash)
    $releaseId = ([BitConverter]::ToString($digest.ComputeHash($bytes))).Replace('-', '').Substring(0, 16).ToLowerInvariant()
} finally {
    $digest.Dispose()
}
$release = Join-Path $toolDirectory "releases\$releaseId"
foreach ($file in $files) {
    $source = Join-Path $PSScriptRoot $file
    $target = Join-Path $release $file
    [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($target))
    if (!(Test-Path -LiteralPath $target)) {
        [System.IO.File]::Copy($source, $target)
    }
    if ((Get-FileHash -LiteralPath $target).Hash -ne (Get-FileHash -LiteralPath $source).Hash) {
        throw "File verification failed for $target"
    }
}

$panel = Join-Path $release 'panel'
$panelExe = Join-Path $panel 'DynamicDevPanel.exe'
$cache = Join-Path $toolDirectory 'packages'
$packageName = "microsoft.web.webview2.$webViewVersion.nupkg"
$package = Join-Path $cache $packageName
[void][System.IO.Directory]::CreateDirectory($cache)
if (!(Test-Path -LiteralPath $package)) {
    $download = "$package.$([Guid]::NewGuid().ToString('N')).tmp"
    try {
        $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$webViewVersion/$packageName"
        Invoke-WebRequest -Uri $url -OutFile $download -UseBasicParsing -TimeoutSec 60
        if ((Get-FileHash -LiteralPath $download).Hash -ne $packageHash) { throw 'WebView2 package verification failed.' }
        [System.IO.File]::Move($download, $package)
    } finally {
        if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download }
    }
}
if ((Get-FileHash -LiteralPath $package).Hash -ne $packageHash) { throw 'Cached WebView2 package verification failed.' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::OpenRead($package)
try {
    foreach ($asset in 'lib/net462/Microsoft.Web.WebView2.Core.dll', 'lib/net462/Microsoft.Web.WebView2.WinForms.dll',
             'runtimes/win-x64/native/WebView2Loader.dll', 'LICENSE.txt', 'NOTICE.txt') {
        $entry = $archive.GetEntry($asset)
        $destination = Join-Path $panel $entry.Name
        if (!(Test-Path -LiteralPath $destination)) {
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destination)
        }
        $sourceStream = $entry.Open()
        try {
            if ((Get-FileHash -InputStream $sourceStream).Hash -ne (Get-FileHash -LiteralPath $destination).Hash) {
                throw "WebView2 file verification failed for $asset"
            }
        } finally { $sourceStream.Dispose() }
    }
} finally { $archive.Dispose() }
if (!(Test-Path -LiteralPath $panelExe)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $compiler /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 "/out:$panelExe" `
        "/reference:$panel\Microsoft.Web.WebView2.Core.dll" "/reference:$panel\Microsoft.Web.WebView2.WinForms.dll" `
        /reference:System.Windows.Forms.dll /reference:System.Drawing.dll (Join-Path $panel 'DynamicDevPanel.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the desktop panel.' }
}

$oldDataDirectory = $env:DYNAMIC_DEV_HOME
$oldConsoleEncoding = [Console]::OutputEncoding
try {
    # A hidden PowerShell process may inherit the OEM code page. Node emits UTF-8.
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $OutputEncoding = [Console]::OutputEncoding
    $cli = Join-Path $release 'src/cli.mjs'
    # A file cannot serve as a data directory. The offline preview must not open SQLite.
    $env:DYNAMIC_DEV_HOME = Join-Path $release 'examples/demo.json'
    $demoOutput = & $nodePath --disable-warning=ExperimentalWarning $cli bot demo --json
    if ($LASTEXITCODE -ne 0) { throw 'The packaged bot preview failed.' }
    $demo = ($demoOutput -join "`n") | ConvertFrom-Json
    if ($demo.preview -isnot [bool] -or !$demo.preview -or
        $demo.executed -isnot [bool] -or $demo.executed -or
        $demo.status -isnot [string] -or $demo.status -cne 'planned') {
        throw 'Unexpected result from the packaged bot preview.'
    }

    # The journal smoke test uses :memory: and must not migrate the live store.
    $taskOutput = & $nodePath --disable-warning=ExperimentalWarning $cli bot task demo --json
    if ($LASTEXITCODE -ne 0) { throw 'Packaged task journal self-check failed.' }
    $taskDemo = ($taskOutput -join "`n") | ConvertFrom-Json
    if ($taskDemo.storage -cne 'memory' -or $taskDemo.state -cne 'completed' -or
        $taskDemo.duplicateDispatch -isnot [bool] -or $taskDemo.duplicateDispatch -or
        $taskDemo.staleAnswerRejected -isnot [bool] -or !$taskDemo.staleAnswerRejected) {
        throw 'Unexpected result from the packaged task journal.'
    }

    # Exercise simulated T3 receipts with only the packaged files readable.
    $hostOutput = & $nodePath --disable-warning=ExperimentalWarning --permission "--allow-fs-read=$release" $cli bot host demo --json
    if ($LASTEXITCODE -ne 0) { throw 'Packaged offline host self-check failed.' }
    $hostDemo = ($hostOutput -join "`n") | ConvertFrom-Json
    if ($hostDemo.storage -isnot [string] -or $hostDemo.storage -cne 'memory' -or
        $hostDemo.state -isnot [string] -or $hostDemo.state -cne 'completed' -or
        $hostDemo.example -isnot [bool] -or !$hostDemo.example -or
        $hostDemo.simulatedReceipts -isnot [bool] -or !$hostDemo.simulatedReceipts -or
        $hostDemo.executed -isnot [bool] -or $hostDemo.executed -or
        $hostDemo.duplicateDispatch -isnot [bool] -or $hostDemo.duplicateDispatch -or
        $hostDemo.recoveryDispatch -isnot [bool] -or $hostDemo.recoveryDispatch -or
        $hostDemo.PSObject.Properties['action']) {
        throw 'Unexpected result from the packaged offline host demo.'
    }

    # Both pilot commands must work offline, including on a stock machine
    # with no task home or provider credentials.
    $panelOutput = & $nodePath --disable-warning=ExperimentalWarning --permission "--allow-fs-read=$release" $cli bot panel demo --json
    if ($LASTEXITCODE -ne 0) { throw 'Panel demo failed.' }
    $panelDemo = ($panelOutput -join "`n") | ConvertFrom-Json
    if (!$panelDemo.pilot -or $panelDemo.tasks.Count -lt 2 -or !$panelDemo.tasks[0].bot) {
        throw 'Unexpected panel data.'
    }
    $findOutput = & $nodePath --disable-warning=ExperimentalWarning --permission "--allow-fs-read=$release" $cli bot find --demo --json 'UI lag'
    if ($LASTEXITCODE -ne 0) { throw 'Local search demo failed.' }
    $findDemo = ($findOutput -join "`n") | ConvertFrom-Json
    if (!$findDemo.demo -or $findDemo.matches.Count -lt 1 -or !$findDemo.matches[0].reasons.Count) {
        throw 'Unexpected search data.'
    }
    $doctorOutput = & $nodePath --disable-warning=ExperimentalWarning --permission "--allow-fs-read=$release" $cli bot doctor --json
    if ($LASTEXITCODE -ne 0) { throw 'Packaged environment check failed.' }
    $doctor = ($doctorOutput -join "`n") | ConvertFrom-Json
    if ($doctor.ok -ne $true -or ($doctor.checks | Where-Object id -eq 'desktop').status -cne 'ok') {
        throw 'Unexpected desktop installation.'
    }
    $selectionOutput = & $nodePath --disable-warning=ExperimentalWarning --permission "--allow-fs-read=$release" $cli bot use review kite/glide-1 --from demo --json
    if ($LASTEXITCODE -ne 0) { throw 'Packaged model choice demo failed.' }
    $selection = ($selectionOutput -join "`n") | ConvertFrom-Json
    if (!$selection.example -or $selection.written -or $selection.executed -or $selection.mayDispatch -or
        $selection.preview.roles.review.selected.model -cne 'glide-1') {
        throw 'Unexpected model choice demo.'
    }
    $roleOutput = & $nodePath --disable-warning=ExperimentalWarning --permission "--allow-fs-read=$release" $cli bot role demo --json
    if ($LASTEXITCODE -ne 0) { throw 'Packaged role demo failed.' }
    $roleDemo = ($roleOutput -join "`n") | ConvertFrom-Json
    if (!$roleDemo.example -or !$roleDemo.contextOnly -or $roleDemo.written -or $roleDemo.executed -or
        $roleDemo.mayDispatch -or $roleDemo.action -or $roleDemo.entries.Count -ne 2) {
        throw 'Unexpected role context.'
    }
    $env:DYNAMIC_DEV_HOME = $toolDirectory
    & $nodePath --disable-warning=ExperimentalWarning $cli doctor
    if ($LASTEXITCODE -ne 0) { throw 'The dynamic-dev self-check failed.' }
} finally {
    $env:DYNAMIC_DEV_HOME = $oldDataDirectory
    [Console]::OutputEncoding = $oldConsoleEncoding
}

[void][System.IO.Directory]::CreateDirectory($commandDirectory)
$launcher = @'
@echo off
rem dynamic-dev local CLI
setlocal EnableExtensions DisableDelayedExpansion
if not defined DYNAMIC_DEV_HOME set "DYNAMIC_DEV_HOME=%~dp0..\dynamic-dev"
node --disable-warning=ExperimentalWarning "%~dp0..\dynamic-dev\releases\RELEASE_ID\src\cli.mjs" %*
exit /b %errorlevel%
'@
$launcher = ($launcher.Replace('RELEASE_ID', $releaseId) -replace '\r?\n', "`r`n") + "`r`n"
$temporary = "$commandFile.$([Guid]::NewGuid().ToString('N')).tmp"
try {
    [System.IO.File]::WriteAllText($temporary, $launcher, [System.Text.Encoding]::ASCII)
    if ([System.IO.File]::Exists($commandFile)) {
        [System.IO.File]::Replace($temporary, $commandFile, [System.Management.Automation.Language.NullString]::Value)
    } else {
        [System.IO.File]::Move($temporary, $commandFile)
    }
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
}
Write-Output "Installed $commandFile"
