# Litoral Launcher

A fast, lightweight Minecraft Java launcher built with **Rust + Tauri v2**. Glass-style desktop UI, offline-first profiles, mod loaders, built-in mod catalogs, friends, chat and voice, server hosting and automatic updates.

> Litoral Launcher is an independent project. It is not affiliated with, endorsed by or associated with Mojang Studios or Microsoft. "Minecraft" is a trademark of Mojang Studios.

## Features

### Play

- **Any release:** Vanilla, **Fabric**, **Quilt**, **NeoForge** and **Forge**. Verified launching 1.21.1 (Vanilla, Fabric, NeoForge) and 1.20.1 (Forge). Quilt is new and has not been launched in a real game yet.
- **Screenshot gallery** per instance: browse, open and delete the pictures the game took.
- **Low footprint.** The launcher frees its webview while it is minimized, in the tray or behind a game in low-power mode.
- **Fast installs.** Parallel async downloads, SHA-1 verification, and a shared cache of libraries and assets across instances.
- **Java handled for you.** Detects installed Java and downloads the right runtime (8 / 17 / 21) when needed.
- **Sensible JVM flags.** Presets for G1GC (Aikar), generational ZGC (Java 21+) and **Low** (serial GC, C1 only, small heap and stacks), scaled to the RAM you assign and fully editable. The default, **Auto**, picks Low on a weak PC (3 GB of RAM or less, or 1-2 cores) and Aikar otherwise.
- **Light mode.** For weak PCs (about 2 GB of RAM, dual-core): no blur, no decorative motion and slower background polling. It turns on by itself on such a machine and can be switched in Settings.
- **Offline profiles.** Local username profiles, no account needed.

### Rust client (beta, experimental)

