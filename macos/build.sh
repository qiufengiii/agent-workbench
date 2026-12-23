#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

MODE="release"
OUT_BUNDLE=""
INSTALL_DIR=""
DATA_DIR=""
ADMIN_PORT=""
NO_INSTALL="0"

usage() {
  cat <<'EOF'
Usage: bash macos/build.sh [options]

Options:
  --mode <release|dev>   Build mode (default: release)
  --out <path>           Explicit output .app bundle path
  --install-dir <dir>    Directory to install the .app bundle into
  --data-dir <dir>       Runtime data directory (config.json + state/)
  --port <port>          Default admin HTTP port (release: 18765, dev: 18766)
  --no-install           For release mode, write to dist/release/ instead of ~/Applications
  -h, --help             Show this help

Environment variables:
  WORKBENCH_CODESIGN_IDENTITY   Explicit codesign identity (CN, SHA-1, or '-' for ad-hoc).
                                Defaults to auto-detecting "AgentWorkbench Local CodeSign",
                                falling back to ad-hoc signing when unavailable.
  WORKBENCH_CODESIGN_KEYCHAIN   Optional macOS keychain path to search and pass to codesign.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="$(echo "${2:-}" | tr '[:upper:]' '[:lower:]')"
      shift 2
      ;;
    --dev)
      MODE="dev"
      shift
      ;;
    --release)
      MODE="release"
      shift
      ;;
    --out)
      OUT_BUNDLE="${2:-}"
      shift 2
      ;;
    --install-dir)
      INSTALL_DIR="${2:-}"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="${2:-}"
      shift 2
      ;;
    --port)
      ADMIN_PORT="${2:-}"
      shift 2
      ;;
    --no-install)
      NO_INSTALL="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[build] unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$MODE" != "release" && "$MODE" != "dev" ]]; then
  echo "[build] invalid --mode '$MODE' (expected 'release' or 'dev')" >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
AGY_DIR="$(dirname "$(command -v agy 2>/dev/null || echo "$HOME/.local/bin/agy")")"
NODE_DIR="$(dirname "$NODE_BIN")"
ENV_PATH="${NODE_DIR}:${AGY_DIR}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
PKG_VERSION="$("$NODE_BIN" -e 'const fs=require("fs"); try { console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version || "0.1.0"); } catch { console.log("0.1.0"); }' "$ROOT_DIR/package.json")"
BUILD_TIME="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

if [[ "$MODE" == "dev" ]]; then
  APP_NAME="AgentWorkbenchDev"
  DISPLAY_NAME="Agent Workbench Dev"
  BUNDLE_ID="local.agent.workbench.dev"
  ADMIN_PORT="${ADMIN_PORT:-18766}"
  DATA_DIR="${DATA_DIR:-$ROOT_DIR/.dev-runtime}"
  CODE_DIR_PLIST="$ROOT_DIR"
  AUTO_START_PLIST="<false/>"
  DEFAULT_INSTALL_DIR="$ROOT_DIR/dist/dev"
else
  APP_NAME="AgentWorkbench"
  DISPLAY_NAME="Agent Workbench"
  BUNDLE_ID="local.agent.workbench.admin"
  ADMIN_PORT="${ADMIN_PORT:-18765}"
  DATA_DIR="${DATA_DIR:-$ROOT_DIR}"
  CODE_DIR_PLIST="__BUNDLED__"
  AUTO_START_PLIST="<true/>"
  if [[ "$NO_INSTALL" == "1" ]]; then
    DEFAULT_INSTALL_DIR="$ROOT_DIR/dist/release"
  else
    DEFAULT_INSTALL_DIR="$HOME/Applications"
  fi
fi

if [[ -n "$OUT_BUNDLE" ]]; then
  TARGET_BUNDLE="$OUT_BUNDLE"
else
  TARGET_DIR="${INSTALL_DIR:-$DEFAULT_INSTALL_DIR}"
  TARGET_BUNDLE="${TARGET_DIR}/${APP_NAME}.app"
fi

