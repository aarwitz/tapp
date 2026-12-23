#!/usr/bin/env bash
set -euo pipefail

# quick-capture.sh — Fast local screenshot/video capture from iOS simulator
#
# Runs locally on the Mac against the booted simulator.
#
# Usage:
#   quick-capture.sh screenshot [--app <bundleId>]   # Screenshot current sim state
#   quick-capture.sh record [--duration <secs>]      # Record sim video
#   quick-capture.sh explore <bundleId> [--actions N] # Run autonomous exploration + capture
#          [--timeout <secs>]                         # Hard timeout for explore command
#   quick-capture.sh tree <bundleId>                  # Dump accessibility tree
#
# All output goes to the configured Tapp home or the repository capture directory.

PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# TAPP_CAPTURE_DIR selects one exact run directory (used by CI so a failed run can never
# accidentally reuse stale markers). TAPP_HOME redirects all writable output otherwise —
# set by the `tapp` CLI when running as an installed npm package, where the package dir
# must stay read-only. Unset (a run from a source checkout), evidence still goes to
# ~/.tapp/captures like everywhere else in Tapp (TM-651): never into the repository,
# where the evidence clearing-out (evidence-retention.js) never looks.
TAPP_RUNTIME_HOME="${TAPP_HOME:-$HOME/.tapp}"
if [[ -n "${TAPP_CAPTURE_DIR:-}" ]]; then
  CAPTURE_DIR="$TAPP_CAPTURE_DIR"
else
  CAPTURE_DIR="$TAPP_RUNTIME_HOME/captures/ios-$(date +%Y%m%d-%H%M%S)"
fi
if [[ -n "${TAPP_HOME:-}" ]]; then
  HARNESS_DERIVED="$TAPP_RUNTIME_HOME/harness-derived"
else
  HARNESS_DERIVED="/tmp/tapp-harness-derived"
fi
HARNESS_PROJECT="$PROJECT_ROOT/Harness/OCQAHarness.xcodeproj"
DEFAULT_BUNDLE="io.github.aarwitz.tapp.demoapp"

# A real iPhone instead of a simulator (mcp-server/src/ios-device.js sets these): TAPP_UDID is the
# phone's hardware UDID, TAPP_IOS_TEAM the team that signs the runner, TAPP_HARNESS_BUNDLE_PREFIX
# the per-team bundle ids. The phone build is signed, so it gets its own derived-data folder.
PHONE="${TAPP_PHONE:-}"
if [[ -n "$PHONE" ]]; then
  [[ -n "${TAPP_UDID:-}" && -n "${TAPP_IOS_TEAM:-}" ]] || { echo "ERROR: a real iPhone needs TAPP_UDID and TAPP_IOS_TEAM (tapp doctor lists the setup steps)" >&2; exit 2; }
  HARNESS_DERIVED="$HARNESS_DERIVED-phone-$TAPP_IOS_TEAM"
  # The runner cannot read this Mac's files; it is told so, and the config rides in its environment.
  export TEST_RUNNER_OCQA_ON_DEVICE=1
fi

# -destination for xcodebuild: the simulator by UDID, or the phone by its hardware UDID.
destination() {
  if [[ -n "$PHONE" ]]; then echo "id=$UDID"; else echo "platform=iOS Simulator,id=$UDID"; fi
}

# Signing settings for a phone build: the person's own team, Xcode allowed to create the
# certificate/profile and register the phone, and bundle ids nobody else's team has claimed.
phone_signing_args() {
  [[ -n "$PHONE" ]] || return 0
  printf '%s\n' -allowProvisioningUpdates "DEVELOPMENT_TEAM=$TAPP_IOS_TEAM" CODE_SIGN_STYLE=Automatic \
    "CODE_SIGN_IDENTITY=Apple Development" "TAPP_HARNESS_BUNDLE_PREFIX=${TAPP_HARNESS_BUNDLE_PREFIX:-dev.tapp.$(echo "$TAPP_IOS_TEAM" | tr 'A-Z' 'a-z')}"
}

# On a phone the harness cannot open /tmp/ocqa-run-config.json, so send the file itself.
export_config_for_phone() {
  [[ -n "$PHONE" ]] || return 0
  TEST_RUNNER_OCQA_CONFIG_JSON="$(base64 < "$1" | tr -d '\n')"
  export TEST_RUNNER_OCQA_CONFIG_JSON
}

