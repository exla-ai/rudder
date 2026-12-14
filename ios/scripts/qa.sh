#!/usr/bin/env bash
# The iPhone click-through, one stage per call, run on an Offstage Mac by
# .offstage/ios-qa.mjs from the checkout's root (which holds ios/):
#
#   build    xcodegen, then the app and its UI test built for the simulator
#   run      boot an iPhone, record its screen, run ios/UITests/steps.json
#            against QA_SERVER signed in with QA_PAIR_CODE
#   panels  boot an iPhone and capture panels from the demo account
#   shots    one App Store screenshot set: ios/UITests/appstore.json on the
#            simulator named QA_DEVICE, signed in with QA_PAIR_CODE (a demo
#            account), saved as JPEG in qa-out/appstore/QA_DISPLAY_TYPE
#   watch    the Apple Watch app (built with the iPhone app by build) on a
#            watch simulator, signed in with QA_PAIR_CODE: its home, an agent
#            and Talk to Rudder, as PNG in qa-out/watch
#   collect  ../out.tgz: clickthrough.mp4, the screenshots, the trees and logs
#
# Nothing from the signed-in account is printed: it goes to files only.
set -euo pipefail

stage="${1:?usage: ios/scripts/qa.sh build|run|panels|shots|watch|collect}"
root="$PWD"
tools="$root/../tools"
out="$root/../qa-out"
derived="$root/../derived"
source "$root/ios/scripts/identity.sh"
# The UI test runner (RudderUITests in ios/project.yml), where the test writes its output.
runner="$BUNDLE_ID.uitests.xctrunner"
xcode="$(ls -d /Applications/Xcode*.app | sort -V | tail -1)"
export DEVELOPER_DIR="$xcode/Contents/Developer"

quiet() {
  local log="$1"; shift
  if ! "$@" > "$log" 2>&1; then
    grep -E "error:|BUILD FAILED|Testing failed" "$log" | cut -c1-300 | tail -30 || true
    echo "failed: $1 $2 (see $(basename "$log"))"
    return 1
  fi
}

simulator() {
  xcrun simctl list devices available -j | python3 -c '
import json, sys
devices = json.load(sys.stdin)["devices"]
names = [(d["name"], d["udid"]) for runtime, ds in sorted(devices.items(), reverse=True) if "iOS" in runtime for d in ds]
requested = sys.argv[1]
for name, udid in names:
    matches = name == requested if requested else name.startswith("iPhone")
    if matches:
        print(udid)
        break
else:
    sys.exit("no available simulator for %s; available: %s" % (requested or "iPhone", ", ".join(sorted({name for name, _ in names}))))' "${1:-}"
}

