#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

OUT_BUNDLE="${ROOT_DIR}/dist/locked-use/AgentWorkbenchLockedUse.bundle"
DISABLE_TEST_HOOK="0"
MIN_MACOS="13.0"
BUNDLE_ID="local.agent.workbench.locked-use.plugin"
EXECUTABLE_NAME="AgentWorkbenchLockedUse"
DEFAULT_CODESIGN_IDENTITY="AgentWorkbench Local CodeSign"

usage() {
  cat <<'EOF'
Usage: bash macos/locked-use-plugin/build-plugin.sh [options]

Compile, assemble, sign, and verify the Universal (arm64 + x86_64) pure-C
AgentWorkbenchLockedUse.bundle AuthorizationPlugin.

Options:
  --out <path>          Output .bundle path
                        (default: dist/locked-use/AgentWorkbenchLockedUse.bundle)
  --disable-test-hook   Compile out AgentWorkbenchLockedUse_ConfigureForTest
                        (note: offline run-isolated-tests.sh requires the hook)
  -h, --help            Show this help

Environment variables:
  WORKBENCH_CODESIGN_IDENTITY   Signing identity CN, SHA-1, or '-' for ad-hoc.
                                Defaults to auto-detecting "AgentWorkbench Local CodeSign".
  WORKBENCH_CODESIGN_KEYCHAIN   Optional macOS keychain path passed to codesign.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      OUT_BUNDLE="${2:-}"
      if [[ -z "$OUT_BUNDLE" ]]; then
        echo "[build-plugin] error: missing value for --out" >&2
        exit 1
      fi
      shift 2
      ;;
    --disable-test-hook)
      DISABLE_TEST_HOOK="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[build-plugin] error: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[build-plugin] error: macOS (Darwin) is required to build AuthorizationPlugin" >&2
  exit 1
fi

for tool in clang lipo nm otool codesign security python3; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "[build-plugin] error: required tool not found: $tool" >&2
    exit 1
  fi
done

SDK_PATH="$(xcrun --show-sdk-path)"
PKG_VERSION="$(python3 -c '
import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        print(json.load(f).get("version") or "0.1.0")
except Exception:
    print("0.1.0")
' "${ROOT_DIR}/package.json")"
BUILD_VERSION="1"

# Resolve signing identity (mirrors macos/build.sh conventions)
CODESIGN_IDENTITY_ENV="${WORKBENCH_CODESIGN_IDENTITY:-}"
CODESIGN_KEYCHAIN="${WORKBENCH_CODESIGN_KEYCHAIN:-}"
DEDICATED_CODESIGN_KEYCHAIN="${HOME}/Library/Keychains/agent-workbench-codesign.keychain-db"
if [[ -z "$CODESIGN_KEYCHAIN" && "$CODESIGN_IDENTITY_ENV" != "-" && -f "$DEDICATED_CODESIGN_KEYCHAIN" ]]; then
  security unlock-keychain -p "" "$DEDICATED_CODESIGN_KEYCHAIN" >/dev/null 2>&1 || true
fi

RESOLVED_SIGN_STATUS="missing"
RESOLVED_SIGN_HASH=""
RESOLVED_SIGN_CN=""

resolve_codesign_identity() {
  local target="$1"
  local kc="$2"
  local target_upper
  target_upper="$(printf '%s' "$target" | tr '[:lower:]' '[:upper:]')"

  RESOLVED_SIGN_STATUS="missing"
  RESOLVED_SIGN_HASH=""
  RESOLVED_SIGN_CN=""

  local find_args_valid=(-v -p codesigning)
  local find_args_all=(-p codesigning)
  if [[ -n "$kc" ]]; then
    find_args_valid+=("$kc")
    find_args_all+=("$kc")
  fi

  local line hash cn reason hash_upper
  local re_valid='^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-Fa-f]{40})[[:space:]]+"(.*)"[[:space:]]*$'
  local re_any='^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-Fa-f]{40})[[:space:]]+"(.*)"([[:space:]]+\(([^)]+)\))?[[:space:]]*$'

  while IFS= read -r line; do
    if [[ "$line" =~ $re_valid ]]; then
      hash="${BASH_REMATCH[1]}"
      cn="${BASH_REMATCH[2]}"
      hash_upper="$(printf '%s' "$hash" | tr '[:lower:]' '[:upper:]')"
      if [[ "$cn" == "$target" || "$hash_upper" == "$target_upper" ]]; then
        RESOLVED_SIGN_STATUS="trusted"
        RESOLVED_SIGN_HASH="$hash_upper"
        RESOLVED_SIGN_CN="$cn"
        return 0
      fi
    fi
  done < <(security find-identity "${find_args_valid[@]}" 2>/dev/null || true)

  while IFS= read -r line; do
    if [[ "$line" == *"Valid identities only"* ]]; then
      break
    fi
    if [[ "$line" =~ $re_any ]]; then
      hash="${BASH_REMATCH[1]}"
      cn="${BASH_REMATCH[2]}"
      reason="${BASH_REMATCH[4]:-}"
      hash_upper="$(printf '%s' "$hash" | tr '[:lower:]' '[:upper:]')"
      if [[ "$cn" == "$target" || "$hash_upper" == "$target_upper" ]]; then
        if [[ -z "$reason" || "$reason" == "CSSMERR_TP_NOT_TRUSTED" ]]; then
          RESOLVED_SIGN_STATUS="untrusted"
          RESOLVED_SIGN_HASH="$hash_upper"
          RESOLVED_SIGN_CN="$cn"
          return 0
        fi
      fi
    fi
  done < <(security find-identity "${find_args_all[@]}" 2>/dev/null || true)
}

