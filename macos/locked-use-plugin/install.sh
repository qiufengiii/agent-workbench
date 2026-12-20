#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

CONFIRM_INSTALL="0"
BUILT_BUNDLE="${ROOT_DIR}/dist/locked-use/AgentWorkbenchLockedUse.bundle"
APP_PATH=""
CONSOLE_USER=""
SUPPORT_BASE="/Library/Application Support/AgentWorkbench/locked-use"
BACKUP_ROOT="${SUPPORT_BASE}/backups"
INSTALL_BUNDLE="/Library/Security/SecurityAgentPlugins/AgentWorkbenchLockedUse.bundle"
CUSTOM_RIGHT="local.agent.workbench.locked-use.unlock"
SCREENSAVER_RIGHT="system.login.screensaver"
NATIVE_FALLBACK="use-login-window-ui"
# Verified on macOS 26.4.1 (25E253): run/ is console-user owned 0700 and
# broker.sock is 0600, so unprivileged _securityagent (uid=92) cannot access it.
# Must run as AgentWorkbenchLockedUse:unlock,privileged inside authorizationhost
# (LSBackgroundOnly, uid=0) with strict lstat/owner/code-signature verification.
MECHANISM_SPEC="AgentWorkbenchLockedUse:unlock,privileged"
ALLOW_ADHOC="0"

usage() {
  cat <<'EOF'
Usage: sudo bash macos/locked-use-plugin/install.sh --confirm-system-install [options]

Install AgentWorkbenchLockedUse.bundle into /Library/Security/SecurityAgentPlugins,
write root-owned policy.plist, create the console-user run/ directory, and
losslessly merge local.agent.workbench.locked-use.unlock into system.login.screensaver.

Options:
  --confirm-system-install  Required safety confirmation flag
  --bundle <path>           Override built plugin bundle path
  --app <path>              Override AgentWorkbench.app path
                            (default: <consoleUserHome>/Applications/AgentWorkbench.app)
  --console-user <user>     Override target console username
  --backup-dir <dir>        Override backup root directory
  --allow-adhoc             Allow cdhash-based ad-hoc app Designated Requirement
                            (not recommended; breaks after every app rebuild)
  -h, --help                Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --confirm-system-install)
      CONFIRM_INSTALL="1"
      shift
      ;;
    --bundle)
      BUILT_BUNDLE="${2:-}"
      shift 2
      ;;
    --app)
      APP_PATH="${2:-}"
      shift 2
      ;;
    --console-user)
      CONSOLE_USER="${2:-}"
      shift 2
      ;;
    --backup-dir)
      BACKUP_ROOT="${2:-}"
      shift 2
      ;;
    --unprivileged)
      echo "[install] error: --unprivileged is not supported because ${SUPPORT_BASE}/run (0700) and broker.sock (0600) are owned by the console user; unprivileged _securityagent (uid=92) cannot access them." >&2
      echo "[install] hint : remove --unprivileged to install AgentWorkbenchLockedUse:unlock,privileged (runs headless in authorizationhost, uid=0, with strict lstat/owner/code-signature verification)." >&2
      exit 1
      ;;
    --allow-adhoc)
      ALLOW_ADHOC="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[install] error: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[install] error: macOS (Darwin) is required" >&2
  exit 1
fi
if [[ "${EUID}" -ne 0 ]]; then
  echo "[install] error: must run as root (sudo bash macos/locked-use-plugin/install.sh --confirm-system-install)" >&2
  exit 1
fi
if [[ "$CONFIRM_INSTALL" != "1" ]]; then
  echo "[install] error: refusing to modify system files without --confirm-system-install" >&2
  exit 1
fi

for tool in python3 security codesign lipo nm xattr stat id; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "[install] error: required command not found: $tool" >&2
    exit 1
  fi
done

echo "[install] running read-only preflight..."
PREFLIGHT_JSON="$(bash "${SCRIPT_DIR}/preflight.sh" --json --bundle "$BUILT_BUNDLE")"
python3 - "$PREFLIGHT_JSON" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
if not d.get("ok"):
    print("[install] error: preflight check failed:", file=sys.stderr)
    for w in d.get("warnings", []):
        print(f"  - {w}", file=sys.stderr)
    sys.exit(1)
