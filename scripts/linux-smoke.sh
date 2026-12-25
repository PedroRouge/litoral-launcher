#!/usr/bin/env bash
# Smoke test of an installed Linux package, without a desktop:
#   scripts/linux-smoke.sh deb|rpm /usr/bin/litoral-launcher
#   scripts/linux-smoke.sh appimage path/to/Litoral-Launcher.AppImage
# Needs xvfb-run, dbus-run-session and xdg-mime. It uses a throwaway HOME.
set -euo pipefail

kind=${1:?deb, rpm or appimage}
app=$(readlink -f "${2:?path to the program}")

if [ -z "${LITORAL_SMOKE_SESSION:-}" ]; then
  export LITORAL_SMOKE_SESSION=1
  exec dbus-run-session -- xvfb-run -a bash "$0" "$kind" "$app"
fi

work=$(mktemp -d)
export HOME="$work/home" XDG_RUNTIME_DIR="$work/run"
unset XDG_DATA_HOME XDG_CONFIG_HOME XDG_CACHE_HOME
mkdir -p "$HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
# No GPU here.
export WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1
log="$work/app.log"

# Processes of this run whose program is the launcher (or its keeper copy).
ours() {
  local p exe
  for p in /proc/[0-9]*; do
    exe=$(readlink "$p/exe" 2>/dev/null) || continue
    case "${exe##*/}" in
      "$1"*) if tr '\0' '\n' < "$p/environ" 2>/dev/null | grep -qx "HOME=$HOME"; then echo "${p#/proc/}"; fi ;;
    esac
  done
}

cleanup() {
  local p
  for p in $(ours litoral-) ${pid:-}; do kill "$p" 2>/dev/null || true; done
  rm -rf "$work" 2>/dev/null || true
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  for f in "$log" "$work"/server/.litoral-keeper/*; do
    if [ -f "$f" ]; then echo "--- $f"; tail -n 60 "$f"; fi
  done >&2
  exit 1
}

# Waits up to $1 seconds for the command to succeed.
wait_for() {
  local tries=$(($1 * 5))
  shift
  until "$@"; do
    tries=$((tries - 1))
    [ "$tries" -gt 0 ] || return 1
    sleep 0.2
  done
}

chmod +x "$app" 2>/dev/null || true
"$app" > "$log" 2>&1 &
pid=$!

data="$HOME/.local/share/litoral-launcher"
has_keeper() { compgen -G "$data/keeper/litoral-keeper-*" > /dev/null; }
has_handler() { compgen -G "$HOME/.local/share/applications/*-handler.desktop" > /dev/null; }
wait_for 90 has_keeper || fail "the launcher did not leave its keeper copy"
wait_for 30 has_handler || fail "the launcher did not register litoral://"
sleep 20
kill -0 "$pid" 2>/dev/null || fail "the launcher did not stay up"
if grep -E "panicked|could not register the litoral|run the launcher itself as their keeper" "$log" >&2; then
  fail "the log reports a startup problem"
fi
pgrep -f WebKitWebProcess > /dev/null || fail "the window's web process is not running"
echo "OK: the $kind launcher starts and stays up"

handler=$(compgen -G "$HOME/.local/share/applications/*-handler.desktop" | head -n 1)
grep -q "x-scheme-handler/litoral" "$handler" || fail "$handler does not handle litoral://"
if [ "$kind" = appimage ]; then
  grep -qF "Exec=\"$app\"" "$handler" || fail "$handler does not point at the AppImage: $(grep '^Exec=' "$handler")"
else
  grep -l "x-scheme-handler/litoral" /usr/share/applications/*Litoral*.desktop > /dev/null || fail "the package does not declare litoral://"
fi
default=$(xdg-mime query default x-scheme-handler/litoral)
[ -n "$default" ] || fail "no program is registered for litoral://"
echo "OK: litoral:// is registered ($default)"

# A second launch hands the link to the running launcher and leaves.
timeout 60 "$app" "litoral://invite/ABCDEFGH23456789" >> "$log" 2>&1 || fail "the second launch did not hand over the link"
kill -0 "$pid" 2>/dev/null || fail "the launcher ended when a link was opened"
echo "OK: a link opened while it runs does not start a second launcher"

# The keeper, started as the launcher starts it: its copy, with the launcher's environment. A shell
# stands in for Java, and the launcher is closed while the "server" is still running.
keeper=$(compgen -G "$data/keeper/litoral-keeper-*" | head -n 1)
running=$(ours litoral-launcher | head -n 1)
[ -n "$running" ] || fail "the running launcher was not found"
mapfile -d '' -t app_env < "/proc/$running/environ"
server="$work/server"
dir="$server/.litoral-keeper"
mkdir -p "$dir"
: > "$dir/commands"
printf '{"java":"/bin/sh","args":["-c","echo ready; read line; echo got:$line; exit 7"],"serverDir":"%s","dataRoot":"%s"}' "$server" "$data" > "$dir/spec.json"
env -i "${app_env[@]}" "$keeper" --litoral-keeper "$dir" > "$work/keeper.log" 2>&1 &
keeper_pid=$!
wait_for 30 grep -qs ready "$dir/console.log" || { cat "$work/keeper.log" >&2; fail "the keeper copy did not start the server"; }

for p in $(ours litoral-launcher) "$pid"; do kill "$p" 2>/dev/null || true; done
wait "$pid" 2>/dev/null || true
sleep 3
kill -0 "$keeper_pid" 2>/dev/null || fail "the keeper ended with the launcher"
echo '>stop' >> "$dir/commands"
wait_for 30 test -s "$dir/exit.json" || fail "the keeper stopped answering after the launcher closed"
grep -q "got:stop" "$dir/console.log" || fail "the console command did not reach the server"
grep -qE '"code": ?7' "$dir/exit.json" || fail "wrong exit code: $(cat "$dir/exit.json")"
wait "$keeper_pid" || fail "the keeper ended with an error"
echo "OK: the keeper copy keeps the server after the launcher closes"
