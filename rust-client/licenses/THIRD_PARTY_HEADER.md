# Litoral Rust Client - licencias y atribucion

Este programa es un fork modificado de **Pomme** (https://github.com/PommeMC/Client),
cliente de Minecraft Java Edition escrito en Rust. No esta afiliado, aprobado ni
respaldado por Mojang Studios ni Microsoft. "Minecraft" es marca de Mojang Studios.
El programa no contiene codigo ni assets de Mojang: los baja de los servidores
oficiales de Mojang al instalar una version, a nombre de quien lo usa.

## Que licencia aplica a que

| Componente | Licencia | Texto |
|---|---|---|
| Pomme (cliente) y las modificaciones de Litoral Labs (`--auth-server`, correcciones de protocolo) | GPL-3.0-or-later | `LICENSE` |
| SteelMC (servidor embebido para un jugador) | AGPL-3.0 | `licenses/AGPL-3.0-SteelMC.txt` |
| OpenAL Soft (`OpenAL.dll`, audio; viene compilado por el proyecto LWJGL) | LGPL-2.0-or-later | `licenses/LGPL-2.0-OpenAL-Soft.txt` |
| Otras librerias Rust enlazadas | MIT / Apache-2.0 / BSD y similares, cada una con su aviso | ver `Cargo.lock` del codigo fuente |

El binario combinado se distribuye bajo **GPL-3.0-or-later** con el componente
AGPL-3.0 de SteelMC. Quien reciba el programa recibe los mismos derechos que da la
GPL: usarlo, estudiarlo, modificarlo y redistribuirlo.

## Codigo fuente (oferta por escrito)

El codigo fuente completo y correspondiente de esta version es: el codigo de Pomme
en el tag indicado en `SOURCE.txt` (https://github.com/PommeMC/Client), mas los parches
de Litoral Labs de la carpeta `rust-client/patches/`, mas el submodulo SteelMC fijado en
ese tag de Pomme. El repositorio https://github.com/PedroRouge/litoral-launcher guarda los
parches y el procedimiento exacto para reconstruir el binario (`rust-client/build.ps1`) en el
tag `rust-client-v<version>`, el mismo numero de version que lleva este paquete y que
`SOURCE.txt` indica. Quien reciba este binario puede pedir ese codigo fuente durante tres
anios como minimo; basta con abrir un issue en ese repositorio.

Los cambios de Litoral Labs sobre Pomme son esos parches (`git format-patch`): `--auth-server`
(cuentas Yggdrasil/authlib-injector en lugar de cuenta Microsoft), bloqueo de servicios
solo-Mojang cuando hay cuenta Litoral, token por variable de entorno, codigos de salida y
correcciones de traduccion de protocolo.

## OpenAL Soft (LGPL)

`OpenAL.dll` es OpenAL Soft (https://github.com/kcat/openal-soft) tal como lo
compila y publica el proyecto LWJGL en el jar `lwjgl-openal-3.4.1-natives-windows`
(commit de origen indicado por LWJGL: `c41d64c6a35f6174bf4a27010aeac52a8d3bb2c6`).
El programa lo carga en tiempo de ejecucion desde la carpeta del ejecutable, sin
enlazarlo estaticamente: se puede reemplazar por otra build compatible de OpenAL
Soft con solo sustituir el archivo, que es lo que exige la LGPL. Su codigo fuente
esta en el repositorio indicado arriba.

## Atribucion upstream

Pomme: Copyright (c) los autores de PommeMC/Client, GPL-3.0-or-later.
SteelMC: Copyright (c) los autores de SteelMC, AGPL-3.0.
OpenAL Soft: Copyright (c) Chris Robinson y colaboradores, LGPL.

---

# Avisos de terceros incluidos en el codigo de Pomme

