# Litoral Launcher API and website

Accounts, skins, friends, invitations, chat, voice signalling, communities, shared servers, news, administration and the
CurseForge proxy for the launcher, plus a small website (`public/`) served by the same Worker. A single Cloudflare
Worker + D1 (SQLite), both on the free plan. The launcher still works fully offline without it.

## Run and test locally

```bash
cd server
npm install
npm test            # 184 tests (15 files) against a real local D1 (miniflare)
npm run typecheck
npm run migrate:local
npm run dev         # http://localhost:8787/v1/health
```

## Deploy

Production deploys itself: Cloudflare Workers Builds runs the D1 migrations and `wrangler deploy` on every push to
`main` (root directory `server`). The steps below are only for setting up a new Worker from scratch.

```bash
npx wrangler login
npx wrangler d1 create litoral          # copy the database_id it prints into wrangler.toml
npm run migrate:remote
npm run deploy                           # prints https://litoral-launcher-api.<you>.workers.dev
```

Then set the secrets and create your own account:

```bash
npx wrangler secret put SETUP_CODE      # any long random string; only works while there are no users
npm run gen-keys                        # prints an RSA key pair; paste each block into the two commands below
npx wrangler secret put YGG_PRIVATE_KEY
npx wrangler secret put YGG_PUBLIC_KEY
```

Keep the private key somewhere safe and never change it: it signs the skins that Minecraft verifies.