SIGN_MODE="adhoc"
SIGN_HASH=""
SIGN_LABEL=""
SIGN_TRUST=""
SIGN_SUMMARY=""

if [[ "$CODESIGN_IDENTITY_ENV" == "-" ]]; then
  SIGN_MODE="adhoc"
  SIGN_SUMMARY="ad-hoc (forced via WORKBENCH_CODESIGN_IDENTITY=-)"
else
  if [[ -n "$CODESIGN_KEYCHAIN" && ! -f "$CODESIGN_KEYCHAIN" ]]; then
    echo "[build-plugin] error: WORKBENCH_CODESIGN_KEYCHAIN does not exist: ${CODESIGN_KEYCHAIN}" >&2
    exit 1
  fi
  if [[ -n "$CODESIGN_IDENTITY_ENV" ]]; then
    resolve_codesign_identity "$CODESIGN_IDENTITY_ENV" "$CODESIGN_KEYCHAIN"
    if [[ "$RESOLVED_SIGN_STATUS" == "missing" ]]; then
      echo "[build-plugin] error: requested signing identity not found: \"${CODESIGN_IDENTITY_ENV}\"" >&2
      exit 1
    fi
    SIGN_MODE="cert"
    SIGN_HASH="$RESOLVED_SIGN_HASH"
    SIGN_LABEL="$RESOLVED_SIGN_CN"
    SIGN_TRUST="$RESOLVED_SIGN_STATUS"
    SIGN_SUMMARY="\"${SIGN_LABEL}\" (${SIGN_HASH}, ${SIGN_TRUST})"
  else
    resolve_codesign_identity "$DEFAULT_CODESIGN_IDENTITY" "$CODESIGN_KEYCHAIN"
    if [[ "$RESOLVED_SIGN_STATUS" != "missing" ]]; then
      SIGN_MODE="cert"
      SIGN_HASH="$RESOLVED_SIGN_HASH"
      SIGN_LABEL="$RESOLVED_SIGN_CN"
      SIGN_TRUST="$RESOLVED_SIGN_STATUS"
      SIGN_SUMMARY="\"${SIGN_LABEL}\" (${SIGN_HASH}, ${SIGN_TRUST})"
    else
      SIGN_MODE="adhoc"
      SIGN_SUMMARY="ad-hoc (no \"${DEFAULT_CODESIGN_IDENTITY}\" identity found)"
    fi
  fi
fi

STAGING_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGING_DIR"' EXIT

BUNDLE_STAGE="${STAGING_DIR}/${EXECUTABLE_NAME}.bundle"
CONTENTS_DIR="${BUNDLE_STAGE}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
mkdir -p "$MACOS_DIR"

COMMON_CFLAGS=(
  -bundle
  -std=c11
  -O2
  -Wall
  -Wextra
  -Werror
  -fvisibility=hidden
  -isysroot "$SDK_PATH"
  "-mmacosx-version-min=${MIN_MACOS}"
  -framework CoreFoundation
  -framework Security
)
if [[ "$DISABLE_TEST_HOOK" == "1" ]]; then
  COMMON_CFLAGS+=("-DLOCKED_USE_DISABLE_TEST_HOOK=1")
fi

SRC_C="${SCRIPT_DIR}/AuthorizationPlugin.c"
BIN_ARM64="${STAGING_DIR}/${EXECUTABLE_NAME}.arm64"
BIN_X86_64="${STAGING_DIR}/${EXECUTABLE_NAME}.x86_64"
BIN_UNIVERSAL="${MACOS_DIR}/${EXECUTABLE_NAME}"

echo "[build-plugin] compiling arm64 slice..."
clang -arch arm64 "${COMMON_CFLAGS[@]}" "$SRC_C" -o "$BIN_ARM64"
echo "[build-plugin] compiling x86_64 slice..."
clang -arch x86_64 "${COMMON_CFLAGS[@]}" "$SRC_C" -o "$BIN_X86_64"