bb = d["builtBundle"]
if not (bb["exists"] and bb["universal"] and bb["symbolExported"] and bb["codesignValid"]):
    print("[install] error: built bundle is not valid/universal/signed", file=sys.stderr)
    sys.exit(1)
if not d["authorizationDb"]["screensaverHasNativeFallback"]:
    print("[install] error: system.login.screensaver lacks native fallback use-login-window-ui", file=sys.stderr)
    sys.exit(1)
PY

# Resolve console user and numeric UID/GID
if [[ -z "$CONSOLE_USER" ]]; then
  CONSOLE_USER="$(stat -f '%Su' /dev/console 2>/dev/null || true)"
  if [[ -z "$CONSOLE_USER" || "$CONSOLE_USER" == "root" || "$CONSOLE_USER" == "loginwindow" ]]; then
    CONSOLE_USER="${SUDO_USER:-}"
  fi
fi
if [[ -z "$CONSOLE_USER" || "$CONSOLE_USER" == "root" ]]; then
  echo "[install] error: unable to determine non-root console user; pass --console-user <name>" >&2
  exit 1
fi
CONSOLE_UID="$(id -u "$CONSOLE_USER")"
CONSOLE_GID="$(id -g "$CONSOLE_USER")"
CONSOLE_HOME="$(python3 -c 'import pwd,sys; print(pwd.getpwnam(sys.argv[1]).pw_dir)' "$CONSOLE_USER")"
if [[ "$CONSOLE_UID" -le 0 ]]; then
  echo "[install] error: target console user must be non-root (got uid=${CONSOLE_UID})" >&2
  exit 1
fi

if [[ -z "$APP_PATH" ]]; then
  APP_PATH="${CONSOLE_HOME}/Applications/AgentWorkbench.app"
fi
if [[ ! -d "$APP_PATH" ]]; then
  echo "[install] error: AgentWorkbench.app not found at ${APP_PATH}; pass --app <path> or run npm run release first" >&2
  exit 1
fi

codesign --verify --deep --strict "$APP_PATH"
RAW_DR="$(codesign -d -r- "$APP_PATH" 2>&1 || true)"
CLIENT_REQ="$(python3 - "$RAW_DR" <<'PY'
import sys
for line in sys.argv[1].splitlines():
    if "designated =>" in line:
        print(line.split("designated =>", 1)[1].strip())
        sys.exit(0)
sys.exit(1)
PY
)"
if [[ -z "$CLIENT_REQ" ]]; then
  echo "[install] error: could not extract Designated Requirement from ${APP_PATH}" >&2
  exit 1
fi
if printf '%s\n' "$CLIENT_REQ" | grep -qi "cdhash" && [[ "$ALLOW_ADHOC" != "1" ]]; then
  echo "[install] error: ${APP_PATH} appears to be ad-hoc signed (${CLIENT_REQ})." >&2
  echo "[install] hint : run 'npm run setup:codesign && npm run release' for a certificate-pinned requirement, or pass --allow-adhoc." >&2
  exit 1
fi

# Mechanism spec is fixed to :unlock,privileged (see header note).

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="${BACKUP_ROOT}/${TIMESTAMP}"
POLICY_PATH="${SUPPORT_BASE}/policy.plist"
RUN_DIR="${SUPPORT_BASE}/run"
SOCKET_PATH="${RUN_DIR}/broker.sock"
PLUGINS_DIR="$(dirname "$INSTALL_BUNDLE")"
PARENT_APP_SUPPORT="$(dirname "$SUPPORT_BASE")"
STAGE_BUNDLE="${PLUGINS_DIR}/.AgentWorkbenchLockedUse.staging.$$"
TMP_POLICY="${SUPPORT_BASE}/.policy.plist.tmp.$$"

MODIFIED_AUTHDB="0"
MODIFIED_CUSTOM_RIGHT="0"
INSTALLED_NEW_BUNDLE="0"
WROTE_POLICY="0"

