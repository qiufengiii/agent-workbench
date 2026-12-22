#!/usr/bin/env bash
set -euo pipefail

# Reverse SSH tunnel & stateless remote forwarder controller for agent-workbench.
#
# Architecture:
#   Phone / Remote Browser
#     -> http://<REMOTE_PUBLIC_HOST>:<REMOTE_LISTEN_PORT>  (remote-forwarder.mjs on SSH host)
#     -> reverse SSH tunnel 127.0.0.1:<REMOTE_TUNNEL_PORT> -> Mac 127.0.0.1:<LOCAL_TUNNEL_PORT>
#     -> Mac admin-server.mjs dedicated force-auth listener (always requires auth!)
#
# Zero Mac code, config, state, or secrets are ever uploaded to the SSH host.
# Compatible with macOS /bin/bash 3.2+.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_PATH="$SCRIPT_DIR/$(basename "${BASH_SOURCE[0]}")"
LOCAL_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
FORWARDER_LOCAL_PATH="$SCRIPT_DIR/remote-forwarder.mjs"

DEV_MODE="0"
COMMAND=""
TUNNEL_NAME="${WORKBENCH_TUNNEL_NAME:-}"
REMOTE_MODE="${WORKBENCH_REMOTE_MODE:-node}"

SSH_HOST="${WORKBENCH_SSH_HOST:-}"
REMOTE_PUBLIC_HOST="${WORKBENCH_REMOTE_PUBLIC_HOST:-}"
REMOTE_DIR="${WORKBENCH_REMOTE_FORWARDER_DIR:-~/agent-workbench-forwarder}"
REMOTE_NODE_BIN="${WORKBENCH_REMOTE_NODE:-}"

# Port defaults (resolved after parsing --dev)
REMOTE_LISTEN_PORT="${WORKBENCH_REMOTE_LISTEN_PORT:-}"
REMOTE_TUNNEL_PORT="${WORKBENCH_REMOTE_TUNNEL_PORT:-}"
LOCAL_TUNNEL_PORT="${WORKBENCH_LOCAL_TUNNEL_PORT:-}"
LOCAL_ADMIN_PORT="${WORKBENCH_LOCAL_ADMIN_PORT:-}"
PUBLIC_BASE_URL="${WORKBENCH_PUBLIC_BASE_URL:-}"
LOCAL_STATE_DIR="${WORKBENCH_LOCAL_STATE_DIR:-}"
REMOTE_TLS_CERT="${WORKBENCH_REMOTE_TLS_CERT:-}"
REMOTE_TLS_KEY="${WORKBENCH_REMOTE_TLS_KEY:-}"
REMOTE_SCHEME="http"
RECLAIM_STALE="${WORKBENCH_RECLAIM_STALE:-1}"
LAUNCH_AGENTS_DIR="${WORKBENCH_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"

STOP_ALL="0"
LOGS_REMOTE="0"
LOG_LINES="80"
LOG_FOLLOW="0"
PAIR_BASE_URL=""
PAIR_SAVE_QR=""

SSH_COMMON_OPTS=(
  -o BatchMode=yes
  -o ConnectTimeout=10
  -o ServerAliveInterval=15
  -o ServerAliveCountMax=3
)

usage() {
  cat <<'EOF'
Usage: scripts/remote-tunnel.sh <command> [options]

Commands:
  setup-remote    Upload ONLY scripts/remote-forwarder.mjs to ~/agent-workbench-forwarder/
                  on the SSH host and start/restart it detached using Node >= 22.
  start           Ensure remote forwarder is running (auto-runs setup-remote if needed),
                  then start the detached auto-reconnecting reverse SSH tunnel on this Mac.
                  If a LaunchAgent is already loaded for this profile, manages it via launchctl.
  stop            Stop the local Mac tunnel supervisor (unloads LaunchAgent if loaded,
                  preserving the plist; --all also stops remote forwarder).
  restart         Restart the local Mac tunnel supervisor (--all also re-deploys forwarder).
  status          Check local tunnel PID, LaunchAgent state, Mac ports, remote health, and
                  end-to-end http://<entry>:<port>/auth/status.
  install-autostart
                  Install and activate a macOS LaunchAgent running `_supervise` in the foreground
                  (RunAtLoad=true, KeepAlive=true). Smoothly replaces any ad-hoc supervisor.
  uninstall-autostart
                  Unload and remove the macOS LaunchAgent plist for this profile (--name/--dev).
  autostart-status
                  Show LaunchAgent label, plist path, and launchd running state for this profile.
  logs            Show local tunnel supervisor log (pass --remote for remote forwarder log).
  set-password    Set/update remote access password on local Mac admin server
                  (POST http://127.0.0.1:<LOCAL_ADMIN_PORT>/api/remote/password; reads
                  WORKBENCH_REMOTE_PASSWORD, piped stdin, or hidden prompt — never in argv).
  pair            Generate a 3-min one-time QR/pairing URL from local Mac admin server
                  pointing to PUBLIC_BASE_URL (--base-url URL, --save-qr FILE).
  help            Show this help text.

Options (can appear before or after command):
      --dev                     Use isolated dev ports & .dev-runtime/ state dir
                                (local tunnel 18768, local admin 18766,
                                 remote listen 18766, remote tunnel 18770).
                                Never touches release ports 18765/18767 or root state/.
  -t, --target <ssh-host>       SSH host alias or user@host (required for remote cmds;
                                env: WORKBENCH_SSH_HOST)
      --name <profile>          Named tunnel profile for running multiple tunnels concurrently
                                (isolates local pid/log as remote-tunnel-<profile>.*)
      --remote-mode <node|nginx> Remote reverse-proxy mode (default: node; use nginx when remote uses Nginx)
      --public-host <ip|host>   Public/LAN entry host (env: WORKBENCH_REMOTE_PUBLIC_HOST)
      --public-base-url <url>   Public entry base URL (default: http(s)://<public-host>:<remote-listen-port>)
      --remote-listen-port <p>  Remote forwarder HTTP/HTTPS listen port (release: 18765, dev: 18766)
      --remote-tunnel-port <p>  Remote loopback SSH reverse-forward port (release: 18769, dev: 18770)
      --local-tunnel-port <p>   Local Mac force-auth tunnel port (release: 18767, dev: 18768)
      --local-admin-port <p>    Local Mac admin API port (release: 18765, dev: 18766)
      --tls-cert <path>         Optional remote TLS certificate PEM path (env: WORKBENCH_REMOTE_TLS_CERT)
      --tls-key <path>          Optional remote TLS private key PEM path (env: WORKBENCH_REMOTE_TLS_KEY)
      --remote-dir <dir>        Remote forwarder dir (default: ~/agent-workbench-forwarder)
      --node-bin <path>         Explicit remote Node >= 22 binary path (env: WORKBENCH_REMOTE_NODE)
      --no-reclaim-stale        Disable automatic remote stale sshd port reclamation when
                                "remote port forwarding failed" occurs (env: WORKBENCH_RECLAIM_STALE=0)
      --all                     With `stop` / `restart`: also stop/re-deploy remote forwarder
      --remote                  With `logs`: show remote forwarder log instead of local tunnel log
  -n, --lines <N>               Number of lines for `logs` (default: 80)
  -f, --follow                  Follow log output for `logs`
      --base-url <url>          Override baseUrl for `pair`
      --save-qr <file>          Save QR SVG from `pair` to local file (chmod 600)
  -h, --help                    Show this help text

Examples:
  ./scripts/remote-tunnel.sh -t my-jump-host setup-remote
  ./scripts/remote-tunnel.sh -t my-jump-host start
  ./scripts/remote-tunnel.sh -t my-jump-host install-autostart
  ./scripts/remote-tunnel.sh autostart-status
  ./scripts/remote-tunnel.sh -t my-jump-host status
  ./scripts/remote-tunnel.sh pair --save-qr /tmp/workbench-pair.svg
  ./scripts/remote-tunnel.sh -t my-jump-host stop --all
  ./scripts/remote-tunnel.sh --dev -t my-jump-host start
EOF
}

log() {
  printf '[remote-tunnel] %s\n' "$*"
}

warn() {
  printf '[remote-tunnel] WARN: %s\n' "$*" >&2
}

die() {
  printf '[remote-tunnel] ERROR: %s\n' "$*" >&2
  exit 1
}

require_local_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Required local command not found: $1"
}

validate_port() {
  local label="$1"
  local val="$2"
  case "$val" in
    ''|*[!0-9]*) die "Invalid $label: $val" ;;
  esac
  if [ "$val" -lt 1 ] || [ "$val" -gt 65535 ]; then
    die "$label out of range (1-65535): $val"
  fi
}

require_ssh_host() {
  if [ -z "$SSH_HOST" ]; then
    die "Missing SSH target host. Pass -t/--target <ssh-host> or set WORKBENCH_SSH_HOST (run with --help for usage)."
  fi
}

