<#
  Arma el zip final del cliente Rust de Litoral (todo local, no publica nada).

  Zip: litoral-rust-client-<Version>-windows-x64.zip
    litoral-rust-client/litoral-rust-client.exe   el binario compilado (pomme-client.exe renombrado)
    litoral-rust-client/OpenAL.dll                OpenAL Soft (LGPL) de LWJGL, sha256 fijado (tools/fetch_openal.py del fork)
    litoral-rust-client/LICENSE                   GPL-3.0
    litoral-rust-client/THIRD_PARTY_LICENSES.md   atribucion y avisos (GPL-3.0, AGPL-3.0, LGPL)
    litoral-rust-client/licenses/                 textos completos AGPL-3.0 y LGPL
    litoral-rust-client/SOURCE.txt                de donde sale el codigo fuente de este binario
  y deja al lado <OutDir>/sha256sums.txt.

  Uso (desde esta carpeta; build.ps1 lo llama solo):
    .\package.ps1 -Fork .\work\fork -Version 0.2.16-litoral.1
    .\package.ps1 -Fork C:\ruta\al\arbol-parcheado -Exe C:\ruta\a.exe -Version 0.2.16-litoral.1 -OutDir C:\salida
#>
[CmdletBinding()]
param(
  # Arbol de Pomme ya parcheado (lo deja build.ps1 en work\fork).
  [Parameter(Mandatory)][string]$Fork,
  # Version del cliente Litoral, p. ej. 0.2.16-litoral.1. El tag del release es rust-client-v<Version>.
  [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+-litoral\.\d+$')][string]$Version,
  [string]$Exe,
  [string]$OutDir,
  [string]$UpstreamTag = 'client-v0.2.16+26.3',
  [string]$Repo = 'https://github.com/PedroRouge/litoral-launcher'
)
# Los programas nativos (git, python) escriben avisos por stderr: no deben cortar el script; los cmdlets si.
$ErrorActionPreference = 'Continue'
$PSDefaultParameterValues['*:ErrorAction'] = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Fork = (Resolve-Path $Fork).Path
if (-not $Exe) { $Exe = Join-Path $Fork 'target\release\pomme-client.exe' }
if (-not (Test-Path $Exe)) { throw "No existe $Exe. Compila primero con build.ps1." }
if (-not $OutDir) { $OutDir = Join-Path $here 'dist' }
New-Item -ItemType Directory -Force $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path
# El exe puede vivir dentro de la carpeta que se borra mas abajo: copiarlo antes.
$exeCopy = Join-Path ([System.IO.Path]::GetTempPath()) ("litoral-rust-client-" + [guid]::NewGuid().ToString('N') + '.exe')
Copy-Item $Exe $exeCopy

try {
  $stageRoot = Join-Path $OutDir 'stage'
  $stage = Join-Path $stageRoot 'litoral-rust-client'
  if (Test-Path $stageRoot) { Remove-Item -Recurse -Force $stageRoot }
  New-Item -ItemType Directory -Force (Join-Path $stage 'licenses') | Out-Null

  Copy-Item $exeCopy (Join-Path $stage 'litoral-rust-client.exe')

  # OpenAL Soft: --require falla en vez de entregar un build mudo.
  python (Join-Path $Fork 'tools\fetch_openal.py') $stage --classifier natives-windows --require
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path (Join-Path $stage 'OpenAL.dll'))) { throw 'No se pudo preparar OpenAL.dll' }

  Copy-Item (Join-Path $Fork 'LICENSE') (Join-Path $stage 'LICENSE')
  Copy-Item (Join-Path $here 'licenses\AGPL-3.0-SteelMC.txt') (Join-Path $stage 'licenses')
  Copy-Item (Join-Path $here 'licenses\LGPL-2.0-OpenAL-Soft.txt') (Join-Path $stage 'licenses')

  $header = Get-Content -Raw -Encoding UTF8 (Join-Path $here 'licenses\THIRD_PARTY_HEADER.md')
  $upstream = Get-Content -Raw -Encoding UTF8 (Join-Path $Fork 'THIRD_PARTY_LICENSES.md')
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText((Join-Path $stage 'THIRD_PARTY_LICENSES.md'), $header + $upstream, $utf8)

  # SOURCE.txt: tag exacto de Pomme, commit, SteelMC y huella de los parches.
  $upCommit = (git -C $Fork rev-list -n 1 $UpstreamTag 2>$null)
  if (-not $upCommit) { throw "El arbol $Fork no tiene el tag $UpstreamTag." }
  $steel = ((git -C $Fork submodule status 2>$null | Select-Object -First 1) -as [string]).Trim()
  $patches = Get-ChildItem (Join-Path $here 'patches') -Filter '*.patch' | Sort-Object Name
  $patchList = ($patches | ForEach-Object { '    {0}  {1}' -f (Get-FileHash -Algorithm SHA256 $_.FullName).Hash.ToLower(), $_.Name }) -join "`n"
  $tag = "rust-client-v$Version"
  $source = @"
