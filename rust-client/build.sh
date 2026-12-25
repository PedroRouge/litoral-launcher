#!/usr/bin/env bash
# Rebuilds the Litoral Rust Client for Linux from Pomme (upstream) + the patches of this folder.
# Same procedure as build.ps1 (Windows): same upstream tag, same patches, same -litoral.N version.
# Free software only; it downloads nothing but Pomme, its crates and the pinned OpenAL jar.
#
# Needs: git, python3, zip, patchelf (optional), cmake, ninja, a C/C++ toolchain, pkg-config, rustup,
# and the development packages of docs/LINUX.md ("Building the Rust client"):
#   libvulkan-dev libxkbcommon-dev libwayland-dev libasound2-dev libudev-dev libdbus-1-dev
#
# Usage (from anywhere):
#   rust-client/build.sh --version 0.2.16-litoral.1                 # clone, patch, compile, package into rust-client/dist
#   rust-client/build.sh --version 0.2.16-litoral.1 --skip-build    # only clone and apply the patches
# Options: --upstream-url URL  --upstream-tag TAG  --work DIR  --out-dir DIR
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
version=""
upstream_url="https://github.com/PommeMC/Client"
upstream_tag="client-v0.2.16+26.3"
work="$here/work"
out_dir="$here/dist"
skip_build=0

usage() { sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="${2:?--version needs a value}"; shift 2 ;;
    --upstream-url) upstream_url="${2:?}"; shift 2 ;;
    --upstream-tag) upstream_tag="${2:?}"; shift 2 ;;
    --work) work="${2:?}"; shift 2 ;;
    --out-dir) out_dir="${2:?}"; shift 2 ;;
    --skip-build) skip_build=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-litoral\.[0-9]+$ ]]; then
  echo "--version X.Y.Z-litoral.N is required (for example 0.2.16-litoral.1)." >&2
  exit 2
fi

fork="$work/fork"
rm -rf "$fork"
mkdir -p "$work"

git -c advice.detachedHead=false clone --quiet "$upstream_url" "$fork"
git -C "$fork" -c advice.detachedHead=false checkout --quiet "$upstream_tag" \
  || { echo "The tag $upstream_tag does not exist in $upstream_url." >&2; exit 1; }
git -C "$fork" checkout --quiet -b litoral

# git am wants an identity: a fixed one, only for this work tree.
export GIT_COMMITTER_NAME="Litoral Labs" GIT_COMMITTER_EMAIL="noreply@litorallabs.invalid"
mapfile -t patches < <(find "$here/patches" -maxdepth 1 -name '*.patch' | LC_ALL=C sort)
if [ "${#patches[@]}" -eq 0 ]; then echo "No patches in $here/patches." >&2; exit 1; fi
if ! git -C "$fork" -c user.name="Litoral Labs" -c user.email="noreply@litorallabs.invalid" am --quiet "${patches[@]}"; then
  git -C "$fork" am --abort 2>/dev/null || true
  echo "The patches do not apply on this tag." >&2
  exit 1
fi
echo "Patches applied: ${#patches[@]} on $upstream_tag"
if [ "$skip_build" -eq 1 ]; then echo "Patched tree in $fork"; exit 0; fi

git -C "$fork" submodule update --init --recursive

# The fork pins a nightly in rust-toolchain.toml. Install exactly that one with the minimal profile and
# force it, so rustup does not also download clippy, rustfmt, rust-analyzer and rust-src for a release build.
channel="$(sed -nE 's/^channel *= *"([^"]+)".*/\1/p' "$fork/rust-toolchain.toml" | head -n1)"
if [ -n "$channel" ] && command -v rustup >/dev/null 2>&1; then
  rustup toolchain install "$channel" --profile minimal --no-self-update
  export RUSTUP_TOOLCHAIN="$channel"
fi
command -v cargo >/dev/null 2>&1 || { echo "cargo not found: install rustup (https://rustup.rs)." >&2; exit 1; }
echo "Toolchain: $(cargo --version) / $(rustc --version)"

# CARGO_TARGET_DIR outside the clone lets CI cache compiled dependencies between runs (the clone is recreated).
target_dir="${CARGO_TARGET_DIR:-$fork/target}"
(cd "$fork" && CARGO_TARGET_DIR="$target_dir" cargo build --release -p pomme-client --features litoral-only)

"$here/package.sh" --fork "$fork" --exe "$target_dir/release/pomme-client" --version "$version" --upstream-tag "$upstream_tag" --out-dir "$out_dir"
