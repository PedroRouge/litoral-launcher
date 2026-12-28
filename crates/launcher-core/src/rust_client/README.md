# Rust client (`rust_client`)

Instances that run on the **Litoral Rust Client** (fork of Pomme, GPL-3.0) instead of Java. The client
signs in only with a **Litoral account** (`--auth-server` = the launcher's Yggdrasil server) and joins
only Litoral servers and LAN worlds. No mods, no loaders, no Java.

## Runtime of an instance: sidecar

`instances/<id>/rust.json` is the only source of truth:

```json
{ "schema": 1, "client": "litoral-rust-client", "clientTag": "v0.2.16-litoral.1" }
```

* No sidecar (or a corrupt one) = Java. Old instances are never touched.
* `Instance.runtime` / `Instance.rust_client` are computed on every `list`/`get` and are never written
  to `instance.json` (`skip_serializing`), so an old launcher that rewrites `instance.json` cannot lose
  the runtime.
* Rust instances are always `Vanilla`. `require_java(inst, what)` refuses mods, loaders, memory, Java and
  sharing/exporting with `rust_instance_has_no_mods`.

## Catalog (schema 1)

Order: fresh cache (< 6 h, `cache/rust-catalog.v2.json`) -> remote (5 s timeout, 10 min back-off after a
failure) -> stale cache (`stale: true`) -> the copy embedded in the launcher (`catalog.json`).
Everything but the embedded copy must be signed (minisign, the updater key; `catalog_sig.rs`): the remote needs
`catalog.json.minisig` next to `catalog.json` and is verified on the raw bytes before parsing; the saved copy keeps
`{catalog, sig}` and is verified again on every read. Unsigned, badly signed or older than the embedded one
(`rust_catalog_unsigned` / `rust_catalog_bad_signature` / `rust_catalog_stale`) = not used, not saved, next source.
See `docs/RUST_CLIENT_RELEASE.md`.
The remote catalog is the `catalog.json` of the `rust-catalog` branch (written by CI after the release assets exist and verify), so there is no 404 window. Launchers 0.1.38 and older read `main` and keep a catalog without Linux until they update.
`LITORAL_RUST_CATALOG` = path, `file:///` or https URL to use another catalog (development; **no signature check**).

```json
{
  "schema": 1,
  "updated": "2026-12-24",
  "clients": [{
    "id": "litoral-rust-client",
    "name": "Litoral Rust Client",
    "license": "GPL-3.0-or-later",
    "homepage": "https://github.com/PedroRouge/litoral-launcher",
    "sourceUrl": "https://github.com/PedroRouge/litoral-launcher/tree/rust-client-v0.2.16-litoral.1/rust-client",
    "basedOn": "Pomme (PommeMC/Client)",
    "tag": "v0.2.16-litoral.1",
    "stability": "experimental | beta",
    "needsLitoralAccount": true,
    "builds": [{
      "os": "windows | linux", "arch": "x86_64",
      "url": "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-<tag>/<file>.zip",
      "sha256": "<64 hex>", "size": 36000000, "exe": "litoral-rust-client/litoral-rust-client.exe"
    }],
    "versions": [
      { "mc": "26.3", "support": "native | translated | untested", "caveat": { "es": "...", "en": "..." } }
    ],
    "notes": { "es": "...", "en": "..." }
  }]
}
```

`exe` is the path of the program inside the zip, from the zip root: the fork's zip keeps everything in a
`litoral-rust-client/` folder, so it is `litoral-rust-client/litoral-rust-client.exe`.

`builds: []` = nothing published yet (status `unavailable`). The embedded catalog carries the real build of the beta
(tag, URL, hash and size of the published zip); `scripts/rust-client-release.mjs` rewrites it when a new client is
published (see `docs/RUST_CLIENT_RELEASE.md`). An example for development is in `tests/fixtures/catalog-dev.json`.
The remote copy is `catalog.json` of the `rust-catalog` branch (`DEFAULT_REMOTE`, signature in `DEFAULT_REMOTE_SIG`); it goes through the same checks.

Validation (a bad client is dropped and logged, a bad catalog is refused with `rust_catalog_invalid`):
id `[a-z0-9-]`, 64-hex sha256, size > 0 and under 600 MiB, exe a relative path without `..`, versions
unique and well formed, and every build URL must be

* https and start with `https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v`
  followed by exactly `<rest of the tag>/<file>` (no deeper path, no `%`, no user, port, query or fragment):
  an asset of a **pre-release** of the launcher's own repository whose tag is `rust-client-v...` (independent of
  the launcher's `vX.Y.Z` tags, never `latest`, so the updater never sees it), or
* `file:///...` only when `cfg!(debug_assertions)` **or** `LITORAL_RUST_CATALOG` is set. A release build
  without that variable never reads a local file.

## Download redirects

GitHub answers `releases/download/...` with a redirect to its asset storage. The zip is fetched with a client of
its own (`catalog::artifact_client`) that follows at most 5 redirects, only over https and only to `github.com`,
`objects.githubusercontent.com`, `release-assets.githubusercontent.com` and `github-releases.githubusercontent.com`
(`REDIRECT_HOSTS`); any other host stops the transfer. The SHA-256 of the catalog still decides what is placed.

## Install

`runtimes/rust/<client>/<tag>/`. Streaming SHA-256 while downloading (nothing is placed unless it equals
the catalog hash), size cap (`min(600 MiB, size * 3)`), pause/cancel through the shared `Control`,
extraction into a staging folder with zip-slip refusals (`..`, absolute, backslash, `:`, symlinks,
duplicates ignoring case, > 600 files, > 1.5 GiB unpacked), then an atomic swap. `.verified` stores the
zip hash. Shared game data: `<root>/rust/<client>/{assets,versions}`.

## Reinstall

`rust_reinstall(client)` (`LauncherCore::rust_reinstall`) installs again over a damaged copy
(`rust_missing_library`, `rust_hash_mismatch`, `rust_missing_binary`). It downloads, verifies and unpacks
beside the old copy and swaps only at the end, so a failure at any point (hash, cancel, disk) leaves the
old copy as it was; nothing is deleted first. Same progress event, pause and cancel as `rust_install`.
Refused with `rust_client_in_use` while the running instance uses the client, and with `rust_unsafe_path`
when `runtimes/rust/<client>/<tag>` has a link (symlink or junction) on the way or resolves outside the
launcher's root. A client id or tag that climbs out is `rust_catalog_invalid`.

## Launch

1. `rust_prepare` runs the client once with `--install-only --version=<mc> --game-dir=.. --assets-dir=..
   --versions-dir=..` (no window, no GPU): it downloads the game resources and prints `INSTALL <pct>
   <status>` lines, reported as progress stage `assets` (`bytesDone` = percent of 100). Exit 3 is
   `rust_assets_download_failed` (the interface offers "Retry"); cancel kills the process. This is what
   makes a first start a progress bar instead of a window that hangs.
2. `launch::start` runs `litoral-rust-client --version=<mc> --game-dir=.. --assets-dir=.. --versions-dir=..
   --no-update --auth-server=<root> --username=.. --uuid=.. [--quick-access-multiplayer=<addr>]`.
   The shared `assets`/`versions` live in `<root>/rust/<client>/`; the client keeps its caches in
   `<game-dir>/.litoral-cache/<version>`. Reinstalling never touches worlds, caches or shared resources.

* **The access token is not on the command line.** It goes in the environment of the child as
  `LITORAL_ACCESS_TOKEN`, which the client reads before any flag (the environment was chosen over
  `--access-token-stdin` because nothing has to be piped, closed or read in order, so there is no way to
  hang or to lose it, and it is not readable from the process list the way a command line is). The
  secret-variable clean-up of the child's environment runs first, so it never removes this one.
* `--flag=value` form: a value can never become another flag.
* The auth server must be https (or http on loopback).
* The token is masked in everything written down (logs, scrubbed output, Debug) and other
  secret-looking environment variables (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*API_KEY*`,
  `*CREDENTIAL*`) are removed from the child.
* Exit codes of the client: 0 normal, 1 fatal -> `rust_crashed` (the last 30 lines of
  `<game-dir>/logs/latest.log` go to the console as `latest.log: ...`, masked), 2 bad arguments ->
  `rust_spawn_failed`, 3 resources download -> `rust_assets_download_failed`, 4 no renderer ->
  `rust_no_vulkan`. Windows 0xC0000135 -> `rust_missing_library`; ended in under 10 s with another code ->
  `rust_early_exit`; anything else -> `rust_crashed`.

## Launch progress stages

`launch-progress.stage` for a Rust instance (the message is English fallback text; translate by stage).
The Java stages (`loader`, `libraries`, `assets`, `java`) are never emitted for Rust:

| stage | phase | when |
|---|---|---|
| `rust-account` | verifying | checking and refreshing the Litoral session |
| `rust-client` | verifying | checking the installed client (installs it if missing) |
| `rust-download` / `rust-verify` / `rust-extract` | downloading | installing the client (0..0.85 / 0.9 / 0.99) |
| `rust-first-start` | downloading | the client downloads the game resources before its window (progress 0..1 = percent); message "Downloading game resources (N%) <status>" |
| `rust-start` | launching, running | starting the client / it is running |

The game log of a Rust instance only has `[launcher]` lines of this module and the client's own output;
the launcher never writes Java command lines or mod counts for it.

## Error codes

`rust_hash_mismatch`, `rust_unsupported_platform`, `rust_not_published`, `rust_not_installed`,
`rust_catalog_invalid`, `rust_catalog_unreachable`, `rust_zip_unsafe`, `rust_download_too_large`,
`rust_missing_binary`, `rust_spawn_failed`, `rust_auth_server_invalid`, `rust_account_invalid`,
`rust_version_unavailable`, `rust_unknown_client`, `rust_instance_has_no_mods`, `rust_assets_download_failed`,
`rust_needs_litoral_account` (bridge), `rust_install_busy`, `rust_client_in_use`, `rust_unsafe_path` (reinstall), plus the exit reasons above.
They cross IPC as `code: detail`; texts are in `ui/src/lib/errorText.ts`.