Open the site, choose "Crear cuenta" and use that string as the invitation code. That first account is the admin.
After that, `OPEN_REGISTRATION` in `wrangler.toml` (or the switch in the admin panel) decides who can sign up: anyone,
or only with a single-use registration code (valid 1-90 days) created by an admin. These codes are not the friend
invitations of [Invite with a link](#invite-with-a-link).
Locally, put `SETUP_CODE=...` in `server/.dev.vars` (git-ignored).

Sessions are random tokens and only their SHA-256 is stored.

## API

JSON, with `Authorization: Bearer <token>`. Public: `health`, `register`, `login`, `account/delete`, `status`, `news`,
`friend-invites/lookup`, `reports`, skin textures, `/download`, `/i/<code>`, `/cf/v1/*` and `/yggdrasil/*`. The token is a website
session (`/v1/login`); the launcher's game (Yggdrasil) token also works on presence, relay, skin, friends, invitations,
messages, files, calls, communities, voice and shared servers. Those routes answer `426 launcher_outdated` to a
`LitoralLauncher/x.y.z` older than the version the admins require.

| Method | Path | Body | Notes |
| --- | --- | --- | --- |
| POST | `/v1/register` | `{username, password, invite, email?, over13: true}` | 3-16 chars `[A-Za-z0-9_]`, password 8-128. `invite` is needed only for the first account (`SETUP_CODE`) or while registration is closed. `over13` must be `true` (else `400 age_required`); not stored. Only the website signs up. 5 per hour per IP |
| POST | `/v1/login` | `{username, password}` | 10 per minute per IP. Same error for unknown user and wrong password |
| POST | `/v1/logout` | | Ends this session |
| GET | `/v1/me` | | |
| POST | `/v1/me/password` | `{password, newPassword}` | Signs out every other device, returns a fresh token |
| DELETE | `/v1/me` | `{password}` | Deletes the account, its sessions and friendships |
| PATCH | `/v1/me` | `{email}` | Email is optional and only stored; nothing is sent to it |
| PUT | `/v1/skin?model=classic\|slim` | raw PNG | 64x64 or 64x32, up to 16 KB. Header-only validation; Minecraft ignores a corrupt image |
| GET / DELETE | `/v1/skin` | | Your skin metadata / remove it |
| GET | `/skins/<sha256>.png` | | Public, immutable, cached for a year |
| POST / GET | `/v1/admin/invites` | `{count?, days?}` | Admin only. Up to 20 codes at once |
| DELETE | `/v1/admin/invites/:code` | | Admin only, unused codes |
| GET | `/v1/admin/users` | | Admin only |
| | `/v1/admin/*`, `/v1/status`, `/v1/news`, `/v1/account/delete` | | Sanctions, settings, usage, moderation and news: see [ADMIN-CONTRACTS.md](ADMIN-CONTRACTS.md) |
| POST | `/v1/admin/users/:name/reset-password` | | Admin only. Returns a temporary password and ends that user's sessions |
| PUT | `/v1/presence` | `{status?, activity?, join?}` | `status`: online / away / invisible. `activity` up to 40 chars. Doubles as a heartbeat. `join` = `{address, manifest}` while hosting; leaving it out withdraws it. Up to 200 KB / 600 mods |
| GET | `/v1/friends/:username/join` | | Accepted friends only: `{address, manifest, updatedAt}`, or `not_hosting` |
| GET | `/v1/friends` | | `{friends, incoming, outgoing}` in one call |
| POST | `/v1/friend-invites` | `{days?}` (1-14, default 7) | `201 {id, code, url, link, expiresAt}`. 20 per hour, 10 waiting at once |
| GET / DELETE | `/v1/friend-invites` / `/v1/friend-invites/:id` | | My unexpired invitations; revoke one |
| POST | `/v1/friend-invites/lookup` | `{code}` | Public, token optional. `{inviter, hosting, relation, used, expiresAt}`. 60 per 10 min per IP |
| POST | `/v1/friend-invites/redeem` | `{code}` | `{status: "accepted", username, already}`. 20 per hour |
| POST / GET | `/v1/messages` | `{username, text \| instance, replyTo?}` / `?with=&after=&v=2` | `v=2` adds `reactions`, `typing` and `files` (whether uploads work) |
| GET | `/v1/messages/unread` | | Unread count per friend |
| GET | `/v1/calls?after=` | | My voice call, if any, and the WebRTC signals sent to me. 90 per minute per user, counted in memory. One indexed read with no call |
| POST | `/v1/calls` | `{username}` | Calls an online friend, or adds them to my call (up to 4, all friends with each other). 12 per minute |
| POST | `/v1/calls/accept`, `/v1/calls/leave` | `{id}` | Answer; hang up or decline. Ringing lasts 45 s, a silent member is dropped after 40 s |
| POST | `/v1/calls/signal` | `{id, to, kind, sdp}` | One `offer` and one `answer` per pair, up to 12 KB. 60 per minute. Audio never passes through the server |
| POST | `/v1/messages/reactions` | `{username, id, emoji, on}` | One emoji; up to 6 per message and person |
| POST | `/v1/messages/typing` | `{username}` | Lasts 6 s |
| POST | `/v1/messages/files?with=&replyTo=&durationMs=` | raw file | Headers `content-type`, `x-file-name`, `x-caption` (percent-encoded). 10 MB; png, jpg, gif, webp, webm, ogg, mp3, m4a, wav, pdf, zip, txt, log, json. 20 per 10 min, 200 MB kept per account |
| GET | `/v1/files/:id` | | Only people of that conversation or channel |
| POST | `/v1/calls/escalate`, `/v1/calls/token` | `{id}` | Move a call to the LiveKit relay; get the pass for it |
| GET / POST / DELETE | `/v1/game-invites`, `/v1/game-invites/:id` | `{username, address, world?, version?}` | "Come to my world", friends only, lasts 15 min. 40 per hour |
| POST | `/v1/relay/ticket` | | `{ticket, relay, expiresAt}` for [the relay](../docs/RELAY.md); `503 relay_unavailable` without `RELAY_SECRET` and `RELAY_ADDR`. 30 per 10 min |
| | `/v1/communities*`, `/v1/channels/:id*` | | Communities, their text channels and files (`src/communities/routes.ts`) |
| | `/v1/voice/:id*` | | Voice channels (`src/voice/routes.ts`) |
| | `/v1/shared*` | | Shared servers: turn, chunks and members (`src/shared/routes.ts`) |
| GET | `/download` | | Redirects to the latest Windows installer |
| GET | `/i/:code` | | Invitation page (HTML) |
| POST | `/v1/reports` | see [Error reports](#error-reports-send-log) | Anonymous, opt-in. `201 {code, eraseKey, retentionDays}`. No `Origin` allowed |
| DELETE | `/v1/reports/:code` | header `x-erase-key` | Anonymous. `204`, or `404` for a wrong code or key |
| POST | `/v1/friends/requests` | `{username}` | If they already asked you, this accepts |
| POST | `/v1/friends/requests/:id/accept` or `/decline` | | Only the person who was asked |
| DELETE | `/v1/friends/:username` | | Unfriend, or cancel a request you sent |

Errors look like `{"error": {"code": "username_taken", "message": "..."}}`.

## Invite with a link

A signed-in player creates a code and shares `https://<site>/i/<code>`. The page shows who invites and whether they are
hosting, lets the visitor create an account or sign in, offers the download and an "Abrir en Litoral Launcher" button
(`litoral://invite/<code>`). Redeeming it makes the two friends (or accepts a pending request).

- Codes are 16 symbols (80 bits), shown as `XXXX-XXXX-XXXX-XXXX`; case, spaces and dashes are ignored. Only a SHA-256 is stored.
- Single use, expires, revocable. Redeeming twice with the same account is harmless.
- Lookup never returns an address. Once friends, the launcher uses `GET /v1/friends/:username/join` as usual.
- Sanctions apply: a blocked inviter's codes stop working (and are deleted when an admin blocks them); a blocked account cannot redeem. The 200 friend limit applies to both.
- Expired codes are removed by the daily cron. Needs migration `0017_friend_invites.sql`.

## Things to know

- **Presence cost.** Every heartbeat is a D1 write and the free plan allows about 100k writes a day.
  The client should ping every 120 s and only while the launcher is open (a friend counts as online for 200 s).
  That is roughly 140 users online around the clock before the free quota runs out; most people are online a few hours a day, so it goes much further.
  If this ever matters, move presence to a Durable Object or KV.
- **Passwords** use PBKDF2-SHA256 at 100,000 iterations, the maximum Workers allows. Use a long password.
- **Email is stored, not used.** Nothing is sent. A forgotten password is reset by the admin from the site. Real emails need a domain and a sending service.

- Usernames are public and searchable by exact name only. There is no user directory.

## Skins in the game (Yggdrasil)

The same Worker is a Yggdrasil authentication server, mounted at `/yggdrasil/`, so Minecraft can sign in with a Litoral account through
[authlib-injector](https://github.com/yushijinhun/authlib-injector) and show skins. Players do not install any mod.

- API root for authlib-injector: `https://<your-worker>/yggdrasil/`. The site root also sends `X-Authlib-Injector-API-Location`, so typing just the domain works.
- Sign in with the **username** (not an email). One profile per account; its UUID is random and permanent.
- Profile properties are signed with SHA1withRSA (checked against `openssl` in development).
- Uploaded skins are re-encoded before being stored: size and every checksum are verified, only the chunks needed to draw the image are kept, and the pixel data must inflate to exactly the size the header declares. This is required by the spec, because a PNG can hide other data.
- Only servers that also use authlib-injector (for example a friend's server) will accept these accounts. Official Mojang servers in online mode will not.
- Tested with the protocol suite and by hand, **not yet with a real Minecraft client**.


## Production deployment (done)

- Worker: `https://litoral-launcher-api.pedrorouge2022.workers.dev` (website + API + Yggdrasil).
- `OPEN_REGISTRATION = "true"` in `wrangler.toml`: anyone can create an account on the website with a username and
  password. Set it to `"false"` and redeploy to go back to invite-only.
- The launcher's default server is `ui/src/lib/litoral.ts` (`DEFAULT_LITORAL_SERVER`).

## Chat files (Supabase Storage, free plan)

`SUPABASE_URL` is in `wrangler.toml`. The key is a secret, set once; the Worker creates the private bucket
`chat-files` on the first upload. Without it chat works and attaching says it is not available yet.

```powershell
cd server
npx wrangler secret put SUPABASE_SERVICE_KEY   # sb_secret_... or the legacy service_role key; paste when asked
```

A daily cron deletes files and messages older than 30 days (a second cron, every 5 minutes, frees hung calls and voice places). Free Supabase projects pause after a week without use;
restore it from the dashboard if uploads start failing.

## Error reports ("Enviar registro")

The launcher can send one anonymous error report when the person asks for it. Nothing here reads an account: the
request is never authenticated and a report has no user column. Contract, limits and admin routes are in
[ADMIN-CONTRACTS.md](ADMIN-CONTRACTS.md#reportes-de-fallos). The cleaning of the text is `src/reportscrub.ts`.

Setup (once, from `server/`):

```powershell
npx wrangler secret put REPORT_SALT      # 16+ random characters; paste when asked. Never commit it
npm run migrate:remote                   # applies 0018_reports.sql (Workers Builds also runs it on deploy)
```

- `REPORT_SALT` (secret) derives a different key each UTC day; the IP is stored only as 16 hex of an HMAC with it, and
  that is set to NULL after 2 days. **Without it, or shorter than 16 characters, `POST /v1/reports` answers
  `503 reports_off`.** Changing it later is harmless (it only resets the abuse counters).
- Locally, put `REPORT_SALT=...` in `server/.dev.vars` (git-ignored). The tests set their own in `vitest.config.ts`.
- Admins can turn reports off without a deploy: panel, Funciones y límites, "Reportes de fallos" (the `reports` switch).
  Erasing with a code keeps working while it is off.
- Limits, inside the INSERT (an accepted report costs 1 write, a refused one none; `rate_limits` is not used):
  3 per hour and 8 per day per IP hash, 300 per day in total. At most 64 KiB of text per report.
- The daily cron deletes reports after 30 days and clears `ip_hash` after 2.

## Housekeeping and indexes

- The daily cron also deletes dead rows: rate-limit counters older than a day, expired web sessions and expired game tokens (`src/housekeeping.ts`).
- Migration `0019_indexes.sql` adds indexes (`messages.created_at`, `users.last_seen`, `game_invites.expires_at`, `reactions.message_id`). It is idempotent and no code needs it to work, so it can be applied before or after deploying the Worker; it only makes the cleanup and the admin counters cheaper.
- `/v1/register` checks the site-wide ceiling (60 per day) only for well-formed requests and counts only accounts that were created.

## Mod catalog proxy (`/cf/v1/*`)

Players do not need a CurseForge key, a Litoral account or a token. The Worker holds one key as the secret
`CURSEFORGE_API_KEY` and forwards only the calls the launcher makes (game, search, project, description, files,
download URL, bulk lookups and fingerprints). Limits: 300 calls per 10 minutes per IP, or 600 per account when a valid
Litoral token comes in `x-api-key`, and 40,000 per day for everyone together. The key never leaves the Worker and is
never in the repo.

```powershell
cd server
npx wrangler secret put CURSEFORGE_API_KEY   # paste the key when asked; never put it in a file or in chat
npx wrangler deploy
```

A player's own key (Settings > CurseForge) is still used first; the proxy is the fallback when there is none or
CurseForge rejects it.

## Voice relay (optional)

When two players cannot connect directly, and in voice channels above 8 people, audio goes through a LiveKit
project. Set it up with `npx wrangler secret put` for `LIVEKIT_URL`, `LIVEKIT_API_KEY` and
`LIVEKIT_API_SECRET`. Without them voice stays direct. Apply migration `0012` before deploying.
The launcher CSP only allows `*.livekit.cloud`.
