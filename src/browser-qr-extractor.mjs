/**
 * Zero-dependency browser live QR code probe expression and coordinator.
 * Tier 1: in-page same-origin canvas/img detection & export; Tier 2: silent screenshot crop.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cropQrFromPngBuffer, decodePngBuffer, detectQrInPngBuffer, encodePngBuffer, isPngBuffer } from "./qr-detector.mjs";
import { makeQrCropUrl } from "./image-resource-extractor.mjs";

const TERMINAL_WATCH_PHASES = new Set(["triggered", "resumed_manual", "cancelled", "timeout", "tab_closed"]);
const WATCH_QR_REASON_RE = /扫码|二维码|qr|登录|login|sso|0pass|wechat|weixin|kim/i;
const QR_PAGE_HINT_RE = /login|signin|sso|auth|qrcode|oauth|wxlogin|weixin|wechat|0pass/i;
const cleanStr = (v, max = 0) => { const s = String(v ?? "").trim(); return max > 0 && s.length > max ? s.slice(0, max) : s; };
const shortHash = (input, len = 12) => crypto.createHash("sha1").update(String(input || "")).digest("hex").slice(0, len);
const sanitizeSeg = (raw) => {
  const s = cleanStr(raw);
  return /^[a-zA-Z0-9._-]+$/.test(s) && s !== "." && s !== ".." ? s : (s.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+|\.+$/g, "") || "default");
};
const makeSlotKey = (chatId, target, tabId) => `${chatId}|${target === "background" ? "background" : "foreground"}|${tabId || "default"}`;
const makeQrKey = (chatId, target, tabId) => `bqr_${target === "background" ? "bg" : "fg"}_${sanitizeSeg(tabId || "active").slice(0, 24)}_${shortHash(`${chatId}|${target}|${tabId}`, 8)}`;

function normUrl(raw) {
  const s = cleanStr(raw);
  if (!s) return "";
  try { const u = new URL(s); u.hash = ""; return u.toString().replace(/\/$/, ""); } catch { return s.replace(/#.*$/, "").replace(/\/$/, ""); }
}

function parseDataUrlPng(raw) {
  const m = cleanStr(raw).match(/^data:([^;,]+);base64,(.+)$/is);
  try { const b = Buffer.from(m ? m[2] : cleanStr(raw), "base64"); return b.length > 0 ? b : null; } catch { return null; }
}

function unwrapEvalPayload(raw) {
  let cur = raw;
  for (let i = 0; i < 4 && cur != null; i++) {
    if (typeof cur === "string") {
      const t = cur.trim();
      if (t.startsWith("{") && t.endsWith("}")) { try { cur = JSON.parse(t); continue; } catch { return null; } }
      return null;
    }
    if (typeof cur !== "object" || Array.isArray(cur)) return null;
    if ("found" in cur || "needsScreenshotCrop" in cur || "candidates" in cur) return cur;
    if ("value" in cur && cur.value !== undefined) cur = cur.value;
    else if ("result" in cur && cur.result !== undefined) cur = cur.result;
    else return null;
  }
  return cur && typeof cur === "object" && !Array.isArray(cur) ? cur : null;
}

function cropSubRegionPng(shotBuf, rect, vw, vh, dpr) {
  const dec = decodePngBuffer(shotBuf);
  if (!dec || !rect) return null;
  const sx = vw > 0 ? dec.width / vw : (dpr > 0 ? dpr : 1), sy = vh > 0 ? dec.height / vh : (dpr > 0 ? dpr : 1);
  const pad = 16;
  const x0 = Math.max(0, Math.floor((Number(rect.x) - pad) * sx)), y0 = Math.max(0, Math.floor((Number(rect.y) - pad) * sy));
  const x1 = Math.min(dec.width, Math.ceil((Number(rect.x) + Number(rect.width) + pad) * sx));
  const y1 = Math.min(dec.height, Math.ceil((Number(rect.y) + Number(rect.height) + pad) * sy));
  const cw = x1 - x0, ch = y1 - y0;
  if (cw < 24 || ch < 24) return null;
  const sub = new Uint8Array(cw * ch * 3);
  for (let y = 0; y < ch; y++) { const s = ((y0 + y) * dec.width + x0) * 3; sub.set(dec.rgb.subarray(s, s + cw * 3), y * cw * 3); }
  return { buffer: encodePngBuffer(cw, ch, sub, 3), offsetX: x0, offsetY: y0 };
}

/** Pure read-only page IIFE scanning visible `<canvas>`, `<img>`, `<svg>`, `<iframe>` for QR codes. */
export function buildBrowserQrProbeExpression() {
  return `(() => {
  var QR_RE = /login|扫码|扫描|二维码|微信|wxlogin|kim|sso|0pass|qrcode|qr[-_]?code|scan|auth/i;
  var vw = (typeof window !== "undefined" && window.innerWidth) || 0, vh = (typeof window !== "undefined" && window.innerHeight) || 0;
  var dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  var pageUrl = (typeof location !== "undefined" && location.href) || "", pageTitle = (typeof document !== "undefined" && document.title) || "";
  var ct = function(s) { return String(s || "").replace(/\\s+/g, " ").trim().slice(0, 120); };
  var getHint = function(el) {
    var attr = ct((el.getAttribute && (el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("aria-label"))) || "");
    for (var i = 0, cur = el; i < 3 && cur && cur.parentElement; i++) {
      cur = cur.parentElement;
      var txt = ct(cur.innerText || cur.textContent || "");
      if (txt && txt.length <= 160 && QR_RE.test(txt)) return txt;
    }
    return attr;
  };
  var visRect = function(el, maxD) {
    if (!el || el.hidden === true) return null;
    try { var st = window.getComputedStyle(el); if (!st || st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return null; } catch (_) {}
    var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!r || r.width < 88 || r.height < 88 || r.width > maxD || r.height > maxD) return null;
    if (vw > 0 && vh > 0 && (r.right < 0 || r.bottom < 0 || r.left > vw || r.top > vh)) return null;
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  };
  var fnv = function(b) {
    var h = 0x811c9dc5, st = Math.max(1, Math.floor(b.length / 2048));
    for (var i = 0; i < b.length; i += st) { h ^= b[i]; h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16).padStart(8, "0");
  };
  var isR = function(c) {
    var tot = c[0]+c[1]+c[2]+c[3]+c[4]; if (tot < 7 || c[0]<=0 || c[1]<=0 || c[2]<=0 || c[3]<=0 || c[4]<=0) return false;
    var m = tot / 7, t = m * 0.56;
    return Math.abs(c[0]-m)<=t && Math.abs(c[1]-m)<=t && Math.abs(c[2]-3*m)<=3*t && Math.abs(c[3]-m)<=t && Math.abs(c[4]-m)<=t;
  };
  var chkV = function(bin, w, h, cx, sy, tot) {
    var x = Math.round(cx), y = Math.round(sy); if (x < 0 || x >= w || y < 0 || y >= h || bin[y*w+x] !== 1) return null;
    var c = [0,0,0,0,0], mx = Math.ceil(tot * 0.5), i = y;
    while (i >= 0 && bin[i*w+x] === 1 && c[2] <= mx*3) { c[2]++; i--; }
    while (i >= 0 && bin[i*w+x] === 0 && c[1] <= mx) { c[1]++; i--; }
    while (i >= 0 && bin[i*w+x] === 1 && c[0] <= mx) { c[0]++; i--; }
    var top = i + 1; i = y + 1;
    while (i < h && bin[i*w+x] === 1 && c[2] <= mx*3) { c[2]++; i++; }
    while (i < h && bin[i*w+x] === 0 && c[3] <= mx) { c[3]++; i++; }
    while (i < h && bin[i*w+x] === 1 && c[4] <= mx) { c[4]++; i++; }
    var vt = c[0]+c[1]+c[2]+c[3]+c[4];
    return isR(c) && Math.abs(vt - tot) <= tot * 0.45 ? { x: x, y: top + c[0] + c[1] + c[2]/2, mod: vt/7, n: 1 } : null;
  };
  var hasQr = function(gray, w, h) {
    var minV = 255, maxV = 0, sum = 0;
    for (var i = 0; i < gray.length; i++) { var v = gray[i]; if (v < minV) minV = v; if (v > maxV) maxV = v; sum += v; }
    if (maxV - minV < 30) return false;
    var th = sum / gray.length;
    for (var inv = 0; inv < 2; inv++) {
      var bin = new Uint8Array(gray.length), cs = [];
      for (var k = 0; k < gray.length; k++) bin[k] = inv ? (gray[k] <= th ? 0 : 1) : (gray[k] <= th ? 1 : 0);
      for (var y = 0; y < h; y++) {
        var row = y * w, sc = [0,0,0,0,0], st = 0;
        for (var x = 0; x < w; x++) {
          if (bin[row + x] === 1) { if (st === 1 || st === 3) st++; sc[st]++; }
          else if (st === 0 || st === 2 || st === 4) {
            if (st === 4) {
              if (isR(sc)) {
                var tot = sc[0]+sc[1]+sc[2]+sc[3]+sc[4], vc = chkV(bin, w, h, x - sc[4] - sc[3] - sc[2]/2, y, tot);
                if (vc) {
                  var m = false;
                  for (var ci = 0; ci < cs.length; ci++) {
                    if (Math.hypot(cs[ci].x - vc.x, cs[ci].y - vc.y) <= Math.max(6, cs[ci].mod * 3)) {
                      var n = cs[ci].n + 1; cs[ci].x = (cs[ci].x*cs[ci].n+vc.x)/n; cs[ci].y = (cs[ci].y*cs[ci].n+vc.y)/n; cs[ci].mod = (cs[ci].mod*cs[ci].n+vc.mod)/n; cs[ci].n = n; m = true; break;
                    }
                  }
                  if (!m && cs.length < 24) cs.push(vc);
                }
              }
              sc[0]=sc[2]; sc[1]=sc[3]; sc[2]=sc[4]; sc[3]=1; sc[4]=0; st=3;
            } else { st++; sc[st]++; }
          } else sc[st]++;
        }
      }
      var v = cs.filter(function(c) { return c.n >= 2; });
      for (var a = 0; a < v.length - 2; a++) for (var b = a + 1; b < v.length - 1; b++) for (var c = b + 1; c < v.length; c++) {
        var A = v[a], B = v[b], C = v[c];
        if (Math.max(A.mod, B.mod, C.mod) / Math.min(A.mod, B.mod, C.mod) > 1.45) continue;
        var d1 = Math.hypot(B.x-A.x, B.y-A.y), d2 = Math.hypot(C.x-A.x, C.y-A.y), d3 = Math.hypot(C.x-B.x, C.y-B.y);
        var co = A, p1 = B, p2 = C, l1 = d1, l2 = d2;
        if (d2 >= d1 && d2 >= d3) { co = B; p1 = A; p2 = C; l1 = d1; l2 = d3; }
        else if (d1 >= d2 && d1 >= d3) { co = C; p1 = A; p2 = B; l1 = d2; l2 = d3; }
        var am = (A.mod + B.mod + C.mod) / 3;
        if (l1/am >= 12 && l2/am >= 12 && Math.abs(l1-l2)/Math.max(l1,l2) <= 0.2 && Math.abs(((p1.x-co.x)*(p2.x-co.x)+(p1.y-co.y)*(p2.y-co.y))/(l1*l2)) <= 0.2) return true;
      }
    }
    return false;
  };
  var cands = [], nodes = typeof document !== "undefined" ? document.querySelectorAll("canvas,img,svg,iframe") : [];
  for (var ni = 0; ni < nodes.length; ni++) {
    var el = nodes[ni], tag = String(el.tagName || "").toLowerCase(), hint = getHint(el);
    var src = String(el.currentSrc || el.src || (el.getAttribute && el.getAttribute("src")) || "").slice(0, 300);
    var sem = QR_RE.test([el.id, el.className, src, el.getAttribute && el.getAttribute("alt"), el.getAttribute && el.getAttribute("name"), hint].join(" "));
    var rect = visRect(el, tag === "iframe" && sem ? 900 : 720); if (!rect) continue;
    var ratio = Math.max(rect.width, rect.height) / Math.max(1, Math.min(rect.width, rect.height));
    if (ratio > 1.38 && !sem) continue;
    if (tag === "canvas" || tag === "img") {
      if (tag === "img" && (!el.complete || !el.naturalWidth || el.naturalWidth < 42)) continue;
      try {
        var tw = Math.min(384, Math.max(42, Math.round(tag === "img" ? el.naturalWidth : el.width || rect.width)));
        var th = Math.min(384, Math.max(42, Math.round(tag === "img" ? el.naturalHeight : el.height || rect.height)));
        var cv = document.createElement("canvas"); cv.width = tw; cv.height = th;
        var ctx = cv.getContext("2d"); ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, tw, th); ctx.drawImage(el, 0, 0, tw, th);
        var img = ctx.getImageData(0, 0, tw, th).data, gray = new Uint8Array(tw * th);
        for (var pi = 0; pi < gray.length; pi++) gray[pi] = (77*img[pi*4] + 150*img[pi*4+1] + 29*img[pi*4+2]) >> 8;
        if (hasQr(gray, tw, th)) return { ok: true, pageUrl: pageUrl, pageTitle: pageTitle, found: true, kind: tag, dataUrl: cv.toDataURL("image/png"), rect: rect, dpr: dpr, vw: vw, vh: vh, hash: fnv(img), hintText: hint, needsScreenshotCrop: false, candidates: [] };
      } catch (_) { cands.push({ kind: tag, rect: rect, dpr: dpr, vw: vw, vh: vh, hintText: hint, src: src, score: (sem ? 10 : 0) + (ratio <= 1.15 ? 5 : 0) }); }
    } else if (tag === "svg") {
      var sc = el.querySelectorAll ? el.querySelectorAll("rect,path,polygon").length : 0;
      if (sc >= 20 || sem) cands.push({ kind: "svg", rect: rect, dpr: dpr, vw: vw, vh: vh, hintText: hint, src: "", score: (sem ? 10 : 0) + (sc >= 30 ? 6 : 0) });
    } else if (tag === "iframe") {
      cands.push({ kind: "iframe", rect: rect, dpr: dpr, vw: vw, vh: vh, hintText: hint, src: src, score: (sem ? 12 : 0) + (ratio <= 1.2 ? 4 : 0) });
    }
  }
  cands.sort(function(a, b) { return b.score - a.score; });
  return { ok: true, pageUrl: pageUrl, pageTitle: pageTitle, found: false, needsScreenshotCrop: cands.length > 0, candidates: cands.slice(0, 6).map(function(c) { return { kind: c.kind, rect: c.rect, dpr: c.dpr, vw: c.vw, vh: c.vh, hintText: c.hintText, src: c.src }; }) };
})()`;
}

