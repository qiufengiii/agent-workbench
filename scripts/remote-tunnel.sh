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
  stop            Stop the local Mac tunnel supervisor (--all also stops remote forwarder).
  restart         Restart the local Mac tunnel supervisor (--all also re-deploys forwarder).
  status          Check local tunnel PID, Mac ports, remote /__forwarder_health, and
                  end-to-end http://<entry>:<port>/auth/status.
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
      --public-base-url <url>   Public entry base URL (default: http://<public-host>:<remote-listen-port>)
      --remote-listen-port <p>  Remote forwarder HTTP listen port (release: 18765, dev: 18766)
      --remote-tunnel-port <p>  Remote loopback SSH reverse-forward port (release: 18769, dev: 18770)
      --local-tunnel-port <p>   Local Mac force-auth tunnel port (release: 18767, dev: 18768)
      --local-admin-port <p>    Local Mac admin API port (release: 18765, dev: 18766)
      --remote-dir <dir>        Remote forwarder dir (default: ~/agent-workbench-forwarder)
      --node-bin <path>         Explicit remote Node >= 22 binary path (env: WORKBENCH_REMOTE_NODE)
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
      setup-remote|start|stop|restart|status|logs|set-password|pair|help|_supervise)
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

  if [ -z "$PUBLIC_BASE_URL" ]; then
    if [ -n "$REMOTE_PUBLIC_HOST" ]; then
      PUBLIC_BASE_URL="http://${REMOTE_PUBLIC_HOST}:${REMOTE_LISTEN_PORT}"
    elif [ -n "$SSH_HOST" ]; then
      PUBLIC_BASE_URL="http://${SSH_HOST}:${REMOTE_LISTEN_PORT}"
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
  run_ssh "curl -sf --noproxy '*' --max-time 3 'http://127.0.0.1:${REMOTE_LISTEN_PORT}/__forwarder_health' >/dev/null 2>&1" </dev/null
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

printf '\n===== [remote-tunnel] starting forwarder (%s) 0.0.0.0:%s -> 127.0.0.1:%s node=%s =====\n' \
  "$(date -Iseconds 2>/dev/null || date)" "$LISTEN_PORT" "$TARGET_PORT" "$("$NODE_BIN" -v 2>/dev/null || echo unknown)" >> "$LOG_FILE"

if command -v setsid >/dev/null 2>&1; then
  setsid nohup "$NODE_BIN" "$REMOTE_DIR/remote-forwarder.mjs" \
    --listen-host 0.0.0.0 \
    --listen-port "$LISTEN_PORT" \
    --target-host 127.0.0.1 \
    --target-port "$TARGET_PORT" \
    --pid-file "$PID_FILE" \
    </dev/null >> "$LOG_FILE" 2>&1 &
else
  nohup "$NODE_BIN" "$REMOTE_DIR/remote-forwarder.mjs" \
    --listen-host 0.0.0.0 \
    --listen-port "$LISTEN_PORT" \
    --target-host 127.0.0.1 \
    --target-port "$TARGET_PORT" \
    --pid-file "$PID_FILE" \
    </dev/null >> "$LOG_FILE" 2>&1 &
fi
LAUNCH_PID=$!

HEALTH_JSON=""
i=0
while [ "$i" -lt 25 ]; do
  if ! kill -0 "$LAUNCH_PID" 2>/dev/null; then
    printf '[remote] ERROR: remote-forwarder.mjs exited prematurely. Log tail:\n' >&2
    tail -n 30 "$LOG_FILE" >&2 || true
    exit 1
  fi
  HEALTH_JSON="$(curl -sf --noproxy '*' --max-time 2 "http://127.0.0.1:${LISTEN_PORT}/__forwarder_health" 2>/dev/null || true)"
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
[ -n "$PRIMARY_IP" ] && printf '[remote]   LAN URL  : http://%s:%s\n' "$PRIMARY_IP" "$LISTEN_PORT"
[ -n "$PROXY_URL" ] && printf '[remote]   Proxy URL: %s\n' "$PROXY_URL"
REMOTE_START
  } | run_ssh 'bash -s'
}

