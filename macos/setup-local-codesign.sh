#!/usr/bin/env bash
set -euo pipefail
umask 077

DEFAULT_CERT_NAME="AgentWorkbench Local CodeSign"
DEFAULT_KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
if [[ ! -f "$DEFAULT_KEYCHAIN" && -f "$HOME/Library/Keychains/login.keychain" ]]; then
  DEFAULT_KEYCHAIN="$HOME/Library/Keychains/login.keychain"
fi
DEFAULT_DAYS="3650"

CERT_NAME=""
if [[ -n "${WORKBENCH_CODESIGN_IDENTITY:-}" && "${WORKBENCH_CODESIGN_IDENTITY}" != "-" ]]; then
  CERT_NAME="${WORKBENCH_CODESIGN_IDENTITY}"
else
  CERT_NAME="$DEFAULT_CERT_NAME"
fi

KEYCHAIN="${WORKBENCH_CODESIGN_KEYCHAIN:-$DEFAULT_KEYCHAIN}"
KEYCHAIN_PASSWORD="${WORKBENCH_CODESIGN_KEYCHAIN_PASSWORD:-}"
DAYS="$DEFAULT_DAYS"
CHECK_ONLY="0"
REQUIRE_TRUST="0"
NO_TRUST="0"
FORCE="0"

usage() {
  cat <<'EOF'
Usage: bash macos/setup-local-codesign.sh [options]

Create or verify a persistent local self-signed macOS Code Signing certificate
so rebuilding AgentWorkbench.app keeps a stable Designated Requirement and
preserves macOS TCC permissions (App Management, Microphone, Local Network, etc.).

Options:
  --name <CN>                 Certificate Common Name
                              (default: $WORKBENCH_CODESIGN_IDENTITY or
                              "AgentWorkbench Local CodeSign")
  --keychain <path>           Target macOS keychain path
                              (default: $WORKBENCH_CODESIGN_KEYCHAIN or
                              ~/Library/Keychains/login.keychain-db)
  --keychain-password <pass>  Optional password for isolated/temp keychains to
                              configure non-interactive codesign partition ACL
                              (also reads $WORKBENCH_CODESIGN_KEYCHAIN_PASSWORD)
  --days <days>               Certificate validity in days (default: 3650)
  --check                     Read-only check whether a usable code signing
                              identity exists in the target keychain
  --require-trust             With --check, exit 2 if identity exists but lacks
                              codeSign trustRoot
  --no-trust                  Skip `security add-trusted-cert` (for isolated
                              tests or non-GUI environments)
  --force                     Delete existing certificate(s) with the same CN in
                              the target keychain and recreate a new one
  -h, --help                  Show this help
EOF
}

require_value() {
  local flag="$1"
  local val="${2:-}"
  if [[ -z "$val" ]]; then
    echo "[codesign] error: missing value for ${flag}" >&2
    usage >&2
    exit 1
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name)
      require_value "$1" "${2:-}"
      CERT_NAME="$2"
      shift 2
      ;;
    --keychain)
      require_value "$1" "${2:-}"
      KEYCHAIN="$2"
      shift 2
      ;;
    --keychain-password)
      require_value "$1" "${2:-}"
      KEYCHAIN_PASSWORD="$2"
      shift 2
      ;;
    --days)
      require_value "$1" "${2:-}"
      DAYS="$2"
      shift 2
      ;;
    --check)
      CHECK_ONLY="1"
      shift
      ;;
    --require-trust)
      REQUIRE_TRUST="1"
      shift
      ;;
    --no-trust)
      NO_TRUST="1"
      shift
      ;;
    --force)
      FORCE="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[codesign] error: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[codesign] error: this script only supports macOS (Darwin)" >&2
  exit 1
fi

for cmd in openssl security; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "[codesign] error: required command not found: $cmd" >&2
    exit 1
  fi
done

