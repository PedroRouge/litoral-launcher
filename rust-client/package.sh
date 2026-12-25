#!/usr/bin/env bash
# Builds the final zip of the Litoral Rust Client for Linux (everything local, nothing is published).
#
# Zip: litoral-rust-client-<version>-linux-x86_64.zip
#   litoral-rust-client/litoral-rust-client       the compiled binary (pomme-client renamed), mode 0755
#   litoral-rust-client/libopenal.so              OpenAL Soft (LGPL) from LWJGL, sha256 pinned (tools/fetch_openal.py of the fork)
#   litoral-rust-client/LICENSE                   GPL-3.0
#   litoral-rust-client/THIRD_PARTY_LICENSES.md   attribution and notices (GPL-3.0, AGPL-3.0, LGPL)
#   litoral-rust-client/licenses/                 full AGPL-3.0 and LGPL texts
#   litoral-rust-client/SOURCE.txt                where the source of this binary comes from
# and <out-dir>/sha256sums.txt next to it.
#
# OpenAL: a .so beside the binary, exactly like OpenAL.dll on Windows (LGPL: the user can replace it). The client
# looks for libopenal.so.1 / libopenal.so in the directory of its own executable first (audio/openal.rs, by absolute
# path), so no rpath is needed; a system OpenAL is the fallback.
#
# Usage:
#   rust-client/package.sh --fork rust-client/work/fork --version 0.2.16-litoral.1
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fork=""; version=""; exe=""; out_dir="$here/dist"
upstream_tag="client-v0.2.16+26.3"
repo="https://github.com/PedroRouge/litoral-launcher"

while [ $# -gt 0 ]; do
  case "$1" in
    --fork) fork="${2:?}"; shift 2 ;;
    --version) version="${2:?}"; shift 2 ;;
    --exe) exe="${2:?}"; shift 2 ;;
    --out-dir) out_dir="${2:?}"; shift 2 ;;
    --upstream-tag) upstream_tag="${2:?}"; shift 2 ;;
    --repo) repo="${2:?}"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[ -n "$fork" ] && [ -d "$fork" ] || { echo "--fork must be the patched Pomme tree (build.sh leaves it in work/fork)." >&2; exit 2; }
if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-litoral\.[0-9]+$ ]]; then echo "--version X.Y.Z-litoral.N is required." >&2; exit 2; fi
fork="$(cd "$fork" && pwd)"
[ -n "$exe" ] || exe="$fork/target/release/pomme-client"
[ -f "$exe" ] || { echo "$exe does not exist. Build first with build.sh." >&2; exit 1; }
for tool in zip python3 sha256sum git; do command -v "$tool" >/dev/null 2>&1 || { echo "Missing tool: $tool" >&2; exit 1; }; done

mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd)"
stage_root="$out_dir/stage"
stage="$stage_root/litoral-rust-client"
rm -rf "$stage_root"
mkdir -p "$stage/licenses"

install -m 0755 "$exe" "$stage/litoral-rust-client"
# Debug info is not shipped (size); the symbols the dynamic loader needs stay.
if command -v strip >/dev/null 2>&1; then strip --strip-unneeded "$stage/litoral-rust-client" || true; fi

# --require: fail instead of shipping a mute build.
python3 "$fork/tools/fetch_openal.py" "$stage" --classifier natives-linux --require
[ -s "$stage/libopenal.so" ] || { echo "libopenal.so could not be prepared." >&2; exit 1; }
chmod 0644 "$stage/libopenal.so"

install -m 0644 "$fork/LICENSE" "$stage/LICENSE"
install -m 0644 "$here/licenses/AGPL-3.0-SteelMC.txt" "$stage/licenses/"
install -m 0644 "$here/licenses/LGPL-2.0-OpenAL-Soft.txt" "$stage/licenses/"
cat "$here/licenses/THIRD_PARTY_HEADER.md" "$fork/THIRD_PARTY_LICENSES.md" > "$stage/THIRD_PARTY_LICENSES.md"
chmod 0644 "$stage/THIRD_PARTY_LICENSES.md"

# SOURCE.txt: exact Pomme tag, commit, SteelMC and fingerprint of the patches.
up_commit="$(git -C "$fork" rev-list -n 1 "$upstream_tag" 2>/dev/null || true)"
[ -n "$up_commit" ] || { echo "The tree $fork has no tag $upstream_tag." >&2; exit 1; }
steel="$(git -C "$fork" submodule status 2>/dev/null | head -n1 | sed 's/^[ +-]*//' || true)"
patch_list="$(cd "$here/patches" && find . -maxdepth 1 -name '*.patch' | LC_ALL=C sort | sed 's|^\./||' | while read -r p; do printf '    %s  %s\n' "$(sha256sum "$p" | cut -d' ' -f1)" "$p"; done)"
tag="rust-client-v$version"
cat > "$stage/SOURCE.txt" <<SRC
Litoral Rust Client $version (linux-x86_64)

Source code corresponding to this binary (GPL-3.0-or-later; SteelMC AGPL-3.0; OpenAL Soft LGPL):

  base        : Pomme (https://github.com/PommeMC/Client)
  tag         : $upstream_tag
  commit      : $up_commit
  submodule   : $steel
  patches     : $repo/tree/$tag/rust-client/patches
  procedure   : $repo/tree/$tag/rust-client/build.sh
  repository  : $repo  (tag $tag)

Patches (sha256), in order:
$patch_list

To rebuild the binary: clone $repo at that tag and run rust-client/build.sh
(it downloads Pomme at the tag above, applies the patches with git am and builds with
cargo build --release -p pomme-client --features litoral-only). See rust-client/README.md.
libopenal.so is OpenAL Soft (LGPL), unmodified, taken from the LWJGL jar pinned by sha256 in
pomme-client/third-party/openal-natives.txt; you may replace it with your own build of OpenAL Soft.
To ask for the source code: open an issue in $repo.
SRC
chmod 0644 "$stage/SOURCE.txt"

zip_path="$out_dir/litoral-rust-client-$version-linux-x86_64.zip"
rm -f "$zip_path"
# Sorted names, no extra attributes (-X), entries with "/" and the unix mode of each file.
(cd "$stage_root" && find litoral-rust-client -type f | LC_ALL=C sort | zip -X -9 -q "$zip_path" -@)

{
  printf '%s  %s\n' "$(sha256sum "$zip_path" | cut -d' ' -f1)" "$(basename "$zip_path")"
  (cd "$stage_root" && find litoral-rust-client -type f | LC_ALL=C sort | while read -r f; do printf '%s  %s\n' "$(sha256sum "$f" | cut -d' ' -f1)" "$f"; done)
} > "$out_dir/sha256sums-linux-x86_64.txt"

echo "OK  $zip_path"
echo "    $(du -h "$zip_path" | cut -f1)"
cat "$out_dir/sha256sums-linux-x86_64.txt" | sed 's/^/    /'
