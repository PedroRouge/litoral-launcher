# Admin, novedades y estado: contratos

Base: la URL del Worker. JSON. Errores: `{"error": {"code", "message", ...extra}}`. Fechas en segundos Unix.
Requiere las migraciones `0014_admin_news.sql`, `0015_password_reset.sql` y `0016_security_review.sql` y, para reportes, `0018_reports.sql` (se aplican solas en el deploy desde `main`).

## Autenticación

- `/v1/admin/*` solo acepta **sesión web** (`POST /v1/login`) de un admin. El token del juego (Yggdrasil) recibe 401: si el launcher muestra un panel de admin, tiene que pedir la contraseña y usar `/v1/login`.
- Comunes a `/v1/admin/*`: `401 unauthorized`, `403 forbidden` (no es admin), `404 not_found`, `400 bad_json`, `413 too_large`.

## Tipos

```ts
type Feature = "voice" | "sharing" | "uploads" | "communities" | "reports";
interface Notice { id: number; text: string; level: "info" | "warning"; expiresAt: number | null }
interface Status {
  registrationOpen: boolean;
  features: Record<Feature, boolean>;
  limits: { maxFileBytes: number; maxWorldBytes: number; communitiesOwned: number; communitiesJoined: number };
  minVersion: string | null;   // "x.y.z"
  notice: Notice | null;       // ya filtrado por vencimiento
  newsRev: number;             // cambia cuando cambian las novedades (0 = nunca hubo)
}
interface NewsItem { id: number; title: string; body: string; link: string | null; createdAt: number; updatedAt: number }
```

## Lo que lee el launcher (sin polling nuevo)

| Endpoint | Auth | Respuesta |
| --- | --- | --- |
| `GET /v1/status` | ninguna | `Status`. Para el arranque sin sesión |
| `GET /v1/news` | ninguna | `{ rev: number, news: NewsItem[] }` (20 más nuevas primero). `cache-control: max-age=60` |
| `GET /v1/messages/unread` | la de siempre | lo de antes **+ `server: Status`** |
| `PUT /v1/presence` | la de siempre | `{ ok: true, server: Status }` |
| `POST /v1/account/delete` | `{username, password}` | `{ok:true}`. `401 bad_credentials`, `409 last_admin`, `429 rate_limited`. Para quien está sancionado y no puede entrar |

Pantalla de inicio (novedades): pedir `/v1/news` al abrir; volver a pedir solo si `server.newsRev` difiere del `rev` guardado. Guardar en disco para mostrar sin conexión.
`title` y `body` son texto plano (con `\n`): renderizar como texto, nunca como HTML. Antes de abrir `link` (siempre https) en el navegador externo, mostrar el dominio y pedir confirmación.
Aviso: mostrar `notice` como banda; recordar el `id` descartado. Los launchers viejos ignoran los campos nuevos.

## Qué hacer ante cada código (launcher)

| Código | HTTP | Dónde | Qué hacer |
| --- | --- | --- | --- |
| `account_suspended` / `account_banned` | 403 | cualquier pedido autenticado y `/v1/login`; extra `reason`, `until` (null = permanente) | Pantalla con el motivo y la fecha. Cortar polls, llamada y voz. No borrar datos locales; el juego offline sigue |
| (Yggdrasil) `ForbiddenOperationException` | 403 | authenticate / refresh / join | `errorMessage` empieza con `This account is ...`: mostrarlo tal cual. No confundir con contraseña mala |
| `launcher_outdated` | 426 | endpoints sociales; extra `minVersion` | Actualización obligatoria (el updater usa GitHub, no se bloquea). Cortar polls |
| `feature_disabled` | 503 | endpoints apagados | Ocultar o deshabilitar según `server.features`; no reintentar |
| `unauthorized` | 401 | sesión cerrada por un admin | Igual que hoy: volver a iniciar sesión |
| `too_large`, `world_too_big`, `owned_limit`, `joined_limit` | 413 / 409 | límites | El mensaje trae el valor vigente; validar antes con `server.limits` |