# TAPP_UDID names the simulator the caller chose (issue #31); without it, the first booted one.
get_booted_sim() {
  if [[ -n "${TAPP_UDID:-}" ]]; then echo "$TAPP_UDID"; return; fi
  xcrun simctl list devices booted -j 2>/dev/null \
    | python3 -c "
import sys, json
d = json.load(sys.stdin)
for runtime, devices in d.get('devices', {}).items():
    for dev in devices:
        if dev.get('state') == 'Booted':
            print(dev['udid'])
            sys.exit(0)
" 2>/dev/null
}

get_sim_name() {
  if [[ -n "$PHONE" ]]; then echo "${TAPP_PHONE_NAME:-iPhone}"; return; fi
  xcrun simctl list devices -j 2>/dev/null \
    | TAPP_UDID="${TAPP_UDID:-}" python3 -c "
import os, sys, json
d = json.load(sys.stdin)
want = os.environ.get('TAPP_UDID', '')
for runtime, devices in d.get('devices', {}).items():
    for dev in devices:
        if (want and dev.get('udid') == want) or (not want and dev.get('state') == 'Booted'):
            print(dev['name'])
            sys.exit(0)
" 2>/dev/null
}

cleanup_stale_recorders() {
  local udid="$1"
  pkill -f "simctl io $udid recordVideo" 2>/dev/null || true
  sleep 1
}

harness_fingerprint() {
  # SDK names in .xctestrun filenames describe the BUILD SDK, not the simulator OS.
  # Record the source/project and selected toolchain, then reuse the exact build product.
  {
    find "$(dirname "$HARNESS_PROJECT")" -type f \( -name '*.swift' -o -name project.pbxproj -o -name '*.xcscheme' -o -name '*.plist' \) -print0 \
      | sort -z | xargs -0 shasum
    xcode-select -p
    xcodebuild -version
    if [[ -n "$PHONE" ]]; then
      xcrun --sdk iphoneos --show-sdk-version
      echo "team=$TAPP_IOS_TEAM prefix=${TAPP_HARNESS_BUNDLE_PREFIX:-}"
    else
      xcrun --sdk iphonesimulator --show-sdk-version
    fi
  } | shasum | cut -c1-40
}

