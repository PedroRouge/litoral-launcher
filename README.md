# rust-catalog

Files that matter:

- `catalog.json`: the catalog of the Litoral Rust Client that Litoral Launcher reads
  (`raw.githubusercontent.com/PedroRouge/litoral-launcher/rust-catalog/catalog.json`).
- `catalog.json.minisig`: its minisign signature (what `tauri signer sign` writes, base64), made with the same key as
  the launcher updater. It covers the exact bytes of `catalog.json`. Launchers that verify it ignore a catalog that
  does not match; older launchers ignore the file. Never edit `catalog.json` without signing it again.

Written by `.github/workflows/rust-client.yml` after the release assets are published and re-downloaded with the
right hash. Do not edit by hand. To go back to the previous client: `git revert` the last commit of this branch.
