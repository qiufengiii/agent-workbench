/* ==========================================================================
   Agent Workbench — Built-in Interactive PTY Terminal Tab UI
   Zero-dependency Vanilla JS module exposed on window.WorkbenchTerminalTab
   ========================================================================== */

(function () {
  "use strict";

  const MAX_SCROLLBACK_LINES = 1500;
  const MAX_QUOTE_FALLBACK_LINES = 40;

  const ANSI_STD_COLORS = [
    "#18181b", "#dc2626", "#16a34a", "#d97706",
    "#2563eb", "#9333ea", "#0891b2", "#d4d4d8",
  ];
  const ANSI_BRIGHT_COLORS = [
    "#71717a", "#f87171", "#4ade80", "#fbbf24",
    "#60a5fa", "#c084fc", "#22d3ee", "#fafafa",
  ];

  const TERM_SVG = {
    terminal: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
    plus: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    close: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    quote: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>',
    clear: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
    stop: '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>',
  };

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
   * Lightweight line-buffered ANSI / VT100 terminal screen model.
   */
  class TerminalScreen {
    constructor(maxLines = MAX_SCROLLBACK_LINES) {
      this.maxLines = maxLines;
      this.lines = [[]]; // array of line cell arrays: { ch, style }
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

          // OSC sequence: ESC ] ... (BEL or ESC \)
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

          // CSI sequence: ESC [ params final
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

          // Other 2-byte ESC sequence (e.g. ESC ( B, ESC =, ESC >)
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
        // DEC private mode (cursor hide/show, bracketed paste, alt screen)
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
      // Trim trailing blank lines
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

  function keyEventToPtyData(ev) {
    if (!ev) return "";
    // Let browser handle Cmd+C/V/A/R/T/W on macOS
    if (ev.metaKey) return "";
    if (ev.ctrlKey && !ev.altKey) {
      const k = String(ev.key || "").toLowerCase();
      if (k === "c") {
        // If user has text selected, let Ctrl+Shift+C or selection copy pass through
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

    const inst = {
      hostEl,
      chatId,
      cwd,
      api,
      onQuoteToChat,
      showToast,
      destroyed: false,
      loading: false,
      unavailable: false,
      error: "",
      terminals: [],
      activeTermId: "",
      screens: new Map(), // termId -> TerminalScreen
      hydratedIds: new Set(),
      liveEventIds: new Set(),
      cols: 100,
      rows: 30,
      stickToBottom: true,
      cmdHistory: [],
      cmdHistoryIdx: -1,
      resizeObserver: null,
      resizeTimer: null,
      pollTimer: null,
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

    const getActiveTerminal = () => inst.terminals.find((t) => (t.termId || t.id) === inst.activeTermId) || null;

    const measureGrid = () => {
      const vp = inst.dom.viewport;
      if (!vp) return { cols: inst.cols, rows: inst.rows };
      const rect = vp.getBoundingClientRect ? vp.getBoundingClientRect() : { width: 0, height: 0 };
      const w = Math.max(0, (rect.width || vp.clientWidth || 0) - 24);
      const h = Math.max(0, (rect.height || vp.clientHeight || 0) - 18);
      if (w < 80 || h < 60) return { cols: inst.cols, rows: inst.rows };
      const cols = Math.max(40, Math.min(300, Math.floor(w / 7.4)));
      const rows = Math.max(10, Math.min(120, Math.floor(h / 17.5)));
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
      renderScreenOutput();
    };

    const scheduleOutputFlush = () => {
      if (inst.destroyed) return;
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

    const renderScreenOutput = () => {
      inst.outputDirty = false;
      const preEl = inst.dom.output;
      const vpEl = inst.dom.viewport;
      const statusEl = inst.dom.status;
      if (!preEl || !vpEl) return;
      const active = getActiveTerminal();
      if (!active) {
        preEl.innerHTML = "";
        if (statusEl) statusEl.textContent = inst.cwd || "";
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
      preEl.innerHTML = scr.renderHtml() || '<span class="kt-placeholder">终端已就绪，点击此处或下方输入框键入命令...</span>';
      if (isViewportVisible && wasNearBottom) {
        vpEl.scrollTop = vpEl.scrollHeight;
      }
      if (statusEl) {
        const stateText = active.status === "exited"
          ? `已退出 (code ${active.exitCode ?? 0})`
          : "运行中";
        statusEl.textContent = `${stateText} · ${inst.cols}×${inst.rows}${active.cwd ? ` · ${active.cwd}` : ""}`;
      }
    };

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
            inst.activeTermId = tid;
            renderTabsBar();
            void hydrateBuffer(tid, { force: !inst.hydratedIds.has(tid) });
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
      const disableRunning = !active || active.status !== "running" || inst.unavailable;
      if (inst.dom.ctrlCBtn) inst.dom.ctrlCBtn.disabled = disableRunning;
      if (inst.dom.clearBtn) inst.dom.clearBtn.disabled = disableActions;
      if (inst.dom.quoteBtn) inst.dom.quoteBtn.disabled = disableActions;
      if (inst.dom.closeBtn) inst.dom.closeBtn.disabled = disableActions;
      if (inst.dom.cmdInput) inst.dom.cmdInput.disabled = disableRunning;
      if (inst.dom.cmdSendBtn) inst.dom.cmdSendBtn.disabled = disableRunning;
    };

    const renderStateBanner = () => {
      const bannerEl = inst.dom.banner;
      if (!bannerEl) return;
      if (inst.unavailable) {
        bannerEl.className = "kt-banner is-info";
        bannerEl.innerHTML = `
          <span>内置终端服务端接口暂未挂载（<code>/api/chats/:id/terminals</code>），待总装后即可使用。</span>
          <button type="button" class="kt-btn" data-kt-retry>重试</button>`;
        bannerEl.querySelector("[data-kt-retry]")?.addEventListener("click", () => void initLoad());
      } else if (inst.error) {
        bannerEl.className = "kt-banner is-error";
        bannerEl.innerHTML = `
          <span>${escHtml(inst.error)}</span>
          <button type="button" class="kt-btn" data-kt-retry>重试</button>`;
        bannerEl.querySelector("[data-kt-retry]")?.addEventListener("click", () => void initLoad());
      } else if (!inst.loading && inst.terminals.length === 0) {
        bannerEl.className = "kt-banner is-empty";
        bannerEl.innerHTML = `
          <span>当前对话暂无打开的终端会话</span>
          <button type="button" class="kt-btn primary" data-kt-create-first>${TERM_SVG.plus}<span>新建终端</span></button>`;
        bannerEl.querySelector("[data-kt-create-first]")?.addEventListener("click", () => void createTerminal());
      } else {
        bannerEl.className = "kt-banner hidden";
        bannerEl.innerHTML = "";
      }
    };

    const hydrateBuffer = async (termId, { force = false } = {}) => {
      if (!termId || !inst.api || inst.destroyed) return;
      if (!force && inst.hydratedIds.has(termId)) {
        renderScreenOutput();
        return;
      }
      try {
        const res = await inst.api(
          `/api/chats/${encodeURIComponent(inst.chatId)}/terminals/${encodeURIComponent(termId)}/buffer`,
        );
        if (inst.destroyed) return;
        const scr = getScreen(termId);
        scr.reset();
        const rawBuf = typeof res?.buffer === "string" ? res.buffer : typeof res?.data?.buffer === "string" ? res.data.buffer : "";
        if (rawBuf) scr.feed(rawBuf);
        inst.hydratedIds.add(termId);
        const term = inst.terminals.find((t) => (t.termId || t.id) === termId);
        if (term && res?.status) {
          term.status = res.status;
          if (res.exitCode !== undefined) term.exitCode = res.exitCode;
        }
        renderTabsBar();
        renderScreenOutput();
      } catch (err) {
        if (isNotMountedError(err)) {
          inst.unavailable = true;
          renderStateBanner();
        }
      }
    };

    const sendInput = async (data) => {
      const active = getActiveTerminal();
      if (!active || active.status !== "running" || !inst.api || !data) return;
      const tid = active.termId || active.id;
      try {
        await inst.api(
          `/api/chats/${encodeURIComponent(inst.chatId)}/terminals/${encodeURIComponent(tid)}/input`,
          {
            method: "POST",
            body: JSON.stringify({ data }),
          },
        );
        // Fallback one-shot buffer refresh if SSE live events haven't been delivered yet
        if (!inst.liveEventIds.has(tid)) {
          clearTimeout(inst.pollTimer);
          inst.pollTimer = setTimeout(() => {
            if (!inst.destroyed && !inst.liveEventIds.has(tid) && inst.activeTermId === tid) {
              void hydrateBuffer(tid, { force: true });
            }
          }, 260);
        }
      } catch (err) {
        if (isNotMountedError(err)) {
          inst.unavailable = true;
          renderStateBanner();
        } else {
          toast(`终端输入失败: ${err.message}`, true);
        }
      }
    };

    const sendResize = async (cols, rows) => {
      const active = getActiveTerminal();
      if (!active || active.status !== "running" || !inst.api) return;
      const tid = active.termId || active.id;
      inst.cols = cols;
      inst.rows = rows;
      try {
        await inst.api(
          `/api/chats/${encodeURIComponent(inst.chatId)}/terminals/${encodeURIComponent(tid)}/resize`,
          {
            method: "POST",
            body: JSON.stringify({ cols, rows }),
          },
        );
        renderScreenOutput();
      } catch {
        // Non-fatal resize failure
      }
    };

    const createTerminal = async () => {
      if (!inst.api || inst.destroyed) return;
      const { cols, rows } = measureGrid();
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
          inst.activeTermId = tid;
          getScreen(tid);
          renderStateBanner();
          renderTabsBar();
          void hydrateBuffer(tid, { force: true });
          setTimeout(() => {
            if (!inst.destroyed) inst.dom.viewport?.focus?.();
          }, 30);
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
      renderTabsBar();
      if (inst.activeTermId) {
        void hydrateBuffer(inst.activeTermId);
      } else {
        renderScreenOutput();
      }
    };

    const quoteOutputToChat = () => {
      const active = getActiveTerminal();
      if (!active) return;
      const tid = active.termId || active.id;
      let picked = "";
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
          renderTabsBar();
          await hydrateBuffer(inst.activeTermId, { force: true });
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

    // Build DOM
    hostEl.innerHTML = `
      <div class="kt-root" data-kt-root>
        <div class="kt-topbar">
          <div class="kt-sessions-bar" data-kt-tabs></div>
          <div class="kt-actions">
            <button type="button" class="kt-btn" data-kt-new title="新建终端会话">${TERM_SVG.plus}<span>新建</span></button>
            <button type="button" class="kt-btn" data-kt-ctrlc title="发送中断信号 (Ctrl+C)">${TERM_SVG.stop}<span>Ctrl+C</span></button>
            <button type="button" class="kt-btn" data-kt-clear title="清屏 (Ctrl+L)">${TERM_SVG.clear}<span>清屏</span></button>
            <button type="button" class="kt-btn primary" data-kt-quote title="将选中文本或最近输出引用到对话">${TERM_SVG.quote}<span>引用到对话</span></button>
            <button type="button" class="kt-btn danger" data-kt-close-active title="关闭当前终端">${TERM_SVG.close}</button>
          </div>
        </div>
        <div class="kt-banner hidden" data-kt-banner></div>
        <div class="kt-viewport" data-kt-viewport tabindex="0" role="region" aria-label="交互式终端输出">
          <pre class="kt-output" data-kt-output></pre>
        </div>
        <div class="kt-input-bar">
          <span class="kt-prompt-sig">$</span>
          <input type="text" class="kt-cmd-input" data-kt-cmd-input placeholder="输入命令并按回车执行，或点击上方终端直接按键交互..." autocomplete="off" spellcheck="false" />
          <button type="button" class="kt-btn" data-kt-cmd-send>执行</button>
        </div>
        <div class="kt-statusbar">
          <span class="kt-status-text mono truncate" data-kt-status>${escHtml(cwd || "就绪")}</span>
        </div>
      </div>`;

    inst.dom = {
      root: hostEl.querySelector("[data-kt-root]"),
      tabs: hostEl.querySelector("[data-kt-tabs]"),
      banner: hostEl.querySelector("[data-kt-banner]"),
      viewport: hostEl.querySelector("[data-kt-viewport]"),
      output: hostEl.querySelector("[data-kt-output]"),
      status: hostEl.querySelector("[data-kt-status]"),
      newBtn: hostEl.querySelector("[data-kt-new]"),
      ctrlCBtn: hostEl.querySelector("[data-kt-ctrlc]"),
      clearBtn: hostEl.querySelector("[data-kt-clear]"),
      quoteBtn: hostEl.querySelector("[data-kt-quote]"),
      closeBtn: hostEl.querySelector("[data-kt-close-active]"),
      cmdInput: hostEl.querySelector("[data-kt-cmd-input]"),
      cmdSendBtn: hostEl.querySelector("[data-kt-cmd-send]"),
    };

    inst.dom.newBtn?.addEventListener("click", () => void createTerminal());
    inst.dom.ctrlCBtn?.addEventListener("click", () => void sendInput("\x03"));
    inst.dom.clearBtn?.addEventListener("click", () => {
      const active = getActiveTerminal();
      if (!active) return;
      const tid = active.termId || active.id;
      getScreen(tid).reset();
      renderScreenOutput();
      if (active.status === "running") {
        void sendInput("\x0c");
      }
    });
    inst.dom.quoteBtn?.addEventListener("click", () => quoteOutputToChat());
    inst.dom.closeBtn?.addEventListener("click", () => {
      if (inst.activeTermId) void closeTerminal(inst.activeTermId);
    });

    // Direct terminal key capture
    inst.dom.viewport?.addEventListener("keydown", (ev) => {
      const data = keyEventToPtyData(ev);
      if (!data) return;
      ev.preventDefault();
      ev.stopPropagation();
      void sendInput(data);
    });

    inst.dom.viewport?.addEventListener("paste", (ev) => {
      const text = ev.clipboardData?.getData("text");
      if (!text) return;
      ev.preventDefault();
      void sendInput(text);
    });

    inst.dom.viewport?.addEventListener("scroll", () => {
      const vp = inst.dom.viewport;
      if (!vp || vp.clientHeight <= 0) return;
      inst.stickToBottom = vp.scrollHeight - vp.scrollTop - vp.clientHeight < 42;
    });

    // Command input bar (IME-friendly)
    let composing = false;
    inst.dom.cmdInput?.addEventListener("compositionstart", () => { composing = true; });
    inst.dom.cmdInput?.addEventListener("compositionend", () => { composing = false; });

    const submitCmdInput = () => {
      const inputEl = inst.dom.cmdInput;
      if (!inputEl) return;
      const val = inputEl.value;
      if (val.trim()) {
        inst.cmdHistory.push(val);
        if (inst.cmdHistory.length > 100) inst.cmdHistory.shift();
      }
      inst.cmdHistoryIdx = inst.cmdHistory.length;
      inputEl.value = "";
      void sendInput(`${val}\r`);
    };

    inst.dom.cmdInput?.addEventListener("keydown", (ev) => {
      if (composing) return;
      if (ev.key === "Enter") {
        ev.preventDefault();
        submitCmdInput();
      } else if (ev.key === "c" && ev.ctrlKey) {
        ev.preventDefault();
        void sendInput("\x03");
      } else if (ev.key === "ArrowUp" && inst.cmdHistory.length) {
        ev.preventDefault();
        inst.cmdHistoryIdx = Math.max(0, inst.cmdHistoryIdx - 1);
        inst.dom.cmdInput.value = inst.cmdHistory[inst.cmdHistoryIdx] || "";
      } else if (ev.key === "ArrowDown" && inst.cmdHistory.length) {
        ev.preventDefault();
        inst.cmdHistoryIdx = Math.min(inst.cmdHistory.length, inst.cmdHistoryIdx + 1);
        inst.dom.cmdInput.value = inst.cmdHistory[inst.cmdHistoryIdx] || "";
      }
    });
    inst.dom.cmdSendBtn?.addEventListener("click", () => submitCmdInput());

    // ResizeObserver for dynamic PTY cols/rows
    if (typeof ResizeObserver !== "undefined" && inst.dom.viewport) {
      inst.resizeObserver = new ResizeObserver(() => {
        clearTimeout(inst.resizeTimer);
        inst.resizeTimer = setTimeout(() => {
          if (inst.destroyed) return;
          const next = measureGrid();
          if (next.cols !== inst.cols || next.rows !== inst.rows) {
            void sendResize(next.cols, next.rows);
          }
        }, 160);
      });
      inst.resizeObserver.observe(inst.dom.viewport);
    }

    inst.fit = ({ forceResize = false } = {}) => {
      if (inst.destroyed) return false;
      if (inst.outputDirty) {
        cancelScheduledOutputFlush();
        flushOutput();
      }
      const vp = inst.dom.viewport;
      if (vp && vp.clientHeight > 0 && inst.stickToBottom) {
        vp.scrollTop = vp.scrollHeight;
      }
      const rect = vp?.getBoundingClientRect ? vp.getBoundingClientRect() : { width: 0, height: 0 };
      const w = Math.max(0, (rect.width || vp?.clientWidth || 0) - 24);
      const h = Math.max(0, (rect.height || vp?.clientHeight || 0) - 18);
      if (w < 80 || h < 60) {
        // Hidden slot or unlaid-out viewport: keep last valid cols/rows and never shrink PTY to 0x0
        return false;
      }
      const next = measureGrid();
      if (forceResize || next.cols !== inst.cols || next.rows !== inst.rows) {
        void sendResize(next.cols, next.rows);
        return true;
      }
      return false;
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
        const scr = getScreen(evTermId);
        scr.feed(String(payload.data || ""));
        if (evTermId === inst.activeTermId) {
          scheduleOutputFlush();
        }
      } else if (type === "terminal_exit") {
        const term = inst.terminals.find((t) => (t.termId || t.id) === evTermId);
        if (term) {
          term.status = "exited";
          term.exitCode = payload.exitCode ?? 0;
          term.signal = payload.signal || null;
        }
        const scr = getScreen(evTermId);
        scr.feed(`\r\n\x1b[90m[进程已退出, exitCode=${payload.exitCode ?? 0}]\x1b[0m\r\n`);
        renderTabsBar();
        if (evTermId === inst.activeTermId) {
          scheduleOutputFlush();
        }
      }
    };

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      inst.visibilityHandler = () => {
        if (inst.destroyed) return;
        if (!document.hidden) {
          if (inst.outputDirty) {
            cancelScheduledOutputFlush();
            flushOutput();
          }
        } else if (inst.outputDirty && inst.renderRaf) {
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
  };
})();
