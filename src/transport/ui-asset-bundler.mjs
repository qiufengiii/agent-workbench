/**
 * Zero-build UI asset bundler with TTL version caching, Brotli(q=5)/Gzip(l=6)
 * pre-compression, ETag/304 handling, ESM child import cache-busting, and lazy manifests.
 * Pure Node 22 ESM — zero external dependencies.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";

const gzipAsync = promisify(zlib.gzip);
const brotliCompressAsync = promisify(zlib.brotliCompress);

export const DEFAULT_DEV_TTL_MS = 500;
export const DEFAULT_RELEASE_TTL_MS = 5000;
export const DEFAULT_BROTLI_QUALITY = 5;
export const DEFAULT_GZIP_LEVEL = 6;
export const MIN_COMPRESS_BYTES = 512;
export const IMMUTABLE_CACHE_CONTROL = "private, max-age=31536000, immutable";
export const NO_CACHE_CONTROL = "no-cache";

export const CORE_CSS_FILES = Object.freeze([
  "styles.css", "workbench.css", "permission-dock.css", "context-meter.css",
  "ask-user-question.css", "next-steps.css", "selection-comment.css",
  "modules/stream-bubble.css", "composer-pro.css", "modules/queued-messages-tray.css", "modules/role-chat-view.css", "modules/chat-inline-media.css", "image-lightbox.css", "mobile.css",
]);
export const CORE_JS_FILES = Object.freeze([
  "project-group-helper.js", "sidebar-context-menu.js", "permission-dock.js",
  "context-meter.js", "ask-user-question.js", "next-steps.js", "selection-comment.js",
  "file-mention-picker.js", "composer-snippets.js", "composer-pro.js", "modules/queued-messages-tray.js", "modules/role-chat-view.js", "image-lightbox.js", "modules/chat-inline-media.js", "workbench.js", "modules/mention-routing-ui.js", "modules/autoreply-helpers.js", "app.js",
]);
export const LAZY_GROUPS = Object.freeze({
  terminal: Object.freeze({ css: Object.freeze(["vendor/xterm/xterm.css", "terminal-tab.css"]), js: Object.freeze(["vendor/xterm/xterm.js", "vendor/xterm/addon-fit.js", "vendor/xterm/addon-web-links.js", "terminal-tab.js"]) }),
  mermaid: Object.freeze({ css: Object.freeze([]), js: Object.freeze(["mermaid-lite.js"]) }),
  usage: Object.freeze({ css: Object.freeze(["usage-panel.css"]), js: Object.freeze(["usage-charts.js", "usage-panel.js"]) }),
  memory: Object.freeze({ css: Object.freeze(["memory-panel.css"]), js: Object.freeze(["memory-panel.js"]) }),
  automations: Object.freeze({ css: Object.freeze(["automations-panel.css"]), js: Object.freeze(["automations-panel.js"]) }),
  extensions: Object.freeze({ css: Object.freeze(["extensions-panel.css"]), js: Object.freeze(["extensions-panel.js"]) }),
  hooks: Object.freeze({ css: Object.freeze(["hooks-panel.css"]), js: Object.freeze(["hooks-panel.js"]) }),
  inbox: Object.freeze({ css: Object.freeze(["inbox-panel.css"]), js: Object.freeze(["inbox-panel.js"]) }),
  search: Object.freeze({ css: Object.freeze(["global-search.css", "chat-ref-picker.css"]), js: Object.freeze(["global-search.js", "chat-ref-picker.js"]) }),
  browser: Object.freeze({ css: Object.freeze(["browser-watch-ui.css", "remote-browser-stage.css", "locked-use-panel.css"]), js: Object.freeze(["browser-watch-ui.js", "remote-browser-stage.js", "locked-use-panel.js"]) }),
  voice: Object.freeze({ css: Object.freeze(["voice-input.css"]), js: Object.freeze(["voice-input.js"]) }),
  pwa: Object.freeze({ css: Object.freeze(["pwa-push.css"]), js: Object.freeze(["pwa-push.js"]) }),
});
export const BOOTSTRAP_MODULE_PATH = "modules/bootstrap.js";
export const LAZY_LOADER_PATH = "modules/lazy-loader.js";
export const BOOTSTRAP_CHILD_MODULES = Object.freeze([
  "modules/sse-delta-client.js", "modules/stream-bubble.js",
  "modules/timeline-virtualizer.js", "modules/dom-patcher.js", "modules/perf-hud.js",
  "modules/stream-markdown-engine.js", "modules/timeline-window-controller.js",
  "modules/app-perf-bridge.js",
]);

const ALL_BUNDLED_CSS = new Set([...CORE_CSS_FILES, ...Object.values(LAZY_GROUPS).flatMap((g) => g.css)]);
const ALL_BUNDLED_JS = new Set([...CORE_JS_FILES, ...Object.values(LAZY_GROUPS).flatMap((g) => g.js)]);
const ALL_TRACKED_FILES = Object.freeze(Array.from(new Set([...ALL_BUNDLED_CSS, ...ALL_BUNDLED_JS, BOOTSTRAP_MODULE_PATH, LAZY_LOADER_PATH, ...BOOTSTRAP_CHILD_MODULES])));

const ESM_RELATIVE_SPEC_RE = /(\b(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?)(["'])(\.\/[^"'?#]+\.js)(?:\?[^"']*)?\2/g;
const STYLESHEET_TAG_RE = /<link\b[^>]*\brel=(["'])stylesheet\1[^>]*\bhref=(["'])\/([^"'?#]+)(?:\?[^"']*)?\2[^>]*\/?>/gi;
const SCRIPT_TAG_RE = /<script\b([^>]*)src=(["'])\/([^"'?#]+)(?:\?[^"']*)?\2([^>]*)>\s*<\/script>/gi;

function fnv1aHex(input) {
  const s = String(input ?? "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h.toString(16).padStart(8, "0");
}
const makeVersionToken = (files, versions) => fnv1aHex(files.map((rel) => `${rel}:${versions[rel] || 0}`).join("|"));
const makeEtag = (prefix, size, version) => `W/"${prefix}-${Number(size || 0).toString(16)}-${String(version || "0")}"`;
const contentTypeFor = (type) => (type === "css" ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8");
function normalizeRelAssetPath(raw) {
  const clean = String(raw || "").replace(/\\/g, "/").replace(/^\/+/, "");
  return !clean || clean.includes("..") || clean.includes("\0") ? "" : clean;
}
function serializeInlineJson(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function negotiateEncoding(req) {
  const raw = String(req?.headers?.["accept-encoding"] || "").toLowerCase();
  if (!raw) return "";
  if (/\bbr\b(?![^,]*;\s*q=0(?:\.0+)?(?:\s*,|\s*$))/.test(raw)) return "br";
  if (/\bgzip\b(?![^,]*;\s*q=0(?:\.0+)?(?:\s*,|\s*$))/.test(raw)) return "gzip";
  return "";
}

export function matchesIfNoneMatch(req, etag) {
  if (!req || !etag) return false;
  const inm = String(req.headers?.["if-none-match"] || "").trim();
  if (!inm) return false;
  if (inm === "*") return true;
  const target = etag.replace(/^W\//, "");
  return inm.split(",").some((part) => part.trim().replace(/^W\//, "") === target);
}

/** Resolve `/bundle/core.{css,js}` or `/bundle/lazy/<group>.{css,js}`. */
export function resolveBundleRequest(pathname) {
  const clean = String(pathname || "").split("?")[0];
  if (clean === "/bundle/core.css") return { path: clean, kind: "core", group: "core", type: "css", files: CORE_CSS_FILES, contentType: contentTypeFor("css") };
  if (clean === "/bundle/core.js") return { path: clean, kind: "core", group: "core", type: "js", files: CORE_JS_FILES, contentType: contentTypeFor("js") };
  const m = clean.match(/^\/bundle\/lazy\/([a-z0-9_-]+)\.(css|js)$/);
  if (!m) return null;
  const [, group, type] = m;
  const spec = Object.prototype.hasOwnProperty.call(LAZY_GROUPS, group) ? LAZY_GROUPS[group] : null;
  const files = spec?.[type];
  return files && files.length > 0 ? { path: clean, kind: "lazy", group, type, files, contentType: contentTypeFor(type) } : null;
}

