# Litoral Launcher

A fast, lightweight Minecraft Java launcher built with **Rust + Tauri v2**. Glass-style desktop UI, offline-first profiles, mod loaders, built-in mod catalogs, friends, chat and voice, server hosting and automatic updates.

> Litoral Launcher is an independent project. It is not affiliated with, endorsed by or associated with Mojang Studios or Microsoft. "Minecraft" is a trademark of Mojang Studios.

## Features

### Play

- **Any release:** Vanilla, **Fabric**, **NeoForge** and **Forge**. Verified launching 1.21.1 (Vanilla, Fabric, NeoForge) and 1.20.1 (Forge).
- **Low footprint.** The launcher frees its webview while it is minimized, in the tray or behind a game in low-power mode.
- **Fast installs.** Parallel async downloads, SHA-1 verification, and a shared cache of libraries and assets across instances.
- **Java handled for you.** Detects installed Java and downloads the right runtime (8 / 17 / 21) when needed.
- **Sensible JVM flags.** Presets for G1GC (Aikar) and generational ZGC, scaled to the RAM you assign, fully editable.
- **Offline profiles.** Local username profiles, no account needed.

### Mods and instances

- **CurseForge and Modrinth catalogs.** Install mods with their required dependencies and import modpacks with one click. No API key or account needed.
- **Blocked files.** When a CurseForge author disallows third-party downloads, the launcher takes the same file from Modrinth if the author published it there, and otherwise lists it with a link so you can download and import it.
- **Updates** for installed mods and modpacks, with copies of the replaced files.
- **Import and export:** `.mrpack` modpacks and Litoral's own `.litoralpack`.
- **Share an instance** with a friend as a small recipe: their launcher downloads the files from CurseForge and Modrinth.
- **World backups**, plus local crash diagnosis, memory advice and a diagnostic zip.

### Servers

- **Host a server** on your PC, vanilla or modded to match an instance, with console, live stats and world copies.
- **No port forwarding:** friends reach it through a [playit.gg](https://playit.gg) tunnel, or through Litoral's own [relay](docs/RELAY.md) when the account server has one configured.
- **Stays on while the launcher updates.** A small keeper process holds the server and its tunnel. Quitting the launcher stops it.
- **Shared servers:** friends take turns hosting the same world.

### With a Litoral account (optional)

- Friends, presence and **Join** (prepares a matching instance and connects).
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

The installer is not signed with a code-signing certificate yet, so Windows SmartScreen may show "Windows protected your PC" the first time. Choose **More info → Run anyway**.

After that, updates install themselves.

## CurseForge key (optional)

The catalog works out of the box through the Litoral server. If you prefer your own key from the [CurseForge console](https://console.curseforge.com/), paste it in **Settings → CurseForge** or set the `CURSEFORGE_API_KEY` environment variable. Your key stays on your machine and is sent only to CurseForge.

CurseForge keys contain `$` characters. In PowerShell, always wrap the key in **single quotes** so it is not truncated:

```powershell
[Environment]::SetEnvironmentVariable('CURSEFORGE_API_KEY', 'your-key-here', 'User')
```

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
crates/litoral-relay    Relay that lets friends reach a hosted server
src-tauri               Tauri shell: commands, events, tray, window, updater
ui                      React + TypeScript + Tailwind interface
server                  Cloudflare Worker + D1: accounts, friends, chat, voice, communities and website
installer               Setup window that downloads, verifies and runs the installer
mod                     In-game invites mod (Fabric), currently switched off and not bundled
deploy                  systemd unit for the relay
scripts                 Release and signing scripts
docs                    Relay, signing and end-to-end testing notes
```

The account server has its own [README](server/README.md).

## Releasing (maintainers)

Updates are signed with a Tauri minisign key. The public key is in `src-tauri/tauri.conf.json`. The private key lives outside the repository and must never be committed.

The [Release workflow](.github/workflows/release.yml) builds, signs and publishes when the version in `src-tauri/tauri.conf.json` changes on `main`, or when a `v*` tag is pushed. To release from your own machine instead (key in `~/.tauri/litoral-launcher.key`):

```powershell
.\scripts\release.ps1 -Version X.Y.Z -Notes "What changed"
```

The script bumps the version, builds the signed installer, generates `latest.json` and creates the GitHub release. Use `-DryRun` to build everything without uploading.

## Code signing policy

See the [code signing policy](https://litoral-launcher-api.pedrorouge2022.workers.dev/code-signing) and the [privacy policy](https://litoral-launcher-api.pedrorouge2022.workers.dev/privacy).

## License

Litoral Launcher is open source under the [MIT License](LICENSE).

## Roadmap

- Microsoft and Ely.by sign-in
- Published Linux packages (deb, rpm and AppImage are configured but not released yet)

## Status

Early development. Heavy modpacks (for example All the Mods 10) have not been fully tested yet. Issues and pull requests are welcome.

---

# Litoral Launcher (español)

Launcher de Minecraft Java rápido y liviano, hecho con **Rust + Tauri v2**. Interfaz de vidrio para escritorio, perfiles offline, loaders (Fabric, NeoForge, Forge), mods, amigos, chat y voz, servidores propios y actualizaciones automáticas.

- **Instalar:** bajá el `setup.exe` de la [última release](https://github.com/PedroRouge/litoral-launcher/releases/latest) y ejecutalo. No pide permisos de administrador. Windows puede mostrar el aviso de SmartScreen la primera vez: "Más información → Ejecutar de todos modos".
- **Actualizaciones:** el launcher busca versiones nuevas solo, las descarga y te pide reiniciar. No interrumpe una partida en curso.
- **Mods:** catálogos de CurseForge y Modrinth, sin key ni cuenta. Importa modpacks `.mrpack` y `.litoralpack`, hace copias de tus mundos y explica por qué se cerró el juego.
- **Servidores:** alojá uno en tu PC sin abrir puertos. Sigue encendido mientras el launcher se actualiza, y se puede compartir para turnarse el mundo con amigos.
- **Cuenta Litoral (opcional):** amigos, chat, llamadas, comunidades y skins.
- **Key de CurseForge (opcional):** si querés usar la tuya, pegala en **Settings → CurseForge**. En PowerShell usá comillas simples al guardarla como variable de entorno, porque la key contiene `$`.
- **Compilar:** ver la sección "Build from source" de arriba.

Proyecto independiente, sin relación con Mojang ni Microsoft.

## Licencia

Litoral Launcher es software libre bajo la [licencia MIT](LICENSE).