run_ssh() {
  require_ssh_host
  local extra=()
  if [ "${1:-}" = "--tty" ]; then
    extra+=(-t)
    shift
  fi
  if [ -n "${WORKBENCH_SSH_OPTS:-}" ]; then
    # shellcheck disable=SC2206
    extra+=(${WORKBENCH_SSH_OPTS})
  fi
  if [ "${#extra[@]}" -gt 0 ]; then
    ssh "${SSH_COMMON_OPTS[@]}" "${extra[@]}" "$SSH_HOST" "$@"
  else
    ssh "${SSH_COMMON_OPTS[@]}" "$SSH_HOST" "$@"
  fi
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      setup-remote|start|stop|restart|status|install-autostart|uninstall-autostart|autostart-status|logs|set-password|pair|help|_supervise)
        if [ -n "$COMMAND" ]; then
          die "Unexpected extra command: $1 (already got $COMMAND)"
        fi
        COMMAND="$1"
        shift
        ;;
      --dev)
        DEV_MODE="1"
        shift
        ;;
      -t|--target)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        SSH_HOST="$2"
        shift 2
        ;;
      --name)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        TUNNEL_NAME="$2"
        shift 2
        ;;
      --remote-mode)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        REMOTE_MODE="$2"
        shift 2
        ;;
      --public-host)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        REMOTE_PUBLIC_HOST="$2"
        shift 2
        ;;
      --public-base-url)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        PUBLIC_BASE_URL="$2"
        shift 2
        ;;
      --remote-listen-port)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        REMOTE_LISTEN_PORT="$2"
        shift 2
        ;;
      --remote-tunnel-port)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        REMOTE_TUNNEL_PORT="$2"
        shift 2
        ;;
      --local-tunnel-port)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        LOCAL_TUNNEL_PORT="$2"
        shift 2
        ;;
      --local-admin-port)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        LOCAL_ADMIN_PORT="$2"
        shift 2
        ;;
      --tls-cert)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        REMOTE_TLS_CERT="$2"
        shift 2
        ;;
      --tls-key)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        REMOTE_TLS_KEY="$2"
        shift 2
        ;;
      --remote-dir)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        REMOTE_DIR="$2"
        shift 2
        ;;
      --node-bin)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        REMOTE_NODE_BIN="$2"
        shift 2
        ;;
      --no-reclaim-stale)
        RECLAIM_STALE="0"
        shift
        ;;
      --all)
        STOP_ALL="1"
        shift
        ;;
      --remote)
        LOGS_REMOTE="1"
        shift
        ;;
      -n|--lines)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        LOG_LINES="$2"
        shift 2
        ;;
      -f|--follow)
        LOG_FOLLOW="1"
        shift
        ;;
      --base-url)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        PAIR_BASE_URL="$2"
        shift 2
        ;;
      --save-qr)
        [ "$#" -ge 2 ] || die "Missing value for $1"
        PAIR_SAVE_QR="$2"
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown argument: $1 (run with --help for usage)"
        ;;
    esac
  done

  if [ -z "$COMMAND" ]; then
    usage
    exit 1
  fi

  if [ "$DEV_MODE" = "1" ]; then
    : "${REMOTE_LISTEN_PORT:=18766}"
    : "${REMOTE_TUNNEL_PORT:=18770}"
    : "${LOCAL_TUNNEL_PORT:=18768}"
    : "${LOCAL_ADMIN_PORT:=18766}"
    : "${LOCAL_STATE_DIR:=$LOCAL_ROOT/.dev-runtime/state}"
  else
    : "${REMOTE_LISTEN_PORT:=18765}"
    : "${REMOTE_TUNNEL_PORT:=18769}"
    : "${LOCAL_TUNNEL_PORT:=18767}"
    : "${LOCAL_ADMIN_PORT:=18765}"
    : "${LOCAL_STATE_DIR:=$LOCAL_ROOT/state}"
  fi

  if { [ -n "$REMOTE_TLS_CERT" ] && [ -z "$REMOTE_TLS_KEY" ]; } || { [ -z "$REMOTE_TLS_CERT" ] && [ -n "$REMOTE_TLS_KEY" ]; }; then
    die "Both --tls-cert (WORKBENCH_REMOTE_TLS_CERT) and --tls-key (WORKBENCH_REMOTE_TLS_KEY) must be provided together"
  fi
  if [ -n "$REMOTE_TLS_CERT" ] && [ -n "$REMOTE_TLS_KEY" ]; then
    REMOTE_SCHEME="https"
  else
    REMOTE_SCHEME="http"
  fi

  if [ -z "$PUBLIC_BASE_URL" ]; then
    if [ -n "$REMOTE_PUBLIC_HOST" ]; then
      PUBLIC_BASE_URL="${REMOTE_SCHEME}://${REMOTE_PUBLIC_HOST}:${REMOTE_LISTEN_PORT}"
    elif [ -n "$SSH_HOST" ]; then
      PUBLIC_BASE_URL="${REMOTE_SCHEME}://${SSH_HOST}:${REMOTE_LISTEN_PORT}"
    fi
  fi
  PUBLIC_BASE_URL="${PUBLIC_BASE_URL%/}"

  validate_port "--remote-listen-port" "$REMOTE_LISTEN_PORT"
  validate_port "--remote-tunnel-port" "$REMOTE_TUNNEL_PORT"
  validate_port "--local-tunnel-port" "$LOCAL_TUNNEL_PORT"
  validate_port "--local-admin-port" "$LOCAL_ADMIN_PORT"
  case "$LOG_LINES" in
    ''|*[!0-9]*) die "Invalid --lines value: $LOG_LINES" ;;
  esac

  case "$REMOTE_MODE" in
    node|nginx) ;;
    *) die "Invalid --remote-mode: $REMOTE_MODE (expected node or nginx)" ;;
  esac
  case "$RECLAIM_STALE" in
    0|1) ;;
    *) die "Invalid WORKBENCH_RECLAIM_STALE (expected 0 or 1): $RECLAIM_STALE" ;;
  esac
  if [ -n "$TUNNEL_NAME" ]; then
    case "$TUNNEL_NAME" in
      *[!A-Za-z0-9_-]*) die "Invalid --name (allowed: A-Za-z0-9_-): $TUNNEL_NAME" ;;
    esac
    LOCAL_PID_FILE="$LOCAL_STATE_DIR/remote-tunnel-${TUNNEL_NAME}.pid"
    LOCAL_SSH_PID_FILE="$LOCAL_STATE_DIR/remote-tunnel-${TUNNEL_NAME}-ssh.pid"
    LOCAL_LOG_FILE="$LOCAL_STATE_DIR/remote-tunnel-${TUNNEL_NAME}.log"
  else
    LOCAL_PID_FILE="$LOCAL_STATE_DIR/remote-tunnel.pid"
    LOCAL_SSH_PID_FILE="$LOCAL_STATE_DIR/remote-tunnel-ssh.pid"
    LOCAL_LOG_FILE="$LOCAL_STATE_DIR/remote-tunnel.log"
  fi

  LAUNCH_AGENT_LABEL="local.agent.workbench.remote-tunnel"
  if [ -n "$TUNNEL_NAME" ]; then
    LAUNCH_AGENT_LABEL="${LAUNCH_AGENT_LABEL}.${TUNNEL_NAME}"
  fi
  if [ "$DEV_MODE" = "1" ]; then
    LAUNCH_AGENT_LABEL="${LAUNCH_AGENT_LABEL}.dev"
  fi
  LAUNCH_AGENT_PLIST="${LAUNCH_AGENTS_DIR}/${LAUNCH_AGENT_LABEL}.plist"
}

local_pid_matches() {
  local pid="$1"
  local pattern="$2"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
  ps -p "$pid" -o args= 2>/dev/null | grep -Fq "$pattern"
}

emit_remote_helpers() {
  cat <<'REMOTE_LIB'
expand_remote_dir() {
  local raw="$1"
  case "$raw" in
    '~') printf '%s\n' "$HOME" ;;
    '~/'*) printf '%s\n' "$HOME/${raw#'~/'}" ;;
    /*) printf '%s\n' "$raw" ;;
    *) printf '%s\n' "$HOME/$raw" ;;
  esac
}

node_major_ge_22() {
  local bin="$1"
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  local major
  major="$("$bin" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || true)"
  case "$major" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$major" -ge 22 ]
}

resolve_remote_node22() {
  local explicit_bin="$1"
  local cand=""

  if [ -n "$explicit_bin" ]; then
    if node_major_ge_22 "$explicit_bin"; then
      printf '%s\n' "$explicit_bin"
      return 0
    fi
    printf '[remote] ERROR: Explicit --node-bin is not an executable Node >= 22: %s\n' "$explicit_bin" >&2
    return 1
  fi

  # Priority 1: any nvm Node 22+ (prefer highest v22.*, then higher majors)
  local nvm_root vdir
  for nvm_root in "$HOME/nvm/versions/node" "$HOME/.nvm/versions/node"; do
    if [ -d "$nvm_root" ]; then
      while IFS= read -r vdir; do
        [ -n "$vdir" ] || continue
        if node_major_ge_22 "$vdir/bin/node"; then
          printf '%s\n' "$vdir/bin/node"
          return 0
        fi
      done < <(find "$nvm_root" -mindepth 1 -maxdepth 1 -type d -name 'v22.*' 2>/dev/null | sort -Vr)

      while IFS= read -r vdir; do
        [ -n "$vdir" ] || continue
        if node_major_ge_22 "$vdir/bin/node"; then
          printf '%s\n' "$vdir/bin/node"
          return 0
        fi
      done < <(find "$nvm_root" -mindepth 1 -maxdepth 1 -type d -name 'v*' 2>/dev/null | sort -Vr)
    fi
  done

  # Priority 3: other version managers / system / PATH
  for cand in \
    "$HOME"/.fnm/node-versions/v*/installation/bin/node \
    "$HOME/.volta/bin/node" \
    /usr/local/bin/node \
    /usr/bin/node \
    "$(command -v node 2>/dev/null || true)"; do
    if node_major_ge_22 "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done

  # Priority 4: fallback to .vscode-server bundled Node >= 22
  local vsc_node=""
  while IFS= read -r vsc_node; do
    [ -n "$vsc_node" ] || continue
    if node_major_ge_22 "$vsc_node"; then
      printf '%s\n' "$vsc_node"
      return 0
    fi
  done < <(find "$HOME/.vscode-server" -maxdepth 5 -type f -name node 2>/dev/null | sort -Vr)

  printf '[remote] ERROR: No Node.js >= 22 found on remote host. Install via nvm install 22 or pass --node-bin.\n' >&2
  return 1
}

detect_primary_ipv4() {
  local ip=""
  if command -v hostname >/dev/null 2>&1; then
    ip="$(hostname -I 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i !~ /^127\./ && $i ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) {print $i; exit}}')"
  fi
  if [ -z "$ip" ] && command -v ip >/dev/null 2>&1; then
    ip="$(ip -4 addr show scope global 2>/dev/null | awk '/inet / {sub(/\/.*/, "", $2); print $2; exit}')"
  fi
  printf '%s\n' "$ip"
}

detect_reverse_proxy_url() {
  local port="$1"
  if [ -f "$HOME/supervisord.conf" ]; then
    local tmpl=""
    tmpl="$(grep -Eo 'VSCODE_PROXY_URI="https://[^"]+"' "$HOME/supervisord.conf" 2>/dev/null | head -n 1 | sed -E 's/^VSCODE_PROXY_URI="//; s/"$//' || true)"
    if [ -n "$tmpl" ]; then
      printf '%s\n' "${tmpl//\{\{port\}\}/$port}"
      return 0
    fi
  fi
  return 1
}

pid_is_forwarder_for_port() {
  local pid="$1"
  local port="$2"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
  local cmdline=""
  if [ -r "/proc/$pid/cmdline" ]; then
    cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  else
    cmdline="$(ps -p "$pid" -o args= 2>/dev/null || true)"
  fi
  printf '%s' "$cmdline" | grep -q 'remote-forwarder\.mjs' || return 1
  printf '%s' "$cmdline" | grep -q -- "--listen-port $port"
}

find_listening_pids_on_port() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | sort -u || true
    return 0
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp "sport = :$port" 2>/dev/null | grep -Eo 'pid=[0-9]+' | cut -d= -f2 | sort -u || true
    return 0
  fi
}

