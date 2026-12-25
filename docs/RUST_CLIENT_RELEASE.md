# Publicar el Litoral Rust Client (beta)

El cliente Rust sale **para Windows y Linux en la misma corrida**, con los mismos parches y el mismo `-litoral.N`.
Se publica como **dos assets (zip) de un pre-release de este repositorio**, con tag propio
`rust-client-v<X.Y.Z>-litoral.<N>` (por ejemplo `rust-client-v0.2.16-litoral.2`). Ese tag no tiene relacion con las
versiones del launcher (`vX.Y.Z`):

* el workflow Release solo dispara con tags `v[0-9]*` y con cambios de version en `main`: `rust-client-v*` no lo toca;
* es **pre-release** y `--latest=false`, asi que `releases/latest` (updater, instalador, `latest.json`) sigue siendo el
  ultimo release del launcher;
* el launcher solo descarga URLs `https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v.../<archivo>`
  (`catalog.rs`, `ARTIFACT_PREFIXES`) y verifica el SHA-256 del catalogo antes de colocar nada.

Todo es gratis: runners de un repo publico, GitHub Releases, apt, rustup, software libre.

## Flujo automatico (`.github/workflows/rust-client.yml`)

| Disparo | Que hace |
|---|---|
| Push de un tag `rust-client-v<version>` | Compila, prueba y **publica** (tag ya existente en el commit). |
| *Run workflow* (`workflow_dispatch`) con `publish` sin marcar | **Ensayo**: compila, corre todos los gates y arma el catalogo candidato; no publica nada. Funciona desde cualquier rama. |
| *Run workflow* con `publish` marcado, **desde `main`** | Igual que el tag; crea el tag en el commit de la corrida. Desde otra rama se degrada a ensayo. |
| Pull request que toca `rust-client/` o los scripts | Solo comprueba que los parches aplican sobre el tag de Pomme y corre los tests de los scripts (rapido). |

Jobs, en orden:

1. `prepare`: valida la version, falla si el release ya existe (los assets nunca se reemplazan) y aplica los parches.
2. `build-windows` (`windows-latest`, `rust-client/build.ps1`) y `build-linux` (`ubuntu-latest` **dentro de un contenedor
   `ubuntu:22.04`**, glibc 2.35, `rust-client/build.sh`), en paralelo, con el mismo tag de Pomme y los mismos parches.
3. Gates del binario Linux (`rust-client/verify-linux.sh`): solo libs `NEEDED` de `rust-client/linux-needed-allowlist.txt`,
   simbolos GLIBC <= 2.35 y GLIBCXX <= 3.4.29, `ldd` sin faltantes (tambien `libopenal.so`), zip con bit de ejecucion,
   licencias, sin symlinks ni rutas raras.
4. `smoke-linux` (bloqueante): el mismo zip en contenedores de Ubuntu 22.04 y 24.04, Debian 12, Fedora, Arch,
   openSUSE Tumbleweed y Leap 15.6: enlaza, `--help` sale 0 y **sin Vulkan sale con codigo 4** (lo que el launcher
   convierte en `rust_no_vulkan`). `smoke-lavapipe` (Xvfb + Vulkan por software) corre aparte y **no bloquea**
   (`continue-on-error`): en Docker local (Ubuntu 24.04) funciona y el cliente informa `GPU: llvmpipe`, pero no esta verificado en runners de GitHub; cuando salga verde varias veces, se quita.
5. `publish`: arma `catalog.json` con **una entrada por plataforma** (`scripts/rust-client-catalog.mjs`), crea el
   pre-release con ambos zips + `sha256sums.txt`, **vuelve a descargar los assets publicados y compara hash y tamano**
   (`scripts/rust-catalog-check.mjs --verify-download`) y comprueba que sigue siendo pre-release y que `latest` no cambio.
6. `catalog`: **recien ahora** escribe el catalogo en la rama huerfana `rust-catalog`
   (`scripts/rust-catalog-branch.sh`) y comprueba lo que sirve `raw.githubusercontent.com`.

Orden garantizado: assets -> descarga verificada -> catalogo. Mientras tanto el catalogo viejo sigue valido: no hay
ventana de 404.

### Por que el catalogo vive en la rama `rust-catalog` y no en `main`