if [[ -z "$CERT_NAME" || "$CERT_NAME" == "-" ]]; then
  echo "[codesign] error: invalid certificate Common Name: '${CERT_NAME}'" >&2
  exit 1
fi
if [[ "$CERT_NAME" == *$'\n'* || "$CERT_NAME" == *$'\r'* || "$CERT_NAME" == *'"'* ]]; then
  echo "[codesign] error: certificate Common Name must not contain quotes or newlines" >&2
  exit 1
fi
if ! [[ "$DAYS" =~ ^[0-9]+$ ]] || [[ "$DAYS" -le 0 ]]; then
  echo "[codesign] error: --days must be a positive integer (got: '${DAYS}')" >&2
  exit 1
fi

# Resolve identity in target keychain:
# Sets FOUND_STATUS (trusted|untrusted|invalid|missing), FOUND_HASH, FOUND_CN, FOUND_REASON
FOUND_STATUS="missing"
FOUND_HASH=""
FOUND_CN=""
FOUND_REASON=""

lookup_identity() {
  local target="$1"
  local kc="$2"
  local target_upper
  target_upper="$(printf '%s' "$target" | tr '[:lower:]' '[:upper:]')"

  FOUND_STATUS="missing"
  FOUND_HASH=""
  FOUND_CN=""
  FOUND_REASON=""

  if [[ ! -f "$kc" ]]; then
    return 0
  fi

  local line hash cn reason hash_upper
  local re_valid='^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-Fa-f]{40})[[:space:]]+"(.*)"[[:space:]]*$'
  local re_any='^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-Fa-f]{40})[[:space:]]+"(.*)"([[:space:]]+\(([^)]+)\))?[[:space:]]*$'

  # 1. Strictly valid & trusted codesigning identities (-v)
  while IFS= read -r line; do
    if [[ "$line" =~ $re_valid ]]; then
      hash="${BASH_REMATCH[1]}"
      cn="${BASH_REMATCH[2]}"
      hash_upper="$(printf '%s' "$hash" | tr '[:lower:]' '[:upper:]')"
      if [[ "$cn" == "$target" || "$hash_upper" == "$target_upper" ]]; then
        FOUND_STATUS="trusted"
        FOUND_HASH="$hash_upper"
        FOUND_CN="$cn"
        FOUND_REASON=""
        return 0
      fi
    fi
  done < <(security find-identity -v -p codesigning "$kc" 2>/dev/null || true)

  # 2. Matching codesigning identities (distinguish CSSMERR_TP_NOT_TRUSTED from expired/revoked)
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
          FOUND_STATUS="untrusted"
          FOUND_HASH="$hash_upper"
          FOUND_CN="$cn"
          FOUND_REASON="${reason:-CSSMERR_TP_NOT_TRUSTED}"
          return 0
        elif [[ "$FOUND_STATUS" == "missing" ]]; then
          FOUND_STATUS="invalid"
          FOUND_HASH="$hash_upper"
          FOUND_CN="$cn"
          FOUND_REASON="$reason"
        fi
      fi
    fi
  done < <(security find-identity -p codesigning "$kc" 2>/dev/null || true)
}