cmd_supervise() {
  require_ssh_host
  mkdir -p "$LOCAL_STATE_DIR"
  printf '%s\n' "$$" > "$LOCAL_PID_FILE"

  local stop_requested="0"
  local ssh_pid=""
  local sleep_pid=""

  cleanup_supervisor() {
    stop_requested="1"
    if [ -n "$sleep_pid" ] && kill -0 "$sleep_pid" 2>/dev/null; then
      kill -TERM "$sleep_pid" 2>/dev/null || true
    fi
    if [ -n "$ssh_pid" ] && kill -0 "$ssh_pid" 2>/dev/null; then
      kill -TERM "$ssh_pid" 2>/dev/null || true
      wait "$ssh_pid" 2>/dev/null || true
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
  local extra_opts=()
  if [ -n "${WORKBENCH_SSH_OPTS:-}" ]; then
    # shellcheck disable=SC2206
    extra_opts=(${WORKBENCH_SSH_OPTS})
  fi

  printf '[%s] [supervisor] started (pid=%s) %s remote 127.0.0.1:%s -> local 127.0.0.1:%s\n' \
    "$(date '+%Y-%m-%d %H:%M:%S')" "$$" "$SSH_HOST" "$REMOTE_TUNNEL_PORT" "$LOCAL_TUNNEL_PORT"

  while [ "$stop_requested" = "0" ]; do
    local start_ts
    start_ts="$(date +%s)"
    printf '[%s] [supervisor] connecting reverse SSH tunnel -> %s (-R 127.0.0.1:%s:127.0.0.1:%s)\n' \
      "$(date '+%Y-%m-%d %H:%M:%S')" "$SSH_HOST" "$REMOTE_TUNNEL_PORT" "$LOCAL_TUNNEL_PORT"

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
        "$SSH_HOST" &
    else
      ssh -N -T \
        -o BatchMode=yes \
        -o ConnectTimeout=10 \
        -o ExitOnForwardFailure=yes \
        -o ServerAliveInterval=15 \
        -o ServerAliveCountMax=3 \
        -R "127.0.0.1:${REMOTE_TUNNEL_PORT}:127.0.0.1:${LOCAL_TUNNEL_PORT}" \
        "$SSH_HOST" &
    fi
    ssh_pid=$!
    printf '%s\n' "$ssh_pid" > "$LOCAL_SSH_PID_FILE"

    wait "$ssh_pid" || rc=$?
    ssh_pid=""
    rm -f "$LOCAL_SSH_PID_FILE" 2>/dev/null || true

    if [ "$stop_requested" = "1" ]; then
      break
    fi

    local now_ts elapsed
    now_ts="$(date +%s)"
    elapsed=$((now_ts - start_ts))
    if [ "$elapsed" -ge 30 ]; then
      backoff=2
    fi

    printf '[%s] [supervisor] tunnel exited (code=%s, uptime=%ss); reconnecting in %ss...\n' \
      "$(date '+%Y-%m-%d %H:%M:%S')" "$rc" "$elapsed" "$backoff"

    sleep "$backoff" &
    sleep_pid=$!
    wait "$sleep_pid" 2>/dev/null || true
    sleep_pid=""

    if [ "$stop_requested" = "1" ]; then
      break
    fi

    backoff=$((backoff * 2))
    if [ "$backoff" -gt "$max_backoff" ]; then
      backoff="$max_backoff"
    fi
  done

  cleanup_supervisor
}

cmd_start() {
  require_ssh_host
  require_local_cmd ssh
  require_local_cmd node
  mkdir -p "$LOCAL_STATE_DIR"

  if [ -f "$LOCAL_PID_FILE" ]; then
    local existing_pid
    existing_pid="$(tr -d '[:space:]' < "$LOCAL_PID_FILE" 2>/dev/null || true)"
    if local_pid_matches "$existing_pid" "_supervise"; then
      log "Local tunnel supervisor is already running (pid=$existing_pid). Use 'restart' or 'status'."
      return 0
    fi
    rm -f "$LOCAL_PID_FILE" "$LOCAL_SSH_PID_FILE" 2>/dev/null || true
  fi

  # Ensure remote stateless forwarder is running
  if [ "$REMOTE_MODE" = "nginx" ]; then
    local nginx_health
    nginx_health="$(run_ssh "curl -sf --noproxy '*' --max-time 3 'http://127.0.0.1:${REMOTE_LISTEN_PORT}/__forwarder_health' 2>/dev/null || true" </dev/null)"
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

  # Non-fatal advisory if Mac force-auth tunnel port isn't open yet
  if command -v lsof >/dev/null 2>&1; then
    if ! lsof -nP -iTCP:"$LOCAL_TUNNEL_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
      warn "Local Mac tunnel port 127.0.0.1:${LOCAL_TUNNEL_PORT} is not listening yet."
      warn "Enable remoteAccess.enabled=true & tunnelPort=${LOCAL_TUNNEL_PORT} in agent-workbench so incoming requests succeed."
    fi
  fi

  log "Starting detached reverse SSH tunnel supervisor (remote 127.0.0.1:${REMOTE_TUNNEL_PORT} -> Mac 127.0.0.1:${LOCAL_TUNNEL_PORT})..."

  # Spawn supervisor in its own session (setsid via Node detached:true) so closing parent terminal never kills it.
  local sup_args=(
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
    sup_args+=(--public-host "$REMOTE_PUBLIC_HOST")
  fi
  if [ -n "$PUBLIC_BASE_URL" ]; then
    sup_args+=(--public-base-url "$PUBLIC_BASE_URL")
  fi
  if [ -n "$TUNNEL_NAME" ]; then
    sup_args+=(--name "$TUNNEL_NAME")
  fi
  if [ "$DEV_MODE" = "1" ]; then
    sup_args+=(--dev)
  fi

  WORKBENCH_LOCAL_STATE_DIR="$LOCAL_STATE_DIR" \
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
' "${sup_args[@]}" >/dev/null

  # Wait up to 8s for supervisor + reverse tunnel health
  local i=0
  local connected="0"
  local health_json=""
  while [ "$i" -lt 20 ]; do
    sleep 0.4
    if [ -f "$LOCAL_PID_FILE" ]; then
      local spid
      spid="$(tr -d '[:space:]' < "$LOCAL_PID_FILE" 2>/dev/null || true)"
      if ! local_pid_matches "$spid" "_supervise"; then
        die "Tunnel supervisor exited unexpectedly. Check log: $LOCAL_LOG_FILE"
      fi
    fi
    if [ "$REMOTE_MODE" = "nginx" ]; then
      health_json="$(run_ssh "curl -sf --noproxy '*' --max-time 2 'http://127.0.0.1:${REMOTE_LISTEN_PORT}/auth/status' 2>/dev/null || true" </dev/null)"
      if printf '%s' "$health_json" | grep -q '"authRequired":true'; then
        connected="1"
        break
      fi
    else
      health_json="$(run_ssh "curl -sf --noproxy '*' --max-time 2 'http://127.0.0.1:${REMOTE_LISTEN_PORT}/__forwarder_health' 2>/dev/null || true" </dev/null)"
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
    warn "Tunnel supervisor is running, but /__forwarder_health has not reported tunnelConnected=true yet: ${health_json:-none}"
    warn "Inspect logs with: ./scripts/remote-tunnel.sh$([ "$DEV_MODE" = "1" ] && echo " --dev") logs"
  fi
}

cmd_stop() {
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
  STOP_ALL="$want_all"
  cmd_stop
  if [ "$want_all" = "1" ]; then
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

  local remote_status_ok="1"
  {
    printf 'set -euo pipefail\n'
    emit_remote_helpers
    printf 'REMOTE_DIR_RAW=%q\n' "$REMOTE_DIR"
    printf 'LISTEN_PORT=%q\n' "$REMOTE_LISTEN_PORT"
    cat <<'REMOTE_STAT'
REMOTE_DIR="$(expand_remote_dir "$REMOTE_DIR_RAW")"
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
HEALTH="$(curl -sS --noproxy '*' --max-time 3 "http://127.0.0.1:${LISTEN_PORT}/__forwarder_health" 2>/dev/null || true)"
printf 'Remote Health    : %s\n' "${HEALTH:-UNREACHABLE}"
[ "$ALIVE" = "yes" ] && [ -n "$HEALTH" ]
REMOTE_STAT
  } | run_ssh 'bash -s' || remote_status_ok="0"

  local public_auth=""
  local entry_probe_url=""
  if [ -n "$PUBLIC_BASE_URL" ]; then
    entry_probe_url="${PUBLIC_BASE_URL}/auth/status"
  elif [ -n "$REMOTE_PUBLIC_HOST" ]; then
    entry_probe_url="http://${REMOTE_PUBLIC_HOST}:${REMOTE_LISTEN_PORT}/auth/status"
  fi
  if [ -n "$entry_probe_url" ]; then
    public_auth="$(curl -sS --noproxy '*' --max-time 4 "$entry_probe_url" 2>/dev/null || true)"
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
    start)        cmd_start ;;
    stop)         cmd_stop ;;
    restart)      cmd_restart ;;
    status)       cmd_status ;;
    logs)         cmd_logs ;;
    set-password) cmd_set_password ;;
    pair)         cmd_pair ;;
    _supervise)   cmd_supervise ;;
    help)         usage ;;
    *)            die "Unsupported command: $COMMAND" ;;
  esac
}

main "$@"
