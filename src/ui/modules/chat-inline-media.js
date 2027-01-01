/* Agent Workbench — Inline Chat Media, QR Cards & Live Browser QR Dock (Calm Monochrome) */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root && typeof root === "object") root.WorkbenchChatInlineMedia = api;
  if (typeof window !== "undefined") window.WorkbenchChatInlineMedia = api;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchChatInlineMedia = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|ico|avif)$/i;
  const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v|avi|mkv|ogv)$/i;
  const NON_IMAGE_EXT_RE = /\.(?:txt|log|json|md|markdown|pdf|csv|html?|xml|ya?ml|zip|tar|gz|js|mjs|cjs|ts|tsx|jsx|css|scss|py|go|rs|java|sh)$/i;
  const QR_KEYWORD_RE = /(?:qr[_-]?code|qrcode|二\s*维\s*码|扫码|扫描登录|微信登录|login[_-]?qr|pair[_-]?qr|auth[_-]?qr|scan[_-]?qr)/i;
  const MD_API_IMG_RE = /^\/api\/(?:attachments\/[^\s"'<>]+|chats\/[^/\s"'<>]+\/(?:files\/raw\?[^\s"'<>#]+|resources\/[^/\s"'<>]+\/qr-image(?:\?[^\s"'<>#]*)?)(?:#[^\s"'<>]*)?)$/;
  const FENCE_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/;
  const BARE_URL_RE = /(^|[^A-Za-z0-9_])((?:https?:\/\/|file:\/\/)[^\s<>"'`)\]}\u2018-\u201D\u3000-\u303F\uFF00-\uFFEF]+)/gi;
  const INLINE_CODE_RE = /(`+)([^`\n]+?)\1/g;
  const IMG_TAG_RE = /<img\b[^>]*>/gi;
  const LOCAL_PATH_RE = /(?:^|[\s([{"'（【「])((?:file:\/\/(?:localhost)?\/|\/|~\/|\.\.?\/)[^\s<>"'`)\]}，。；：！？,;:]+?\.(?:png|jpe?g|webp|gif|bmp|svg|ico|avif))(?=$|[\s.,;:!?)\]}"'）】」。，；！？?#])/gi;
  const _qrCacheByChat = new Map(), _dockPending = new WeakMap(), _dockBound = new WeakSet();
  const SVG_OPEN = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';
  const SVG_CLOSE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  const SVG_PREV = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>';
  const SVG_NEXT = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>';
  const defaultEsc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  const stripQueryHash = (raw) => String(raw ?? "").split("#")[0].split("?")[0];
  const isSafeHttpUrl = (raw) => /^https?:\/\/[^\s<>'"\u0000-\u001f]+$/i.test(String(raw ?? "").trim());
  const addFirst = (map, k, v) => { if (k && !map.has(k)) map.set(k, v); };
  const hashSig = (str) => { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };
  const extractDomain = (u) => { if (!isSafeHttpUrl(u)) return ""; try { return new URL(u).hostname || ""; } catch { return ""; } };
  function isSafeMediaUrl(rawUrl) {
    const raw = String(rawUrl ?? "").trim();
    if (!raw || /^(?:javascript|vbscript|data):/i.test(raw) || /[\u0000-\u001f\u007f<>'"]/.test(raw)) return false;
    if (isSafeHttpUrl(raw)) return true;
    if (!raw.startsWith("/api/")) return false;
    const pathOnly = safeDecode(stripQueryHash(raw)).replace(/\\/g, "/");
    return MD_API_IMG_RE.test(raw) && !/[\u0000-\u001f\u007f]/.test(pathOnly) && !/(?:^|\/)\.\.(?:\/|$)/.test(pathOnly);
  }
  function normalizePathKey(rawPath) {
    let s = String(rawPath ?? "").trim();
    if (!s) return "";
    if (/^file:\/\/(?:localhost)?\//i.test(s)) s = s.replace(/^file:\/\/(?:localhost)?/i, "");
    return (s = safeDecode(stripQueryHash(s)).replace(/\\/g, "/")).startsWith("/api/") ? "" : s.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  }
  function getBasenameLower(raw) { const p = stripQueryHash(safeDecode(String(raw ?? "").trim())).replace(/\\/g, "/").split("/"); return (p[p.length - 1] || "").trim().toLowerCase(); }
  function joinBasePath(baseDir, relPath) {
    const b = String(baseDir ?? "").trim().replace(/\\/g, "/"), r = String(relPath ?? "").trim().replace(/\\/g, "/");
    if (!b || r.startsWith("/") || r.startsWith("~/")) return r;
    const isAbs = b.startsWith("/"), isHome = b === "~" || b.startsWith("~/"), out = [];
    for (const seg of `${isHome ? b.slice(2) : isAbs ? b.slice(1) : b}/${r}`.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") { if (out.length && out[out.length - 1] !== "..") out.pop(); else if (!isAbs) out.push(".."); } else out.push(seg);
    }
    return (isAbs ? "/" : isHome ? "~/" : "") + out.join("/");
  }
  function buildRawFileUrl(chatId, rawPath) { const cid = String(chatId || "").trim(), p = String(rawPath || "").trim(); return cid && p && !/[\u0000-\u001f\u007f]/.test(p) ? `/api/chats/${encodeURIComponent(cid)}/files/raw?path=${encodeURIComponent(p)}` : ""; }
  function makeMediaItem(fields) {
    return { id: "", src: "", fullSrc: "", qrCropUrl: "", path: "", openPath: "", url: "", rawUrl: "", name: "图片", basename: "", title: "", memberId: "", memberLabel: "", messageId: "", createdAt: 0, updatedAt: 0, isQr: false, isQrCrop: false, isBrowserQr: false, isAutoBrowserQr: false, pageUrl: "", pageTitle: "", hintText: "", watchId: "", tabId: "", target: "", active: true, silentFallback: false, dedupeKey: "", ...fields };
  }
  function isVideoResource(res) {
    if (!res || typeof res !== "object") return false;
    return String(res.subtype || "").toLowerCase() === "video" || String(res.mimeType || "").toLowerCase().startsWith("video/") || VIDEO_EXT_RE.test(stripQueryHash(res.path || res.rawUrl || res.url || ""));
  }
  function isQrLike(obj) {
    if (!obj || typeof obj !== "object") return false;
    const m = obj.meta && typeof obj.meta === "object" ? obj.meta : obj;
    return Boolean(obj.isQr || obj.isQrCode || obj.hasQrCode || m.isQrCode || m.hasQrCode || String(obj.subtype || "").toLowerCase() === "qrcode" || obj.qrCropUrl || m.qrCropUrl || QR_KEYWORD_RE.test(`${obj.name || ""} ${obj.title || ""} ${obj.path || ""} ${obj.url || ""}`));
  }
  function isImageResource(res) {
    if (!res || typeof res !== "object" || res.hidden || isVideoResource(res)) return false;
    const meta = res.meta && typeof res.meta === "object" ? res.meta : {};
    if (String(res.subtype || "").toLowerCase() === "qrcode" || meta.isQrCode || meta.hasQrCode || String(res.mimeType || "").toLowerCase().startsWith("image/")) return true;
    const probe = `${stripQueryHash(res.path || "")} ${stripQueryHash(res.rawUrl || "")} ${stripQueryHash(res.url || "")}`;
    return IMAGE_EXT_RE.test(probe) || (res.kind === "evidence" && (!stripQueryHash(res.path || "") || !NON_IMAGE_EXT_RE.test(stripQueryHash(res.path || ""))));
  }
  function normalizeResourceEntry(chatId, res) {
    const meta = res.meta && typeof res.meta === "object" ? res.meta : {};
    const fullSrc = isSafeMediaUrl(res.rawUrl) ? String(res.rawUrl).trim() : isSafeMediaUrl(res.url) ? String(res.url).trim() : (res.path ? buildRawFileUrl(chatId, res.path) : "");
    const qrCropUrl = isSafeMediaUrl(meta.qrCropUrl) ? String(meta.qrCropUrl).trim() : "";
    if (!fullSrc && !qrCropUrl) return null;
    const pathStr = String(res.path || "").trim(), normPath = normalizePathKey(pathStr);
    const title = String(res.title || "").trim(), isQr = isQrLike(res);
    const pageUrl = isSafeHttpUrl(meta.pageUrl) ? String(meta.pageUrl).trim() : "";
    return makeMediaItem({
      id: String(res.id || ""), resource: res, src: (isQr && qrCropUrl) ? qrCropUrl : (fullSrc || qrCropUrl), fullSrc, qrCropUrl, path: normPath, originalPath: normalizePathKey(meta.originalPath), openPath: pathStr, url: String(res.url || ""), rawUrl: String(res.rawUrl || ""),
      name: String(title || getBasenameLower(pathStr || fullSrc) || "图片").trim(), basename: getBasenameLower(pathStr || res.rawUrl || res.url || title), title,
      memberId: String(meta.memberId || res.memberId || ""), memberLabel: String(meta.memberLabel || res.memberLabel || ""), messageId: String(meta.messageId || ""),
      createdAt: Number(res.createdAt || meta.detectedAt || res.updatedAt || 0) || 0, updatedAt: Number(res.updatedAt || meta.updatedAt || res.createdAt || 0) || 0,
      isQr, isQrCrop: Boolean(qrCropUrl && fullSrc && qrCropUrl !== fullSrc), isBrowserQr: Boolean(isQr && (meta.qrSource === "browser" || pageUrl)), isAutoBrowserQr: meta.qrSource === "browser",
      pageUrl, pageTitle: String(meta.pageTitle || ""), hintText: String(meta.hintText || res.summary || ""), watchId: String(meta.watchId || ""), tabId: String(meta.tabId || ""), target: String(meta.target || ""),
      active: meta.active !== false, dedupeKey: res.id ? `rid:${res.id}` : normPath ? `path:${normPath.toLowerCase()}` : `url:${fullSrc || qrCropUrl}`,
    });
  }

  function buildChatImageIndex(chat) {
    const chatId = String(chat?.id || "").trim(), resources = Array.isArray(chat?.resources) ? chat.resources : [];
    const items = [], byId = new Map(), byPath = new Map(), byUrl = new Map(), byBasename = new Map(), byTitle = new Map(), sigs = [];
    for (const res of resources) {
      if (!isImageResource(res)) continue;
      const e = normalizeResourceEntry(chatId, res);
      if (!e) continue;
      items.push(e);
      addFirst(byId, e.id, e);
      const addP = (p) => { if (!p) return; addFirst(byPath, p, e); addFirst(byPath, p.toLowerCase(), e); if (/^\/private\/(?:tmp|var)\//i.test(p)) { const s = p.slice(8); addFirst(byPath, s, e); addFirst(byPath, s.toLowerCase(), e); } else if (/^\/(?:tmp|var)\//i.test(p)) { const s = `/private${p}`; addFirst(byPath, s, e); addFirst(byPath, s.toLowerCase(), e); } };
      addP(e.path); addP(e.originalPath);
      for (const u of [e.rawUrl, e.url, e.fullSrc, e.qrCropUrl]) addFirst(byUrl, u, e);
      const addB = (b) => { if (!b) return; const list = byBasename.get(b) || []; if (!list.includes(e)) list.push(e); byBasename.set(b, list); };
      addB(e.basename); addB(e.originalPath ? getBasenameLower(e.originalPath) : "");
      if (e.title) addFirst(byTitle, e.title.toLowerCase(), e);
      sigs.push(`${e.id}:${e.updatedAt}:${e.isQr ? 1 : 0}:${hashSig(e.qrCropUrl || e.fullSrc || "")}:${e.active ? 1 : 0}`);
    }
    return { chatId, items, byId, byPath, byUrl, byBasename, byTitle, mediaSig: items.length ? `${items.length}_${hashSig(sigs.join("|"))}` : "0" };
  }

  function lookupIndexEntry(rawRef, index) {
    const raw = String(rawRef ?? "").trim();
    if (!raw || !index) return null;
    if (index.byId.has(raw)) return index.byId.get(raw);
    if (index.byUrl.has(raw)) return index.byUrl.get(raw);
    const rawQp = raw.startsWith("/api/") ? raw.match(/[?&]path=([^&#]+)/) : null;
    const norm = normalizePathKey(rawQp ? safeDecode(rawQp[1]) : raw);
    if (norm) {
      const low = norm.toLowerCase();
      if (index.byPath.has(norm)) return index.byPath.get(norm);
      if (index.byPath.has(low)) return index.byPath.get(low);
      if (low.includes("/")) { const tail = `/${low.replace(/^\.\//, "")}`, hit = index.items.find((it) => (it.path && it.path.toLowerCase().endsWith(tail)) || (it.originalPath && it.originalPath.toLowerCase().endsWith(tail))); if (hit) return hit; }
    }
    const base = getBasenameLower(raw);
    if (base && IMAGE_EXT_RE.test(base) && index.byBasename.has(base)) { const list = index.byBasename.get(base); return list.find((it) => it.isQr) || list[0] || null; }
    const tHit = index.byTitle.get(raw.toLowerCase());
    return tHit && IMAGE_EXT_RE.test(raw) ? tHit : null;
  }

  function resolveImageResourceForMarkdown(rawImgUrl, chat, index = null) {
    const raw = String(rawImgUrl ?? "").trim();
    if (!raw || /^(?:javascript|vbscript|data):/i.test(raw) || /[\u0000-\u001f\u007f<>'"]/.test(raw)) return null;
    const idx = index || (chat ? buildChatImageIndex(chat) : null);
    const hit = idx?.items?.length ? lookupIndexEntry(raw, idx) : null;
    if (!hit) return null;
    return { src: hit.src, kind: "resource", openPath: hit.openPath, name: hit.name || hit.basename || "图片", resourceId: hit.id, isQr: hit.isQr, fullSrc: hit.fullSrc, qrCropUrl: hit.qrCropUrl };
  }

  function eachKeyOf(obj, fn) {
    if (!obj) return;
    if (obj.id) fn(`rid:${obj.id}`); if (obj.resourceId) fn(`rid:${obj.resourceId}`);
    const emitP = (raw) => { const np = normalizePathKey(raw); if (!np) return; const l = np.toLowerCase(); fn(`path:${l}`); if (/^\/private\/(?:tmp|var)\//i.test(l)) fn(`path:${l.slice(8)}`); else if (/^\/(?:tmp|var)\//i.test(l)) fn(`path:/private${l}`); const b = getBasenameLower(np); if (b && IMAGE_EXT_RE.test(b)) fn(`base:${b}`); };
    for (const u of [obj.src, obj.fullSrc, obj.qrCropUrl, obj.url, obj.rawUrl]) {
      if (typeof u !== "string" || !u) continue;
      fn(`url:${u.trim()}`);
      const qp = u.match(/[?&]path=([^&#]+)/); if (qp) emitP(safeDecode(qp[1]));
    }
    for (const p of [obj.path, obj.openPath, obj.originalPath]) emitP(p);
    if (obj.basename && IMAGE_EXT_RE.test(obj.basename)) fn(`base:${obj.basename}`);
  }

  const registerShownKeys = (set, obj) => { if (set) eachKeyOf(obj, (k) => set.add(k)); };
  const isAlreadyShown = (set, obj) => { let found = false; if (set) eachKeyOf(obj, (k) => { if (set.has(k)) found = true; }); return found; };
  function extractKeysFromRenderedHtml(html, set) {
    const dec = (v) => v.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    IMG_TAG_RE.lastIndex = 0; let m;
    while ((m = IMG_TAG_RE.exec(String(html || ""))) !== null) { const t = m[0]; registerShownKeys(set, { src: dec(t.match(/\bsrc="([^"]+)"/i)?.[1] || ""), url: dec(t.match(/\bdata-preview-img="([^"]+)"/i)?.[1] || ""), openPath: dec(t.match(/\bdata-md-img-path="([^"]+)"/i)?.[1] || "") }); }
  }
  function stripFencedCodeBlocks(rawText) {
    const out = []; let fence = null;
    for (const line of String(rawText ?? "").replace(/\r\n?/g, "\n").split("\n")) {
      if (fence) { const cm = line.match(fence.re); if (cm && cm[1].length <= fence.indent + 3) fence = null; continue; }
      const m = line.match(FENCE_RE);
      if (m && !(m[2][0] === "`" && m[3].includes("`"))) { fence = { indent: m[1].replace(/\t/g, "    ").length, re: new RegExp(`^([ \\t]*)${m[2][0] === "~" ? "~" : "`"}{${m[2].length},}[ \\t]*$`) }; continue; }
      out.push(line);
    }
    return out.join("\n");
  }
  function buildWorkLogText(workLog) {
    if (!Array.isArray(workLog) || !workLog.length) return "";
    const parts = [], visit = (val, d) => {
      if (d > 3 || val == null) return;
      if (typeof val === "string") { if (val.length <= 4000) parts.push(val); }
      else if (Array.isArray(val)) for (let i = 0; i < Math.min(val.length, 40); i++) visit(val[i], d + 1);
      else if (typeof val === "object") for (const k of ["path", "filePath", "command", "summary", "detail", "output", "title", "files", "artifacts", "meta"]) if (val[k] !== undefined) visit(val[k], d + 1);
    };
    for (const e of workLog) visit(e, 0);
    return parts.join("\n");
  }
  function makeCandidateFromRef(rawRef, chat, index, { silentFallback = false, label = "", source = "" } = {}) {
    const clean = String(rawRef ?? "").trim();
    if (!clean) return null;
    const hit = lookupIndexEntry(clean, index);
    if (hit) return { ...hit, name: hit.name || label || hit.basename, memberLabel: hit.memberLabel || source };
    if ((isSafeHttpUrl(clean) && IMAGE_EXT_RE.test(stripQueryHash(clean))) || isSafeMediaUrl(clean)) {
      const base = getBasenameLower(clean);
      return makeMediaItem({ src: clean, fullSrc: clean, url: clean, rawUrl: clean, name: label || base || "图片", basename: base, title: label || "", memberLabel: source, isQr: QR_KEYWORD_RE.test(`${label} ${clean}`), silentFallback: isSafeHttpUrl(clean) ? false : Boolean(silentFallback), dedupeKey: `url:${clean}` });
    }
    const chatId = String(chat?.id || index?.chatId || "").trim(), norm = normalizePathKey(clean);
    if (!norm || !IMAGE_EXT_RE.test(norm) || !chatId) return null;
    const resolved = (norm.includes("/") && !norm.startsWith("/") && !norm.startsWith("~/") && chat?.defaultCwd) ? joinBasePath(chat.defaultCwd, norm) : norm;
    const src = buildRawFileUrl(chatId, resolved);
    if (!src) return null;
    const base = getBasenameLower(resolved);
    return makeMediaItem({ src, fullSrc: src, path: normalizePathKey(resolved), openPath: resolved, url: src, rawUrl: src, name: label || base || "图片", basename: base, title: label || "", memberLabel: source, isQr: QR_KEYWORD_RE.test(`${label} ${resolved}`), silentFallback: Boolean(silentFallback), dedupeKey: `path:${normalizePathKey(resolved).toLowerCase()}` });
  }

  function replaceMarkdownLinks(text, onLink) {
    let out = "", i = 0;
    while (i < text.length) {
      if (text[i] === "[") {
        const close = text.indexOf("]", i + 1);
        if (close > i && text[close + 1] === "(" && !text.slice(i + 1, close).includes("\n")) {
          let p = close + 2, depth = 1; const angle = text[p] === "<";
          while (p < text.length && text[p] !== "\n") {
            const ch = text[p];
            if (ch === "\\" && p + 1 < text.length) { p += 2; continue; }
            if (angle) { if (ch === ">" && text[p + 1] === ")") { depth = 0; p++; break; } } else if (ch === "(") depth++; else if (ch === ")" && --depth === 0) break;
            p++;
          }
          if (depth === 0 && p < text.length) { const raw = text.slice(close + 2, p).trim(); out += onLink(text.slice(i + 1, close), angle ? raw.slice(1, -1).trim() : raw); i = p + 1; continue; }
        }
      }
      out += text[i++];
    }
    return out;
  }
  function collectMessageInlineImages(chat, item, index = null, opts = {}) {
    if (!item || typeof item !== "object") return [];
    const idx = index || buildChatImageIndex(chat), isOwner = Boolean(opts.isOwner || item.kind === "owner");
    const shown = new Set(), out = [], memberLabel = String(item.sender?.label || "");
    const push = (c) => { if (c && !isAlreadyShown(shown, c)) { registerShownKeys(shown, c); out.push(c); } };
    if (opts.renderedProseHtml) extractKeysFromRenderedHtml(opts.renderedProseHtml, shown);
    for (const att of Array.isArray(item.attachments) ? item.attachments : []) {
      if (!att || !(att.kind === "image" || (att.kind === "element" && (att.screenshotUrl || att.url)))) continue;
      const ref = att.screenshotUrl || att.url || att.path || "";
      if (isOwner) registerShownKeys(shown, { src: ref, openPath: att.path || "", basename: getBasenameLower(att.name || ref) });
      else push(makeCandidateFromRef(ref, chat, idx, { label: att.name || "", source: memberLabel }));
    }
    for (const act of Array.isArray(item.actions) ? item.actions : []) {
      if (!act || act.type !== "register_resource") continue;
      const hit = act.resourceId ? idx.byId.get(String(act.resourceId)) : null;
      if (hit) push({ ...hit });
      else if (act.summary && IMAGE_EXT_RE.test(stripQueryHash(act.summary))) push(makeCandidateFromRef(act.summary, chat, idx, { silentFallback: true, source: memberLabel }));
    }
    const wlText = buildWorkLogText(item.workLog), wlBases = new Set();
    if (wlText) {
      let wm; LOCAL_PATH_RE.lastIndex = 0;
      while ((wm = LOCAL_PATH_RE.exec(wlText)) !== null) { const b = getBasenameLower(wm[1]); if (b) wlBases.add(b); }
      for (const base of idx.byBasename.keys()) if (wlText.toLowerCase().includes(base)) wlBases.add(base);
    }
    const cleanText = stripFencedCodeBlocks(item.text || "");
    if (cleanText) {
      const bareText = replaceMarkdownLinks(cleanText, (label, dest) => {
        const d = String(dest || "").trim().replace(/\\([&?/:%#=\-_.() ])/g, "$1"), hit = lookupIndexEntry(d, idx);
        if (hit || (IMAGE_EXT_RE.test(stripQueryHash(d)) && (/^file:\/\//i.test(d) || /^https?:\/\//i.test(d) || d.includes("/")))) {
          push(makeCandidateFromRef(d, chat, idx, { silentFallback: !hit && !isSafeHttpUrl(d), label: label || "", source: memberLabel }));
        }
        return " ";
      });
      let cm; INLINE_CODE_RE.lastIndex = 0;
      while ((cm = INLINE_CODE_RE.exec(bareText)) !== null) {
        const tok = cm[2].trim().replace(/#L\d+(?:-L?\d+)?$/i, "");
        if (!tok || !IMAGE_EXT_RE.test(stripQueryHash(tok))) continue;
        const hit = lookupIndexEntry(tok, idx), base = getBasenameLower(tok);
        const hasPath = /^(?:file:\/\/|https?:\/\/|\/|~\/|\.\.?\/)/.test(tok) || /[\\/]/.test(tok);
        if (hit) push({ ...hit });
        else if (!hasPath && wlBases.has(base)) push(makeCandidateFromRef(tok, chat, idx, { silentFallback: true, source: memberLabel }));
        else if (hasPath) push(makeCandidateFromRef(tok, chat, idx, { silentFallback: !isSafeHttpUrl(tok), source: memberLabel }));
      }
      const noCode = bareText.replace(INLINE_CODE_RE, " ");
      let um; BARE_URL_RE.lastIndex = 0;
      while ((um = BARE_URL_RE.exec(noCode)) !== null) {
        const u = um[2].replace(/[.,;:!?~]+$/, "");
        if (IMAGE_EXT_RE.test(stripQueryHash(u))) push(makeCandidateFromRef(u, chat, idx, { silentFallback: !lookupIndexEntry(u, idx) && /^file:\/\//i.test(u), source: memberLabel }));
      }
      const noUrls = noCode.replace(BARE_URL_RE, " ");
      for (const [base, entries] of idx.byBasename.entries()) {
        if (base.length < 5) continue;
        if (new RegExp(`(?:^|[^A-Za-z0-9_./\\\\-])${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^A-Za-z0-9_.-])`, "i").test(noUrls)) push({ ...(entries.find((it) => it.isQr) || entries[0]) });
      }
    }
    if (wlText) { let wm; LOCAL_PATH_RE.lastIndex = 0; while ((wm = LOCAL_PATH_RE.exec(wlText)) !== null) push(makeCandidateFromRef(wm[1], chat, idx, { silentFallback: true, source: memberLabel })); }
    return out;
  }

  function planTimelineInlineMedia(chat, items, index = null, opts = {}) {
    const idx = index || buildChatImageIndex(chat), list = Array.isArray(items) ? items.filter(Boolean) : [];
    const byMessageId = new Map(), beforeMessageId = new Map(), tailImages = [], globalShown = new Set(), proseMap = opts.renderedProseHtmlById instanceof Map ? opts.renderedProseHtmlById : null;
    for (const item of list) {
      const html = proseMap ? proseMap.get(item.id) || "" : "";
      if (html) extractKeysFromRenderedHtml(html, globalShown);
      const imgs = collectMessageInlineImages(chat, item, idx, { renderedProseHtml: html, isOwner: item.kind === "owner" });
      if (imgs.length) { byMessageId.set(item.id, imgs); for (const im of imgs) registerShownKeys(globalShown, im); }
    }
    const msgById = new Map(list.map((it) => [it.id, it])), rawMsgTs = new Map(), hasMoreBefore = Boolean(chat?.timelineMeta?.hasMoreBefore);
    for (const m of Array.isArray(chat?.timeline) ? chat.timeline : []) if (m?.id && Number(m.ts) > 0) rawMsgTs.set(m.id, Number(m.ts));
    let earliestVisibleTs = 0; for (const it of list) { const t = Number(it.ts) || 0; if (t > 0 && (!earliestVisibleTs || t < earliestVisibleTs)) earliestVisibleTs = t; }
    const attach = (map, mid, e) => { const arr = map.get(mid) || []; arr.push(e); map.set(mid, arr); registerShownKeys(globalShown, e); };
    const getTs = (e) => (e.messageId && rawMsgTs.get(e.messageId)) || Number(e.createdAt || e.updatedAt || 0) || 0;
    for (const { e, ts } of idx.items.map((e) => ({ e, ts: getTs(e) })).sort((a, b) => (a.ts - b.ts) || ((Number(a.e.createdAt) || 0) - (Number(b.e.createdAt) || 0)))) {
      if (isAlreadyShown(globalShown, e) || e.isAutoBrowserQr) continue;
      if (e.messageId && msgById.has(e.messageId)) { attach(byMessageId, e.messageId, e); continue; }
      if (hasMoreBefore && earliestVisibleTs > 0 && (ts === 0 || ts < earliestVisibleTs - 3000)) continue;
      const nextOwnerIdx = list.findIndex((it) => it.kind === "owner" && (Number(it.ts) || 0) > ts), scope = nextOwnerIdx >= 0 ? list.slice(0, nextOwnerIdx) : list;
      const after = scope.filter((it) => it.kind === "member" && (Number(it.ts) || 0) + 3000 >= ts), target = after.find((it) => !it.sender?.role || it.sender.role === "moderator") || after[0];
      if (target) { attach(byMessageId, target.id, e); continue; }
      const anchor = nextOwnerIdx >= 0 ? list.slice(0, nextOwnerIdx + 1).find((it) => (Number(it.ts) || 0) > ts) : null;
      if (anchor) attach(beforeMessageId, anchor.id, ts && ts !== e.createdAt ? { ...e, entryTs: ts } : e); else { tailImages.push(e); registerShownKeys(globalShown, e); }
    }
    return { byMessageId, beforeMessageId, tailImages, shownKeys: globalShown };
  }

  function renderInlineMediaHtml(images, { chatId = "", esc = defaultEsc, sectionLabel = "" } = {}) {
    const list = Array.isArray(images) ? images.filter(Boolean) : [];
    if (!list.length) return "";
    const e = typeof esc === "function" ? esc : defaultEsc, parts = [];
    if (sectionLabel) parts.push(`<div class="cim-section-label">${e(sectionLabel)}</div>`);
    for (const qr of list.filter((it) => it.isQr)) {
      const qrSrc = qr.qrCropUrl || qr.src, title = qr.title || qr.name || "二维码";
      const meta = [qr.memberLabel, extractDomain(qr.pageUrl) || qr.pageTitle].filter(Boolean);
      const btns = [
        `<button type="button" class="cim-btn cim-btn-primary" data-preview-img="${e(qrSrc)}" data-preview-name="${e(title)}" data-preview-qr="1">放大扫码</button>`,
        qr.isQrCrop && qr.fullSrc ? `<button type="button" class="cim-btn" data-preview-img="${e(qr.fullSrc)}" data-preview-name="${e(`${title}（原图）`)}">查看原图</button>` : "",
        qr.isBrowserQr && chatId ? `<button type="button" class="cim-btn" data-cim-qr-scan="${e(chatId)}"${qr.target ? ` data-qr-target="${e(qr.target)}"` : ""}${qr.tabId ? ` data-qr-tab-id="${e(qr.tabId)}"` : ""}>刷新</button>` : "",
        qr.isBrowserQr && isSafeHttpUrl(qr.pageUrl) ? `<button type="button" class="cim-btn" data-wb-open-url="${e(qr.pageUrl)}">查看原页</button>` : "",
        !qr.isBrowserQr && qr.openPath ? `<button type="button" class="cim-btn" data-wb-open-file="${e(qr.openPath)}">打开文件</button>` : "",
      ].filter(Boolean).join("");
      parts.push(`<div class="cim-qr-card" data-cim-key="${e(qr.dedupeKey || qr.src)}"><button type="button" class="cim-qr-pad" data-preview-img="${e(qrSrc)}" data-preview-name="${e(title)}" data-preview-qr="1" title="点击放大扫码"><img src="${e(qrSrc)}" alt="${e(title)}" loading="lazy" /></button><div class="cim-qr-info"><div class="cim-qr-title">${e(title)}</div>${meta.length ? `<div class="cim-qr-meta">${e(meta.join(" · "))}</div>` : ""}${qr.hintText ? `<div class="cim-qr-hint">${e(qr.hintText)}</div>` : ""}<div class="cim-qr-actions">${btns}</div></div></div>`);
    }
    const normals = list.filter((it) => !it.isQr);
    if (normals.length) {
      const tiles = normals.map((img) => {
        const oa = img.openPath ? ` data-wb-open-file="${e(img.openPath)}" title="在右侧工作台打开：${e(img.openPath)}"` : (isSafeHttpUrl(img.url) && !img.url.startsWith("/api/") ? ` data-wb-open-url="${e(img.url)}" title="打开原链接"` : "");
        return `<figure class="cim-tile" data-cim-key="${e(img.dedupeKey || img.src)}"><button type="button" class="cim-tile-media" data-preview-img="${e(img.src)}" data-preview-name="${e(img.name || "图片")}" title="点击查看大图"><img src="${e(img.src)}" alt="${e(img.name || "图片")}" loading="lazy"${img.silentFallback ? ' data-cim-silent="1"' : ""}${img.openPath ? ` data-cim-path="${e(img.openPath)}"` : ""} /></button><figcaption class="cim-tile-foot"><span class="cim-tile-name" title="${e(img.name || "")}">${e(img.name || "图片")}</span>${img.memberLabel ? `<span class="cim-tile-src">${e(img.memberLabel)}</span>` : ""}${oa ? `<button type="button" class="cim-tile-open" aria-label="工作台打开"${oa}>${SVG_OPEN}</button>` : ""}</figcaption></figure>`;
      });
      const n = tiles.length;
      if (n === 1) parts.push(`<div class="cim-carousel is-single" data-cim-carousel><div class="cim-carousel-track" data-cim-track>${tiles[0]}</div></div>`);
      else parts.push(`<div class="cim-carousel" data-cim-carousel><div class="cim-carousel-stage"><div class="cim-carousel-track" data-cim-track>${tiles.join("")}</div><button type="button" class="cim-carousel-nav is-prev" data-cim-prev aria-label="上一张" title="上一张" disabled>${SVG_PREV}</button><button type="button" class="cim-carousel-nav is-next" data-cim-next aria-label="下一张" title="下一张">${SVG_NEXT}</button></div><div class="cim-carousel-bar"><span class="cim-carousel-counter" data-cim-counter>1 / ${n}</span>${n <= 10 ? `<div class="cim-carousel-dots" data-cim-dots>${renderDotsHtml(n, 0)}</div>` : ""}</div></div>`);
    }
    return `<div class="cim-group">${parts.join("")}</div>`;
  }
  const renderDotsHtml = (count, active) => Array.from({ length: count }, (_, i) => `<button type="button" class="cim-carousel-dot${i === active ? " is-active" : ""}" data-cim-dot="${i}" aria-label="第 ${i + 1} 张"${i === active ? ' aria-current="true"' : ""}></button>`).join("");
  const getTrackWidth = (t) => Number(t?.clientWidth) || Number(t?.offsetWidth) || Number(t?.getBoundingClientRect?.().width) || 0;
  function syncCarousel(carousel, explicitIdx) {
    const track = carousel?.querySelector?.("[data-cim-track]"), count = track?.querySelectorAll?.(".cim-tile").length || 0;
    if (!count) { const grp = carousel?.closest?.(".cim-group"); carousel?.remove?.(); if (grp && !grp.querySelectorAll?.(".cim-qr-card, .cim-carousel").length) grp.remove?.(); return 0; }
    const prev = carousel.querySelector?.("[data-cim-prev]"), next = carousel.querySelector?.("[data-cim-next]"), bar = carousel.querySelector?.(".cim-carousel-bar"), counter = carousel.querySelector?.("[data-cim-counter]");
    if (count === 1) { carousel.classList?.add?.("is-single"); if (carousel.dataset) carousel.dataset.cimIndex = "0"; prev?.remove?.(); next?.remove?.(); bar?.remove?.(); return 1; }
    carousel.classList?.remove?.("is-single");
    const w = getTrackWidth(track), raw = Number.isInteger(explicitIdx) ? explicitIdx : (w > 0 && Number.isFinite(Number(track.scrollLeft)) ? Math.round(Number(track.scrollLeft) / w) : (Number(carousel.dataset?.cimIndex) || 0));
    const idx = Math.max(0, Math.min(count - 1, raw));
    if (w > 0 && !Number.isInteger(explicitIdx) && raw > count - 1) track.scrollLeft = idx * w;
    if (carousel.dataset) carousel.dataset.cimIndex = String(idx);
    if (counter) counter.textContent = `${idx + 1} / ${count}`;
    if (prev) prev.disabled = idx <= 0; if (next) next.disabled = idx >= count - 1;
    let dotsEl = carousel.querySelector?.("[data-cim-dots]");
    if (count > 10) { dotsEl?.remove?.(); return count; }
    if (!dotsEl && bar && typeof document?.createElement === "function") { dotsEl = document.createElement("div"); dotsEl.className = "cim-carousel-dots"; dotsEl.setAttribute("data-cim-dots", ""); bar.appendChild?.(dotsEl); }
    if (dotsEl) {
      let dots = dotsEl.querySelectorAll?.("[data-cim-dot]") || [];
      if (dots.length !== count) { dotsEl.innerHTML = renderDotsHtml(count, idx); dots = dotsEl.querySelectorAll?.("[data-cim-dot]") || []; }
      dots.forEach((d, i) => { const on = i === idx; d.classList?.toggle?.("is-active", on); if (on) d.setAttribute?.("aria-current", "true"); else d.removeAttribute?.("aria-current"); });
    }
    return count;
  }
  function bindCarousel(carousel) {
    if (!carousel || carousel.dataset?.cimBoundCarousel) return;
    const track = carousel.querySelector?.("[data-cim-track]");
    if (!track) return;
    if (carousel.dataset) carousel.dataset.cimBoundCarousel = "1";
    let pending = null;
    const clearPending = () => { pending = null; };
    const goTo = (targetIdx) => {
      const count = track.querySelectorAll?.(".cim-tile").length || 0;
      if (count < 2) return;
      const idx = Math.max(0, Math.min(count - 1, targetIdx)), w = getTrackWidth(track), start = Number(track.scrollLeft) || 0, dest = idx * w;
      if (typeof track.scrollTo === "function" && w > 0) { pending = { dest, min: Math.min(start, dest) - 1, max: Math.max(start, dest) + 1, until: Date.now() + 500 }; track.scrollTo({ left: dest, behavior: "smooth" }); }
      else { pending = null; track.scrollLeft = dest; }
      syncCarousel(carousel, idx);
    };
    carousel.addEventListener?.("click", (ev) => {
      const nav = ev.target?.closest?.("[data-cim-prev],[data-cim-next],[data-cim-dot]");
      if (!nav) return;
      ev.stopPropagation?.(); ev.preventDefault?.();
      if (nav.disabled) return;
      if (nav.hasAttribute?.("data-cim-dot")) return goTo(Number(nav.getAttribute("data-cim-dot")));
      goTo((Number(carousel.dataset?.cimIndex) || 0) + (nav.hasAttribute?.("data-cim-prev") ? -1 : 1));
    });
    track.addEventListener?.("scroll", () => {
      const left = Number(track.scrollLeft) || 0;
      if (pending) { if (Math.abs(left - pending.dest) <= 2 || left < pending.min || left > pending.max || Date.now() >= pending.until) pending = null; else return; }
      syncCarousel(carousel);
    }, { passive: true });
    track.addEventListener?.("scrollend", () => { clearPending(); syncCarousel(carousel); });
    for (const evt of ["pointerdown", "touchstart", "wheel"]) track.addEventListener?.(evt, clearPending, { passive: true });
    syncCarousel(carousel);
  }
  const buildQrScanBody = (btn) => { const t = btn?.getAttribute?.("data-qr-target") || "", tid = btn?.getAttribute?.("data-qr-tab-id") || ""; return JSON.stringify({ ...(t ? { target: t } : {}), ...(tid ? { tabId: tid } : {}) }); };
  function isAsciiQrCode(text) {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n").filter(Boolean);
    return lines.length >= 6 && lines.every((l) => /^[▀▄█▌▐░▒▓\s]+$/.test(l) && (l.match(/[▀▄█▌▐]/g) || []).length >= 4);
  }
  function bindInlineMedia(root, { api = null, showToast = null } = {}) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    root.querySelectorAll(".cim-tile img, .cim-qr-pad img").forEach((img) => {
      if (img.dataset?.cimBoundErr) return;
      if (img.dataset) img.dataset.cimBoundErr = "1";
      const onErr = () => {
        if (img.dataset?.cimSilent === "1") { const tile = img.closest?.(".cim-tile"), carousel = tile?.closest?.(".cim-carousel"); tile?.remove?.(); if (carousel) syncCarousel(carousel); return; }
        if (img.dataset) img.dataset.cimFailed = "1";
        if (img.style) img.style.display = "none";
        const host = img.parentNode;
        if (host && typeof host.querySelector === "function" && !host.querySelector(".cim-img-fallback") && typeof document?.createElement === "function") { const fb = document.createElement("span"); fb.className = "cim-img-fallback"; fb.textContent = "图片暂不可用"; host.appendChild?.(fb); }
      };
      img.addEventListener?.("error", onErr);
      if (img.complete && img.naturalWidth === 0 && !/\.svg(?:[?#]|$)/i.test(img.getAttribute?.("src") || "")) onErr();
    });
    root.querySelectorAll("[data-cim-carousel]").forEach(bindCarousel);
    if (typeof api === "function") {
      root.querySelectorAll("[data-cim-qr-scan]").forEach((btn) => {
        if (btn.dataset?.cimBoundScan) return;
        if (btn.dataset) btn.dataset.cimBoundScan = "1";
        btn.addEventListener?.("click", async (ev) => {
          ev.stopPropagation?.();
          const cid = btn.getAttribute?.("data-cim-qr-scan") || "";
          if (!cid || btn.disabled) return;
          btn.disabled = true;
          try { await api(`/api/chats/${encodeURIComponent(cid)}/browser/qrs/scan`, { method: "POST", body: buildQrScanBody(btn) }); }
          catch (err) { showToast?.(`刷新二维码失败: ${err.message}`, true); } finally { btn.disabled = false; }
        });
      });
    }
  }

  const cloneQrList = (list) => (Array.isArray(list) ? list.filter((q) => q && typeof q === "object" && q.key && isSafeMediaUrl(q.imageUrl)).map((q) => ({ ...q })) : []);
  const setBrowserQrs = (chatId, qrs) => { const cid = String(chatId || "").trim(); if (!cid) return []; const c = cloneQrList(qrs); _qrCacheByChat.set(cid, c); return c.map((q) => ({ ...q })); };
  const getActiveBrowserQrs = (chatId) => { const cid = String(chatId || "").trim(); return cid && _qrCacheByChat.has(cid) ? _qrCacheByChat.get(cid).map((q) => ({ ...q })) : null; };
  const clearChat = (chatId) => { const cid = String(chatId || "").trim(); if (cid) _qrCacheByChat.delete(cid); };

  function applyBrowserQrEvent(payload) {
    if (!payload || typeof payload !== "object") return { chatId: "", phase: "", activeQrs: [] };
    const cid = String(payload.chatId || payload.qr?.chatId || "").trim(), phase = String(payload.phase || "").trim();
    if (!cid) return { chatId: "", phase, activeQrs: [] };
    if (Array.isArray(payload.activeQrs)) return { chatId: cid, phase, activeQrs: setBrowserQrs(cid, payload.activeQrs) };
    const cur = (_qrCacheByChat.get(cid) || []).map((q) => ({ ...q })), key = String(payload.qr?.key || "").trim();
    if (phase === "cleared") return { chatId: cid, phase, activeQrs: setBrowserQrs(cid, key ? cur.filter((q) => q.key !== key) : []) };
    if (payload.qr && key && isSafeMediaUrl(payload.qr.imageUrl)) { const idx = cur.findIndex((q) => q.key === key); if (idx >= 0) cur[idx] = { ...cur[idx], ...payload.qr }; else cur.push({ ...payload.qr }); }
    return { chatId: cid, phase, activeQrs: setBrowserQrs(cid, cur) };
  }

  function renderBrowserQrDockHtml(chatId, qrs, { esc = defaultEsc } = {}) {
    const list = cloneQrList(qrs);
    if (!list.length) return "";
    const e = typeof esc === "function" ? esc : defaultEsc;
    const rows = list.map((qr) => {
      const title = String(qr.title || "浏览器二维码"), domain = extractDomain(qr.pageUrl) || String(qr.pageTitle || "");
      const status = qr.watchId ? `实时监测中${qr.watchReason ? ` · ${qr.watchReason}` : ""}` : (qr.hintText || "");
      const openBtn = isSafeHttpUrl(qr.pageUrl) ? `<button type="button" class="cim-btn" data-qr-dock-open="${e(qr.key)}" data-qr-url="${e(qr.pageUrl)}">打开原页</button>` : "";
      const doneBtn = qr.watchId ? `<button type="button" class="cim-btn" data-qr-dock-resume="${e(qr.watchId)}" data-qr-key="${e(qr.key)}">我已完成</button>` : "";
      return `<div class="cim-qr-dock-item" data-qr-dock-key="${e(qr.key)}"><button type="button" class="cim-qr-pad is-dock" data-preview-img="${e(qr.imageUrl)}" data-preview-name="${e(title)}" data-preview-qr="1" title="点击放大扫码"><img src="${e(qr.imageUrl)}" alt="${e(title)}" /></button><div class="cim-qr-dock-body"><div class="cim-qr-dock-head"><span class="cim-qr-dock-title">${e(title)}</span>${domain ? `<span class="cim-qr-dock-domain">${e(domain)}</span>` : ""}<button type="button" class="cim-qr-dock-close" data-qr-dock-dismiss="${e(qr.key)}" title="关闭" aria-label="关闭">${SVG_CLOSE}</button></div>${status ? `<div class="cim-qr-dock-status">${qr.watchId ? '<span class="cim-qr-status-dot" aria-hidden="true"></span>' : ""}<span>${e(status)}</span></div>` : ""}<div class="cim-qr-actions"><button type="button" class="cim-btn cim-btn-primary" data-preview-img="${e(qr.imageUrl)}" data-preview-name="${e(title)}" data-preview-qr="1">放大扫码</button><button type="button" class="cim-btn" data-qr-dock-scan="${e(chatId)}"${qr.target ? ` data-qr-target="${e(qr.target)}"` : ""}${qr.tabId ? ` data-qr-tab-id="${e(qr.tabId)}"` : ""}>刷新</button>${openBtn}${doneBtn}</div></div></div>`;
    });
    return `<div class="cim-qr-dock" data-qr-dock-chat="${e(chatId)}">${rows.join("")}</div>`;
  }

  function syncBrowserQrDock(container, chat, opts = {}) {
    const host = container?.querySelector?.("[data-browser-qr-dock-host]");
    if (!host || !chat?.id) return false;
    const cached = getActiveBrowserQrs(chat.id), activeQrs = cached !== null ? cached : cloneQrList(chat.activeBrowserQrs);
    const sig = activeQrs.map((q) => `${q.key}:${q.updatedAt || 0}:${q.imageUrl}:${q.watchId || ""}:${q.target || ""}:${q.tabId || ""}:${q.title || ""}`).join("|");
    host._cimCtx = { chatId: chat.id, opts, activeQrs };
    if (!activeQrs.length) { host.classList.add("hidden"); if (host.dataset) host.dataset.qrDockSig = ""; host.innerHTML = ""; return true; }
    if (!_dockBound.has(host)) {
      _dockBound.add(host);
      host.addEventListener?.("click", async (ev) => {
        const ctx = host._cimCtx, btn = ev.target?.closest?.("[data-qr-dock-scan],[data-qr-dock-open],[data-qr-dock-resume],[data-qr-dock-dismiss]");
        if (!btn || !ctx || _dockPending.get(host)) return;
        ev.stopPropagation?.();
        const cid = ctx.chatId, { api, showToast, onOpenUrl } = ctx.opts || {};
        if (btn.hasAttribute("data-qr-dock-open")) { const u = btn.getAttribute("data-qr-url") || ""; if (u) (onOpenUrl ? onOpenUrl(cid, u) : globalThis.window?.AgentWorkbench?.openUrl?.(cid, u)); return; }
        if (typeof api !== "function") return;
        _dockPending.set(host, true); btn.disabled = true;
        try {
          if (btn.hasAttribute("data-qr-dock-scan")) await api(`/api/chats/${encodeURIComponent(cid)}/browser/qrs/scan`, { method: "POST", body: buildQrScanBody(btn) });
          else if (btn.hasAttribute("data-qr-dock-resume")) { const wid = btn.getAttribute("data-qr-dock-resume") || ""; if (wid) await api(`/api/chats/${encodeURIComponent(cid)}/browser/watches/${encodeURIComponent(wid)}/resume`, { method: "POST" }); }
          else if (btn.hasAttribute("data-qr-dock-dismiss")) { const k = btn.getAttribute("data-qr-dock-dismiss") || ""; if (k) { await api(`/api/chats/${encodeURIComponent(cid)}/browser/qrs/${encodeURIComponent(k)}`, { method: "DELETE" }); const evRes = applyBrowserQrEvent({ phase: "cleared", chatId: cid, qr: { key: k } }); ctx.opts?.onQrsChanged?.(cid, evRes.activeQrs); syncBrowserQrDock(container, { ...chat, id: cid, activeBrowserQrs: evRes.activeQrs }, ctx.opts); } }
        } catch (err) { showToast?.(`操作失败: ${err.message}`, true); }
        finally { _dockPending.delete(host); if (btn.isConnected !== false) btn.disabled = false; }
      });
    }
    if (!host.dataset || host.dataset.qrDockSig !== sig) { host.innerHTML = renderBrowserQrDockHtml(chat.id, activeQrs, { esc: opts.esc || defaultEsc }); if (host.dataset) host.dataset.qrDockSig = sig; opts.onRendered?.(host); }
    host.classList.remove("hidden");
    return true;
  }

  return {
    IMAGE_EXT_RE, isImageResource, isVideoResource, isQrLike, isAsciiQrCode, isSafeMediaUrl,
    buildChatImageIndex, resolveImageResourceForMarkdown, collectMessageInlineImages, planTimelineInlineMedia,
    renderInlineMediaHtml, bindInlineMedia, syncCarousel, setBrowserQrs, getActiveBrowserQrs, applyBrowserQrEvent,
    renderBrowserQrDockHtml, syncBrowserQrDock, clearChat,
  };
});