cached_harness_path() {
  local marker="$HARNESS_DERIVED/.last-sim-udid"
  [[ -f "$marker" ]] || return 1
  [[ "$(sed -n 1p "$marker")" == "$UDID" ]] || return 1
  [[ "$(sed -n 2p "$marker")" == "$(harness_fingerprint)" ]] || return 1
  local selected="$(sed -n 3p "$marker")"
  [[ -n "$selected" && "$selected" != */* && "$selected" == *.xctestrun ]] || return 1
  [[ -f "$HARNESS_DERIVED/Build/Products/$selected" ]] || return 1
  printf '%s\n' "$HARNESS_DERIVED/Build/Products/$selected"
}

ensure_harness_built() {
  local sim_name="${1:-iPhone 16 Pro}"
  local udid="${UDID:-}"
  local marker="$HARNESS_DERIVED/.last-sim-udid"
  local xctestrun
  if xctestrun=$(cached_harness_path); then
    echo "Harness already built for ${1:-this device}: $xctestrun" >&2
    return 0
  fi
  echo "Preparing harness for $sim_name (source, simulator, or Xcode cache changed)..." >&2
  local src_fp=$(harness_fingerprint)
  # TM-973: a build-for-testing into ~/.tapp/harness-derived has failed with
  # errors that only show up under disk/memory pressure ("disk I/O error" on
  # XCBuildData/build.db) — an identical build into a FRESH derived-data
  # folder succeeds. One retry from a clean folder recovers from that, and
  # the full log (not just xcodebuild's own tail) names what actually failed
  # when both attempts fail, instead of a bare "(5 failures)".
  local log_dir; log_dir="$(dirname "$HARNESS_DERIVED")"
  mkdir -p "$log_dir"
  local build_log build_rc attempt products
  for attempt in 1 2; do
    mkdir -p "$HARNESS_DERIVED/Build/Products"
    rm -f "$marker"
    # Xcode leaves old SDK descriptors beside the new one. Only the descriptor emitted by
    # this successful build may become current; never select an arbitrary directory entry.
    find "$HARNESS_DERIVED/Build/Products" -maxdepth 1 -name '*.xctestrun' -type f -delete
    build_log="$log_dir/harness-build-attempt-$attempt.log"
    build_rc=0
    local signing=()
    while IFS= read -r arg; do [[ -n "$arg" ]] && signing+=("$arg"); done < <(phone_signing_args)
    xcodebuild build-for-testing \
      -project "$HARNESS_PROJECT" \
      -scheme OCQAHarnessUITests \
      -destination "$(destination)" \
      -derivedDataPath "$HARNESS_DERIVED" \
      ${signing[@]+"${signing[@]}"} \
      > "$build_log" 2>&1 || build_rc=$?
    tail -5 "$build_log" >&2
    products=()
    while IFS= read -r product; do products+=("$product"); done < <(find "$HARNESS_DERIVED/Build/Products" -maxdepth 1 -name '*.xctestrun' -type f 2>/dev/null)
    if [[ $build_rc -eq 0 && ${#products[@]} -eq 1 ]]; then
      printf '%s\n%s\n%s\n' "$udid" "$src_fp" "$(basename "${products[0]}")" > "$marker"
      return 0
    fi
    if [[ $attempt -eq 1 ]]; then
      echo "Harness build failed (exit $build_rc, ${#products[@]} test descriptor(s)); deleting $HARNESS_DERIVED and retrying once into a clean folder..." >&2
      rm -rf "$HARNESS_DERIVED"
    fi
  done
  echo "ERROR: Harness build failed twice (exit $build_rc, ${#products[@]} test descriptor(s) produced). Full log: $build_log" >&2
  grep -i "error:" "$build_log" >&2 || tail -20 "$build_log" >&2
  return 1
}

run_harness_test() {
  local test_method="$1"
  local sim_name="${2:-iPhone 16 Pro}"
  local bundle_id="${3:-$DEFAULT_BUNDLE}"
  local max_actions="${4:-25}"
  local timeout_secs="${5:-300}"

  # Optional deterministic input overrides — a JSON object string passed via
  # OCQA_INPUT_OVERRIDES_JSON, e.g. '{"id:email_field":"user@example.com"}'.
  # Keys are 'id:<identifier>' / 'label:<label>' or 'screen:<title>|id:<identifier>'.
  local overrides_line=""
  # Interactive mid-run input: when the host can prompt a human (desktop app, VS Code
  # extension), the harness pauses at input screens and polls the response path.
  local interactive_line=""
  if [[ "${OCQA_INTERACTIVE_INPUT:-}" == "1" && -n "${OCQA_INPUT_RESPONSE_PATH:-}" ]]; then
    interactive_line=",
  \"OCQA_INTERACTIVE_INPUT\": \"1\",
  \"OCQA_INPUT_RESPONSE_PATH\": \"${OCQA_INPUT_RESPONSE_PATH}\""
  fi
  if [[ -n "${OCQA_INPUT_OVERRIDES_JSON:-}" ]]; then
    overrides_line=",
  \"OCQA_INPUT_OVERRIDES\": ${OCQA_INPUT_OVERRIDES_JSON}"
  fi

  # Optional app launch arguments / environment (e.g. backend override, login bypass) so the
  # harness can drive real apps that need them. JSON array / object strings respectively.
  local launch_args_line=""
  if [[ -n "${OCQA_APP_LAUNCH_ARGS_JSON:-}" ]]; then
    launch_args_line=",
  \"OCQA_APP_LAUNCH_ARGS\": ${OCQA_APP_LAUNCH_ARGS_JSON}"
  fi
  local launch_env_line=""
  if [[ -n "${OCQA_APP_LAUNCH_ENV_JSON:-}" ]]; then
    launch_env_line=",
  \"OCQA_APP_LAUNCH_ENV\": ${OCQA_APP_LAUNCH_ENV_JSON}"
  fi

  # Optional explicit login replay — a JSON array of {action,target,value?,timeoutMs?} steps run
  # before exploration, for custom login UIs the heuristic preamble can't parse.
  local login_steps_line=""
  if [[ -n "${OCQA_LOGIN_STEPS_JSON:-}" ]]; then
    login_steps_line=",
  \"OCQA_LOGIN_STEPS\": ${OCQA_LOGIN_STEPS_JSON}"
  fi

  # One bounded, sanitized PR target compiled from the persistent UI Map. It is
  # inserted as JSON data (never evaluated as shell source) and consumed by the
  # native harness before ordinary breadth exploration.
  local pr_target_line=""
  if [[ -n "${OCQA_PR_TARGET_JSON:-}" ]]; then
    TAPP_PR_TARGET_JSON="$OCQA_PR_TARGET_JSON" python3 -c 'import json,os,sys; sys.exit(0 if isinstance(json.loads(os.environ["TAPP_PR_TARGET_JSON"]), dict) else 1)' \
      || { echo "ERROR: OCQA_PR_TARGET_JSON must be a JSON object" >&2; return 2; }
    pr_target_line=",
  \"OCQA_PR_TARGET\": ${OCQA_PR_TARGET_JSON}"
  fi

  # Visual evidence must begin at the first settled target-app frame, never while Xcode is
  # installing/launching the test runner or SpringBoard is selecting the app. The harness writes
  # the ready file after the target is foregrounded + stable, then briefly waits for the host's
  # recording-start acknowledgement so the first autonomous action cannot race ahead of video.
  local visual_ready_line=""
  if [[ -n "${OCQA_VISUAL_READY_PATH:-}" ]]; then
    visual_ready_line=",
  \"OCQA_VISUAL_READY_PATH\": \"${OCQA_VISUAL_READY_PATH}\""
  fi
  local recording_started_line=""
  if [[ -n "${OCQA_RECORDING_STARTED_PATH:-}" ]]; then
    recording_started_line=",
  \"OCQA_RECORDING_STARTED_PATH\": \"${OCQA_RECORDING_STARTED_PATH}\""
  fi

  cat > /tmp/ocqa-run-config.json << CONF
{
  "OCQA_BUNDLE_ID": "$bundle_id",
  "OCQA_MAX_ACTIONS": "$max_actions",
  "OCQA_TIMEOUT_SECONDS": "$timeout_secs",
  "OCQA_TEST_EMAIL": "${OCQA_TEST_EMAIL:-}",
  "OCQA_TEST_PASSWORD": "${OCQA_TEST_PASSWORD:-}",
  "OCQA_CREDENTIALS_EXPLICIT": "${OCQA_CREDENTIALS_EXPLICIT:-}"$interactive_line$overrides_line$launch_args_line$launch_env_line$login_steps_line$pr_target_line$visual_ready_line$recording_started_line
}
CONF

  local xctestrun=$(cached_harness_path)
  if [[ -z "$xctestrun" ]]; then
    echo "ERROR: No xctestrun found. Run: tapp install" >&2
    return 1
  fi

  # Forward the config path explicitly so the harness reads exactly this file
  # (authoritative over any stale /tmp file), matching the app's delivery path.
  export TEST_RUNNER_OCQA_CONFIG_PATH=/tmp/ocqa-run-config.json
  export_config_for_phone /tmp/ocqa-run-config.json

  xcodebuild test-without-building \
    -xctestrun "$xctestrun" \
    -destination "$(destination)" \
    -only-testing:"OCQAHarnessUITests/ExplorerTests/$test_method" \
    -resultBundlePath "$CAPTURE_DIR/result.xcresult" \
    2>&1
}

# --- Main ---
MODE="${1:-screenshot}"
shift || true

APP_BUNDLE="$DEFAULT_BUNDLE"
DURATION=30
MAX_ACTIONS=25
EXPLORE_TIMEOUT=600

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app) APP_BUNDLE="$2"; shift 2 ;;
    --duration) DURATION="$2"; shift 2 ;;
    --actions) MAX_ACTIONS="$2"; shift 2 ;;
    --timeout) EXPLORE_TIMEOUT="$2"; shift 2 ;;
    *) APP_BUNDLE="$1"; shift ;;
  esac
done

UDID=$(get_booted_sim)
RUN_START_TS=$(date +%s)
SIM_NAME=$(get_sim_name)

if [[ -n "$PHONE" ]] && [[ "$MODE" == "screenshot" || "$MODE" == "record" ]]; then
  echo "ERROR: $MODE is simulator-only; on a real iPhone tapp takes screenshots through its harness (explore, session)." >&2
  exit 2
fi
if [[ -z "$UDID" ]]; then
  echo "ERROR: No booted simulator found. Boot one first:" >&2
  echo "  xcrun simctl boot 'iPhone 16 Pro'" >&2
  exit 1
fi
if [[ "$MODE" == "harness-path" ]]; then
  cached_harness_path
  exit $?
elif [[ "$MODE" == "prepare-harness" ]]; then
  ensure_harness_built "$SIM_NAME"
  cached_harness_path
  exit $?
fi
mkdir -p "$CAPTURE_DIR"
if [[ -n "$PHONE" ]]; then echo "iPhone: $SIM_NAME ($UDID)"; else echo "Simulator: $SIM_NAME ($UDID)"; fi
echo "Output: $CAPTURE_DIR"
echo ""

case "$MODE" in
  screenshot)
    echo "Taking screenshot..."
    xcrun simctl io "$UDID" screenshot "$CAPTURE_DIR/screenshot.png"
    echo "Saved: $CAPTURE_DIR/screenshot.png"
    ls -lh "$CAPTURE_DIR/screenshot.png"
    ;;

  record)
    echo "Recording for ${DURATION}s... (Ctrl+C to stop early)"
    cleanup_stale_recorders "$UDID"
    RECORD_PID=""
    if xcrun simctl io "$UDID" recordVideo --codec=h264 "$CAPTURE_DIR/recording.mov" & then
      RECORD_PID=$!
    fi
    if ! kill -0 "$RECORD_PID" 2>/dev/null; then
      echo "ERROR: Unable to start simulator recording (resource busy)."
      exit 1
    fi
    sleep "$DURATION"
    kill -INT $RECORD_PID 2>/dev/null || true
    wait $RECORD_PID 2>/dev/null || true
    sleep 1

    if [[ -f "$CAPTURE_DIR/recording.mov" ]]; then
      echo "Converting to WebM..."
      ffmpeg -hide_banner -loglevel error -y \
        -i "$CAPTURE_DIR/recording.mov" \
        -c:v libvpx-vp9 -crf 36 -b:v 0 -row-mt 1 -an \
        "$CAPTURE_DIR/recording.webm"
      echo "Saved: $CAPTURE_DIR/recording.webm ($(du -h "$CAPTURE_DIR/recording.webm" | cut -f1))"
      echo "Raw:   $CAPTURE_DIR/recording.mov ($(du -h "$CAPTURE_DIR/recording.mov" | cut -f1))"
    fi
    ;;

  explore)
    echo "Running autonomous exploration ($MAX_ACTIONS actions, timeout: ${EXPLORE_TIMEOUT}s, app: $APP_BUNDLE)..."
    ensure_harness_built "$SIM_NAME"

    # XCUITest can block inside `app.launch()` until the outer watchdog when the target dies in its
    # initializer, producing a misleading timeout after minutes. For an ordinary unconfigured
    # launch, probe the target directly first and verify that the returned PID survives a short
    # settle window. (Configured launch args/env skip this probe because simctl would not reproduce
    # that launch contract.) The harness still performs its own fresh launch for healthy apps.
    PREFLIGHT_CRASH=0
    PREFLIGHT_OUTPUT=""
    # simctl reaches simulators only; on a phone the harness's own crash net covers a launch death.
    if [[ -z "$PHONE" && -z "${OCQA_APP_LAUNCH_ARGS_JSON:-}" && -z "${OCQA_APP_LAUNCH_ENV_JSON:-}" ]]; then
      xcrun simctl terminate "$UDID" "$APP_BUNDLE" >/dev/null 2>&1 || true
      PREFLIGHT_OUTPUT="$(xcrun simctl launch "$UDID" "$APP_BUNDLE" 2>&1 || true)"
      PREFLIGHT_PID="$(echo "$PREFLIGHT_OUTPUT" | sed -n 's/.*: \([0-9][0-9]*\)$/\1/p' | tail -1)"
      if [[ -n "$PREFLIGHT_PID" ]]; then
        sleep 2
        if ! kill -0 "$PREFLIGHT_PID" 2>/dev/null; then PREFLIGHT_CRASH=1; fi
      fi
      xcrun simctl terminate "$UDID" "$APP_BUNDLE" >/dev/null 2>&1 || true
    fi

    local_output_file="$CAPTURE_DIR/harness-output.txt"
    TIMED_OUT=0
    RECORD_PID=""
    if [[ "$PREFLIGHT_CRASH" -eq 1 ]]; then
      OUTPUT="OCQA_ISSUE:{\"type\":\"crash\",\"severity\":\"critical\",\"title\":\"App crashed during launch preflight\",\"screen\":\"Launch\",\"step\":0}
OCQA_COMPLETE:{\"actions\":0,\"states\":0,\"issues\":1,\"screens\":\"\",\"outcome\":\"launch_crash\"}"
      printf '%s\n%s\n' "$PREFLIGHT_OUTPUT" "$OUTPUT" > "$local_output_file"
      echo "WARNING: Target process exited during launch preflight; recorded a crash instead of waiting for the exploration timeout." >&2
    else

      # Prepare the foreground/settled handshake before starting the harness. Recording begins
      # only after that handshake; this excludes build/install/SpringBoard footage without using a
      # brittle fixed trim duration. A caller such as VS Code may provide its own ready path to
      # reveal a preview at the same authoritative boundary.
      if [[ -z "$PHONE" ]]; then cleanup_stale_recorders "$UDID"; fi
      VISUAL_READY_PATH="${OCQA_VISUAL_READY_PATH:-$CAPTURE_DIR/visual-ready}"
      RECORDING_STARTED_PATH="$CAPTURE_DIR/recording-started"
      rm -f "$VISUAL_READY_PATH" "$RECORDING_STARTED_PATH"
      export OCQA_VISUAL_READY_PATH="$VISUAL_READY_PATH"
      export OCQA_RECORDING_STARTED_PATH="$RECORDING_STARTED_PATH"

      # Run exploration with watchdog timeout to avoid silent hangs.
      run_harness_test "testAutonomousExploration" "$SIM_NAME" "$APP_BUNDLE" "$MAX_ACTIONS" "$EXPLORE_TIMEOUT" > "$local_output_file" 2>&1 &
      HARNESS_PID=$!

      START_TS=$(date +%s)
      RECORDING_ATTEMPTED=0
      if [[ -n "$PHONE" ]]; then
        # simctl's recorder is simulator-only; the run's screenshots still come from the result bundle.
        RECORDING_ATTEMPTED=1
        echo "WARNING: No video on a real iPhone (simulator-only recorder); screenshots are kept." >&2
      fi
      while kill -0 "$HARNESS_PID" 2>/dev/null; do
        if [[ "$RECORDING_ATTEMPTED" -eq 0 && -f "$VISUAL_READY_PATH" ]]; then
          RECORDING_ATTEMPTED=1
          if xcrun simctl io "$UDID" recordVideo --codec=h264 "$CAPTURE_DIR/exploration.mov" & then
            RECORD_PID=$!
          fi
          sleep 0.25
          if [[ -z "$RECORD_PID" ]] || ! kill -0 "$RECORD_PID" 2>/dev/null; then
            echo "WARNING: Could not start simulator video recording. Continuing without video." >&2
            RECORD_PID=""
          fi
          # Always release the bounded harness wait. The missing video remains explicit in the
          # report; exploration itself must not hang merely because recording was unavailable.
          : > "$RECORDING_STARTED_PATH"
        fi
        NOW_TS=$(date +%s)
        ELAPSED=$((NOW_TS - START_TS))
        if [[ "$ELAPSED" -ge "$EXPLORE_TIMEOUT" ]]; then
          TIMED_OUT=1
          kill -TERM "$HARNESS_PID" 2>/dev/null || true
          sleep 2
          kill -KILL "$HARNESS_PID" 2>/dev/null || true
          break
        fi
        if [[ "$RECORDING_ATTEMPTED" -eq 0 ]]; then sleep 0.1; else sleep 1; fi
      done

      wait "$HARNESS_PID" 2>/dev/null || true
      OUTPUT="$(cat "$local_output_file" 2>/dev/null || true)"

      # Stop recording. simctl's recorder finalizes the file on SIGINT, but on hosted runners it
      # sometimes ignores the signal; an unbounded wait here held the whole run (and its caller)
      # until the test budget expired, with the harness long finished. Escalate on a deadline.
      if [[ -n "$RECORD_PID" ]]; then
        kill -INT "$RECORD_PID" 2>/dev/null || true
        for _ in $(seq 1 40); do kill -0 "$RECORD_PID" 2>/dev/null || break; sleep 0.5; done
        if kill -0 "$RECORD_PID" 2>/dev/null; then
          echo "WARNING: simulator recorder did not stop on SIGINT; terminating it (the recording may be truncated)" >&2
          kill -TERM "$RECORD_PID" 2>/dev/null || true
          for _ in $(seq 1 10); do kill -0 "$RECORD_PID" 2>/dev/null || break; sleep 0.5; done
          kill -KILL "$RECORD_PID" 2>/dev/null || true
        fi
        wait "$RECORD_PID" 2>/dev/null || true
      fi
      rm -f "$RECORDING_STARTED_PATH"
      sleep 1
    fi

    # Parse OCQA_ markers
    echo "$OUTPUT" | grep "^OCQA_" > "$CAPTURE_DIR/ocqa-markers.txt" || true
    if [[ "$TIMED_OUT" -eq 1 ]]; then
      # The caller's wall-clock budget expiring means the evidence is partial; it is not proof that
      # the app itself is slow or hung. Preserve observed coverage in the terminal marker and let
      # report.js classify the run as inconclusive instead of inventing an app finding.
      TIMED_ACTIONS="$(echo "$OUTPUT" | sed -n 's/^OCQA_PROGRESS:{"action":\([0-9][0-9]*\).*/\1/p' | tail -1)"
      TIMED_STATES="$(echo "$OUTPUT" | sed -n 's/^OCQA_PROGRESS:.*"states":\([0-9][0-9]*\).*/\1/p' | tail -1)"
      TIMED_ISSUES="$(echo "$OUTPUT" | grep -c '^OCQA_ISSUE:' || true)"
      TIMED_ACTIONS="${TIMED_ACTIONS:-0}"
      TIMED_STATES="${TIMED_STATES:-0}"
      TIMED_ISSUES="${TIMED_ISSUES:-0}"
      echo "OCQA_COMPLETE:{\"actions\":$TIMED_ACTIONS,\"states\":$TIMED_STATES,\"issues\":$TIMED_ISSUES,\"screens\":\"\",\"timedOut\":true,\"timeoutSeconds\":$EXPLORE_TIMEOUT}" >> "$CAPTURE_DIR/ocqa-markers.txt"
      echo "WARNING: Exploration reached its ${EXPLORE_TIMEOUT}s time budget; evidence is partial" >&2
    fi
    echo "$OUTPUT" > "$CAPTURE_DIR/full-output.txt"

    # A harness "crash" means the app stopped running; it does not say why. Cross-check the real
    # crash reports so a SpringBoard death is not written up as the app's bug (issue #30).
    if grep -q '"type":"crash"' "$CAPTURE_DIR/ocqa-markers.txt" 2>/dev/null; then
      node "$PROJECT_ROOT/scripts/attribute-ios-crash.js" "$CAPTURE_DIR" "$APP_BUNDLE" "$UDID" "$RUN_START_TS" || true
    fi

    COMPLETE_LINE=$(grep "OCQA_COMPLETE" "$CAPTURE_DIR/ocqa-markers.txt" | tail -1 || true)
    if [[ -n "$COMPLETE_LINE" ]]; then
      echo ""
      echo "Exploration complete: $COMPLETE_LINE"
    fi

    # Extract screenshots from xcresult
    if [[ -d "$CAPTURE_DIR/result.xcresult" ]]; then
      mkdir -p "$CAPTURE_DIR/screenshots"
      xcrun xcresulttool export attachments \
        --path "$CAPTURE_DIR/result.xcresult" \
        --output-path "$CAPTURE_DIR/screenshots" 2>/dev/null || true
      SC_COUNT=$(find "$CAPTURE_DIR/screenshots" -name "*.png" 2>/dev/null | wc -l | xargs)
      echo "Extracted $SC_COUNT screenshots from xcresult"
    fi

    # Convert video
    if [[ -f "$CAPTURE_DIR/exploration.mov" && -x "$(command -v ffmpeg 2>/dev/null || true)" ]]; then
      echo "Converting exploration video to WebM..."
      ffmpeg -hide_banner -loglevel error -y \
        -i "$CAPTURE_DIR/exploration.mov" \
        -c:v libvpx-vp9 -crf 36 -b:v 0 -row-mt 1 -an \
        "$CAPTURE_DIR/exploration.webm"
      echo "Video: $CAPTURE_DIR/exploration.webm ($(du -h "$CAPTURE_DIR/exploration.webm" | cut -f1))"
    elif [[ -f "$CAPTURE_DIR/exploration.mov" ]]; then
      echo "Video: $CAPTURE_DIR/exploration.mov (ffmpeg unavailable; keeping the original recording)"
    fi

    echo ""
    echo "All artifacts in: $CAPTURE_DIR/"
    ls -lh "$CAPTURE_DIR/"
    ;;

  tree)
    echo "Dumping accessibility tree for $APP_BUNDLE..."
    ensure_harness_built "$SIM_NAME"
    OUTPUT=$(run_harness_test "testDumpUITree" "$SIM_NAME" "$APP_BUNDLE" "1" "60")

    echo "$OUTPUT" | sed -n '/OCQA_UITREE_START/,/OCQA_UITREE_END/p' | grep -v "OCQA_UITREE" > "$CAPTURE_DIR/uitree.json" || true
    echo "$OUTPUT" > "$CAPTURE_DIR/full-output.txt"

    if [[ -s "$CAPTURE_DIR/uitree.json" ]]; then
      ELEMENTS=$(python3 -c "import json; d=json.load(open('$CAPTURE_DIR/uitree.json')); print(len(d.get('elements',[])))" 2>/dev/null || echo "?")
      echo "Tree saved: $CAPTURE_DIR/uitree.json ($ELEMENTS elements)"
    else
      echo "WARNING: No tree JSON extracted. Check $CAPTURE_DIR/full-output.txt"
    fi
    ;;

  session)
    # Persistent interactive session: launch the app once, then service single commands written to
    # OCQA_SESSION_CMD_PATH (the MCP drives this), emitting the fresh accessibility tree after each.
    # Streams the harness stdout LIVE via exec so the client sees trees in real time.
    ensure_harness_built "$SIM_NAME" >&2
    SESS_CMD="${OCQA_SESSION_CMD_PATH:-/tmp/ocqa-session-cmd.json}"
    SESS_RES="${OCQA_SESSION_RESULT_PATH:-/tmp/ocqa-session-result.json}"
    SESS_TIMEOUT="${OCQA_SESSION_TIMEOUT:-1800}"
    sess_args_line=""
    [[ -n "${OCQA_APP_LAUNCH_ARGS_JSON:-}" ]] && sess_args_line=",
  \"OCQA_APP_LAUNCH_ARGS\": ${OCQA_APP_LAUNCH_ARGS_JSON}"
    sess_env_line=""
    [[ -n "${OCQA_APP_LAUNCH_ENV_JSON:-}" ]] && sess_env_line=",
  \"OCQA_APP_LAUNCH_ENV\": ${OCQA_APP_LAUNCH_ENV_JSON}"
    cat > /tmp/ocqa-run-config.json << CONF
{
  "OCQA_BUNDLE_ID": "$APP_BUNDLE",
  "OCQA_SESSION_CMD_PATH": "$SESS_CMD",
  "OCQA_SESSION_RESULT_PATH": "$SESS_RES",
  "OCQA_SESSION_TIMEOUT": "$SESS_TIMEOUT",
  "OCQA_TEST_EMAIL": "${OCQA_TEST_EMAIL:-}",
  "OCQA_TEST_PASSWORD": "${OCQA_TEST_PASSWORD:-}"$sess_args_line$sess_env_line
}
CONF
    xctestrun=$(cached_harness_path)
    if [[ -z "$xctestrun" ]]; then
      echo "ERROR: No xctestrun. Run: tapp install" >&2
      exit 1
    fi
    export TEST_RUNNER_OCQA_CONFIG_PATH=/tmp/ocqa-run-config.json
    export_config_for_phone /tmp/ocqa-run-config.json
    exec xcodebuild test-without-building \
      -xctestrun "$xctestrun" \
      -destination "$(destination)" \
      -only-testing:"OCQAHarnessUITests/ExplorerTests/testInteractiveSession" \
      -resultBundlePath "$CAPTURE_DIR/session.xcresult" 2>&1
    ;;

  build-harness)
    # Just (re)build the harness cache for the booted sim — used by `tapp install`
    # for a fast first tool call later. No capture output.
    ensure_harness_built "$SIM_NAME"
    rmdir "$CAPTURE_DIR" 2>/dev/null || true
    echo "Harness ready: $(cached_harness_path)"
    ;;

  *)
    echo "Usage: quick-capture.sh <screenshot|record|explore|tree|session|build-harness> [options]"
    echo ""
    echo "  screenshot [--app <id>]            Screenshot current simulator state"
    echo "  record [--duration <secs>]         Record simulator video (default 30s)"
    echo "  explore <bundleId> [--actions N] [--timeout S]   Autonomous exploration + capture"
    echo "  tree <bundleId>                    Dump accessibility tree JSON"
    echo "  build-harness                      Prebuild the exploration harness for the booted sim"
    exit 1
    ;;
esac