stop_remote_forwarder() {
  local remote_dir="$1"
  local listen_port="$2"
  local pid_file="$remote_dir/state/forwarder-${listen_port}.pid"
  local pids=()
  local p=""

  if [ -f "$pid_file" ]; then
    p="$(tr -d '[:space:]' < "$pid_file" 2>/dev/null || true)"
    if pid_is_forwarder_for_port "$p" "$listen_port"; then
      pids+=("$p")
    fi
  fi

  while IFS= read -r p; do
    [ -n "$p" ] || continue
    if pid_is_forwarder_for_port "$p" "$listen_port"; then
      pids+=("$p")
    else
      printf '[remote] WARN: Non-forwarder process (pid=%s) occupies port %s; refusing to kill it.\n' "$p" "$listen_port" >&2
    fi
  done < <(find_listening_pids_on_port "$listen_port")

  if [ "${#pids[@]}" -eq 0 ]; then
    rm -f "$pid_file" 2>/dev/null || true
    return 0
  fi

  local unique_pids
  unique_pids="$(printf '%s\n' "${pids[@]}" | sort -u)"
  for p in $unique_pids; do
    printf '[remote] Stopping remote-forwarder.mjs (pid=%s, port=%s)...\n' "$p" "$listen_port"
    kill -TERM "$p" 2>/dev/null || true
  done

  local i=0
  while [ "$i" -lt 25 ]; do
    local any_alive=0
    for p in $unique_pids; do
      if kill -0 "$p" 2>/dev/null; then
        any_alive=1
        break
      fi
    done
    [ "$any_alive" -eq 0 ] && break
    sleep 0.2
    i=$((i + 1))
  done

  for p in $unique_pids; do
    if kill -0 "$p" 2>/dev/null; then
      kill -KILL "$p" 2>/dev/null || true
    fi
  done

  rm -f "$pid_file" 2>/dev/null || true
}
REMOTE_LIB
}

remote_forwarder_is_healthy() {
  local curl_flags="-sf"
  if [ "$REMOTE_SCHEME" = "https" ]; then
    curl_flags="-skf"
  fi
  run_ssh "curl ${curl_flags} --noproxy '*' --max-time 3 '${REMOTE_SCHEME}://127.0.0.1:${REMOTE_LISTEN_PORT}/__forwarder_health' >/dev/null 2>&1" </dev/null
}

cmd_setup_remote() {
  require_ssh_host
  require_local_cmd ssh
  [ -f "$FORWARDER_LOCAL_PATH" ] || die "Missing local forwarder script: $FORWARDER_LOCAL_PATH"

  log "Uploading ONLY scripts/remote-forwarder.mjs to $SSH_HOST:$REMOTE_DIR ..."
  local remote_dir_resolved
  remote_dir_resolved="$(
    {
      emit_remote_helpers
      printf 'expand_remote_dir %q\n' "$REMOTE_DIR"
    } | run_ssh 'bash -s'
  )"
  [ -n "$remote_dir_resolved" ] || die "Failed to resolve remote directory on $SSH_HOST"

  # Upload ONLY remote-forwarder.mjs atomically over SSH stdin (no rsync/scp required, zero secrets/code)
  local upload_cmd
  upload_cmd="set -euo pipefail; mkdir -p $(printf '%q' "$remote_dir_resolved/state"); tmp=$(printf '%q' "$remote_dir_resolved/remote-forwarder.mjs.tmp.$$"); cat > \"\$tmp\"; chmod 755 \"\$tmp\"; mv -f \"\$tmp\" $(printf '%q' "$remote_dir_resolved/remote-forwarder.mjs")"
  run_ssh "bash -c $(printf '%q' "$upload_cmd")" < "$FORWARDER_LOCAL_PATH"

  log "Starting remote forwarder on 0.0.0.0:${REMOTE_LISTEN_PORT} -> 127.0.0.1:${REMOTE_TUNNEL_PORT} ..."
  {
    printf 'set -euo pipefail\n'
    emit_remote_helpers
    printf 'REMOTE_DIR=%q\n' "$remote_dir_resolved"
    printf 'LISTEN_PORT=%q\n' "$REMOTE_LISTEN_PORT"
    printf 'TARGET_PORT=%q\n' "$REMOTE_TUNNEL_PORT"
    printf 'REQ_NODE_BIN=%q\n' "$REMOTE_NODE_BIN"
    printf 'TLS_CERT=%q\n' "$REMOTE_TLS_CERT"
    printf 'TLS_KEY=%q\n' "$REMOTE_TLS_KEY"
    printf 'SCHEME=%q\n' "$REMOTE_SCHEME"
    cat <<'REMOTE_START'
mkdir -p "$REMOTE_DIR/state"
NODE_BIN="$(resolve_remote_node22 "$REQ_NODE_BIN")"
[ -n "$NODE_BIN" ] || exit 1

PID_FILE="$REMOTE_DIR/state/forwarder-${LISTEN_PORT}.pid"
LOG_FILE="$REMOTE_DIR/state/forwarder-${LISTEN_PORT}.log"

stop_remote_forwarder "$REMOTE_DIR" "$LISTEN_PORT"

OCCUPIER="$(find_listening_pids_on_port "$LISTEN_PORT" | head -n 1 || true)"
if [ -n "$OCCUPIER" ]; then
  printf '[remote] ERROR: Port %s is already occupied by pid=%s\n' "$LISTEN_PORT" "$OCCUPIER" >&2
  ss -tlnp "sport = :$LISTEN_PORT" 2>/dev/null || true
  exit 1
fi

printf '\n===== [remote-tunnel] starting forwarder (%s) 0.0.0.0:%s -> 127.0.0.1:%s scheme=%s node=%s =====\n' \
  "$(date -Iseconds 2>/dev/null || date)" "$LISTEN_PORT" "$TARGET_PORT" "$SCHEME" "$("$NODE_BIN" -v 2>/dev/null || echo unknown)" >> "$LOG_FILE"

FWD_ARGS=(
  "$REMOTE_DIR/remote-forwarder.mjs"
  --listen-host 0.0.0.0
  --listen-port "$LISTEN_PORT"
  --target-host 127.0.0.1
  --target-port "$TARGET_PORT"
  --pid-file "$PID_FILE"
)
if [ -n "$TLS_CERT" ] && [ -n "$TLS_KEY" ]; then
  FWD_ARGS+=(--tls-cert "$TLS_CERT" --tls-key "$TLS_KEY")
fi

if command -v setsid >/dev/null 2>&1; then
  setsid nohup "$NODE_BIN" "${FWD_ARGS[@]}" </dev/null >> "$LOG_FILE" 2>&1 &
else
  nohup "$NODE_BIN" "${FWD_ARGS[@]}" </dev/null >> "$LOG_FILE" 2>&1 &
fi
LAUNCH_PID=$!

CURL_FLAGS="-sf"
if [ "$SCHEME" = "https" ]; then
  CURL_FLAGS="-skf"
fi

HEALTH_JSON=""
i=0
while [ "$i" -lt 25 ]; do
  if ! kill -0 "$LAUNCH_PID" 2>/dev/null; then
    printf '[remote] ERROR: remote-forwarder.mjs exited prematurely. Log tail:\n' >&2
    tail -n 30 "$LOG_FILE" >&2 || true
    exit 1
  fi
  HEALTH_JSON="$(curl ${CURL_FLAGS} --noproxy '*' --max-time 2 "${SCHEME}://127.0.0.1:${LISTEN_PORT}/__forwarder_health" 2>/dev/null || true)"
  if [ -n "$HEALTH_JSON" ]; then
    break
  fi
  sleep 0.25
  i=$((i + 1))
done

if [ -z "$HEALTH_JSON" ]; then
  printf '[remote] ERROR: Timed out waiting for forwarder health on :%s\n' "$LISTEN_PORT" >&2
  tail -n 30 "$LOG_FILE" >&2 || true
  exit 1
fi

[ -f "$PID_FILE" ] || printf '%s\n' "$LAUNCH_PID" > "$PID_FILE"
PRIMARY_IP="$(detect_primary_ipv4 || true)"
PROXY_URL="$(detect_reverse_proxy_url "$LISTEN_PORT" || true)"

printf '[remote] Forwarder ready!\n'
printf '[remote]   PID      : %s\n' "$(tr -d '[:space:]' < "$PID_FILE")"
printf '[remote]   Node     : %s (%s)\n' "$("$NODE_BIN" -v)" "$NODE_BIN"
printf '[remote]   Health   : %s\n' "$HEALTH_JSON"
[ -n "$PRIMARY_IP" ] && printf '[remote]   LAN URL  : %s://%s:%s\n' "$SCHEME" "$PRIMARY_IP" "$LISTEN_PORT"
[ -n "$PROXY_URL" ] && printf '[remote]   Proxy URL: %s\n' "$PROXY_URL"
REMOTE_START
  } | run_ssh 'bash -s'
}

emit_remote_reclaim_helpers() {
  cat <<'REMOTE_RECLAIM_LIB'
collect_protected_pids() {
  local protected=" "
  local cur="$$"
  local hops=0
  local next_ppid=""
  while [ -n "$cur" ] && [ "$hops" -lt 32 ]; do
    case "$cur" in
      *[!0-9]*) break ;;
    esac
    [ "$cur" -le 1 ] && break
    case "$protected" in
      *" $cur "*) break ;;
    esac
    protected="${protected}${cur} "
    next_ppid="$(ps -p "$cur" -o ppid= 2>/dev/null | tr -d '[:space:]' || true)"
    [ -n "$next_ppid" ] || break
    cur="$next_ppid"
    hops=$((hops + 1))
  done

  local pidfile mp
  for pidfile in /run/sshd.pid /var/run/sshd.pid; do
    if [ -r "$pidfile" ]; then
      mp="$(tr -d '[:space:]' < "$pidfile" 2>/dev/null || true)"
      case "$mp" in
        ''|*[!0-9]*) ;;
        *) protected="${protected}${mp} " ;;
      esac
    fi
  done
  printf '%s' "$protected"
}

is_pid_protected() {
  local pid="$1"
  local protected="$2"
  case "$protected" in
    *" $pid "*) return 0 ;;
    *) return 1 ;;
  esac
}

parse_ss_listen_pids() {
  local port="$1"
  awk -v p=":${port}" '
    $1 == "LISTEN" || $0 ~ /[[:space:]]LISTEN[[:space:]]/ {
      if (index($0, p " ") > 0 || index($0, p "\t") > 0) {
        s = $0
        while (match(s, /pid=[0-9]+/)) {
          tok = substr(s, RSTART + 4, RLENGTH - 4)
          print tok
          s = substr(s, RSTART + RLENGTH)
        }
      }
    }
  ' | sort -u
}

reclaim_find_port_pids() {
  local port="$1"
  local use_sudo="$2"
  local prefix=""
  if [ "$use_sudo" = "1" ]; then
    prefix="sudo -n"
  fi
  local pids=""
  if command -v ss >/dev/null 2>&1; then
    pids="$($prefix ss -tlnp "sport = :$port" 2>/dev/null | parse_ss_listen_pids "$port" || true)"
    if [ -n "$pids" ]; then
      printf '%s\n' "$pids"
      return 0
    fi
  fi
  if command -v lsof >/dev/null 2>&1; then
    pids="$($prefix lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | tr -d ' ' | grep -E '^[0-9]+$' | sort -u || true)"
    if [ -n "$pids" ]; then
      printf '%s\n' "$pids"
      return 0
    fi
  fi
  return 1
}

