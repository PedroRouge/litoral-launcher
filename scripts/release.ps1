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

  The private signing key is read from $env:USERPROFILE\.tauri\litoral-launcher.key and is never printed,
  copied into the repo or passed on the command line. Override the location with -KeyPath.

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

# --- in-game invites mod ---------------------------------------------------
# The launcher embeds the Fabric mod (mod/). It needs a full JDK 21 to compile; one is downloaded once into
# %LOCALAPPDATA%\LitoralLauncher-build and reused, so nothing is installed system-wide.
Step 'Building the in-game invites mod'
$jdk = Join-Path $env:LOCALAPPDATA 'LitoralLauncher-build\jdk21'
if (-not (Test-Path (Join-Path $jdk 'bin\javac.exe'))) {
  $work = Join-Path $env:LOCALAPPDATA 'LitoralLauncher-build'
  New-Item -ItemType Directory -Force $work | Out-Null
  $zip = Join-Path $work 'jdk21.zip'
  Invoke-WebRequest -UseBasicParsing 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.5%2B11/OpenJDK21U-jdk_x64_windows_hotspot_21.0.5_11.zip' -OutFile $zip
  Expand-Archive -Path $zip -DestinationPath $work -Force
  Move-Item (Join-Path $work 'jdk-21.0.5+11') $jdk -Force
  Remove-Item $zip
}
$env:JAVA_HOME = $jdk
Push-Location (Join-Path $root 'mod')
try { Invoke-Checked 'mod build' { .\gradlew.bat build --no-daemon --console=plain } } finally { Pop-Location }

Step 'Building and signing (npm run tauri build)'
# The key is passed by environment variable only for this process; it is never echoed.
$env:TAURI_SIGNING_PRIVATE_KEY = [System.IO.File]::ReadAllText($KeyPath)
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''
try {
  Invoke-Checked 'tauri build' { npm run tauri build }
}
finally {
  Remove-Item Env:\TAURI_SIGNING_PRIVATE_KEY -ErrorAction SilentlyContinue
  Remove-Item Env:\TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue
}

Step 'Building the setup window (litoral-installer)'
Invoke-Checked 'installer build' { cargo build --release -p litoral-installer --features custom-protocol }
$setupExe = Join-Path $root 'target\release\litoral-installer.exe'
if (-not (Test-Path $setupExe)) { Fail "Setup window build not found at $setupExe." }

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
