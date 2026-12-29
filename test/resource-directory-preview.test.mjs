import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { createAdminServer } from "../src/admin-server.mjs";
import { ResourceManager } from "../src/resource-manager.mjs";
import {
  DIR_PREVIEW_MAX_ENTRIES,
  buildDirectoryPreviewPayload,
  isDirectoryResourceHint,
  resolveDirectoryResourceTitle,
  safeIsDirectory,
  shouldNormalizePersistedDirectory,
} from "../src/resource-directory-helper.mjs";

const CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("resource-directory-helper handles safeIsDirectory, hints, titles, legacy eligibility, and 500-entry truncation", () => {
  const rootDir = makeTempDir("wb-dir-helper-");
  const dir = path.join(rootDir, "sample");
  const link = path.join(rootDir, "sample-link");
  const broken = path.join(rootDir, "broken-link");
  const file = path.join(rootDir, "a.txt");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, "hi", "utf8");
  fs.symlinkSync(dir, link);
  fs.symlinkSync(path.join(rootDir, "missing"), broken);

  try {
    assert.equal(safeIsDirectory(dir), true);
    assert.equal(safeIsDirectory(link), true);
    assert.equal(safeIsDirectory(broken), false);
    assert.equal(safeIsDirectory(file), false);
    assert.equal(safeIsDirectory(""), false);
    assert.equal(isDirectoryResourceHint({ kind: "dir" }), true);
    assert.equal(isDirectoryResourceHint({ subtype: "folder" }), true);
    assert.equal(isDirectoryResourceHint({ mimeType: "inode/directory" }), true);
    assert.equal(isDirectoryResourceHint({ kind: "doc", subtype: "markdown" }), false);
    assert.equal(resolveDirectoryResourceTitle("", "/tmp/foo/"), "foo");
    assert.equal(resolveDirectoryResourceTitle("", "/"), "/");
    assert.equal(resolveDirectoryResourceTitle("Custom", "/tmp/foo"), "Custom");
    assert.equal(shouldNormalizePersistedDirectory({ kind: "doc", path: dir }), true);
    assert.equal(shouldNormalizePersistedDirectory({ kind: "test", path: dir }), false);
    assert.equal(shouldNormalizePersistedDirectory({ kind: "doc", path: dir, url: "https://example.com" }), false);

    const manyEntries = [
      ...Array.from({ length: 5 }, (_, i) => ({ name: `dir_${i}`, type: "dir", relPath: `dir_${i}`, path: `/x/dir_${i}` })),
      ...Array.from({ length: 500 }, (_, i) => ({ name: `f_${i}.txt`, type: "file", relPath: `f_${i}.txt`, path: `/x/f_${i}.txt` })),
    ];
    const payload = buildDirectoryPreviewPayload(dir, { mtimeMs: 123 }, { entries: manyEntries }, false);
    assert.equal(payload.kind, "directory");
    assert.equal(payload.mimeType, "inode/directory");
    assert.equal(payload.rawUrl, "");
    assert.equal(payload.entries.length, DIR_PREVIEW_MAX_ENTRIES);
    assert.equal(payload.totalEntries, 505);
    assert.equal(payload.dirCount, 5);
    assert.equal(payload.fileCount, 500);
    assert.equal(payload.truncated, true);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("ResourceManager directory preview covers in-workspace, out-of-workspace, empty, hidden, and >500 truncation", () => {
  const rootDir = makeTempDir("wb-dir-rm-");
  const ws = path.join(rootDir, "ws");
  const insideEmpty = path.join(ws, "empty");
  const outsideLarge = path.join(rootDir, "outside-large");
  fs.mkdirSync(insideEmpty, { recursive: true });
  fs.mkdirSync(outsideLarge, { recursive: true });
  for (let i = 0; i < 504; i++) {
    fs.writeFileSync(path.join(outsideLarge, `item-${String(i).padStart(3, "0")}.txt`), "x", "utf8");
  }
  fs.mkdirSync(path.join(outsideLarge, "sub-a"));
  fs.writeFileSync(path.join(outsideLarge, ".hidden-note"), "h", "utf8");

  const rm = new ResourceManager({ rootDir, brainDirs: [], logger: { log() {}, warn() {}, error() {} } });
  const chat = { id: "chat_dir_rm", defaultCwd: ws, members: [], timeline: [], resources: [] };

  try {
    const emptyPreview = rm.readFilePreview(chat, { filePath: insideEmpty });
    assert.equal(emptyPreview.kind, "directory");
    assert.equal(emptyPreview.totalEntries, 0);
    assert.equal(emptyPreview.dirCount, 0);
    assert.equal(emptyPreview.fileCount, 0);
    assert.equal(emptyPreview.truncated, false);
    assert.deepEqual(emptyPreview.entries, []);

    const largePreview = rm.readFilePreview(chat, { filePath: outsideLarge, showHidden: false });
    assert.equal(largePreview.kind, "directory");
    assert.equal(largePreview.showHidden, false);
    assert.equal(largePreview.totalEntries, 505);
    assert.equal(largePreview.dirCount, 1);
    assert.equal(largePreview.fileCount, 504);
    assert.equal(largePreview.entries.length, 500);
    assert.equal(largePreview.truncated, true);

    const largeHidden = rm.readFilePreview(chat, { filePath: outsideLarge, showHidden: true });
    assert.equal(largeHidden.showHidden, true);
    assert.equal(largeHidden.totalEntries, 506);
    assert.ok(largeHidden.entries.some((e) => e.name === ".hidden-note"));
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Directory preview UI E2E: overview, resource center, legacy doc/artifact/evidence dirs, lazy tree, filter, hidden toggle, empty & truncated", async (t) => {
  if (!fs.existsSync(CHROME_PATH)) {
    t.skip(`Google Chrome not found at ${CHROME_PATH}`);
    return;
  }

  const rootDir = makeTempDir("wb-dir-ui-e2e-");
  const ws = path.join(rootDir, "ws");
  const mainDir = path.join(ws, "deliverables");
  const emptyDir = path.join(ws, "empty-dir");
  const outsideDir = path.join(rootDir, "outside-evidence.png");
  const hugeDir = path.join(rootDir, "huge-dir");
  const profileDir = path.join(rootDir, "chrome-profile");

  fs.mkdirSync(path.join(mainDir, "sub-docs"), { recursive: true });
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(hugeDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });

  fs.writeFileSync(path.join(mainDir, "README.txt"), "top level file\n", "utf8");
  fs.writeFileSync(path.join(mainDir, ".env.demo"), "SECRET=1\n", "utf8");
  fs.writeFileSync(path.join(mainDir, "sub-docs", "summary.md"), "# Summary\nDirectory nested preview OK.\n", "utf8");
  fs.writeFileSync(path.join(outsideDir, "frame.txt"), "inside evidence-named directory\n", "utf8");
  for (let i = 0; i < 505; i++) {
    fs.writeFileSync(path.join(hugeDir, `f-${String(i).padStart(3, "0")}.txt`), "1", "utf8");
  }

  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: { allowAllSessions: true, agent: { cwd: ws } },
    chatSessionFactory: () => ({ runTurn: async () => "ok", abort: () => {}, reset: () => {} }),
  });

  let chromeProc = null;
  let cdpWs = null;
  try {
    const { host, port } = await admin.start();
    const base = `http://${host}:${port}`;
    const createData = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Dir Preview Full E2E", defaultCwd: ws, initialRoles: [{ role: "dev", cwd: ws }] }),
      })
    ).json();
    const chatId = createData.chat.id;

    // Register normal dir (doc), empty dir (artifact), huge dir (artifact), and inject legacy unsynced evidence dir
    const addMain = await (
      await fetch(`${base}/api/chats/${chatId}/resources`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "doc", title: "交付目录", path: `${mainDir}/` }),
      })
    ).json();
    assert.equal(addMain.resource.subtype, "dir");

    const addEmpty = await (
      await fetch(`${base}/api/chats/${chatId}/resources`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "artifact", title: "空目录资源", path: emptyDir }),
      })
    ).json();
    const addHuge = await (
      await fetch(`${base}/api/chats/${chatId}/resources`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "artifact", title: "超大目录", path: hugeDir }),
      })
    ).json();

    admin.collabChats.getRawChat(chatId).resources.push(
      {
        id: "res_legacy_nosubtype_doc",
        dedupeKey: `doc:path:${mainDir}:legacy`,
        kind: "doc",
        subtype: "",
        title: "存量无类型文档目录",
        path: mainDir,
        rawUrl: `/api/chats/${chatId}/files/raw?path=${encodeURIComponent(mainDir)}`,
        mimeType: "",
        source: "manual",
      },
      {
        id: "res_legacy_ev_dir",
        dedupeKey: `evidence:path:${outsideDir}`,
        kind: "evidence",
        subtype: "image",
        title: "存量佐证目录",
        path: outsideDir,
        url: `/api/chats/${chatId}/files/raw?path=${encodeURIComponent(outsideDir)}`,
        rawUrl: `/api/chats/${chatId}/files/raw?path=${encodeURIComponent(outsideDir)}`,
        mimeType: "image/png",
        source: "manual",
      },
    );

    const debugPort = 19400 + Math.floor(Math.random() * 400);
    chromeProc = spawn(
      CHROME_PATH,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${profileDir}`,
        "--window-size=1280,820",
        "about:blank",
      ],
      { stdio: "ignore" },
    );

    let targetWsUrl = "";
    for (let i = 0; i < 40; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        const page = list.find((item) => item.type === "page");
        if (page?.webSocketDebuggerUrl) {
          targetWsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(targetWsUrl, "CDP endpoint must come up");

    cdpWs = new WebSocket(targetWsUrl);
    await new Promise((resolve, reject) => {
      cdpWs.addEventListener("open", resolve, { once: true });
      cdpWs.addEventListener("error", reject, { once: true });
    });

    let seq = 1;
    const pending = new Map();
    const exceptions = [];
    const consoleErrors = [];
    const reqUrls = [];
    cdpWs.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || "exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
      } else if (msg.method === "Network.requestWillBeSent") {
        reqUrls.push(msg.params.request.url);
      }
    });

    const cdp = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = seq++;
        pending.set(id, { resolve, reject });
        cdpWs.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async (expression) => {
      const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    };
    const waitForJs = async (expression, label, timeoutMs = 8000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await evalJs(expression)) return;
        await new Promise((r) => setTimeout(r, 120));
      }
      throw new Error(`Timeout waiting for: ${label}`);
    };

    await cdp("Runtime.enable");
    await cdp("Network.enable");
    await cdp("Page.navigate", { url: base });
    await waitForJs(`Boolean(window.AgentWorkbench)`, "workbench boot");
    await evalJs(`(() => {
      const btn = document.querySelector('[data-chat-id="${chatId}"]') || [...document.querySelectorAll('button, .chat-item, [role="button"]')].find(b => b.textContent?.includes('Dir Preview Full E2E'));
      if (btn) btn.click();
    })()`);

    // 1. Trigger sync via Resource Center, verify placeholder + 目录 labels + folder icons
    await evalJs(`window.AgentWorkbench.openTab("${chatId}", { kind: "resources", title: "资源中心" })`);
    await waitForJs(`Boolean(document.querySelector('[data-open-res-card="res_legacy_ev_dir"]'))`, "resources rendered");
    await waitForJs(`document.querySelector('[data-open-res-card="res_legacy_ev_dir"] .wb-res-meta-kind')?.textContent?.trim() === '目录'`, "legacy dir normalized in resource center");
    await evalJs(`document.querySelector('[data-wb-toggle-add-res]').click()`);
    const placeholder = await evalJs(`document.querySelector('[data-wb-add-target]')?.getAttribute('placeholder')`);
    assert.equal(placeholder, "本地文件 / 目录路径 (/Users/...) 或 URL (https://...)");

    // 2. Click main directory resource -> shows interactive directory tree, stats, hidden toggle, filter, lazy expand
    reqUrls.length = 0;
    await evalJs(`document.querySelector('[data-open-res-card="${addMain.resource.id}"]').click()`);
    await waitForJs(`Boolean(document.querySelector('[data-wb-dir-preview]') && document.querySelector('[data-wb-dir-toggle="sub-docs"]'))`, "main dir tree loaded");
    assert.ok(!reqUrls.some((u) => u.includes("/files/raw")), "Directory preview must not request /files/raw");
    const statsText = await evalJs(`document.querySelector('.wb-dir-meta-tag')?.textContent?.trim()`);
    assert.equal(statsText, "1 个目录 · 1 个文件");

    // Expand sub-docs (lazy /files/tree fetch)
    await evalJs(`document.querySelector('[data-wb-dir-toggle="sub-docs"]').click()`);
    await waitForJs(`Boolean(document.querySelector('[data-wb-dir-file*="summary.md"]'))`, "lazy subdir loaded");

    // Filter in-place preserves focus
    await evalJs(`(() => {
      const inp = document.querySelector('[data-wb-dir-filter]');
      inp.focus();
      inp.value = 'summary';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const focusKept = await evalJs(`document.activeElement?.matches?.('[data-wb-dir-filter]') === true`);
    assert.equal(focusKept, true);
    const filteredNames = await evalJs(`[...document.querySelectorAll('[data-wb-dir-list] .wb-tree-name')].map(el => el.textContent.trim())`);
    assert.deepEqual(filteredNames, ["sub-docs", "summary.md"]);

    // Clear filter and toggle hidden files
    await evalJs(`(() => {
      const inp = document.querySelector('[data-wb-dir-filter]');
      inp.value = '';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evalJs(`document.querySelector('[data-wb-dir-hidden]').click()`);
    await waitForJs(`Boolean(document.querySelector('[data-wb-dir-file*=".env.demo"]'))`, "hidden file shown after toggle");

    // Click nested file -> opens markdown file preview tab
    await evalJs(`document.querySelector('[data-wb-dir-toggle="sub-docs"]').click()`);
    await waitForJs(`Boolean(document.querySelector('[data-wb-dir-file*="summary.md"]'))`, "re-expand sub-docs");
    await evalJs(`document.querySelector('[data-wb-dir-file*="summary.md"]').click()`);
    await waitForJs(`document.querySelector('[data-wb-md-prose]')?.textContent?.includes('Directory nested preview OK.')`, "nested file opened");

    // 3. Legacy evidence directory (outside workspace) renders dir tree without broken <img>
    await evalJs(`window.AgentWorkbench.openTab("${chatId}", { kind: "resources", title: "资源中心" })`);
    await waitForJs(`Boolean(document.querySelector('[data-open-res-card="res_legacy_ev_dir"]'))`, "back to resources");
    await evalJs(`document.querySelector('[data-open-res-card="res_legacy_ev_dir"]').click()`);
    await waitForJs(`Boolean(document.querySelector('[data-wb-dir-preview]') && document.querySelector('[data-wb-dir-file*="frame.txt"]'))`, "legacy evidence dir preview");
    assert.equal(await evalJs(`Boolean(document.querySelector('.wb-media-stage img'))`), false);

    // 4. Empty directory displays calm empty state without dashed border
    await evalJs(`window.AgentWorkbench.openTab("${chatId}", { kind: "resources", title: "资源中心" })`);
    await waitForJs(`Boolean(document.querySelector('[data-open-res-card="${addEmpty.resource.id}"]'))`, "resources for empty dir");
    await evalJs(`document.querySelector('[data-open-res-card="${addEmpty.resource.id}"]').click()`);
    await waitForJs(`document.querySelector('[data-wb-dir-preview]')?.textContent?.includes('当前目录为空')`, "empty dir state");
    const emptyBorderStyle = await evalJs(`getComputedStyle(document.querySelector('[data-wb-dir-preview] .wb-empty')).borderStyle`);
    assert.ok(!emptyBorderStyle.includes("dashed"), `Empty state must not use dashed border: ${emptyBorderStyle}`);

    // 5. Huge directory (505 items) shows truncation notice and caps DOM rows at 500
    await evalJs(`window.AgentWorkbench.openTab("${chatId}", { kind: "resources", title: "资源中心" })`);
    await waitForJs(`Boolean(document.querySelector('[data-open-res-card="${addHuge.resource.id}"]'))`, "resources for huge dir");
    await evalJs(`document.querySelector('[data-open-res-card="${addHuge.resource.id}"]').click()`);
    await waitForJs(`document.querySelector('[data-wb-dir-preview]')?.textContent?.includes('仅显示前 500 项（共 505 项）')`, "truncation notice");
    const renderedCount = await evalJs(`document.querySelectorAll('[data-wb-dir-list] .wb-tree-row').length`);
    assert.equal(renderedCount, 500);

    // 6. Legacy unsynced doc directory path via openFile also renders directory tree + folder tab icon
    await evalJs(`window.AgentWorkbench.openFile("${chatId}", ${JSON.stringify(mainDir + "/")})`);
    await waitForJs(`Boolean(document.querySelector('[data-wb-dir-preview]') && document.querySelector('[data-wb-tab].active')?.innerHTML?.includes('M22 19a2 2 0 0 1-2 2H4'))`, "openFile dir tab");

    // 7. Overview sidebar displays 目录 & folder icon
    await evalJs(`window.AgentWorkbench.close("${chatId}")`);
    await waitForJs(`Boolean(document.querySelector('[data-ov-res-section]'))`, "overview visible");
    const ovKinds = await evalJs(`[...document.querySelectorAll('.wb-ov-res-row')].map(el => ({
      title: el.querySelector('.wb-ov-res-title')?.textContent?.trim(),
      kind: el.querySelector('.wb-ov-res-kind')?.textContent?.trim(),
      hasFolder: el.innerHTML.includes('M22 19a2 2 0 0 1-2 2H4'),
    }))`);
    assert.ok(ovKinds.length > 0 && ovKinds.every((r) => r.kind === "目录" && r.hasFolder), `Overview rows mismatch: ${JSON.stringify(ovKinds)}`);

    // 8. P2 regression: out-of-order showHidden toggle on slow network must not let stale response overwrite latest state
    await evalJs(`window.AgentWorkbench.openFile("${chatId}", ${JSON.stringify(mainDir)})`);
    await waitForJs(`Boolean(document.querySelector('[data-wb-dir-hidden]'))`, "dir preview ready for race test");
    await evalJs(`(async () => {
      const origFetch = window.fetch.bind(window);
      const gates = [];
      window.fetch = (url, opts) => {
        const s = String(url);
        if (s.includes('/files/content?') && s.includes(${JSON.stringify(encodeURIComponent(mainDir))})) {
          return new Promise((resolve, reject) => {
            const p = origFetch(url, opts);
            gates.push({ url: s, release: () => p.then(resolve, reject) });
          });
        }
        return origFetch(url, opts);
      };
      try {
        const hiddenBtn = document.querySelector('[data-wb-dir-hidden]');
        hiddenBtn.click(); // req1: toggle hidden (flip from current state)
        await new Promise((r) => setTimeout(r, 40));
        const hiddenBtn2 = document.querySelector('[data-wb-dir-hidden]');
        hiddenBtn2.click(); // req2: toggle back
        await new Promise((r) => setTimeout(r, 40));
        // Resolve req2 FIRST, then stale req1 SECOND
        if (gates.length !== 2) throw new Error('expected 2 pending fetches, got ' + gates.length);
        gates[1].release();
        await new Promise((r) => setTimeout(r, 120));
        gates[0].release();
        await new Promise((r) => setTimeout(r, 150));
      } finally {
        window.fetch = origFetch;
      }
    })()`);
    const raceResult = await evalJs(`(() => {
      const btn = document.querySelector('[data-wb-dir-hidden]');
      const hasSecret = Boolean(document.querySelector('[data-wb-dir-file*=".env.demo"]'));
      return { active: btn?.classList?.contains('active') || false, hasSecret };
    })()`);
    // Initial state of mainDir tab (opened fresh without showHidden) was active=false -> req1=true -> req2=false
    assert.equal(raceResult.active, false, `Stale hidden toggle response overwrote button state: ${JSON.stringify(raceResult)}`);
    assert.equal(raceResult.hasSecret, false, `Stale hidden toggle response overwrote file list: ${JSON.stringify(raceResult)}`);

    // 9. P2 regression: unsynced legacy evidence video-named dir (*.mp4) falls back on <video error> even after stale cache error
    const vidDir = path.join(rootDir, "clips.mp4");
    const vidResId = "res_legacy_vid_dir";
    // Seed a real stale non-probed error in fileCache by opening vidDir before it exists on disk
    await evalJs(`window.AgentWorkbench.openFile("${chatId}", ${JSON.stringify(vidDir)})`);
    await waitForJs(`Boolean(document.querySelector('[data-wb-file-reload]'))`, "stale 404 error cached for vidDir");
    fs.mkdirSync(vidDir, { recursive: true });
    fs.writeFileSync(path.join(vidDir, "take-1.txt"), "clip folder content\n", "utf8");
    admin.collabChats.getRawChat(chatId).resources.push({
      id: vidResId,
      dedupeKey: `evidence:path:${vidDir}`,
      kind: "evidence",
      subtype: "video",
      title: "遗留视频名目录",
      path: vidDir,
      url: `/api/chats/${chatId}/files/raw?path=${encodeURIComponent(vidDir)}`,
      rawUrl: `/api/chats/${chatId}/files/raw?path=${encodeURIComponent(vidDir)}`,
      mimeType: "video/mp4",
      source: "manual",
    });
    // Intercept GET /resources so legacy record stays unsynced (keep same page so stale fileCache error remains!)
    await evalJs(`(() => {
      const origFetch = window.fetch.bind(window);
      window.__origFetchVid = origFetch;
      window.fetch = (url, opts) => {
        if (String(url).includes('/api/chats/${chatId}/resources') && (!opts || !opts.method || opts.method === 'GET')) {
          return origFetch(url, opts).then(async (resp) => {
            const data = await resp.json();
            if (Array.isArray(data.resources)) {
              data.resources = data.resources.map((r) =>
                r.id === '${vidResId}'
                  ? { ...r, subtype: 'video', mimeType: 'video/mp4', url: '/api/chats/${chatId}/files/raw?path=${encodeURIComponent(vidDir)}' }
                  : r
              );
            }
            return new Response(JSON.stringify(data), { status: resp.status, headers: { 'Content-Type': 'application/json' } });
          });
        }
        return origFetch(url, opts);
      };
    })()`);
    await evalJs(`window.AgentWorkbench.openTab("${chatId}", { kind: "resources", title: "资源中心" })`);
    await evalJs(`document.querySelector('[data-wb-res-refresh]')?.click()`);
    await waitForJs(`Boolean(document.querySelector('[data-open-res-card="${vidResId}"]'))`, "unsynced video dir card visible");
    await evalJs(`document.querySelector('[data-open-res-card="${vidResId}"]').click()`);
    await waitForJs(`Boolean(document.querySelector('[data-wb-dir-preview]') && document.querySelector('[data-wb-dir-file*="take-1.txt"]'))`, "video evidence dir fallback rendered tree");
    assert.equal(await evalJs(`Boolean(document.querySelector('video[data-preview-video]'))`), false);
    await evalJs(`if (window.__origFetchVid) window.fetch = window.__origFetchVid;`);

    assert.equal(exceptions.length, 0, `Uncaught exceptions: ${exceptions.join("; ")}`);
    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join("; ")}`);
  } finally {
    try { cdpWs?.close(); } catch {}
    if (chromeProc && chromeProc.exitCode === null) {
      const exited = new Promise((resolve) => chromeProc.once("exit", resolve));
      try { chromeProc.kill("SIGTERM"); } catch {}
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
      if (chromeProc.exitCode === null) {
        try { chromeProc.kill("SIGKILL"); } catch {}
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    await admin.stop().catch(() => {});
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
