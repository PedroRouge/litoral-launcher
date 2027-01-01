# Pruebas de punta a punta

Estado de las pruebas reales. "Hecho" = ejecutado contra el servicio real; "Pendiente" = necesita algo que solo
existe en la PC del usuario (dos cuentas, el juego, el navegador para aprobar playit).

## Hecho (Worker de producción `litoral-launcher-api.pedrorouge2022.workers.dev`)

| Prueba | Resultado |
|---|---|
| `GET /v1/health` | 200 `{"ok":true}` (0,4 s) |
| `GET /yggdrasil/` (metadatos de authlib-injector) | 200, `serverName: Litoral Launcher` |
| Proxy de CurseForge `GET /cf/v1/games/432` sin cuenta | 200 |
| Búsqueda de **resource packs** (classId 12, 1.21.1) | 200, 10 000 resultados; Fresh Animations viene con distribución de terceros **no permitida** y sin `downloadUrl` → el launcher la trata como descarga manual (`BlockedFile`), como corresponde |
| Búsqueda de **shaders** (classId 6552, 1.21.1) | 200, 808 resultados; Complementary / BSL con `downloadUrl` y SHA-1 |
| Archivos (`/mods/{id}/files?gameVersion=1.21.1`) de un resource pack y de un shader | 200, con hashes SHA-1 |
| Rutas fuera de la lista (`/mods/1/secret`, `POST /mods` sin cuerpo) | 404 / 400: el proxy no reenvía nada fuera de lo permitido |
| `POST /v1/relay/ticket` sin sesión | 401 en el momento de la prueba. La ruta ya está en el código del Worker (`server/src/relay.ts`): con sesión responde `503 relay_unavailable` mientras el Worker no tenga `RELAY_SECRET` y `RELAY_ADDR` (hoy `wrangler.toml` no define `RELAY_ADDR`: el relevo propio no está montado y el launcher usa playit). Volver a probar el endpoint cuando se monte el relevo |

No se descargaron los archivos desde el CDN de CurseForge: desde el entorno de pruebas ese host no está permitido.
La descarga y la verificación de hash se prueban con el simulacro local (`cargo test -p launcher-core`).

## Pendiente en la PC del usuario

**(a) Dos cuentas + mundo LAN + túnel + invitación**
1. Cuenta A y cuenta B (dos instalaciones o dos PC). A abre un mundo "Abrir a LAN" y anota el puerto.
2. A: Amigos → *Compartir mi mundo* → debe copiar una dirección. Con el relevo propio configurado dirá
   `(Litoral relay)` en la consola; si no, usa playit y pide aprobar una vez en el navegador.
3. A invita a B desde Amigos; B ve la invitación y entra pegando la dirección en *Multijugador*.
4. Anotar: tiempo hasta tener la IP, si el túnel sobrevive a cerrar/abrir el mundo, errores en la consola.

**(c) Cabeza de skin con cuenta real**: subir una skin en el sitio, iniciar sesión en el launcher y comprobar que la
cabeza (cara + capa de sombrero) aparece en la barra lateral; con una cuenta sin skin debe verse la cabeza generada.

**Servidor alojado**: Servidores → Nuevo servidor → aceptar EULA → Iniciar → esperar "En marcha" → comando `say hola`
→ Compartir con un túnel → entrar desde otra cuenta. Detener y comprobar que guarda el mundo.

## Qué se arregló / agregó al probar

- Nada falló en las pruebas reales ejecutadas. Lo no probado arriba no se da por bueno.
