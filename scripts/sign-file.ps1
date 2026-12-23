<#
.SYNOPSIS
  Authenticode-signs ONE file. Called by Tauri (bundle.windows.signCommand) and by release.ps1.
  Does nothing (exit 0) when no signing mode is configured, so unsigned builds keep working.

.DESCRIPTION
  Configuration only through environment variables (or a file outside the repo, see LITORAL_SIGN_ENV_FILE).
  Secrets are never printed and never stored in the repo.

    LITORAL_SIGN_MODE        none (default) | azure | pfx
    LITORAL_SIGN_ENV_FILE    optional: file with KEY=VALUE lines loaded before reading the variables below

  mode = azure  (Azure Artifact Signing, formerly Trusted Signing)
    LITORAL_SIGN_DLIB        path to Azure.CodeSigning.Dlib.dll
    LITORAL_SIGN_METADATA    path to metadata.json (Endpoint, CodeSigningAccountName, CertificateProfileName)
    AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET   service principal used by the dlib

  mode = pfx    (any OV/EV certificate you bought, exported as .pfx)
    LITORAL_SIGN_PFX         path to the .pfx
    LITORAL_SIGN_PFX_PASSWORD

  Optional: LITORAL_SIGN_TIMESTAMP (RFC 3161 URL), SIGNTOOL (full path to signtool.exe)
#>
param([Parameter(Mandatory = $true, Position = 0)][string]$File)

$ErrorActionPreference = 'Stop'

if ($env:LITORAL_SIGN_ENV_FILE -and (Test-Path $env:LITORAL_SIGN_ENV_FILE -PathType Leaf)) {
  foreach ($line in Get-Content $env:LITORAL_SIGN_ENV_FILE) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$' -and -not $line.TrimStart().StartsWith('#')) {
      [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2].Trim('"'), 'Process')
    }
  }
}

$mode = if ($env:LITORAL_SIGN_MODE) { $env:LITORAL_SIGN_MODE.ToLowerInvariant() } else { 'none' }
if ($mode -eq 'none') { exit 0 }
if (-not (Test-Path $File -PathType Leaf)) { Write-Error "File to sign not found: $File"; exit 1 }

function Find-SignTool {
  if ($env:SIGNTOOL -and (Test-Path $env:SIGNTOOL)) { return $env:SIGNTOOL }
  $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  if (Test-Path $kits) {
    $found = Get-ChildItem $kits -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match '\\x64\\' } | Sort-Object FullName -Descending | Select-Object -First 1
    if ($found) { return $found.FullName }
  }
  return $null
}
$signtool = Find-SignTool
if (-not $signtool) { Write-Error 'signtool.exe not found. Install the Windows 10/11 SDK (Signing Tools) or set SIGNTOOL.'; exit 1 }

switch ($mode) {
  'azure' {
    foreach ($v in 'LITORAL_SIGN_DLIB', 'LITORAL_SIGN_METADATA', 'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET') {
      if (-not [Environment]::GetEnvironmentVariable($v)) { Write-Error "Missing environment variable $v for LITORAL_SIGN_MODE=azure."; exit 1 }
    }
    $ts = if ($env:LITORAL_SIGN_TIMESTAMP) { $env:LITORAL_SIGN_TIMESTAMP } else { 'http://timestamp.acs.microsoft.com' }
    $signArgs = @('sign', '/v', '/fd', 'SHA256', '/tr', $ts, '/td', 'SHA256', '/dlib', $env:LITORAL_SIGN_DLIB, '/dmdf', $env:LITORAL_SIGN_METADATA, $File)
  }
  'pfx' {
    foreach ($v in 'LITORAL_SIGN_PFX', 'LITORAL_SIGN_PFX_PASSWORD') {
      if (-not [Environment]::GetEnvironmentVariable($v)) { Write-Error "Missing environment variable $v for LITORAL_SIGN_MODE=pfx."; exit 1 }
    }
    $ts = if ($env:LITORAL_SIGN_TIMESTAMP) { $env:LITORAL_SIGN_TIMESTAMP } else { 'http://timestamp.digicert.com' }
    $signArgs = @('sign', '/fd', 'SHA256', '/tr', $ts, '/td', 'SHA256', '/f', $env:LITORAL_SIGN_PFX, '/p', $env:LITORAL_SIGN_PFX_PASSWORD, $File)
  }
  default { Write-Error "Unknown LITORAL_SIGN_MODE '$mode' (use none, azure or pfx)."; exit 1 }
}

# Output is captured and only the tool's exit code is reported, so credentials can never leak into logs.
$null = & $signtool @signArgs 2>&1
if ($LASTEXITCODE -ne 0) { Write-Error "signtool failed for $File (exit code $LASTEXITCODE)."; exit 1 }
$null = & $signtool verify /pa $File 2>&1
if ($LASTEXITCODE -ne 0) { Write-Error "Signature verification failed for $File."; exit 1 }
Write-Host "Signed: $(Split-Path -Leaf $File)"