/** Coordinates live QR detection from foreground & background tabs and emits `browser_qr_updated`. */
export class BrowserQrCoordinator {
  constructor(opts = {}) {
    this.browserBridge = opts.browserBridge || null; this.resourceManager = opts.resourceManager || null;
    this.getChat = opts.getChat || (() => null); this.resolveLogicalUrl = opts.resolveLogicalUrl || ((u) => u);
    this.onEvent = opts.onEvent || null; this.saveQrImage = opts.saveQrImage || null;
    this.persistChat = opts.persistChat || null; this.logger = opts.logger || console;
    this._now = opts.now || (() => Date.now());
    this.watchInitialDelayMs = opts.watchInitialDelayMs ?? 950;
    this.watchInitialRetryMs = opts.watchInitialRetryMs ?? 1200; this.watchPollIntervalMs = opts.watchPollIntervalMs ?? 4000;
    this.telemetryDebounceMs = opts.telemetryDebounceMs ?? 900; this.urlCooldownMs = opts.urlCooldownMs ?? 5000;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 5000; this.screenshotTimeoutMs = opts.screenshotTimeoutMs ?? 8000;
    this._closed = false; this._activeQrs = new Map(); this._watchEntries = new Map();
    this._telemetryTimers = new Map(); this._urlCooldowns = new Map(); this._dismissedUrls = new Map();
    this._lastLoading = new Map(); this._lastUrl = new Map(); this._inFlight = new Set();
  }

