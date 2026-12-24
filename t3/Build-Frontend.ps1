#Requires -Version 7.0
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string] $BuildDirectory,
  [switch] $Check
)
# Prepare a separate, pinned copy of the host. No running T3 instance or
# registry/desktop settings are used, and nothing in an existing tree is replaced.
$ErrorActionPreference = 'Stop'
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BuildDirectory)
$target = [IO.Path]::GetFullPath($target)
if ((Test-Path -LiteralPath $target) -or $target -eq [IO.Path]::GetPathRoot($target)) {
  throw 'Choose a new build directory. Existing folders will not be modified.'
}
$commit = 'b4b620e1445f8589d65af3269d372353a6230e51'
foreach ($name in 'git','node','pnpm') {
  if (!(Get-Command $name -ErrorAction SilentlyContinue)) { throw "Missing command: $name" }
}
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
  if (Test-Path -LiteralPath $dist) { throw 'The destination changed while building.' }
  Copy-Item -LiteralPath (Join-Path $web 'dist') -Destination $dist -Recurse
  [IO.File]::Copy((Join-Path $source 'LICENSE'),(Join-Path $target 'LICENSE-T3.txt'),$false)
  if (!(Test-Path -LiteralPath (Join-Path $dist 'index.html') -PathType Leaf)) { throw 'Missing index.html.' }
  "Bot custom frontend ready for T3 Code"
  "Alt -> View -> Use Custom Frontend..."
  $dist
} finally {
  foreach ($key in $vars) { [Environment]::SetEnvironmentVariable($key,$before[$key]) }
}
