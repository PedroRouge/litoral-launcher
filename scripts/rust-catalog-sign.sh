#!/usr/bin/env bash
# Signs catalog.json with the launcher's updater key (minisign, through `tauri signer sign`) and checks the result
# with the code the launcher itself uses (cargo example verify_catalog_sig), so a signature the launcher would refuse
# never reaches the branch.
#
#   TAURI_SIGNING_PRIVATE_KEY=... [TAURI_SIGNING_PRIVATE_KEY_PASSWORD=...] scripts/rust-catalog-sign.sh <dir>/catalog.json <out.minisig>
#
# The file must be called catalog.json: its name goes into the signed comment and the launcher requires it.
# The key comes only from the environment (a CI secret); it is never printed. Fails closed: no key, no signature.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
catalog="${1:?usage: rust-catalog-sign.sh <dir>/catalog.json <out.minisig>}"
out="${2:?usage: rust-catalog-sign.sh <dir>/catalog.json <out.minisig>}"

[ -f "$catalog" ] || { echo "No such file: $catalog" >&2; exit 2; }
[ "$(basename "$catalog")" = "catalog.json" ] || { echo "The file to sign must be named catalog.json." >&2; exit 2; }
if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  echo "::error::TAURI_SIGNING_PRIVATE_KEY is not set (repository secret). The catalog is not published unsigned." >&2
  exit 1
fi

if [ ! -x "$root/node_modules/.bin/tauri" ]; then
  (cd "$root" && npm ci --no-audit --no-fund --ignore-scripts)
fi
rm -f "$catalog.sig"
(cd "$root" && npx --no-install tauri signer sign "$(cd "$(dirname "$catalog")" && pwd)/catalog.json" >/dev/null)
[ -s "$catalog.sig" ] || { echo "::error::tauri signer sign did not write $catalog.sig" >&2; exit 1; }
mv "$catalog.sig" "$out"

(cd "$root" && cargo run --locked -q -p launcher-core --example verify_catalog_sig -- "$catalog" "$out")
echo "Signed: $out"
