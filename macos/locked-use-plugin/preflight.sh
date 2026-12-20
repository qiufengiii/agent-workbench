#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

JSON_MODE="0"
STRICT_MODE="0"
BUILT_BUNDLE="${ROOT_DIR}/dist/locked-use/AgentWorkbenchLockedUse.bundle"

usage() {
  cat <<'EOF'
Usage: bash macos/locked-use-plugin/preflight.sh [options]

Strictly read-only preflight check for macOS Locked Use AuthorizationPlugin.
Never modifies /Library, authorizationdb, keychains, or running apps.

Options:
  --json            Output machine-readable JSON matching the frozen contract
  --bundle <path>   Override built bundle path to inspect
  --strict          Exit with status 2 when JSON "ok" is false
  -h, --help        Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --json)
      JSON_MODE="1"
      shift
      ;;
    --bundle)
      BUILT_BUNDLE="${2:-}"
      if [[ -z "$BUILT_BUNDLE" ]]; then
        echo "[preflight] error: missing value for --bundle" >&2
        exit 1
      fi
      shift 2
      ;;
    --strict)
      STRICT_MODE="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[preflight] error: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

RESULT_JSON="$(python3 - "$BUILT_BUNDLE" "$JSON_MODE" "${WORKBENCH_CODESIGN_IDENTITY:-AgentWorkbench Local CodeSign}" "${WORKBENCH_CODESIGN_KEYCHAIN:-}" <<'PY'
import ctypes
import json
import os
import platform
import plistlib
import pwd
import re
import stat
import subprocess
import sys

built_bundle_path = sys.argv[1]
codesign_target = sys.argv[3] or "AgentWorkbench Local CodeSign"
codesign_keychain = sys.argv[4] or ""

INSTALLED_BUNDLE_PATH = "/Library/Security/SecurityAgentPlugins/AgentWorkbenchLockedUse.bundle"
POLICY_PATH = "/Library/Application Support/AgentWorkbench/locked-use/policy.plist"
CUSTOM_RIGHT = "local.agent.workbench.locked-use.unlock"
SCREENSAVER_RIGHT = "system.login.screensaver"
NATIVE_FALLBACK = "use-login-window-ui"
EXECUTABLE_NAME = "AgentWorkbenchLockedUse"

INSTALL_COMMAND = "sudo bash macos/locked-use-plugin/install.sh --confirm-system-install"
ROLLBACK_COMMAND = "sudo bash macos/locked-use-plugin/uninstall.sh"

warnings = []