# Resolve code signing identity upfront (fail fast before compiling Swift / bundling)
DEFAULT_CODESIGN_IDENTITY="AgentWorkbench Local CodeSign"
CODESIGN_IDENTITY_ENV="${WORKBENCH_CODESIGN_IDENTITY:-}"
CODESIGN_KEYCHAIN="${WORKBENCH_CODESIGN_KEYCHAIN:-}"

# Auto-unlock dedicated local codesign keychain (if provisioned) so builds stay silent after macOS reboot
DEDICATED_CODESIGN_KEYCHAIN="$HOME/Library/Keychains/agent-workbench-codesign.keychain-db"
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

  # Priority A: valid & trusted code signing identities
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

  # Priority B: self-signed local identity present in keychain without trustRoot (CSSMERR_TP_NOT_TRUSTED)
  # Explicitly excludes expired, revoked, or otherwise invalid certificates.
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
    echo "[build] error: WORKBENCH_CODESIGN_KEYCHAIN does not exist: ${CODESIGN_KEYCHAIN}" >&2
    exit 1
  fi

  if [[ -n "$CODESIGN_IDENTITY_ENV" ]]; then
    resolve_codesign_identity "$CODESIGN_IDENTITY_ENV" "$CODESIGN_KEYCHAIN"
    if [[ "$RESOLVED_SIGN_STATUS" == "missing" ]]; then
      echo "[build] error: requested signing identity not found: \"${CODESIGN_IDENTITY_ENV}\"${CODESIGN_KEYCHAIN:+ (keychain: ${CODESIGN_KEYCHAIN})}" >&2
      echo "[build] hint : run 'npm run setup:codesign' to create a local certificate, or set WORKBENCH_CODESIGN_IDENTITY=- for ad-hoc signing." >&2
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
      SIGN_SUMMARY="ad-hoc (no \"${DEFAULT_CODESIGN_IDENTITY}\" identity found; run 'npm run setup:codesign' to keep macOS TCC permissions across rebuilds)"
    fi
  fi
fi

STAGING_ROOT="$(mktemp -d)"
trap 'rm -rf "$STAGING_ROOT"' EXIT

APP_BUNDLE="${STAGING_ROOT}/${APP_NAME}.app"
CONTENTS_DIR="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

echo "[build] mode=${MODE} version=${PKG_VERSION} port=${ADMIN_PORT}"
echo "  source  : ${ROOT_DIR}"
echo "  target  : ${TARGET_BUNDLE}"
echo "  dataDir : ${DATA_DIR}"
echo "  node    : ${NODE_BIN}"

mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

# 1. Compile native Swift binary (main.swift + optional sources/*.swift)
SWIFT_SOURCES=("$SCRIPT_DIR/main.swift")
if [[ -d "$SCRIPT_DIR/sources" ]]; then
  while IFS= read -r -d '' swift_file; do
    SWIFT_SOURCES+=("$swift_file")
  done < <(find "$SCRIPT_DIR/sources" -maxdepth 1 -type f -name "*.swift" -print0 | sort -z)
fi

swiftc -O -swift-version 5 \
  -framework Cocoa \
  -framework WebKit \
  -framework Security \
  -framework AVFoundation \
  -framework Speech \
  -framework IOKit \
  "${SWIFT_SOURCES[@]}" \
  -o "$MACOS_DIR/$APP_NAME"