Versión mínima del launcher para mostrar aviso, novedades, sanciones y actualización obligatoria: **la primera que se publique después de la 0.1.35** (sugerida 0.1.36). Hasta la 0.1.35: reciben los mismos bloqueos y ven el `message` en inglés o "sesión vencida"/"contraseña incorrecta" en el inicio de sesión del juego; no ven aviso ni novedades.
`minVersion` se compara con el `User-Agent` `LitoralLauncher/x.y.z`. No bloquea el inicio de sesión ni entrar a servidores desde el juego, ni la web. No subirla por encima de la última versión publicada (se deshace desde la web).

Excepciones, para que una actualización obligatoria nunca frene un servidor encendido (su keeper puede ser de una build anterior): quien tiene el turno de un servidor compartido puede renovarlo, soltarlo y publicar su mundo (`PUT|DELETE /v1/shared/:id/lock`, `plan`, `chunks`, `commit`), y `POST /v1/relay/ticket` no exige versión.

## Contraseña temporal (web)

- `POST /v1/login` y `GET /v1/me` devuelven `user.mustChangePassword: true` mientras la contraseña sea temporal (`email: null`, `isAdmin: false`). La web muestra solo el formulario de cambio: `POST /v1/me/password {password: temporal, newPassword}` (debe ser distinta; devuelve token nuevo). `/v1/logout` sigue.
- Todo lo demás responde `403 password_change_required` (incluido `/v1/account/delete`). El inicio de sesión del juego responde `ForbiddenOperationException` hasta cambiarla.
- `403 temp_password_expired` (login o cambio) tras 24 h: pedir otro restablecimiento.
- Aviso persistente obligatorio tras entrar: si hay `user.passwordResetAt` (web: login y `/v1/me`) o `passwordResetAt` (launcher: `GET /v1/messages/unread`, null si nunca), mostrar "Un administrador restableció tu contraseña el <fecha>". No se borra al cambiar la contraseña y no tiene botón para descartarlo.
- `public/privacy.html`: cambiar la frase de la contraseña temporal por: "Una contraseña temporal vence a las 24 horas, solo sirve para elegir una nueva y queda un aviso con la fecha en tu cuenta. Un administrador no puede restablecer la de otro administrador."

Corte de privacidad: desde un restablecimiento, los mensajes privados y adjuntos con `createdAt <= passwordResetAt` no existen para esa cuenta (conversación, no leídos, reacciones, respuestas, `GET /v1/files/:id` responde `404 file_gone`). La otra persona los conserva.

`refusedBelow` del launcher se limpia al recibir un estado cuyo `minVersion` la versión instalada cumple.

Una cuenta sancionada que se borra deja el hash de usuario y correo mientras dure la sanción: `POST /v1/register` y `PATCH /v1/me` responden `403 identity_blocked`.

## Reportes de fallos

Migración `0018_reports.sql`. Secreto del Worker: `REPORT_SALT` (`npx wrangler secret put REPORT_SALT`, 16+ caracteres). Sin él, o con el interruptor `reports` apagado, `POST /v1/reports` responde `503 reports_off`; borrar con código sigue andando.

Público (sin `Authorization`: no se lee ni se enlaza a ninguna cuenta; sin CORS; cualquier request con `Origin` recibe `403 browser_not_allowed`):

```ts
// POST /v1/reports      content-type: application/json, cuerpo <= 80 000 caracteres
interface ReportRequest {
  schema: 1;
  consent: true;                    // otro valor: 400 consent_required
  launcherVersion: string;          // /^\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.-]{1,20})?$/
  os: "windows" | "linux" | "macos";
  arch: string;                     // /^[A-Za-z0-9_.-]{1,16}$/
  lang: "es" | "en";
  kind: "rust" | "java" | "launcher";
  osVersion?: string;               // <= 64
  distro?: string;                  // /^[A-Za-z0-9 ._+-]{1,48}$/, p. ej. "ubuntu 22.04"
  session?: "wayland" | "x11" | "none";
  pkg?: "appimage" | "deb" | "rpm" | "exe" | "dev";
  reason?: string;                  // /^[a-z_]{3,40}$/, p. ej. "rust_no_vulkan"
  exitCode?: number;                // entero de 32 bits
  mcVersion?: string;               // /^[A-Za-z0-9._+-]{1,16}$/
  clientTag?: string;               // /^[A-Za-z0-9._+-]{1,40}$/
  gpu?: string;                     // <= 200
  comment?: string;                 // <= 500
  sections: { name: "system" | "launcher_log" | "game_log" | "crash"; text: string }[]; // 1 a 4, nombres únicos
}
// 201 { code: "LR-XXXXXXXX", eraseKey: string /* 20 caracteres, se devuelve UNA vez */, retentionDays: 30 }
```