  _emit(phase, chatId, qr) {
    if (this._closed || typeof this.onEvent !== "function") return;
    try { this.onEvent("browser_qr_updated", { phase, chatId, qr, activeQrs: this.listActiveQrs(chatId) }); }
    catch (err) { this.logger?.warn?.(`[browser-qr] onEvent error: ${err?.message || err}`); }
  }

  listActiveQrs(chatId) {
    const cid = cleanStr(chatId);
    if (!cid) return [];
    return [...this._activeQrs.values()].filter((r) => r.chatId === cid).map((r) => ({ ...r })).sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  }

  _clearWatchTimers(watchId) {
    const e = this._watchEntries.get(watchId); if (!e) return;
    if (e.startTimer) clearTimeout(e.startTimer); if (e.retryTimer) clearTimeout(e.retryTimer); if (e.pollTimer) clearInterval(e.pollTimer);
    this._watchEntries.delete(watchId);
  }

  _clearQrByKey(qrKey) {
    const rec = this._activeQrs.get(qrKey);
    if (!rec) return false;
    this._activeQrs.delete(qrKey);
    const chat = this.getChat?.(rec.chatId);
    if (chat && rec.resourceId) {
      if (typeof this.resourceManager?.updateChatResource === "function") this.resourceManager.updateChatResource(chat, rec.resourceId, { meta: { active: false } });
      else if (Array.isArray(chat.resources)) { const hit = chat.resources.find((r) => r && r.id === rec.resourceId); if (hit) hit.meta = { ...(hit.meta || {}), active: false }; }
      this.persistChat?.(rec.chatId);
    }
    this._emit("cleared", rec.chatId, { ...rec, updatedAt: this._now() });
    return true;
  }

