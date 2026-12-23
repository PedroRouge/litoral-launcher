# Litoral Launcher

A fast, lightweight Minecraft Java launcher built with **Rust + Tauri v2**. Glass-style desktop UI, offline-first profiles, mod loaders and a built-in CurseForge catalog, with automatic updates.

> Litoral Launcher is an independent project. It is not affiliated with, endorsed by or associated with Mojang Studios or Microsoft. "Minecraft" is a trademark of Mojang Studios.

## Features

- **Play** any release: Vanilla, **Fabric**, **NeoForge** and **Forge**. Verified launching 1.21.1 (Vanilla, Fabric, NeoForge) and 1.20.1 (Forge).
- **Low footprint.** The Rust core handles downloads, caching and launching. When a game starts, the launcher can close its webview and keep only a tray process, so it uses almost no RAM while you play.
- **Fast installs.** Parallel async downloads, SHA-1 verification, and a shared cache of libraries and assets across instances.
- **Java handled for you.** Detects installed Java and downloads the right runtime (8 / 17 / 21) when needed.
- **Sensible JVM flags.** Presets for G1GC (Aikar) and generational ZGC, scaled to the RAM you assign, fully editable.
- **CurseForge catalog.** Search mods and modpacks, install them with required dependencies, and import modpacks with one click. Files whose authors disallow third-party downloads are listed with a link so you can download them manually and import them.
- **`.mrpack` import** for Modrinth modpacks.
- **Offline profiles.** Local username profiles, no account needed. The auth layer is a trait, so Microsoft and Ely.by sign-in can be added without reworking the launcher.
- **Console** with live logs, error/warning filter and copy button.
- **Automatic updates.** The launcher checks GitHub Releases on start and every 6 hours, downloads signed updates in the background and asks you to restart. It never interrupts a running game.
- English and Spanish interface.

## Install

1. Download `Litoral-Launcher_<version>_x64-setup.exe` from the [latest release](https://github.com/PedroRouge/litoral-launcher/releases/latest).
2. Run it. It installs per user and needs no administrator rights.

The installer is not signed with a code-signing certificate yet, so Windows SmartScreen may show "Windows protected your PC" the first time. Choose **More info → Run anyway**.

After that, updates install themselves.

## CurseForge setup

The catalog needs a free API key from the [CurseForge console](https://console.curseforge.com/). Your key stays on your machine and is never sent anywhere except CurseForge.

Either paste it in **Settings → CurseForge**, or set the `CURSEFORGE_API_KEY` environment variable.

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
cargo test -p launcher-core
```

### Project layout

```
crates/launcher-core   Rust library: manifests, downloads, Java, JVM flags, loaders, CurseForge, launch
crates/launcher-cli    CLI front-end for the core
src-tauri              Tauri shell: commands, events, tray, window, updater
ui                     React + TypeScript + Tailwind interface
scripts/release.ps1    Build, sign and publish a release
```

## Releasing (maintainers)

Updates are signed with a Tauri minisign key. The public key is in `src-tauri/tauri.conf.json`. The private key lives outside the repository (`~/.tauri/litoral-launcher.key`) and must never be committed.

```powershell
.\scripts\release.ps1 -Version 0.1.1 -Notes "What changed"
```

The script bumps the version, builds the signed installer, generates `latest.json` and creates the GitHub release. Use `-DryRun` to build everything without uploading.

## Code signing policy

See the [code signing policy](https://litoral-launcher-api.pedrorouge2022.workers.dev/code-signing) and the [privacy policy](https://litoral-launcher-api.pedrorouge2022.workers.dev/privacy).

## License

Litoral Launcher is open source under the [MIT License](LICENSE).

## Roadmap

- Microsoft and Ely.by sign-in
- Launcher accounts and friends list
- Peer-to-peer invites to play on a friend's world, without port forwarding
- Linux packages (deb, rpm, AppImage)

## Status

Early development. Heavy modpacks (for example All the Mods 10) have not been fully tested yet. Issues and pull requests are welcome.

---

# Litoral Launcher (español)

Launcher de Minecraft Java rápido y liviano, hecho con **Rust + Tauri v2**. Interfaz de vidrio para escritorio, perfiles offline, loaders (Fabric, NeoForge, Forge), catálogo de CurseForge integrado y actualizaciones automáticas.

- **Instalar:** bajá el `setup.exe` de la [última release](https://github.com/PedroRouge/litoral-launcher/releases/latest) y ejecutalo. No pide permisos de administrador. Windows puede mostrar el aviso de SmartScreen la primera vez: "Más información → Ejecutar de todos modos".
- **Actualizaciones:** el launcher busca versiones nuevas solo, las descarga y te pide reiniciar. No interrumpe una partida en curso.
- **CurseForge:** conseguí una key gratis en https://console.curseforge.com/ y pegala en **Settings → CurseForge**. En PowerShell usá comillas simples al guardarla como variable de entorno, porque la key contiene `$`.
- **Compilar:** ver la sección "Build from source" de arriba.

Proyecto independiente, sin relación con Mojang ni Microsoft.

## Licencia

Litoral Launcher es software libre bajo la [licencia MIT](LICENSE).