Errores: `400 bad_report | consent_required | bad_json`, `403 browser_not_allowed`, `413 too_large` (cuerpo > 80 000 caracteres o texto de las secciones > 64 KiB en UTF-8), `429 rate_limited` con `error.retryAfterSec`, `503 reports_off`. Los campos que no están en la lista se ignoran y no se guardan. El servidor vuelve a limpiar todo el texto (tokens, correos, IP, rutas con usuario, UUID, túneles, hosts) y guarda como máximo 96 KiB, recortando el principio.

Límites (dentro del propio INSERT: 1 escritura por reporte aceptado, ninguna si se rechaza; no usa `rate_limits`): 3 por hora y 8 por día por hash de IP (HMAC con sal diaria), 300 por día en total.

```ts
// DELETE /v1/reports/:code      header x-erase-key: <eraseKey>
// 204 sin cuerpo | 404 not_found (código mal, clave mal o sin clave: respuesta idéntica) | 403 browser_not_allowed
```

Se guarda solo el SHA-256 de `eraseKey`. Retención: el cron diario borra a los 30 días y pone `ip_hash` en NULL a los 2.

Admin (sesión web de admin, con registro de acciones `report.update` / `report.delete`):

| Método y ruta | Request | Respuesta | Errores propios |
| --- | --- | --- | --- |
| `GET /v1/admin/reports?status=&reason=&os=&q=&before=<id>` | `status`: `new\|seen\|fixed\|ignored`; `os`; `reason`; `q` = código exacto `LR-…`; 50 por página, id descendente | `{reports: ReportRow[], facets: {reason: [string, number][], os: …, launcherVersion: …}}` (facets: últimos 7 días, top 10; `""` = sin dato) | `400 bad_report` (filtro inválido) |
| `GET /v1/admin/reports/:id` | | `ReportFull` | `404 not_found` |
| `PATCH /v1/admin/reports/:id` | `{status?, note?: string <= 500 \| null}` (al menos uno) | `ReportRow` | `400 bad_report`, `404` |
| `DELETE /v1/admin/reports/:id` | | `204` | `404` |

```ts
interface ReportRow { id: number; code: string; createdAt: number; kind: string; reason: string | null; exitCode: number | null;
  os: string; distro: string | null; launcherVersion: string; mcVersion: string | null; status: string; bodyBytes: number }
interface ReportFull extends ReportRow { osVersion: string | null; arch: string | null; session: string | null; pkg: string | null;
  clientTag: string | null; gpu: string | null; comment: string | null; lang: string; note: string | null; body: string }
```

Nunca se devuelve el hash de IP ni el de la clave de borrado. `body` es texto de desconocidos: mostrarlo siempre como texto (`textContent`), nunca como HTML. Interruptor nuevo: `features.reports` (en `GET /v1/status` y `/v1/admin/settings`).

## Efecto de una sanción o de cerrar sesiones

Web, token del juego, `join`/`hasJoined`, chat, archivos, llamadas, voz (LiveKit: desconexión y cambio de sala), servidores compartidos (se libera el turno), ofertas para unirse e invitaciones pendientes que envió. Límites conocidos: un ticket de relay o un pase de LiveKit ya emitido dura hasta 120 s; una conexión de túnel ya abierta o una partida ya empezada no se corta.

## Interruptores

Se ven al instante en el servidor que los guardó y en el resto en **hasta 30 s**. Siempre se puede borrar, salir y colgar.
- `voice`: llamadas y voz. `GET /v1/calls` y `GET /v1/voice/:id` responden `{call:null,signals:[]}`; lo demás 503.
- `communities`: comunidades, canales y sus voces; en `unread` llegan `communities: []`, `invites: []`.
- `sharing`: servidores compartidos. Siguen: listar, manifest, have, latido y liberar el turno. Se apaga: crear, invitar, tomar turno, subir/bajar piezas, publicar versión. Excepción: quien tiene el turno en curso puede seguir con `plan`, subir piezas y `commit`. No afecta túnel ni "unirse a amigo".
- `reports`: recibir reportes de fallos (`503 reports_off`). Borrar con código sigue.
- `uploads`: subir archivos al chat (`files: false` en el chat). Descargar sigue.

