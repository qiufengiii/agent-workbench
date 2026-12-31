import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { EventEmitter } from "node:events";

import {
  CORE_CSS_FILES,
  CORE_JS_FILES,
  LAZY_GROUPS,
  DEFAULT_DEV_TTL_MS,
  DEFAULT_RELEASE_TTL_MS,
  IMMUTABLE_CACHE_CONTROL,
  NO_CACHE_CONTROL,
  BOOTSTRAP_CHILD_MODULES,
  getModuleVersion,
  createUiAssetBundler,
  resolveBundleRequest,
  rewriteEsmRelativeSpecifiers,
  rewriteIndexHtmlForBundles,
} from "../src/transport/ui-asset-bundler.mjs";
import { SseDeltaBus } from "../src/transport/sse-delta-bus.mjs";
import { InboxAggregator } from "../src/inbox-aggregator.mjs";
import { ResourceManager } from "../src/resource-manager.mjs";
import {
  cleanupChatResourcesDir,
  pruneOrphanResourceDirs,
  pruneAutoScreenshots,
  pruneAutoScreenshotsSync,
} from "../src/transport/resource-gc.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const REAL_UI_DIR = path.join(REPO_ROOT, "src", "ui");

function makeTempDir(prefix = "wb-perf-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockHttpPair(urlPath, headers = {}, method = "GET") {
  const req = { method, url: urlPath, headers };
  const res = {
    statusCode: 0,
    headers: {},
    body: Buffer.alloc(0),
    ended: false,
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      this.headers = { ...hdrs };
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        this.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      }
      this.ended = true;
    },
  };
  return { req, res, urlObj: new URL(urlPath, "http://127.0.0.1:18766") };
}