# 2. Bundle frozen runtime snapshot for release builds (decouples daily usage from workspace edits)
if [[ "$MODE" == "release" ]]; then
  APP_RES_DIR="$RESOURCES_DIR/app"
  mkdir -p "$APP_RES_DIR"
  cp -R "$ROOT_DIR/src" "$APP_RES_DIR/src"
  if [[ -d "$ROOT_DIR/plugins" ]]; then
    cp -R "$ROOT_DIR/plugins" "$APP_RES_DIR/plugins"
  fi
  if [[ -d "$ROOT_DIR/local-plugins" ]]; then
    cp -R "$ROOT_DIR/local-plugins" "$APP_RES_DIR/local-plugins"
  fi
  if [[ -d "$ROOT_DIR/scripts" ]]; then
    cp -R "$ROOT_DIR/scripts" "$APP_RES_DIR/scripts"
  else
    mkdir -p "$APP_RES_DIR/scripts"
  fi
  if [[ -f "$ROOT_DIR/macos/locked-use-plugin/preflight.sh" ]]; then
    mkdir -p "$APP_RES_DIR/macos/locked-use-plugin"
    cp "$ROOT_DIR/macos/locked-use-plugin/preflight.sh" "$APP_RES_DIR/macos/locked-use-plugin/preflight.sh"
    chmod +x "$APP_RES_DIR/macos/locked-use-plugin/preflight.sh"
  fi
  cp "$ROOT_DIR/package.json" "$APP_RES_DIR/package.json"
  if [[ -f "$ROOT_DIR/config.example.json" ]]; then
    cp "$ROOT_DIR/config.example.json" "$APP_RES_DIR/config.example.json"
  fi
  find "$APP_RES_DIR" -name ".DS_Store" -delete

  # Verify syntax of every bundled ESM file before replacing target app
  while IFS= read -r -d '' mjs_file; do
    "$NODE_BIN" --check "$mjs_file"
  done < <(find "$APP_RES_DIR" -name "*.mjs" -print0)

  "$NODE_BIN" - "$APP_RES_DIR/build-meta.json" "$MODE" "$PKG_VERSION" "$BUILD_TIME" "$ROOT_DIR" "$DATA_DIR" <<'NODE'