  dismissQr(chatId, qrKey) {
    const cid = cleanStr(chatId), key = cleanStr(qrKey), rec = this._activeQrs.get(key);
    if (!rec || rec.chatId !== cid) return { cleared: false, qrs: this.listActiveQrs(cid) };
    const u = normUrl(rec.pageUrl);
    if (u) this._dismissedUrls.set(makeSlotKey(cid, rec.target, rec.tabId), u);
    return { cleared: this._clearQrByKey(key), qrs: this.listActiveQrs(cid) };
  }

  handleWatchUpdated(payload = {}) {
    if (this._closed || !payload || typeof payload !== "object") return;
    const phase = cleanStr(payload.phase).toLowerCase(), watch = payload.watch || {};
    const watchId = cleanStr(watch.id || payload.watchId), chatId = cleanStr(payload.chatId || watch.chatId);
    if (!watchId || !chatId) return;
    if (phase === "started") {
      this._clearWatchTimers(watchId);
      const target = watch.target === "background" ? "background" : "foreground";
      const tabId = cleanStr(watch.tabId), reason = cleanStr(watch.reason, 160);
      const entry = { chatId, target, tabId, reason, retryTimer: null, pollTimer: null };
      this._watchEntries.set(watchId, entry);
      const run = (trigger) => { if (!this._closed && this._watchEntries.has(watchId)) void this.scanTab(chatId, { target, tabId, watchId, watchReason: reason, trigger }); };
      if (this.watchInitialDelayMs <= 0) run("watch_start");
      else entry.startTimer = setTimeout(() => { entry.startTimer = null; run("watch_start"); }, this.watchInitialDelayMs);
      entry.retryTimer = setTimeout(() => { entry.retryTimer = null; run("watch_retry"); }, Math.max(0, this.watchInitialDelayMs) + this.watchInitialRetryMs);
      entry.pollTimer = setInterval(() => run("watch_poll"), this.watchPollIntervalMs);
      entry.startTimer?.unref?.(); entry.retryTimer?.unref?.(); entry.pollTimer?.unref?.();
    } else if (TERMINAL_WATCH_PHASES.has(phase)) {
      this._clearWatchTimers(watchId);
      for (const [k, r] of [...this._activeQrs.entries()]) if (r.chatId === chatId && r.watchId === watchId) this._clearQrByKey(k);
    }
  }

