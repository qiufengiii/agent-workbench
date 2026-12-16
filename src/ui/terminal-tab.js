/* ==========================================================================
   Agent Workbench — Native-Grade Interactive PTY Terminal Tab UI
   xterm.js + Zero-Dependency RFC 6455 WebSocket PTY + Serialized HTTP Fallback
   Exposed on window.WorkbenchTerminalTab (mount, unmount, fit, handleEvent)
   ========================================================================== */

(function () {
  "use strict";

  const MAX_SCROLLBACK_LINES = 1500;
  const XTERM_SCROLLBACK = 5000;
  const MAX_QUOTE_FALLBACK_LINES = 40;
  const MAX_WS_RECONNECT_ATTEMPTS = 5;

  const TERMINAL_FONT_FAMILY =
    '"SF Mono", Menlo, Monaco, "JetBrains Mono", ui-monospace, Consolas, monospace';
  const TERMINAL_FONT_SIZE = 12.5;
  const TERMINAL_LINE_HEIGHT = 1.38;

  // Dark theme: calm #0d0d10 canvas with soft ANSI 16 colors
  const XTERM_THEME_DARK = Object.freeze({
    background: "#0d0d10",
    foreground: "#e4e4e7",
    cursor: "#e4e4e7",
    cursorAccent: "#0d0d10",
    selectionBackground: "rgba(255, 255, 255, 0.18)",
    selectionInactiveBackground: "rgba(255, 255, 255, 0.10)",
    black: "#27272a",
    red: "#f87171",
    green: "#4ade80",
    yellow: "#fbbf24",
    blue: "#60a5fa",
    magenta: "#c084fc",
    cyan: "#22d3ee",
    white: "#d4d4d8",
    brightBlack: "#71717a",
    brightRed: "#fca5a5",
    brightGreen: "#86efac",
    brightYellow: "#fde047",
    brightBlue: "#93c5fd",
    brightMagenta: "#d8b4fe",
    brightCyan: "#67e8f9",
    brightWhite: "#fafafa",
  });

  // Light theme: clean #fafafa paper canvas with crisp dark carbon text & readable ANSI 16
  const XTERM_THEME_LIGHT = Object.freeze({
    background: "#fafafa",
    foreground: "#18181b",
    cursor: "#18181b",
    cursorAccent: "#fafafa",
    selectionBackground: "rgba(24, 24, 27, 0.14)",
    selectionInactiveBackground: "rgba(24, 24, 27, 0.08)",
    black: "#18181b",
    red: "#dc2626",
    green: "#15803d",
    yellow: "#b45309",
    blue: "#1d4ed8",
    magenta: "#7e22ce",
    cyan: "#0e7490",
    white: "#d4d4d8",
    brightBlack: "#71717a",
    brightRed: "#b91c1c",
    brightGreen: "#166534",
    brightYellow: "#a16207",
    brightBlue: "#2563eb",
    brightMagenta: "#9333ea",
    brightCyan: "#0891b2",
    brightWhite: "#f4f4f5",
  });

  const ANSI_STD_COLORS = [
    "#18181b", "#dc2626", "#16a34a", "#d97706",
    "#2563eb", "#9333ea", "#0891b2", "#d4d4d8",
  ];
  const ANSI_BRIGHT_COLORS = [
    "#71717a", "#f87171", "#4ade80", "#fbbf24",
    "#60a5fa", "#c084fc", "#22d3ee", "#fafafa",
  ];

  const TERM_SVG = {
    plus: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    close: '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    quote: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>',
    clear: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
  };

  function isDarkThemeActive() {
    try {
      return Boolean(document?.documentElement?.classList?.contains?.("dark"));
    } catch {
      return true;
    }
  }

  function getActiveXtermTheme() {
    return isDarkThemeActive() ? XTERM_THEME_DARK : XTERM_THEME_LIGHT;
  }

  function escHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function stripAnsi(raw) {
    return String(raw || "")
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .replace(/\x1b[@-Z\\-_]/g, "")
      .replace(/\r/g, "");
  }

  function ansi256ToHex(n) {
    const idx = Number(n);
    if (!Number.isInteger(idx) || idx < 0 || idx > 255) return "";
    if (idx < 8) return ANSI_STD_COLORS[idx];
    if (idx < 16) return ANSI_BRIGHT_COLORS[idx - 8];
    if (idx >= 232) {
      const gray = 8 + (idx - 232) * 10;
      const h = gray.toString(16).padStart(2, "0");
      return `#${h}${h}${h}`;
    }
    const c = idx - 16;
    const r = Math.floor(c / 36);
    const g = Math.floor((c % 36) / 6);
    const b = c % 6;
    const steps = [0, 95, 135, 175, 215, 255];
    return `rgb(${steps[r]},${steps[g]},${steps[b]})`;
  }

  function cloneStyle(st) {
    return {
      fg: st.fg,
      bg: st.bg,
      bold: st.bold,
      dim: st.dim,
      italic: st.italic,
      underline: st.underline,
      inverse: st.inverse,
      strike: st.strike,
    };
  }

  function defaultStyle() {
    return {
      fg: "",
      bg: "",
      bold: false,
      dim: false,
      italic: false,
      underline: false,
      inverse: false,
      strike: false,
    };
  }

  function sameStyle(a, b) {
    return (
      a.fg === b.fg &&
      a.bg === b.bg &&
      a.bold === b.bold &&
      a.dim === b.dim &&
      a.italic === b.italic &&
      a.underline === b.underline &&
      a.inverse === b.inverse &&
      a.strike === b.strike
    );
  }

  function applySgrParams(style, params) {
    const nums = params.length ? params : [0];
    for (let i = 0; i < nums.length; i++) {
      const code = nums[i];
      if (code === 0) {
        Object.assign(style, defaultStyle());
      } else if (code === 1) style.bold = true;
      else if (code === 2) style.dim = true;
      else if (code === 3) style.italic = true;
      else if (code === 4) style.underline = true;
      else if (code === 7) style.inverse = true;
      else if (code === 9) style.strike = true;
      else if (code === 22) { style.bold = false; style.dim = false; }
      else if (code === 23) style.italic = false;
      else if (code === 24) style.underline = false;
      else if (code === 27) style.inverse = false;
      else if (code === 29) style.strike = false;
      else if (code >= 30 && code <= 37) style.fg = ANSI_STD_COLORS[code - 30];
      else if (code === 39) style.fg = "";
      else if (code >= 40 && code <= 47) style.bg = ANSI_STD_COLORS[code - 40];
      else if (code === 49) style.bg = "";
      else if (code >= 90 && code <= 97) style.fg = ANSI_BRIGHT_COLORS[code - 90];
      else if (code >= 100 && code <= 107) style.bg = ANSI_BRIGHT_COLORS[code - 100];
      else if (code === 38 || code === 48) {
        const isFg = code === 38;
        const mode = nums[i + 1];
        if (mode === 5 && i + 2 < nums.length) {
          const color = ansi256ToHex(nums[i + 2]);
          if (color) {
            if (isFg) style.fg = color;
            else style.bg = color;
          }
          i += 2;
        } else if (mode === 2 && i + 4 < nums.length) {
          const r = Math.max(0, Math.min(255, nums[i + 2] || 0));
          const g = Math.max(0, Math.min(255, nums[i + 3] || 0));
          const b = Math.max(0, Math.min(255, nums[i + 4] || 0));
          const rgb = `rgb(${r},${g},${b})`;
          if (isFg) style.fg = rgb;
          else style.bg = rgb;
          i += 4;
        }
      }
    }
  }

  function styleToAttr(st) {
    const css = [];
    let fg = st.fg;
    let bg = st.bg;
    if (st.inverse) {
      const tmp = fg;
      fg = bg || "#0d0d10";
      bg = tmp || "#e4e4e7";
    }
    if (fg) css.push(`color:${fg}`);
    if (bg) css.push(`background:${bg}`);
    if (st.bold) css.push("font-weight:650");
    if (st.dim) css.push("opacity:0.65");
    if (st.italic) css.push("font-style:italic");
    if (st.underline && st.strike) css.push("text-decoration:underline line-through");
    else if (st.underline) css.push("text-decoration:underline");
    else if (st.strike) css.push("text-decoration:line-through");
    return css.length ? ` style="${css.join(";")}"` : "";
  }

  /**
   * Lightweight fallback ANSI / VT100 terminal screen model when window.Terminal
   * (xterm.js) is unavailable (e.g. headless DOM unit tests).
   */
  class TerminalScreen {
    constructor(maxLines = MAX_SCROLLBACK_LINES) {
      this.maxLines = maxLines;
      this.lines = [[]];
      this.row = 0;
      this.col = 0;
      this.style = defaultStyle();
      this._pendingEsc = "";
    }

    reset() {
      this.lines = [[]];
      this.row = 0;
      this.col = 0;
      this.style = defaultStyle();
      this._pendingEsc = "";
    }

    _ensureRow(r) {
      while (this.lines.length <= r) {
        this.lines.push([]);
      }
      if (this.lines.length > this.maxLines) {
        const drop = this.lines.length - this.maxLines;
        this.lines.splice(0, drop);
        this.row = Math.max(0, this.row - drop);
      }
    }

    _putChar(ch) {
      this._ensureRow(this.row);
      const line = this.lines[this.row];
      while (line.length < this.col) {
        line.push({ ch: " ", style: defaultStyle() });
      }
      line[this.col] = { ch, style: cloneStyle(this.style) };
      this.col += 1;
    }

    feed(chunk) {
      const input = this._pendingEsc + String(chunk || "");
      this._pendingEsc = "";
      const len = input.length;
      let i = 0;

      while (i < len) {
        const ch = input[i];

        if (ch === "\x1b") {
          if (i + 1 >= len) {
            this._pendingEsc = input.slice(i);
            break;
          }
          const next = input[i + 1];

          if (next === "]") {
            let end = -1;
            let endLen = 0;
            for (let j = i + 2; j < len; j++) {
              if (input[j] === "\x07") {
                end = j;
                endLen = 1;
                break;
              }
              if (input[j] === "\x1b" && j + 1 < len && input[j + 1] === "\\") {
                end = j;
                endLen = 2;
                break;
              }
            }
            if (end < 0) {
              if (len - i < 512) {
                this._pendingEsc = input.slice(i);
                break;
              }
              i += 2;
              continue;
            }
            i = end + endLen;
            continue;
          }

          if (next === "[") {
            let j = i + 2;
            while (j < len && input.charCodeAt(j) >= 0x20 && input.charCodeAt(j) <= 0x3f) {
              j++;
            }
            if (j >= len) {
              if (len - i < 64) {
                this._pendingEsc = input.slice(i);
                break;
              }
              i += 2;
              continue;
            }
            const rawParams = input.slice(i + 2, j);
            const finalByte = input[j];
            this._handleCsi(rawParams, finalByte);
            i = j + 1;
            continue;
          }

          if (next === "(" || next === ")" || next === "#" || next === "%" || next === "*" || next === "+") {
            if (i + 2 >= len) {
              this._pendingEsc = input.slice(i);
              break;
            }
            i += 3;
            continue;
          }
          i += 2;
          continue;
        }

        if (ch === "\r") {
          this.col = 0;
          i++;
          continue;
        }
        if (ch === "\n") {
          this.row += 1;
          this.col = 0;
          this._ensureRow(this.row);
          i++;
          continue;
        }
        if (ch === "\b" || ch === "\x08") {
          if (this.col > 0) this.col -= 1;
          i++;
          continue;
        }
        if (ch === "\t") {
          const spaces = 8 - (this.col % 8);
          for (let s = 0; s < spaces; s++) this._putChar(" ");
          i++;
          continue;
        }
        if (ch === "\x07" || ch === "\x00") {
          i++;
          continue;
        }
        if (ch.charCodeAt(0) < 0x20) {
          i++;
          continue;
        }

        this._putChar(ch);
        i++;
      }
    }

    _handleCsi(rawParams, cmd) {
      if (rawParams.startsWith("?") || rawParams.startsWith(">")) {
        return;
      }
      const nums = rawParams
        ? rawParams.split(";").map((s) => (s === "" ? 0 : parseInt(s, 10) || 0))
        : [];

      if (cmd === "m") {
        applySgrParams(this.style, nums);
      } else if (cmd === "K") {
        const mode = nums[0] || 0;
        this._ensureRow(this.row);
        const line = this.lines[this.row];
        if (mode === 0) {
          line.length = Math.min(line.length, this.col);
        } else if (mode === 1) {
          for (let k = 0; k < Math.min(line.length, this.col + 1); k++) {
            line[k] = { ch: " ", style: defaultStyle() };
          }
        } else if (mode === 2) {
          line.length = 0;
        }
      } else if (cmd === "J") {
        const mode = nums[0] || 0;
        if (mode === 2 || mode === 3) {
          this.lines = [[]];
          this.row = 0;
          this.col = 0;
        } else if (mode === 0) {
          this._ensureRow(this.row);
          this.lines[this.row].length = Math.min(this.lines[this.row].length, this.col);
          this.lines.length = this.row + 1;
        }
      } else if (cmd === "G") {
        const targetCol = Math.max(1, nums[0] || 1) - 1;
        this.col = targetCol;
      } else if (cmd === "C") {
        this.col += Math.max(1, nums[0] || 1);
      } else if (cmd === "D") {
        this.col = Math.max(0, this.col - Math.max(1, nums[0] || 1));
      } else if (cmd === "A") {
        this.row = Math.max(0, this.row - Math.max(1, nums[0] || 1));
      } else if (cmd === "B") {
        this.row += Math.max(1, nums[0] || 1);
        this._ensureRow(this.row);
      } else if (cmd === "H" || cmd === "f") {
        if (!rawParams || (nums[0] <= 1 && (nums[1] || 1) <= 1)) {
          this.col = 0;
        }
      }
    }

    renderHtml() {
      const out = [];
      for (let r = 0; r < this.lines.length; r++) {
        const line = this.lines[r];
        if (!line.length) {
          out.push("");
          continue;
        }
        let html = "";
        let runText = "";
        let runStyle = line[0].style;
        const flush = () => {
          if (!runText) return;
          const attr = styleToAttr(runStyle);
          html += attr ? `<span${attr}>${escHtml(runText)}</span>` : escHtml(runText);
          runText = "";
        };
        for (let c = 0; c < line.length; c++) {
          const cell = line[c];
          if (!sameStyle(cell.style, runStyle)) {
            flush();
            runStyle = cell.style;
          }
          runText += cell.ch;
        }
        flush();
        out.push(html);
      }
      return out.join("\n");
    }

    getPlainLines() {
      return this.lines.map((line) => line.map((c) => c.ch).join("").replace(/\s+$/, ""));
    }

    getRecentPlainText(maxLines = MAX_QUOTE_FALLBACK_LINES) {
      const plain = this.getPlainLines();
      let end = plain.length;
      while (end > 0 && !plain[end - 1].trim()) end--;
      const start = Math.max(0, end - Math.max(1, maxLines));
      return plain.slice(start, end).join("\n");
    }
  }

  function renderAnsiToHtml(raw) {
    const scr = new TerminalScreen(MAX_SCROLLBACK_LINES);
    scr.feed(raw);
    return scr.renderHtml();
  }

  function isNotMountedError(err) {
    if (!err) return false;
    if (err.status === 404 || err.status === 501) return true;
    const msg = String(err.message || "");
    return /\b(404|501|not found)\b/i.test(msg);
  }

  function copyTextToClipboard(text, restoreFocusFn = null) {
    const str = String(text || "");
    if (!str) return;
    const canUseAsyncClipboard =
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function" &&
      (typeof window === "undefined" || window.isSecureContext !== false);
    if (canUseAsyncClipboard) {
      try {
        navigator.clipboard.writeText(str).catch(() => {
          fallbackCopyText(str, restoreFocusFn);
        });
        return;
      } catch {
        // Fallback below
      }
    }
    fallbackCopyText(str, restoreFocusFn);
  }

  function fallbackCopyText(str, restoreFocusFn = null) {
    if (typeof document === "undefined" || typeof document.createElement !== "function") return;
    try {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      ta.style.left = "-9999px";
      document.body?.appendChild?.(ta);
      ta.select();
      document.execCommand?.("copy");
      ta.remove?.();
      restoreFocusFn?.();
    } catch {
      // Ignore clipboard failure
    }
  }

  function getXtermRecentText(term, maxLines = MAX_QUOTE_FALLBACK_LINES) {
    const buf = term?.buffer?.active;
    if (!buf) return "";
    const lines = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length > 0) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }
    let end = lines.length;
    while (end > 0 && !lines[end - 1].trim()) end--;
    const start = Math.max(0, end - Math.max(1, maxLines));
    return lines.slice(start, end).join("\n");
  }

  function buildWsUrl(chatId, termId) {
    if (typeof WebSocket !== "function") return "";
    const loc = typeof window !== "undefined" ? window.location : null;
    const host = loc && loc.host ? String(loc.host) : "";
    if (!host) return "";
    const proto = loc.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${host}/ws/chats/${encodeURIComponent(chatId)}/terminals/${encodeURIComponent(termId)}`;
  }

  function keyEventToPtyDataFallback(ev) {
    if (!ev) return "";
    if (ev.isComposing || ev.keyCode === 229) return "";
    const k = String(ev.key || "").toLowerCase();
    if (ev.metaKey && !ev.ctrlKey && !ev.altKey) {
      if (ev.key === "Backspace") return "\x15";
      if (ev.key === "ArrowLeft") return "\x01";
      if (ev.key === "ArrowRight") return "\x05";
      return "";
    }
    if (ev.altKey && !ev.metaKey && !ev.ctrlKey) {
      if (ev.key === "Backspace") return "\x17";
      if (ev.key === "ArrowLeft") return "\x1bb";
      if (ev.key === "ArrowRight") return "\x1bf";
      return "";
    }
    if (ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      if (k === "c") {
        const sel = typeof window.getSelection === "function" ? String(window.getSelection() || "") : "";
        if (sel && ev.shiftKey) return "";
        return "\x03";
      }
      if (k === "v" && ev.shiftKey) return "";
      if (k.length === 1 && k >= "a" && k <= "z") {
        return String.fromCharCode(k.charCodeAt(0) - 96);
      }
      if (k === "[") return "\x1b";
      if (k === "\\") return "\x1c";
      if (k === "]") return "\x1d";
      return "";
    }
    switch (ev.key) {
      case "Enter": return "\r";
      case "Backspace": return "\x7f";
      case "Tab": return "\t";
      case "Escape": return "\x1b";
      case "ArrowUp": return "\x1b[A";
      case "ArrowDown": return "\x1b[B";
      case "ArrowRight": return "\x1b[C";
      case "ArrowLeft": return "\x1b[D";
      case "Home": return "\x1b[H";
      case "End": return "\x1b[F";
      case "Delete": return "\x1b[3~";
      case "PageUp": return "\x1b[5~";
      case "PageDown": return "\x1b[6~";
      default:
        if (!ev.altKey && ev.key && ev.key.length === 1) {
          return ev.key;
        }
        return "";
    }
  }

  // Active mounted instances keyed by hostEl
  const mountedInstances = new Map();

  function createInstance(hostEl, opts) {
    const chatId = String(opts?.chatId || "").trim();
    const cwd = String(opts?.cwd || "").trim();
    const api = opts?.api;
    const onQuoteToChat = typeof opts?.onQuoteToChat === "function" ? opts.onQuoteToChat : null;
    const showToast = typeof opts?.showToast === "function" ? opts.showToast : null;
    const useXterm = typeof window !== "undefined" && typeof window.Terminal === "function";

    const inst = {
      hostEl,
      chatId,
      cwd,
      api,
      onQuoteToChat,
      showToast,
      useXterm,
      destroyed: false,
      loading: false,
      unavailable: false,
      error: "",
      terminals: [],
      activeTermId: "",
      sessions: new Map(), // termId -> SessionView
      screens: new Map(), // termId -> TerminalScreen (fallback mode)
      hydratedIds: new Set(),
      liveEventIds: new Set(),
      cols: 100,
      rows: 30,
      stickToBottom: true,
      resizeObserver: null,
      themeObserver: null,
      resizeTimer: null,
      pollTimer: null,
      fitRaf: 0,
      renderRaf: 0,
      renderTimer: null,
      outputDirty: false,
      visibilityHandler: null,
      dom: {},
    };

    const toast = (msg, isErr = false) => {
      if (inst.showToast) {
        inst.showToast(msg, isErr);
      }
    };

    const getScreen = (termId) => {
      if (!inst.screens.has(termId)) {
        inst.screens.set(termId, new TerminalScreen(MAX_SCROLLBACK_LINES));
      }
      return inst.screens.get(termId);
    };

    const getTerminalMeta = (termId) =>
      inst.terminals.find((t) => (t.termId || t.id) === termId) || null;

    const getActiveTerminal = () => getTerminalMeta(inst.activeTermId);

    const measureFallbackGrid = () => {
      const vp = inst.dom.viewport;
      if (!vp) return { cols: inst.cols, rows: inst.rows };
      const rect = vp.getBoundingClientRect ? vp.getBoundingClientRect() : { width: 0, height: 0 };
      const w = Math.max(0, (rect.width || vp.clientWidth || 0) - 18);
      const h = Math.max(0, (rect.height || vp.clientHeight || 0) - 14);
      if (w < 80 || h < 60) return { cols: inst.cols, rows: inst.rows };
      const cols = Math.max(20, Math.min(400, Math.floor(w / 7.6)));
      const rows = Math.max(5, Math.min(150, Math.floor(h / 17.5)));
      return { cols, rows };
    };

    const cancelScheduledOutputFlush = () => {
      if (inst.renderRaf && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(inst.renderRaf);
      }
      inst.renderRaf = 0;
      if (inst.renderTimer) {
        clearTimeout(inst.renderTimer);
        inst.renderTimer = null;
      }
    };

    const flushOutput = () => {
      inst.renderRaf = 0;
      inst.renderTimer = null;
      if (inst.destroyed) return;
      inst.outputDirty = false;
      renderFallbackScreenOutput();
    };

    const scheduleOutputFlush = () => {
      if (inst.destroyed || inst.useXterm) return;
      inst.outputDirty = true;
      const isHidden = typeof document !== "undefined" && Boolean(document.hidden);
      if (isHidden) {
        if (inst.renderRaf && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(inst.renderRaf);
          inst.renderRaf = 0;
        }
        if (!inst.renderTimer) {
          inst.renderTimer = setTimeout(flushOutput, 16);
        }
        return;
      }
      if (typeof requestAnimationFrame === "function") {
        if (!inst.renderRaf && !inst.renderTimer) {
          inst.renderRaf = requestAnimationFrame(flushOutput);
        }
      } else if (!inst.renderTimer) {
        inst.renderTimer = setTimeout(flushOutput, 16);
      }
    };

    const renderFallbackScreenOutput = () => {
      if (inst.useXterm) return;
      inst.outputDirty = false;
      const preEl = inst.dom.output;
      const vpEl = inst.dom.viewport;
      if (!preEl || !vpEl) return;
      const active = getActiveTerminal();
      if (!active) {
        preEl.innerHTML = "";
        return;
      }
      const tid = active.termId || active.id;
      const scr = getScreen(tid);
      const isViewportVisible = vpEl.clientHeight > 0;
      const wasNearBottom = isViewportVisible
        ? (vpEl.scrollHeight - vpEl.scrollTop - vpEl.clientHeight < 42 || inst.stickToBottom)
        : inst.stickToBottom;
      if (isViewportVisible) {
        inst.stickToBottom = wasNearBottom;
      }
      preEl.innerHTML = scr.renderHtml() || '<span class="kt-placeholder">终端已就绪...</span>';
      if (isViewportVisible && wasNearBottom) {
        vpEl.scrollTop = vpEl.scrollHeight;
      }
    };

    // ==================== Session View & Transport ====================

    const ensureSessionView = (termId) => {
      if (!termId) return null;
      let sv = inst.sessions.get(termId);
      if (sv) return sv;

      sv = {
        termId,
        paneEl: null,
        term: null,
        fitAddon: null,
        webLinksAddon: null,
        disposables: [],
        ws: null,
        wsConnected: false,
        wsReady: false,
        wsReconnectAttempts: 0,
        wsReconnectTimer: null,
        wsClosedByClient: false,
        lastSeq: 0,
        hydrated: false,
        exitRendered: false,
        lastSentCols: 0,
        lastSentRows: 0,
        syncedAfterOutput: false,
        httpInputQueue: [],
        httpInputDraining: false,
      };
      inst.sessions.set(termId, sv);

      if (inst.useXterm && inst.dom.viewport && typeof document !== "undefined") {
        const paneEl = document.createElement("div");
        paneEl.className = "kt-term-pane";
        paneEl.setAttribute("data-kt-pane", termId);
        if (termId === inst.activeTermId) {
          paneEl.classList.add("is-active");
        }
        inst.dom.viewport.appendChild(paneEl);
        sv.paneEl = paneEl;

        const isDark = isDarkThemeActive();
        const term = new window.Terminal({
          fontFamily: TERMINAL_FONT_FAMILY,
          fontSize: TERMINAL_FONT_SIZE,
          lineHeight: TERMINAL_LINE_HEIGHT,
          cursorStyle: "bar",
          cursorWidth: 2,
          cursorBlink: true,
          scrollback: XTERM_SCROLLBACK,
          allowTransparency: false,
          macOptionIsMeta: false,
          macOptionClickForcesSelection: true,
          minimumContrastRatio: isDark ? 1 : 4.5,
          theme: getActiveXtermTheme(),
        });

        let fitAddon = null;
        if (window.FitAddon && typeof window.FitAddon.FitAddon === "function") {
          fitAddon = new window.FitAddon.FitAddon();
          term.loadAddon(fitAddon);
        }

        let webLinksAddon = null;
        if (window.WebLinksAddon && typeof window.WebLinksAddon.WebLinksAddon === "function") {
          webLinksAddon = new window.WebLinksAddon.WebLinksAddon((_ev, uri) => {
            if (typeof uri === "string" && /^https?:\/\//i.test(uri)) {
              window.open?.(uri, "_blank", "noopener,noreferrer");
            }
          });
          term.loadAddon(webLinksAddon);
        }

        term.open(paneEl);
        if (typeof document !== "undefined" && document.fonts && typeof document.fonts.ready?.then === "function") {
          document.fonts.ready.then(() => {
            if (!inst.destroyed && inst.activeTermId === termId) {
              fitSession(termId);
            }
          }).catch(() => {});
        }

        // macOS native keyboard shortcuts + IME safety
        term.attachCustomKeyEventHandler((ev) => {
          if (!ev) return true;
          if (ev.isComposing || ev.keyCode === 229) return true;

          const isKeyDown = ev.type === "keydown";
          const k = String(ev.key || "").toLowerCase();

          // Cmd+C: copy if selection active, passthrough cleanly otherwise
          if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && k === "c") {
            if (term.hasSelection()) {
              if (isKeyDown) {
                ev.preventDefault();
                ev.stopPropagation();
                copyTextToClipboard(term.getSelection(), () => term.focus());
              }
              return false;
            }
            return false;
          }

          // Cmd+V: let browser/WKWebView fire native paste event into xterm textarea
          if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && k === "v") {
            return false;
          }

          // Cmd+A: select all terminal content
          if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && k === "a") {
            if (isKeyDown) {
              ev.preventDefault();
              ev.stopPropagation();
              term.selectAll();
            }
            return false;
          }

          // Cmd+K: clear screen + scrollback and redraw prompt
          if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && k === "k") {
            if (isKeyDown) {
              ev.preventDefault();
              ev.stopPropagation();
              clearTerminalSession(termId);
            }
            return false;
          }

          // Cmd+Backspace: delete to start of line (Ctrl+U)
          if (ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key === "Backspace") {
            if (isKeyDown) {
              ev.preventDefault();
              ev.stopPropagation();
              void sendInput(termId, "\x15");
            }
            return false;
          }

          // Cmd+Left / Cmd+Right: jump to beginning / end of line (Ctrl+A / Ctrl+E)
          if (ev.metaKey && !ev.ctrlKey && !ev.altKey && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) {
            if (isKeyDown) {
              ev.preventDefault();
              ev.stopPropagation();
              void sendInput(termId, ev.key === "ArrowLeft" ? "\x01" : "\x05");
            }
            return false;
          }

          // Option+Backspace: delete previous word (Ctrl+W)
          if (ev.altKey && !ev.metaKey && !ev.ctrlKey && ev.key === "Backspace") {
            if (isKeyDown) {
              ev.preventDefault();
              ev.stopPropagation();
              void sendInput(termId, "\x17");
            }
            return false;
          }

          // Option+Left / Option+Right: jump previous / next word (ESC b / ESC f)
          if (ev.altKey && !ev.metaKey && !ev.ctrlKey && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) {
            if (isKeyDown) {
              ev.preventDefault();
              ev.stopPropagation();
              void sendInput(termId, ev.key === "ArrowLeft" ? "\x1bb" : "\x1bf");
            }
            return false;
          }

          // Ctrl+C: always send SIGINT (\x03)
          if (ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && k === "c") {
            if (isKeyDown) {
              ev.preventDefault();
              ev.stopPropagation();
              if (term.hasSelection()) term.clearSelection();
              void sendInput(termId, "\x03");
            }
            return false;
          }

          // Ctrl+Shift+C: copy selection when present
          if (ev.ctrlKey && ev.shiftKey && !ev.metaKey && !ev.altKey && k === "c" && term.hasSelection()) {
            if (isKeyDown) {
              ev.preventDefault();
              ev.stopPropagation();
              copyTextToClipboard(term.getSelection(), () => term.focus());
            }
            return false;
          }

          return true;
        });

        const dataDisp = term.onData((data) => {
          if (!data || inst.destroyed) return;
          void sendInput(termId, data);
        });
        sv.disposables.push(dataDisp);

        sv.term = term;
        sv.fitAddon = fitAddon;
        sv.webLinksAddon = webLinksAddon;
      }

      return sv;
    };

    const closeSessionWs = (sv, { permanent = false } = {}) => {
      if (!sv) return;
      if (permanent) sv.wsClosedByClient = true;
      if (sv.wsReconnectTimer) {
        clearTimeout(sv.wsReconnectTimer);
        sv.wsReconnectTimer = null;
      }
      const ws = sv.ws;
      sv.ws = null;
      sv.wsConnected = false;
      sv.wsReady = false;
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          if (ws.readyState === 0 || ws.readyState === 1) {
            ws.close(1000, "client closing");
          }
        } catch {
          // Ignore close errors
        }
      }
    };

    const disposeSessionView = (termId) => {
      const sv = inst.sessions.get(termId);
      if (!sv) return;
      closeSessionWs(sv, { permanent: true });
      sv.httpInputQueue = [];
      for (const d of sv.disposables) {
        try {
          d?.dispose?.();
        } catch {}
      }
      sv.disposables = [];
      if (sv.term) {
        try {
          sv.term.dispose();
        } catch {}
        sv.term = null;
      }
      sv.fitAddon = null;
      sv.webLinksAddon = null;
      if (sv.paneEl) {
        try {
          sv.paneEl.remove();
        } catch {}
        sv.paneEl = null;
      }
      inst.sessions.delete(termId);
    };

    const writeOutputToView = (termId, data, { reset = false } = {}) => {
      const sv = ensureSessionView(termId);
      if (!sv) return;
      const text = String(data || "");
      if (inst.useXterm && sv.term) {
        if (reset) {
          sv.term.reset();
        }
        if (text) {
          sv.term.write(text);
        }
      } else {
        const scr = getScreen(termId);
        if (reset) scr.reset();
        if (text) scr.feed(text);
        if (termId === inst.activeTermId) {
          scheduleOutputFlush();
        }
      }
    };

    const markSessionExited = (termId, exitCode, signal = null) => {
      const sv = ensureSessionView(termId);
      const term = getTerminalMeta(termId);
      if (term) {
        term.status = "exited";
        term.exitCode = exitCode ?? 0;
        term.signal = signal || null;
      }
      if (sv && !sv.exitRendered) {
        sv.exitRendered = true;
        writeOutputToView(termId, `\r\n\x1b[90m[进程已退出, exitCode=${exitCode ?? 0}]\x1b[0m\r\n`);
      }
      renderTabsBar();
    };

    const drainHttpInputQueue = async (termId) => {
      const sv = inst.sessions.get(termId);
      if (!sv || sv.httpInputDraining || inst.destroyed) return;
      sv.httpInputDraining = true;
      try {
        while (sv.httpInputQueue.length > 0 && !inst.destroyed) {
          const meta = getTerminalMeta(termId);
          if (!meta || meta.status !== "running") {
            sv.httpInputQueue.length = 0;
            break;
          }
          // If WS became open while we were draining, flush remaining FIFO via WS
          if (sv.wsConnected && sv.ws && sv.ws.readyState === 1) {
            const batch = sv.httpInputQueue.splice(0, sv.httpInputQueue.length).join("");
            if (batch) {
              try {
                sv.ws.send(JSON.stringify({ type: "input", data: batch }));
                continue;
              } catch {
                // Fall back to HTTP for this batch
                sv.httpInputQueue.unshift(batch);
              }
            } else {
              continue;
            }
          }

          if (!inst.api) {
            sv.httpInputQueue.length = 0;
            break;
          }
          const batch = sv.httpInputQueue.splice(0, sv.httpInputQueue.length).join("");
          if (!batch) continue;
          try {
            await inst.api(
              `/api/chats/${encodeURIComponent(inst.chatId)}/terminals/${encodeURIComponent(termId)}/input`,
              {
                method: "POST",
                body: JSON.stringify({ data: batch }),
              },
            );
            if (!sv.wsConnected && !inst.liveEventIds.has(termId)) {
              clearTimeout(inst.pollTimer);
              inst.pollTimer = setTimeout(() => {
                if (!inst.destroyed && !sv.wsConnected && !inst.liveEventIds.has(termId) && inst.activeTermId === termId) {
                  void hydrateBuffer(termId, { force: true });
                }
              }, 240);
            }
          } catch (err) {
            if (isNotMountedError(err)) {
              inst.unavailable = true;
              renderStateBanner();
            } else {
              toast(`终端输入失败: ${err.message}`, true);
            }
            sv.httpInputQueue.length = 0;
            break;
          }
        }
      } finally {
        sv.httpInputDraining = false;
        if (sv.httpInputQueue.length > 0 && !inst.destroyed) {
          void drainHttpInputQueue(termId);
        }
      }
    };

    const sendInput = async (termId, data) => {
      if (!termId || !data || inst.destroyed) return;
      const meta = getTerminalMeta(termId);
      if (!meta || meta.status !== "running") return;
      const sv = ensureSessionView(termId);

      // Fast path: direct WS send only when no serialized HTTP input is currently in flight
      if (sv.wsConnected && sv.ws && sv.ws.readyState === 1 && !sv.httpInputDraining && sv.httpInputQueue.length === 0) {
        try {
          sv.ws.send(JSON.stringify({ type: "input", data: String(data) }));
          return;
        } catch {
          // Fall through to serialized HTTP queue
        }
      }

      sv.httpInputQueue.push(String(data));
      void drainHttpInputQueue(termId);
    };

    const sendResize = async (termId, cols, rows, { force = false } = {}) => {
      if (!termId || inst.destroyed) return;
      const meta = getTerminalMeta(termId);
      if (!meta || meta.status !== "running") return;
      const c = Math.max(20, Math.min(400, Math.round(Number(cols) || 0)));
      const r = Math.max(5, Math.min(150, Math.round(Number(rows) || 0)));
      const sv = ensureSessionView(termId);
      if (!force && sv.lastSentCols === c && sv.lastSentRows === r) return;

      sv.lastSentCols = c;
      sv.lastSentRows = r;
      inst.cols = c;
      inst.rows = r;

      if (sv.wsConnected && sv.ws && sv.ws.readyState === 1) {
        try {
          sv.ws.send(JSON.stringify({ type: "resize", cols: c, rows: r }));
          return;
        } catch {
          // Fall through to HTTP resize
        }
      }

      if (!inst.api) return;
      try {
        await inst.api(
          `/api/chats/${encodeURIComponent(inst.chatId)}/terminals/${encodeURIComponent(termId)}/resize`,
          {
            method: "POST",
            body: JSON.stringify({ cols: c, rows: r }),
          },
        );
      } catch {
        // Non-fatal resize error
      }
    };

    const connectSessionWs = (termId) => {
      if (!termId || inst.destroyed) return false;
      const sv = ensureSessionView(termId);
      if (!sv || sv.wsClosedByClient) return false;
      if (sv.ws && (sv.ws.readyState === 0 || sv.ws.readyState === 1)) {
        return true;
      }

      const wsUrl = buildWsUrl(inst.chatId, termId);
      if (!wsUrl) {
        return false;
      }

      let ws;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        return false;
      }

      sv.ws = ws;
      sv.wsConnected = false;
      sv.wsReady = false;

      ws.onopen = () => {
        if (inst.destroyed || sv.ws !== ws) {
          try { ws.close(1000); } catch {}
          return;
        }
        sv.wsConnected = true;
        sv.wsReconnectAttempts = 0;
        if (sv.wsReconnectTimer) {
          clearTimeout(sv.wsReconnectTimer);
          sv.wsReconnectTimer = null;
        }
        if (termId === inst.activeTermId) {
          fitSession(termId, { forceResize: true });
        }
      };

      ws.onmessage = (ev) => {
        if (inst.destroyed || sv.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(String(ev.data || ""));
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "replay") {
          const seq = Number(msg.seq || 0);
          const rawData = typeof msg.data === "string" ? msg.data : "";
          if (!sv.hydrated) {
            if (rawData) writeOutputToView(termId, rawData, { reset: true });
            sv.hydrated = true;
            inst.hydratedIds.add(termId);
            sv.lastSeq = seq;
          } else if (seq > sv.lastSeq) {
            writeOutputToView(termId, rawData, { reset: true });
            sv.lastSeq = seq;
          }
          sv.wsReady = true;
          const meta = getTerminalMeta(termId);
          if (meta && msg.status) {
            meta.status = msg.status;
          }
          renderTabsBar();
          if (termId === inst.activeTermId) {
            fitSession(termId, { forceResize: true });
          }
        } else if (msg.type === "output") {
          const seq = Number(msg.seq || 0);
          if (seq > 0 && seq <= sv.lastSeq) return;
          if (seq > sv.lastSeq) sv.lastSeq = seq;
          sv.hydrated = true;
          inst.hydratedIds.add(termId);
          writeOutputToView(termId, String(msg.data || ""));
          if (!sv.syncedAfterOutput) {
            sv.syncedAfterOutput = true;
            if (termId === inst.activeTermId) {
              fitSession(termId, { forceResize: true });
            }
          }
        } else if (msg.type === "exit") {
          markSessionExited(termId, msg.exitCode ?? 0, msg.signal || null);
        }
      };

      ws.onerror = () => {
        // onclose handles fallback & reconnect
      };

      ws.onclose = () => {
        if (sv.ws !== ws) return;
        sv.ws = null;
        sv.wsConnected = false;
        sv.wsReady = false;
        if (inst.destroyed || sv.wsClosedByClient) return;

        // Immediately ensure output is hydrated via HTTP/SSE fallback
        if (!sv.hydrated) {
          void hydrateBuffer(termId, { force: true });
        }

        const meta = getTerminalMeta(termId);
        if (!meta || meta.status !== "running") return;

        if (sv.wsReconnectAttempts < MAX_WS_RECONNECT_ATTEMPTS) {
          const delay = Math.min(8000, 1000 * Math.pow(2, sv.wsReconnectAttempts));
          sv.wsReconnectAttempts += 1;
          sv.wsReconnectTimer = setTimeout(() => {
            sv.wsReconnectTimer = null;
            if (!inst.destroyed && !sv.wsClosedByClient && getTerminalMeta(termId)?.status === "running") {
              connectSessionWs(termId);
            }
          }, delay);
        }
      };

      return true;
    };

    const hydrateBuffer = async (termId, { force = false } = {}) => {
      if (!termId || !inst.api || inst.destroyed) return;
      const sv = ensureSessionView(termId);
      if (!force && (sv?.hydrated || inst.hydratedIds.has(termId))) {
        if (!inst.useXterm) renderFallbackScreenOutput();
        return;
      }
      try {
        const res = await inst.api(
          `/api/chats/${encodeURIComponent(inst.chatId)}/terminals/${encodeURIComponent(termId)}/buffer`,
        );
        if (inst.destroyed) return;
        const seq = Number(res?.seq || 0);
        const rawBuf =
          typeof res?.buffer === "string"
            ? res.buffer
            : typeof res?.data?.buffer === "string"
              ? res.data.buffer
              : "";
        if (!sv.hydrated || seq > sv.lastSeq || force) {
          writeOutputToView(termId, rawBuf, { reset: true });
          sv.lastSeq = Math.max(sv.lastSeq, seq);
          sv.hydrated = true;
          inst.hydratedIds.add(termId);
        }
        const meta = getTerminalMeta(termId);
        if (meta && res?.status) {
          meta.status = res.status;
          if (res.exitCode !== undefined) meta.exitCode = res.exitCode;
        }
        renderTabsBar();
        if (!inst.useXterm) renderFallbackScreenOutput();
      } catch (err) {
        if (isNotMountedError(err)) {
          inst.unavailable = true;
          renderStateBanner();
        }
      }
    };

    const syncActivePaneVisibility = () => {
      if (!inst.useXterm) return;
      for (const [tid, sv] of inst.sessions.entries()) {
        if (!sv.paneEl) continue;
        const isActive = tid === inst.activeTermId;
        sv.paneEl.classList.toggle("is-active", isActive);
      }
    };

    const fitSession = (termId, { forceResize = false } = {}) => {
      if (!termId || inst.destroyed) return false;
      const vp = inst.dom.viewport;
      if (!vp) return false;

      if (!inst.useXterm) {
        if (inst.outputDirty) {
          cancelScheduledOutputFlush();
          flushOutput();
        }
        if (vp.clientHeight > 0 && inst.stickToBottom) {
          vp.scrollTop = vp.scrollHeight;
        }
        const rect = vp.getBoundingClientRect ? vp.getBoundingClientRect() : { width: 0, height: 0 };
        const w = Math.max(0, (rect.width || vp.clientWidth || 0) - 18);
        const h = Math.max(0, (rect.height || vp.clientHeight || 0) - 14);
        if (w < 80 || h < 60) return false;
        const next = measureFallbackGrid();
        if (forceResize || next.cols !== inst.cols || next.rows !== inst.rows) {
          void sendResize(termId, next.cols, next.rows, { force: forceResize });
          return true;
        }
        return false;
      }

      const sv = inst.sessions.get(termId);
      if (!sv || !sv.term || !sv.paneEl) return false;
      if (termId !== inst.activeTermId) return false;

      const rect = sv.paneEl.getBoundingClientRect ? sv.paneEl.getBoundingClientRect() : { width: 0, height: 0 };
      const w = rect.width || sv.paneEl.clientWidth || 0;
      const h = rect.height || sv.paneEl.clientHeight || 0;
      if (w < 80 || h < 60) {
        // Hidden slot or unlaid-out container: preserve last valid cols/rows, never shrink to 0x0
        return false;
      }

      let nextCols = sv.term.cols;
      let nextRows = sv.term.rows;
      if (sv.fitAddon && typeof sv.fitAddon.proposeDimensions === "function") {
        const dims = sv.fitAddon.proposeDimensions();
        if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) {
          return false;
        }
        if (dims.cols < 20 || dims.rows < 5) {
          return false;
        }
        if (dims.cols !== sv.term.cols || dims.rows !== sv.term.rows) {
          sv.fitAddon.fit();
        }
        nextCols = sv.term.cols;
        nextRows = sv.term.rows;
      }

      if (nextCols < 20 || nextRows < 5) return false;

      inst.cols = nextCols;
      inst.rows = nextRows;
      if (forceResize || nextCols !== sv.lastSentCols || nextRows !== sv.lastSentRows) {
        void sendResize(termId, nextCols, nextRows, { force: forceResize });
        return true;
      }
      return false;
    };

    const activateSession = (termId, { focus = false } = {}) => {
      if (!termId || inst.destroyed) return;
      inst.activeTermId = termId;
      const sv = ensureSessionView(termId);
      syncActivePaneVisibility();
      renderTabsBar();

      const wsStarted = connectSessionWs(termId);
      if (!wsStarted) {
        void hydrateBuffer(termId, { force: !sv?.hydrated });
      }

      const doFit = () => {
        if (inst.destroyed || inst.activeTermId !== termId) return;
        fitSession(termId);
        if (focus) {
          if (inst.useXterm) sv?.term?.focus?.();
          else inst.dom.viewport?.focus?.();
        }
      };

      doFit();
      if (inst.useXterm && typeof requestAnimationFrame === "function" && !document?.hidden) {
        if (inst.fitRaf && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(inst.fitRaf);
        }
        inst.fitRaf = requestAnimationFrame(() => {
          inst.fitRaf = 0;
          doFit();
        });
      }
    };

    const clearTerminalSession = (termId) => {
      const targetId = termId || inst.activeTermId;
      const active = getTerminalMeta(targetId);
      if (!active) return;
      const sv = inst.sessions.get(targetId);
      if (inst.useXterm && sv?.term) {
        sv.term.clear();
        if (active.status === "running") {
          void sendInput(targetId, "\x0c");
        }
        sv.term.focus();
      } else {
        getScreen(targetId).reset();
        renderFallbackScreenOutput();
        if (active.status === "running") {
          void sendInput(targetId, "\x0c");
        }
      }
    };

    const applyThemeToAllXterms = () => {
      if (!inst.useXterm || inst.destroyed) return;
      const isDark = isDarkThemeActive();
      const theme = getActiveXtermTheme();
      const contrast = isDark ? 1 : 4.5;
      for (const sv of inst.sessions.values()) {
        if (!sv.term) continue;
        try {
          sv.term.options.theme = theme;
          sv.term.options.minimumContrastRatio = contrast;
        } catch {
          // Ignore theme update error
        }
      }
    };

    // ==================== UI Rendering ====================

    const renderTabsBar = () => {
      const tabsEl = inst.dom.tabs;
      if (!tabsEl) return;
      tabsEl.innerHTML = inst.terminals
        .map((t, idx) => {
          const tid = t.termId || t.id;
          const active = tid === inst.activeTermId;
          const isExited = t.status === "exited";
          const label = t.title || `终端 ${idx + 1}`;
          return `
            <div class="kt-session-tab ${active ? "active" : ""} ${isExited ? "is-exited" : ""}" data-kt-tab="${escHtml(tid)}" title="${escHtml(t.cwd || label)}">
              <span class="kt-dot ${isExited ? "is-exited" : "is-running"}"></span>
              <span class="kt-session-title">${escHtml(label)}</span>
              <button type="button" class="kt-session-close" data-kt-close="${escHtml(tid)}" title="关闭终端" aria-label="关闭终端">${TERM_SVG.close}</button>
            </div>`;
        })
        .join("");

      tabsEl.querySelectorAll("[data-kt-tab]").forEach((el) => {
        el.addEventListener("click", (ev) => {
          if (ev.target.closest("[data-kt-close]")) return;
          const tid = el.getAttribute("data-kt-tab");
          if (tid && tid !== inst.activeTermId) {
            activateSession(tid, { focus: true });
          } else if (tid) {
            const sv = inst.sessions.get(tid);
            if (inst.useXterm) sv?.term?.focus?.();
            else inst.dom.viewport?.focus?.();
          }
        });
      });

      tabsEl.querySelectorAll("[data-kt-close]").forEach((btn) => {
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const tid = btn.getAttribute("data-kt-close");
          if (tid) void closeTerminal(tid);
        });
      });

      const active = getActiveTerminal();
      const disableActions = !active || inst.unavailable;
      if (inst.dom.clearBtn) inst.dom.clearBtn.disabled = disableActions;
      if (inst.dom.quoteBtn) inst.dom.quoteBtn.disabled = disableActions;
    };

    const renderStateBanner = () => {
      const bannerEl = inst.dom.banner;
      if (!bannerEl) return;
      if (inst.unavailable) {
        bannerEl.className = "kt-banner is-info";
        bannerEl.innerHTML = `
          <span>内置终端服务端接口暂未挂载（<code>/api/chats/:id/terminals</code>）。</span>
          <button type="button" class="kt-banner-btn" data-kt-retry>重试</button>`;
        bannerEl.querySelector("[data-kt-retry]")?.addEventListener("click", () => void initLoad());
      } else if (inst.error) {
        bannerEl.className = "kt-banner is-error";
        bannerEl.innerHTML = `
          <span>${escHtml(inst.error)}</span>
          <button type="button" class="kt-banner-btn" data-kt-retry>重试</button>`;
        bannerEl.querySelector("[data-kt-retry]")?.addEventListener("click", () => void initLoad());
      } else if (!inst.loading && inst.terminals.length === 0) {
        bannerEl.className = "kt-banner is-empty";
        bannerEl.innerHTML = `
          <span>当前对话暂无终端会话</span>
          <button type="button" class="kt-banner-btn" data-kt-create-first>${TERM_SVG.plus}<span>新建终端</span></button>`;
        bannerEl.querySelector("[data-kt-create-first]")?.addEventListener("click", () => void createTerminal());
      } else {
        bannerEl.className = "kt-banner hidden";
        bannerEl.innerHTML = "";
      }
    };

    const createTerminal = async () => {
      if (!inst.api || inst.destroyed) return;
      let { cols, rows } = measureFallbackGrid();
      const activeSv = inst.sessions.get(inst.activeTermId);
      if (inst.useXterm && activeSv?.fitAddon && typeof activeSv.fitAddon.proposeDimensions === "function") {
        const dims = activeSv.fitAddon.proposeDimensions();
        if (dims && Number.isFinite(dims.cols) && Number.isFinite(dims.rows) && dims.cols >= 20 && dims.rows >= 5) {
          cols = dims.cols;
          rows = dims.rows;
        }
      }
      inst.cols = cols;
      inst.rows = rows;
      inst.error = "";
      try {
        const res = await inst.api(`/api/chats/${encodeURIComponent(inst.chatId)}/terminals`, {
          method: "POST",
          body: JSON.stringify({
            cwd: inst.cwd || undefined,
            cols,
            rows,
            title: `终端 ${inst.terminals.length + 1}`,
          }),
        });
        if (inst.destroyed) return;
        const term = res?.terminal || res;
        const tid = term?.termId || term?.id;
        if (tid) {
          inst.unavailable = false;
          if (!inst.terminals.some((t) => (t.termId || t.id) === tid)) {
            inst.terminals.push(term);
          }
          renderStateBanner();
          activateSession(tid, { focus: true });
        }
      } catch (err) {
        if (isNotMountedError(err)) {
          inst.unavailable = true;
        } else {
          inst.error = err.message || "创建终端失败";
        }
        renderStateBanner();
        renderTabsBar();
      }
    };

    const closeTerminal = async (termId) => {
      if (!termId || !inst.api || inst.destroyed) return;
      disposeSessionView(termId);
      try {
        await inst.api(
          `/api/chats/${encodeURIComponent(inst.chatId)}/terminals/${encodeURIComponent(termId)}`,
          { method: "DELETE" },
        );
      } catch (err) {
        if (!isNotMountedError(err)) {
          toast(`关闭终端失败: ${err.message}`, true);
        }
      }
      if (inst.destroyed) return;
      inst.terminals = inst.terminals.filter((t) => (t.termId || t.id) !== termId);
      inst.screens.delete(termId);
      inst.hydratedIds.delete(termId);
      inst.liveEventIds.delete(termId);
      if (inst.activeTermId === termId) {
        const next = inst.terminals[inst.terminals.length - 1];
        inst.activeTermId = next ? next.termId || next.id : "";
      }
      renderStateBanner();
      if (inst.activeTermId) {
        activateSession(inst.activeTermId, { focus: true });
      } else {
        renderTabsBar();
        if (!inst.useXterm) renderFallbackScreenOutput();
      }
    };

    const quoteOutputToChat = () => {
      const active = getActiveTerminal();
      if (!active) return;
      const tid = active.termId || active.id;
      let picked = "";

      const sv = inst.sessions.get(tid);
      if (inst.useXterm && sv?.term) {
        if (sv.term.hasSelection()) {
          picked = String(sv.term.getSelection() || "").trim();
        }
        if (!picked) {
          picked = getXtermRecentText(sv.term, MAX_QUOTE_FALLBACK_LINES).trim();
        }
      } else {
        if (typeof window.getSelection === "function" && inst.dom.viewport) {
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
            const anchorInTerm = inst.dom.viewport.contains(sel.anchorNode);
            const focusInTerm = inst.dom.viewport.contains(sel.focusNode);
            if (anchorInTerm || focusInTerm) {
              picked = String(sel.toString() || "").trim();
            }
          }
        }
        if (!picked) {
          const scr = getScreen(tid);
          picked = scr.getRecentPlainText(MAX_QUOTE_FALLBACK_LINES).trim();
        }
      }

      if (!picked) {
        toast("终端暂无可引用的输出内容");
        return;
      }
      const headerLabel = [active.title || "终端", active.cwd || inst.cwd].filter(Boolean).join(" · ");
      const block = `引用终端输出 (\`${headerLabel}\`):\n\`\`\`text\n${picked}\n\`\`\`\n`;
      if (inst.onQuoteToChat) {
        inst.onQuoteToChat(block, { termId: tid, terminal: active, rawText: picked });
      }
    };

    const initLoad = async () => {
      if (!inst.api || !inst.chatId || inst.destroyed) return;
      inst.loading = true;
      inst.unavailable = false;
      inst.error = "";
      renderStateBanner();
      try {
        const res = await inst.api(`/api/chats/${encodeURIComponent(inst.chatId)}/terminals`);
        if (inst.destroyed) return;
        const list = Array.isArray(res?.terminals) ? res.terminals : Array.isArray(res) ? res : [];
        inst.terminals = list;
        if (list.length > 0) {
          if (!inst.activeTermId || !list.some((t) => (t.termId || t.id) === inst.activeTermId)) {
            inst.activeTermId = list[0].termId || list[0].id;
          }
          inst.loading = false;
          renderStateBanner();
          activateSession(inst.activeTermId, { focus: false });
        } else {
          inst.loading = false;
          await createTerminal();
        }
      } catch (err) {
        if (inst.destroyed) return;
        inst.loading = false;
        if (isNotMountedError(err)) {
          inst.unavailable = true;
        } else {
          inst.error = err.message || "加载终端会话失败";
        }
        renderStateBanner();
        renderTabsBar();
      }
    };

    // ==================== Build Minimal Native DOM ====================

    hostEl.innerHTML = `
      <div class="kt-root" data-kt-root>
        <div class="kt-topbar">
          <div class="kt-topbar-left">
            <div class="kt-sessions-bar" data-kt-tabs></div>
            <button type="button" class="kt-icon-btn" data-kt-new title="新建终端" aria-label="新建终端">${TERM_SVG.plus}</button>
          </div>
          <div class="kt-actions">
            <button type="button" class="kt-icon-btn" data-kt-quote title="引用选中或最近输出到对话" aria-label="引用输出到对话">${TERM_SVG.quote}</button>
            <button type="button" class="kt-icon-btn" data-kt-clear title="清屏 (⌘K)" aria-label="清屏">${TERM_SVG.clear}</button>
          </div>
        </div>
        <div class="kt-banner hidden" data-kt-banner></div>
        <div class="kt-viewport ${useXterm ? "" : "is-fallback"}" data-kt-viewport tabindex="0" role="region" aria-label="交互式终端">
          ${useXterm ? "" : '<pre class="kt-output" data-kt-output></pre>'}
        </div>
      </div>`;

    inst.dom = {
      root: hostEl.querySelector("[data-kt-root]"),
      tabs: hostEl.querySelector("[data-kt-tabs]"),
      banner: hostEl.querySelector("[data-kt-banner]"),
      viewport: hostEl.querySelector("[data-kt-viewport]"),
      output: hostEl.querySelector("[data-kt-output]"),
      newBtn: hostEl.querySelector("[data-kt-new]"),
      clearBtn: hostEl.querySelector("[data-kt-clear]"),
      quoteBtn: hostEl.querySelector("[data-kt-quote]"),
    };

    inst.dom.newBtn?.addEventListener("click", () => void createTerminal());
    inst.dom.clearBtn?.addEventListener("click", () => clearTerminalSession(inst.activeTermId));
    inst.dom.quoteBtn?.addEventListener("click", () => quoteOutputToChat());

    if (useXterm) {
      // Clicking padding area around xterm canvas focuses active xterm cleanly
      inst.dom.viewport?.addEventListener("mousedown", (ev) => {
        if (ev.target === inst.dom.viewport) {
          const sv = inst.sessions.get(inst.activeTermId);
          sv?.term?.focus?.();
        }
      });
    } else {
      // Fallback keyboard & paste interaction when xterm.js is absent
      inst.dom.viewport?.addEventListener("keydown", (ev) => {
        if (ev.metaKey && !ev.ctrlKey && !ev.altKey && String(ev.key || "").toLowerCase() === "k") {
          ev.preventDefault();
          ev.stopPropagation();
          clearTerminalSession(inst.activeTermId);
          return;
        }
        const data = keyEventToPtyDataFallback(ev);
        if (!data) return;
        ev.preventDefault();
        ev.stopPropagation();
        void sendInput(inst.activeTermId, data);
      });

      inst.dom.viewport?.addEventListener("paste", (ev) => {
        const text = ev.clipboardData?.getData("text");
        if (!text) return;
        ev.preventDefault();
        void sendInput(inst.activeTermId, text);
      });

      inst.dom.viewport?.addEventListener("scroll", () => {
        const vp = inst.dom.viewport;
        if (!vp || vp.clientHeight <= 0) return;
        inst.stickToBottom = vp.scrollHeight - vp.scrollTop - vp.clientHeight < 42;
      });
    }

    // ResizeObserver for crisp dynamic FitAddon + PTY SIGWINCH
    if (typeof ResizeObserver !== "undefined" && inst.dom.viewport) {
      inst.resizeObserver = new ResizeObserver(() => {
        clearTimeout(inst.resizeTimer);
        inst.resizeTimer = setTimeout(() => {
          if (inst.destroyed || !inst.activeTermId) return;
          fitSession(inst.activeTermId);
        }, 60);
      });
      inst.resizeObserver.observe(inst.dom.viewport);
    }

    // Dynamic light/dark theme observer watching html.dark
    if (
      useXterm &&
      typeof MutationObserver !== "undefined" &&
      typeof document !== "undefined" &&
      document.documentElement
    ) {
      inst.themeObserver = new MutationObserver(() => {
        applyThemeToAllXterms();
      });
      inst.themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }

    inst.fit = ({ forceResize = false } = {}) => {
      if (inst.destroyed) return false;
      if (!inst.activeTermId) {
        if (!inst.useXterm && inst.outputDirty) {
          cancelScheduledOutputFlush();
          flushOutput();
        }
        return false;
      }
      return fitSession(inst.activeTermId, { forceResize });
    };

    inst.handleEvent = (ev) => {
      if (inst.destroyed || !ev || typeof ev !== "object") return;
      const payload = ev.payload && typeof ev.payload === "object" ? ev.payload : ev;
      const type = String(ev.type || ev.event || payload.type || "");
      const evChatId = String(payload.chatId || "");
      const evTermId = String(payload.termId || payload.id || "");
      if (!evTermId) return;
      if (evChatId && evChatId !== inst.chatId) return;
      if (!evChatId && inst.terminals.length > 0 && !inst.terminals.some((t) => (t.termId || t.id) === evTermId)) {
        return;
      }

      if (type === "terminal_output") {
        inst.liveEventIds.add(evTermId);
        const sv = inst.sessions.get(evTermId);
        // Suppress SSE echo when active WebSocket stream is connected for this session
        if (sv?.wsConnected) return;
        const seq = Number(payload.seq || 0);
        if (sv && seq > 0 && seq <= sv.lastSeq) return;
        if (sv && seq > sv.lastSeq) sv.lastSeq = seq;
        writeOutputToView(evTermId, String(payload.data || ""));
      } else if (type === "terminal_exit") {
        markSessionExited(evTermId, payload.exitCode ?? 0, payload.signal || null);
      }
    };

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      inst.visibilityHandler = () => {
        if (inst.destroyed) return;
        if (!document.hidden) {
          if (!inst.useXterm && inst.outputDirty) {
            cancelScheduledOutputFlush();
            flushOutput();
          } else if (inst.useXterm && inst.activeTermId) {
            fitSession(inst.activeTermId);
          }
        } else if (!inst.useXterm && inst.outputDirty && inst.renderRaf) {
          cancelScheduledOutputFlush();
          inst.renderTimer = setTimeout(flushOutput, 16);
        }
      };
      document.addEventListener("visibilitychange", inst.visibilityHandler);
    }

    inst.destroy = () => {
      inst.destroyed = true;
      inst.outputDirty = false;
      clearTimeout(inst.resizeTimer);
      clearTimeout(inst.pollTimer);
      if (inst.fitRaf && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(inst.fitRaf);
        inst.fitRaf = 0;
      }
      cancelScheduledOutputFlush();
      if (
        inst.visibilityHandler &&
        typeof document !== "undefined" &&
        typeof document.removeEventListener === "function"
      ) {
        document.removeEventListener("visibilitychange", inst.visibilityHandler);
        inst.visibilityHandler = null;
      }
      if (inst.resizeObserver) {
        try {
          inst.resizeObserver.disconnect();
        } catch {}
        inst.resizeObserver = null;
      }
      if (inst.themeObserver) {
        try {
          inst.themeObserver.disconnect();
        } catch {}
        inst.themeObserver = null;
      }
      for (const tid of [...inst.sessions.keys()]) {
        disposeSessionView(tid);
      }
      inst.sessions.clear();
    };

    renderTabsBar();
    void initLoad();
    return inst;
  }

  function mount(hostEl, options = {}) {
    if (!hostEl) return null;
    unmount(hostEl);
    const inst = createInstance(hostEl, options);
    mountedInstances.set(hostEl, inst);
    return inst;
  }

  function unmount(hostEl) {
    if (!hostEl) return;
    const prev = mountedInstances.get(hostEl);
    if (prev) {
      prev.destroy();
      mountedInstances.delete(hostEl);
    }
  }

  function fit(hostEl, opts = {}) {
    if (!hostEl) return false;
    const inst = mountedInstances.get(hostEl);
    if (!inst || inst.destroyed) return false;
    return inst.fit(opts);
  }

  function handleEvent(ev) {
    for (const [hostEl, inst] of [...mountedInstances.entries()]) {
      if (hostEl && hostEl.isConnected === false) {
        inst.destroy();
        mountedInstances.delete(hostEl);
        continue;
      }
      inst.handleEvent(ev);
    }
  }

  window.WorkbenchTerminalTab = {
    mount,
    unmount,
    fit,
    handleEvent,
    _renderAnsiToHtml: renderAnsiToHtml,
    _stripAnsi: stripAnsi,
    _TerminalScreen: TerminalScreen,
    _THEMES: {
      dark: XTERM_THEME_DARK,
      light: XTERM_THEME_LIGHT,
    },
  };
})();