port_is_listening_without_pid() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    if ss -tln "sport = :$port" 2>/dev/null | awk -v p=":${port}" '($1 == "LISTEN" || $0 ~ /[[:space:]]LISTEN[[:space:]]/) && (index($0, p " ") > 0 || index($0, p "\t") > 0) { found=1 } END { exit(found ? 0 : 1) }'; then
      return 0
    fi
  fi
  return 1
}

ps_field_for_pid() {
  local pid="$1"
  local field="$2"
  local use_sudo="$3"
  local out=""
  out="$(ps -p "$pid" -o "${field}=" 2>/dev/null || true)"
  if [ -z "$out" ] && [ "$use_sudo" = "1" ] && command -v sudo >/dev/null 2>&1; then
    out="$(sudo -n ps -p "$pid" -o "${field}=" 2>/dev/null || true)"
  fi
  printf '%s' "$out"
}

is_safe_sshd_session_child() {
  local pid="$1"
  local protected="$2"
  local orig_uid="$3"
  local orig_user="$4"
  local use_sudo="$5"

  case "$pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  if [ "$pid" -le 1 ]; then
    printf '[remote] REFUSE: pid=%s is not a valid user session process.\n' "$pid" >&2
    return 1
  fi
  if is_pid_protected "$pid" "$protected"; then
    printf '[remote] REFUSE: pid=%s is protected (current SSH session chain or sshd master daemon).\n' "$pid" >&2
    return 1
  fi

  local comm args ppid target_user
  comm="$(ps_field_for_pid "$pid" "comm" "$use_sudo" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  args="$(ps_field_for_pid "$pid" "args" "$use_sudo" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  ppid="$(ps_field_for_pid "$pid" "ppid" "$use_sudo" | tr -d '[:space:]')"
  target_user="$(ps_field_for_pid "$pid" "user" "$use_sudo" | tr -d '[:space:]')"

  if [ -z "$comm" ] || [ -z "$args" ] || [ -z "$ppid" ]; then
    printf '[remote] REFUSE: unable to inspect pid=%s via ps.\n' "$pid" >&2
    return 1
  fi

  # Must strictly be an sshd (or OpenSSH 9.8+ sshd-session) binary / process name
  case "$comm" in
    sshd|*/sshd|sshd-session|*/sshd-session) ;;
    *)
      printf '[remote] REFUSE: pid=%s is not sshd (comm=%s, args=%s).\n' "$pid" "$comm" "$args" >&2
      return 1
      ;;
  esac

  # Must be a session child (never master daemon or privsep listener)
  case "$ppid" in
    ''|*[!0-9]*)
      printf '[remote] REFUSE: pid=%s has invalid ppid=%s.\n' "$pid" "$ppid" >&2
      return 1
      ;;
  esac
  if [ "$ppid" -le 1 ]; then
    printf '[remote] REFUSE: pid=%s has ppid=%s (master daemon).\n' "$pid" "$ppid" >&2
    return 1
  fi

  case "$args" in
    sshd:\ *|sshd-session:\ *) ;;
    *)
      printf '[remote] REFUSE: pid=%s args do not match sshd session child (%s).\n' "$pid" "$args" >&2
      return 1
      ;;
  esac
  if printf '%s' "$args" | grep -Eq '(\[listener\]|\[accepted\]|\[net\]|\[priv\]|/usr/sbin/sshd|(^|[[:space:]])-D([[:space:]]|$))'; then
    printf '[remote] REFUSE: pid=%s looks like sshd daemon/privsep (%s).\n' "$pid" "$args" >&2
    return 1
  fi

  # Parent must also be sshd / sshd-session (master or [priv] monitor)
  local parent_comm
  parent_comm="$(ps_field_for_pid "$ppid" "comm" "$use_sudo" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  case "$parent_comm" in
    sshd|*/sshd|sshd-session|*/sshd-session) ;;
    *)
      printf '[remote] REFUSE: pid=%s parent pid=%s is not sshd (comm=%s).\n' "$pid" "$ppid" "$parent_comm" >&2
      return 1
      ;;
  esac

  # When SSH user is non-root, refuse to kill another user's sshd session even if sudo is available
  if [ "$orig_uid" -ne 0 ] && [ -n "$target_user" ] && [ "$target_user" != "$orig_user" ]; then
    printf '[remote] REFUSE: pid=%s belongs to user=%s (current SSH user=%s).\n' "$pid" "$target_user" "$orig_user" >&2
    return 1
  fi

  return 0
}

pid_alive_maybe_sudo() {
  local pid="$1"
  local use_sudo="$2"
  if kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  if [ "$use_sudo" = "1" ] && command -v sudo >/dev/null 2>&1; then
    sudo -n kill -0 "$pid" 2>/dev/null
    return $?
  fi
  return 1
}

send_signal_maybe_sudo() {
  local sig="$1"
  local pid="$2"
  local use_sudo="$3"
  if kill "-$sig" "$pid" 2>/dev/null; then
    return 0
  fi
  if [ "$use_sudo" = "1" ] && command -v sudo >/dev/null 2>&1; then
    sudo -n kill "-$sig" "$pid" 2>/dev/null
    return $?
  fi
  return 1
}

reclaim_stale_port() {
  local port="$1"
  case "$port" in
    ''|*[!0-9]*)
      printf '[remote] WARN: invalid tunnel port for stale reclaim: %s\n' "$port" >&2
      return 11
      ;;
  esac

  if ! command -v curl >/dev/null 2>&1; then
    printf '[remote] WARN: curl not found on remote host; refusing to reclaim port %s blindly.\n' "$port" >&2
    return 11
  fi

  # Step 1: Liveness probe FIRST. Never kill a healthy responding tunnel.
  local probe_out=""
  local probe_rc=0
  probe_out="$(curl -sS --noproxy '*' --max-time 3 -w $'\n%{http_code}' "http://127.0.0.1:${port}/auth/status" 2>&1)" || probe_rc=$?
  if [ "$probe_rc" -eq 0 ]; then
    local http_code body
    http_code="$(printf '%s\n' "$probe_out" | tail -n 1 | tr -d '[:space:]')"
    body="$(printf '%s\n' "$probe_out" | sed '$d')"
    case "$http_code" in
      [1-5][0-9][0-9])
        if printf '%s' "$body" | grep -Eq '("authRequired"|"ok")'; then
          printf '[remote] WARN: 127.0.0.1:%s/auth/status responded HTTP %s with active JSON; refusing to kill healthy tunnel.\n' "$port" "$http_code" >&2
        else
          printf '[remote] WARN: 127.0.0.1:%s/auth/status responded HTTP %s; refusing to kill active listener.\n' "$port" "$http_code" >&2
        fi
        return 10
        ;;
      *)
        printf '[remote] WARN: 127.0.0.1:%s/auth/status returned ambiguous HTTP code=%s; refusing to kill.\n' "$port" "${http_code:-empty}" >&2
        return 11
        ;;
    esac
  fi

  printf '[remote] Liveness probe failed/timed out on 127.0.0.1:%s/auth/status (curl exit=%s); checking listener PID...\n' "$port" "$probe_rc"

  # Step 2: Locate listening PID(s) on the remote tunnel port
  if ! command -v ss >/dev/null 2>&1 && ! command -v lsof >/dev/null 2>&1; then
    printf '[remote] WARN: neither ss nor lsof available on remote host; cannot inspect port %s.\n' "$port" >&2
    return 11
  fi

  local orig_uid orig_user
  orig_uid="$(id -u)"
  orig_user="$(id -un)"

  local use_sudo="0"
  local raw_pids=""
  raw_pids="$(reclaim_find_port_pids "$port" "0" || true)"
  if [ -z "$raw_pids" ] && [ "$orig_uid" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    use_sudo="1"
    raw_pids="$(reclaim_find_port_pids "$port" "1" || true)"
  fi

  if [ -z "$raw_pids" ]; then
    if port_is_listening_without_pid "$port"; then
      printf '[remote] WARN: port %s is LISTEN but owning PID is hidden/inaccessible (insufficient privileges or container /proc restriction); skipping kill.\n' "$port" >&2
      return 11
    fi
    printf '[remote] Port %s appears to have no listener anymore.\n' "$port"
    return 12
  fi

  # Step 3: Strict sshd session-child verification
  local protected
  protected="$(collect_protected_pids)"
  local target_pids=""
  local p
  for p in $raw_pids; do
    if is_safe_sshd_session_child "$p" "$protected" "$orig_uid" "$orig_user" "$use_sudo"; then
      target_pids="${target_pids}${p} "
    else
      printf '[remote] WARN: refusing to reclaim port %s because pid=%s failed safety checks.\n' "$port" "$p" >&2
      return 11
    fi
  done

  if [ -z "$target_pids" ]; then
    printf '[remote] WARN: no eligible stale sshd PID found for port %s.\n' "$port" >&2
    return 11
  fi

  # Step 4: Graceful TERM -> wait -> KILL fallback
  local reclaimed_any="0"
  local killed_ok="1"
  for p in $target_pids; do
    printf '[remote] Reclaiming stale sshd session (pid=%s, port=%s) via SIGTERM...\n' "$p" "$port"
    if ! send_signal_maybe_sudo "TERM" "$p" "$use_sudo"; then
      if pid_alive_maybe_sudo "$p" "$use_sudo"; then
        printf '[remote] WARN: failed to send SIGTERM to pid=%s (insufficient privileges?).\n' "$p" >&2
        killed_ok="0"
        continue
      fi
    fi

    local i=0
    while [ "$i" -lt 15 ]; do
      if ! pid_alive_maybe_sudo "$p" "$use_sudo"; then
        break
      fi
      sleep 0.2
      i=$((i + 1))
    done

    if pid_alive_maybe_sudo "$p" "$use_sudo"; then
      printf '[remote] Stale sshd pid=%s still alive after SIGTERM; sending SIGKILL...\n' "$p"
      if ! send_signal_maybe_sudo "KILL" "$p" "$use_sudo"; then
        if pid_alive_maybe_sudo "$p" "$use_sudo"; then
          printf '[remote] WARN: failed to send SIGKILL to pid=%s.\n' "$p" >&2
          killed_ok="0"
          continue
        fi
      fi
      local j=0
      while [ "$j" -lt 10 ]; do
        if ! pid_alive_maybe_sudo "$p" "$use_sudo"; then
          break
        fi
        sleep 0.2
        j=$((j + 1))
      done
    fi

    if pid_alive_maybe_sudo "$p" "$use_sudo"; then
      printf '[remote] WARN: stale sshd pid=%s did not exit after SIGKILL.\n' "$p" >&2
      killed_ok="0"
    else
      printf '[remote] Reclaimed stale sshd pid=%s (port=%s).\n' "$p" "$port"
      reclaimed_any="1"
    fi
  done

  if [ "$reclaimed_any" = "1" ] && [ "$killed_ok" = "1" ]; then
    return 0
  fi
  return 11
}
REMOTE_RECLAIM_LIB
}

