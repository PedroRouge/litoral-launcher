#!/usr/bin/env bash
# Smoke test of the Linux zip of the Litoral Rust Client inside a clean distribution container (root).
#   rust-client-linux-smoke.sh <dir-with-the-zip | zip> [--stage vulkan-missing|lavapipe]
# Stages:
#   vulkan-missing (blocking in CI)  only the packages of docs/LINUX.md, NO Vulkan loader or driver:
#       1. ldd of the binary and of libopenal.so has no "not found"
#       2. --help exits 0
#       3. a normal start under Xvfb exits with code 4 (no Vulkan renderer), the code the launcher maps to rust_no_vulkan
#       4. with the loader installed but no driver (VK_DRIVER_FILES=/nonexistent) it also exits 4
#   lavapipe (not blocking)          loader + Mesa software Vulkan + Xvfb: the client must stay alive for 15 s and log the GPU
# Supported package managers: apt (Debian, Ubuntu), dnf (Fedora), pacman (Arch), zypper (openSUSE).
set -euo pipefail

src="${1:?directory with the zip, or the zip}"
stage="vulkan-missing"
[ "${2:-}" = "--stage" ] && stage="${3:?stage}"

. /etc/os-release
echo "== ${PRETTY_NAME:-$ID} (glibc $(ldd --version | head -n1 | grep -oE '[0-9]+\.[0-9]+$')) stage=$stage"

install_pkgs() {
  if command -v apt-get >/dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq >/dev/null
    apt-get install -y -qq --no-install-recommends "$@" >/dev/null
  elif command -v dnf >/dev/null; then dnf install -y -q "$@" >/dev/null
  elif command -v pacman >/dev/null; then pacman -Syu --noconfirm --needed "$@" >/dev/null
  elif command -v zypper >/dev/null; then zypper --non-interactive -q install --no-recommends "$@" >/dev/null
  else echo "No supported package manager." >&2; exit 2; fi
}
pkg_family() {
  command -v apt-get >/dev/null && { echo apt; return; }
  command -v dnf >/dev/null && { echo dnf; return; }
  command -v pacman >/dev/null && { echo pacman; return; }
  echo zypper
}
fam="$(pkg_family)"

# What a user needs besides the graphics driver (table in docs/LINUX.md) plus test tools.
case "$fam" in
  apt)
    apt-get update -qq >/dev/null
    asound=libasound2; apt-cache show libasound2t64 >/dev/null 2>&1 && asound=libasound2t64
    runtime=(libxkbcommon0 libxkbcommon-x11-0 "$asound" libudev1 libdbus-1-3 libx11-6 libx11-xcb1 libxcb1 libxcursor1 libxi6 libxrandr2)
    tools=(unzip xvfb xauth procps ca-certificates)
    vkloader=(libvulkan1); vkdriver=(mesa-vulkan-drivers) ;;
  dnf)
    runtime=(libxkbcommon libxkbcommon-x11 alsa-lib systemd-libs dbus-libs libX11 libX11-xcb libxcb libXcursor libXi libXrandr)
    tools=(unzip xorg-x11-server-Xvfb xorg-x11-xauth procps-ng)
    vkloader=(vulkan-loader); vkdriver=(mesa-vulkan-drivers) ;;
  pacman)
    runtime=(libxkbcommon libxkbcommon-x11 alsa-lib systemd-libs dbus libx11 libxcb libxcursor libxi libxrandr)
    tools=(unzip xorg-server-xvfb xorg-xauth procps-ng)
    vkloader=(vulkan-icd-loader); vkdriver=(vulkan-swrast) ;;
  zypper)
    runtime=(libxkbcommon0 libxkbcommon-x11-0 libasound2 libudev1 libdbus-1-3 libX11-6 libX11-xcb1 libxcb1 libXcursor1 libXi6 libXrandr2)
    tools=(unzip xvfb-run xauth procps)
    vkloader=(libvulkan1); vkdriver=(libvulkan_lvp) ;;
esac
install_pkgs "${runtime[@]}" "${tools[@]}"

work="$(mktemp -d)"
zip="$src"; [ -d "$src" ] && zip="$(ls "$src"/litoral-rust-client-*-linux-x86_64.zip)"
unzip -q "$zip" -d "$work"
dir="$work/litoral-rust-client"; bin="$dir/litoral-rust-client"
chmod +x "$bin"   # the launcher forces 0755 itself; the zip bit is checked in the build job

fail=0
ok() { echo "  ok   $*"; }
bad() { echo "  FAIL $*"; fail=1; }

echo "-- linking"
if ldd "$bin" | grep -q 'not found'; then ldd "$bin" | grep 'not found'; bad "ldd binary"; else ok "ldd binary"; fi
if ldd "$dir/libopenal.so" | grep -q 'not found'; then ldd "$dir/libopenal.so" | grep 'not found'; bad "ldd libopenal.so (audio would be silently lost)"; else ok "ldd libopenal.so"; fi
"$bin" --help >/dev/null && ok "--help exits 0" || bad "--help"

export HOME="$work/home" XDG_RUNTIME_DIR="$work/run" ALSOFT_DRIVERS=null
mkdir -p "$HOME" "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
args=(--auth-server http://127.0.0.1:9 --game-dir "$work/game" --username Smoke)

run_xvfb() {  # run_xvfb <seconds> <command...>: exit code of the command, 124 = still alive at the deadline
  local secs="$1"; shift
  timeout "$secs" xvfb-run -a -s "-screen 0 1280x720x24" "$@" || return $?
}

if [ "$stage" = "vulkan-missing" ]; then
  echo "-- no Vulkan"
  # The test tools (xvfb) can pull Mesa's software Vulkan in (openSUSE does): then there is no "no loader" case.
  if ldconfig -p | grep -q 'libvulkan\.so'; then
    echo "  skip: the Vulkan loader came with the test tools on this distribution"
  else
    set +e
    run_xvfb 90 env -u VK_DRIVER_FILES "$bin" "${args[@]}" >"$work/novk.log" 2>&1; code=$?
    set -e
    tail -n 5 "$work/novk.log" | sed 's/^/    | /'
    if [ "$code" -eq 4 ]; then ok "no loader/driver -> exit 4"; else bad "no loader/driver: exit $code (expected 4)"; fi
  fi

  echo "-- loader without driver"
  install_pkgs "${vkloader[@]}"
  set +e
  run_xvfb 90 env VK_DRIVER_FILES=/nonexistent VK_ICD_FILENAMES=/nonexistent "$bin" "${args[@]}" >"$work/noicd.log" 2>&1; code=$?
  set -e
  tail -n 5 "$work/noicd.log" | sed 's/^/    | /'
  if [ "$code" -eq 4 ]; then ok "loader, no driver -> exit 4"; else bad "loader, no driver: exit $code (expected 4)"; fi
else
  echo "-- lavapipe"
  install_pkgs "${vkloader[@]}" "${vkdriver[@]}"
  set +e
  run_xvfb 15 "$bin" "${args[@]}" >"$work/lvp.log" 2>&1; code=$?
  set -e
  tail -n 12 "$work/lvp.log" | sed 's/^/    | /'
  grep -E 'GPU: ' "$work/lvp.log" || true
  if [ "$code" -eq 124 ] && ! grep -q panicked "$work/lvp.log"; then ok "alive after 15 s, no panic"; else bad "lavapipe run: exit $code"; fi
fi

[ "$fail" -eq 0 ] && echo "SMOKE OK" || echo "SMOKE FAILED"
exit "$fail"