echo "[build-plugin] combining universal binary..."
lipo -create -output "$BIN_UNIVERSAL" "$BIN_ARM64" "$BIN_X86_64"
chmod 0755 "$BIN_UNIVERSAL"

# Render Info.plist from template
python3 - "${SCRIPT_DIR}/Info.plist.in" "${CONTENTS_DIR}/Info.plist" "$PKG_VERSION" "$BUILD_VERSION" <<'PY'
import html, sys
src, dst, version, build_version = sys.argv[1:5]
with open(src, "r", encoding="utf-8") as f:
    text = f.read()
text = text.replace("@VERSION@", html.escape(version))
text = text.replace("@BUILD_VERSION@", html.escape(build_version))
with open(dst, "w", encoding="utf-8") as f:
    f.write(text)
PY
chmod 0644 "${CONTENTS_DIR}/Info.plist"

# Sign bundle
if [[ "$SIGN_MODE" == "cert" ]]; then
  CODESIGN_ARGS=(--force --deep)
  if [[ -n "$CODESIGN_KEYCHAIN" ]]; then
    CODESIGN_ARGS+=(--keychain "$CODESIGN_KEYCHAIN")
  fi
  echo "[build-plugin] codesign: ${SIGN_SUMMARY}"
  codesign "${CODESIGN_ARGS[@]}" --sign "$SIGN_HASH" "$BUNDLE_STAGE"

  DESIGNATED_REQ="$(codesign -d -r- "$BUNDLE_STAGE" 2>&1 || true)"
  if printf '%s\n' "$DESIGNATED_REQ" | grep -qi "cdhash"; then
    STABLE_REQ="designated => identifier \"${BUNDLE_ID}\" and certificate leaf = H\"${SIGN_HASH}\""
    echo "[build-plugin] pinning Designated Requirement: ${STABLE_REQ}"
    codesign "${CODESIGN_ARGS[@]}" --sign "$SIGN_HASH" -r="$STABLE_REQ" "$BUNDLE_STAGE"
  fi
else
  echo "[build-plugin] codesign: ${SIGN_SUMMARY}"
  codesign --force --deep --sign - "$BUNDLE_STAGE"
fi

# Verify built bundle invariants
ARCHS="$(lipo -archs "$BIN_UNIVERSAL")"
echo "[build-plugin] lipo -archs: ${ARCHS}"
case " ${ARCHS} " in
  *" arm64 "*) ;;
  *) echo "[build-plugin] error: missing arm64 slice in ${BIN_UNIVERSAL}" >&2; exit 1 ;;
esac
case " ${ARCHS} " in
  *" x86_64 "*) ;;
  *) echo "[build-plugin] error: missing x86_64 slice in ${BIN_UNIVERSAL}" >&2; exit 1 ;;
esac

for arch in arm64 x86_64; do
  if ! nm -arch "$arch" -gU "$BIN_UNIVERSAL" | grep -q ' _AuthorizationPluginCreate$'; then
    echo "[build-plugin] error: _AuthorizationPluginCreate not exported for arch ${arch}" >&2
    exit 1
  fi
done
echo "[build-plugin] symbol check: _AuthorizationPluginCreate exported on arm64 and x86_64"

if otool -L "$BIN_UNIVERSAL" | grep -qiE 'swift|libobjc|AppKit|/Foundation\.framework'; then
  echo "[build-plugin] error: unexpected runtime dependency detected:" >&2
  otool -L "$BIN_UNIVERSAL" >&2
  exit 1
fi
echo "[build-plugin] dependency check: pure C (zero Swift/ObjC/AppKit dependencies)"

codesign --verify --deep --strict "$BUNDLE_STAGE"
DESIGNATED_LINE="$(codesign -d -r- "$BUNDLE_STAGE" 2>&1 | grep -E 'designated =>' | head -n 1 || true)"
echo "[build-plugin] codesign verified: ${DESIGNATED_LINE:-ok}"

# Atomically install to output path
OUT_PARENT="$(dirname "$OUT_BUNDLE")"
mkdir -p "$OUT_PARENT"
if [[ -e "$OUT_BUNDLE" ]]; then
  mv "$OUT_BUNDLE" "${STAGING_DIR}/previous.bundle"
fi
mv "$BUNDLE_STAGE" "$OUT_BUNDLE"

echo "[build-plugin] OK -> ${OUT_BUNDLE}"
ls -lh "${OUT_BUNDLE}/Contents/MacOS/${EXECUTABLE_NAME}" "${OUT_BUNDLE}/Contents/Info.plist"
