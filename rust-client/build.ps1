<#
  Reconstruye el cliente Rust de Litoral desde Pomme (upstream) + los parches de esta carpeta.
  Solo usa software libre y gratuito; no baja nada que no sea el codigo de Pomme y sus dependencias.

  Requisitos (Windows): Git, Python 3 (para tools/fetch_openal.py), Rust estable (rustup, MSVC Build
  Tools), CMake y Ninja (p. ej. `pip install cmake ninja`), y un driver con Vulkan 1.2 para ejecutarlo.

  Uso (desde esta carpeta):
    .\build.ps1 -Version 0.2.16-litoral.1                 # clona, parchea, compila y empaqueta en .\dist
    .\build.ps1 -Version 0.2.16-litoral.1 -SkipBuild      # solo clona y aplica los parches (comprobacion rapida)
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+-litoral\.\d+$')][string]$Version,
  [string]$UpstreamUrl = 'https://github.com/PommeMC/Client',
  [string]$UpstreamTag = 'client-v0.2.16+26.3',
  [string]$Work,
  [switch]$SkipBuild
)
# Los programas nativos (git, python) escriben avisos por stderr: no deben cortar el script; los cmdlets si.
$ErrorActionPreference = 'Continue'
$PSDefaultParameterValues['*:ErrorAction'] = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Work) { $Work = Join-Path $here 'work' }
$fork = Join-Path $Work 'fork'
# Cuando el tag no existe localmente (clon de una ruta), git lo trae igual.
if (Test-Path $fork) { Remove-Item -Recurse -Force $fork }
New-Item -ItemType Directory -Force $Work | Out-Null

git -c advice.detachedHead=false clone --quiet $UpstreamUrl $fork
if ($LASTEXITCODE -ne 0) { throw 'git clone fallo.' }
git -C $fork -c advice.detachedHead=false checkout --quiet $UpstreamTag
if ($LASTEXITCODE -ne 0) { throw "No existe el tag $UpstreamTag en $UpstreamUrl." }
git -C $fork checkout --quiet -b litoral

$patches = Get-ChildItem (Join-Path $here 'patches') -Filter '*.patch' | Sort-Object Name | ForEach-Object { $_.FullName }
# git am pide identidad: una fija, solo para este arbol de trabajo.
$env:GIT_COMMITTER_NAME = 'Litoral Labs'; $env:GIT_COMMITTER_EMAIL = 'noreply@litorallabs.invalid'
git -C $fork -c user.name='Litoral Labs' -c user.email='noreply@litorallabs.invalid' am --quiet @patches
if ($LASTEXITCODE -ne 0) { git -C $fork am --abort 2>$null; throw 'Los parches no se aplican sobre este tag.' }
Write-Host "Parches aplicados: $($patches.Count) sobre $UpstreamTag"
if ($SkipBuild) { Write-Host "Arbol parcheado en $fork"; return }

git -C $fork submodule update --init --recursive
if ($LASTEXITCODE -ne 0) { throw 'No se pudo traer el submodulo SteelMC.' }

# The fork pins a nightly in rust-toolchain.toml. Install exactly that one (minimal profile) and force it, so rustup
# does not depend on its auto-install (off by default since rustup 1.28) nor download clippy/rust-analyzer for a release.
$toolchainFile = Join-Path $fork 'rust-toolchain.toml'
if ((Test-Path $toolchainFile) -and (Get-Command rustup -ErrorAction SilentlyContinue)) {
  $m = Select-String -Path $toolchainFile -Pattern '^\s*channel\s*=\s*"([^"]+)"' | Select-Object -First 1
  if ($m) {
    $channel = $m.Matches[0].Groups[1].Value
    rustup toolchain install $channel --profile minimal --no-self-update
    if ($LASTEXITCODE -ne 0) { throw "rustup no pudo instalar $channel." }
    $env:RUSTUP_TOOLCHAIN = $channel
  }
}

Push-Location $fork
try {
  cargo build --release -p pomme-client --features litoral-only
  if ($LASTEXITCODE -ne 0) { throw 'cargo build fallo.' }
} finally { Pop-Location }

& (Join-Path $here 'package.ps1') -Fork $fork -Version $Version -UpstreamTag $UpstreamTag
