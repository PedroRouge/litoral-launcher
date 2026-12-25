# rust-client: fuente del Litoral Rust Client (beta)

Esta carpeta es la **oferta de codigo fuente** del Litoral Rust Client, un fork de
[Pomme](https://github.com/PommeMC/Client) (cliente de Minecraft Java escrito en Rust, Vulkan) que juega solo con
cuentas Litoral. No contiene el binario, ni el codigo de Pomme, ni artefactos de compilacion: solo lo que agrega
Litoral Labs y como reconstruirlo.

| Archivo | Que es |
|---|---|
| `patches/0001..0010` | Los cambios de Litoral sobre Pomme, en orden (`git format-patch`). |
| `build.ps1` / `package.ps1` | Windows: baja Pomme en el tag exacto, aplica los parches con `git am`, compila y arma el zip (binario + OpenAL.dll + licencias + `SOURCE.txt`). |
| `build.sh` / `package.sh` | Linux x86_64: lo mismo (zip con `libopenal.so`). `install-build-deps-ubuntu.sh` instala las dependencias (apt); `verify-linux.sh` y `linux-needed-allowlist.txt` son los gates de libs y glibc. |
| `LICENSE` | GPL-3.0 (Pomme y los parches). |
| `THIRD_PARTY_LICENSES.md`, `licenses/` | Avisos y textos de AGPL-3.0 (SteelMC) y LGPL (OpenAL Soft). |
| `SOURCE.txt` | Version de Pomme que se usa (tag y commit) y como pedir/obtener el codigo. |

## Licencias

El binario combinado se distribuye bajo **GPL-3.0-or-later**; incluye **SteelMC (AGPL-3.0)** y carga
**OpenAL Soft (LGPL)** como `OpenAL.dll` reemplazable. El paquete lleva dentro `LICENSE`,
`THIRD_PARTY_LICENSES.md`, `licenses/` y `SOURCE.txt`. La carpeta se distribuye junto al release: el tag
`rust-client-v<version>` de este repositorio contiene exactamente los parches y los scripts con los que se
armo el zip de ese release. Para pedir el codigo fuente: abrir un issue en este repositorio.

## Reconstruir el binario

Requisitos (todo gratuito): Git, Python 3, Rust estable con las Build Tools de Visual Studio (MSVC), CMake y Ninja
(`pip install cmake ninja`), y para ejecutarlo un driver con Vulkan 1.2.

```powershell
git clone https://github.com/PedroRouge/litoral-launcher
cd litoral-launcher
git checkout rust-client-v0.2.16-litoral.1      # el tag del release que quieras reproducir
.\rust-client\build.ps1 -Version 0.2.16-litoral.1
```

El script clona Pomme en `rust-client/work/fork` en el tag `client-v0.2.16+26.3`, aplica los 10 parches, trae el
submodulo SteelMC fijado por ese tag, ejecuta `cargo build --release -p pomme-client --features litoral-only` y arma
`rust-client/dist/litoral-rust-client-<version>-windows-x64.zip` (en Linux: `rust-client/build.sh --version <v>`, que deja `...-linux-x86_64.zip`). `-SkipBuild` / `--skip-build` solo clona y aplica los parches
(comprobacion rapida, sin compilar). `work/` y `dist/` no se versionan.

`OpenAL.dll` no se compila aqui: `tools/fetch_openal.py` de Pomme lo extrae del jar oficial de LWJGL con el sha256
fijado, y el aviso LGPL explica como reemplazarlo. El zip no es reproducible bit a bit (fechas): lo que se
publica es el archivo que se hasheo, y el catalogo del launcher fija ese hash.

## Cambios de Litoral sobre Pomme

1. `--auth-server`: sesion contra el servidor Yggdrasil/authlib-injector del launcher en vez de cuenta Microsoft.
2. Las banderas de cuenta tambien en builds de release cuando hay `--auth-server`.
3. Join de sesion y skins por el servidor de autenticacion.
4. El token del servidor propio nunca viaja a servicios de Mojang.
5. Correccion de `use_item_on` / `use_item` segun la version del protocolo.
6. Servidores antiguos: assets nativos de 26.3 como respaldo, cielo y niebla.
7. Token por `LITORAL_ACCESS_TOKEN` (o `--access-token-stdin`) en vez de la linea de comandos.
8. Salida con codigo 0 sin destruir Vulkan al cerrar (evita un crash de driver).
9. Codigo de salida 4 si no hay renderer Vulkan.
10. Instala lo que la version necesita (assets) antes de abrir la ventana: la instalacion dentro de la ventana fallaba con 0xC000041D en el primer arranque de una version no instalada.

Codigos de salida: 0 normal, 1 fatal, 2 argumentos invalidos, 3 fallo la descarga de recursos (`--install-only`),
4 sin Vulkan.

Verificado: `git am` de los 10 parches sobre `client-v0.2.16+26.3` da el mismo arbol que la rama `litoral` del fork (commit 1f9ac38). Los sha256 de cada parche quedan en `SOURCE.txt` dentro de cada zip (los escribe `package.ps1`/`package.sh`).
