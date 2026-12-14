#!/usr/bin/env python3
"""
Zero-dependency PTY helper for Agent Workbench built-in interactive terminal.
Uses Python 3 standard library only (pty, termios, fcntl, select, signal, json).

Protocol (--protocol json, default):
  stdin  : newline-delimited JSON control/input frames:
             {"type":"input","data":"ls\n"}
             {"type":"input","data_b64":"..."}
             {"type":"resize","cols":120,"rows":32}
             {"type":"signal","signal":"SIGINT"}
             {"type":"close"}
  stdout : raw PTY output bytes (unbuffered)
  stderr : helper diagnostics only
"""

import argparse
import base64
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def clamp_int(val, lo, hi, default):
    try:
        n = int(val)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def set_winsize(fd, rows, cols):
    try:
        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    except OSError:
        pass


def write_all_stdout(data):
    if not data:
        return
    view = memoryview(data)
    written = 0
    total = len(data)
    while written < total:
        try:
            n = os.write(1, view[written:])
            if n <= 0:
                break
            written += n
        except BlockingIOError:
            select.select([], [1], [], 0.05)
        except InterruptedError:
            continue
        except OSError as exc:
            if exc.errno in (errno.EPIPE, errno.EBADF):
                break
            raise


def resolve_shell(preferred):
    candidates = []
    if preferred:
        candidates.append(preferred)
    env_shell = os.environ.get("SHELL", "").strip()
    if env_shell:
        candidates.append(env_shell)
    candidates.extend(["/bin/zsh", "/bin/bash", "/bin/sh"])
    for cand in candidates:
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return "/bin/sh"


def decode_wait_status(status):
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 0


def kill_process_group(pgid, sig):
    if pgid <= 0:
        return
    try:
        os.killpg(pgid, sig)
    except ProcessLookupError:
        pass
    except PermissionError:
        try:
            os.kill(pgid, sig)
        except OSError:
            pass
    except OSError:
        pass


def drain_master(master_fd, max_reads=64):
    for _ in range(max_reads):
        try:
            r, _, _ = select.select([master_fd], [], [], 0.02)
            if not r:
                break
            chunk = os.read(master_fd, 16384)
            if not chunk:
                break
            write_all_stdout(chunk)
        except (BlockingIOError, InterruptedError):
            break
        except OSError:
            break


def parse_args():
    parser = argparse.ArgumentParser(description="Agent Workbench PTY helper")
    parser.add_argument("--cwd", default="", help="Working directory for the shell")
    parser.add_argument("--shell", default="", help="Shell executable path")
    parser.add_argument("--cols", type=int, default=100, help="Initial terminal columns")
    parser.add_argument("--rows", type=int, default=30, help="Initial terminal rows")
    parser.add_argument(
        "--protocol",
        choices=("json", "raw"),
        default="json",
        help="Input protocol on stdin (json control channel or raw bytes)",
    )
    parser.add_argument(
        "--cmd",
        default="",
        help="Optional command string to execute via shell -c instead of interactive shell",
    )
    parser.add_argument(
        "--login",
        action="store_true",
        help="Start interactive shell as a login shell",
    )
    parser.add_argument(
        "--env-json",
        default="",
        help="Optional JSON object of additional environment variables",
    )
    return parser.parse_args()