test("ui-asset-bundler builds valid core & lazy bundles, beats gzip with brotli q=5, caches via TTL, and serves ETag 304", async () => {
  let fakeNow = 1_700_000_000_000;
  const bundler = createUiAssetBundler({ uiDir: REAL_UI_DIR, mode: "release", nowFn: () => fakeNow });
  assert.equal(bundler.ttlMs, DEFAULT_RELEASE_TTL_MS);

  const devBundler = createUiAssetBundler({ uiDir: REAL_UI_DIR, mode: "dev" });
  assert.equal(devBundler.ttlMs, DEFAULT_DEV_TTL_MS);

  const manifest1 = await bundler.getManifest();
  const statCallsAfterFirst = bundler.getStats().statCalls;
  assert.ok(statCallsAfterFirst > 40, "initial manifest scans tracked UI assets");

  // Repeat calls within TTL perform ZERO extra fs.stat() calls
  const manifest2 = await bundler.getManifest();
  assert.equal(manifest2, manifest1);
  assert.equal(bundler.getStats().statCalls, statCallsAfterFirst);

  // After TTL expires, stat refreshes
  fakeNow += DEFAULT_RELEASE_TTL_MS + 10;
  await bundler.getManifest();
  assert.ok(bundler.getStats().statCalls > statCallsAfterFirst);

  // Verify core CSS/JS bundles and Brotli q=5 compression beats Gzip l=6
  const coreCss = await bundler.getBundle("/bundle/core.css");
  const coreJs = await bundler.getBundle("/bundle/core.js");
  assert.ok(coreCss && coreCss.raw.length > 100_000);
  assert.ok(coreJs && coreJs.raw.length > 300_000);
  assert.ok(coreCss.raw.toString("utf8").includes("/* modules/stream-bubble.css */"));
  assert.ok(coreCss.raw.toString("utf8").includes("/* modules/role-chat-view.css */"));
  assert.ok(coreCss.raw.toString("utf8").indexOf("/* modules/role-chat-view.css */") < coreCss.raw.toString("utf8").indexOf("/* mobile.css */"), "role-chat-view.css must precede mobile.css in core.css");
  assert.ok(coreJs.raw.toString("utf8").includes("/* modules/role-chat-view.js */"));
  assert.ok(coreJs.raw.toString("utf8").indexOf("/* modules/role-chat-view.js */") < coreJs.raw.toString("utf8").indexOf("/* workbench.js */"), "role-chat-view.js must precede workbench.js in core.js");
  assert.ok(coreCss.raw.toString("utf8").includes("/* image-lightbox.css */"));
  assert.ok(coreCss.raw.toString("utf8").indexOf("/* image-lightbox.css */") < coreCss.raw.toString("utf8").indexOf("/* mobile.css */"), "image-lightbox.css must precede mobile.css in core.css");
  assert.ok(coreJs.raw.toString("utf8").includes("/* image-lightbox.js */"));

  const cssBr = await coreCss.getCompressed("br");
  const cssGz = await coreCss.getCompressed("gzip");
  assert.ok(cssBr && cssGz && cssBr.length < cssGz.length, `expected core.css br(${cssBr?.length}) < gzip(${cssGz?.length})`);

  const jsBr = await coreJs.getCompressed("br");
  const jsGz = await coreJs.getCompressed("gzip");
  assert.ok(jsBr && jsGz && jsBr.length < jsGz.length, `expected core.js br(${jsBr?.length}) < gzip(${jsGz?.length})`);

  // Verify concatenated core.js and all lazy JS bundles parse with zero syntax errors
  new vm.Script(coreJs.raw.toString("utf8"), { filename: "core.js" });
  for (const [group, spec] of Object.entries(LAZY_GROUPS)) {
    const jsEntry = await bundler.getBundle(`/bundle/lazy/${group}.js`);
    assert.ok(jsEntry && jsEntry.raw.length > 0, `lazy JS bundle missing for ${group}`);
    new vm.Script(jsEntry.raw.toString("utf8"), { filename: `${group}.js` });
    const cssEntry = await bundler.getBundle(`/bundle/lazy/${group}.css`);
    if (spec.css.length > 0) {
      assert.ok(cssEntry && cssEntry.raw.length > 0, `lazy CSS bundle missing for ${group}`);
    } else {
      assert.equal(cssEntry, null, `expected null CSS bundle for ${group}`);
    }
  }
  assert.equal(resolveBundleRequest("/bundle/lazy/unknown.js"), null);

  // Serve immutable versioned request -> 200 brotli + immutable Cache-Control
  const okReq = createMockHttpPair(manifest1.core.js.url, { "accept-encoding": "gzip, br" });
  assert.equal(await bundler.serveBundleRequest(okReq.req, okReq.res, okReq.urlObj), true);
  assert.equal(okReq.res.statusCode, 200);
  assert.equal(okReq.res.headers["Content-Encoding"], "br");
  assert.equal(okReq.res.headers["Cache-Control"], IMMUTABLE_CACHE_CONTROL);
  assert.equal(okReq.res.headers.Vary, "Accept-Encoding");
  assert.ok(okReq.res.headers.ETag);

  // Matching If-None-Match -> 304 Not Modified
  const notMod = createMockHttpPair(manifest1.core.js.url, { "if-none-match": okReq.res.headers.ETag });
  assert.equal(await bundler.serveBundleRequest(notMod.req, notMod.res, notMod.urlObj), true);
  assert.equal(notMod.res.statusCode, 304);
  assert.equal(notMod.res.body.length, 0);

  // Unversioned request -> no-cache, gzip negotiated
  const unver = createMockHttpPair("/bundle/core.css", { "accept-encoding": "gzip" });
  assert.equal(await bundler.serveBundleRequest(unver.req, unver.res, unver.urlObj), true);
  assert.equal(unver.res.statusCode, 200);
  assert.equal(unver.res.headers["Content-Encoding"], "gzip");
  assert.equal(unver.res.headers["Cache-Control"], NO_CACHE_CONTROL);
});