# Remove all certificates/identities in target keychain whose exact label/CN matches $1
delete_exact_certificates() {
  local target="$1"
  local kc="$2"
  local current_hash=""
  local matched_hashes=()
  local line hash cn hash_upper existing already
  local re_any='^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-Fa-f]{40})[[:space:]]+"(.*)"([[:space:]]+\(([^)]+)\))?[[:space:]]*$'

  add_unique_hash() {
    local candidate="$1"
    local item
    if [[ "${#matched_hashes[@]}" -gt 0 ]]; then
      for item in "${matched_hashes[@]}"; do
        if [[ "$item" == "$candidate" ]]; then
          return 0
        fi
      done
    fi
    matched_hashes+=("$candidate")
  }

  while IFS= read -r line; do
    if [[ "$line" == *"Valid identities only"* ]]; then
      break
    fi
    if [[ "$line" =~ $re_any ]]; then
      hash="${BASH_REMATCH[1]}"
      cn="${BASH_REMATCH[2]}"
      if [[ "$cn" == "$target" ]]; then
        hash_upper="$(printf '%s' "$hash" | tr '[:lower:]' '[:upper:]')"
        add_unique_hash "$hash_upper"
      fi
    fi
  done < <(security find-identity -p codesigning "$kc" 2>/dev/null || true)

  while IFS= read -r line; do
    if [[ "$line" =~ ^SHA-1[[:space:]]hash:[[:space:]]*([0-9A-Fa-f]{40}) ]]; then
      current_hash="$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:lower:]' '[:upper:]')"
    elif [[ -n "$current_hash" && "$line" == *"\"labl\"<blob>=\"${target}\""* ]]; then
      add_unique_hash "$current_hash"
      current_hash=""
    fi
  done < <(security find-certificate -a -c "$target" -Z "$kc" 2>/dev/null || true)

  if [[ "${#matched_hashes[@]}" -gt 0 ]]; then
    local h
    for h in "${matched_hashes[@]}"; do
      echo "[codesign] removing existing identity/certificate ${h} (\"${target}\") from ${kc}"
      if ! security delete-identity -Z "$h" "$kc" >/dev/null 2>&1; then
        security delete-certificate -Z "$h" "$kc" >/dev/null 2>&1 || true
      fi
    done
  fi
}

# Export exact PEM certificate matching SHA-1 hash from keychain
export_cert_pem_by_sha1() {
  local target="$1"
  local target_hash="$2"
  local kc="$3"
  local out_pem="$4"
  local current_hash=""
  local capturing="0"
  local found="0"
  local line

  : > "$out_pem"
  while IFS= read -r line; do
    if [[ "$line" =~ ^SHA-1[[:space:]]hash:[[:space:]]*([0-9A-Fa-f]{40}) ]]; then
      current_hash="$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:lower:]' '[:upper:]')"
      capturing="0"
      continue
    fi
    if [[ "$current_hash" == "$target_hash" && "$line" == "-----BEGIN CERTIFICATE-----" ]]; then
      capturing="1"
      found="1"
    fi
    if [[ "$capturing" == "1" ]]; then
      printf '%s\n' "$line" >> "$out_pem"
      if [[ "$line" == "-----END CERTIFICATE-----" ]]; then
        return 0
      fi
    fi
  done < <(security find-certificate -a -c "$target" -Z -p "$kc" 2>/dev/null || true)

  [[ "$found" == "1" ]]
}

print_next_steps() {
  cat <<'EOF'

[codesign] Next steps to keep macOS TCC permissions across rebuilds:
  1. Run `npm run release` once so ~/Applications/AgentWorkbench.app is signed
     with this persistent local certificate.
     (On the very first sign, if macOS asks whether `codesign` may use the key,
     click "Always Allow" so subsequent builds sign silently.)
  2. Open macOS System Settings -> Privacy & Security -> App Management
     (系统设置 -> 隐私与安全性 -> App 管理), and toggle Agent Workbench off
     and back on once (or approve the permission prompt once).
  3. Future `npm run release` builds will keep the same certificate-pinned
     Designated Requirement without triggering repeated TCC prompts.
EOF
}

