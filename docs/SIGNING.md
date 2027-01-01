# Firmar el instalador (Authenticode)

Hoy el instalador sale **sin firma Authenticode**, por eso Windows SmartScreen muestra
"Windows protegió su PC". No tiene relación con la firma del actualizador de Tauri (minisign,
`~/.tauri/litoral-launcher.key`), que sigue igual y es independiente.

## Realidad

No existe una forma **gratis y sin ninguna acción humana**: toda firma de código reconocida por
Windows exige que una autoridad certificadora verifique una identidad (persona u organización).
Los certificados autofirmados no sirven (SmartScreen los trata como sin firmar) y no se usan.

| Opción | Costo | Qué te toca hacer | Notas |
|---|---|---|---|
| **SignPath Foundation** | Gratis para open source | Una vez: pedir el alta del proyecto en <https://signpath.org/foundation>, aceptar su política y conectar GitHub | Requiere licencia OSI (MIT sirve), proyecto público y activo, y que la firma ocurra desde CI público (GitHub Actions), no desde tu PC. Es la mejor opción gratuita. |
| **Azure Artifact Signing** (ex Trusted Signing) | Aprox. USD 10/mes | Crear cuenta de Azure, validar identidad, crear perfil de certificado | Reputación SmartScreen rápida. Disponibilidad por país: verificá en la documentación de Microsoft si tu país está habilitado. |
| **Certificado OV/EV de pago** | Desde ~USD 100–400/año | Comprarlo y validar identidad | EV da reputación inmediata; OV la va ganando con descargas. |

## Qué ya está preparado en el repo

- `scripts/sign-file.ps1` firma un archivo con `signtool` y no hace nada si no hay configuración.
- `scripts/release.ps1` pasa ese script a Tauri (`bundle.windows.signCommand`) para que el `.exe`
  quede firmado **antes** de que Tauri calcule el `.sig` del actualizador, y firma también el
  bootstrap `Litoral-Launcher-Setup.exe`. Sin configuración, todo sale sin firmar como siempre.
- Las credenciales van **solo** por variables de entorno o por un archivo fuera del repo
  (`LITORAL_SIGN_ENV_FILE`, líneas `CLAVE=valor`). Nada se imprime.

### Modo `azure`

```
LITORAL_SIGN_MODE=azure
LITORAL_SIGN_DLIB=C:\ruta\Azure.CodeSigning.Dlib.dll
LITORAL_SIGN_METADATA=C:\ruta\fuera-del-repo\metadata.json
AZURE_TENANT_ID=...  AZURE_CLIENT_ID=...  AZURE_CLIENT_SECRET=...
```

### Modo `pfx` (certificado comprado)

```
LITORAL_SIGN_MODE=pfx
LITORAL_SIGN_PFX=C:\ruta\fuera-del-repo\litoral.pfx
LITORAL_SIGN_PFX_PASSWORD=...
```

Guardá esas líneas en un archivo fuera del repo y apuntá `LITORAL_SIGN_ENV_FILE` a él.
Requiere `signtool.exe` (Windows SDK).

## Pasos manuales según la opción

**SignPath Foundation (recomendada, gratis)**
1. Completar el formulario de <https://signpath.org/foundation> con el repo `PedroRouge/litoral-launcher`.
2. Esperar la aprobación y crear en SignPath el proyecto y la política de firma.
3. Agregar en GitHub los secretos que indique SignPath (token de API) y avisarme: hay que mover el
   build del instalador a un workflow de GitHub Actions (`windows-latest`) que suba el artefacto a
   SignPath y publique el release con el archivo ya firmado. Eso no se puede hacer desde
   `release.ps1` local, por eso no está implementado todavía.

**Azure Artifact Signing**: crear la cuenta, completar la validación de identidad, crear el perfil de
certificado, un *service principal* con el rol "Artifact Signing Certificate Profile Signer" y
completar las variables de arriba.

**Certificado de pago**: comprarlo, completar la validación, exportar el `.pfx` fuera del repo.

## Verificar

```powershell
Get-AuthenticodeSignature .\dist-installers\Litoral-Launcher_X.Y.Z_x64-setup.exe
```

## Protecting the updater key in GitHub (manual, once)

`TAURI_SIGNING_PRIVATE_KEY` signs every update and the catalog of the Rust client, so whoever reads it can ship code
to every user. Today it is a repository secret that the whole build of `release.yml` can read. To narrow that down
(this is a GitHub setting, it cannot be done from a file in the repository):

1. Settings -> Environments -> **New environment**, name it `release`.
2. In it enable **Required reviewers** (yourself) and, under *Deployment branches and tags*, allow only `main` and `v*` tags.
3. Move `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` from *Repository secrets* to the
   *Environment secrets* of `release`.
4. Add `environment: release` to the jobs that use the key (`release`, `linux`, `finalize` in `release.yml`; `catalog`
   in `rust-client.yml`; `sign` in `sign-catalog.yml`). Until step 4 is done do not do step 3, or those jobs lose the key.

From then on every release waits for your approval before the key is readable. Everything here is free on a public repository.

## Emergency bypass of the client gate

`release.yml` refuses to build unless the Rust client catalog of the branch `rust-catalog` offers both platforms, its
assets download with the right hashes and `catalog.json.minisig` verifies against the embedded updater key. The repository
variable `SKIP_CLIENT_GATE=true` skips all of it and embeds the catalog that is in the repository. It exists for the day
the client cannot be published; leave it unset otherwise (Settings -> Secrets and variables -> Actions -> Variables) and
delete it as soon as the release is out.
