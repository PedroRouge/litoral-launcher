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

The local run of the deb and the rpm (Docker, same commands) passed. The AppImage was built and unpacked but its
smoke test ran only in CI.

## Still by hand on the first release

- Each package installs on a real desktop; sign-in, launching a game and hosting a server work.
- The in-app update itself, for the AppImage and for a deb: install the previous version, publish, update.
- Hosting from an AppImage: the keeper copy is taken from inside the image.

## `scripts/release.ps1`

It is still the Windows release script: it builds on Windows and writes a `latest.json` with the Windows entry
only. A release published by hand with it gets its Linux packages when the workflow runs for the same tag
(push the tag, or change the version in `tauri.conf.json` on `main`).