/** Unified version token for ESM modules (composite hash for modules with rewritten child imports). */
export function getModuleVersion(relPath, versions = {}) {
  const norm = normalizeRelAssetPath(relPath);
  if (!norm) return "0";
  if (norm === BOOTSTRAP_MODULE_PATH) return makeVersionToken([BOOTSTRAP_MODULE_PATH, ...BOOTSTRAP_CHILD_MODULES], versions);
  if (norm === "modules/timeline-virtualizer.js") return makeVersionToken([norm, "modules/dom-patcher.js"], versions);
  if (norm === "modules/app-perf-bridge.js") return makeVersionToken([norm, ...BOOTSTRAP_CHILD_MODULES], versions);
  return String(versions[norm] || 0);
}

/** Append `?v=<version>` to relative `./foo.js` ESM import/export specifiers using `getModuleVersion`. */
export function rewriteEsmRelativeSpecifiers(source, moduleRelPath, versions = {}) {
  const normSelf = normalizeRelAssetPath(moduleRelPath);
  const baseDir = normSelf ? path.posix.dirname(normSelf) : "";
  return String(source || "").replace(ESM_RELATIVE_SPEC_RE, (full, prefix, quote, relSpec) => {
    const joined = baseDir && baseDir !== "." ? path.posix.normalize(path.posix.join(baseDir, relSpec)) : path.posix.normalize(relSpec);
    const ver = getModuleVersion(joined, versions);
    return ver && ver !== "0" ? `${prefix}${quote}${relSpec}?v=${ver}${quote}` : full;
  });
}

