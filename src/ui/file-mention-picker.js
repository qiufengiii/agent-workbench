/* ==========================================================================
   Agent Workbench — @file / @folder Mention Picker Helpers
   Reuses GET /api/chats/:id/files/search and GET /api/chats/:id/files/tree
   Zero-dependency Vanilla JS module exposed on window.WorkbenchFileMentionPicker
   ========================================================================== */

(function () {
  "use strict";

  const DEFAULT_DEBOUNCE_MS = 140;
  const DEFAULT_LIMIT = 24;
  const TREE_CACHE_TTL_MS = 15_000;
  const PREFIX_RE = /^(?:file|files|path|dir|folder|文件|目录|路径)[:：]\s*/i;

  const SVG = {
    folder:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
    file:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    code:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
    image:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
  };

  const CODE_EXTS = new Set([
    ".js",
    ".mjs",
    ".cjs",
    ".ts",
    ".tsx",
    ".jsx",
    ".swift",
    ".py",
    ".go",
    ".rs",
    ".java",
    ".kt",
    ".c",
    ".cpp",
    ".h",
    ".hpp",
    ".css",
    ".scss",
    ".html",
    ".vue",
    ".svelte",
    ".sh",
    ".json",
    ".yaml",
    ".yml",
    ".toml",
    ".sql",
  ]);

  const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp"]);

  const MIME_BY_EXT = {
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".ts": "text/typescript",
    ".tsx": "text/typescript",
    ".jsx": "text/javascript",
    ".json": "application/json",
    ".md": "text/markdown",
    ".css": "text/css",
    ".html": "text/html",
    ".swift": "text/x-swift",
    ".py": "text/x-python",
    ".sh": "text/x-shellscript",
    ".yaml": "text/yaml",
    ".yml": "text/yaml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
  };

  // Per-scope debounce trackers and lightweight root-tree directory cache
  const pendingDebounces = new Map();
  const rootTreeCache = new Map();

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function joinPaths(base, rel) {
    const cleanBase = String(base || "").replace(/[\\/]+$/, "");
    const cleanRel = String(rel || "").replace(/^[\\/]+/, "");
    if (!cleanBase) return cleanRel;
    if (!cleanRel) return cleanBase;
    return `${cleanBase}/${cleanRel}`;
  }

  function basename(p) {
    const clean = String(p || "").replace(/[\\/]+$/, "");
    if (!clean) return "";
    const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
    return idx >= 0 ? clean.slice(idx + 1) : clean;
  }

  function dirname(p) {
    const clean = String(p || "").replace(/[\\/]+$/, "");
    const idx = clean.lastIndexOf("/");
    return idx > 0 ? clean.slice(0, idx) : "";
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  /**
   * Computes fuzzy/substring match score and highlight ranges on `text` for `query`.
   * Returns { matched: boolean, score: number, ranges: Array<[start, end]> }.
   */
  function computeFuzzyMatch(text, query) {
    const str = String(text || "");
    const q = String(query || "").trim();
    if (!q) return { matched: true, score: 1, ranges: [] };
    if (!str) return { matched: false, score: 0, ranges: [] };

    const strLower = str.toLowerCase();
    const qLower = q.toLowerCase();

    // 1. Direct substring match (highest quality)
    const directIdx = strLower.indexOf(qLower);
    if (directIdx >= 0) {
      let score = 100;
      if (directIdx === 0) score += 40;
      else if (str[directIdx - 1] === "/" || str[directIdx - 1] === "-" || str[directIdx - 1] === "_" || str[directIdx - 1] === ".") {
        score += 24;
      }
      if (strLower === qLower) score += 60;
      score -= Math.min(30, str.length * 0.25);
      return {
        matched: true,
        score,
        ranges: [[directIdx, directIdx + qLower.length]],
      };
    }

    // 2. Subsequence fuzzy match (e.g. "ibp" -> "inbox-panel.js")
    const ranges = [];
    let qi = 0;
    let score = 30;
    let streak = 0;
    let lastMatch = -2;

    for (let si = 0; si < strLower.length && qi < qLower.length; si++) {
      if (strLower[si] === qLower[qi]) {
        if (si === lastMatch + 1) {
          streak += 1;
          score += 6 + Math.min(8, streak * 2);
          ranges[ranges.length - 1][1] = si + 1;
        } else {
          streak = 1;
          const atBoundary =
            si === 0 ||
            str[si - 1] === "/" ||
            str[si - 1] === "-" ||
            str[si - 1] === "_" ||
            str[si - 1] === "." ||
            (str[si] >= "A" && str[si] <= "Z");
          score += atBoundary ? 10 : 2;
          ranges.push([si, si + 1]);
        }
        lastMatch = si;
        qi += 1;
      }
    }

    if (qi < qLower.length) {
      return { matched: false, score: 0, ranges: [] };
    }
    score -= Math.min(20, (str.length - qLower.length) * 0.2);
    return { matched: true, score, ranges };
  }

  function highlightRangesHtml(text, ranges) {
    const str = String(text || "");
    if (!str) return "";
    if (!Array.isArray(ranges) || !ranges.length) return esc(str);

    let out = "";
    let cursor = 0;
    for (const [start, end] of ranges) {
      const s = Math.max(cursor, Math.min(str.length, Number(start) || 0));
      const e = Math.max(s, Math.min(str.length, Number(end) || 0));
      if (s > cursor) out += esc(str.slice(cursor, s));
      if (e > s) out += `<mark class="cref-mark">${esc(str.slice(s, e))}</mark>`;
      cursor = e;
    }
    if (cursor < str.length) out += esc(str.slice(cursor));
    return out;
  }

  function normalizeEntry(raw, { cwd = "", query = "" } = {}) {
    if (!raw || typeof raw !== "object") return null;
    const isDir = raw.type === "dir" || raw.kind === "folder" || raw.isDir === true;
    const relPath = String(raw.relPath || "").replace(/^\/+/, "");
    const absPath = String(raw.path || (cwd && relPath ? joinPaths(cwd, relPath) : relPath)).trim();
    const name = String(raw.name || basename(relPath || absPath)).trim();
    if (!name && !relPath && !absPath) return null;

    const ext = isDir ? "" : String(raw.ext || (name.includes(".") ? `.${name.split(".").pop().toLowerCase()}` : "")).toLowerCase();
    const size = isDir ? 0 : Math.max(0, Number(raw.size || 0));
    const displayPath = relPath || absPath || name;
    const parentDir = dirname(relPath);

    const nameMatch = computeFuzzyMatch(name, query);
    const pathMatch = computeFuzzyMatch(displayPath, query);
    const score =
      (nameMatch.matched ? nameMatch.score + 20 : 0) +
      (pathMatch.matched ? pathMatch.score : 0) +
      (isDir ? 4 : 0);

    return {
      kind: isDir ? "folder" : "file",
      type: isDir ? "dir" : "file",
      isDir,
      name,
      relPath: displayPath,
      parentDir,
      path: absPath,
      cwd: String(cwd || raw.cwd || ""),
      size,
      ext,
      query,
      score,
      nameRanges: nameMatch.matched ? nameMatch.ranges : [],
      pathRanges: pathMatch.matched ? pathMatch.ranges : [],
    };
  }

  async function callApi(apiFn, url, signal) {
    if (typeof apiFn === "function") {
      return await apiFn(url, signal ? { signal } : undefined);
    }
    const resp = await fetch(url, signal ? { signal } : undefined);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  async function fetchTreeCached({ chatId, cwd = "", relPath = "", showHidden = false, api, signal }) {
    const cacheKey = `${chatId}\0${cwd}\0${relPath}\0${showHidden ? 1 : 0}`;
    const cached = rootTreeCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < TREE_CACHE_TTL_MS) {
      return cached.tree;
    }
    const params = new URLSearchParams();
    if (cwd) params.set("cwd", cwd);
    if (relPath) params.set("path", relPath);
    if (showHidden) params.set("showHidden", "1");
    const url = `/api/chats/${encodeURIComponent(chatId)}/files/tree${params.toString() ? `?${params.toString()}` : ""}`;
    const res = await callApi(api, url, signal);
    const tree = res?.tree || { cwd: cwd || "", relPath: relPath || "", entries: [] };
    rootTreeCache.set(cacheKey, { ts: Date.now(), tree });
    if (rootTreeCache.size > 40) {
      const oldest = rootTreeCache.keys().next().value;
      if (oldest !== undefined) rootTreeCache.delete(oldest);
    }
    return tree;
  }

  function extractAncestorDirs(files, resolvedCwd, query) {
    const seen = new Set();
    const dirs = [];
    for (const f of files) {
      const rel = String(f?.relPath || "");
      const parts = rel.split("/").filter(Boolean);
      for (let depth = 1; depth < parts.length; depth++) {
        const dirRel = parts.slice(0, depth).join("/");
        if (seen.has(dirRel)) continue;
        seen.add(dirRel);
        const dirName = parts[depth - 1];
        const mName = computeFuzzyMatch(dirName, query);
        const mPath = computeFuzzyMatch(dirRel, query);
        if (!mName.matched && !mPath.matched) continue;
        const entry = normalizeEntry(
          {
            name: dirName,
            relPath: dirRel,
            path: joinPaths(resolvedCwd, dirRel),
            type: "dir",
          },
          { cwd: resolvedCwd, query },
        );
        if (entry) dirs.push(entry);
      }
    }
    return dirs;
  }

  async function executeSearch({ chatId, cwd = "", query = "", api, limit = DEFAULT_LIMIT, showHidden = false, signal }) {
    const cleanChatId = String(chatId || "").trim();
    if (!cleanChatId) {
      return { cwd: String(cwd || ""), query: "", items: [], entries: [] };
    }

    const rawQuery = String(query || "").trim();
    const cleanedQuery = rawQuery.replace(PREFIX_RE, "").trim();
    const maxItems = Math.max(1, Math.min(100, Number(limit) || DEFAULT_LIMIT));

    // Mode 1: Empty query OR explicit trailing-slash directory navigation -> /files/tree
    if (!cleanedQuery || cleanedQuery.endsWith("/")) {
      const targetRelDir = cleanedQuery.replace(/\/+$/, "");
      try {
        const tree = await fetchTreeCached({
          chatId: cleanChatId,
          cwd,
          relPath: targetRelDir,
          showHidden,
          api,
          signal,
        });
        const resolvedCwd = String(tree?.cwd || cwd || "");
        const entries = (Array.isArray(tree?.entries) ? tree.entries : [])
          .slice(0, maxItems)
          .map((e) => normalizeEntry(e, { cwd: resolvedCwd, query: "" }))
          .filter(Boolean);
        return { cwd: resolvedCwd, query: cleanedQuery, items: entries, entries };
      } catch (err) {
        if (err?.name === "AbortError") {
          return { cwd: String(cwd || ""), query: cleanedQuery, items: [], entries: [], cancelled: true };
        }
        return { cwd: String(cwd || ""), query: cleanedQuery, items: [], entries: [], error: err?.message || String(err) };
      }
    }

    // Mode 2: Fuzzy search via /files/search + directory candidates from root tree & parent paths
    const params = new URLSearchParams();
    params.set("q", cleanedQuery);
    params.set("limit", String(Math.min(100, maxItems * 2)));
    if (cwd) params.set("cwd", cwd);
    if (showHidden) params.set("showHidden", "1");

    const searchUrl = `/api/chats/${encodeURIComponent(cleanChatId)}/files/search?${params.toString()}`;
    const [searchRes, rootTree] = await Promise.all([
      callApi(api, searchUrl, signal).catch((err) => {
        if (err?.name === "AbortError") return { _aborted: true };
        return { results: { cwd, query: cleanedQuery, files: [] }, _error: err?.message || String(err) };
      }),
      fetchTreeCached({ chatId: cleanChatId, cwd, relPath: "", showHidden, api, signal }).catch(() => null),
    ]);

    if (searchRes?._aborted) {
      return { cwd: String(cwd || ""), query: cleanedQuery, items: [], entries: [], cancelled: true };
    }

    const resultsObj = searchRes?.results || searchRes || {};
    const resolvedCwd = String(resultsObj.cwd || rootTree?.cwd || cwd || "");
    const rawFiles = Array.isArray(resultsObj.files) ? resultsObj.files : [];

    const byRelPath = new Map();

    // Matching top-level directories from /files/tree
    if (Array.isArray(rootTree?.entries)) {
      for (const te of rootTree.entries) {
        if (te?.type !== "dir") continue;
        const mName = computeFuzzyMatch(te.name, cleanedQuery);
        const mPath = computeFuzzyMatch(te.relPath, cleanedQuery);
        if (!mName.matched && !mPath.matched) continue;
        const normalized = normalizeEntry(te, { cwd: resolvedCwd, query: cleanedQuery });
        if (normalized) byRelPath.set(`dir:${normalized.relPath}`, normalized);
      }
    }

    // Matching ancestor directories synthesized from matched files
    for (const dirEntry of extractAncestorDirs(rawFiles, resolvedCwd, cleanedQuery)) {
      const key = `dir:${dirEntry.relPath}`;
      if (!byRelPath.has(key)) byRelPath.set(key, dirEntry);
    }

    // Matched files
    for (const f of rawFiles) {
      const normalized = normalizeEntry({ ...f, type: "file" }, { cwd: resolvedCwd, query: cleanedQuery });
      if (!normalized) continue;
      byRelPath.set(`file:${normalized.relPath}`, normalized);
    }

    const combined = Array.from(byRelPath.values());
    combined.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.relPath.localeCompare(b.relPath);
    });

    const sliced = combined.slice(0, maxItems);
    return {
      cwd: resolvedCwd,
      query: cleanedQuery,
      items: sliced,
      entries: sliced,
      ...(searchRes?._error ? { error: searchRes._error } : {}),
    };
  }

  function cancelSearch(scopeKey = "default") {
    const pending = pendingDebounces.get(scopeKey);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.abortController) {
      try {
        pending.abortController.abort();
      } catch {}
    }
    pendingDebounces.delete(scopeKey);
    if (typeof pending.resolve === "function") {
      pending.resolve({ cwd: "", query: "", items: [], entries: [], cancelled: true });
    }
  }

  function searchFiles({
    chatId,
    cwd = "",
    query = "",
    api,
    limit = DEFAULT_LIMIT,
    debounceMs,
    immediate = false,
    showHidden = false,
    scopeKey,
    signal,
  } = {}) {
    const key = String(scopeKey || chatId || "default");
    const delay = immediate
      ? 0
      : debounceMs !== undefined
        ? Math.max(0, Number(debounceMs) || 0)
        : DEFAULT_DEBOUNCE_MS;

    // Cancel any previous in-flight debounced search for the same scope
    cancelSearch(key);

    if (delay <= 0) {
      return executeSearch({ chatId, cwd, query, api, limit, showHidden, signal });
    }

    return new Promise((resolve) => {
      const ac = typeof AbortController === "function" ? new AbortController() : null;
      const forwardAbort = () => {
        cancelSearch(key);
      };
      if (signal && typeof signal.addEventListener === "function") {
        if (signal.aborted) {
          resolve({ cwd: String(cwd || ""), query: String(query || ""), items: [], entries: [], cancelled: true });
          return;
        }
        signal.addEventListener("abort", forwardAbort, { once: true });
      }

      const timer = setTimeout(async () => {
        const current = pendingDebounces.get(key);
        if (!current || current.timer !== timer) return;
        current.timer = null;
        try {
          const result = await executeSearch({
            chatId,
            cwd,
            query,
            api,
            limit,
            showHidden,
            signal: ac ? ac.signal : signal,
          });
          if (pendingDebounces.get(key) === current) {
            pendingDebounces.delete(key);
          }
          resolve(result);
        } catch (err) {
          if (pendingDebounces.get(key) === current) {
            pendingDebounces.delete(key);
          }
          resolve({
            cwd: String(cwd || ""),
            query: String(query || ""),
            items: [],
            entries: [],
            error: err?.message || String(err),
          });
        } finally {
          if (signal && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", forwardAbort);
          }
        }
      }, delay);

      pendingDebounces.set(key, { timer, abortController: ac, resolve });
    });
  }

  function pickEntryIcon(entry) {
    if (entry?.isDir || entry?.type === "dir" || entry?.kind === "folder") return SVG.folder;
    const ext = String(entry?.ext || "").toLowerCase();
    if (IMAGE_EXTS.has(ext)) return SVG.image;
    if (CODE_EXTS.has(ext)) return SVG.code;
    return SVG.file;
  }

  function renderItemHtml(entry, options = {}) {
    if (!entry || typeof entry !== "object") return "";
    const isDir = entry.isDir === true || entry.type === "dir" || entry.kind === "folder";
    const name = String(entry.name || basename(entry.relPath || entry.path) || "");
    const relPath = String(entry.relPath || entry.path || name);
    const parentDir = entry.parentDir !== undefined ? entry.parentDir : dirname(relPath);
    const query = String(options.query !== undefined ? options.query : entry.query || "");
    const active = Boolean(options.active);
    const attached = Boolean(options.attached);
    const idxAttr = options.idx !== undefined ? ` data-mention-idx="${Number(options.idx)}"` : "";

    const nameRanges =
      Array.isArray(entry.nameRanges) && entry.nameRanges.length
        ? entry.nameRanges
        : computeFuzzyMatch(name, query).ranges;
    const pathRanges =
      Array.isArray(entry.pathRanges) && entry.pathRanges.length
        ? entry.pathRanges
        : computeFuzzyMatch(parentDir || relPath, query).ranges;

    const highlightedName = highlightRangesHtml(isDir ? `${name}/` : name, nameRanges);
    const subText = parentDir
      ? highlightRangesHtml(parentDir, pathRanges)
      : isDir
        ? "工作区目录"
        : "工作区根目录";

    const typeBadge = isDir
      ? '<span class="gc-mention-file-badge is-dir">目录</span>'
      : entry.ext
        ? `<span class="gc-mention-file-badge is-file">${esc(entry.ext)}</span>`
        : '<span class="gc-mention-file-badge is-file">文件</span>';
    const sizeText = !isDir && entry.size > 0 ? formatBytes(entry.size) : "";
    const iconColor = isDir ? "color: var(--amber, #d97706);" : "color: var(--accent, #1b4ed8);";

    return `
      <button type="button"
        class="gc-mention-option gc-mention-option-file ${isDir ? "is-dir" : "is-file"}${active ? " active" : ""}${attached ? " is-selected" : ""}"
        ${idxAttr}
        data-file-path="${esc(entry.path || relPath)}"
        data-file-rel="${esc(relPath)}"
        data-file-type="${isDir ? "dir" : "file"}"
        role="option"
        aria-selected="${active ? "true" : "false"}">
        <span class="gc-mention-file-icon" aria-hidden="true" style="display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:6px;flex-shrink:0;background:var(--surface-subtle);${iconColor}">${pickEntryIcon(entry)}</span>
        <div class="gc-mention-opt-text">
          <div class="gc-mention-opt-top">
            <span class="gc-mention-opt-name">${highlightedName}</span>
            ${typeBadge}
            ${sizeText ? `<span class="muted" style="font-size:11px;">${esc(sizeText)}</span>` : ""}
            ${attached ? '<span class="gc-mention-chatref-selected">已附加</span>' : ""}
          </div>
          <div class="gc-mention-opt-sub">${subText}</div>
        </div>
      </button>`;
  }

  function buildFileAttachment(entry) {
    if (!entry || typeof entry !== "object") return null;
    const isDir = entry.isDir === true || entry.type === "dir" || entry.kind === "folder";
    const relPath = String(entry.relPath || "").replace(/^\/+/, "");
    const absPath = String(entry.path || relPath).trim();
    const name = String(entry.name || basename(relPath || absPath) || "file").trim();
    const ext = isDir ? "" : String(entry.ext || (name.includes(".") ? `.${name.split(".").pop().toLowerCase()}` : "")).toLowerCase();
    const mimeType = isDir ? "inode/directory" : MIME_BY_EXT[ext] || "application/octet-stream";

    return {
      id: entry.id || `file_ref_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      kind: isDir ? "folder" : "file",
      name,
      path: absPath,
      relPath: relPath || name,
      size: isDir ? 0 : Math.max(0, Number(entry.size || 0)),
      ext,
      mimeType,
      url: "",
      lines: 0,
      localRef: true,
      source: "file_mention",
    };
  }

  async function attachFileEntry(entry, api) {
    const fallback = buildFileAttachment(entry);
    if (!fallback || !fallback.path) return fallback;
    try {
      let res;
      if (typeof api === "function") {
        res = await api("/api/attachments", {
          method: "POST",
          body: JSON.stringify({ localPath: fallback.path }),
        });
      } else if (typeof fetch === "function") {
        const resp = await fetch("/api/attachments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ localPath: fallback.path }),
        });
        res = await resp.json().catch(() => null);
      }
      if (res?.attachment) return { ...fallback, ...res.attachment };
    } catch {}
    return fallback;
  }

  function formatInlineRef(entry) {
    if (!entry || typeof entry !== "object") return "";
    const isDir = entry.isDir === true || entry.type === "dir" || entry.kind === "folder";
    const rawTarget = String(entry.relPath || entry.path || entry.name || "")
      .trim()
      .replace(/^\/+/, "");
    if (!rawTarget) return "";
    const withSlash = isDir && !rawTarget.endsWith("/") ? `${rawTarget}/` : rawTarget;
    if (/\s/.test(withSlash)) {
      return `@"${withSlash}"`;
    }
    return `@${withSlash}`;
  }

  function clearCache(chatId = "") {
    if (!chatId) {
      rootTreeCache.clear();
      return;
    }
    const prefix = `${chatId}\0`;
    for (const k of Array.from(rootTreeCache.keys())) {
      if (k.startsWith(prefix)) rootTreeCache.delete(k);
    }
  }

  const publicApi = {
    searchFiles,
    renderItemHtml,
    buildFileAttachment,
    formatInlineRef,
    attachFileEntry,
    cancelSearch,
    clearCache,
    computeFuzzyMatch,
  };

  if (typeof window !== "undefined") {
    window.WorkbenchFileMentionPicker = publicApi;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.WorkbenchFileMentionPicker = publicApi;
  }
})();