rollback_on_error() {
  local rc=$?
  if [[ "$rc" -eq 0 ]]; then
    return 0
  fi
  echo "[install] ERROR (rc=${rc}); initiating automatic rollback..." >&2
  rm -rf "$STAGE_BUNDLE" "$TMP_POLICY" 2>/dev/null || true
  if [[ "$MODIFIED_AUTHDB" == "1" && -f "${BACKUP_DIR}/system.login.screensaver.plist" ]]; then
    security authorizationdb write "$SCREENSAVER_RIGHT" < "${BACKUP_DIR}/system.login.screensaver.plist" >/dev/null 2>&1 || true
    echo "[install] restored backup of ${SCREENSAVER_RIGHT}" >&2
  fi
  if [[ "$MODIFIED_CUSTOM_RIGHT" == "1" ]]; then
    if [[ -f "${BACKUP_DIR}/${CUSTOM_RIGHT}.plist" ]]; then
      security authorizationdb write "$CUSTOM_RIGHT" < "${BACKUP_DIR}/${CUSTOM_RIGHT}.plist" >/dev/null 2>&1 || true
    else
      security authorizationdb remove "$CUSTOM_RIGHT" >/dev/null 2>&1 || true
    fi
    echo "[install] reverted ${CUSTOM_RIGHT}" >&2
  fi
  if [[ "$WROTE_POLICY" == "1" ]]; then
    if [[ -f "${BACKUP_DIR}/policy.plist" ]]; then
      cp -p "${BACKUP_DIR}/policy.plist" "$POLICY_PATH" 2>/dev/null || true
      chown root:wheel "$POLICY_PATH" 2>/dev/null || true
      chmod 0644 "$POLICY_PATH" 2>/dev/null || true
    else
      rm -f "$POLICY_PATH" 2>/dev/null || true
    fi
  fi
  if [[ "$INSTALLED_NEW_BUNDLE" == "1" ]]; then
    rm -rf "$INSTALL_BUNDLE" 2>/dev/null || true
    if [[ -d "${BACKUP_DIR}/AgentWorkbenchLockedUse.bundle" ]]; then
      cp -Rp "${BACKUP_DIR}/AgentWorkbenchLockedUse.bundle" "$INSTALL_BUNDLE" 2>/dev/null || true
    fi
  fi
  echo "[install] rollback finished. Backup retained at ${BACKUP_DIR}" >&2
  exit "$rc"
}
trap rollback_on_error EXIT

# Ensure root-owned support directories exist without symlinks
for d in "$PARENT_APP_SUPPORT" "$SUPPORT_BASE" "$BACKUP_ROOT"; do
  if [[ -L "$d" ]]; then
    echo "[install] error: refusing symlink directory: $d" >&2
    exit 1
  fi
  mkdir -p "$d"
  chown root:wheel "$d"
  chmod 0755 "$d"
done
chmod 0700 "$BACKUP_ROOT"

mkdir -p "$BACKUP_DIR"
chown root:wheel "$BACKUP_DIR"
chmod 0700 "$BACKUP_DIR"

echo "[install] backing up current state to ${BACKUP_DIR}..."
security authorizationdb read "$SCREENSAVER_RIGHT" > "${BACKUP_DIR}/system.login.screensaver.raw"
python3 - "${BACKUP_DIR}/system.login.screensaver.raw" "${BACKUP_DIR}/system.login.screensaver.plist" <<'PY'
import sys
raw = open(sys.argv[1], "r", encoding="utf-8").read()
idx = raw.find("<?xml")
if idx < 0:
    raise SystemExit("failed to extract XML plist from system.login.screensaver")
open(sys.argv[2], "w", encoding="utf-8").write(raw[idx:])
PY
rm -f "${BACKUP_DIR}/system.login.screensaver.raw"

if security authorizationdb read "$CUSTOM_RIGHT" > "${BACKUP_DIR}/${CUSTOM_RIGHT}.raw" 2>/dev/null; then
  python3 - "${BACKUP_DIR}/${CUSTOM_RIGHT}.raw" "${BACKUP_DIR}/${CUSTOM_RIGHT}.plist" <<'PY'
import sys
raw = open(sys.argv[1], "r", encoding="utf-8").read()
idx = raw.find("<?xml")
if idx >= 0:
    open(sys.argv[2], "w", encoding="utf-8").write(raw[idx:])
PY
  rm -f "${BACKUP_DIR}/${CUSTOM_RIGHT}.raw"
else
  rm -f "${BACKUP_DIR}/${CUSTOM_RIGHT}.raw"
fi