const fs = require("fs");
const [outPath, mode, version, buildTime, sourceDir, defaultDataDir] = process.argv.slice(2);
const meta = {
  mode,
  version,
  buildTime,
  sourceDir,
  defaultDataDir,
  bundled: true,
};
fs.writeFileSync(outPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
NODE
fi

# 3. Generate distinct macOS app icon (.icns) for release vs dev (see macos/make-icon.swift)
ICONSET_DIR="${STAGING_ROOT}/AppIcon.iconset"
mkdir -p "$ICONSET_DIR"
ICON_MASTER="${STAGING_ROOT}/icon_1024.png"
swift "$SCRIPT_DIR/make-icon.swift" "$ICON_MASTER" "$MODE" 1024 || echo "[build] warn: icon generation failed" >&2

if [ -f "$ICON_MASTER" ]; then
  for spec in 16:icon_16x16 32:icon_16x16@2x 32:icon_32x32 64:icon_32x32@2x \
              128:icon_128x128 256:icon_128x128@2x 256:icon_256x256 512:icon_256x256@2x \
              512:icon_512x512; do
    px="${spec%%:*}"; name="${spec#*:}"
    sips -z "$px" "$px" "$ICON_MASTER" --out "$ICONSET_DIR/${name}.png" >/dev/null
  done
  cp "$ICON_MASTER" "$ICONSET_DIR/icon_512x512@2x.png"
  iconutil -c icns "$ICONSET_DIR" -o "$RESOURCES_DIR/AppIcon.icns" || true
fi

# 4. Write Info.plist
cat > "$CONTENTS_DIR/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${DISPLAY_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${DISPLAY_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${PKG_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppSleepDisabled</key>
  <true/>
  <key>NSUserNotificationAlertStyle</key>
  <string>banner</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
    <key>NSAllowsArbitraryLoadsInWebContent</key>
    <true/>
  </dict>
  <key>NSLocalNetworkUsageDescription</key>
  <string>${DISPLAY_NAME} 内置浏览器需要访问本机开发服务与认证组件</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>${DISPLAY_NAME} 需要使用麦克风进行语音听写输入</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>${DISPLAY_NAME} 需要使用系统语音识别将语音转为文字输入</string>
  <key>WorkbenchMode</key>
  <string>${MODE}</string>
  <key>WorkbenchCodeDir</key>
  <string>${CODE_DIR_PLIST}</string>
  <key>WorkbenchDataDir</key>
  <string>${DATA_DIR}</string>
  <key>WorkbenchAdminPort</key>
  <integer>${ADMIN_PORT}</integer>
  <key>WorkbenchAutoStartBridge</key>
  ${AUTO_START_PLIST}
  <key>WorkbenchBuildTime</key>
  <string>${BUILD_TIME}</string>
  <key>WorkbenchRootDir</key>
  <string>${DATA_DIR}</string>
  <key>WorkbenchNodePath</key>
  <string>${NODE_BIN}</string>
  <key>WorkbenchEnvPath</key>
  <string>${ENV_PATH}</string>
</dict>
</plist>
PLIST

# 5. Sign app bundle (prefer persistent local code signing certificate to keep macOS TCC grants stable)
if [[ "$SIGN_MODE" == "cert" ]]; then
  CODESIGN_ARGS=(--force --deep)
  if [[ -n "$CODESIGN_KEYCHAIN" ]]; then
    CODESIGN_ARGS+=(--keychain "$CODESIGN_KEYCHAIN")
  fi

  echo "[build] codesign: ${SIGN_SUMMARY}${CODESIGN_KEYCHAIN:+ [keychain: ${CODESIGN_KEYCHAIN}]}"
  if [[ "$SIGN_TRUST" == "untrusted" ]]; then
    echo "[build] codesign: note: identity lacks codeSign trustRoot (CSSMERR_TP_NOT_TRUSTED); run 'npm run setup:codesign' interactively to mark it trusted"
  fi

  if ! codesign "${CODESIGN_ARGS[@]}" --sign "$SIGN_HASH" "$APP_BUNDLE"; then
    if [[ -n "$CODESIGN_KEYCHAIN" ]]; then
      echo "[build] hint : macOS codesign --keychain requires the custom keychain to also be on the user keychain search list (security list-keychains)." >&2
    fi
    exit 1
  fi

  # Guarantee Designated Requirement is pinned to Bundle ID + certificate leaf (never per-build cdhash)
  DESIGNATED_REQ="$(codesign -d -r- "$APP_BUNDLE" 2>&1 || true)"
  if printf '%s\n' "$DESIGNATED_REQ" | grep -qi "cdhash"; then
    STABLE_REQ="designated => identifier \"${BUNDLE_ID}\" and certificate leaf = H\"${SIGN_HASH}\""
    echo "[build] codesign: pinning stable Designated Requirement (${STABLE_REQ})"
    codesign "${CODESIGN_ARGS[@]}" --sign "$SIGN_HASH" -r="$STABLE_REQ" "$APP_BUNDLE"
    DESIGNATED_REQ="$(codesign -d -r- "$APP_BUNDLE" 2>&1 || true)"
  fi

  codesign --verify --deep --strict "$APP_BUNDLE"
  DESIGNATED_LINE="$(printf '%s\n' "$DESIGNATED_REQ" | grep -E 'designated =>' | head -n 1 || true)"
  if [[ -n "$DESIGNATED_LINE" ]]; then
    echo "[build] codesign: ${DESIGNATED_LINE}"
  fi
else
  echo "[build] codesign: ${SIGN_SUMMARY}"
  codesign --force --deep --sign - "$APP_BUNDLE"
  codesign --verify --deep --strict "$APP_BUNDLE"
fi

# 6. Atomically install built bundle to target path
TARGET_PARENT="$(dirname "$TARGET_BUNDLE")"
mkdir -p "$TARGET_PARENT"
BACKUP_BUNDLE=""
if [[ -e "$TARGET_BUNDLE" ]]; then
  BACKUP_BUNDLE="${STAGING_ROOT}/previous.app"
  mv "$TARGET_BUNDLE" "$BACKUP_BUNDLE"
fi
mv "$APP_BUNDLE" "$TARGET_BUNDLE"

echo "[build] OK -> ${TARGET_BUNDLE}"
ls -lh "$TARGET_BUNDLE/Contents/MacOS/$APP_NAME" "$TARGET_BUNDLE/Contents/Resources/AppIcon.icns" 2>/dev/null || true
if [[ "$MODE" == "release" ]]; then
  echo "[build] bundled runtime snapshot -> ${TARGET_BUNDLE}/Contents/Resources/app"
fi
