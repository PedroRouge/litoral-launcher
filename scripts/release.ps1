<#
.SYNOPSIS
  Builds, signs and publishes a Litoral Launcher release to GitHub Releases.

.DESCRIPTION
  1. Sets -Version in package.json, ui/package.json, Cargo.toml (workspace) and src-tauri/tauri.conf.json.
  2. Installs dependencies (npm ci) and runs `npm run tauri build` signed with the updater key.
  3. Writes dist-installers/latest.json (Tauri v2 updater format) pointing at the release asset.
  4. Creates the GitHub release vX.Y.Z with `gh` and uploads the setup .exe, its .sig and latest.json.

  The installed launcher checks:
  https://github.com/PedroRouge/litoral-launcher/releases/latest/download/latest.json

  Windows only. It publishes a latest.json with the windows-x86_64 entry alone. The Linux packages
  (deb, rpm, AppImage) and their latest.json entries come from .github/workflows/release.yml, whose
  Linux job needs Ubuntu: see docs/LINUX.md. A release made with this script has no Linux packages
  until that workflow runs for the same tag.

  The private signing key is read from $env:USERPROFILE\.tauri\litoral-launcher.key and is never printed,
  copied into the repo or passed on the command line. Override the location with -KeyPath.

.NOTES
  Authenticode signing (removes the SmartScreen warning) is optional and configured only through
  environment variables, see scripts/sign-file.ps1 and docs/SIGNING.md. Without LITORAL_SIGN_MODE the
  release is built unsigned exactly as before. Because Tauri computes the updater signature (.sig) over the
  final .exe, the installer is Authenticode-signed DURING the build (signCommand), never afterwards.

.PARAMETER Version
  New semantic version, for example 0.1.1 (no leading "v").

.PARAMETER Notes
  Release notes shown to users in Settings > Updates. Defaults to "Litoral Launcher <Version>".

.PARAMETER Repo
  GitHub repository (owner/name). Default: PedroRouge/litoral-launcher.

.PARAMETER KeyPath
  Path to the updater private key. Default: $env:USERPROFILE\.tauri\litoral-launcher.key

.PARAMETER DryRun
  Does everything except the GitHub upload (version bump, build, signing, latest.json).

.PARAMETER SkipInstall
  Skip `npm ci` (faster repeated runs).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\release.ps1 -Version 0.1.1 -Notes "Faster startup" -DryRun
  powershell -ExecutionPolicy Bypass -File scripts\release.ps1 -Version 0.1.1 -Notes "Faster startup"
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$')]
  [string]$Version,
  [string]$Notes,
  [string]$Repo = 'PedroRouge/litoral-launcher',
  [string]$KeyPath = (Join-Path $env:USERPROFILE '.tauri\litoral-launcher.key'),
  [switch]$DryRun,
  [switch]$SkipInstall
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Fail([string]$Message) {
  Write-Host "ERROR: $Message" -ForegroundColor Red
  exit 1
}

function Step([string]$Message) {
  Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding $false))
}

function Invoke-Checked([string]$What, [scriptblock]$Block) {
  & $Block
  if ($LASTEXITCODE -ne 0) { Fail "$What failed (exit code $LASTEXITCODE)." }
}

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$tag = "v$Version"
if (-not $Notes) { $Notes = "Litoral Launcher $Version" }