if [[ -d "$INSTALL_BUNDLE" ]]; then
  cp -Rp "$INSTALL_BUNDLE" "${BACKUP_DIR}/AgentWorkbenchLockedUse.bundle"
fi
if [[ -f "$POLICY_PATH" ]]; then
  cp -p "$POLICY_PATH" "${BACKUP_DIR}/policy.plist"
fi

# Install plugin bundle atomically
echo "[install] installing bundle to ${INSTALL_BUNDLE}..."
mkdir -p "$PLUGINS_DIR"
rm -rf "$STAGE_BUNDLE"
cp -R "$BUILT_BUNDLE" "$STAGE_BUNDLE"
chown -R root:wheel "$STAGE_BUNDLE"
chmod -R go-w "$STAGE_BUNDLE"
chmod 0755 "$STAGE_BUNDLE" "${STAGE_BUNDLE}/Contents" "${STAGE_BUNDLE}/Contents/MacOS" "${STAGE_BUNDLE}/Contents/MacOS/AgentWorkbenchLockedUse"
chmod 0644 "${STAGE_BUNDLE}/Contents/Info.plist"
xattr -dr com.apple.quarantine "$STAGE_BUNDLE" 2>/dev/null || true
codesign --verify --deep --strict "$STAGE_BUNDLE"

INSTALLED_NEW_BUNDLE="1"
if [[ -e "$INSTALL_BUNDLE" ]]; then
  rm -rf "$INSTALL_BUNDLE"
fi
mv "$STAGE_BUNDLE" "$INSTALL_BUNDLE"

# Create console-user run/ directory (0700 so unprivileged local users cannot tamper with broker.sock)
if [[ -L "$RUN_DIR" ]]; then
  echo "[install] error: refusing symlink run directory: ${RUN_DIR}" >&2
  exit 1
fi
mkdir -p "$RUN_DIR"
chown "${CONSOLE_UID}:${CONSOLE_GID}" "$RUN_DIR"
chmod 0700 "$RUN_DIR"

# Write root:wheel 0644 policy.plist atomically
echo "[install] writing ${POLICY_PATH} (expectedUid=${CONSOLE_UID})..."
python3 - "$TMP_POLICY" "$SOCKET_PATH" "$CONSOLE_UID" "$CLIENT_REQ" <<'PY'
import plistlib, sys
out_path, sock_path, uid_str, req = sys.argv[1:5]
payload = {
    "socketPath": sock_path,
    "expectedUid": int(uid_str),
    "clientRequirement": req,
}
with open(out_path, "wb") as f:
    plistlib.dump(payload, f, fmt=plistlib.FMT_XML, sort_keys=True)
PY
chown root:wheel "$TMP_POLICY"
chmod 0644 "$TMP_POLICY"
WROTE_POLICY="1"
mv "$TMP_POLICY" "$POLICY_PATH"

# Write custom right definition
CUSTOM_PLIST="${BACKUP_DIR}/generated-${CUSTOM_RIGHT}.plist"
python3 - "$CUSTOM_PLIST" "$MECHANISM_SPEC" <<'PY'
import plistlib, sys
out_path, mech = sys.argv[1:3]
payload = {
    "class": "evaluate-mechanisms",
    "comment": "Agent Workbench Locked Use single-use ticket unlock mechanism.",
    "mechanisms": [mech],
    "shared": True,
    "tries": 1,
    "version": 1,
}
with open(out_path, "wb") as f:
    plistlib.dump(payload, f, fmt=plistlib.FMT_XML, sort_keys=True)
PY
echo "[install] writing authorizationdb right ${CUSTOM_RIGHT} (${MECHANISM_SPEC})..."
MODIFIED_CUSTOM_RIGHT="1"
security authorizationdb write "$CUSTOM_RIGHT" < "$CUSTOM_PLIST" >/dev/null

# Losslessly merge into system.login.screensaver while preserving all existing rules
MERGED_PLIST="${BACKUP_DIR}/merged-system.login.screensaver.plist"
python3 - "${BACKUP_DIR}/system.login.screensaver.plist" "$MERGED_PLIST" "$CUSTOM_RIGHT" "$NATIVE_FALLBACK" <<'PY'
import plistlib, sys
src_path, dst_path, custom_right, native_fallback = sys.argv[1:5]
with open(src_path, "rb") as f:
    doc = plistlib.load(f)