/**
 * Rewrite `index.html` links/scripts into 1 core.css + 1 core.js + lazy-loader + manifest,
 * or preserve original tags with `?v=<mtime>` when `unbundled` is true.
 */
export function rewriteIndexHtmlForBundles(rawHtml, manifest, { unbundled = false } = {}) {
  const html = String(rawHtml || "");
  if (!manifest || typeof manifest !== "object") return html;
  const versions = manifest.versions || {};

  if (unbundled) {
    return html
      .replace(STYLESHEET_TAG_RE, (full, _q1, q2, rel) => {
        const norm = normalizeRelAssetPath(rel);
        const ver = versions[norm];
        return ver ? full.replace(/href=(["'])[^"']*\1/i, `href=${q2}/${norm}?v=${ver}${q2}`) : full;
      })
      .replace(SCRIPT_TAG_RE, (full, before, q, rel, after) => {
        const norm = normalizeRelAssetPath(rel);
        const ver = norm === BOOTSTRAP_MODULE_PATH ? manifest.bootstrap?.version || versions[norm] : versions[norm];
        return ver ? `<script${before}src=${q}/${norm}?v=${ver}${q}${after}></script>` : full;
      });
  }

  let coreCssInserted = false;
  const coreCssUrl = manifest.core?.css?.url || `/bundle/core.css?v=${manifest.core?.css?.version || "0"}`;
  let out = html.replace(STYLESHEET_TAG_RE, (full, _q1, _q2, rel) => {
    if (!ALL_BUNDLED_CSS.has(normalizeRelAssetPath(rel))) return full;
    if (coreCssInserted) return "";
    coreCssInserted = true;
    return `<link rel="stylesheet" href="${coreCssUrl}" />`;
  });

  const bootstrapUrl = manifest.bootstrap?.url || `/${BOOTSTRAP_MODULE_PATH}?v=${manifest.bootstrap?.version || "0"}`;
  const lazyLoaderUrl =
    manifest.lazyLoader?.version && manifest.lazyLoader.version !== "0"
      ? manifest.lazyLoader.url || `/${LAZY_LOADER_PATH}?v=${manifest.lazyLoader.version}`
      : `/${LAZY_LOADER_PATH}`;
  const coreJsUrl = manifest.core?.js?.url || `/bundle/core.js?v=${manifest.core?.js?.version || "0"}`;
  const injectedScripts = [
    `<script>window.__WORKBENCH_LAZY_MANIFEST__=${serializeInlineJson(manifest.clientManifest || {})};</script>`,
    `<script src="${lazyLoaderUrl}"></script>`,
    `<script src="${coreJsUrl}"></script>`,
  ].join("\n  ");

  let coreJsInserted = false;
  out = out.replace(SCRIPT_TAG_RE, (full, before, q, rel, after) => {
    const norm = normalizeRelAssetPath(rel);
    if (norm === BOOTSTRAP_MODULE_PATH) return `<script${before}src=${q}${bootstrapUrl}${q}${after}></script>`;
    if (!ALL_BUNDLED_JS.has(norm)) return full;
    if (coreJsInserted) return "";
    coreJsInserted = true;
    return injectedScripts;
  });

  if (!coreCssInserted) out = out.replace(/<\/head>/i, `  <link rel="stylesheet" href="${coreCssUrl}" />\n</head>`);
  if (!coreJsInserted) out = out.replace(/<\/body>/i, `  ${injectedScripts}\n</body>`);
  return out;
}

export function createUiAssetBundler({
  uiDir, mode = "release", ttlMs = undefined,
  brotliQuality = DEFAULT_BROTLI_QUALITY, gzipLevel = DEFAULT_GZIP_LEVEL,
  minCompressBytes = MIN_COMPRESS_BYTES, nowFn = () => Date.now(),
} = {}) {
  if (!uiDir || typeof uiDir !== "string") throw new Error("createUiAssetBundler requires uiDir");
  const resolvedUiDir = path.resolve(uiDir);
  const resolvedMode = mode === "dev" ? "dev" : "release";
  const resolvedTtlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0 ? Number(ttlMs) : resolvedMode === "dev" ? DEFAULT_DEV_TTL_MS : DEFAULT_RELEASE_TTL_MS;

  let cachedManifest = null;
  let manifestExpiresAt = 0;
  let inflightManifestPromise = null;
  const bundleCache = new Map();
  const moduleCache = new Map();
  const stats = { mode: resolvedMode, ttlMs: resolvedTtlMs, statCalls: 0, cacheHits: 0, cacheMisses: 0, bundleBuilds: 0, compressedBuilds: 0 };

  function makeCompressibleEntry({ routePath, contentType, version, etagPrefix, raw }) {
    const entry = {
      path: routePath, contentType, version, etag: makeEtag(etagPrefix, raw.length, version), raw, br: undefined, gz: undefined,
      async getCompressed(encoding) {
        if (raw.length < minCompressBytes) return null;
        if (encoding === "br") {
          if (entry.br === undefined) {
            stats.compressedBuilds++;
            const buf = await brotliCompressAsync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality } }).catch(() => null);
            entry.br = buf && buf.length < raw.length ? buf : null;
          }
          return entry.br;
        }
        if (encoding === "gzip") {
          if (entry.gz === undefined) {
            stats.compressedBuilds++;
            const buf = await gzipAsync(raw, { level: gzipLevel }).catch(() => null);
            entry.gz = buf && buf.length < raw.length ? buf : null;
          }
          return entry.gz;
        }
        return null;
      },
    };
    return entry;
  }

  async function refreshManifest() {
    const versions = {};
    await Promise.all(ALL_TRACKED_FILES.map(async (rel) => {
      stats.statCalls++;
      try {
        const st = await fs.promises.stat(path.join(resolvedUiDir, rel));
        versions[rel] = st.isFile() ? Math.floor(Number(st.mtimeMs || 0)) : 0;
      } catch {
        versions[rel] = 0;
      }
    }));

    const coreCssVersion = makeVersionToken(CORE_CSS_FILES, versions);
    const coreJsVersion = makeVersionToken(CORE_JS_FILES, versions);
    const bootstrapVersion = getModuleVersion(BOOTSTRAP_MODULE_PATH, versions);
    const lazyLoaderVersion = String(versions[LAZY_LOADER_PATH] || 0);
    const lazy = {};
    const clientManifest = {};
    for (const [group, spec] of Object.entries(LAZY_GROUPS)) {
      const cssVersion = spec.css.length > 0 ? makeVersionToken(spec.css, versions) : null;
      const jsVersion = spec.js.length > 0 ? makeVersionToken(spec.js, versions) : null;
      const cssUrl = cssVersion ? `/bundle/lazy/${group}.css?v=${cssVersion}` : null;
      const jsUrl = jsVersion ? `/bundle/lazy/${group}.js?v=${jsVersion}` : null;
      lazy[group] = { css: cssUrl, js: jsUrl, cssVersion, jsVersion, cssFiles: spec.css, jsFiles: spec.js };
      clientManifest[group] = { ...(cssUrl ? { css: cssUrl } : {}), ...(jsUrl ? { js: jsUrl } : {}) };
    }

    const now = nowFn();
    cachedManifest = {
      mode: resolvedMode, ttlMs: resolvedTtlMs, generatedAt: now,
      core: {
        css: { path: "/bundle/core.css", version: coreCssVersion, url: `/bundle/core.css?v=${coreCssVersion}`, files: CORE_CSS_FILES },
        js: { path: "/bundle/core.js", version: coreJsVersion, url: `/bundle/core.js?v=${coreJsVersion}`, files: CORE_JS_FILES },
      },
      bootstrap: { path: `/${BOOTSTRAP_MODULE_PATH}`, version: bootstrapVersion, url: `/${BOOTSTRAP_MODULE_PATH}?v=${bootstrapVersion}` },
      lazyLoader: {
        path: `/${LAZY_LOADER_PATH}`,
        version: lazyLoaderVersion,
        url: lazyLoaderVersion !== "0" ? `/${LAZY_LOADER_PATH}?v=${lazyLoaderVersion}` : `/${LAZY_LOADER_PATH}`,
      },
      lazy, clientManifest, versions,
    };
    manifestExpiresAt = now + resolvedTtlMs;
    return cachedManifest;
  }

  async function getManifest({ forceRefresh = false } = {}) {
    const now = nowFn();
    if (!forceRefresh && cachedManifest && now < manifestExpiresAt) { stats.cacheHits++; return cachedManifest; }
    stats.cacheMisses++;
    if (!inflightManifestPromise || forceRefresh) {
      const p = refreshManifest().finally(() => { if (inflightManifestPromise === p) inflightManifestPromise = null; });
      inflightManifestPromise = p;
    }
    return inflightManifestPromise;
  }

  async function getBundle(pathname, { forceRefresh = false } = {}) {
    const spec = resolveBundleRequest(pathname);
    if (!spec) return null;
    const manifest = await getManifest({ forceRefresh });
    const version = spec.kind === "core" ? manifest.core[spec.type].version : manifest.lazy[spec.group]?.[`${spec.type}Version`];
    if (!version) return null;
    const existing = bundleCache.get(spec.path);
    if (!forceRefresh && existing && existing.version === version) { stats.cacheHits++; return existing; }

    const parts = [];
    for (const rel of spec.files) {
      try { parts.push(`/* ${rel} */\n${await fs.promises.readFile(path.join(resolvedUiDir, rel), "utf8")}`); } catch { /* skip missing */ }
    }
    const raw = Buffer.from(parts.join(spec.type === "js" ? "\n;\n" : "\n\n"), "utf8");
    stats.bundleBuilds++;
    const entry = makeCompressibleEntry({
      routePath: spec.path, contentType: spec.contentType, version,
      etagPrefix: spec.kind === "core" ? `core-${spec.type}` : `lazy-${spec.group}-${spec.type}`, raw,
    });
    bundleCache.set(spec.path, entry);
    return entry;
  }

  async function getRewrittenModuleJs(relPath, { forceRefresh = false } = {}) {
    const norm = normalizeRelAssetPath(relPath);
    if (!norm || (!norm.endsWith(".js") && !norm.endsWith(".mjs"))) return null;
    const manifest = await getManifest({ forceRefresh });
    const version = getModuleVersion(norm, manifest.versions);
    if (!version || version === "0") return null;
    const existing = moduleCache.get(norm);
    if (!forceRefresh && existing && existing.version === version) { stats.cacheHits++; return existing; }

    let text;
    try { text = await fs.promises.readFile(path.join(resolvedUiDir, norm), "utf8"); } catch { return null; }
    const raw = Buffer.from(rewriteEsmRelativeSpecifiers(text, norm, manifest.versions), "utf8");
    stats.bundleBuilds++;
    const entry = makeCompressibleEntry({ routePath: `/${norm}`, contentType: contentTypeFor("js"), version, etagPrefix: `mod-${fnv1aHex(norm)}`, raw });
    moduleCache.set(norm, entry);
    return entry;
  }

  async function sendEntry(req, res, entry, urlObj) {
    const method = String(req?.method || "GET").toUpperCase();
    const verParam = urlObj?.searchParams?.get("v") || "";
    const cacheControl = verParam && verParam === entry.version ? IMMUTABLE_CACHE_CONTROL : NO_CACHE_CONTROL;
    const compressible = entry.raw.length >= minCompressBytes;
    const baseHeaders = { "Content-Type": entry.contentType, "Cache-Control": cacheControl, ETag: entry.etag, ...(compressible ? { Vary: "Accept-Encoding" } : {}) };
    if (matchesIfNoneMatch(req, entry.etag)) { res.writeHead(304, baseHeaders); res.end(); return true; }
    let bodyBuf = entry.raw, contentEncoding = "";
    if (compressible && method !== "HEAD") {
      const enc = negotiateEncoding(req);
      const comp = enc ? await entry.getCompressed(enc) : null;
      if (comp && comp.length < entry.raw.length) { bodyBuf = comp; contentEncoding = enc; }
    }
    res.writeHead(200, { ...baseHeaders, ...(contentEncoding ? { "Content-Encoding": contentEncoding } : {}), "Content-Length": bodyBuf.length });
    res.end(method === "HEAD" ? undefined : bodyBuf);
    return true;
  }

  async function serveBundleRequest(req, res, urlObj) {
    const pathname = String(urlObj?.pathname || "");
    const rel = pathname.startsWith("/") ? pathname.slice(1) : pathname;
    const isTrackedModule = rel === BOOTSTRAP_MODULE_PATH || rel === LAZY_LOADER_PATH || BOOTSTRAP_CHILD_MODULES.includes(rel);
    const entry = pathname.startsWith("/bundle/") ? await getBundle(pathname) : isTrackedModule ? await getRewrittenModuleJs(rel) : null;
    return entry ? sendEntry(req, res, entry, urlObj) : false;
  }

  return {
    uiDir: resolvedUiDir, mode: resolvedMode, ttlMs: resolvedTtlMs,
    getManifest, resolveBundleRequest, getBundle,
    getBootstrapJs: (opts) => getRewrittenModuleJs(BOOTSTRAP_MODULE_PATH, opts),
    getRewrittenModuleJs, rewriteIndexHtmlForBundles, serveBundleRequest,
    invalidate() { cachedManifest = null; manifestExpiresAt = 0; inflightManifestPromise = null; bundleCache.clear(); moduleCache.clear(); },
    getStats: () => ({ ...stats, bundleCacheSize: bundleCache.size, moduleCacheSize: moduleCache.size }),
  };
}
