Fixtures of `rust_client/catalog_sig.rs` and `catalog.rs`. TEST ONLY: signed with a throwaway minisign key
(no password; its private half is not stored) that has nothing to do with the real updater key (`src-tauri/tauri.conf.json`).
Byte-exact (`-text` in `.gitattributes`): the signatures cover the exact bytes of the files.

- `catalog.json` / `catalog.json.minisig`: valid catalog (tag v9.0.0-litoral.1), signed with `test.key`.
- `catalog-old.json` / `catalog-old.json.minisig`: older catalog (tag v0.0.1-litoral.1), same key (rollback test).
- `catalog.wrong-file.minisig`: signature by `test.key` of the same bytes but of a file named `foo.exe`.
- `catalog.other-key.minisig`: signature of `catalog.json` by another key.
- `test.pub`: public key in the base64 form of `tauri.conf.json`.

Regenerate: `npx tauri signer generate --ci -p "" -w test.key`, put `test.key.pub` in `test.pub`, then
`TAURI_SIGNING_PRIVATE_KEY="$(cat test.key)" TAURI_SIGNING_PRIVATE_KEY_PASSWORD= npx tauri signer sign catalog.json`
(writes `catalog.json.sig`; rename to `.minisig`; the signed file must be named `catalog.json`). Do not commit the key.