  handleTabClosed(chatId, tabId = "", target = "") {
    const cid = cleanStr(chatId), tid = cleanStr(tabId), slot = target === "background" || target === "foreground" ? target : "";
    if (!cid) return;
    for (const [k, t] of [...this._telemetryTimers.entries()]) {
      if (k.startsWith(`${cid}|`) && (!slot || k.startsWith(`${cid}|${slot}|`)) && (!tid || k.endsWith(`|${tid}`))) {
        clearTimeout(t); this._telemetryTimers.delete(k); this._urlCooldowns.delete(k);
        this._dismissedUrls.delete(k); this._lastLoading.delete(k); this._lastUrl.delete(k);
      }
    }
    for (const [k, r] of [...this._activeQrs.entries()]) {
      if (r.chatId === cid && (!slot || r.target === slot) && (!tid || !r.tabId || r.tabId === tid)) this._clearQrByKey(k);
    }
  }

  _collectTelemetryTabs(payload, chatId) {
    const out = [], seen = new Set();
    const push = (target, tabId, rawUrl, loading) => {
      const tid = cleanStr(tabId), url = this.resolveLogicalUrl(cleanStr(rawUrl), chatId), k = makeSlotKey(chatId, target, tid);
      if (!seen.has(k)) { seen.add(k); out.push({ target, tabId: tid, url, loading: Boolean(loading) }); }
    };
    for (const t of Array.isArray(payload.foregroundTabs) ? payload.foregroundTabs : []) if (t) push("foreground", t.tabId, t.url, t.loading);
    for (const t of Array.isArray(payload.backgroundTabs) ? payload.backgroundTabs : []) if (t) push("background", t.tabId, t.url, t.loading);
    if (!out.length && payload.summary) {
      const src = payload.source === "background" ? "background" : "foreground";
      const nav = src === "background" ? payload.summary.backgroundNavState : payload.summary.foregroundNavState;
      const tid = cleanStr(payload.tabId || (src === "background" ? payload.activeBackgroundTabId || payload.summary.activeBackgroundTabId : payload.activeForegroundTabId || payload.summary.activeForegroundTabId));
      if (nav && typeof nav === "object") push(src, tid, nav.url, nav.loading);
      else if (payload.summary.url) push(src, tid, payload.summary.url, payload.summary.loading);
    }
    return out;
  }