def main():
    args = parse_args()
    cols = clamp_int(args.cols, 20, 400, 100)
    rows = clamp_int(args.rows, 5, 150, 30)
    shell = resolve_shell(args.shell)
    cwd = args.cwd.strip() if args.cwd else os.getcwd()
    if not os.path.isdir(cwd):
        sys.stderr.write("pty-helper: invalid cwd: {}\n".format(cwd))
        sys.stderr.flush()
        return 2

    extra_env = {}
    if args.env_json:
        try:
            parsed = json.loads(args.env_json)
            if isinstance(parsed, dict):
                for k, v in parsed.items():
                    if isinstance(k, str) and k:
                        extra_env[k] = "" if v is None else str(v)
        except ValueError as exc:
            sys.stderr.write("pty-helper: invalid --env-json: {}\n".format(exc))
            sys.stderr.flush()
            return 2

    child_pid, master_fd = pty.fork()
    if child_pid == 0:
        # Child process: owns slave PTY as stdin/stdout/stderr and new session leader
        try:
            os.chdir(cwd)
        except OSError as exc:
            sys.stderr.write("pty-helper: chdir failed: {}\n".format(exc))
            os._exit(126)

        set_winsize(0, rows, cols)

        env = os.environ.copy()
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("COLORTERM", "truecolor")
        if not env.get("LANG") and not env.get("LC_ALL"):
            env["LANG"] = "en_US.UTF-8"
        env["COLUMNS"] = str(cols)
        env["LINES"] = str(rows)
        env.update(extra_env)

        shell_base = os.path.basename(shell)
        if args.cmd:
            argv = [shell, "-c", args.cmd]
        elif shell_base in ("zsh", "bash", "fish"):
            argv = [shell, "-il" if args.login else "-i"]
        else:
            argv = [shell, "-i"]

        try:
            os.execvpe(shell, argv, env)
        except OSError as exc:
            sys.stderr.write("pty-helper: exec failed ({}): {}\n".format(shell, exc))
            os._exit(127)

    # Parent process
    child_pgid = child_pid
    set_winsize(master_fd, rows, cols)
    os.set_blocking(master_fd, False)
    stdin_fd = sys.stdin.fileno()
    stdin_open = True
    try:
        os.set_blocking(stdin_fd, False)
    except OSError:
        pass

    shutdown_state = {"requested": False, "deadline": 0.0, "killed": False}

    def request_graceful_shutdown():
        if not shutdown_state["requested"]:
            shutdown_state["requested"] = True
            shutdown_state["deadline"] = time.monotonic() + 1.5
            kill_process_group(child_pgid, signal.SIGHUP)
            kill_process_group(child_pgid, signal.SIGTERM)

    def handle_parent_signal(signum, _frame):
        request_graceful_shutdown()

    signal.signal(signal.SIGTERM, handle_parent_signal)
    signal.signal(signal.SIGINT, handle_parent_signal)
    signal.signal(signal.SIGHUP, handle_parent_signal)

    stdin_buf = b""
    pty_write_buf = bytearray()
    child_exit_status = None

    sig_map = {
        "SIGINT": signal.SIGINT,
        "SIGTERM": signal.SIGTERM,
        "SIGHUP": signal.SIGHUP,
        "SIGKILL": signal.SIGKILL,
        "SIGQUIT": signal.SIGQUIT,
        "SIGWINCH": signal.SIGWINCH,
    }

    def process_json_line(raw_line):
        line = raw_line.strip()
        if not line:
            return
        try:
            msg = json.loads(line.decode("utf-8", errors="replace"))
        except ValueError:
            return
        if not isinstance(msg, dict):
            return
        msg_type = msg.get("type")
        if msg_type == "input":
            if isinstance(msg.get("data_b64"), str):
                try:
                    pty_write_buf.extend(base64.b64decode(msg["data_b64"]))
                except ValueError:
                    pass
            elif "data" in msg and msg["data"] is not None:
                pty_write_buf.extend(str(msg["data"]).encode("utf-8", errors="replace"))
        elif msg_type == "resize":
            next_cols = clamp_int(msg.get("cols"), 20, 400, cols)
            next_rows = clamp_int(msg.get("rows"), 5, 150, rows)
            set_winsize(master_fd, next_rows, next_cols)
            kill_process_group(child_pgid, signal.SIGWINCH)
        elif msg_type == "signal":
            sig_name = str(msg.get("signal") or "").upper()
            sig_num = sig_map.get(sig_name)
            if sig_num is not None:
                kill_process_group(child_pgid, sig_num)
        elif msg_type == "close":
            request_graceful_shutdown()

    try:
        while True:
            # Reap child non-blocking
            if child_exit_status is None:
                try:
                    pid, st = os.waitpid(child_pid, os.WNOHANG)
                    if pid == child_pid:
                        child_exit_status = st
                        drain_master(master_fd)
                        break
                except ChildProcessError:
                    child_exit_status = 0
                    break

            # Escalate to SIGKILL if graceful shutdown timed out
            if shutdown_state["requested"] and not shutdown_state["killed"]:
                if time.monotonic() >= shutdown_state["deadline"]:
                    shutdown_state["killed"] = True
                    kill_process_group(child_pgid, signal.SIGKILL)

            rlist = [master_fd]
            if stdin_open:
                rlist.append(stdin_fd)
            wlist = [master_fd] if pty_write_buf else []

            try:
                readable, writable, _ = select.select(rlist, wlist, [], 0.1)
            except InterruptedError:
                continue
            except OSError:
                break

            if master_fd in readable:
                try:
                    chunk = os.read(master_fd, 16384)
                    if not chunk:
                        break
                    write_all_stdout(chunk)
                except BlockingIOError:
                    pass
                except OSError as exc:
                    if exc.errno == errno.EIO:
                        break
                    if exc.errno != errno.EINTR:
                        break

            if master_fd in writable and pty_write_buf:
                try:
                    n = os.write(master_fd, pty_write_buf)
                    if n > 0:
                        del pty_write_buf[:n]
                except BlockingIOError:
                    pass
                except OSError:
                    pty_write_buf.clear()

            if stdin_open and stdin_fd in readable:
                try:
                    data = os.read(stdin_fd, 16384)
                except BlockingIOError:
                    data = None
                except OSError:
                    data = b""

                if data == b"":
                    stdin_open = False
                    if args.protocol == "json" and stdin_buf.strip():
                        process_json_line(stdin_buf)
                        stdin_buf = b""
                    request_graceful_shutdown()
                elif data:
                    if args.protocol == "raw":
                        pty_write_buf.extend(data)
                    else:
                        stdin_buf += data
                        while True:
                            nl_idx = stdin_buf.find(b"\n")
                            if nl_idx < 0:
                                break
                            raw_line = stdin_buf[:nl_idx]
                            stdin_buf = stdin_buf[nl_idx + 1 :]
                            process_json_line(raw_line)
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass

        if child_exit_status is None:
            request_graceful_shutdown()
            wait_deadline = time.monotonic() + 2.0
            while time.monotonic() < wait_deadline:
                try:
                    pid, st = os.waitpid(child_pid, os.WNOHANG)
                    if pid == child_pid:
                        child_exit_status = st
                        break
                except ChildProcessError:
                    child_exit_status = 0
                    break
                time.sleep(0.03)
            if child_exit_status is None:
                kill_process_group(child_pgid, signal.SIGKILL)
                try:
                    _, child_exit_status = os.waitpid(child_pid, 0)
                except ChildProcessError:
                    child_exit_status = 0

    return decode_wait_status(child_exit_status or 0)


if __name__ == "__main__":
    sys.exit(main())
