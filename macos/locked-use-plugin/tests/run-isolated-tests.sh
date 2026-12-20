#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$PLUGIN_DIR/../.." && pwd)"

BUNDLE_PATH="${ROOT_DIR}/dist/locked-use/AgentWorkbenchLockedUse.bundle"
PLUGIN_BIN="${BUNDLE_PATH}/Contents/MacOS/AgentWorkbenchLockedUse"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[test] error: macOS (Darwin) is required" >&2
  exit 1
fi
if [[ "$(id -u)" -eq 0 ]]; then
  echo "[test] error: run isolated tests as a non-root user (no sudo required)" >&2
  exit 1
fi

if [[ ! -f "$PLUGIN_BIN" ]]; then
  echo "[test] built plugin not found; running build-plugin.sh first..."
  bash "${PLUGIN_DIR}/build-plugin.sh"
fi

# Short /tmp path keeps AF_UNIX sun_path well under macOS's 104-byte limit.
WORK_DIR="$(mktemp -d /tmp/awlu.XXXXXX)"
chmod 0700 "$WORK_DIR"
trap 'rm -rf "$WORK_DIR"' EXIT

HARNESS_BIN="${WORK_DIR}/plugin_harness"
GOOD_SERVER="${WORK_DIR}/mock_server_good"
BAD_SERVER="${WORK_DIR}/mock_server_bad"
SRC_C="${SCRIPT_DIR}/plugin_harness.c"

echo "[test] compiling harness and mock broker binaries..."
clang -std=c11 -O2 -Wall -Wextra -Werror \
  -framework CoreFoundation -framework Security \
  "$SRC_C" -o "$HARNESS_BIN"
clang -std=c11 -O2 -Wall -Wextra -Werror -DMOCK_SERVER_ONLY \
  "$SRC_C" -o "$GOOD_SERVER"
cp "$GOOD_SERVER" "$BAD_SERVER"

# Sign mock_server_good with AgentWorkbench Local CodeSign when present
# (verifying real certificate-leaf DR under CSSMERR_TP_NOT_TRUSTED);
# otherwise fall back to ad-hoc cdhash DR so CI without local cert still runs.
CERT_NAME="${WORKBENCH_CODESIGN_IDENTITY:-AgentWorkbench Local CodeSign}"
DEDICATED_KC="${HOME}/Library/Keychains/agent-workbench-codesign.keychain-db"
CERT_HASH=""
if [[ -f "$DEDICATED_KC" ]]; then
  security unlock-keychain -p "" "$DEDICATED_KC" >/dev/null 2>&1 || true
  CERT_HASH="$(security find-identity -p codesigning "$DEDICATED_KC" 2>/dev/null \
    | awk -v cn="\"${CERT_NAME}\"" 'index($0, cn) > 0 && $0 !~ /Valid identities only/ { print $2; exit }' || true)"
fi
if [[ -z "$CERT_HASH" ]]; then
  CERT_HASH="$(security find-identity -p codesigning 2>/dev/null \
    | awk -v cn="\"${CERT_NAME}\"" 'index($0, cn) > 0 && $0 !~ /Valid identities only/ { print $2; exit }' || true)"
fi

GOOD_ID="local.agent.workbench.locked-use.test-server"
BAD_ID="local.agent.workbench.locked-use.untrusted-server"
if [[ -n "$CERT_HASH" ]]; then
  GOOD_REQ="identifier \"${GOOD_ID}\" and certificate leaf = H\"${CERT_HASH}\""
  echo "[test] signing mock_server_good with cert ${CERT_HASH} (${CERT_NAME})"
  KC_ARGS=()
  if [[ -f "$DEDICATED_KC" ]]; then
    KC_ARGS+=(--keychain "$DEDICATED_KC")
  fi
  codesign --force "${KC_ARGS[@]}" --sign "$CERT_HASH" --identifier "$GOOD_ID" -r="designated => ${GOOD_REQ}" "$GOOD_SERVER"
else
  echo "[test] local cert '${CERT_NAME}' not found; signing mock_server_good ad-hoc for offline test"
  codesign --force --sign - --identifier "$GOOD_ID" "$GOOD_SERVER"
  GOOD_REQ="$(codesign -d -r- "$GOOD_SERVER" 2>&1 | sed -n 's/^designated => //p' | head -n 1)"
fi

# Always sign bad server ad-hoc with a different identifier.
codesign --force --sign - --identifier "$BAD_ID" "$BAD_SERVER"

GOOD_REQ_XML="$(python3 -c 'import html,sys; print(html.escape(sys.argv[1], quote=False))' "$GOOD_REQ")"

echo "[test] running isolated dlopen scenarios against ${PLUGIN_BIN}..."
"$HARNESS_BIN" "$PLUGIN_BIN" "$WORK_DIR" "$GOOD_SERVER" "$BAD_SERVER" "$GOOD_REQ_XML"

echo "[test] checking shell syntax for all plugin scripts..."
bash -n "${PLUGIN_DIR}/build-plugin.sh"
bash -n "${PLUGIN_DIR}/preflight.sh"
bash -n "${PLUGIN_DIR}/install.sh"
bash -n "${PLUGIN_DIR}/uninstall.sh"
bash -n "${SCRIPT_DIR}/run-isolated-tests.sh"

echo "[test] verifying authorizationdb lossless merge & rollback logic (offline plist)..."
python3 - <<'PY'
import plistlib

def merge_screensaver(doc, custom_right, native_fallback):
    merged = [custom_right]
    for item in doc.get("rule", []):
        s = str(item)
        if s in (custom_right, native_fallback):
            continue
        merged.append(s)
    merged.append(native_fallback)
    out = dict(doc)
    out["class"] = "rule"
    out["k-of-n"] = 1
    out["rule"] = merged
    return out

def rollback_screensaver(doc, custom_right, native_fallback):
    kept = [str(r) for r in doc.get("rule", []) if str(r) != custom_right]
    if native_fallback not in kept:
        kept.append(native_fallback)
    out = dict(doc)
    out["class"] = "rule"
    out["k-of-n"] = 1
    out["rule"] = kept
    return out

sample = {
    "class": "rule",
    "k-of-n": 1,
    "rule": ["com.example.third-party.auth", "use-login-window-ui"],
    "version": 1,
}
custom = "local.agent.workbench.locked-use.unlock"
fallback = "use-login-window-ui"

merged = merge_screensaver(sample, custom, fallback)
assert merged["rule"] == [custom, "com.example.third-party.auth", fallback], merged
merged_twice = merge_screensaver(merged, custom, fallback)
assert merged_twice["rule"] == [custom, "com.example.third-party.auth", fallback], merged_twice
rolled = rollback_screensaver(merged_twice, custom, fallback)
assert rolled["rule"] == ["com.example.third-party.auth", fallback], rolled

# Missing fallback recovery
no_fb = {"class": "rule", "k-of-n": 2, "rule": [custom]}
recovered = rollback_screensaver(no_fb, custom, fallback)
assert recovered["rule"] == [fallback] and recovered["k-of-n"] == 1, recovered
print("PASS [offline authdb merge/rollback]: lossless preserve + idempotency + fallback recovery")
PY

echo "[test] OK: all offline checks passed (zero /Library or authorizationdb mutations)."
