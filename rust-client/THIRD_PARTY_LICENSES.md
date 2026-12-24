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

# Third-Party Licenses

## Inspirateur/binary-greedy-meshing

This project includes portions of code taken and modified from binary-greedy-meshing.

Source: <https://github.com/Inspirateur/binary-greedy-meshing>

License: MIT

Copyright (c) 2024 Teo Orthlieb

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## ash-rs/ash

This project includes portions of code taken from the Ash project.

Source: <https://github.com/ash-rs/ash>

License: MIT 

Copyright (c) 2016 ASH

Permission is hereby granted, free of charge, to any
person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the
Software without restriction, including without
limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software
is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice
shall be included in all copies or substantial portions
of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF
ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT
SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR
IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.

## Traverse-Research/gpu-allocator

This project includes `pomme-gpu-allocator`, a modified port of gpu-allocator
adapted for use with the pyronyx Vulkan bindings.

Source: <https://github.com/Traverse-Research/gpu-allocator>

License: MIT 

Copyright (c) 2021 Traverse Research B.V.
Copyright (c) 2026 Arsenii Nepeyvoda (arse09)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Steel-Foundation/SteelMC

`pomme-singleplayer` links SteelMC, vendored as the `third_party/SteelMC`
submodule, to run singleplayer worlds inside the client. Because SteelMC is
AGPL-3.0-or-later, `pomme-singleplayer` is too; GPLv3 section 13 permits the
combination with the GPL-3.0-or-later client. Builds with
`--no-default-features` do not include it.

Source: <https://github.com/Steel-Foundation/SteelMC>

License: AGPL-3.0-or-later. Full text at
[SteelMC/LICENSE](https://github.com/Steel-Foundation/SteelMC/blob/88e6e2599f939060577eea248aece80ae82b10d4/LICENSE)
(the submodule's pinned commit).

## kcat/openal-soft

Release binaries embed, and the `just client-dev` / `client-build` /
`client-release` recipes stage next to dev binaries, the unmodified OpenAL Soft
native library shipped with Minecraft 26.2's LWJGL natives. A release unpacks
it with its licence and notice into Pomme's data folder (`natives/`) to load
it, and loads a build placed next to its executable instead. The LWJGL release,
jar member and checksum are recorded in
`pomme-client/third-party/openal-natives.txt`.

Source: <https://github.com/kcat/openal-soft>

License: GNU Library General Public License version 2. Full text at
[pomme-client/third-party/OpenAL-Soft-LICENSE.txt](./pomme-client/third-party/OpenAL-Soft-LICENSE.txt),
with the bundling notice in
[pomme-client/third-party/OpenAL-Soft-NOTICE.txt](./pomme-client/third-party/OpenAL-Soft-NOTICE.txt).

## KhronosGroup/MoltenVK and KhronosGroup/Vulkan-Loader

macOS releases bundle the unmodified MoltenVK library (`libMoltenVK.dylib`, its
`MoltenVK_icd.json`) and Vulkan loader (`libvulkan.1.dylib`) from the Vulkan
SDK, since macOS has no system Vulkan.

Source: <https://github.com/KhronosGroup/MoltenVK>,
<https://github.com/KhronosGroup/Vulkan-Loader>

License: Apache-2.0 (the loader's few other files are under more permissive
licenses, as its `LICENSE.txt` notes).

## AppImage/type2-runtime

Linux AppImages start through the unmodified AppImage type 2 runtime, which
statically links its FUSE and SquashFS dependencies under their own licenses.

Source: <https://github.com/AppImage/type2-runtime>

License: MIT.

## azalea-rs/azalea

`pomme-block`'s `BlockState`, a block state id, began as azalea-block's type of
the same name. The crate is distributed under Pomme's own licence, with
azalea's notice kept below for the code that came from it. No azalea crate is a
dependency.

Source: <https://github.com/azalea-rs/azalea>

License: MIT

Copyright (c) 2022 mat

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
