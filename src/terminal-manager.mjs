import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { stripRuntimeBridgeEnv } from "./runtime-profile.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HELPER_PATH = path.resolve(__dirname, "..", "scripts", "pty-helper.py");

export const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024;
export const DEFAULT_MAX_TERMINALS_PER_CHAT = 8;
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_EXITED_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_IDLE_CHECK_INTERVAL_MS = 60 * 1000;

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function clampInt(value, lo, hi, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

function buildCleanTerminalEnv(extraEnv = {}, { stripBridgeEnv = true } = {}) {
  const baseSource = stripBridgeEnv ? stripRuntimeBridgeEnv(process.env) : process.env;
  const env = {};
  for (const [k, v] of Object.entries(baseSource)) {
    if (v === undefined) continue;
    env[k] = v;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "AgentWorkbench";
  if (!env.LANG && !env.LC_ALL) {
    env.LANG = "en_US.UTF-8";
  }
  if (extraEnv && typeof extraEnv === "object") {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof k !== "string" || !k) continue;
      if (v === undefined || v === null) delete env[k];
      else env[k] = String(v);
    }
  }
  return env;
}

function resolveTerminalCwd(rawCwd) {
  const trimmed = String(rawCwd || "").trim();
  if (!trimmed) {
    return process.cwd();
  }
  let expanded = trimmed;
  if (expanded === "~") expanded = os.homedir();
  else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(os.homedir(), expanded.slice(2));
  }
  const resolved = path.resolve(expanded);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw createHttpError(`终端工作目录不存在: ${resolved}`, 400);
  }
  if (!stat.isDirectory()) {
    throw createHttpError(`终端工作目录不是有效文件夹: ${resolved}`, 400);
  }
  return resolved;
}

/**
 * Fixed-capacity UTF-8 text ring buffer keeping the latest `maxBytes` of terminal output.
 */
class TextRingBuffer {
  constructor(maxBytes = DEFAULT_MAX_BUFFER_BYTES) {
    this.maxBytes = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_BUFFER_BYTES);
    this.chunks = []; // { text, bytes }
    this.totalBytes = 0;
    this.truncated = false;
  }

  append(text) {
    const str = String(text || "");
    if (!str) return;
    const bytes = Buffer.byteLength(str, "utf8");
    if (bytes >= this.maxBytes) {
      // Retain only the tail `maxBytes` (sliced cleanly on UTF-8 boundary)
      const buf = Buffer.from(str, "utf8");
      const tailBuf = buf.subarray(buf.length - this.maxBytes);
      // Skip any leading UTF-8 continuation bytes (0b10xxxxxx)
      let start = 0;
      while (start < tailBuf.length && (tailBuf[start] & 0xc0) === 0x80) {
        start++;
      }
      const cleanTail = tailBuf.subarray(start).toString("utf8");
      this.chunks = cleanTail ? [{ text: cleanTail, bytes: Buffer.byteLength(cleanTail, "utf8") }] : [];
      this.totalBytes = this.chunks.length ? this.chunks[0].bytes : 0;
      this.truncated = true;
      return;
    }

    this.chunks.push({ text: str, bytes });
    this.totalBytes += bytes;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const head = this.chunks[0];
      if (head.bytes <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.bytes;
        this.truncated = true;
      } else {
        const buf = Buffer.from(head.text, "utf8");
        let cut = overflow;
        while (cut < buf.length && (buf[cut] & 0xc0) === 0x80) {
          cut++;
        }
        const trimmed = buf.subarray(cut).toString("utf8");
        const nextBytes = Buffer.byteLength(trimmed, "utf8");
        this.totalBytes -= head.bytes - nextBytes;
        if (nextBytes === 0) {
          this.chunks.shift();
        } else {
          head.text = trimmed;
          head.bytes = nextBytes;
        }
        this.truncated = true;
        break;
      }
    }
  }

  toString() {
    if (this.chunks.length === 0) return "";
    if (this.chunks.length === 1) return this.chunks[0].text;
    return this.chunks.map((c) => c.text).join("");
  }

  clear() {
    this.chunks = [];
    this.totalBytes = 0;
  }
}