# --- preflight -------------------------------------------------------------
Step 'Preflight'
if (-not (Test-Path $KeyPath -PathType Leaf)) {
  Fail "Updater signing key not found at '$KeyPath'. Generate it with: npx tauri signer generate -w `"$KeyPath`" (keep it outside the repo)."
}
foreach ($tool in 'node', 'npm', 'cargo') {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Fail "'$tool' is not on PATH." }
}
if (-not $DryRun) {
  if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { Fail "GitHub CLI 'gh' is not installed. Install it from https://cli.github.com/ or use -DryRun." }
  # Windows PowerShell 5.1 turns any native stderr output into an exception under 'Stop'
  # ("release not found" is the expected answer here), so relax it for these two probes.
  $ErrorActionPreference = 'Continue'
  & gh auth status *> $null
  $ghAuth = $LASTEXITCODE
  & gh release view $tag --repo $Repo *> $null
  $ghRelease = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if ($ghAuth -ne 0) { Fail "'gh' is not signed in. Run: gh auth login" }
  if ($ghRelease -eq 0) { Fail "Release $tag already exists in $Repo." }
}

# --- 1. version bump --------------------------------------------------------
Step "Setting version $Version"

function Set-JsonVersion([string]$Path) {
  $text = [System.IO.File]::ReadAllText($Path)
  $updated = [regex]::Replace($text, '("version"\s*:\s*)"[^"]*"', "`${1}`"$Version`"", 1)
  if ($updated -eq $text -and $text -notmatch [regex]::Escape("`"$Version`"")) { Fail "No version field found in $Path." }
  Write-Utf8NoBom $Path $updated
}
Set-JsonVersion (Join-Path $root 'package.json')
Set-JsonVersion (Join-Path $root 'ui\package.json')
Set-JsonVersion (Join-Path $root 'src-tauri\tauri.conf.json')

$cargoToml = Join-Path $root 'Cargo.toml'
$cargoText = [System.IO.File]::ReadAllText($cargoToml)
$cargoNew = [regex]::Replace($cargoText, '(?m)(\[workspace\.package\][^\[]*?\nversion\s*=\s*)"[^"]*"', "`${1}`"$Version`"", 1)
if ($cargoNew -eq $cargoText -and $cargoText -notmatch ('version\s*=\s*"' + [regex]::Escape($Version) + '"')) { Fail 'Could not update [workspace.package] version in Cargo.toml.' }
Write-Utf8NoBom $cargoToml $cargoNew

# --- 2. build ----------------------------------------------------------------
if (-not $SkipInstall) {
  Step 'npm ci'
  Invoke-Checked 'npm ci (root)' { npm ci --no-audit --no-fund }
  Invoke-Checked 'npm ci (ui)' { npm --prefix ui ci --no-audit --no-fund }
}
else {
  # A skipped install must not break the build when a dependency was added since the last one.
  $uiLock = Join-Path $root 'ui\package-lock.json'
  $uiInstalled = Join-Path $root 'ui\node_modules\.package-lock.json'
  if (-not (Test-Path $uiInstalled) -or (Get-Item $uiLock).LastWriteTime -gt (Get-Item $uiInstalled).LastWriteTime) {
    Step 'UI dependencies changed: npm ci (ui)'
    Invoke-Checked 'npm ci (ui)' { npm --prefix ui ci --no-audit --no-fund }
  }
}

Step 'Building and signing (npm run tauri build)'
# The key is passed by environment variable only for this process; it is never echoed.
$env:TAURI_SIGNING_PRIVATE_KEY = [System.IO.File]::ReadAllText($KeyPath)
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''
if ($env:LITORAL_SIGN_ENV_FILE -and (Test-Path $env:LITORAL_SIGN_ENV_FILE -PathType Leaf)) {
  foreach ($line in Get-Content $env:LITORAL_SIGN_ENV_FILE) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$' -and -not $line.TrimStart().StartsWith('#')) {
      [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2].Trim('"'), 'Process')
    }
  }
}
$signMode = if ($env:LITORAL_SIGN_MODE) { $env:LITORAL_SIGN_MODE.ToLowerInvariant() } else { 'none' }
$signScript = Join-Path $PSScriptRoot 'sign-file.ps1'
$signConfig = $null
$tauriArgs = @()
if ($signMode -ne 'none') {
  Step "Authenticode signing enabled (mode: $signMode)"
  # Tauri calls this for the app exe, the uninstaller and the NSIS setup, before it makes the updater .sig.
  $signConfig = Join-Path ([System.IO.Path]::GetTempPath()) "litoral-sign-$([guid]::NewGuid().ToString('N')).json"
  $cfg = [ordered]@{ bundle = [ordered]@{ windows = [ordered]@{ signCommand = [ordered]@{
    cmd  = 'powershell'
    args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $signScript, '%1')
  } } } }
  Write-Utf8NoBom $signConfig ($cfg | ConvertTo-Json -Depth 8)
  $tauriArgs = @('--config', $signConfig)
}
else {
  Write-Host 'Authenticode signing not configured: the installer will be unsigned (see docs/SIGNING.md).' -ForegroundColor Yellow
}
try {
  Invoke-Checked 'tauri build' { npm run tauri build -- @tauriArgs }
}
finally {
  if ($signConfig) { Remove-Item $signConfig -ErrorAction SilentlyContinue }
  Remove-Item Env:\TAURI_SIGNING_PRIVATE_KEY -ErrorAction SilentlyContinue
  Remove-Item Env:\TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue
}