if not isinstance(doc, dict):
    raise SystemExit("system.login.screensaver plist is not a dict")
existing = doc.get("rule", [])
if not isinstance(existing, list):
    raise SystemExit("system.login.screensaver 'rule' is not an array")
# Keep all existing non-duplicate entries in original order, prepend custom right,
# and guarantee native fallback remains at the end.
merged = [custom_right]
for item in existing:
    s = str(item)
    if s == custom_right:
        continue
    if s == native_fallback:
        continue
    merged.append(s)
merged.append(native_fallback)
doc["class"] = "rule"
doc["k-of-n"] = 1
doc["rule"] = merged
with open(dst_path, "wb") as f:
    plistlib.dump(doc, f, fmt=plistlib.FMT_XML, sort_keys=True)
PY
echo "[install] merging ${CUSTOM_RIGHT} into ${SCREENSAVER_RIGHT}..."
MODIFIED_AUTHDB="1"
security authorizationdb write "$SCREENSAVER_RIGHT" < "$MERGED_PLIST" >/dev/null

# Post-install verification
echo "[install] verifying installation..."
VERIFY_SCREENSAVER="$(security authorizationdb read "$SCREENSAVER_RIGHT")"
VERIFY_CUSTOM="$(security authorizationdb read "$CUSTOM_RIGHT")"
python3 - "$VERIFY_SCREENSAVER" "$VERIFY_CUSTOM" "$CUSTOM_RIGHT" "$NATIVE_FALLBACK" "$MECHANISM_SPEC" <<'PY'
import plistlib, sys
ss_raw, cu_raw, custom_right, native_fallback, mech = sys.argv[1:6]
def load_xml(raw):
    idx = raw.find("<?xml")
    if idx < 0:
        raise SystemExit("missing XML header in authorizationdb readback")
    return plistlib.loads(raw[idx:].encode("utf-8"))

ss = load_xml(ss_raw)
cu = load_xml(cu_raw)
rules = [str(r) for r in ss.get("rule", [])]
if ss.get("class") != "rule" or ss.get("k-of-n") != 1:
    raise SystemExit(f"unexpected system.login.screensaver class/k-of-n: {ss.get('class')}/{ss.get('k-of-n')}")
if custom_right not in rules:
    raise SystemExit(f"missing {custom_right} in system.login.screensaver rules: {rules}")
if native_fallback not in rules:
    raise SystemExit(f"missing native fallback {native_fallback} in system.login.screensaver rules: {rules}")
if cu.get("class") != "evaluate-mechanisms" or cu.get("tries") != 1 or cu.get("shared") is not True:
    raise SystemExit(f"unexpected custom right metadata: {cu}")
if cu.get("mechanisms") != [mech]:
    raise SystemExit(f"unexpected custom right mechanisms: {cu.get('mechanisms')}")
print(f"[install] verified rules: {rules}")
PY

codesign --verify --deep --strict "$INSTALL_BUNDLE"
POL_MODE="$(stat -f '%u:%g:%Lp' "$POLICY_PATH")"
if [[ "$POL_MODE" != "0:0:644" ]]; then
  echo "[install] error: unexpected policy.plist ownership/mode: ${POL_MODE}" >&2
  exit 1
fi
BIN_ARCHS="$(lipo -archs "${INSTALL_BUNDLE}/Contents/MacOS/AgentWorkbenchLockedUse")"
if [[ "$BIN_ARCHS" != *"arm64"* || "$BIN_ARCHS" != *"x86_64"* ]]; then
  echo "[install] error: installed bundle is not universal: ${BIN_ARCHS}" >&2
  exit 1
fi

echo "[install] OK"
echo "  bundle      : ${INSTALL_BUNDLE} (${BIN_ARCHS})"
echo "  policy      : ${POLICY_PATH} (root:wheel 0644, expectedUid=${CONSOLE_UID})"
echo "  runDir      : ${RUN_DIR} (${CONSOLE_USER} 0700)"
echo "  mechanism   : ${MECHANISM_SPEC}"
echo "  requirement : ${CLIENT_REQ}"
echo "  backup      : ${BACKUP_DIR}"
echo "  rollback    : sudo bash macos/locked-use-plugin/uninstall.sh"