reclaim_stale_remote_port() {
  require_ssh_host
  local reclaim_rc=0
  {
    printf 'set -euo pipefail\n'
    emit_remote_reclaim_helpers
    printf 'reclaim_stale_port %q\n' "$REMOTE_TUNNEL_PORT"
  } | run_ssh 'bash -s' || reclaim_rc=$?
  return "$reclaim_rc"
}

xml_escape() {
  local s="$1"
  local sq="'"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  s="${s//$sq/&apos;}"
  printf '%s' "$s"
}

launchd_domain() {
  printf 'gui/%s' "$(id -u)"
}

launchd_target() {
  printf '%s/%s' "$(launchd_domain)" "$LAUNCH_AGENT_LABEL"
}

is_launch_agent_loaded() {
  command -v launchctl >/dev/null 2>&1 || return 1
  launchctl print "$(launchd_target)" >/dev/null 2>&1
}

launch_agent_pid_from_print() {
  command -v launchctl >/dev/null 2>&1 || return 1
  launchctl print "$(launchd_target)" 2>/dev/null | awk '/^[[:space:]]*pid = [0-9]+/ { print $3; exit }' || true
}

launch_agent_state_from_print() {
  command -v launchctl >/dev/null 2>&1 || return 1
  launchctl print "$(launchd_target)" 2>/dev/null | awk -F' = ' '/^[[:space:]]*state = / { print $2; exit }' || true
}

build_launch_agent_path_env() {
  local node_dir=""
  if command -v node >/dev/null 2>&1; then
    node_dir="$(cd "$(dirname "$(command -v node)")" 2>/dev/null && pwd || true)"
  fi
  local result=""
  local part
  for part in "$node_dir" "/opt/homebrew/bin" "/usr/local/bin" "/usr/bin" "/bin" "/usr/sbin" "/sbin"; do
    [ -n "$part" ] || continue
    case ":${result}:" in
      *":${part}:"*) continue ;;
    esac
    if [ -z "$result" ]; then
      result="$part"
    else
      result="${result}:${part}"
    fi
  done
  printf '%s' "$result"
}

append_supervisor_args() {
  SUP_ARGS=(
    "$SCRIPT_PATH" _supervise
    --target "$SSH_HOST"
    --remote-mode "$REMOTE_MODE"
    --remote-listen-port "$REMOTE_LISTEN_PORT"
    --remote-tunnel-port "$REMOTE_TUNNEL_PORT"
    --local-tunnel-port "$LOCAL_TUNNEL_PORT"
    --local-admin-port "$LOCAL_ADMIN_PORT"
    --remote-dir "$REMOTE_DIR"
  )
  if [ -n "$REMOTE_PUBLIC_HOST" ]; then
    SUP_ARGS+=(--public-host "$REMOTE_PUBLIC_HOST")
  fi
  if [ -n "$PUBLIC_BASE_URL" ]; then
    SUP_ARGS+=(--public-base-url "$PUBLIC_BASE_URL")
  fi
  if [ -n "$REMOTE_TLS_CERT" ] && [ -n "$REMOTE_TLS_KEY" ]; then
    SUP_ARGS+=(--tls-cert "$REMOTE_TLS_CERT" --tls-key "$REMOTE_TLS_KEY")
  fi
  if [ -n "$TUNNEL_NAME" ]; then
    SUP_ARGS+=(--name "$TUNNEL_NAME")
  fi
  if [ "$DEV_MODE" = "1" ]; then
    SUP_ARGS+=(--dev)
  fi
  if [ "$RECLAIM_STALE" = "0" ]; then
    SUP_ARGS+=(--no-reclaim-stale)
  fi
}

build_launch_agent_plist() {
  local path_env
  path_env="$(build_launch_agent_path_env)"
  local SUP_ARGS=()
  append_supervisor_args

  printf '<?xml version="1.0" encoding="UTF-8"?>\n'
  printf '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
  printf '<plist version="1.0">\n'
  printf '<dict>\n'
  printf '  <key>Label</key>\n'
  printf '  <string>%s</string>\n' "$(xml_escape "$LAUNCH_AGENT_LABEL")"
  printf '  <key>ProgramArguments</key>\n'
  printf '  <array>\n'
  printf '    <string>/bin/bash</string>\n'
  local arg
  for arg in "${SUP_ARGS[@]}"; do
    printf '    <string>%s</string>\n' "$(xml_escape "$arg")"
  done
  printf '  </array>\n'
  printf '  <key>WorkingDirectory</key>\n'
  printf '  <string>%s</string>\n' "$(xml_escape "$LOCAL_ROOT")"
  printf '  <key>EnvironmentVariables</key>\n'
  printf '  <dict>\n'
  printf '    <key>PATH</key>\n'
  printf '    <string>%s</string>\n' "$(xml_escape "$path_env")"
  printf '    <key>HOME</key>\n'
  printf '    <string>%s</string>\n' "$(xml_escape "$HOME")"
  printf '    <key>WORKBENCH_LOCAL_STATE_DIR</key>\n'
  printf '    <string>%s</string>\n' "$(xml_escape "$LOCAL_STATE_DIR")"
  printf '    <key>WORKBENCH_RECLAIM_STALE</key>\n'
  printf '    <string>%s</string>\n' "$(xml_escape "$RECLAIM_STALE")"
  if [ -n "${WORKBENCH_SSH_OPTS:-}" ]; then
    printf '    <key>WORKBENCH_SSH_OPTS</key>\n'
    printf '    <string>%s</string>\n' "$(xml_escape "$WORKBENCH_SSH_OPTS")"
  fi
  printf '  </dict>\n'
  printf '  <key>RunAtLoad</key>\n'
  printf '  <true/>\n'
  printf '  <key>KeepAlive</key>\n'
  printf '  <true/>\n'
  printf '  <key>ThrottleInterval</key>\n'
  printf '  <integer>5</integer>\n'
  printf '  <key>StandardOutPath</key>\n'
  printf '  <string>%s</string>\n' "$(xml_escape "$LOCAL_LOG_FILE")"
  printf '  <key>StandardErrorPath</key>\n'
  printf '  <string>%s</string>\n' "$(xml_escape "$LOCAL_LOG_FILE")"
  printf '</dict>\n'
  printf '</plist>\n'
}

flush_ssh_stderr_file() {
  local err_file="$1"
  [ -n "$err_file" ] && [ -s "$err_file" ] || return 0
  local sz
  sz="$(wc -c < "$err_file" 2>/dev/null | tr -d '[:space:]' || echo 0)"
  case "$sz" in
    ''|*[!0-9]*) sz=0 ;;
  esac
  if [ "$sz" -le 262144 ]; then
    cat "$err_file" >&2 || true
  else
    head -c 4096 "$err_file" >&2 || true
    printf '\n[supervisor] ... (truncated %s bytes of ssh stderr) ...\n' "$((sz - 69632))" >&2
    tail -c 65536 "$err_file" >&2 || true
  fi
}

cmd_supervise() {
  require_ssh_host
  mkdir -p "$LOCAL_STATE_DIR"
  printf '%s\n' "$$" > "$LOCAL_PID_FILE"

  local stop_requested="0"
  local ssh_pid=""
  local sleep_pid=""
  local attempt_err=""

  cleanup_supervisor() {
    stop_requested="1"
    if [ -n "$sleep_pid" ] && kill -0 "$sleep_pid" 2>/dev/null; then
      kill -TERM "$sleep_pid" 2>/dev/null || true
    fi
    if [ -n "$ssh_pid" ] && kill -0 "$ssh_pid" 2>/dev/null; then
      kill -TERM "$ssh_pid" 2>/dev/null || true
      wait "$ssh_pid" 2>/dev/null || true
    fi
    if [ -n "$attempt_err" ]; then
      flush_ssh_stderr_file "$attempt_err"
      rm -f "$attempt_err" 2>/dev/null || true
      attempt_err=""
    fi
    rm -f "$LOCAL_SSH_PID_FILE" 2>/dev/null || true
    if [ -f "$LOCAL_PID_FILE" ] && [ "$(tr -d '[:space:]' < "$LOCAL_PID_FILE" 2>/dev/null || true)" = "$$" ]; then
      rm -f "$LOCAL_PID_FILE" 2>/dev/null || true
    fi
    printf '[%s] [supervisor] stopped (pid=%s)\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$$"
    exit 0
  }

  trap cleanup_supervisor TERM INT

  local backoff=2
  local max_backoff=30
  local last_reclaim_ts=0
  local extra_opts=()
  if [ -n "${WORKBENCH_SSH_OPTS:-}" ]; then
    # shellcheck disable=SC2206
    extra_opts=(${WORKBENCH_SSH_OPTS})
  fi

  printf '[%s] [supervisor] started (pid=%s) %s remote 127.0.0.1:%s -> local 127.0.0.1:%s (reclaim_stale=%s)\n' \
    "$(date '+%Y-%m-%d %H:%M:%S')" "$$" "$SSH_HOST" "$REMOTE_TUNNEL_PORT" "$LOCAL_TUNNEL_PORT" "$RECLAIM_STALE"

  while [ "$stop_requested" = "0" ]; do
    local start_ts
    start_ts="$(date +%s)"
    printf '[%s] [supervisor] connecting reverse SSH tunnel -> %s (-R 127.0.0.1:%s:127.0.0.1:%s)\n' \
      "$(date '+%Y-%m-%d %H:%M:%S')" "$SSH_HOST" "$REMOTE_TUNNEL_PORT" "$LOCAL_TUNNEL_PORT"

    attempt_err="$(mktemp "$LOCAL_STATE_DIR/.ssh-err.XXXXXX" 2>/dev/null || mktemp "${TMPDIR:-/tmp}/remote-tunnel-ssh-err.XXXXXX")"
    local rc=0
    if [ "${#extra_opts[@]}" -gt 0 ]; then
      ssh -N -T \
        -o BatchMode=yes \
        -o ConnectTimeout=10 \
        -o ExitOnForwardFailure=yes \
        -o ServerAliveInterval=15 \
        -o ServerAliveCountMax=3 \
        "${extra_opts[@]}" \
        -R "127.0.0.1:${REMOTE_TUNNEL_PORT}:127.0.0.1:${LOCAL_TUNNEL_PORT}" \
        "$SSH_HOST" 2>"$attempt_err" &
    else
      ssh -N -T \
        -o BatchMode=yes \
        -o ConnectTimeout=10 \
        -o ExitOnForwardFailure=yes \
        -o ServerAliveInterval=15 \
        -o ServerAliveCountMax=3 \
        -R "127.0.0.1:${REMOTE_TUNNEL_PORT}:127.0.0.1:${LOCAL_TUNNEL_PORT}" \
        "$SSH_HOST" 2>"$attempt_err" &
    fi
    ssh_pid=$!
    printf '%s\n' "$ssh_pid" > "$LOCAL_SSH_PID_FILE"

    wait "$ssh_pid" || rc=$?
    ssh_pid=""
    rm -f "$LOCAL_SSH_PID_FILE" 2>/dev/null || true

    local saw_fwd_failed="0"
    if [ -s "$attempt_err" ]; then
      if grep -qi 'remote port forwarding failed' "$attempt_err" 2>/dev/null; then
        saw_fwd_failed="1"
      fi
      flush_ssh_stderr_file "$attempt_err"
    fi
    rm -f "$attempt_err" 2>/dev/null || true
    attempt_err=""

    if [ "$stop_requested" = "1" ]; then
      break
    fi

    local now_ts elapsed
    now_ts="$(date +%s)"
    elapsed=$((now_ts - start_ts))
    if [ "$elapsed" -ge 30 ]; then
      backoff=2
    fi

    local sleep_for="$backoff"
    local next_backoff=$((backoff * 2))
    if [ "$next_backoff" -gt "$max_backoff" ]; then
      next_backoff="$max_backoff"
    fi

    if [ "$saw_fwd_failed" = "1" ] && [ "$RECLAIM_STALE" = "1" ]; then
      local since_reclaim=$((now_ts - last_reclaim_ts))
      if [ "$last_reclaim_ts" -eq 0 ] || [ "$since_reclaim" -ge 5 ]; then
        printf '[%s] [supervisor] detected remote port forwarding failed on :%s; running safe stale port reclaim...\n' \
          "$(date '+%Y-%m-%d %H:%M:%S')" "$REMOTE_TUNNEL_PORT"
        local reclaim_rc=0
        reclaim_stale_remote_port || reclaim_rc=$?
        last_reclaim_ts="$(date +%s)"
        if [ "$reclaim_rc" -eq 0 ] || [ "$reclaim_rc" -eq 12 ]; then
          printf '[%s] [supervisor] stale port check resolved (rc=%s); retrying tunnel immediately in 1s...\n' \
            "$(date '+%Y-%m-%d %H:%M:%S')" "$reclaim_rc"
          sleep_for=1
          next_backoff=2
        else
          printf '[%s] [supervisor] stale port reclaim skipped/refused (rc=%s); keeping backoff.\n' \
            "$(date '+%Y-%m-%d %H:%M:%S')" "$reclaim_rc"
        fi
      else
        printf '[%s] [supervisor] remote port forwarding failed again within %ss of last reclaim; backing off %ss.\n' \
          "$(date '+%Y-%m-%d %H:%M:%S')" "$since_reclaim" "$sleep_for"
      fi
    fi

    printf '[%s] [supervisor] tunnel exited (code=%s, uptime=%ss); reconnecting in %ss...\n' \
      "$(date '+%Y-%m-%d %H:%M:%S')" "$rc" "$elapsed" "$sleep_for"

    sleep "$sleep_for" &
    sleep_pid=$!
    wait "$sleep_pid" 2>/dev/null || true
    sleep_pid=""

    if [ "$stop_requested" = "1" ]; then
      break
    fi

    backoff="$next_backoff"
  done

  cleanup_supervisor
}

