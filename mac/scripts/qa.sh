#!/usr/bin/env bash
# The Mac app's click-through, one stage per call, run on an Offstage desktop
# sandbox by .offstage/mac-qa.mjs from the checkout's root (which holds mac/).
# It tests the app people download, not a build of this checkout:
#
#   install  Rudder.dmg of the release QA_TAG (default: the latest), checked
#            the way Gatekeeper and Sparkle see it, into ~/Applications
#   run      the installed app signed in with QA_PAIR_CODE against QA_SERVER:
#            a screenshot of each screen in QA_SCREENS, and what its web view
#            stored (proof the page loaded and ran, even where nothing shows)
#   update   the release QA_FROM_TAG installed, then Sparkle's own background
#            update to the latest release, installed when Rudder quits
#   control  QA_SERVER's sign-in page in Safari and in a bare WKWebView
#            (qa-webview.swift), to tell a blank web view in Rudder from a
#            desktop where Apple WebKit draws nothing
#   collect  ../out.tgz with qa-out/, handed over in parts
#
# The desktop is driven through the slot's session daemon
# (OFFSTAGE_SESSION_SOCKET): screenshots and keys, no Accessibility needed.
# Nothing from the signed-in account is printed: it goes to files only.
set -euo pipefail

stage="${1:?usage: mac/scripts/qa.sh install|run|update|control|collect}"
root="$PWD"
out="$root/../qa-out"
app="$HOME/Applications/Rudder.app"
domain=ai.exla.rudder.mac
releases=https://github.com/exla-ai/rudder/releases
mkdir -p "$out" "$HOME/Applications"

fail() { echo "failed: $*"; exit 1; }

# One request to the session daemon: `desk shot <name>` saves a PNG in qa-out,
# `desk key cmd+q` presses keys in the app in front.
desk() {
  python3 - "$@" <<'PY'
import base64, json, os, socket, sys
op, arg = sys.argv[1], sys.argv[2]
if op == "shot":
    request = {"op": "screenshot", "maxDimension": 2400}
elif op == "key":
    request = {"op": "input", "actions": [{"type": "key", "key": arg}]}
else:
    sys.exit(f"desk: unknown op {op}")
path = os.environ.get("OFFSTAGE_SESSION_SOCKET")
if not path:
    sys.exit("desk: OFFSTAGE_SESSION_SOCKET is not set (not a gui sandbox?)")
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(60)
s.connect(path)
s.sendall((json.dumps(request) + "\n").encode())
data = b""
while not data.endswith(b"\n"):
    chunk = s.recv(1 << 20)
    if not chunk:
        break
    data += chunk
answer = json.loads(data)
if not answer.get("ok"):
    sys.exit(f"desk {op} {arg}: {answer}")
if op == "shot":
    with open(arg, "wb") as f:
        f.write(base64.b64decode(answer["png"]))
PY
}

shot() { desk shot "$out/$1.png"; echo "screenshot $1"; }

version_of() { defaults read "$1/Contents/Info.plist" CFBundleShortVersionString; }

running() { pgrep -x Rudder > /dev/null; }

launch() {
  open "$app"
  for _ in $(seq 30); do running && break; sleep 1; done
  running || fail "Rudder did not start"
  sleep "${1:-10}"
}

# Cmd+Q, as a person quits it: Sparkle installs a downloaded update then.
quit_app() {
  desk key cmd+q
  for _ in $(seq 30); do running || return 0; sleep 1; done
  fail "Rudder did not quit on Cmd+Q"
}

# The release's DMG into ~/Applications, after the checks a downloaded copy
# must pass: signature, notarization ticket, Gatekeeper.
install_release() {
  local tag="$1" url dmg mnt
  if [[ -z "$tag" ]]; then url="$releases/latest/download/Rudder.dmg"; else url="$releases/download/$tag/Rudder.dmg"; fi
  dmg="$root/../Rudder-${tag:-latest}.dmg"
  curl -fsSL -o "$dmg" "$url" || fail "download $url"
  xcrun stapler validate "$dmg" > "$out/stapler-dmg-${tag:-latest}.txt" 2>&1 || fail "the DMG has no valid notarization ticket"
  mnt="$(mktemp -d)"
  hdiutil attach -nobrowse -readonly -mountpoint "$mnt" "$dmg" > /dev/null
  rm -rf "$app"
  ditto "$mnt/Rudder.app" "$app"
  hdiutil detach "$mnt" > /dev/null
  codesign --verify --deep --verbose=2 "$app" > "$out/codesign-${tag:-latest}.txt" 2>&1 || fail "the signature does not verify (see codesign-${tag:-latest}.txt)"
  # Strict also refuses extended attributes on the bundle, like the Finder
  # info the DMG's hide_extensions sets: a finding, not a broken signature.
  if ! codesign --verify --deep --strict "$app" > "$out/codesign-strict-${tag:-latest}.txt" 2>&1; then
    echo "finding: strict codesign: $(tail -1 "$out/codesign-strict-${tag:-latest}.txt")"
  fi
  xattr -l "$app" > "$out/xattr-${tag:-latest}.txt" 2>&1 || true
  spctl --assess --type execute -vv "$app" > "$out/gatekeeper-${tag:-latest}.txt" 2>&1 || fail "Gatekeeper refuses the app (see gatekeeper-${tag:-latest}.txt)"
  grep -q "source=Notarized Developer ID" "$out/gatekeeper-${tag:-latest}.txt" || fail "Gatekeeper accepts it, but not as notarized Developer ID"
  echo "installed Rudder $(version_of "$app") from ${tag:-the latest release}: signed, notarized, accepted by Gatekeeper"
}

