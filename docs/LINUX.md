# Linux packages

x86_64 only. Three packages are built from the same source as the Windows installer:

| Package | Installs with | Updates itself |
|---|---|---|
| `.AppImage` | nothing, `chmod +x` and run | yes, replaces its own file (no password) |
| `.deb` (Debian, Ubuntu, Mint) | `sudo apt install ./Litoral-Launcher_X_amd64.deb` | yes, asks for the administrator password |
| `.rpm` (Fedora, openSUSE) | `sudo dnf install ./Litoral-Launcher-X-1.x86_64.rpm` | yes, asks for the administrator password |

## How a release is made

`.github/workflows/release.yml` runs three jobs in order:

1. **release** (Windows): builds the installer and publishes the GitHub release with `latest.json` holding the
   `windows-x86_64` entry. Same as before; nothing about Linux can undo it.
2. **linux** (Ubuntu 22.04): builds deb, rpm and AppImage signed with the same `TAURI_SIGNING_PRIVATE_KEY`,
   checks the AppImage starts under a virtual display, and keeps the files as a workflow artifact. It does not
   touch the release.
3. **finalize**: runs only if the two above succeeded. It uploads the packages, then rewrites `latest.json` with
   `scripts/merge-latest.mjs`, which refuses to write anything unless the `windows-x86_64` entry comes out identical
   to the published one. Then it downloads the published file and checks all four entries are there.

If Linux fails, finalize is skipped: the release stays exactly as the Windows job left it and Linux users simply
have no new version yet. Fix it and use "Re-run failed jobs" (the Windows job is not built twice).

## Updater keys

`tauri-plugin-updater` 2.14 looks for `linux-x86_64-<bundle>` and then `linux-x86_64`. The bundle is written
into the program when it is packaged, so an installed deb asks for `linux-x86_64-deb`, an rpm for
`linux-x86_64-rpm` and an AppImage for `linux-x86_64-appimage`. `latest.json` carries all three, each with the
`.sig` of its own file. (The Tauri documentation page only shows the plain `linux-x86_64` key and the AppImage;
the other keys were read from the plugin source and checked against the built packages.) The deb and rpm
install with `pkexec`, then `zenity`/`kdialog`, then `sudo` in a terminal, so a desktop without any of them
cannot update those two.

No change is needed in `ui/` or `src-tauri/`: the check, download, install and relaunch are the ones Windows uses.

## Checked in CI on every pull request

The `Linux packages` jobs of [`ci.yml`](../.github/workflows/ci.yml) build the three packages with a throwaway
signing key (no secret), then install each in a clean container (Ubuntu for the deb, Fedora for the rpm,
Ubuntu without WebKit for the AppImage) and run [`scripts/linux-smoke.sh`](../scripts/linux-smoke.sh) under
Xvfb and a D-Bus session. The script checks that:

- the app starts, stays up for 20 s and has its web process running;
- `litoral://` is registered (`xdg-mime`), pointing at the AppImage file when it is one;
- opening `litoral://invite/<code>` while it runs hands the link over and does not start a second app;
- the keeper (the app's own executable run with `--litoral-keeper`, from the copy under
  `~/.local/share/litoral-launcher/keeper`) keeps a stand-in server running after the launcher closes, takes a
  console command and reports the exit code.

`app-check` also runs `cargo check` of `src-tauri` on Ubuntu and Windows, and `server` runs the typecheck and the
tests of the Worker.

The same smoke test runs for the three packages in CI.

## Published

Since v0.1.42 the GitHub release carries `Litoral-Launcher_<version>_amd64.deb`, `Litoral-Launcher-<version>-1.x86_64.rpm`,
`Litoral-Launcher_<version>_amd64.AppImage` (each with its `.sig`) and a `latest.json` with the Linux entries. CI proves
they install and start in clean containers; the list below is what only a person on a real desktop can confirm.

## Still by hand

- Each package installs on a real desktop; sign-in, launching a game and hosting a server work.
- The in-app update itself, for the AppImage and for a deb: install the previous version, publish, update.
- Hosting from an AppImage: the keeper copy is taken from inside the image.

## Weak PCs

The launcher picks its own settings for a machine of 3 GB of RAM or less, or 1-2 cores (common on old netbooks and
thin laptops; the same applies on Windows): the JVM preset **Auto** resolves to **Low** (serial GC, C1 only, small initial
heap and stacks; `crates/launcher-core/src/jvm_flags.rs`) and **Light mode** (Settings) removes blur and decorative motion
and polls three times less often. Both can be changed by hand.

## `scripts/release.ps1`