check_remote_forwarder_before_start() {
  local curl_flags="-sf"
  if [ "$REMOTE_SCHEME" = "https" ]; then
    curl_flags="-skf"
  fi
  if [ "$REMOTE_MODE" = "nginx" ]; then
    local nginx_health
    nginx_health="$(run_ssh "curl ${curl_flags} --noproxy '*' --max-time 3 '${REMOTE_SCHEME}://127.0.0.1:${REMOTE_LISTEN_PORT}/__forwarder_health' 2>/dev/null || true" </dev/null)"
    if printf '%s' "$nginx_health" | grep -q '"ok":true'; then
      log "Remote Nginx forwarder healthy on $SSH_HOST:${REMOTE_LISTEN_PORT}"
    else
      warn "Remote Nginx forwarder health probe on $SSH_HOST:${REMOTE_LISTEN_PORT} returned: ${nginx_health:-none}"
    fi
  elif remote_forwarder_is_healthy; then
    log "Remote forwarder already healthy on $SSH_HOST:${REMOTE_LISTEN_PORT}"
  else
    log "Remote forwarder not running on $SSH_HOST:${REMOTE_LISTEN_PORT}; running setup-remote..."
    cmd_setup_remote
  fi
}

warn_if_local_tunnel_port_closed() {
  if command -v lsof >/dev/null 2>&1; then
    if ! lsof -nP -iTCP:"$LOCAL_TUNNEL_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
      warn "Local Mac tunnel port 127.0.0.1:${LOCAL_TUNNEL_PORT} is not listening yet."
      warn "Enable remoteAccess.enabled=true & tunnelPort=${LOCAL_TUNNEL_PORT} in agent-workbench so incoming requests succeed."
    fi
  fi
}

stop_local_supervisor_processes() {
  local stopped_any="0"
  if [ -f "$LOCAL_PID_FILE" ]; then
    local spid
    spid="$(tr -d '[:space:]' < "$LOCAL_PID_FILE" 2>/dev/null || true)"
    if local_pid_matches "$spid" "_supervise"; then
      log "Stopping local tunnel supervisor (pid=$spid)..."
      kill -TERM "$spid" 2>/dev/null || true
      local i=0
      while [ "$i" -lt 25 ]; do
        kill -0 "$spid" 2>/dev/null || break
        sleep 0.2
        i=$((i + 1))
      done
      if kill -0 "$spid" 2>/dev/null; then
        kill -KILL "$spid" 2>/dev/null || true
      fi
      stopped_any="1"
    fi
    rm -f "$LOCAL_PID_FILE" 2>/dev/null || true
  fi

  if [ -f "$LOCAL_SSH_PID_FILE" ]; then
    local ssh_pid
    ssh_pid="$(tr -d '[:space:]' < "$LOCAL_SSH_PID_FILE" 2>/dev/null || true)"
    if local_pid_matches "$ssh_pid" "127.0.0.1:${REMOTE_TUNNEL_PORT}:127.0.0.1:${LOCAL_TUNNEL_PORT}"; then
      log "Stopping local reverse SSH process (pid=$ssh_pid)..."
      kill -TERM "$ssh_pid" 2>/dev/null || true
      stopped_any="1"
    fi
    rm -f "$LOCAL_SSH_PID_FILE" 2>/dev/null || true
  fi

  [ "$stopped_any" = "1" ]
}

wait_for_tunnel_health() {
  local max_checks="${1:-35}"
  local check_pid="${2:-1}"
  local i=0
  local connected="0"
  local health_json=""
  while [ "$i" -lt "$max_checks" ]; do
    sleep 0.4
    if [ "$check_pid" = "1" ] && [ -f "$LOCAL_PID_FILE" ]; then
      local spid
      spid="$(tr -d '[:space:]' < "$LOCAL_PID_FILE" 2>/dev/null || true)"
      if [ -n "$spid" ] && ! local_pid_matches "$spid" "_supervise"; then
        die "Tunnel supervisor exited unexpectedly. Check log: $LOCAL_LOG_FILE"
      fi
    fi
    local curl_flags="-sf"
    if [ "$REMOTE_SCHEME" = "https" ]; then
      curl_flags="-skf"
    fi
    if [ "$REMOTE_MODE" = "nginx" ]; then
      health_json="$(run_ssh "curl ${curl_flags} --noproxy '*' --max-time 2 '${REMOTE_SCHEME}://127.0.0.1:${REMOTE_LISTEN_PORT}/auth/status' 2>/dev/null || true" </dev/null)"
      if printf '%s' "$health_json" | grep -q '"authRequired":true'; then
        connected="1"
        break
      fi
    else
      health_json="$(run_ssh "curl ${curl_flags} --noproxy '*' --max-time 2 '${REMOTE_SCHEME}://127.0.0.1:${REMOTE_LISTEN_PORT}/__forwarder_health' 2>/dev/null || true" </dev/null)"
      if printf '%s' "$health_json" | grep -q '"tunnelConnected":true'; then
        connected="1"
        break
      fi
    fi
    i=$((i + 1))
  done

  local sup_pid ssh_pid
  sup_pid="$(tr -d '[:space:]' < "$LOCAL_PID_FILE" 2>/dev/null || echo unknown)"
  ssh_pid="$(tr -d '[:space:]' < "$LOCAL_SSH_PID_FILE" 2>/dev/null || echo pending)"

  log "Tunnel supervisor started (supervisor pid=$sup_pid, ssh pid=$ssh_pid)"
  log "  Mode        : $([ "$DEV_MODE" = "1" ] && echo DEV || echo RELEASE)"
  log "  Entry URL   : $PUBLIC_BASE_URL"
  log "  Tunnel Path : ${SSH_HOST}:127.0.0.1:${REMOTE_TUNNEL_PORT} -> Mac 127.0.0.1:${LOCAL_TUNNEL_PORT}"
  log "  Log File    : $LOCAL_LOG_FILE"
  if [ "$connected" = "1" ]; then
    log "  Health      : $health_json"
  else
    warn "Tunnel supervisor is running, but health check has not reported ready yet: ${health_json:-none}"
    warn "Inspect logs with: ./scripts/remote-tunnel.sh$([ "$DEV_MODE" = "1" ] && echo " --dev")$([ -n "$TUNNEL_NAME" ] && printf ' --name %s' "$TUNNEL_NAME") logs"
  fi
}

cmd_start() {
  require_ssh_host
  require_local_cmd ssh
  require_local_cmd node
  mkdir -p "$LOCAL_STATE_DIR"

  if is_launch_agent_loaded; then
    local la_pid
    la_pid="$(launch_agent_pid_from_print || true)"
    if [ -n "$la_pid" ]; then
      log "LaunchAgent $LAUNCH_AGENT_LABEL is already running (pid=$la_pid). Use 'restart' or 'status'."
      return 0
    fi
    check_remote_forwarder_before_start
    warn_if_local_tunnel_port_closed
    log "Kickstarting loaded LaunchAgent $LAUNCH_AGENT_LABEL ..."
    launchctl kickstart "$(launchd_target)"
    wait_for_tunnel_health 35 0
    return 0
  fi

  if [ -f "$LOCAL_PID_FILE" ]; then
    local existing_pid
    existing_pid="$(tr -d '[:space:]' < "$LOCAL_PID_FILE" 2>/dev/null || true)"
    if local_pid_matches "$existing_pid" "_supervise"; then
      log "Local tunnel supervisor is already running (pid=$existing_pid). Use 'restart' or 'status'."
      return 0
    fi
    rm -f "$LOCAL_PID_FILE" "$LOCAL_SSH_PID_FILE" 2>/dev/null || true
  fi

  if [ -f "$LAUNCH_AGENT_PLIST" ]; then
    warn "LaunchAgent plist exists ($LAUNCH_AGENT_PLIST) but is not loaded; starting detached supervisor. Run 'install-autostart' to manage via launchd."
  fi

  check_remote_forwarder_before_start
  warn_if_local_tunnel_port_closed

  log "Starting detached reverse SSH tunnel supervisor (remote 127.0.0.1:${REMOTE_TUNNEL_PORT} -> Mac 127.0.0.1:${LOCAL_TUNNEL_PORT})..."

  local SUP_ARGS=()
  append_supervisor_args

  WORKBENCH_LOCAL_STATE_DIR="$LOCAL_STATE_DIR" \
  WORKBENCH_RECLAIM_STALE="$RECLAIM_STALE" \
  WORKBENCH_TUNNEL_LOG="$LOCAL_LOG_FILE" \
    node --input-type=module -e '
import fs from "node:fs";
import { spawn } from "node:child_process";
const logPath = process.env.WORKBENCH_TUNNEL_LOG;
const args = process.argv.slice(1);
const fd = fs.openSync(logPath, "a");
const child = spawn("/bin/bash", args, {
  detached: true,
  stdio: ["ignore", fd, fd],
  env: process.env,
});
child.unref();
fs.closeSync(fd);
console.log(child.pid);
' "${SUP_ARGS[@]}" >/dev/null

  wait_for_tunnel_health 35 1
}

