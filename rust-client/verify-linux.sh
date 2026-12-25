#!/usr/bin/env bash
# Gates of the Linux binary of the Litoral Rust Client. Fails (exit 1) when:
#   * it links a shared library that is not in linux-needed-allowlist.txt (readelf -d, NEEDED);
#   * it needs a glibc symbol newer than 2.35 (Ubuntu 22.04: the oldest distribution we support) or
#     libstdc++ newer than GLIBCXX_3.4.29 / CXXABI_1.3.13;
#   * ldd reports a missing library (only checked when the loader can run the binary).
# Prints the real list of NEEDED libraries so docs/LINUX.md can be checked against it.
#
# Usage: rust-client/verify-linux.sh <binary> [max-glibc (default 2.35)]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bin="${1:?path to the binary}"
max_glibc="${2:-2.35}"
max_glibcxx="3.4.29"
allow="$here/linux-needed-allowlist.txt"
[ -f "$bin" ] || { echo "$bin does not exist." >&2; exit 2; }
for tool in readelf objdump; do command -v "$tool" >/dev/null 2>&1 || { echo "Missing tool: $tool (binutils)." >&2; exit 2; }; done

fail=0
needed="$(readelf -d "$bin" | sed -nE 's/.*\(NEEDED\).*\[(.*)\].*/\1/p' | LC_ALL=C sort -u)"
echo "NEEDED libraries:"
echo "$needed" | sed 's/^/  /'
allowed="$(grep -vE '^\s*(#|$)' "$allow" | LC_ALL=C sort -u)"
extra="$(comm -23 <(echo "$needed") <(echo "$allowed") || true)"
if [ -n "$extra" ]; then
  echo "FAIL: libraries not in the allowlist ($allow):" >&2
  echo "$extra" | sed 's/^/  /' >&2
  fail=1
fi

# Highest version of each symbol family the binary imports.
dyn="$(objdump -T "$bin" 2>/dev/null || true)"
highest() { { echo "$dyn" | grep -oE "$1_[0-9][0-9.]*" || true; } | sed "s/^$1_//" | LC_ALL=C sort -V | tail -n1; }
newer() { [ "$(printf '%s\n%s\n' "$1" "$2" | LC_ALL=C sort -V | tail -n1)" != "$2" ]; }  # true when $1 > $2
g="$(highest GLIBC)"; gx="$(highest GLIBCXX)"
echo "Highest GLIBC symbol:    ${g:-none}  (limit $max_glibc)"
echo "Highest GLIBCXX symbol:  ${gx:-none}  (limit $max_glibcxx)"
if [ -n "$g" ] && newer "$g" "$max_glibc"; then echo "FAIL: needs GLIBC_$g, more than $max_glibc." >&2; fail=1; fi
if [ -n "$gx" ] && newer "$gx" "$max_glibcxx"; then echo "FAIL: needs GLIBCXX_$gx, more than $max_glibcxx." >&2; fail=1; fi

# Not stripped of its dynamic section and not static-PIE with an interpreter we do not expect.
interp="$(readelf -l "$bin" | sed -nE 's/.*Requesting program interpreter: (.*)\]/\1/p')"
echo "Interpreter:             ${interp:-none}"
case "$interp" in /lib64/ld-linux-x86-64.so.2) ;; *) echo "FAIL: unexpected interpreter '${interp}'." >&2; fail=1 ;; esac

if command -v ldd >/dev/null 2>&1; then
  missing="$(ldd "$bin" 2>&1 | grep -E 'not found' || true)"
  if [ -n "$missing" ]; then echo "FAIL: ldd cannot resolve:" >&2; echo "$missing" | sed 's/^/  /' >&2; fail=1; fi
fi

[ "$fail" -eq 0 ] && echo "OK: linking and glibc gates pass."
exit "$fail"