# A watch simulator, the largest kind first (Ultra, then 46 mm). Offstage
# Macs come with iOS simulators only: the first watch run downloads the
# watchOS platform (a few GB) and makes the device.
watch_simulator() {
  if ! xcrun simctl list runtimes | grep -q watchOS; then
    quiet "$out/watch-runtime.log" xcodebuild -downloadPlatform watchOS >&2
  fi
  local udid
  udid=$(xcrun simctl list devices available -j | python3 -c '
import json, sys
devices = json.load(sys.stdin)["devices"]
names = [(d["name"], d["udid"]) for runtime, ds in sorted(devices.items(), reverse=True) if "watchOS" in runtime for d in ds]
for prefer in ("Ultra", "46mm", ""):
    for name, udid in names:
        if prefer in name:
            print(udid)
            sys.exit(0)')
  if [ -z "$udid" ]; then
    local runtime devicetype
    runtime=$(xcrun simctl list runtimes -j | python3 -c '
import json, sys
watch = [r for r in json.load(sys.stdin)["runtimes"] if r["platform"] == "watchOS" and r["isAvailable"]]
if not watch:
    sys.exit("no watchOS runtime after the download")
print(watch[-1]["identifier"])')
    devicetype=$(xcrun simctl list devicetypes -j | python3 -c '
import json, sys
types = [t for t in json.load(sys.stdin)["devicetypes"] if t.get("productFamily") == "Apple Watch"]
for prefer in ("Ultra", "46mm", ""):
    for t in reversed(types):
        if prefer in t["name"]:
            print(t["identifier"])
            sys.exit(0)
sys.exit("no Apple Watch device type")')
    udid=$(xcrun simctl create "Rudder QA Watch" "$devicetype" "$runtime")
  fi
  echo "$udid"
}

case "$stage" in
  build)
    mkdir -p "$tools" "$out"
    cd "$tools"
    curl -fsSL -o xcodegen.zip https://github.com/yonaskolb/XcodeGen/releases/download/2.46.0/xcodegen.zip
    echo "4d9e34b62172d645eed6457cac13fc222569974098ef4ee9c3368bedf0196806  xcodegen.zip" | shasum -a 256 -c -
    unzip -q -o xcodegen.zip
    cd "$root/ios"
    "$tools/xcodegen/bin/xcodegen" generate --quiet
    udid=$(simulator "${QA_DEVICE:-}")
    echo "$udid" > "$out/udid"
    quiet "$out/build.log" xcodebuild build-for-testing -project Rudder.xcodeproj -scheme Rudder -configuration Debug \
      -destination "platform=iOS Simulator,id=$udid" -derivedDataPath "$derived"
    echo "built for $(xcrun simctl list devices | grep "$udid" | sed 's/ (.*//' | xargs)"
    # The watch pass: get the watch simulator ready here, so the pair code
    # its stage is given is still fresh after the download.
    if [[ -n "${QA_WATCH:-}" ]]; then
      watch_simulator > "$out/watch-udid"
      echo "watch simulator ready: $(xcrun simctl list devices | grep "$(cat "$out/watch-udid")" | sed 's/ (.*//' | xargs)"
    fi
    ;;
  run|panels)
    : "${QA_PAIR_CODE:?QA_PAIR_CODE is not set}" "${QA_SERVER:?QA_SERVER is not set}"
    udid=$(cat "$out/udid")
    xcrun simctl bootstatus "$udid" -b > /dev/null
    xcrun simctl ui "$udid" appearance dark
    xcrun simctl uninstall "$udid" "$BUNDLE_ID" 2>/dev/null || true
    steps=panels
    if [[ "$stage" == panels ]]; then
      xcrun simctl list devices -j | python3 -c '
import json, sys
devices = json.load(sys.stdin)["devices"]
print(next(runtime + "-" + device["name"] for runtime, ds in devices.items()
           for device in ds if device["udid"] == sys.argv[1]))' "$udid" > "$out/device"
    fi
    if [[ "$stage" == run ]]; then
      steps=steps
      rm -f "$out/clickthrough.mp4"
      nohup xcrun simctl io "$udid" recordVideo --codec hevc --force "$out/clickthrough.mp4" > "$out/record.log" 2>&1 &
      recorder=$!
      sleep 2
    fi
    code=0
    cd "$root/ios"
    # Read the test runner's screenshots from this simulator after the run.
    TEST_RUNNER_QA_PAIR_CODE="$QA_PAIR_CODE" TEST_RUNNER_QA_SERVER="$QA_SERVER" TEST_RUNNER_QA_STEPS="$steps" \
      quiet "$out/test.log" xcodebuild test-without-building -project Rudder.xcodeproj -scheme Rudder -configuration Debug \
      -destination "platform=iOS Simulator,id=$udid" -parallel-testing-enabled NO -derivedDataPath "$derived" || code=$?
    if [[ "$stage" == run ]]; then
      kill -INT "$recorder"
      wait "$recorder" 2>/dev/null || true
    fi
    data=$(xcrun simctl get_app_container "$udid" "$runner" data)
    rm -rf "$out/shots"
    cp -R "$data/Documents/qa" "$out/shots"
    echo "$(ls "$out/shots" | grep -c '\.png$') screenshots, $(grep -c '^MISS' "$out/shots/log.txt" || true) steps missed"
    awk '/^MISS step [0-9]+ / { print "missed step " $3 }' "$out/shots/log.txt"
    exit "$code"
    ;;
  shots)
    : "${QA_PAIR_CODE:?QA_PAIR_CODE is not set}" "${QA_SERVER:?QA_SERVER is not set}"
    : "${QA_DEVICE:?QA_DEVICE is not set}" "${QA_DISPLAY_TYPE:?QA_DISPLAY_TYPE is not set}"
    udid=$(simulator "$QA_DEVICE")
    xcrun simctl bootstatus "$udid" -b > /dev/null
    xcrun simctl ui "$udid" appearance dark
    # The status bar Apple's own screenshots show.
    xcrun simctl status_bar "$udid" override --time 9:41 --dataNetwork wifi --wifiMode active --wifiBars 3 \
      --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100
    xcrun simctl uninstall "$udid" "$BUNDLE_ID" 2>/dev/null || true
    dest="$out/appstore/$QA_DISPLAY_TYPE"
    rm -rf "$dest"
    mkdir -p "$dest"
    code=0
    cd "$root/ios"
    TEST_RUNNER_QA_PAIR_CODE="$QA_PAIR_CODE" TEST_RUNNER_QA_SERVER="$QA_SERVER" TEST_RUNNER_QA_STEPS=appstore \
      quiet "$dest/test.log" xcodebuild test-without-building -project Rudder.xcodeproj -scheme Rudder -configuration Debug \
      -destination "platform=iOS Simulator,id=$udid" -derivedDataPath "$derived" || code=$?
    data=$(xcrun simctl get_app_container "$udid" "$runner" data)
    # App Store Connect refuses images with an alpha channel; JPEG has none.
    # A test that stopped early leaves fewer files, or none.
    shopt -s nullglob
    for png in "$data"/Documents/qa/*.png; do
      sips -s format jpeg -s formatOptions 92 "$png" --out "$dest/$(basename "${png%.png}").jpg" > /dev/null
    done
    for txt in "$data"/Documents/qa/*.txt; do cp "$txt" "$dest/"; done
    xcrun simctl shutdown "$udid"
    echo "$QA_DISPLAY_TYPE: $(ls "$dest" | grep -c '\.jpg$') screenshots on $QA_DEVICE, $(grep -c '^MISS' "$dest/log.txt" || true) steps missed"
    exit "$code"
    ;;
  watch)
    : "${QA_PAIR_CODE:?QA_PAIR_CODE is not set}"
    app="$derived/Build/Products/Debug-watchsimulator/RudderWatch.app"
    if [ ! -d "$app" ]; then
      echo "build made no watch app at $app"
      exit 1
    fi
    wudid=$(cat "$out/watch-udid")
    xcrun simctl boot "$wudid" 2>/dev/null || true
    xcrun simctl bootstatus "$wudid" -b > /dev/null
    xcrun simctl uninstall "$wudid" "$WATCH_BUNDLE_ID" 2>/dev/null || true
    quiet "$out/watch-install.log" xcrun simctl install "$wudid" "$app"
    xcrun simctl privacy "$wudid" grant microphone "$WATCH_BUNDLE_ID" 2>/dev/null || true
    dest="$out/watch"
    rm -rf "$dest"
    mkdir -p "$dest"
    shot() {
      xcrun simctl launch --terminate-running-process "$wudid" "$WATCH_BUNDLE_ID" "$@" > /dev/null
      sleep 14
    }
    # The first launch signs in with the pair code; the token stays in the
    # simulator's Keychain for the next two.
    shot -pairCode "$QA_PAIR_CODE"
    xcrun simctl io "$wudid" screenshot "$dest/01-home.png" > /dev/null
    shot -qaOpen agent
    xcrun simctl io "$wudid" screenshot "$dest/02-agent.png" > /dev/null
    shot -qaOpen talk
    xcrun simctl io "$wudid" screenshot "$dest/03-talk.png" > /dev/null
    xcrun simctl spawn "$wudid" log show --last 3m --predicate 'process == "RudderWatch"' --style compact > "$dest/log.txt" 2>&1 || true
    xcrun simctl shutdown "$wudid"
    echo "watch: $(ls "$dest" | grep -c '\.png$') screenshots on $(xcrun simctl list devices | grep "$wudid" | sed 's/ (.*//' | xargs)"
    ;;
  collect)
    cd "$root/.."
    # One read of a large file can drop: hand it over in 8 MiB parts.
    rm -f out.part.*
    COPYFILE_DISABLE=1 tar -czf out.tgz qa-out
    split -b 8m out.tgz out.part.
    ls out.part.*
    ;;
  *)
    echo "unknown stage $stage"; exit 2
    ;;
esac