  handleTelemetryEvent(payload = {}) {
    if (this._closed || !payload || typeof payload !== "object") return;
    const chatId = cleanStr(payload.chatId);
    if (!chatId) return;
    for (const tid of Array.isArray(payload.evictedTabIds) ? payload.evictedTabIds : []) this.handleTabClosed(chatId, tid, "background");
    for (const tid of Array.isArray(payload.evictedForegroundTabIds) ? payload.evictedForegroundTabIds : []) this.handleTabClosed(chatId, tid, "foreground");
    const now = this._now();
    for (const tab of this._collectTelemetryTabs(payload, chatId)) {
      const sk = makeSlotKey(chatId, tab.target, tab.tabId), nu = normUrl(tab.url);
      const prevUrl = this._lastUrl.get(sk) || "", prevLoading = this._lastLoading.get(sk);
      this._lastLoading.set(sk, tab.loading);
      if (nu) this._lastUrl.set(sk, nu);
      if (nu && prevUrl && nu !== prevUrl) {
        this._dismissedUrls.delete(sk);
        for (const [qk, r] of [...this._activeQrs.entries()]) {
          if (r.chatId === chatId && r.target === tab.target && (!tab.tabId || !r.tabId || r.tabId === tab.tabId) && normUrl(r.pageUrl) !== nu) this._clearQrByKey(qk);
        }
      }
      if (tab.loading || !/^https?:\/\//i.test(tab.url)) continue;
      if (!(prevLoading === true || prevLoading === undefined || (nu && nu !== prevUrl))) continue;
      if (this._dismissedUrls.get(sk) === nu) continue;
      const cd = this._urlCooldowns.get(sk);
      if (cd && cd.url === nu && now - cd.at < this.urlCooldownMs) continue;
      if (this._telemetryTimers.has(sk)) clearTimeout(this._telemetryTimers.get(sk));
      const timer = setTimeout(() => {
        this._telemetryTimers.delete(sk);
        if (!this._closed) { this._urlCooldowns.set(sk, { url: nu, at: this._now() }); void this.scanTab(chatId, { target: tab.target, tabId: tab.tabId, trigger: "telemetry" }); }
      }, this.telemetryDebounceMs);
      timer?.unref?.();
      this._telemetryTimers.set(sk, timer);
    }
  }

  _persistQrPng(chatId, qrKey, pngBuffer, meta) {
    if (typeof this.saveQrImage === "function") return this.saveQrImage(chatId, { qrKey, buffer: pngBuffer, meta });
    const chat = this.getChat?.(chatId), rm = this.resourceManager;
    if (!chat || !rm) return null;
    const fileName = `browser_qr_${sanitizeSeg(qrKey)}.png`;
    const title = cleanStr(meta.hintText ? `扫码 · ${meta.hintText}` : meta.pageTitle ? `二维码 · ${meta.pageTitle}` : "浏览器二维码", 90);
    const summary = cleanStr(meta.hintText || meta.pageUrl || "侧边浏览器实时二维码", 140);
    if (rm.resourcesBaseDir) {
      const dir = path.join(rm.resourcesBaseDir, sanitizeSeg(chatId));
      fs.mkdirSync(dir, { recursive: true });
      const targetPath = path.join(dir, fileName), tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, pngBuffer); fs.renameSync(tmpPath, targetPath);
      const serveUrl = `/api/resource-files/${encodeURIComponent(chat.id)}/${encodeURIComponent(fileName)}`;
      const saved = rm.registerExplicitResource(chat, {
        dedupeKey: `evidence:browser_qr:${qrKey}`, kind: "evidence", subtype: "qrcode", title, path: targetPath,
        url: serveUrl, rawUrl: serveUrl, mimeType: "image/png", summary, status: "info",
        meta: { ...meta, fileName, size: pngBuffer.length },
      }, { source: "agent" });
      this.persistChat?.(chatId);
      return saved;
    }
    const saved = rm.saveEvidenceFile?.(chat, { name: fileName, buffer: pngBuffer, mimeType: "image/png", kind: "evidence", title, url: meta.pageUrl || "", summary, meta: { ...meta, fileName } });
    this.persistChat?.(chatId);
    return saved;
  }

