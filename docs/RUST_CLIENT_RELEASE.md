# Publicar el Litoral Rust Client (beta)

El zip del cliente Rust se publica como **asset de un pre-release de este mismo repositorio**, con un tag propio:
`rust-client-v<X.Y.Z>-litoral.<N>` (por ejemplo `rust-client-v0.2.16-litoral.1`). Ese tag no tiene relacion con las
versiones del launcher (`vX.Y.Z`):

* el workflow Release solo dispara con tags `v[0-9]*` y con cambios de version en `main`: `rust-client-v*` no lo toca;
* es **pre-release** y `--latest=false`, asi que `releases/latest` (updater, instalador, `latest.json`) sigue siendo
  el ultimo release del launcher;
* el launcher solo descarga URLs `https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v.../<archivo>`
  (`catalog.rs`, `ARTIFACT_PREFIXES`) y verifica el SHA-256 del catalogo antes de colocar nada.

Todo es gratis: GitHub Releases de un repo publico, Rust, Git y Python.

## Pasos

Requisitos y detalle de la reconstruccion: `rust-client/README.md`. Un cliente nuevo (nuevo `-litoral.N`) repite todo;
nunca se reemplaza un asset ya publicado (el hash del catalogo dejaria de coincidir).

1. **Construir y empaquetar** (en una maquina con Rust/MSVC/CMake/Ninja):
   `node scripts/rust-client-release.mjs --version 0.2.16-litoral.1 --build --no-test`
   (ejecuta `rust-client/build.ps1`: clona Pomme en el tag, aplica los parches, compila, arma
   `rust-client/dist/litoral-rust-client-<v>-windows-x64.zip` y `sha256sums.txt`).
   Sin `--build` usa el zip que ya este en `rust-client/dist/`.
2. **Hash y catalogo**: el mismo script calcula sha256 y tamano del zip y reescribe `tag`, `sourceUrl` y `builds` de
   `crates/launcher-core/src/rust_client/catalog.json` con la URL del asset. Despues corre
   `cargo test -p launcher-core rust_client::catalog` (el catalogo embebido debe validar y su URL cumplir la allowlist).
3. **PR**: commitear `catalog.json` (y lo que haya cambiado en `rust-client/`) en una rama, abrir PR, esperar CI, merge a `main`.
   El tag `rust-client-v<v>` debe apuntar a un commit que ya contenga `rust-client/` (la oferta de codigo fuente).
4. **Crear el pre-release con el asset** (despues del merge, para que el tag lo contenga):
   `node scripts/rust-client-release.mjs --version 0.2.16-litoral.1 --publish`
   que equivale a:
   `gh release create rust-client-v0.2.16-litoral.1 rust-client/dist/litoral-rust-client-0.2.16-litoral.1-windows-x64.zip rust-client/dist/sha256sums.txt --repo PedroRouge/litoral-launcher --target main --prerelease --latest=false --title "Litoral Rust Client 0.2.16-litoral.1 (beta)" --notes <texto>`
   El script vuelve a bajar el asset, compara el hash con el del catalogo y comprueba que el release es pre-release
   y que `latest` sigue siendo el del launcher.
5. **Release del launcher** (version nueva, p. ej. 0.1.38): el flujo normal del repo (`scripts/release.ps1` o el workflow Release).
   El catalogo embebido ya apunta al asset del paso 4.

Orden importante: el asset (paso 4) debe existir antes de que un launcher con este catalogo llegue a alguien (paso 5), y
`catalog.json` de `main` es tambien el catalogo remoto (`DEFAULT_REMOTE`): entre el merge y el paso 4 esa URL todavia
da 404, por eso el paso 4 va justo despues del merge.

## Que verificar despues de publicar

* `gh release view rust-client-v0.2.16-litoral.1 --repo PedroRouge/litoral-launcher` dice pre-release y no draft.
* `gh release view --repo PedroRouge/litoral-launcher` (sin tag) sigue mostrando el ultimo `vX.Y.Z` del launcher.
* Un launcher con el catalogo nuevo instala el cliente en una carpeta vacia (descarga con redireccion a
  `release-assets.githubusercontent.com`, hash correcto, extraccion) y lo inicia con una cuenta Litoral.
* El zip contiene `SOURCE.txt` con el tag `rust-client-v<v>` y los 9 parches con sus sha256.