def run_cmd(args, timeout=5):
    try:
        proc = subprocess.run(
            args,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
            check=False,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except Exception as exc:
        return 127, b"", str(exc).encode("utf-8", "replace")


def resolve_user_home():
    sudo_user = os.environ.get("SUDO_USER", "").strip()
    if os.geteuid() == 0 and sudo_user and sudo_user != "root":
        try:
            return pwd.getpwnam(sudo_user).pw_dir
        except KeyError:
            pass
    return os.path.expanduser("~")


def inspect_bundle(bundle_path, check_symbol=False, check_owner_root=False):
    exists = os.path.isdir(bundle_path) and not os.path.islink(bundle_path)
    binary_path = os.path.join(bundle_path, "Contents", "MacOS", EXECUTABLE_NAME)
    archs = []
    universal = False
    symbol_exported = False
    codesign_valid = False
    designated_req = None
    owner_root = False

    if exists:
        if check_owner_root:
            try:
                st = os.lstat(bundle_path)
                bin_st = os.lstat(binary_path) if os.path.exists(binary_path) else None
                owner_root = (
                    st.st_uid == 0
                    and (st.st_mode & 0o022) == 0
                    and bin_st is not None
                    and bin_st.st_uid == 0
                    and (bin_st.st_mode & 0o022) == 0
                )
            except OSError:
                owner_root = False

        if os.path.isfile(binary_path):
            rc, out, _ = run_cmd(["lipo", "-archs", binary_path])
            if rc == 0:
                archs = [a for a in out.decode("utf-8", "replace").strip().split() if a]
                universal = ("arm64" in archs and "x86_64" in archs)

            if check_symbol and archs:
                ok_all = True
                for a in ("arm64", "x86_64"):
                    if a not in archs:
                        ok_all = False
                        break
                    rc_nm, out_nm, _ = run_cmd(["nm", "-arch", a, "-gU", binary_path])
                    if rc_nm != 0 or not re.search(
                        r"\s_AuthorizationPluginCreate$",
                        out_nm.decode("utf-8", "replace"),
                        re.MULTILINE,
                    ):
                        ok_all = False
                        break
                symbol_exported = ok_all

        rc_cs, _, _ = run_cmd(["codesign", "--verify", "--deep", "--strict", bundle_path])
        codesign_valid = (rc_cs == 0)

        if check_symbol:
            rc_dr, out_dr, err_dr = run_cmd(["codesign", "-d", "-r-", bundle_path])
            combined = (out_dr + b"\n" + err_dr).decode("utf-8", "replace")
            for line in combined.splitlines():
                if "designated =>" in line:
                    designated_req = line.strip()
                    break

    return {
        "exists": exists,
        "path": bundle_path,
        "ownerRoot": owner_root,
        "universal": universal,
        "archs": archs,
        "symbolExported": symbol_exported,
        "codesignValid": codesign_valid,
        "designatedRequirement": designated_req,
    }


def inspect_policy():
    exists = os.path.lexists(POLICY_PATH)
    owner_root = False
    socket_path = None
    if exists:
        try:
            st = os.lstat(POLICY_PATH)
            owner_root = (
                stat.S_ISREG(st.st_mode)
                and st.st_uid == 0
                and (st.st_mode & 0o022) == 0
            )
            if stat.S_ISREG(st.st_mode):
                with open(POLICY_PATH, "rb") as f:
                    data = plistlib.load(f)
                if isinstance(data, dict):
                    sp = data.get("socketPath")
                    if isinstance(sp, str) and sp:
                        socket_path = sp
        except Exception as exc:
            warnings.append(f"Failed to read policy.plist: {exc}")
    return {
        "exists": exists,
        "path": POLICY_PATH,
        "ownerRoot": owner_root,
        "socketPath": socket_path,
    }


def read_authdb_plist(right_name):
    rc, out, _ = run_cmd(["security", "authorizationdb", "read", right_name])
    if rc != 0:
        return None
    text = out.decode("utf-8", "replace")
    start = text.find("<?xml")
    if start < 0:
        return None
    try:
        data = plistlib.loads(text[start:].encode("utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def inspect_keychain_locked():
    home = resolve_user_home()
    candidates = [
        os.path.join(home, "Library", "Keychains", "login.keychain-db"),
        os.path.join(home, "Library", "Keychains", "login.keychain"),
    ]
    kc_path = next((p for p in candidates if os.path.isfile(p)), None)
    if not kc_path:
        return None
    try:
        sec = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
        sec.SecKeychainOpen.argtypes = [ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p)]
        sec.SecKeychainOpen.restype = ctypes.c_int32
        sec.SecKeychainGetStatus.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
        sec.SecKeychainGetStatus.restype = ctypes.c_int32

        cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        cf.CFRelease.argtypes = [ctypes.c_void_p]
        cf.CFRelease.restype = None

        ref = ctypes.c_void_p()
        if sec.SecKeychainOpen(kc_path.encode("utf-8"), ctypes.byref(ref)) != 0 or not ref.value:
            return None
        try:
            status = ctypes.c_uint32(0)
            if sec.SecKeychainGetStatus(ref, ctypes.byref(status)) != 0:
                return None
            # kSecUnlockStateStatus == 0x00000001
            return (status.value & 0x1) == 0
        finally:
            cf.CFRelease(ref)
    except Exception:
        return None


def inspect_screen_locked():
    rc, out, _ = run_cmd(["ioreg", "-n", "Root", "-d1", "-a"])
    if rc != 0:
        return None
    try:
        data = plistlib.loads(out)
        users = data.get("IOConsoleUsers")
        if isinstance(users, list) and users:
            for u in users:
                if isinstance(u, dict) and u.get("kCGSSessionOnConsoleKey"):
                    locked = u.get("CGSSessionScreenIsLocked")
                    return bool(locked) if locked is not None else False
            locked = users[0].get("CGSSessionScreenIsLocked")
            return bool(locked) if locked is not None else False
    except Exception:
        return None
    return None


def inspect_clamshell_closed():
    rc, out, _ = run_cmd(["ioreg", "-r", "-k", "AppleClamshellState", "-d", "4"])
    if rc != 0:
        return None
    text = out.decode("utf-8", "replace")
    m = re.search(r'"AppleClamshellState"\s*=\s*(Yes|No)', text)
    if not m:
        return None
    return m.group(1) == "Yes"


def inspect_sip_enabled():
    rc, out, err = run_cmd(["csrutil", "status"])
    text = (out + err).decode("utf-8", "replace").lower()
    if "status: enabled" in text:
        return True
    if "status: disabled" in text:
        return False
    return None


def inspect_codesign_identity():
    if codesign_target == "-":
        return None, False
    home = resolve_user_home()
    keychains = []
    if codesign_keychain:
        keychains.append(codesign_keychain)
    else:
        dedicated = os.path.join(home, "Library", "Keychains", "agent-workbench-codesign.keychain-db")
        if os.path.isfile(dedicated):
            keychains.append(dedicated)
        keychains.append("")  # default search list

    target_upper = codesign_target.upper()
    re_valid = re.compile(r'^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.*)"\s*$')
    re_any = re.compile(r'^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.*)"(?:\s+\(([^)]+)\))?\s*$')

    found_untrusted = None
    for kc in keychains:
        args_v = ["security", "find-identity", "-v", "-p", "codesigning"]
        if kc:
            args_v.append(kc)
        rc, out, _ = run_cmd(args_v)
        if rc == 0:
            for line in out.decode("utf-8", "replace").splitlines():
                m = re_valid.match(line)
                if m:
                    h, cn = m.group(1).upper(), m.group(2)
                    if cn == codesign_target or h == target_upper:
                        return cn, True

        args_a = ["security", "find-identity", "-p", "codesigning"]
        if kc:
            args_a.append(kc)
        rc, out, _ = run_cmd(args_a)
        if rc == 0:
            for line in out.decode("utf-8", "replace").splitlines():
                if "Valid identities only" in line:
                    break
                m = re_any.match(line)
                if m:
                    h, cn, reason = m.group(1).upper(), m.group(2), (m.group(3) or "")
                    if cn == codesign_target or h == target_upper:
                        if not reason or reason == "CSSMERR_TP_NOT_TRUSTED":
                            found_untrusted = cn
                            break

    if found_untrusted:
        return found_untrusted, False
    return None, False


plat = platform.system().lower()
os_version = ""
if plat == "darwin":
    rc, out, _ = run_cmd(["sw_vers", "-productVersion"])
    os_version = out.decode("utf-8", "replace").strip() if rc == 0 else platform.mac_ver()[0]
else:
    os_version = platform.release()
arch = platform.machine()

built_full = inspect_bundle(built_bundle_path, check_symbol=True, check_owner_root=False)
built_bundle = {
    "exists": built_full["exists"],
    "path": built_full["path"],
    "universal": built_full["universal"],
    "archs": built_full["archs"],
    "symbolExported": built_full["symbolExported"],
    "codesignValid": built_full["codesignValid"],
    "designatedRequirement": built_full["designatedRequirement"],
}

installed_full = inspect_bundle(INSTALLED_BUNDLE_PATH, check_symbol=False, check_owner_root=True)
installed_bundle = {
    "exists": installed_full["exists"],
    "path": installed_full["path"],
    "ownerRoot": installed_full["ownerRoot"],
    "universal": installed_full["universal"],
    "codesignValid": installed_full["codesignValid"],
}

policy = inspect_policy()

custom_right_data = read_authdb_plist(CUSTOM_RIGHT) if plat == "darwin" else None
screensaver_data = read_authdb_plist(SCREENSAVER_RIGHT) if plat == "darwin" else None

existing_rules = []
k_of_n = None
if isinstance(screensaver_data, dict):
    rules = screensaver_data.get("rule")
    if isinstance(rules, list):
        existing_rules = [str(r) for r in rules]
    kn = screensaver_data.get("k-of-n")
    if isinstance(kn, int) and not isinstance(kn, bool):
        k_of_n = kn

screensaver_has_custom = CUSTOM_RIGHT in existing_rules
screensaver_has_fallback = NATIVE_FALLBACK in existing_rules

sip_enabled = inspect_sip_enabled() if plat == "darwin" else None
screen_locked = inspect_screen_locked() if plat == "darwin" else None
keychain_locked = inspect_keychain_locked() if plat == "darwin" else None
clamshell_closed = inspect_clamshell_closed() if plat == "darwin" else None
cs_identity, cs_trusted = inspect_codesign_identity() if plat == "darwin" else (None, False)

installed_valid = (
    installed_bundle["exists"]
    and installed_bundle["ownerRoot"]
    and installed_bundle["universal"]
    and installed_bundle["codesignValid"]
)
policy_valid = (
    policy["exists"]
    and policy["ownerRoot"]
    and bool(policy["socketPath"])
)
built_valid = (
    built_bundle["exists"]
    and built_bundle["universal"]
    and built_bundle["symbolExported"]
    and built_bundle["codesignValid"]
)

if plat != "darwin":
    warnings.append("Locked Use AuthorizationPlugin requires macOS (Darwin).")
if not built_bundle["exists"]:
    if installed_valid and policy_valid:
        warnings.append(f"Built plugin bundle not found at {built_bundle_path}; validating installed system plugin instead.")
    else:
        warnings.append(f"Built plugin bundle not found at {built_bundle_path}; run build-plugin.sh first.")
elif not built_bundle["universal"]:
    warnings.append("Built plugin bundle is not Universal (arm64 + x86_64).")
if built_bundle["exists"] and not built_bundle["symbolExported"]:
    warnings.append("Built plugin bundle does not export _AuthorizationPluginCreate on both architectures.")
if built_bundle["exists"] and not built_bundle["codesignValid"]:
    warnings.append("Built plugin bundle failed strict codesign verification.")
if not screensaver_has_fallback:
    warnings.append(f"{SCREENSAVER_RIGHT} is missing native fallback '{NATIVE_FALLBACK}'.")
if installed_bundle["exists"] and not installed_bundle["ownerRoot"]:
    warnings.append("Installed plugin bundle is not root-owned or has group/other write bits.")
if installed_bundle["exists"] and not installed_bundle["universal"]:
    warnings.append("Installed plugin bundle is not Universal (arm64 + x86_64).")
if installed_bundle["exists"] and not installed_bundle["codesignValid"]:
    warnings.append("Installed plugin bundle failed strict codesign verification.")
if installed_bundle["exists"] and not built_bundle["exists"] and not policy_valid:
    warnings.append("Policy plist is missing, not root-owned, or missing socketPath.")
if not installed_bundle["exists"]:
    warnings.append("System plugin is not installed yet (read-only preflight passed).")
if not cs_identity:
    warnings.append("Persistent codesign identity 'AgentWorkbench Local CodeSign' not found; ad-hoc signing changes cdhash on every rebuild.")
elif not cs_trusted:
    warnings.append("Codesign identity exists without codeSign trustRoot (CSSMERR_TP_NOT_TRUSTED); certificate-leaf Designated Requirement still validates via SecCodeCheckValidityWithErrors on macOS 26.4.1.")
if keychain_locked is True:
    warnings.append("login.keychain-db is currently locked; GUI apps unlocked via AuthorizationPlugin may still prompt for keychain password.")
if clamshell_closed is True:
    warnings.append("Mac lid (clamshell) is closed; attach an external display or virtual display to keep GUI rendering active.")

installed_ok = (not installed_bundle["exists"]) or (
    installed_bundle["ownerRoot"] and installed_bundle["codesignValid"]
)
bundle_ok = built_valid if built_bundle["exists"] else (installed_valid and policy_valid)

ok = (
    plat == "darwin"
    and bundle_ok
    and screensaver_has_fallback
    and installed_ok
)

payload = {
    "ok": ok,
    "platform": plat,
    "osVersion": os_version,
    "arch": arch,
    "builtBundle": built_bundle,
    "installedBundle": installed_bundle,
    "policy": policy,
    "authorizationDb": {
        "customRightExists": custom_right_data is not None,
        "screensaverHasCustomRight": screensaver_has_custom,
        "screensaverHasNativeFallback": screensaver_has_fallback,
        "kOfN": k_of_n,
        "existingRules": existing_rules,
    },
    "environment": {
        "sipEnabled": sip_enabled,
        "screenLocked": screen_locked,
        "keychainLocked": keychain_locked,
        "clamshellClosed": clamshell_closed,
        "codesignIdentity": cs_identity,
        "codesignIdentityTrusted": cs_trusted,
    },
    "warnings": warnings,
    "installCommand": INSTALL_COMMAND,
    "rollbackCommand": ROLLBACK_COMMAND,
}

print(json.dumps(payload, indent=2, ensure_ascii=False))
PY
)"

if [[ "$JSON_MODE" == "1" ]]; then
  printf '%s\n' "$RESULT_JSON"
else
  python3 - "$RESULT_JSON" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
print(f"[preflight] ok={d['ok']} platform={d['platform']} os={d['osVersion']} arch={d['arch']}")
bb = d["builtBundle"]
ib = d["installedBundle"]
pol = d["policy"]
adb = d["authorizationDb"]
env = d["environment"]
print(f"  builtBundle    : exists={bb['exists']} universal={bb['universal']} archs={bb['archs']} sym={bb['symbolExported']} sign={bb['codesignValid']}")
print(f"  installedBundle: exists={ib['exists']} ownerRoot={ib['ownerRoot']} universal={ib['universal']} sign={ib['codesignValid']}")
print(f"  policy         : exists={pol['exists']} ownerRoot={pol['ownerRoot']} socketPath={pol['socketPath']}")
print(f"  authorizationDb: customRight={adb['customRightExists']} hasCustom={adb['screensaverHasCustomRight']} hasFallback={adb['screensaverHasNativeFallback']} k-of-n={adb['kOfN']} rules={adb['existingRules']}")
print(f"  environment    : sip={env['sipEnabled']} screenLocked={env['screenLocked']} keychainLocked={env['keychainLocked']} clamshellClosed={env['clamshellClosed']} cert={env['codesignIdentity']} trusted={env['codesignIdentityTrusted']}")
for w in d["warnings"]:
    print(f"  warn           : {w}")
print(f"  installCommand : {d['installCommand']}")
print(f"  rollbackCommand: {d['rollbackCommand']}")
PY
fi

if [[ "$STRICT_MODE" == "1" ]]; then
  IS_OK="$(python3 -c 'import json,sys; print("1" if json.loads(sys.argv[1])["ok"] else "0")' "$RESULT_JSON")"
  if [[ "$IS_OK" != "1" ]]; then
    exit 2
  fi
fi
