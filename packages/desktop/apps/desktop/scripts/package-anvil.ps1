# Builds Anvil Code's Windows one-click installer (Anvil-Code-<ver>-windows-<arch>-setup.exe)
# and portable ZIP archive with the isolated Anvil Code server (opencode-cli.exe) bundled.
param(
    [string] $Out = '',
    [ValidateSet('x64', 'arm64')] [string] $Arch = 'x64',
    [string] $AppVersion = '2.5.1',
    [string] $CliVersion = '',
    [switch] $SkipInstall
)
$ErrorActionPreference = 'Stop'

$desktopDir = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$repoDir = (Resolve-Path (Join-Path $desktopDir '../..')).Path
if (-not $env:OPENCODE_RUNE_COMMIT) { $env:OPENCODE_RUNE_COMMIT = git -C $repoDir rev-parse HEAD }
if ($env:OPENCODE_RUNE_COMMIT -notmatch '^[a-f0-9]{40}$') { throw 'Missing build commit' }
if (-not $CliVersion) { $CliVersion = "$AppVersion-anvil.3.g$($env:OPENCODE_RUNE_COMMIT.Substring(0,12))" }
if (-not $Out) {
    $Out = Join-Path (Split-Path -Parent $repoDir) 'dist-win'
}
New-Item -ItemType Directory -Force $Out | Out-Null
$Out = (Resolve-Path $Out).Path

$cliDir = Join-Path $repoDir 'packages/cli'
Push-Location $cliDir
try {
    $env:OPENCODE_CHANNEL = 'anvil'
    $env:OPENCODE_VERSION = $CliVersion
    $buildArgs = @('run', 'script/build.ts', '--single', '--skip-web-ui')
    if ($SkipInstall) { $buildArgs += '--skip-install' }
    & bun @buildArgs
    if ($LASTEXITCODE -ne 0) { throw "bun $($buildArgs -join ' ') failed" }
} finally {
    Remove-Item Env:OPENCODE_CHANNEL -ErrorAction SilentlyContinue
    Remove-Item Env:OPENCODE_VERSION -ErrorAction SilentlyContinue
    Pop-Location
}

$cliExe = Join-Path $cliDir "dist/cli-windows-$Arch/bin/opencode.exe"
if (-not (Test-Path -LiteralPath $cliExe -PathType Leaf)) {
    throw "Expected bundled CLI binary at $cliExe"
}

$env:OPENCODE_RUNE_BUNDLE_I18N = '1'
$env:OPENCODE_RUNE_BUILD_CHANNEL = 'stable'
$env:OPENCODE_RUNE_BUNDLE_ID = 'com.anvilcode.desktop'
$env:OPENCODE_RUNE_WINDOW_TITLE = 'Anvil Code'
$env:OPENCODE_RUNE_URL_SCHEME = 'anvilcode'
$env:OPENCODE_RUNE_VERSION = $AppVersion
$env:OPENCODE_RUNE_LOCAL_CLI = $cliExe
$env:OPENCODE_RUNE_CLI_VERSION = $CliVersion

Push-Location $desktopDir
try {
    & (Join-Path $desktopDir 'apps/installer/scripts/package.ps1') -Out $Out -Profile release-thin -Arch $Arch -NoPgo
    if ($LASTEXITCODE -ne 0) { throw 'package.ps1 failed' }
} finally {
    Remove-Item Env:OPENCODE_RUNE_LOCAL_CLI -ErrorAction SilentlyContinue
    Remove-Item Env:OPENCODE_RUNE_CLI_VERSION -ErrorAction SilentlyContinue
    Pop-Location
}

Write-Host "Packaged Windows artifacts in $Out"
