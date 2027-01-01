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
6. `catalog`: **recien ahora** firma el catalogo (`scripts/rust-catalog-sign.sh`), lo escribe con su firma en la rama
   huerfana `rust-catalog` (`scripts/rust-catalog-branch.sh --sig ...`) y comprueba, con el mismo codigo que usa el
   launcher, lo que sirve `raw.githubusercontent.com` (catalogo y firma).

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
plataforma o un hash no coincide, o si `catalog.json.minisig` falta o no lo firma la clave del updater (se verifica con
`verify_catalog_sig`, el mismo codigo del launcher), **el release del launcher no sale** y el error dice como arreglarlo. Si pasa,
ese catalogo se copia sobre `crates/launcher-core/src/rust_client/catalog.json` antes de compilar (Windows y Linux;
no se commitea), asi el launcher sale con el cliente mas nuevo embebido.

Consecuencia practica: **antes de sacar un launcher con Linux hay que haber publicado un cliente** con este workflow.
Salida de emergencia (queda en el log como aviso): variable de repositorio `SKIP_CLIENT_GATE=true`.

Los launchers ya instalados refrescan el catalogo remoto cada 6 horas. Los **0.1.38 y anteriores** leen el catalogo
de `main`, que ya no se actualiza: siguen con el cliente Windows 0.2.16-litoral.1 hasta actualizarse a un launcher
cuyo `DEFAULT_REMOTE` apunte a `rust-catalog` (cambio en `crates/launcher-core/src/rust_client/catalog.rs`).

### Firma del catalogo (launchers 0.1.40 o mas nuevos)

El catalogo decide que zip se descarga y se ejecuta, y viaja por una rama de GitHub: va firmado.

* Archivo: `rust-catalog/catalog.json.minisig`, junto a `catalog.json`, en el mismo commit. Es lo que escribe
  `tauri signer sign` (base64 de una firma minisign) sobre los **bytes exactos** de `catalog.json`. El contenido de
  `catalog.json` no cambia ni lleva ningun campo de firma: los launchers 0.1.38 y 0.1.39 siguen leyendolo igual e
  ignoran el `.minisig`.
* Clave: la misma del updater del launcher. Privada = secretos `TAURI_SIGNING_PRIVATE_KEY` (y
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, si tiene) del repositorio; publica = `plugins.updater.pubkey` de
  `src-tauri/tauri.conf.json`, copiada en `catalog_sig.rs` (`CATALOG_PUBKEY_B64`; un test falla si dejan de coincidir).
  Un solo origen de confianza y nada nuevo que guardar. Contrapartida: si se filtra el secreto, se comprometen el updater y
  el catalogo a la vez (ya era asi con el updater).
* El comentario firmado (`trusted comment`) debe terminar en `file:catalog.json`: la firma de un instalador
  (`file:...exe`) no sirve como firma de catalogo.
* El job `catalog` **falla sin tocar la rama** si falta el secreto o si la firma no pasa la verificacion del propio
  launcher (`cargo run -p launcher-core --example verify_catalog_sig -- catalog.json catalog.json.minisig`). Los
  assets del release ya existen: al cargar el secreto basta con **Re-run job** del job `catalog`.
  `rust-catalog-branch.sh --push` exige `--sig` (solo `--seed` puede ir sin firma).
* Launcher nuevo: baja `catalog.json` y `.minisig`, verifica **antes** de parsear. Sin firma (404), firma invalida,
  clave ajena, comentario de otro archivo o un catalogo mas viejo que el embebido (anti-rollback, por `tag` del cliente):
  no se usa ni se guarda, se prueba la copia guardada (que se vuelve a verificar al leerla) y por ultimo el catalogo
  embebido. El motivo queda en el log (`warn`) y en los `issues` del catalogo. La copia guardada ahora es
  `cache/rust-catalog.v2.json` (catalogo + firma); `rust-catalog.json` de launchers viejos se ignora.
  El catalogo embebido viaja dentro del binario firmado y no necesita firma propia.
* `LITORAL_RUST_CATALOG` (solo desarrollo) **no verifica firma**: quien controla las variables de entorno de la maquina
  ya puede ejecutar cualquier cosa como el usuario.
* Desfase del CDN de `raw.githubusercontent.com` (catalogo y firma de commits distintos unos minutos): la verificacion falla,
  el launcher usa su copia guardada o el embebido y reintenta pasados 10 minutos. Sin dano.

**Firmar el catalogo ya publicado sin sacar cliente nuevo**: *Actions > Sign the Rust client catalog > Run workflow*
(desde `main`; `sign-catalog.yml`). Toma el `catalog.json` vigente de `rust-catalog`, lo firma, lo verifica y agrega
`catalog.json.minisig` en un commit nuevo sin tocar `catalog.json`. Hay que correrlo **una vez** despues de mergear la
firma (el catalogo `0.2.16-litoral.3` se publico antes de que existiera) y tambien despues de rotar la clave o si el
`.minisig` falta o no coincide.

**Rotacion o perdida de la clave**: cambiar `plugins.updater.pubkey` y `CATALOG_PUBKEY_B64` a la vez deja a los
launchers ya instalados sin poder verificar catalogos nuevos (y sin updater). Antes de rotar hay que publicar un launcher que
acepte las dos claves. Hoy hay una sola.

**Orden de salida**: (1) mergear la firma, (2) correr *Sign the Rust client catalog* (o publicar un `-litoral.N` nuevo), (3) recien
entonces sacar el launcher. Si el launcher sale antes del paso 2 solo usa el catalogo embebido (igual al remoto vigente): sin
dano, sin actualizaciones remotas del catalogo hasta que exista la firma.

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