`main` esta protegida (GitHub Flow: nadie pushea, todo va por PR). Si el catalogo estuviera ahi, habria que mergear
un PR *antes* de que existan los assets (404 hasta publicarlos, lo que paso con 0.2.16-litoral.1). La rama
`rust-catalog` la escribe solo CI con `GITHUB_TOKEN` (`contents: write` unicamente en los jobs `publish` y
`catalog`), despues de verificar los assets. Tiene historial: auditoria y rollback con `git revert` del ultimo commit
(los assets viejos siguen publicados). Ruta final: `rust-catalog/catalog.json`.

Primera vez (sembrar la rama con el catalogo actual; lo hace una persona, nada se publica solo):
`scripts/rust-catalog-branch.sh --seed --push`. Sin `--push` es un ensayo local. Si no se siembra, la primera
publicacion crea la rama sola.

## Release del launcher: el cliente nunca queda atras

`.github/workflows/release.yml` empieza con el job **`client-gate`**: baja el catalogo de `rust-catalog`, exige
`windows-x86_64` **y** `linux-x86_64` con URL permitida, descarga cada asset y compara hash y tamano. Si falta una
plataforma o un hash no coincide, **el release del launcher no sale** y el error dice como arreglarlo. Si pasa,
ese catalogo se copia sobre `crates/launcher-core/src/rust_client/catalog.json` antes de compilar (Windows y Linux;
no se commitea), asi el launcher sale con el cliente mas nuevo embebido.

Consecuencia practica: **antes de sacar un launcher con Linux hay que haber publicado un cliente** con este workflow.
Salida de emergencia (queda en el log como aviso): variable de repositorio `SKIP_CLIENT_GATE=true`.

Los launchers ya instalados refrescan el catalogo remoto cada 6 horas. Los **0.1.38 y anteriores** leen el catalogo
de `main`, que ya no se actualiza: siguen con el cliente Windows 0.2.16-litoral.1 hasta actualizarse a un launcher
cuyo `DEFAULT_REMOTE` apunte a `rust-catalog` (cambio en `crates/launcher-core/src/rust_client/catalog.rs`).

## Procedimiento

1. Cambiar parches o `UPSTREAM_TAG` en un PR (el PR comprueba que aplican). Merge a `main`.
2. *Actions > Rust client > Run workflow*, `version` = `0.2.16-litoral.N` (N nuevo), `publish` **sin marcar**: ensayo.
   Revisar el artefacto `client-linux-x86_64` (`linux-binary-report.txt`: libs reales y version de glibc) y `catalog-candidate`.
3. Mismo workflow con `publish` marcado (o `git tag rust-client-v0.2.16-litoral.N && git push origin rust-client-v0.2.16-litoral.N`).
4. Comprobar (abajo) y recien despues sacar el launcher.

Uso local (maquina del dueno, sin CI):

```
node scripts/rust-client-catalog.mjs --version 0.2.16-litoral.N --out catalog.json \
  --asset windows-x86_64=rust-client/dist/litoral-rust-client-0.2.16-litoral.N-windows-x64.zip \
  --asset linux-x86_64=rust-client/dist/litoral-rust-client-0.2.16-litoral.N-linux-x86_64.zip
node scripts/rust-catalog-check.mjs --catalog catalog.json --assets-dir rust-client/dist
```

`rust-client-catalog.mjs` es idempotente, rechaza versiones menores, rechaza cambiar el hash de una version ya
escrita y exige ambas plataformas. `rust-client/build.ps1` (Windows) y `rust-client/build.sh` (Linux, o en Docker
con `rust-client/install-build-deps-ubuntu.sh`) arman los zips. `node --test scripts/test/` prueba los scripts.

## Que verificar despues de publicar

* `gh release view rust-client-v<v>` dice pre-release y no draft; tiene 2 zips, `sha256sums.txt` y el reporte de libs.
* `gh release view --repo PedroRouge/litoral-launcher` (sin tag) sigue mostrando el ultimo `vX.Y.Z` del launcher.
* `node scripts/rust-catalog-check.mjs --catalog https://raw.githubusercontent.com/PedroRouge/litoral-launcher/rust-catalog/catalog.json --verify-download` sale 0.
* Un launcher nuevo instala el cliente en una carpeta vacia y lo inicia (Windows y una distro Linux real con GPU).
* Cada zip contiene `SOURCE.txt` con el tag `rust-client-v<v>` y los parches con sus sha256.

## No verificado hasta la primera corrida real

El workflow en GitHub (contenedor `ubuntu:22.04`, caches, permisos de la rama `rust-catalog`, `smoke-lavapipe`):
solo se probo localmente con Docker y `actionlint`. Hacer primero un ensayo (`publish` sin marcar).