Litoral Rust Client $Version

Codigo fuente correspondiente a este binario (GPL-3.0-or-later; SteelMC AGPL-3.0; OpenAL Soft LGPL):

  base        : Pomme (https://github.com/PommeMC/Client)
  tag         : $UpstreamTag
  commit      : $upCommit
  submodulo   : $steel
  parches     : $Repo/tree/$tag/rust-client/patches
  procedimiento: $Repo/tree/$tag/rust-client/build.ps1
  repositorio : $Repo  (tag $tag)

Parches (sha256), en orden:
$patchList

Para reconstruir el binario: clonar $Repo en ese tag y ejecutar rust-client/build.ps1
(baja Pomme en el tag indicado, aplica los parches con git am y compila con
cargo build --release -p pomme-client --features litoral-only). Ver rust-client/README.md.
Para pedir el codigo fuente: abrir un issue en $Repo.
"@
  [System.IO.File]::WriteAllText((Join-Path $stage 'SOURCE.txt'), ($source -replace "`r`n", "`n"), $utf8)

  $zip = Join-Path $OutDir "litoral-rust-client-$Version-windows-x64.zip"
  if (Test-Path $zip) { Remove-Item -Force $zip }
  # Entradas con "/" (Compress-Archive de PS 5.1 escribe "\", que rompe extractores no Windows).
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $fs = [System.IO.File]::Open($zip, 'Create')
  $za = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create)
  Get-ChildItem -Recurse -File $stage | Sort-Object FullName | ForEach-Object {
    $name = $_.FullName.Substring($stageRoot.Length + 1).Replace('\', '/')
    [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($za, $_.FullName, $name, [System.IO.Compression.CompressionLevel]::Optimal)
  }
  $za.Dispose(); $fs.Dispose()

  # sha256sums.txt: el zip (lo que descarga el launcher) y los archivos de dentro.
  $lines = @()
  $lines += '{0}  {1}' -f (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower(), (Split-Path -Leaf $zip)
  Get-ChildItem -Recurse -File $stage | ForEach-Object {
    $rel = $_.FullName.Substring($stage.Length + 1) -replace '\\', '/'
    $lines += '{0}  litoral-rust-client/{1}' -f (Get-FileHash -Algorithm SHA256 $_.FullName).Hash.ToLower(), $rel
  }
  [System.IO.File]::WriteAllText((Join-Path $OutDir 'sha256sums.txt'), (($lines -join "`n") + "`n"), $utf8)

  Write-Host "OK  $zip"
  Write-Host ("    {0:N1} MB" -f ((Get-Item $zip).Length / 1MB))
  $lines | ForEach-Object { Write-Host "    $_" }
} finally {
  Remove-Item -Force $exeCopy -ErrorAction SilentlyContinue
}
