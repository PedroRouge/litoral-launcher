# Linux packages

The `linux` job of [`release.yml`](../.github/workflows/release.yml) runs after the Windows job, builds
`.deb`, `.rpm` and `.AppImage` (x86_64) on `ubuntu-22.04` and adds them to the same GitHub release, with their
`.sig` files. It only uses the existing `TAURI_SIGNING_PRIVATE_KEY` secret. If it fails, the Windows release
stays published and complete; use "Re-run failed jobs".

## Why Linux is not in `latest.json`

- The packages have never been installed or run: CI compiles `launcher-core` and the UI on Linux, but not the app.
- `deb` and `rpm` installs need administrator rights to update and each needs its own platform key. A single
  `linux-x86_64` entry pointing at the AppImage would offer them a file they cannot install.
- Adding entries means rewriting `latest.json` from a second job after it is published, which briefly removes the
  file every Windows launcher checks.

A launcher that finds no entry for its platform only records the check as unreachable and shows no error.
Linux users update by downloading the new package.

## Turning on AppImage self-update later

After testing an AppImage by hand (including the update itself, and a hosted server staying on while the app
restarts), have the Windows job wait for the Linux build and write `latest.json` once, with a
`linux-x86_64-appimage` entry holding the content of the `.AppImage.sig` and the asset URL.

## To check by hand on the first release

- Each package installs and opens; sign-in, launching a game and hosting a server work.
- `litoral://invite/<code>` opens the app (deb and rpm register it on install; an AppImage may need to register
  it when it starts).
- Hosting from an AppImage: the keeper is a copy of the app's executable, taken from inside the image.
