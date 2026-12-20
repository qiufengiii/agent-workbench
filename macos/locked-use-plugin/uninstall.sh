#!/usr/bin/env bash
set -euo pipefail

SUPPORT_BASE="/Library/Application Support/AgentWorkbench/locked-use"
POLICY_PATH="${SUPPORT_BASE}/policy.plist"
RUN_DIR="${SUPPORT_BASE}/run"
BACKUP_ROOT="${SUPPORT_BASE}/backups"
INSTALL_BUNDLE="/Library/Security/SecurityAgentPlugins/AgentWorkbenchLockedUse.bundle"
CUSTOM_RIGHT="local.agent.workbench.locked-use.unlock"
SCREENSAVER_RIGHT="system.login.screensaver"
NATIVE_FALLBACK="use-login-window-ui"

RESTORE_APPLE_DEFAULT="0"
PURGE_BACKUPS="0"

usage() {
  cat <<'EOF'
Usage: sudo bash macos/locked-use-plugin/uninstall.sh [options]

One-click rollback for AgentWorkbenchLockedUse AuthorizationPlugin:
removes local.agent.workbench.locked-use.unlock from system.login.screensaver
(preserving other third-party rules unless --restore-apple-default is passed),
ensures use-login-window-ui remains intact, removes the custom right, uninstalls
the plugin bundle, and deletes policy.plist and the run/ socket directory.

Options:
  --restore-apple-default  Reset system.login.screensaver to pure Apple default
                           (k-of-n=1, rule=["use-login-window-ui"])
  --purge-backups          Also delete historical authorizationdb backups
  -h, --help               Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --restore-apple-default)
      RESTORE_APPLE_DEFAULT="1"
      shift
      ;;
    --purge-backups)
      PURGE_BACKUPS="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[uninstall] error: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[uninstall] error: macOS (Darwin) is required" >&2
  exit 1
fi
if [[ "${EUID}" -ne 0 ]]; then
  echo "[uninstall] error: must run as root (sudo bash macos/locked-use-plugin/uninstall.sh)" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

OUT_PLIST="${TMP_DIR}/system.login.screensaver.plist"
CURRENT_RAW="$(security authorizationdb read "$SCREENSAVER_RIGHT" 2>/dev/null || true)"

python3 - "$CURRENT_RAW" "$OUT_PLIST" "$CUSTOM_RIGHT" "$NATIVE_FALLBACK" "$RESTORE_APPLE_DEFAULT" <<'PY'
import plistlib, sys

raw, dst_path, custom_right, native_fallback, restore_default_flag = sys.argv[1:6]
restore_default = restore_default_flag == "1"

apple_default = {
    "class": "rule",
    "comment": "The owner or any administrator can unlock the screensaver, set rule to \"authenticate-session-owner-or-admin\" to enable SecurityAgent.",
    "k-of-n": 1,
    "rule": [native_fallback],
    "version": 1,
}

if restore_default:
    idx = raw.find("<?xml")
    if idx >= 0:
        try:
            old = plistlib.loads(raw[idx:].encode("utf-8"))
            old_rules = [str(r) for r in old.get("rule", [])]
            others = [r for r in old_rules if r not in (custom_right, native_fallback)]
            if others:
                print(f"[uninstall] warning: --restore-apple-default is removing other rules: {others}", file=sys.stderr)
        except Exception:
            pass
    doc = apple_default
else:
    idx = raw.find("<?xml")
    if idx < 0:
        print("[uninstall] warning: could not read current system.login.screensaver; restoring Apple default", file=sys.stderr)
        doc = apple_default
    else:
        try:
            doc = plistlib.loads(raw[idx:].encode("utf-8"))
            if not isinstance(doc, dict):
                raise ValueError("not a dict")
            existing = doc.get("rule", [])
            if not isinstance(existing, list):
                existing = []
            kept = [str(r) for r in existing if str(r) != custom_right]
            if native_fallback not in kept:
                kept.append(native_fallback)
            doc["class"] = "rule"
            doc["k-of-n"] = 1
            doc["rule"] = kept
        except Exception as exc:
            print(f"[uninstall] warning: failed to parse current rule ({exc}); restoring Apple default", file=sys.stderr)
            doc = apple_default

with open(dst_path, "wb") as f:
    plistlib.dump(doc, f, fmt=plistlib.FMT_XML, sort_keys=True)
PY

echo "[uninstall] updating ${SCREENSAVER_RIGHT}..."
security authorizationdb write "$SCREENSAVER_RIGHT" < "$OUT_PLIST" >/dev/null

echo "[uninstall] removing custom right ${CUSTOM_RIGHT} (if present)..."
security authorizationdb remove "$CUSTOM_RIGHT" >/dev/null 2>&1 || true

echo "[uninstall] removing bundle, policy, and socket directory..."
rm -rf "$INSTALL_BUNDLE"
rm -f "$POLICY_PATH"
rm -rf "$RUN_DIR"
if [[ "$PURGE_BACKUPS" == "1" ]]; then
  rm -rf "$BACKUP_ROOT"
fi
rmdir "$SUPPORT_BASE" 2>/dev/null || true

# Post-uninstall verification
VERIFY_RAW="$(security authorizationdb read "$SCREENSAVER_RIGHT")"
python3 - "$VERIFY_RAW" "$CUSTOM_RIGHT" "$NATIVE_FALLBACK" "$RESTORE_APPLE_DEFAULT" <<'PY'
import plistlib, sys
raw, custom_right, native_fallback, restore_default_flag = sys.argv[1:5]
idx = raw.find("<?xml")
if idx < 0:
    raise SystemExit("[uninstall] error: failed to verify system.login.screensaver after rollback")
doc = plistlib.loads(raw[idx:].encode("utf-8"))
rules = [str(r) for r in doc.get("rule", [])]
if doc.get("class") != "rule" or doc.get("k-of-n") != 1:
    raise SystemExit(f"[uninstall] error: unexpected class/k-of-n after rollback: {doc.get('class')}/{doc.get('k-of-n')}")
if custom_right in rules:
    raise SystemExit(f"[uninstall] error: {custom_right} still present in rules: {rules}")
if native_fallback not in rules:
    raise SystemExit(f"[uninstall] error: {native_fallback} missing after rollback: {rules}")
if restore_default_flag == "1" and rules != [native_fallback]:
    raise SystemExit(f"[uninstall] error: expected pure Apple default, got {rules}")
print(f"[uninstall] verified {rules}")
PY

if security authorizationdb read "$CUSTOM_RIGHT" >/dev/null 2>&1; then
  echo "[uninstall] error: custom right ${CUSTOM_RIGHT} still exists" >&2
  exit 1
fi
if [[ -e "$INSTALL_BUNDLE" ]]; then
  echo "[uninstall] error: bundle still exists at ${INSTALL_BUNDLE}" >&2
  exit 1
fi
if [[ -e "$POLICY_PATH" ]]; then
  echo "[uninstall] error: policy still exists at ${POLICY_PATH}" >&2
  exit 1
fi
if [[ -e "$RUN_DIR" ]]; then
  echo "[uninstall] error: run directory still exists at ${RUN_DIR}" >&2
  exit 1
fi

echo "[uninstall] OK: rollback complete."
if [[ -d "$BACKUP_ROOT" ]]; then
  echo "  backups kept : ${BACKUP_ROOT} (pass --purge-backups to delete)"
fi