It is still the Windows release script: it builds on Windows and writes a `latest.json` with the Windows entry
only. A release published by hand with it gets its Linux packages when the workflow runs for the same tag
(push the tag, or change the version in `tauri.conf.json` on `main`).

## Rust client (beta) on Linux

The **Litoral Rust Client** (a Rust instance, see the README) is published for Windows x64 **and** Linux x86_64 in
the same release, built from the same patches in the same workflow
([`rust-client.yml`](../.github/workflows/rust-client.yml), procedure in [RUST_CLIENT_RELEASE.md](RUST_CLIENT_RELEASE.md)).
The launcher downloads the zip that matches your system the first time you play a Rust instance; nothing to install by hand
except what your graphics stack may be missing (below). The launcher release itself is refused by CI unless the client
catalog offers both platforms.

Supported (built on Ubuntu 22.04, glibc 2.35 or newer):

| Distribution | Notes |
|---|---|
| Ubuntu 22.04, 24.04 and newer, Linux Mint 21+, Pop!_OS 22.04+ | tested in CI containers |
| Debian 12 and newer | tested in CI containers |
| Fedora (current) | tested in CI containers |
| openSUSE Tumbleweed and Leap 15.6 | tested in CI containers |
| Arch, Manjaro, EndeavourOS | tested in CI containers (Arch) |
| SteamOS 3 (Steam Deck) | Arch based; not tested on the device |

Not supported: Debian 11, Ubuntu 20.04, RHEL/Alma/Rocky 8 (glibc older than 2.35), Alpine (musl), NixOS without `nix-ld`,
ARM (aarch64) and macOS. The launcher shows a message instead of failing silently.

### Vulkan

<a id="vulkan"></a>

**ES.** El cliente Rust necesita un driver con Vulkan 1.2. Si el launcher dice "sin Vulkan", instala el cargador y el driver de tu GPU y vuelve a jugar:

| Familia | Comando |
|---|---|
| Debian, Ubuntu, Mint (apt) | `sudo apt install libvulkan1 mesa-vulkan-drivers` |
| Fedora (dnf) | `sudo dnf install vulkan-loader mesa-vulkan-drivers` |
| openSUSE (zypper) | `sudo zypper install libvulkan1 Mesa-vulkan-drivers` |
| Arch, SteamOS (pacman) | `sudo pacman -S vulkan-icd-loader` + el driver de tu GPU: `vulkan-radeon` (AMD), `vulkan-intel` (Intel) o `nvidia-utils` (NVIDIA) |

NVIDIA en Debian/Ubuntu/Fedora/openSUSE: usa el driver propietario de tu distribucion. Verifica con `vulkaninfo --summary` (paquete `vulkan-tools`): debe listar tu GPU con Vulkan 1.2 o superior.

**EN.** The Rust client needs a Vulkan 1.2 driver. If the launcher says "no Vulkan", install the loader and your GPU driver (commands above), then play again. NVIDIA on Debian/Ubuntu/Fedora/openSUSE: use your distribution's proprietary driver. Verify with `vulkaninfo --summary` (package `vulkan-tools`): it must list your GPU with Vulkan 1.2 or newer.

### glibc too old / glibc demasiado vieja

<a id="glibc"></a>

**ES.** El cliente exige glibc 2.35 o mas nueva (Ubuntu 22.04+, Debian 12+, Fedora, openSUSE Leap 15.6/Tumbleweed, Arch, Mint 21+, SteamOS 3). En Debian 11, Ubuntu 20.04 o RHEL/Alma/Rocky 8 no arranca (`version 'GLIBC_2.xx' not found`): actualiza la distribucion.
**EN.** The client needs glibc 2.35 or newer (the distributions above). On Debian 11, Ubuntu 20.04 or RHEL/Alma/Rocky 8 it will not start (`version 'GLIBC_2.xx' not found`): upgrade the distribution.

### No display / sin pantalla

<a id="display"></a>

**ES.** El cliente abre una ventana: necesita una sesion grafica (X11 o Wayland), es decir `DISPLAY` o `WAYLAND_DISPLAY` definidos. Por SSH, en una consola de texto o en un contenedor sin pantalla no funciona; inicia el launcher desde el escritorio.
**EN.** The client opens a window, so it needs a graphical session (X11 or Wayland): `DISPLAY` or `WAYLAND_DISPLAY` must be set. It does not work over plain SSH, on a text console or in a container without a display; start the launcher from the desktop.

### The folder does not allow running programs (noexec) / la carpeta no deja ejecutar programas

<a id="noexec"></a>