  _extractFromScreenshot(shotBuf, candidates = []) {
    const full = detectQrInPngBuffer(shotBuf);
    if (full.found) {
      const buf = cropQrFromPngBuffer(shotBuf, full.box, { quietZoneModules: 4, targetMinSize: 240, inverted: full.inverted, moduleSize: full.moduleSize });
      const hint = (Array.isArray(candidates) ? candidates.find((c) => {
        if (!c?.hintText || !c?.rect) return false;
        const sx = Number(c.vw) > 0 ? full.imageWidth / Number(c.vw) : (Number(c.dpr) || 1);
        const sy = Number(c.vh) > 0 ? full.imageHeight / Number(c.vh) : (Number(c.dpr) || 1);
        const cx = full.box.x + full.box.width / 2, cy = full.box.y + full.box.height / 2;
        return cx >= (c.rect.x - 40) * sx && cx <= (c.rect.x + c.rect.width + 40) * sx && cy >= (c.rect.y - 40) * sy && cy <= (c.rect.y + c.rect.height + 40) * sy;
      }) || (candidates?.length === 1 ? candidates[0] : null) : null)?.hintText;
      if (buf) return { buffer: buf, box: full.box, coverageRatio: full.coverageRatio, hintText: cleanStr(hint, 120) };
    }
    for (const c of Array.isArray(candidates) ? candidates : []) {
      const sub = cropSubRegionPng(shotBuf, c.rect, Number(c.vw || 0), Number(c.vh || 0), Number(c.dpr || 1));
      const sd = sub ? detectQrInPngBuffer(sub.buffer) : null;
      if (!sd?.found) continue;
      const buf = cropQrFromPngBuffer(sub.buffer, sd.box, { quietZoneModules: 4, targetMinSize: 240, inverted: sd.inverted, moduleSize: sd.moduleSize });
      if (buf) return { buffer: buf, box: { x: sub.offsetX + sd.box.x, y: sub.offsetY + sd.box.y, width: sd.box.width, height: sd.box.height }, coverageRatio: sd.coverageRatio, hintText: cleanStr(c.hintText, 120) };
    }
    return null;
  }