if [[ "$CHECK_ONLY" == "1" ]]; then
  if [[ ! -f "$KEYCHAIN" ]]; then
    echo "[codesign] status: missing (keychain not found: ${KEYCHAIN})"
    exit 1
  fi
  lookup_identity "$CERT_NAME" "$KEYCHAIN"
  case "$FOUND_STATUS" in
    trusted)
      echo "[codesign] status: trusted"
      echo "  name     : ${FOUND_CN}"
      echo "  sha1     : ${FOUND_HASH}"
      echo "  keychain : ${KEYCHAIN}"
      exit 0
      ;;
    untrusted)
      echo "[codesign] status: untrusted (${FOUND_REASON}; usable for codesign, codeSign trustRoot not set)"
      echo "  name     : ${FOUND_CN}"
      echo "  sha1     : ${FOUND_HASH}"
      echo "  keychain : ${KEYCHAIN}"
      echo "  hint     : Run 'npm run setup:codesign' in an interactive terminal to set codeSign trustRoot."
      if [[ "$REQUIRE_TRUST" == "1" ]]; then
        exit 2
      fi
      exit 0
      ;;
    invalid)
      echo "[codesign] status: invalid (${FOUND_REASON})"
      echo "  name     : ${FOUND_CN}"
      echo "  sha1     : ${FOUND_HASH}"
      echo "  keychain : ${KEYCHAIN}"
      echo "  hint     : Run 'npm run setup:codesign -- --force' to recreate a valid certificate."
      exit 1
      ;;
    *)
      echo "[codesign] status: missing"
      echo "  name     : ${CERT_NAME}"
      echo "  keychain : ${KEYCHAIN}"
      echo "  hint     : Run 'npm run setup:codesign' to create a persistent local code signing certificate."
      exit 1
      ;;
  esac
fi

if [[ ! -f "$KEYCHAIN" ]]; then
  echo "[codesign] error: target keychain does not exist: ${KEYCHAIN}" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/workbench-codesign.XXXXXX")"
chmod 700 "$WORK_DIR"
cleanup() {
  rm -rf "${WORK_DIR:-}"
}
trap cleanup EXIT INT TERM

lookup_identity "$CERT_NAME" "$KEYCHAIN"

if [[ "$FORCE" == "1" ]]; then
  delete_exact_certificates "$CERT_NAME" "$KEYCHAIN"
  FOUND_STATUS="missing"
elif [[ "$FOUND_STATUS" == "trusted" ]]; then
  echo "[codesign] already installed and trusted:"
  echo "  name     : ${FOUND_CN}"
  echo "  sha1     : ${FOUND_HASH}"
  echo "  keychain : ${KEYCHAIN}"
  echo "  hint     : Use --force to regenerate a new certificate (requires re-granting macOS TCC once)."
  print_next_steps
  exit 0
elif [[ "$FOUND_STATUS" == "untrusted" ]]; then
  if [[ -n "$KEYCHAIN_PASSWORD" ]]; then
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASSWORD" "$KEYCHAIN" >/dev/null
  fi
  if [[ "$NO_TRUST" == "1" ]]; then
    echo "[codesign] already installed (trustRoot skipped via --no-trust):"
    echo "  name     : ${FOUND_CN}"
    echo "  sha1     : ${FOUND_HASH}"
    echo "  keychain : ${KEYCHAIN}"
    print_next_steps
    exit 0
  fi
  EXISTING_PEM="${WORK_DIR}/existing-cert.pem"
  if export_cert_pem_by_sha1 "$CERT_NAME" "$FOUND_HASH" "$KEYCHAIN" "$EXISTING_PEM"; then
    echo "[codesign] existing certificate found without trustRoot; setting codeSign trustRoot (macOS may prompt for Touch ID / password)..."
    security add-trusted-cert -p codeSign -r trustRoot -k "$KEYCHAIN" "$EXISTING_PEM"
    lookup_identity "$CERT_NAME" "$KEYCHAIN"
    echo "[codesign] OK: status=${FOUND_STATUS} name=\"${FOUND_CN}\" sha1=${FOUND_HASH}"
    print_next_steps
    exit 0
  fi
  echo "[codesign] error: existing untrusted identity ${FOUND_HASH} could not be exported; re-run with --force" >&2
  exit 1
elif [[ "$FOUND_STATUS" == "invalid" ]]; then
  echo "[codesign] error: existing certificate \"${FOUND_CN}\" (${FOUND_HASH}) is invalid (${FOUND_REASON}); re-run with --force to replace it" >&2
  exit 1
fi

