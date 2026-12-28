#!/usr/bin/env bash
# Writes catalog.json to the orphan branch `rust-catalog` of this repository: the file the launchers read
# (raw.githubusercontent.com/<repo>/rust-catalog/catalog.json). Why a branch and not `main`: main is protected
# (GitHub Flow, nobody pushes), and the catalog must only change AFTER the release assets exist and were checked.
# The branch keeps history (audit trail and rollback: `git revert` of its last commit).
#
# Without --push it only prepares the commit in a temporary clone and shows it (dry run). Nothing is published
# unless --push is given; the rust-client.yml workflow passes it, a person can pass it too.
#
#   scripts/rust-catalog-branch.sh --catalog catalog.json --sig catalog.json.minisig --message "text"           # dry run
#   scripts/rust-catalog-branch.sh --catalog catalog.json --sig catalog.json.minisig --message "text" --push    # publish
#   scripts/rust-catalog-branch.sh --seed --push        # first time: current embedded catalog
#
# --sig is the minisign signature of catalog.json (what `tauri signer sign` writes); it is published next to it as
# catalog.json.minisig, in the same commit. Launchers that verify signatures ignore a catalog without it, so --push
# requires it (only --seed, the bootstrap of the branch, may go without).
#
# Env: REMOTE (default: origin), REMOTE_URL (overrides the address of REMOTE; used by tests), BRANCH (default: rust-catalog)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
remote="${REMOTE:-origin}"
branch="${BRANCH:-rust-catalog}"
catalog=""; message=""; sig=""; push=0; seed=0

while [ $# -gt 0 ]; do
  case "$1" in
    --catalog) catalog="${2:?}"; shift 2 ;;
    --message) message="${2:?}"; shift 2 ;;
    --sig) sig="${2:?}"; shift 2 ;;
    --push) push=1; shift ;;
    --seed) seed=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
if [ "$seed" -eq 1 ]; then
  catalog="$root/crates/launcher-core/src/rust_client/catalog.json"
  message="${message:-Seed: catalog of the Rust client as embedded in the launcher}"
fi
[ -f "$catalog" ] || { echo "--catalog <file> is required." >&2; exit 2; }
[ -n "$message" ] || { echo "--message is required." >&2; exit 2; }
if [ -n "$sig" ]; then
  [ -s "$sig" ] || { echo "--sig: $sig is missing or empty." >&2; exit 2; }
  [ "$(wc -c < "$sig")" -le 4096 ] || { echo "--sig: $sig is too big to be a signature." >&2; exit 2; }
elif [ "$push" -eq 1 ] && [ "$seed" -ne 1 ]; then
  echo "--push needs --sig <catalog.json.minisig>: an unsigned catalog is never published." >&2; exit 2
fi

# The same gate the launcher release uses; the structure must be valid before anything is written.
if [ "$seed" -eq 1 ]; then require=(--no-require); else require=(); fi
node "$root/scripts/rust-catalog-check.mjs" --catalog "$catalog" "${require[@]}"

url="${REMOTE_URL:-$(git -C "$root" remote get-url "$remote")}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
tag_of() { node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(c.clients.find(x=>x.id==="litoral-rust-client")?.tag??"")' "$1"; }

if git ls-remote --exit-code --heads "$url" "$branch" >/dev/null 2>&1; then
  git clone --quiet --depth 1 --branch "$branch" "$url" "$work/repo"
  # Never go backwards: the version of the new catalog must not be older than the published one.
  old_tag="$(tag_of "$work/repo/catalog.json")"
  new_tag="$(tag_of "$catalog")"
  node --input-type=module -e '
    const { pathToFileURL } = await import("node:url");
    const { resolve } = await import("node:path");
    const { compareVersions } = await import(pathToFileURL(resolve(process.argv[1])).href);
    const [, , oldTag, newTag] = process.argv;
    if (oldTag && compareVersions(newTag, oldTag) < 0) {
      console.error(`The branch has ${oldTag}, this catalog is older (${newTag}).`);
      process.exit(1);
    }
  ' "$root/scripts/lib/rust-catalog.mjs" "$old_tag" "$new_tag"
else
  git init --quiet "$work/repo"
  git -C "$work/repo" checkout --quiet --orphan "$branch"
  git -C "$work/repo" remote add "$remote" "$url"
fi
cp "$catalog" "$work/repo/catalog.json"
if [ -n "$sig" ]; then cp "$sig" "$work/repo/catalog.json.minisig"; else rm -f "$work/repo/catalog.json.minisig"; fi
cat > "$work/repo/README.md" <<'README'
# rust-catalog

Files that matter:

- `catalog.json`: the catalog of the Litoral Rust Client that Litoral Launcher reads
  (`raw.githubusercontent.com/PedroRouge/litoral-launcher/rust-catalog/catalog.json`).
- `catalog.json.minisig`: its minisign signature (what `tauri signer sign` writes, base64), made with the same key as
  the launcher updater. It covers the exact bytes of `catalog.json`. Launchers that verify it ignore a catalog that
  does not match; older launchers ignore the file. Never edit `catalog.json` without signing it again.

Written by `.github/workflows/rust-client.yml` after the release assets are published and re-downloaded with the
right hash. Do not edit by hand. To go back to the previous client: `git revert` the last commit of this branch.
README
cd "$work/repo"
git add catalog.json README.md
[ -f catalog.json.minisig ] && git add catalog.json.minisig || git rm --quiet --cached --ignore-unmatch catalog.json.minisig
if git diff --cached --quiet; then echo "The branch already has this catalog: nothing to do."; exit 0; fi
git -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" commit --quiet -m "$message"
git --no-pager log --stat -1 --format='%h %s'
if [ "$push" -eq 1 ]; then
  # In CI the temporary clone has no credentials: authenticate this one push with GH_TOKEN (never printed;
  # the header is passed through the environment, not through the command line).
  if [ -n "${GH_TOKEN:-}" ] && [[ "$url" == https://github.com/* ]]; then
    basic="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 | tr -d '\n')"
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic" \
      git push "$remote" "HEAD:refs/heads/$branch"
  else
    git push "$remote" "HEAD:refs/heads/$branch"
  fi
  echo "Pushed $remote/$branch."
else
  echo "Dry run: not pushed (add --push)."
fi