export class TerminalManager {
  constructor(options = {}) {
    this.maxBufferBytes = Math.max(1024, Number(options.maxBufferBytes) || DEFAULT_MAX_BUFFER_BYTES);
    this.maxTerminalsPerChat = Math.max(1, Number(options.maxTerminalsPerChat) || DEFAULT_MAX_TERMINALS_PER_CHAT);
    this.idleTimeoutMs = Math.max(1000, Number(options.idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS);
    this.exitedTtlMs = Math.max(500, Number(options.exitedTtlMs) || Math.min(DEFAULT_EXITED_TTL_MS, this.idleTimeoutMs));
    this.idleCheckIntervalMs = Math.max(
      500,
      Number(options.idleCheckIntervalMs) || Math.min(DEFAULT_IDLE_CHECK_INTERVAL_MS, Math.max(1000, Math.floor(this.idleTimeoutMs / 2))),
    );
    this.helperPath = options.helperPath || DEFAULT_HELPER_PATH;
    this.pythonBin = options.pythonBin || "python3";
    this.defaultShell = options.defaultShell || "";
    this.stripBridgeEnv = options.stripBridgeEnv !== false;

    this._chats = new Map(); // chatId -> Map<termId, TerminalSession>
    this._listeners = new Set();
    this._seq = 1;
    this._closed = false;

    this._idleTimer = setInterval(() => {
      this.reapIdleTerminals();
    }, this.idleCheckIntervalMs);
    this._idleTimer.unref?.();
  }

  onEvent(fn) {
    if (typeof fn !== "function") {
      throw new TypeError("onEvent listener must be a function");
    }
    this._listeners.add(fn);
    return () => {
      this._listeners.delete(fn);
    };
  }

  _emit(event) {
    for (const fn of [...this._listeners]) {
      try {
        fn(event);
      } catch {
        // Never allow listener errors to break PTY streaming
      }
    }
  }

  _formatSession(session) {
    return {
      id: session.termId,
      termId: session.termId,
      chatId: session.chatId,
      title: session.title,
      cwd: session.cwd,
      shell: session.shell,
      cols: session.cols,
      rows: session.rows,
      status: session.status,
      pid: session.pid,
      exitCode: session.exitCode,
      signal: session.signal,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
      exitedAt: session.exitedAt,
      bufferBytes: session.ring.totalBytes,
      truncated: session.ring.truncated,
    };
  }

  _getSession(chatId, termId) {
    const cid = String(chatId || "").trim();
    const tid = String(termId || "").trim();
    const map = cid ? this._chats.get(cid) : null;
    const session = map && tid ? map.get(tid) : null;
    if (!session) {
      throw createHttpError(`终端会话不存在: ${tid || "(empty)"}`, 404);
    }
    return session;
  }

  _sendControl(session, payload) {
    if (!session?.child?.stdin || session.child.stdin.destroyed || !session.child.stdin.writable) {
      return false;
    }
    try {
      session.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  createTerminal({ chatId, cwd, cols = 100, rows = 30, title, shell, env, cmd } = {}) {
    if (this._closed) {
      throw createHttpError("TerminalManager 已关闭", 503);
    }
    const cid = String(chatId || "").trim();
    if (!cid) {
      throw createHttpError("缺少 chatId 参数", 400);
    }
    if (!fs.existsSync(this.helperPath)) {
      throw createHttpError(`PTY helper 不存在: ${this.helperPath}`, 500);
    }

    const resolvedCwd = resolveTerminalCwd(cwd);
    const normCols = clampInt(cols, 20, 400, 100);
    const normRows = clampInt(rows, 5, 150, 30);

    let chatMap = this._chats.get(cid);
    if (!chatMap) {
      chatMap = new Map();
      this._chats.set(cid, chatMap);
    }

    // Prune exited sessions first if near limit
    if (chatMap.size >= this.maxTerminalsPerChat) {
      for (const [tid, s] of chatMap.entries()) {
        if (s.status === "exited") {
          chatMap.delete(tid);
          if (chatMap.size < this.maxTerminalsPerChat) break;
        }
      }
    }
    if (chatMap.size >= this.maxTerminalsPerChat) {
      throw createHttpError(`当前对话终端数量已达上限 (${this.maxTerminalsPerChat})，请先关闭闲置终端`, 429);
    }

    const seqNum = this._seq++;
    const termId = `term_${Date.now()}_${seqNum}`;
    const chosenShell = String(shell || this.defaultShell || process.env.SHELL || "/bin/zsh").trim();
    const resolvedTitle = String(title || "").trim() || `终端 ${chatMap.size + 1}`;
    const now = Date.now();

    const helperArgs = [
      "-u",
      this.helperPath,
      "--protocol",
      "json",
      "--cwd",
      resolvedCwd,
      "--cols",
      String(normCols),
      "--rows",
      String(normRows),
    ];
    if (chosenShell) {
      helperArgs.push("--shell", chosenShell);
    }
    if (cmd) {
      helperArgs.push("--cmd", String(cmd));
    }

    const spawnEnv = buildCleanTerminalEnv(env, { stripBridgeEnv: this.stripBridgeEnv });
    const child = spawn(this.pythonBin, helperArgs, {
      cwd: resolvedCwd,
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const session = {
      termId,
      chatId: cid,
      title: resolvedTitle,
      cwd: resolvedCwd,
      shell: chosenShell,
      cols: normCols,
      rows: normRows,
      status: "running",
      pid: child.pid || null,
      exitCode: null,
      signal: null,
      createdAt: now,
      lastActivityAt: now,
      exitedAt: null,
      outputSeq: 0,
      closing: false,
      exitEmitted: false,
      ring: new TextRingBuffer(this.maxBufferBytes),
      decoder: new StringDecoder("utf8"),
      stderrTail: "",
      child,
      killTimer: null,
      subscribers: new Set(),
    };

    chatMap.set(termId, session);

    const emitToSessionSubscribers = (event) => {
      if (!session.subscribers || session.subscribers.size === 0) return;
      for (const fn of [...session.subscribers]) {
        try {
          fn(event);
        } catch {
          // Never allow subscriber errors to break PTY streaming
        }
      }
    };

    const pushOutput = (text) => {
      if (!text) return;
      session.lastActivityAt = Date.now();
      session.ring.append(text);
      session.outputSeq += 1;
      const ev = {
        type: "terminal_output",
        chatId: session.chatId,
        termId: session.termId,
        data: text,
        seq: session.outputSeq,
        ts: session.lastActivityAt,
      };
      emitToSessionSubscribers(ev);
      this._emit(ev);
    };

    child.stdout.on("data", (chunk) => {
      const decoded = session.decoder.write(chunk);
      pushOutput(decoded);
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      session.stderrTail = (session.stderrTail + text).slice(-2048);
    });

    const finalizeExit = (code, sig) => {
      if (session.killTimer) {
        clearTimeout(session.killTimer);
        session.killTimer = null;
      }
      const remaining = session.decoder.end();
      if (remaining) {
        pushOutput(remaining);
      }
      if (session.exitEmitted) return;
      session.exitEmitted = true;
      session.status = "exited";
      session.exitCode = typeof code === "number" ? code : null;
      session.signal = sig || null;
      session.exitedAt = Date.now();
      session.lastActivityAt = session.exitedAt;
      const ev = {
        type: "terminal_exit",
        chatId: session.chatId,
        termId: session.termId,
        exitCode: session.exitCode,
        signal: session.signal,
        exitedAt: session.exitedAt,
        ts: session.exitedAt,
      };
      emitToSessionSubscribers(ev);
      this._emit(ev);
      session.subscribers.clear();
    };

    child.on("error", (err) => {
      pushOutput(`\r\n[PTY 启动失败: ${err.message}]\r\n`);
      finalizeExit(1, null);
    });

    child.on("close", (code, sig) => {
      finalizeExit(code, sig);
    });

    return this._formatSession(session);
  }

  listTerminals(chatId) {
    if (chatId === undefined || chatId === null) {
      const all = [];
      for (const chatMap of this._chats.values()) {
        for (const s of chatMap.values()) {
          all.push(this._formatSession(s));
        }
      }
      return all.sort((a, b) => a.createdAt - b.createdAt);
    }
    const cid = String(chatId || "").trim();
    const chatMap = this._chats.get(cid);
    if (!chatMap) return [];
    return [...chatMap.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((s) => this._formatSession(s));
  }

  getBuffer(chatId, termId) {
    const session = this._getSession(chatId, termId);
    return {
      id: session.termId,
      termId: session.termId,
      chatId: session.chatId,
      title: session.title,
      cwd: session.cwd,
      status: session.status,
      cols: session.cols,
      rows: session.rows,
      exitCode: session.exitCode,
      signal: session.signal,
      buffer: session.ring.toString(),
      bytes: session.ring.totalBytes,
      truncated: session.ring.truncated,
      seq: session.outputSeq,
      lastActivityAt: session.lastActivityAt,
    };
  }

  /**
   * Atomically capture the current ring-buffer snapshot and subscribe to live
   * output/exit events for a specific terminal session (gap-free replay + stream).
   */
  subscribeTerminal(chatId, termId, fn) {
    if (typeof fn !== "function") {
      throw new TypeError("subscribeTerminal listener must be a function");
    }
    const session = this._getSession(chatId, termId);
    const snapshot = {
      id: session.termId,
      termId: session.termId,
      chatId: session.chatId,
      title: session.title,
      cwd: session.cwd,
      status: session.status,
      cols: session.cols,
      rows: session.rows,
      exitCode: session.exitCode,
      signal: session.signal,
      buffer: session.ring.toString(),
      bytes: session.ring.totalBytes,
      truncated: session.ring.truncated,
      seq: session.outputSeq,
      lastActivityAt: session.lastActivityAt,
    };
    if (session.status === "running") {
      session.subscribers.add(fn);
    }
    return {
      snapshot,
      unsubscribe: () => {
        session.subscribers.delete(fn);
      },
    };
  }

  writeInput(chatId, termId, data) {
    const session = this._getSession(chatId, termId);
    if (session.status !== "running") {
      throw createHttpError("终端进程已退出，无法继续输入", 409);
    }
    const text = typeof data === "string" ? data : String(data ?? "");
    if (!text) {
      return { ok: true, termId: session.termId, bytes: 0 };
    }
    session.lastActivityAt = Date.now();
    const sent = this._sendControl(session, { type: "input", data: text });
    if (!sent) {
      throw createHttpError("终端输入通道已关闭", 409);
    }
    return {
      ok: true,
      termId: session.termId,
      bytes: Buffer.byteLength(text, "utf8"),
    };
  }

  resize(chatId, termId, cols, rows) {
    const session = this._getSession(chatId, termId);
    const nextCols = clampInt(cols, 20, 400, session.cols);
    const nextRows = clampInt(rows, 5, 150, session.rows);
    session.cols = nextCols;
    session.rows = nextRows;
    session.lastActivityAt = Date.now();
    if (session.status === "running") {
      this._sendControl(session, { type: "resize", cols: nextCols, rows: nextRows });
    }
    return {
      ok: true,
      termId: session.termId,
      cols: nextCols,
      rows: nextRows,
    };
  }

  _terminateSession(session) {
    if (!session || session.closing) return;
    session.closing = true;
    const child = session.child;
    if (session.status === "running" && child) {
      this._sendControl(session, { type: "close" });
      try {
        child.stdin?.end();
      } catch {
        // Ignore
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
      session.killTimer = setTimeout(() => {
        if (session.status === "running") {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }
      }, 1500);
      session.killTimer.unref?.();
    }
  }

  closeTerminal(chatId, termId) {
    const cid = String(chatId || "").trim();
    const tid = String(termId || "").trim();
    const chatMap = cid ? this._chats.get(cid) : null;
    const session = chatMap && tid ? chatMap.get(tid) : null;
    if (!session) {
      return { ok: true, termId: tid, closed: false };
    }
    chatMap.delete(tid);
    if (chatMap.size === 0) {
      this._chats.delete(cid);
    }
    this._terminateSession(session);
    return { ok: true, termId: tid, closed: true };
  }

  closeChatTerminals(chatId) {
    const cid = String(chatId || "").trim();
    const chatMap = cid ? this._chats.get(cid) : null;
    if (!chatMap) {
      return { ok: true, chatId: cid, closedCount: 0 };
    }
    const sessions = [...chatMap.values()];
    this._chats.delete(cid);
    for (const s of sessions) {
      this._terminateSession(s);
    }
    return { ok: true, chatId: cid, closedCount: sessions.length };
  }

  reapIdleTerminals(now = Date.now()) {
    let reaped = 0;
    for (const [cid, chatMap] of [...this._chats.entries()]) {
      for (const [tid, session] of [...chatMap.entries()]) {
        const idleMs = now - session.lastActivityAt;
        const limitMs = session.status === "exited" ? this.exitedTtlMs : this.idleTimeoutMs;
        if (idleMs >= limitMs) {
          chatMap.delete(tid);
          this._terminateSession(session);
          reaped += 1;
        }
      }
      if (chatMap.size === 0) {
        this._chats.delete(cid);
      }
    }
    return reaped;
  }

  closeAll() {
    this._closed = true;
    if (this._idleTimer) {
      clearInterval(this._idleTimer);
      this._idleTimer = null;
    }
    let closedCount = 0;
    for (const cid of [...this._chats.keys()]) {
      const res = this.closeChatTerminals(cid);
      closedCount += res.closedCount;
    }
    return { ok: true, closedCount };
  }
}

export default TerminalManager;