## Endpoints de admin

| Método y ruta | Request | Respuesta | Errores propios |
| --- | --- | --- | --- |
| `GET /v1/admin/users` | | `{users:[{username,email,isAdmin,wasAdmin,createdAt,lastSeen,blocked:{until,reason}\|null}]}` | |
| `POST /v1/admin/users/:name/block` | `{reason: 1..200, days?: 1..365}` (sin `days` = ban) | `{username, blocked, message}` | `400 bad_reason, bad_days, self`; `404 user_not_found`; `409 target_is_admin` |
| `DELETE /v1/admin/users/:name/block` | | `{ok}` | `409 not_blocked` |
| `POST /v1/admin/users/:name/sessions/revoke` | | `{ok}` | `404 user_not_found` |
| `PUT /v1/admin/users/:name/role` | `{admin: boolean}` | `{username,isAdmin}` | `400 self`; `409 target_blocked` |
| `POST /v1/admin/users/:name/reset-password` | | `{username,temporaryPassword,expiresAt}` (vence en 24 h; cierra web, launcher, llamadas y voz) | `404 user_not_found`; `409 target_is_admin` (nunca a quien es o fue admin, ni a uno mismo) |
| `GET/POST/DELETE /v1/admin/invites[/:code]` | sin cambios | | |
| `GET /v1/admin/settings` | | `{settings: Status, limitRules:{[k]:{min,max,def}}}` | |
| `PATCH /v1/admin/settings` | cualquiera de `{registrationOpen, features:{…}, limits:{…}, minVersion: "x.y.z"\|null, notice: {text: 1..200, level?, hours?: 1..720}\|null}` | igual que GET | `400 bad_setting` |
| `GET /v1/admin/usage` | | ver abajo | |
| `GET /v1/admin/communities?after=<id>` | | `{communities:[{id,name,owner,createdAt,members}]}` (50) | |
| `GET /v1/admin/communities/:id` | | `{id,name,members:[{username,owner,invited}]}` | |
| `PATCH /v1/admin/communities/:id` | `{name}` | `{ok}` | `400 bad_name` |
| `DELETE /v1/admin/communities/:id` | | `{ok}` | |
| `DELETE /v1/admin/communities/:id/members/:name` | | `{ok}` | `404 not_member`; `409 is_owner` |
| `POST /v1/admin/storage/cleanup` | | `{freed:{chatBytes,worldBytes}}` | `503 files_unavailable`; `502 storage_failed` |
| `GET /v1/admin/audit?before=<id>` | | `{entries:[{id,at,actor,action,targetType,targetId,targetUser,detail}]}` (100; `actor`/`targetUser` null si la cuenta se borró) | |
| `POST /v1/admin/news` | `{title: 1..80, body: 1..2000, link?: https}` | `201 {id}` (se guardan 50) | `400 bad_news, bad_link` |
| `PATCH /v1/admin/news/:id` | mismos campos, opcionales; `link:null` lo quita | `{ok}` | igual |
| `DELETE /v1/admin/news/:id` | | `{ok}` | |

`usage`: `{users:{total,activeDay,activeWeek,activeMonth,newWeek,blocked}, now:{inVoice,inCalls}, content:{communities,sharedServers}, quotas:{databaseBytes,chatFileBytes,worldFileBytes,worldDownloadBytesMonth,catalogRequestsDay} (cada uno {used,limit}), notMeasured: string[]}`.
"Activo" = el launcher avisó presencia en el período. Mostrar `notMeasured` tal cual: no estimar esos valores.

`action`: `report.update|report.delete|invite.create|invite.delete|user.block|user.unblock|user.revoke_sessions|user.reset_password|user.grant_admin|user.revoke_admin|settings.update|community.rename|community.delete|community.remove_member|news.create|news.update|news.delete|storage.cleanup`.

Cambio en `DELETE /v1/me`: ahora puede responder `409 last_admin`.