A second way to play, next to Java: a **Rust instance** runs the **Litoral Rust Client**, a fork of [Pomme](https://github.com/PommeMC/Client) (a Minecraft Java client written in Rust that renders with Vulkan). It is a beta and much narrower than the Java game:

- **Needs a GPU and driver with Vulkan 1.2.** One release per client version, for both platforms at once:

  | Platform | Status |
  |---|---|
  | Windows x64 | supported |
  | Linux x86_64 (glibc 2.35+: Ubuntu 22.04+, Debian 12+, Fedora, openSUSE, Arch, Mint, SteamOS) | supported, see [docs/LINUX.md](docs/LINUX.md#vulkan) |
  | Debian 11, Ubuntu 20.04, RHEL 8, Alpine, Linux ARM, macOS | not supported |
- **Litoral account only.** The client signs in with the launcher's own account server, never with Microsoft.
- **No mods, no loaders, no Java.** Mods, memory and Java settings, and sharing or exporting are turned off for these instances.
- **Litoral servers and LAN worlds only.** Other servers are not offered.
- **Java worlds may not open.** The client reads the Java world format, but it is not complete: keep your Java worlds on Java instances.
- Minecraft 26.3 is the native version. Older ones go through a protocol translation and have rough edges; most are untested.
- The client is a separate download (about 33 MB, checked by SHA-256 before it is placed), installed the first time you play a Rust instance. It is published as a pre-release of this repository (`rust-client-v*` tags) and never reaches the launcher updater.

The source of the client (the patches on top of Pomme and the exact way to rebuild it) is in [`rust-client/`](rust-client/README.md); it is GPL-3.0-or-later with AGPL-3.0 (SteelMC) and LGPL (OpenAL Soft) parts. How the launcher handles it: [`crates/launcher-core/src/rust_client/README.md`](crates/launcher-core/src/rust_client/README.md). How it is published: [docs/RUST_CLIENT_RELEASE.md](docs/RUST_CLIENT_RELEASE.md).

### Mods and instances

- **CurseForge and Modrinth catalogs.** Install mods with their required dependencies and import modpacks with one click. Already set up: no API key or account needed.
- **Blocked files.** When a CurseForge author disallows third-party downloads, the launcher takes the same file from Modrinth if the author published it there, and otherwise lists it with a link so you can download and import it.
- **Updates** for installed mods and modpacks, with copies of the replaced files.
- **Import and export:** `.mrpack` modpacks and Litoral's own `.litoralpack`.
- **Import instances** from Prism Launcher, CurseForge and Modrinth app folders. Not tested yet against real installs of those apps.
- **Share an instance** with a friend as a small recipe: their launcher downloads the files from CurseForge and Modrinth.
- **World backups**, plus local crash diagnosis, memory advice and a diagnostic zip. Diagnosis offers a **Fix** button for the problems it knows how to repair.

### Servers

- **Host a server** on your PC: vanilla, modded to match an instance, or **Paper** / **Purpur** with plugins. Console, live stats and world copies. Paper and Purpur have not been run against the real downloads yet.
- **Schedules:** automatic restarts and backups at the times you choose.
- **LAN port detected:** when you open a game to LAN, the launcher finds the port by itself.
- **No port forwarding:** friends reach it through a free [playit.gg](https://playit.gg) tunnel. The first time, you approve it once in your browser.
- **Stays on while the launcher updates.** A small keeper process holds the server and its tunnel. Quitting the launcher stops it.
- **Shared servers:** friends take turns hosting the same world.

### With a Litoral account (optional)

- Friends, presence and **Join** (prepares a matching instance and connects).
- **Invite by link:** create a link (`litoral://invite/<code>` or `/i/<code>` on the website) and send it to anyone. The `litoral://` handler has not been tried in a real Tauri build yet.
- Chat with files, reactions and voice messages; voice calls.
- Communities with text and voice channels.
- Skins in game through [authlib-injector](https://github.com/yushijinhun/authlib-injector).
- News, notices and moderation from an admin panel on the website.

### The app

- **Automatic updates.** The launcher checks GitHub Releases on start and every 6 hours, downloads signed updates in the background and asks you to restart. It never interrupts a running game.
- **Console** with live logs, error/warning filter and copy button.
- English and Spanish interface.

## Install

1. Download `Litoral-Launcher_<version>_x64-setup.exe` from the [latest release](https://github.com/PedroRouge/litoral-launcher/releases/latest).
2. Run it. It installs per user and needs no administrator rights.

### Linux (x86_64)

Each release publishes `.deb`, `.rpm` and `.AppImage` (with their `.sig` files and their own updater entries): v0.1.42 is the latest one that carries them. See [docs/LINUX.md](docs/LINUX.md). CI installs and starts each package in a clean container on every pull request; what only a person can check (a real desktop, the in-app update, hosting from an AppImage) is listed there.

The installer is not signed with a code-signing certificate yet, so Windows SmartScreen may show "Windows protected your PC" the first time. Choose **More info → Run anyway**.

After that, updates install themselves.

## Build from source

Requirements: [Rust](https://rustup.rs/) (stable), Node.js 20+, and on Windows the Visual Studio Build Tools with the C++ workload. WebView2 ships with Windows 11.

```powershell
git clone https://github.com/PedroRouge/litoral-launcher.git
cd litoral-launcher
npm install
npm install --prefix ui
npm run tauri dev      # run the app with hot reload
npm run tauri build    # produce the NSIS installer
```

The core also has a CLI for testing without the UI:

```powershell
cargo run -p launcher-cli -- versions
cargo run -p launcher-cli -- create demo 1.21.1 --loader fabric
cargo run -p launcher-cli -- play demo --user Player
```

### Tests

```powershell
cargo test -p launcher-core
cargo test -p litoral-relay
npm test --prefix ui
npm test --prefix server    # run `npm install` in server/ first
```

### Project layout

```
crates/launcher-core    Rust library: downloads, Java, loaders, mods, launch, servers, accounts and chat
crates/launcher-cli     CLI front-end for the core
crates/litoral-relay    Own tunnel relay (optional, not deployed today; the launcher falls back to playit; see docs/RELAY.md)
src-tauri               Tauri shell: commands, events, tray, window, updater
ui                      React + TypeScript + Tailwind interface
server                  Cloudflare Worker + D1: accounts, friends, chat, voice, communities and website
installer               Setup window that downloads, verifies and runs the installer
mod                     In-game invites mod (Fabric), currently switched off and not bundled
deploy                  systemd unit for the relay
rust-client             Source offer of the beta Rust client: patches on Pomme, licenses and rebuild scripts (no binaries)
scripts                 Release, signing and Rust client publishing scripts
docs                    Relay, signing, Rust client release and end-to-end testing notes
```

The account server has its own [README](server/README.md).

## Releasing (maintainers)

Updates are signed with a Tauri minisign key. The public key is in `src-tauri/tauri.conf.json`. The private key lives outside the repository and must never be committed.

The [Release workflow](.github/workflows/release.yml) builds, signs and publishes when the version in `src-tauri/tauri.conf.json` changes on `main`, or when a `vX.Y.Z` tag is pushed. Tags such as `rust-client-v0.2.16-litoral.1` (the beta Rust client, always a pre-release) do not trigger it. To release from your own machine instead (key in `~/.tauri/litoral-launcher.key`):

```powershell
.\scripts\release.ps1 -Version X.Y.Z -Notes "What changed"
```

The script bumps the version, builds the signed installer, generates `latest.json` and creates the GitHub release. Use `-DryRun` to build everything without uploading.

## Code signing policy

See the [code signing policy](https://litoral-launcher-api.pedrorouge2022.workers.dev/code-signing) and the [privacy policy](https://litoral-launcher-api.pedrorouge2022.workers.dev/privacy).

## License

Litoral Launcher is open source under the [MIT License](LICENSE). The Rust client in [`rust-client/`](rust-client/) is a separate program under the GPL-3.0-or-later (see its [license notices](rust-client/THIRD_PARTY_LICENSES.md)).

## Roadmap

- Microsoft and Ely.by sign-in
- Manual checks of Linux on real desktops (see docs/LINUX.md)
- Code signing for the Windows installer (see docs/SIGNING.md)

## Status

Early development. Instances that use Quilt do not open in older launcher versions: they fail with `unknown loader: quilt`, so update before sharing them. Heavy modpacks (for example All the Mods 10) have not been fully tested yet. Issues and pull requests are welcome.

---

# Litoral Launcher (español)

Launcher de Minecraft Java rápido y liviano, hecho con **Rust + Tauri v2**. Interfaz de vidrio para escritorio, perfiles offline, loaders (Fabric, Quilt, NeoForge, Forge), mods, amigos, chat y voz, servidores propios y actualizaciones automáticas.

- **Instalar:** bajá el `setup.exe` de la [última release](https://github.com/PedroRouge/litoral-launcher/releases/latest) y ejecutalo. No pide permisos de administrador. Windows puede mostrar el aviso de SmartScreen la primera vez: "Más información → Ejecutar de todos modos".
- **Actualizaciones:** el launcher busca versiones nuevas solo, las descarga y te pide reiniciar. No interrumpe una partida en curso.
- **Mods:** catálogos de CurseForge y Modrinth, ya vienen configurados: no hace falta API key ni cuenta. Importa modpacks `.mrpack` y `.litoralpack`, hace copias de tus mundos y explica por qué se cerró el juego.
- **Importar:** instancias de Prism, CurseForge y Modrinth. Galería de capturas por instancia y botón **Arreglar** en el diagnóstico (todavía sin probar con instalaciones reales).
- **Servidores:** alojá uno en tu PC sin abrir puertos: vanilla, con mods, o Paper/Purpur con plugins. Reinicios y copias programados, y puerto LAN detectado solo. Sigue encendido mientras el launcher se actualiza, y se puede compartir para turnarse el mundo con amigos.
- **Invitar por link:** `litoral://invite/<código>` o `/i/<código>` en la web.
- **Linux:** cada release publica deb, rpm y AppImage (la v0.1.42 ya los trae); CI los instala y arranca en contenedores limpios. Las instancias con Quilt no abren en launchers viejos (`unknown loader: quilt`).
- **PC modesta:** el perfil de JVM *Automático* elige **Low** (GC serial, solo C1, heap y stacks chicos) en PCs de 3 GB de RAM o menos, o de 1-2 núcleos; y el **Modo ligero** saca el desenfoque y las animaciones decorativas y espacia las consultas en segundo plano (se activa solo en esas PCs y se cambia en Ajustes).
- **Cuenta Litoral (opcional):** amigos, chat, llamadas, comunidades y skins.
- **Compilar:** ver la sección "Build from source" de arriba.

Proyecto independiente, sin relación con Mojang ni Microsoft.

## Licencia

Litoral Launcher es software libre bajo la [licencia MIT](LICENSE).