test("ui-asset-bundler rewrites ESM child imports with ?v=<mtime> and rewrites index.html with ?unbundled=1 escape hatch", async () => {
  const bundler = createUiAssetBundler({ uiDir: REAL_UI_DIR, mode: "release" });
  const manifest = await bundler.getManifest();

  const bootstrap = await bundler.getBootstrapJs();
  const bootstrapCode = bootstrap.raw.toString("utf8");
  assert.equal(BOOTSTRAP_CHILD_MODULES.length, 8);
  for (const modPath of BOOTSTRAP_CHILD_MODULES) {
    const fileName = path.posix.basename(modPath);
    const expectedVer = getModuleVersion(modPath, manifest.versions);
    assert.ok(expectedVer && expectedVer !== "0", `expected version for ${modPath}`);
    assert.ok(bootstrapCode.includes(`from "./${fileName}?v=${expectedVer}"`), `bootstrap.js should version ./${fileName} with ${expectedVer}`);
    const reqPair = createMockHttpPair(`/${modPath}?v=${expectedVer}`, { "accept-encoding": "br, gzip" });
    assert.equal(await bundler.serveBundleRequest(reqPair.req, reqPair.res, reqPair.urlObj), true, modPath);
    assert.equal(reqPair.res.statusCode, 200, modPath);
    assert.equal(reqPair.res.headers["Cache-Control"], IMMUTABLE_CACHE_CONTROL, `${modPath} must return immutable`);
  }
  const tv = await bundler.getRewrittenModuleJs("modules/timeline-virtualizer.js");
  assert.ok(tv.raw.toString("utf8").includes(`./dom-patcher.js?v=${getModuleVersion("modules/dom-patcher.js", manifest.versions)}`));

  // Pure helper also rewrites inline synthetic ESM
  const sample = `import { a } from "./a.js";\nexport * from "./b.js";\n`;
  const rewritten = rewriteEsmRelativeSpecifiers(sample, "modules/entry.js", {
    "modules/a.js": 111,
    "modules/b.js": 222,
  });
  assert.equal(rewritten, `import { a } from "./a.js?v=111";\nexport * from "./b.js?v=222";\n`);

  // Rewrite real src/ui/index.html
  const rawHtml = fs.readFileSync(path.join(REAL_UI_DIR, "index.html"), "utf8");
  const bundledHtml = rewriteIndexHtmlForBundles(rawHtml, manifest);
  const bundledCssLinks = [...bundledHtml.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  const bundledScripts = [...bundledHtml.matchAll(/<script[^>]*src="([^"]+)"[^>]*><\/script>/g)].map((m) => m[1]);
  assert.deepEqual(bundledCssLinks, [manifest.core.css.url]);
  assert.deepEqual(bundledScripts, [manifest.bootstrap.url, manifest.lazyLoader.url, manifest.core.js.url]);
  assert.ok(bundledHtml.includes("window.__WORKBENCH_LAZY_MANIFEST__="));
  assert.ok(bundledHtml.includes(`"/bundle/lazy/terminal.js?v=`));
  assert.ok(bundledHtml.includes(`<link rel="manifest" href="/manifest.json" />`));

  // ?unbundled=1 preserves all 29 stylesheets and 38 scripts (37 classic + bootstrap module) with ?v=
  const unbundledHtml = rewriteIndexHtmlForBundles(rawHtml, manifest, { unbundled: true });
  const rawCssLinks = [...unbundledHtml.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  const rawScripts = [...unbundledHtml.matchAll(/<script[^>]*src="([^"]+)"[^>]*><\/script>/g)].map((m) => m[1]);
  assert.equal(rawCssLinks.length, 29);
  assert.equal(rawScripts.length, 38);
  assert.ok(rawCssLinks.every((u) => u.includes("?v=")));
  assert.ok(rawScripts.every((u) => u.includes("?v=")));
  const roleCssIdx = rawCssLinks.findIndex((u) => u.startsWith("/modules/role-chat-view.css?v="));
  const cimCssIdx = rawCssLinks.findIndex((u) => u.startsWith("/modules/chat-inline-media.css?v="));
  const lightboxCssIdx = rawCssLinks.findIndex((u) => u.startsWith("/image-lightbox.css?v="));
  const mobileCssIdx = rawCssLinks.findIndex((u) => u.startsWith("/mobile.css?v="));
  assert.ok(roleCssIdx >= 0 && roleCssIdx < mobileCssIdx, "unbundled role-chat-view.css must be versioned and precede mobile.css");
  assert.ok(cimCssIdx >= 0 && cimCssIdx < lightboxCssIdx, "unbundled chat-inline-media.css must be versioned and precede image-lightbox.css");
  assert.ok(lightboxCssIdx >= 0 && lightboxCssIdx < mobileCssIdx, "unbundled image-lightbox.css must be versioned and precede mobile.css");
  const roleJsIdx = rawScripts.findIndex((u) => u.startsWith("/modules/role-chat-view.js?v="));
  const lightboxJsIdx = rawScripts.findIndex((u) => u.startsWith("/image-lightbox.js?v="));
  const cimJsIdx = rawScripts.findIndex((u) => u.startsWith("/modules/chat-inline-media.js?v="));
  const mentionRoutingJsIdx = rawScripts.findIndex((u) => u.startsWith("/modules/mention-routing-ui.js?v="));
  const appJsIdx = rawScripts.findIndex((u) => u.startsWith("/app.js?v="));
  const wbJsIdx = rawScripts.findIndex((u) => u.startsWith("/workbench.js?v="));
  assert.ok(roleJsIdx >= 0 && roleJsIdx < wbJsIdx, "unbundled role-chat-view.js must be versioned and precede workbench.js");
  assert.ok(lightboxJsIdx >= 0, "unbundled image-lightbox.js must be versioned");
  assert.ok(cimJsIdx >= 0 && cimJsIdx < appJsIdx, "unbundled chat-inline-media.js must be versioned and precede app.js");
  assert.ok(
    mentionRoutingJsIdx >= 0 && appJsIdx >= 0 && mentionRoutingJsIdx < appJsIdx,
    "unbundled mention-routing-ui.js must be versioned and precede app.js",
  );
});

test("lazy-loader.js deduplicates parallel loads, retries failures, respects already-loaded globals, and prefetches on idle", async () => {
  const code = fs.readFileSync(path.join(REAL_UI_DIR, "modules", "lazy-loader.js"), "utf8");
  const appended = [];
  const activeDom = [];
  const idleCallbacks = [];
  let shouldFailFlaky = true;
  const sandbox = {
    window: null,
    console,
    setTimeout,
    clearTimeout,
    requestIdleCallback(fn) {
      idleCallbacks.push(fn);
    },
    __WORKBENCH_LAZY_MANIFEST__: {
      terminal: { css: "/bundle/lazy/terminal.css?v=1", js: "/bundle/lazy/terminal.js?v=2" },
      inbox: { css: "/bundle/lazy/inbox.css?v=3", js: "/bundle/lazy/inbox.js?v=4" },
      search: { css: "/bundle/lazy/search.css?v=5", js: "/bundle/lazy/search.js?v=6" },
      mermaid: { js: "/bundle/lazy/mermaid.js?v=7" },
    },
    document: {
      head: {
        appendChild(el) {
          appended.push(el);
          activeDom.push(el);
          queueMicrotask(() => {
            const url = el.href || el.src || "";
            if (shouldFailFlaky && url.includes("flaky")) el.onerror?.();
            else el.onload?.();
          });
        },
      },
      querySelectorAll(tag) {
        return activeDom.filter((el) => el.tagName === String(tag).toUpperCase());
      },
      createElement(tag) {
        const el = {
          tagName: tag.toUpperCase(),
          attrs: {},
          setAttribute(k, v) { this.attrs[k] = v; },
          getAttribute(k) { return this.attrs[k] ?? this[k]; },
          remove() {
            const idx = activeDom.indexOf(el);
            if (idx >= 0) activeDom.splice(idx, 1);
          },
        };
        return el;
      },
    },
    navigator: { connection: { saveData: false } },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox);

  const loader = sandbox.WorkbenchLazyLoader;
  assert.ok(loader);

  // Deduplicated concurrent ensure() appends exactly 1 link + 1 script
  const p1 = loader.ensure("terminal");
  const p2 = loader.ensure("terminal");
  assert.equal(p1, p2);
  const res = await p1;
  assert.equal(res.loaded, true);
  assert.equal(appended.length, 2);
  assert.equal(appended[0].tagName, "LINK");
  assert.equal(appended[1].tagName, "SCRIPT");
  assert.equal(loader.isLoaded("terminal"), true);

  // Unbundled direct mode resolves immediately when global already exists
  sandbox.WorkbenchMermaidLite = { render() {} };
  const mermaidRes = await loader.ensure("mermaid");
  assert.equal(mermaidRes.alreadyPresent, true);
  assert.equal(appended.length, 2);

  // Retry works on the EXACT same URL after rejection (failed DOM nodes removed)
  loader.configure({
    ...loader.getManifest(),
    flaky: { css: "/bundle/lazy/flaky.css?v=1", js: "/bundle/lazy/flaky.js?v=1" },
  });
  await assert.rejects(() => loader.ensure("flaky"), /Failed to load (?:CSS|JS) bundle/);
  assert.equal(activeDom.some((el) => (el.href || el.src || "").includes("flaky")), false, "failed nodes must be removed from DOM");
  shouldFailFlaky = false;
  const retryRes = await loader.ensure("flaky");
  assert.equal(retryRes.loaded, true);
  assert.equal(retryRes.cached, false);
  assert.equal(activeDom.filter((el) => (el.href || el.src || "").includes("flaky")).length, 2);

  // prefetchIdle skips already-ready mermaid and prefetches inbox + search on idle callback
  const prefetched = loader.prefetchIdle(["inbox", "search", "mermaid"]);
  assert.equal(prefetched.scheduled, true);
  assert.deepEqual(Array.from(prefetched.groups), ["inbox", "search"]);
  assert.equal(idleCallbacks.length, 1);
  idleCallbacks[0]();
  const prefetchLinks = appended.filter((el) => el.rel === "prefetch");
  assert.equal(prefetchLinks.length, 4);
  assert.ok(prefetchLinks.every((el) => el.attrs["data-wb-lazy-prefetch"]));

  // ensure() after prefetchIdle() MUST still mount real <link rel="stylesheet"> (never mistake prefetch for stylesheet)
  const inboxRes = await loader.ensure("inbox");
  assert.equal(inboxRes.loaded, true);
  assert.equal(inboxRes.cached, false);
  const inboxStyleTag = activeDom.find((el) => el.tagName === "LINK" && el.rel === "stylesheet" && el.href === "/bundle/lazy/inbox.css?v=3");
  assert.ok(inboxStyleTag, "ensure('inbox') must inject <link rel='stylesheet'> even after prefetch");

  // saveData disables idle prefetch
  sandbox.navigator.connection.saveData = true;
  assert.deepEqual(JSON.parse(JSON.stringify(loader.prefetchIdle(["usage"]))), { scheduled: false, reason: "save_data", groups: [] });
});

test("SseDeltaBus.setChatFullSizeEstimate performs zero JSON.stringify calls on ~4.9MB chat payload", () => {
  const bus = new SseDeltaBus({ coalesceWindowMs: 0 });
  const bigChunk = "x".repeat(4900);
  const timeline = Array.from({ length: 1000 }, (_, i) => ({
    id: `m_${i}`,
    content: bigChunk,
    workLog: [{ id: `w_${i}`, label: "read_file", target: `src/f_${i}.mjs`, outputPreview: "ok" }],
  }));
  const hugeChat = { id: "chat_49mb", title: "Large Perf Chat", timeline, members: [{ id: "m1", label: "dev" }], resources: [], checkpoints: [] };

  const origStringify = JSON.stringify;
  JSON.stringify = () => {
    throw new Error("JSON.stringify must NOT be called inside setChatFullSizeEstimate");
  };
  try {
    const t0 = performance.now();
    const est = bus.setChatFullSizeEstimate("chat_49mb", hugeChat);
    const elapsedMs = performance.now() - t0;
    assert.ok(est > 4_000_000, `expected >4MB estimate, got ${est}`);
    assert.ok(elapsedMs < 20, `expected <20ms fast estimate, got ${elapsedMs.toFixed(2)}ms`);

    // Numeric & precomputed O(1) paths
    assert.equal(bus.setChatFullSizeEstimate("chat_num", 123456), 123456);
    assert.equal(bus.setChatFullSizeEstimate("chat_pre", { id: "chat_pre", _estimatedJsonBytes: 777777 }), 777777);
  } finally {
    JSON.stringify = origStringify;
  }

  // Delta client accounting uses estimated bytes
  const sink = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, writableLength: 0, write() { return true; } });
  bus.registerClient("c1", sink, { activeChatIds: ["chat_49mb"], supportsDelta: true });
  bus.emitChatMetaDelta({ chatId: "chat_49mb", patch: { unreadCount: 1 } });
  assert.ok(bus.getStats().legacyEquivalentBytes > 4_000_000);
});