  async scanTab(chatId, { target = "foreground", tabId = "", watchId = "", watchReason = "", force = false, trigger = "auto" } = {}) {
    const cid = cleanStr(chatId);
    if (this._closed || !cid || typeof this.browserBridge?.dispatchCommand !== "function") return null;
    const slot = target === "background" ? "background" : "foreground";
    let tid = cleanStr(tabId);
    if (!tid) { const s = this.browserBridge.getSummary?.(cid); tid = cleanStr(slot === "background" ? s?.activeBackgroundTabId : s?.activeForegroundTabId); }
    const sk = makeSlotKey(cid, slot, tid);
    if (!force && this._inFlight.has(sk)) return null;
    if (force) this._dismissedUrls.delete(sk);
    this._inFlight.add(sk);
    try {
      const evalOpts = { action: "eval", params: { expression: buildBrowserQrProbeExpression() }, target: slot, timeoutMs: this.probeTimeoutMs, silent: true, ...(tid ? { tabId: tid } : {}) };
      const rawProbe = await this.browserBridge.dispatchCommand(cid, evalOpts);
      if (this._closed || (watchId && !this._watchEntries.has(watchId))) return null;
      const probe = unwrapEvalPayload(rawProbe);
      if (!probe) return null;
      if (!tid && cleanStr(rawProbe?.tabId)) tid = cleanStr(rawProbe.tabId);
      const pageUrl = this.resolveLogicalUrl(cleanStr(probe.pageUrl), cid), pageTitle = cleanStr(probe.pageTitle, 120);
      let finalBuf = null, qrBox = null, qrCoverageRatio = 1, hintText = cleanStr(probe.hintText, 120), hash = cleanStr(probe.hash, 32);

      const shouldScreenshotFallback = Boolean(
        probe.needsScreenshotCrop || force || (watchId && WATCH_QR_REASON_RE.test(watchReason)) || QR_PAGE_HINT_RE.test(`${pageUrl} ${pageTitle}`),
      );
      if (probe.found && probe.dataUrl) {
        const pngBuf = parseDataUrlPng(probe.dataUrl);
        if (pngBuf && isPngBuffer(pngBuf)) {
          const det = detectQrInPngBuffer(pngBuf);
          finalBuf = cropQrFromPngBuffer(pngBuf, det.found ? det.box : null, { quietZoneModules: 4, targetMinSize: 240, inverted: det.found ? det.inverted : null, moduleSize: det.found ? det.moduleSize : 0 });
          if (det.found) { qrBox = det.box; qrCoverageRatio = det.coverageRatio; }
        }
      } else if (shouldScreenshotFallback) {
        const shot = await this.browserBridge.dispatchCommand(cid, { action: "screenshot", params: {}, target: slot, timeoutMs: this.screenshotTimeoutMs, silent: true, ...(tid ? { tabId: tid } : {}) });
        if (this._closed || (watchId && !this._watchEntries.has(watchId))) return null;
        const shotBuf = shot?.dataBase64 ? parseDataUrlPng(shot.dataBase64) : null;
        const ext = shotBuf && isPngBuffer(shotBuf) ? this._extractFromScreenshot(shotBuf, probe.candidates) : null;
        if (ext) { finalBuf = ext.buffer; qrBox = ext.box; qrCoverageRatio = ext.coverageRatio; if (!hintText && ext.hintText) hintText = ext.hintText; }
      }

      const qrKey = makeQrKey(cid, slot, tid);
      if (!finalBuf) { if (this._activeQrs.has(qrKey)) this._clearQrByKey(qrKey); return null; }
      if (!hash) hash = shortHash(finalBuf, 16);
      const existing = this._activeQrs.get(qrKey), now = this._now();
      const effWatchId = watchId || existing?.watchId || "", effReason = watchReason || existing?.watchReason || "";
      if (existing && existing.hash === hash && normUrl(existing.pageUrl) === normUrl(pageUrl) && existing.watchId === effWatchId && !force) return existing;

      const detectedAt = existing?.detectedAt || now;
      const qrMeta = { isQrCode: true, hasQrCode: true, qrSource: "browser", active: true, watchId: effWatchId, watchReason: effReason, target: slot, tabId: tid, pageUrl, pageTitle, hintText, hash, detectedAt, updatedAt: now, ...(qrBox ? { qrBox } : {}), qrCoverageRatio };
      const saved = this._persistQrPng(cid, qrKey, finalBuf, qrMeta);
      const resourceId = cleanStr(saved?.id || existing?.resourceId);
      const qrCropUrl = resourceId ? `${makeQrCropUrl(cid, resourceId)}?v=${encodeURIComponent(hash || String(now))}` : "";
      if (saved && qrCropUrl) saved.meta = { ...(saved.meta || {}), qrCropUrl };
      const qrObj = {
        key: qrKey, chatId: cid, resourceId, imageUrl: qrCropUrl || cleanStr(saved?.url), fullImageUrl: cleanStr(saved?.rawUrl || saved?.url),
        title: cleanStr(saved?.title || (hintText ? `扫码 · ${hintText}` : "浏览器二维码")), hintText, pageUrl, pageTitle, target: slot, tabId: tid,
        watchId: effWatchId, watchReason: effReason, detectedAt, updatedAt: now, hash,
      };
      this._activeQrs.set(qrKey, qrObj);
      this._emit(existing ? "updated" : "detected", cid, qrObj);
      return qrObj;
    } catch (err) {
      this.logger?.debug?.(`[browser-qr] scan failed (chat=${cid}, trigger=${trigger}): ${err?.message || err}`);
      return null;
    } finally { this._inFlight.delete(sk); }
  }

  close() {
    this._closed = true;
    for (const id of [...this._watchEntries.keys()]) this._clearWatchTimers(id);
    for (const t of this._telemetryTimers.values()) clearTimeout(t); this._telemetryTimers.clear();
  }
}