cmd_install_autostart() {
  require_ssh_host
  require_local_cmd ssh
  require_local_cmd node
  require_local_cmd launchctl
  mkdir -p "$LOCAL_STATE_DIR" "$LAUNCH_AGENTS_DIR"

  check_remote_forwarder_before_start
  warn_if_local_tunnel_port_closed

  if is_launch_agent_loaded; then
    log "Unloading existing LaunchAgent $LAUNCH_AGENT_LABEL ..."
    launchctl bootout "$(launchd_target)" >/dev/null 2>&1 || true
    local j=0
    while [ "$j" -lt 25 ]; do
      is_launch_agent_loaded || break
      sleep 0.2
      j=$((j + 1))
    done
  fi

  if stop_local_supervisor_processes; then
    log "Replaced existing ad-hoc local tunnel supervisor."
    sleep 0.3
  fi

  local tmp_plist="${LAUNCH_AGENT_PLIST}.tmp.$$"
  build_launch_agent_plist > "$tmp_plist"
  chmod 644 "$tmp_plist"
  if command -v plutil >/dev/null 2>&1; then
    if ! plutil -lint "$tmp_plist" >/dev/null 2>&1; then
      plutil -lint "$tmp_plist" >&2 || true
      rm -f "$tmp_plist" 2>/dev/null || true
      die "Generated LaunchAgent plist failed plutil -lint validation."
    fi
  fi
  mv -f "$tmp_plist" "$LAUNCH_AGENT_PLIST"

  launchctl enable "$(launchd_target)" >/dev/null 2>&1 || true
  launchctl bootstrap "$(launchd_domain)" "$LAUNCH_AGENT_PLIST"

  log "Installed and activated LaunchAgent:"
  log "  Label : $LAUNCH_AGENT_LABEL"
  log "  Plist : $LAUNCH_AGENT_PLIST"
  log "  Log   : $LOCAL_LOG_FILE"

  wait_for_tunnel_health 35 0
}

cmd_uninstall_autostart() {
  require_local_cmd launchctl
  local removed="0"

  if is_launch_agent_loaded; then
    log "Unloading LaunchAgent $LAUNCH_AGENT_LABEL ..."
    launchctl bootout "$(launchd_target)" >/dev/null 2>&1 || true
    local j=0
    while [ "$j" -lt 25 ]; do
      is_launch_agent_loaded || break
      sleep 0.2
      j=$((j + 1))
    done
    removed="1"
  fi

  if [ -f "$LAUNCH_AGENT_PLIST" ]; then
    rm -f "$LAUNCH_AGENT_PLIST"
    log "Removed plist: $LAUNCH_AGENT_PLIST"
    removed="1"
  fi

  stop_local_supervisor_processes >/dev/null 2>&1 || true

  if [ "$removed" = "0" ]; then
    log "LaunchAgent $LAUNCH_AGENT_LABEL was not installed."
  else
    log "LaunchAgent $LAUNCH_AGENT_LABEL uninstalled."
  fi
}

cmd_autostart_status() {
  local mode_label="RELEASE"
  [ "$DEV_MODE" = "1" ] && mode_label="DEV"

  local installed="no"
  [ -f "$LAUNCH_AGENT_PLIST" ] && installed="yes"

  local loaded="no"
  local state="unloaded"
  local pid=""
  if command -v launchctl >/dev/null 2>&1; then
    if is_launch_agent_loaded; then
      loaded="yes"
      state="$(launch_agent_state_from_print || true)"
      pid="$(launch_agent_pid_from_print || true)"
      [ -n "$state" ] || state="loaded"
    fi
  else
    state="launchctl unavailable"
  fi

  printf '=== Remote Tunnel LaunchAgent Status (%s) ===\n' "$mode_label"
  printf 'Profile    : %s\n' "${TUNNEL_NAME:-default}"
  printf 'Label      : %s\n' "$LAUNCH_AGENT_LABEL"
  printf 'Plist      : %s (%s)\n' "$LAUNCH_AGENT_PLIST" "$([ "$installed" = "yes" ] && echo present || echo missing)"
  printf 'Loaded     : %s\n' "$loaded"
  printf 'State      : %s\n' "$state"
  printf 'PID        : %s\n' "${pid:-none}"
  printf 'Log File   : %s\n' "$LOCAL_LOG_FILE"

  [ "$installed" = "yes" ] && [ "$loaded" = "yes" ] && [ -n "$pid" ]
}

cmd_stop() {
  local stopped_any="0"

  if is_launch_agent_loaded; then
    log "Unloading LaunchAgent $LAUNCH_AGENT_LABEL (plist preserved for next login; run 'uninstall-autostart' to remove)..."
    launchctl bootout "$(launchd_target)" >/dev/null 2>&1 || true
    local j=0
    while [ "$j" -lt 25 ]; do
      is_launch_agent_loaded || break
      sleep 0.2
      j=$((j + 1))
    done
    stopped_any="1"
  fi

  if stop_local_supervisor_processes; then
    stopped_any="1"
  fi

  if [ "$stopped_any" = "0" ]; then
    log "Local tunnel supervisor was not running."
  else
    log "Local tunnel stopped."
  fi

  if [ "$STOP_ALL" = "1" ] && [ "$REMOTE_MODE" != "nginx" ]; then
    require_ssh_host
    require_local_cmd ssh
    log "Stopping remote forwarder on $SSH_HOST (port $REMOTE_LISTEN_PORT)..."
    {
      printf 'set -euo pipefail\n'
      emit_remote_helpers
      printf 'REMOTE_DIR_RAW=%q\n' "$REMOTE_DIR"
      printf 'LISTEN_PORT=%q\n' "$REMOTE_LISTEN_PORT"
      cat <<'REMOTE_STOP'
REMOTE_DIR="$(expand_remote_dir "$REMOTE_DIR_RAW")"
stop_remote_forwarder "$REMOTE_DIR" "$LISTEN_PORT"
printf '[remote] Forwarder stopped (port %s).\n' "$LISTEN_PORT"
REMOTE_STOP
    } | run_ssh 'bash -s'
  fi
}

cmd_restart() {
  require_ssh_host
  local want_all="$STOP_ALL"
  if is_launch_agent_loaded; then
    if [ "$want_all" = "1" ] && [ "$REMOTE_MODE" != "nginx" ]; then
      cmd_setup_remote
    fi
    log "Restarting LaunchAgent $LAUNCH_AGENT_LABEL via launchctl kickstart -k ..."
    launchctl kickstart -k "$(launchd_target)"
    wait_for_tunnel_health 35 0
    return 0
  fi
  STOP_ALL="$want_all"
  cmd_stop
  if [ "$want_all" = "1" ] && [ "$REMOTE_MODE" != "nginx" ]; then
    cmd_setup_remote
  fi
  cmd_start
}