test("InboxAggregator breaks early in getLastOwnerMessageAt, caches snapshots with dirty/rev invalidation, and reads raw runtimeByMember", () => {
  let fakeNow = 1_750_000_000_000;
  let extRev = 1;
  let getChatsCalls = 0;
  let touchedOldEntry = false;

  const oldEntry = {
    ts: fakeNow - 60_000,
    get sender() {
      touchedOldEntry = true;
      return { role: "owner" };
    },
  };
  const chats = [
    {
      id: "c_raw",
      title: "Raw Chat",
      status: "active",
      updatedAt: fakeNow - 5000,
      members: [
        { id: "m_mod", role: "moderator", label: "主管理", status: "idle" },
        { id: "m_dev", role: "dev", label: "研发", status: "error" },
      ],
      runtimeByMember: {
        m_mod: { busy: true },
        m_dev: { lastError: "raw boom", startedAt: fakeNow - 4000 },
      },
      activeDispatch: { id: "b1", title: "batch", status: "partial_failed", failed: 1, completedAt: fakeNow - 3000 },
      timeline: [
        oldEntry,
        { ts: fakeNow - 2000, sender: { role: "owner" }, text: "latest owner msg" },
        { ts: fakeNow - 1000, sender: { role: "dev" }, text: "reply" },
      ],
    },
  ];

  const agg = new InboxAggregator({
    now: () => fakeNow,
    cacheTtlMs: 1000,
    getRevision: () => extRev,
    getChats: () => {
      getChatsCalls++;
      return chats;
    },
  });

  const s1 = agg.buildSnapshot();
  assert.equal(getChatsCalls, 1);
  assert.equal(touchedOldEntry, false, "getLastOwnerMessageAt must break after latest owner entry");
  // Moderator busy from runtimeByMember suppresses batch_done, and member_error was superseded by newer owner msg? (4000 vs 2000 -> suppressed!)
  assert.equal(s1.counts.batch_done, 0);
  assert.equal(s1.counts.member_error, 0);

  // Repeated calls within TTL hit cache in O(1)
  const s2 = agg.buildSnapshot();
  assert.equal(s2, s1);
  assert.equal(getChatsCalls, 1);
  assert.equal(agg.getCacheStats().hits, 1);

  // External includeDismissed uses a separate slot
  agg.buildSnapshot({ includeDismissed: true });
  assert.equal(getChatsCalls, 2);

  // markDirty() and external revision bump invalidate immediately
  agg.markDirty();
  agg.buildSnapshot();
  assert.equal(getChatsCalls, 3);
  extRev = 2;
  agg.buildSnapshot();
  assert.equal(getChatsCalls, 4);

  // TTL expiry triggers rebuild
  fakeNow += 1500;
  agg.buildSnapshot();
  assert.equal(getChatsCalls, 5);

  // Mutation via dismiss invalidates immediately
  chats[0].runtimeByMember.m_dev.startedAt = fakeNow - 100;
  chats[0].timeline[1].ts = fakeNow - 10_000;
  agg.markDirty();
  const sWithErr = agg.buildSnapshot();
  assert.equal(sWithErr.counts.member_error, 1);
  assert.equal(agg.dismiss("member_error:c_raw:m_dev", { snoozeMs: 200 }), true);
  assert.equal(agg.buildSnapshot().counts.member_error, 0);
  // Advance past snooze even inside TTL -> resurfaces
  fakeNow += 250;
  assert.equal(agg.buildSnapshot().counts.member_error, 1);
});

