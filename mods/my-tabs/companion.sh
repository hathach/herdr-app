#!/bin/sh
# A detached side panel's own OS window: a second herdr-app on the home <main>/companion/<panel>, sharing the main
# window's settings, keys, programs, themes and my-* mods. my-tabs passes the layout and first shared state.
#   companion.sh open <main> <panel> <layout json> <shared json>  writes the layout (shared state only once) and starts the
#                                                                window unless it already answers
#   companion.sh running <main> <panel>...                       prints each panel whose window answers
#   companion.sh do <main> <panel> <command>                     runs an app command in that panel's window
#   companion.sh close <main> <panel>                            closes that panel's window, retrying in the background
#                                                                while it starts, until open clears the request
#   companion.sh dock <main> <panel>                             asks the main window to dock the panel
set -eu
cmd=$1 main=$2
shift 2
home_of() { printf '%s/companion/%s' "$main" "$1"; }
# open and close take their panel's lock, so a close attempt is never in flight while an open looks for the window.
lock_of() { printf '%s/companion/%s.lock' "$main" "$1"; }
answers() { HERDR_APP_HOME=$(home_of "$1") herdr-app status >/dev/null 2>&1; }

case $cmd in
open)
  [ $# -eq 3 ] || { echo "usage: companion.sh open <main> <panel> <layout json> <shared json>" >&2; exit 2; }
  home=$(home_of "$1")
  command -v herdr-app >/dev/null || { echo "herdr-app is not on PATH" >&2; exit 1; }
  # A Unix socket path holds at most 107 bytes.
  sock=$home/herdr-app.sock
  [ ${#sock} -le 107 ] || { echo "$sock is longer than a socket path can be: use a shorter app home" >&2; exit 1; }
  mkdir -p "$home/layouts" "$home/mods" "$main/companion/focus"
  exec 9>"$(lock_of "$1")"
  flock 9
  rm -f "$home/closing"
  for f in settings.json keys.json programs.json themes; do
    if [ -e "$main/$f" ]; then ln -sfn "$main/$f" "$home/$f"; fi
  done
  for m in "$main"/mods/my-*; do ln -sfn "$m" "$home/mods/"; done
  printf '%s\n' "$2" >"$home/layouts/my-panel.json"
  [ -e "$home/shared.json" ] || printf '%s\n' "$3" >"$home/shared.json"
  for f in seen.json update-notes.json; do
    [ -e "$home/$f" ] || [ ! -e "$main/$f" ] || cp "$main/$f" "$home/$f"
  done
  answers "$1" && exit 0
  HERDR_APP_HOME=$home setsid -f herdr-app >"$home/herdr-app.log" 2>&1 </dev/null 9>&-
  ;;
running)
  for panel in "$@"; do if answers "$panel"; then echo "$panel"; fi; done
  ;;
do)
  [ $# -eq 2 ] || { echo "usage: companion.sh do <main> <panel> <command>" >&2; exit 2; }
  HERDR_APP_HOME=$(home_of "$1") herdr-app "do" "$2"
  ;;
close)
  [ $# -eq 1 ] || { echo "usage: companion.sh close <main> <panel>" >&2; exit 2; }
  home=$(home_of "$1") lock=$(lock_of "$1")
  [ -d "$home" ] || exit 0
  touch "$home/closing"
  # A window still starting doesn't take commands yet, and the main window may quit meanwhile: retry from outside it,
  # until an open takes the request back. A closed window can answer a moment longer, so wait for it to stop.
  # shellcheck disable=SC2016 # the inner script expands its own arguments
  setsid -f sh -c 'i=0
    while [ $i -lt 30 ]; do
      exec 9>"$2"
      flock 9
      [ -e "$1/closing" ] || exit 0
      if HERDR_APP_HOME=$1 herdr-app "do" window.close >/dev/null 2>&1; then
        j=0
        while [ $j -lt 50 ] && HERDR_APP_HOME=$1 herdr-app status >/dev/null 2>&1; do j=$((j + 1)); sleep 0.1; done
        rm -f "$1/closing"
        exit 0
      fi
      exec 9>&-
      i=$((i + 1))
      sleep 1
    done' close "$home" "$lock" >/dev/null 2>&1 </dev/null
  ;;
dock)
  [ $# -eq 1 ] || { echo "usage: companion.sh dock <main> <panel>" >&2; exit 2; }
  HERDR_APP_HOME=$main herdr-app "do" "my-tabs.dock=$1"
  ;;
*)
  echo "companion.sh: unknown command $cmd" >&2
  exit 2
  ;;
esac