cmd_status() {
  require_ssh_host
  require_local_cmd ssh
  require_local_cmd curl

  local mode_label="RELEASE"
  [ "$DEV_MODE" = "1" ] && mode_label="DEV"

  printf '=== Remote Tunnel Status (%s) ===\n' "$mode_label"
  printf 'Entry URL        : %s\n' "$PUBLIC_BASE_URL"
  printf 'Tunnel Mapping   : %s (:%s -> 127.0.0.1:%s) => Mac 127.0.0.1:%s\n' \
    "$SSH_HOST" "$REMOTE_LISTEN_PORT" "$REMOTE_TUNNEL_PORT" "$LOCAL_TUNNEL_PORT"
  printf 'Local State Dir  : %s\n' "$LOCAL_STATE_DIR"

  local sup_alive="no"
  local sup_pid=""
  if [ -f "$LOCAL_PID_FILE" ]; then
    sup_pid="$(tr -d '[:space:]' < "$LOCAL_PID_FILE" 2>/dev/null || true)"
    if local_pid_matches "$sup_pid" "_supervise"; then
      sup_alive="yes"
    fi
  fi

  local ssh_alive="no"
  local ssh_pid=""
  if [ -f "$LOCAL_SSH_PID_FILE" ]; then
    ssh_pid="$(tr -d '[:space:]' < "$LOCAL_SSH_PID_FILE" 2>/dev/null || true)"
    if local_pid_matches "$ssh_pid" "127.0.0.1:${REMOTE_TUNNEL_PORT}:127.0.0.1:${LOCAL_TUNNEL_PORT}"; then
      ssh_alive="yes"
    fi
  fi

  if [ "$sup_alive" = "yes" ]; then
    printf 'Local Supervisor : RUNNING (pid=%s)\n' "$sup_pid"
  else
    printf 'Local Supervisor : STOPPED (pid file: %s)\n' "${sup_pid:-none}"
  fi
  if [ "$ssh_alive" = "yes" ]; then
    printf 'Reverse SSH PID  : RUNNING (pid=%s)\n' "$ssh_pid"
  else
    printf 'Reverse SSH PID  : STOPPED (pid file: %s)\n' "${ssh_pid:-none}"
  fi

  local local_auth=""
  local_auth="$(curl -sS --noproxy '*' --max-time 3 "http://127.0.0.1:${LOCAL_ADMIN_PORT}/auth/status" 2>/dev/null || true)"
  printf 'Mac Admin :%s : %s\n' "$LOCAL_ADMIN_PORT" "${local_auth:-UNREACHABLE}"

  if command -v lsof >/dev/null 2>&1; then
    if lsof -nP -iTCP:"$LOCAL_TUNNEL_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
      printf 'Mac Tunnel :%s: LISTENING\n' "$LOCAL_TUNNEL_PORT"
    else
      printf 'Mac Tunnel :%s: NOT LISTENING\n' "$LOCAL_TUNNEL_PORT"
    fi
  fi

  if command -v launchctl >/dev/null 2>&1; then
    if is_launch_agent_loaded; then
      local la_state la_pid
      la_state="$(launch_agent_state_from_print || true)"
      la_pid="$(launch_agent_pid_from_print || true)"
      printf 'LaunchAgent      : LOADED (label=%s, state=%s, pid=%s)\n' \
        "$LAUNCH_AGENT_LABEL" "${la_state:-loaded}" "${la_pid:-none}"
    elif [ -f "$LAUNCH_AGENT_PLIST" ]; then
      printf 'LaunchAgent      : NOT LOADED (label=%s, plist=%s)\n' "$LAUNCH_AGENT_LABEL" "$LAUNCH_AGENT_PLIST"
    else
      printf 'LaunchAgent      : NOT INSTALLED (label=%s)\n' "$LAUNCH_AGENT_LABEL"
    fi
  else
    printf 'LaunchAgent      : UNAVAILABLE (no launchctl)\n'
  fi

  local remote_status_ok="1"
  {
    printf 'set -euo pipefail\n'
    emit_remote_helpers
    printf 'REMOTE_DIR_RAW=%q\n' "$REMOTE_DIR"
    printf 'LISTEN_PORT=%q\n' "$REMOTE_LISTEN_PORT"
    printf 'REMOTE_MODE=%q\n' "$REMOTE_MODE"
    printf 'SCHEME=%q\n' "$REMOTE_SCHEME"
    cat <<'REMOTE_STAT'
REMOTE_DIR="$(expand_remote_dir "$REMOTE_DIR_RAW")"
CURL_FLAGS="-sS"
if [ "$SCHEME" = "https" ]; then
  CURL_FLAGS="-skS"
fi
HEALTH="$(curl ${CURL_FLAGS} --noproxy '*' --max-time 3 "${SCHEME}://127.0.0.1:${LISTEN_PORT}/__forwarder_health" 2>/dev/null || true)"
if [ "$REMOTE_MODE" = "nginx" ]; then
  if printf '%s' "$HEALTH" | grep -q '"ok":true'; then
    printf 'Remote Forwarder : RUNNING (mode=nginx, port=%s)\n' "$LISTEN_PORT"
    printf 'Remote Health    : %s\n' "$HEALTH"
    exit 0
  else
    printf 'Remote Forwarder : STOPPED (mode=nginx, port=%s)\n' "$LISTEN_PORT"
    printf 'Remote Health    : %s\n' "${HEALTH:-UNREACHABLE}"
    exit 1
  fi
fi
PID_FILE="$REMOTE_DIR/state/forwarder-${LISTEN_PORT}.pid"
PID=""
ALIVE="no"
if [ -f "$PID_FILE" ]; then
  PID="$(tr -d '[:space:]' < "$PID_FILE" 2>/dev/null || true)"
  if pid_is_forwarder_for_port "$PID" "$LISTEN_PORT"; then
    ALIVE="yes"
  fi
fi
if [ "$ALIVE" = "yes" ]; then
  printf 'Remote Forwarder : RUNNING (pid=%s, port=%s)\n' "$PID" "$LISTEN_PORT"
else
  printf 'Remote Forwarder : STOPPED (port=%s)\n' "$LISTEN_PORT"
fi
PROXY_URL="$(detect_reverse_proxy_url "$LISTEN_PORT" || true)"
[ -n "$PROXY_URL" ] && printf 'Proxy HTTPS      : %s\n' "$PROXY_URL"
printf 'Remote Health    : %s\n' "${HEALTH:-UNREACHABLE}"
[ "$ALIVE" = "yes" ] && [ -n "$HEALTH" ]
REMOTE_STAT
  } | run_ssh 'bash -s' || remote_status_ok="0"

  local public_auth=""
  local entry_probe_url=""
  if [ -n "$PUBLIC_BASE_URL" ]; then
    entry_probe_url="${PUBLIC_BASE_URL}/auth/status"
  elif [ -n "$REMOTE_PUBLIC_HOST" ]; then
    entry_probe_url="${REMOTE_SCHEME}://${REMOTE_PUBLIC_HOST}:${REMOTE_LISTEN_PORT}/auth/status"
  fi
  if [ -n "$entry_probe_url" ]; then
    public_auth="$(curl -skS --noproxy '*' --max-time 4 "$entry_probe_url" 2>/dev/null || true)"
  fi
  printf 'Entry /auth/status: %s\n' "${public_auth:-UNREACHABLE}"

  if [ "$sup_alive" != "yes" ] || [ "$remote_status_ok" != "1" ] || [ -z "$public_auth" ]; then
    return 1
  fi
}

cmd_logs() {
  if [ "$LOGS_REMOTE" = "1" ]; then
    require_ssh_host
    require_local_cmd ssh
    local remote_cmd
    remote_cmd="$(cat <<EOF
set -euo pipefail
RAW_DIR=$(printf '%q' "$REMOTE_DIR")
case "\$RAW_DIR" in
  '~') REMOTE_DIR="\$HOME" ;;
  '~/'*) REMOTE_DIR="\$HOME/\${RAW_DIR#'~/'}" ;;
  /*) REMOTE_DIR="\$RAW_DIR" ;;
  *) REMOTE_DIR="\$HOME/\$RAW_DIR" ;;
esac
LOG_FILE="\$REMOTE_DIR/state/forwarder-${REMOTE_LISTEN_PORT}.log"
if [ ! -f "\$LOG_FILE" ]; then
  echo "[remote] Log file does not exist yet: \$LOG_FILE" >&2
  exit 1
fi
if [ "$LOG_FOLLOW" = "1" ]; then
  exec tail -n "$LOG_LINES" -f "\$LOG_FILE"
else
  exec tail -n "$LOG_LINES" "\$LOG_FILE"
fi
EOF
)"
    if [ "$LOG_FOLLOW" = "1" ] && [ -t 0 ] && [ -t 1 ]; then
      run_ssh --tty "bash -c $(printf '%q' "$remote_cmd")"
    else
      run_ssh "bash -c $(printf '%q' "$remote_cmd")"
    fi
    return
  fi

  if [ ! -f "$LOCAL_LOG_FILE" ]; then
    die "Local tunnel log does not exist yet: $LOCAL_LOG_FILE"
  fi
  if [ "$LOG_FOLLOW" = "1" ]; then
    exec tail -n "$LOG_LINES" -f "$LOCAL_LOG_FILE"
  else
    exec tail -n "$LOG_LINES" "$LOCAL_LOG_FILE"
  fi
}

cmd_set_password() {
  require_local_cmd curl
  require_local_cmd node

  local pw=""
  if [ -n "${WORKBENCH_REMOTE_PASSWORD:-}" ]; then
    pw="$WORKBENCH_REMOTE_PASSWORD"
  elif [ ! -t 0 ]; then
    IFS= read -r pw || true
  else
    local pw2=""
    read -r -s -p "New remote password (min 6 chars): " pw
    printf '\n' >&2
    read -r -s -p "Confirm remote password: " pw2
    printf '\n' >&2
    if [ "$pw" != "$pw2" ]; then
      die "Passwords do not match"
    fi
  fi

  if [ "${#pw}" -lt 6 ]; then
    die "Password must be at least 6 characters"
  fi

  local resp
  resp="$(
    WORKBENCH_PW_TMP="$pw" node --input-type=module -e 'process.stdout.write(JSON.stringify({ password: process.env.WORKBENCH_PW_TMP || "" }))' \
      | curl -sS --noproxy '*' --max-time 10 -w '\n%{http_code}' \
          -X POST "http://127.0.0.1:${LOCAL_ADMIN_PORT}/api/remote/password" \
          -H 'Content-Type: application/json' \
          -H 'X-Requested-With: fetch' \
          --data-binary @-
  )"
  unset pw

  local http_code body
  http_code="$(printf '%s\n' "$resp" | tail -n 1)"
  body="$(printf '%s\n' "$resp" | sed '$d')"

  if [ "$http_code" != "200" ]; then
    die "Failed to update password on local Mac :${LOCAL_ADMIN_PORT} (HTTP $http_code): $body"
  fi
  log "Remote access password updated on local Mac (127.0.0.1:${LOCAL_ADMIN_PORT})."
}

cmd_pair() {
  require_local_cmd curl
  require_local_cmd node

  local target_base_url="$PUBLIC_BASE_URL"
  if [ -n "$PAIR_BASE_URL" ]; then
    target_base_url="${PAIR_BASE_URL%/}"
  fi

  local resp
  resp="$(
    PAIR_BASE="$target_base_url" node --input-type=module -e 'process.stdout.write(JSON.stringify({ baseUrl: process.env.PAIR_BASE || "" }))' \
      | curl -sS --noproxy '*' --max-time 10 -w '\n%{http_code}' \
          -X POST "http://127.0.0.1:${LOCAL_ADMIN_PORT}/api/remote/pair" \
          -H 'Content-Type: application/json' \
          -H 'X-Requested-With: fetch' \
          --data-binary @-
  )"

  local http_code body
  http_code="$(printf '%s\n' "$resp" | tail -n 1)"
  body="$(printf '%s\n' "$resp" | sed '$d')"

  if [ "$http_code" != "200" ]; then
    die "Failed to create pairing ticket on local Mac :${LOCAL_ADMIN_PORT} (HTTP $http_code): $body"
  fi

  printf '%s' "$body" | PAIR_SAVE_QR="$PAIR_SAVE_QR" node --input-type=module -e '
import fs from "node:fs";
const raw = fs.readFileSync(0, "utf8") || "{}";
const data = JSON.parse(raw);
if (!data.ok) {
  console.error("[remote-tunnel] ERROR:", data.error || "Unknown error");
  process.exit(1);
}
console.log("One-time Pairing Link (valid ~3 min, single-use):");
console.log("  Pair URL :", data.pairUrl || "");
console.log("  Expires  :", data.expiresAt || "");
console.log("  Ticket   :", data.ticket || "");
const savePath = process.env.PAIR_SAVE_QR || "";
if (savePath && data.qrSvg) {
  fs.writeFileSync(savePath, String(data.qrSvg), { mode: 0o600 });
  console.log("  QR SVG   : saved to " + savePath + " (chmod 600)");
} else if (data.qrSvg) {
  console.log("  QR SVG   : available (" + String(data.qrSvg).length + " bytes; pass --save-qr /tmp/pair.svg to save)");
}
'
}

main() {
  parse_args "$@"
  case "$COMMAND" in
    setup-remote) cmd_setup_remote ;;
    start)               cmd_start ;;
    stop)                cmd_stop ;;
    restart)             cmd_restart ;;
    status)              cmd_status ;;
    install-autostart)   cmd_install_autostart ;;
    uninstall-autostart) cmd_uninstall_autostart ;;
    autostart-status)    cmd_autostart_status ;;
    logs)                cmd_logs ;;
    set-password) cmd_set_password ;;
    pair)         cmd_pair ;;
    _supervise)   cmd_supervise ;;
    help)         usage ;;
    *)            die "Unsupported command: $COMMAND" ;;
  esac
}

main "$@"