OPENSSL_CNF="${WORK_DIR}/codesign.cnf"
KEY_PEM="${WORK_DIR}/codesign.key.pem"
CERT_PEM="${WORK_DIR}/codesign.cert.pem"
P12_FILE="${WORK_DIR}/codesign.p12"
P12_PASS_FILE="${WORK_DIR}/p12.pass"
OPENSSL_ERR="${WORK_DIR}/openssl.err"

cat > "$OPENSSL_CNF" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3_codesign
prompt = no

[dn]
CN = ${CERT_NAME}

[v3_codesign]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
subjectKeyIdentifier = hash
EOF

echo "[codesign] generating self-signed ${DAYS}-day Code Signing certificate: \"${CERT_NAME}\""
if ! openssl req -x509 -newkey rsa:2048 -sha256 -nodes \
  -keyout "$KEY_PEM" \
  -out "$CERT_PEM" \
  -days "$DAYS" \
  -config "$OPENSSL_CNF" 2>"$OPENSSL_ERR"; then
  cat "$OPENSSL_ERR" >&2
  echo "[codesign] error: failed to generate self-signed certificate" >&2
  exit 1
fi

CERT_SHA1="$(openssl x509 -in "$CERT_PEM" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' | tr '[:lower:]' '[:upper:]')"

P12_PASS="$(openssl rand -hex 24)"
printf '%s' "$P12_PASS" > "$P12_PASS_FILE"

# Export PKCS#12 with PBE-SHA1-3DES + SHA1 MAC for compatibility across OpenSSL 3.x,
# macOS LibreSSL, and macOS `security import` (OpenSSL 3 default AES-256/SHA-256 fails import).
if ! openssl pkcs12 -export \
  -name "$CERT_NAME" \
  -certpbe PBE-SHA1-3DES \
  -keypbe PBE-SHA1-3DES \
  -macalg sha1 \
  -inkey "$KEY_PEM" \
  -in "$CERT_PEM" \
  -passout "file:${P12_PASS_FILE}" \
  -out "$P12_FILE" 2>"$OPENSSL_ERR"; then
  if ! openssl pkcs12 -export -legacy \
    -name "$CERT_NAME" \
    -inkey "$KEY_PEM" \
    -in "$CERT_PEM" \
    -passout "file:${P12_PASS_FILE}" \
    -out "$P12_FILE" 2>"$OPENSSL_ERR"; then
    cat "$OPENSSL_ERR" >&2
    echo "[codesign] error: failed to package PKCS#12 bundle" >&2
    exit 1
  fi
fi

echo "[codesign] importing identity into keychain: ${KEYCHAIN}"
security import "$P12_FILE" \
  -k "$KEYCHAIN" \
  -f pkcs12 \
  -P "$P12_PASS" \
  -T /usr/bin/codesign \
  -T /usr/bin/security >/dev/null

if [[ -n "$KEYCHAIN_PASSWORD" ]]; then
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASSWORD" "$KEYCHAIN" >/dev/null
fi

if [[ "$NO_TRUST" == "1" ]]; then
  echo "[codesign] skipping codeSign trustRoot (--no-trust)"
else
  echo "[codesign] setting codeSign trustRoot in ${KEYCHAIN} (macOS may prompt for Touch ID / password)..."
  security add-trusted-cert -p codeSign -r trustRoot -k "$KEYCHAIN" "$CERT_PEM"
fi

lookup_identity "$CERT_NAME" "$KEYCHAIN"
if [[ "$FOUND_STATUS" != "trusted" && "$FOUND_STATUS" != "untrusted" ]]; then
  echo "[codesign] error: imported certificate was not found by security find-identity in ${KEYCHAIN}" >&2
  exit 1
fi

echo "[codesign] OK: certificate ready"
echo "  name     : ${FOUND_CN}"
echo "  sha1     : ${CERT_SHA1}"
echo "  status   : ${FOUND_STATUS}"
echo "  keychain : ${KEYCHAIN}"
print_next_steps