Step 'Building the setup window (litoral-installer)'
Invoke-Checked 'installer build' { cargo build --release -p litoral-installer --features custom-protocol }
$setupExe = Join-Path $root 'target\release\litoral-installer.exe'
if (-not (Test-Path $setupExe)) { Fail "Setup window build not found at $setupExe." }
if ($signMode -ne 'none') {
  # The bootstrap setup has no updater signature, so it can be signed after the build.
  Invoke-Checked 'signing litoral-installer.exe' { & powershell -NoProfile -ExecutionPolicy Bypass -File $signScript $setupExe }
}

# --- 3. artifacts + latest.json ---------------------------------------------
Step 'Collecting artifacts'
$nsisDir = Join-Path $root 'target\release\bundle\nsis'
$setup = Get-ChildItem $nsisDir -Filter "*_${Version}_x64-setup.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $setup) { Fail "Installer for $Version not found in $nsisDir." }
$sig = Get-Item "$($setup.FullName).sig" -ErrorAction SilentlyContinue
if (-not $sig) { Fail "Signature file '$($setup.Name).sig' not found. Is bundle.createUpdaterArtifacts enabled and the key valid?" }

$out = Join-Path $root 'dist-installers'
New-Item -ItemType Directory -Force $out | Out-Null
# GitHub turns spaces in asset names into dots; use a space-free name so the URL in latest.json is exact.
$assetName = "Litoral-Launcher_${Version}_x64-setup.exe"
Copy-Item $setup.FullName (Join-Path $out $assetName) -Force
Copy-Item $sig.FullName (Join-Path $out "$assetName.sig") -Force
# Stable name: the website's /download always serves this one.
$bootstrapName = 'Litoral-Launcher-Setup.exe'
Copy-Item $setupExe (Join-Path $out $bootstrapName) -Force

$signature = ([System.IO.File]::ReadAllText($sig.FullName)).Trim()
$latest = [ordered]@{
  version   = $Version
  notes     = $Notes
  pub_date  = (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
  platforms = [ordered]@{
    'windows-x86_64' = [ordered]@{
      signature = $signature
      url       = "https://github.com/$Repo/releases/download/$tag/$assetName"
    }
  }
}
$latestPath = Join-Path $out 'latest.json'
Write-Utf8NoBom $latestPath (($latest | ConvertTo-Json -Depth 6) + "`n")
Write-Host "Installer : $(Join-Path $out $assetName) ($([math]::Round((Get-Item (Join-Path $out $assetName)).Length / 1MB, 1)) MB)"
Write-Host "latest.json: $latestPath"

# --- 4. publish ---------------------------------------------------------------
if ($DryRun) {
  Write-Host "Dry run: nothing was uploaded. Version files are already set to $Version." -ForegroundColor Yellow
  exit 0
}

Step "Creating GitHub release $tag"
Invoke-Checked 'gh release create' {
  gh release create $tag (Join-Path $out $assetName) (Join-Path $out "$assetName.sig") (Join-Path $out $bootstrapName) $latestPath `
    --repo $Repo --title "Litoral Launcher $Version" --notes $Notes
}
Write-Host "Released ${tag}: https://github.com/$Repo/releases/tag/$tag" -ForegroundColor Green
$dirty = (& git status --porcelain -- package.json ui/package.json src-tauri/tauri.conf.json Cargo.toml) | Out-String
if ($dirty.Trim()) { Write-Host "Reminder: the version files changed. Commit them (or bump them in a PR before releasing) so main matches $tag." -ForegroundColor Yellow }
