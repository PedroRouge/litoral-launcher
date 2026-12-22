# Litoral Launcher API

Accounts and friends for the launcher. A single Cloudflare Worker + D1 (SQLite), both on the free plan.
The launcher still works fully offline without it; this only powers the friends list and, later, invitations.

## Run and test locally

```bash
cd server
npm install
npm test            # 20 tests against a real local D1 (miniflare)
npm run migrate:local
npm run dev         # http://localhost:8787/v1/health
```

## Deploy

```bash
npx wrangler login
npx wrangler d1 create litoral          # copy the database_id it prints into wrangler.toml
npm run migrate:remote
npm run deploy                           # prints https://litoral-launcher-api.<you>.workers.dev
```

No secrets are needed: sessions are random tokens and only their SHA-256 is stored.

## API (all JSON, `Authorization: Bearer <token>` except register/login/health)

| Method | Path | Body | Notes |
| --- | --- | --- | --- |
| POST | `/v1/register` | `{username, password}` | 3-16 chars `[A-Za-z0-9_]`, password 8-128. 5 per hour per IP. Returns `{user, token, expiresAt}` |
| POST | `/v1/login` | `{username, password}` | 10 per minute per IP. Same error for unknown user and wrong password |
| POST | `/v1/logout` | | Ends this session |
| GET | `/v1/me` | | |
| POST | `/v1/me/password` | `{password, newPassword}` | Signs out every other device, returns a fresh token |
| DELETE | `/v1/me` | `{password}` | Deletes the account, its sessions and friendships |
| PUT | `/v1/presence` | `{status?, activity?}` | `status`: online / away / invisible. `activity` up to 40 chars. Doubles as a heartbeat |
| GET | `/v1/friends` | | `{friends, incoming, outgoing}` in one call |
| POST | `/v1/friends/requests` | `{username}` | If they already asked you, this accepts |
| POST | `/v1/friends/requests/:id/accept` or `/decline` | | Only the person who was asked |
| DELETE | `/v1/friends/:username` | | Unfriend, or cancel a request you sent |

Errors look like `{"error": {"code": "username_taken", "message": "..."}}`.

## Things to know

- **Presence cost.** Every heartbeat is a D1 write and the free plan allows about 100k writes a day.
  The client should ping every 120 s and only while the launcher is open (a friend counts as online for 150 s).
  That is roughly 140 users online around the clock before the free quota runs out; most people are online a few hours a day, so it goes much further.
  If this ever matters, move presence to a Durable Object or KV.
- **Passwords** use PBKDF2-SHA256 at 100,000 iterations, the maximum Workers allows. Use a long password.
- **No email.** There is no password reset: a forgotten password means a new account. Add email only if you want to run that.
- Usernames are public and searchable by exact name only. There is no user directory.