case "$stage" in
  install)
    install_release "${QA_TAG:-}"
    ;;

  run)
    : "${QA_PAIR_CODE:?QA_PAIR_CODE is required}" "${QA_SERVER:?QA_SERVER is required}"
    [[ -d "$app" ]] || fail "install first"
    defaults write "$domain" lastURL "$QA_SERVER/app"
    launch 8
    shot 00-sign-in
    open "rudder://pair?code=$QA_PAIR_CODE"
    sleep 15
    shot 01-home
    # The first run tour covers Home; Escape closes it, and it stays closed.
    desk key escape
    sleep 2
    shot 02-home
    desk key cmd+,
    sleep 6
    shot 03-settings
    # Each other screen: the app reopens the last page on launch.
    n=4
    for screen in ${QA_SCREENS:-all team files machine}; do
      quit_app
      defaults write "$domain" lastURL "$QA_SERVER/app/$screen"
      launch 10
      shot "$(printf '%02d' "$n")-$screen"
      n=$((n + 1))
    done
    quit_app
    # A slot user may not read the unified log; the web view's own files
    # show whether the page loaded (network cache) and ran (local storage).
    find "$HOME/Library/WebKit/$domain" "$HOME/Library/Caches/$domain" -type f > "$out/webview-files.txt" 2>/dev/null || true
    cached="$(grep -c '/NetworkCache/' "$out/webview-files.txt" || true)"
    stored="$(grep -ciE 'LocalStorage|IndexedDB|localstorage.sqlite' "$out/webview-files.txt" || true)"
    ls "$HOME/Library/Logs/DiagnosticReports" 2>/dev/null | grep -i rudder > "$out/crashes.txt" || true
    [[ -s "$out/crashes.txt" ]] && fail "Rudder crashed: $(tr '\n' ' ' < "$out/crashes.txt")"
    echo "run: $(ls "$out"/*.png | wc -l | tr -d ' ') screenshots; the web view cached $cached files and stored $stored"
    ;;

  update)
    : "${QA_FROM_TAG:?QA_FROM_TAG is required}"
    latest="$(curl -fsSL "$releases/latest/download/appcast.xml" | sed -n 's:.*<sparkle\:shortVersionString>\([^<]*\)<.*:\1:p' | head -1)"
    [[ -n "$latest" ]] || fail "the latest appcast names no version"
    running && quit_app
    install_release "$QA_FROM_TAG"
    from="$(version_of "$app")"
    [[ "$from" != "$latest" ]] || fail "$QA_FROM_TAG is already $latest"
    # As on a Mac that has run Rudder before and last checked days ago: the
    # next launch checks at once, downloads in the background and installs
    # when Rudder quits (SUAutomaticallyUpdate).
    defaults write "$domain" SUHasLaunchedBefore -bool YES
    defaults write "$domain" SULastCheckTime -date "2020-01-01 00:00:00 +0000"
    launch 5
    staged=""
    for _ in $(seq 60); do
      if find "$HOME/Library/Caches/$domain/org.sparkle-project.Sparkle" -name "Rudder.app" -maxdepth 6 2>/dev/null | grep -q .; then staged=1; break; fi
      sleep 3
    done
    shot 20-update-downloaded
    [[ -n "$staged" ]] || { find "$HOME/Library/Caches/$domain" -maxdepth 4 > "$out/sparkle-cache.txt" 2>&1 || true; fail "Sparkle downloaded no update in 3 minutes (see sparkle-cache.txt)"; }
    quit_app
    now=""
    for _ in $(seq 40); do
      now="$(version_of "$app" 2>/dev/null || true)"
      [[ "$now" == "$latest" ]] && break
      sleep 3
    done
    log show --last 10m --style compact --predicate 'process == "Rudder" || process CONTAINS "Autoupdate" || process CONTAINS "Updater"' > "$out/update-log.txt" 2>&1 || true
    [[ "$now" == "$latest" ]] || fail "after quitting, the app is ${now:-gone}, not $latest (see update-log.txt)"
    spctl --assess --type execute -vv "$app" > "$out/gatekeeper-updated.txt" 2>&1 || fail "Gatekeeper refuses the updated app"
    launch 8
    shot 21-after-update
    quit_app
    echo "update: Sparkle moved $from to $now on its own, and the updated app passes Gatekeeper"
    ;;

  control)
    : "${QA_SERVER:?QA_SERVER is required}"
    open -a Safari "$QA_SERVER/app/login"
    sleep 12
    shot 30-safari-control
    desk key cmd+q || true
    # The same page in a bare WKWebView of a third-party app, opaque and with
    # no background of its own like Rudder's: where these draw and Rudder's
    # window is blank, the fault is Rudder's.
    xcode="$(ls -d /Applications/Xcode*.app | sort -V | tail -1)"
    DEVELOPER_DIR="$xcode/Contents/Developer" xcrun swiftc -O -o "$root/../qa-webview" mac/scripts/qa-webview.swift
    n=31
    for mode in opaque clear; do
      "$root/../qa-webview" "$QA_SERVER/app/login" "$mode" &
      pid=$!
      sleep 12
      shot "$n-webview-$mode"
      kill "$pid"
      wait "$pid" 2>/dev/null || true
      n=$((n + 1))
    done
    ;;

  collect)
    cd "$root/.."
    rm -f out.part.*
    COPYFILE_DISABLE=1 tar -czf out.tgz qa-out
    split -b 8m out.tgz out.part.
    ls out.part.*
    ;;

  *)
    echo "unknown stage $stage"; exit 2
    ;;
esac