**ES.** Si el launcher dice que "el sistema no deja ejecutar el cliente Rust", la carpeta donde se guarda el cliente esta en un disco o particion montada con `noexec` (pasa con discos externos, particiones de datos o `/tmp` endurecido), o el archivo perdio el permiso de ejecucion. Reinstalar el cliente no lo arregla. Opciones:
1. Mueve los datos del launcher a una carpeta de un disco sin `noexec` (por ejemplo tu carpeta personal) y vuelve a instalar el cliente.
2. O vuelve a montar el punto con permiso de ejecucion: `sudo mount -o remount,exec <punto-de-montaje>` (para que sea permanente, quita `noexec` de esa linea en `/etc/fstab`).
Para saber en que punto esta la carpeta y con que opciones: `findmnt -T <carpeta>` (busca `noexec` en la columna OPTIONS).

**EN.** If the launcher says "the system will not let the Rust client run", the folder that holds the client is on a disk or partition mounted with `noexec` (external drives, data partitions or a hardened `/tmp`), or the file lost its execute permission. Reinstalling the client does not fix it. Options:
1. Move the launcher data to a folder on a disk without `noexec` (for example your home folder) and install the client again.
2. Or remount that mount point with execute permission: `sudo mount -o remount,exec <mount-point>` (to make it permanent, remove `noexec` from that line of `/etc/fstab`).
To see which mount point holds the folder and its options: `findmnt -T <folder>` (look for `noexec` in the OPTIONS column).

### What the client needs from the system

<a id="libraries"></a>

A GPU and driver with **Vulkan 1.2** (section above). Besides that, a normal desktop already has everything; the real
dependency list of the 0.2.16-litoral.1 binary (`readelf -d`) is only `libc`, `libm`, `libgcc_s`, `libudev` and `libdbus-1`.
Everything else is loaded with `dlopen` when needed, so a missing one shows up at run time, not at start:

| Loaded at run time | Debian / Ubuntu / Mint | Fedora | openSUSE | Arch / SteamOS |
|---|---|---|---|---|
| Vulkan loader | `libvulkan1` | `vulkan-loader` | `libvulkan1` | `vulkan-icd-loader` |
| X11 (winit) | `libx11-6 libxcursor1 libxi6 libxrandr2 libxcb1 libxkbcommon-x11-0` | `libX11 libXcursor libXi libXrandr libxcb libxkbcommon-x11` | `libX11-6 libXcursor1 libXi6 libXrandr2 libxcb1 libxkbcommon-x11-0` | `libx11 libxcursor libxi libxrandr libxcb libxkbcommon-x11` |
| Wayland, xkb | `libwayland-client0 libxkbcommon0` | `libwayland-client libxkbcommon` | `libwayland-client0 libxkbcommon0` | `wayland libxkbcommon` |
| Sound (OpenAL Soft) | `libasound2` / PipeWire / PulseAudio | `alsa-lib` | `libasound2` | `alsa-lib` |
| Linked: udev, dbus | `libudev1 libdbus-1-3` | `systemd-libs dbus-libs` | `libudev1 libdbus-1-3` | `systemd-libs dbus` |

(Without X11 libraries the client stops with "Failed to load one of xlib's shared libraries": install the X11 row.)
The linked list is enforced at build time (`rust-client/linux-needed-allowlist.txt`; the build fails if it grows). The zip
carries `libopenal.so` (OpenAL Soft, LGPL, replaceable) next to the program, like `OpenAL.dll` on Windows; the client looks
beside its own executable first, then in the system. The client logs the graphics adapter at start (`GPU: <name> (Vulkan x.y.z)`).

### What CI checks, and what only a person can

CI builds inside `ubuntu:22.04` and fails the release if the binary links a library outside the allowlist or needs a
glibc symbol newer than 2.35. The same zip is then unpacked in Ubuntu 22.04/24.04, Debian 12, Fedora, Arch and openSUSE
(Tumbleweed and Leap 15.6): it must link without missing libraries, answer `--help` and, with no Vulkan, exit with code
4 under a virtual display. A software-Vulkan run (lavapipe) is tried too but does not block a release yet.
Only a person can check a real GPU (NVIDIA, AMD, Intel, hybrid), Wayland versus X11, the Steam Deck and sound through
PipeWire; report problems from the console of the launcher.

### Building it yourself

`rust-client/build.sh --version X.Y.Z-litoral.N` (needs git, python3, zip, cmake, ninja, a C/C++ toolchain, rustup and
`libvulkan-dev libxkbcommon-dev libwayland-dev libasound2-dev libudev-dev libdbus-1-dev`; on Ubuntu,
`rust-client/install-build-deps-ubuntu.sh` installs all of it). It leaves `rust-client/dist/litoral-rust-client-<v>-linux-x86_64.zip`.
`rust-client/verify-linux.sh <binary>` runs the same gates as CI.