test("ResourceGC cleans chat dirs safely, prunes orphans, removes owned files only, and enforces screenshot quotas", async () => {
  const rootDir = makeTempDir("wb-rgc-");
  const resourcesDir = path.join(rootDir, "state", "resources");
  const activeDir = path.join(resourcesDir, "chat_active");
  const orphanDir = path.join(resourcesDir, "chat_orphan");
  const symlinkTarget = path.join(rootDir, "outside_secret");
  fs.mkdirSync(activeDir, { recursive: true });
  fs.mkdirSync(orphanDir, { recursive: true });
  fs.mkdirSync(symlinkTarget, { recursive: true });
  fs.writeFileSync(path.join(activeDir, "keep.txt"), "keep");
  fs.writeFileSync(path.join(orphanDir, "old.bin"), Buffer.alloc(4096, 1));
  fs.writeFileSync(path.join(symlinkTarget, "secret.txt"), "do-not-delete");
  fs.symlinkSync(symlinkTarget, path.join(resourcesDir, "chat_symlink"));

  try {
    // Reject traversal and symlinks
    const badTrav = await cleanupChatResourcesDir(resourcesDir, "../outside_secret");
    assert.equal(badTrav.ok, false);
    const badSym = await cleanupChatResourcesDir(resourcesDir, "chat_symlink");
    assert.equal(badSym.ok, false);
    assert.equal(fs.existsSync(path.join(symlinkTarget, "secret.txt")), true);

    // Dry run reports orphan without deleting
    const dry = await pruneOrphanResourceDirs(resourcesDir, ["chat_active"], { dryRun: true });
    assert.equal(dry.ok, true);
    assert.deepEqual(dry.orphaned.map((o) => o.chatId), ["chat_orphan"]);
    assert.equal(dry.removed.length, 0);
    assert.equal(fs.existsSync(orphanDir), true);

    // Real prune removes orphan, keeps active, skips symlink
    const pruned = await pruneOrphanResourceDirs(resourcesDir, new Set(["chat_active"]), { dryRun: false });
    assert.equal(pruned.ok, true);
    assert.deepEqual(pruned.removed, ["chat_orphan"]);
    assert.equal(pruned.freedBytes, 4096);
    assert.equal(fs.existsSync(orphanDir), false);
    assert.equal(fs.existsSync(activeDir), true);
    assert.ok(pruned.skipped.includes("chat_symlink"));
    assert.equal(fs.existsSync(path.join(symlinkTarget, "secret.txt")), true);

    // Direct ResourceManager integration: removeChatResource deletes owned file, leaves workspace file alone
    const rm = new ResourceManager({ rootDir, logger: { log() {}, warn() {}, error() {} } });
    const extDoc = path.join(rootDir, "README.md");
    fs.writeFileSync(extDoc, "# Workspace Doc");
    const chat = { id: "chat_active", defaultCwd: rootDir, members: [], timeline: [], resources: [] };
    const docRes = rm.registerExplicitResource(chat, { kind: "doc", title: "README", path: extDoc }, { source: "manual" });
    const evRes = rm.saveEvidenceFile(chat, { name: "note.png", buffer: Buffer.from("img-data"), title: "manual img" });
    assert.equal(fs.existsSync(evRes.path), true);
    assert.equal(rm.removeChatResource(chat, evRes.id), true);
    assert.equal(fs.existsSync(evRes.path), false);
    assert.equal(rm.removeChatResource(chat, docRes.id), true);
    assert.equal(fs.existsSync(extDoc), true);

    // Auto screenshot quota: pinned/manual preserved; sync & async saveEvidenceFile evict beyond 20
    const pinnedRes = rm.saveEvidenceFile(chat, {
      name: "browser_screenshot_pinned.png",
      buffer: Buffer.alloc(1024, 9),
      title: "pinned shot",
    });
    pinnedRes.pinned = true;
    const baseTime = Date.now() / 1000 - 100;
    for (let i = 0; i < 23; i++) {
      const saved = i < 20
        ? rm.saveEvidenceFile(chat, { name: `browser_screenshot_${i}.png`, buffer: Buffer.alloc(2048, i) })
        : await rm.saveEvidenceFileAsync(chat, { name: `browser_screenshot_${i}.png`, buffer: Buffer.alloc(2048, i) });
      fs.utimesSync(saved.path, baseTime + i, baseTime + i);
    }
    const autoAfter = fs.readdirSync(activeDir).filter((f) => /^browser_screenshot_.*\.png$/.test(f));
    assert.ok(autoAfter.includes(pinnedRes.meta.fileName), "pinned screenshot must never be evicted");
    assert.equal(autoAfter.length, 21, `expected 1 pinned + 20 auto screenshots, got ${autoAfter.length}`);
    assert.equal(chat.resources.filter((r) => r.meta?.autoScreenshot && !r.pinned).length, 20);

    // Byte quota check via async pruneAutoScreenshots
    const bytePrune = await pruneAutoScreenshots(resourcesDir, "chat_active", chat.resources, {
      maxCount: 20,
      maxBytes: 10240,
      mutateResources: true,
    });
    assert.equal(bytePrune.ok, true);
    assert.equal(bytePrune.keptCount, 5);
    assert.equal(bytePrune.keptBytes, 10240);
    assert.equal(fs.existsSync(pinnedRes.path), true);

    // Sync dryRun check
    const syncDry = pruneAutoScreenshotsSync(resourcesDir, "chat_active", chat.resources, { maxCount: 2, maxBytes: 10240, dryRun: true });
    assert.equal(syncDry.evicted.length, 3);
    assert.equal(fs.readdirSync(activeDir).filter((f) => /^browser_screenshot_.*\.png$/.test(f)).length, 6);

    // cleanupChatResourcesDir removes remaining chat dir
    const cleaned = await rm.cleanupChatResourcesDir("chat_active");
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.removed, true);
    assert.equal(fs.existsSync(activeDir), false);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
