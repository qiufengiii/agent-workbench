import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WORKBENCH_JS_PATH = path.join(ROOT, "src", "ui", "workbench.js");
const WORKBENCH_CSS_PATH = path.join(ROOT, "src", "ui", "workbench.css");

function createMockClassList() {
  const set = new Set();
  return {
    add(...names) { for (const n of names) if (n) set.add(n); },
    remove(...names) { for (const n of names) set.delete(n); },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains(name) { return set.has(name); },
    toArray() { return [...set]; },
  };
}

function createMockEl(tag = "div") {
  const attrs = new Map();
  const children = [];
  const el = {
    tagName: tag.toUpperCase(),
    id: "",
    innerHTML: "",
    textContent: "",
    dataset: {},
    classList: createMockClassList(),
    style: { setProperty() {}, getPropertyValue: () => "" },
    children,
    parentNode: null,
    get firstElementChild() { return children[0] || (el.innerHTML.trim() ? { tagName: "DIV" } : null); },
    setAttribute(k, v) { attrs.set(String(k), String(v ?? "")); if (k === "id") el.id = String(v ?? ""); },
    getAttribute(k) { return attrs.has(String(k)) ? attrs.get(String(k)) : null; },
    hasAttribute(k) { return attrs.has(String(k)); },
    appendChild(c) { c.parentNode = el; children.push(c); return c; },
    removeChild(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); return c; },
    remove() { if (el.parentNode) el.parentNode.removeChild(el); },
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      if (sel === ".tb-wb-badge") return children.find((c) => c.classList.contains("tb-wb-badge")) || null;
      return null;
    },
    querySelectorAll() { return []; },
    closest() { return null; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 600, right: 400, bottom: 600 }),
  };
  return el;
}

function createWorkbenchHarness({ chats = [], activeChatId = "chat_1", onApi = null, initialBadgeText = "" } = {}) {
  const code = fs.readFileSync(WORKBENCH_JS_PATH, "utf8");
  const storage = new Map();
  const apiCalls = [];
  const overviewHost = createMockEl("div");
  overviewHost.setAttribute("data-wb-overview-host", "");
  const workbenchPane = createMockEl("aside");
  workbenchPane.id = "workbenchPane";
  workbenchPane.classList.add("hidden");
  const toggleBtn = createMockEl("button");
  toggleBtn.setAttribute("data-toggle-workbench", "");
  if (initialBadgeText) {
    const badge = createMockEl("span");
    badge.classList.add("tb-wb-badge");
    badge.textContent = String(initialBadgeText);
    toggleBtn.appendChild(badge);
    toggleBtn.setAttribute("aria-label", `工作台 (${initialBadgeText})`);
  }

  const doc = {
    body: createMockEl("body"),
    documentElement: createMockEl("html"),
    createElement: (tag) => createMockEl(tag),
    getElementById: (id) => (id === "workbenchPane" ? workbenchPane : null),
    querySelector: (sel) => (sel.includes("data-wb-overview-host") ? overviewHost : null),
    querySelectorAll: (sel) => (sel === "[data-toggle-workbench]" ? [toggleBtn] : []),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { origin: "http://127.0.0.1:18766", hostname: "127.0.0.1", href: "http://127.0.0.1:18766/" },
    addEventListener() {},
    removeEventListener() {},
  };
  win.window = win;

  const sandbox = {
    window: win,
    location: win.location,
    document: doc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    CSS: { escape: (s) => String(s) },
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: WORKBENCH_JS_PATH });

  const bridge = {
    state: {
      activeView: activeChatId ? { kind: "chat", id: activeChatId } : null,
      splitView: false,
      chats,
    },
    esc: (s) => String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[m]),
    fmtTime: () => "12:00:00",
    fmtShortAgo: () => "刚刚",
    shortDirLabel: (p) => String(p || "").split("/").pop() || String(p || ""),
    showToast() {},
    closeSplitViewForWorkbench() { bridge.state.splitView = false; },
    getDraftAttachments: () => [],
    setDraftAttachments() {},
    refreshChatComposerAttachments() {},
    insertTextIntoChatComposer() {},
    async api(url, opts) {
      apiCalls.push({ url, opts });
      if (typeof onApi === "function") return onApi(url, opts);
      if (/\/resources$/.test(url)) return { resources: [] };
      if (/\/preview-servers/.test(url)) return { servers: [] };
      if (/\/workspaces/.test(url)) return { workspaces: [] };
      return {};
    },
  };
  win.AgentWorkbench.init(bridge);
  return { win, wb: win.AgentWorkbench, bridge, apiCalls, overviewHost, toggleBtn };
}

test("syncChatResourcesToState, onWorkspaceRendered, and onChatUpdated protect cached resources and allow real clears", async () => {
  const initialRes = [
    { id: "r1", kind: "doc", title: "设计方案", path: "/ws/design.md", source: "agent", tier: "primary", updatedAt: 100 },
  ];
  const chat = {
    id: "chat_1",
    title: "对话 1",
    _summary: false,
    resources: initialRes,
    resourceSummary: { total: 1, primaryTotal: 1 },
    previewServers: [],
    members: [],
  };
  const h = createWorkbenchHarness({ chats: [chat], activeChatId: "chat_1" });
  const cs = h.wb._automation.getOrCreateChatState("chat_1");
  cs.resourcesList = [...initialRes];
  cs.resourcesLoaded = true;

  // 1. Missing resources field -> no overwrite
  assert.equal(h.wb._test.syncChatResourcesToState(cs, { id: "chat_1", _summary: true, resourceSummary: { total: 1, primaryTotal: 1 } }), false);
  assert.equal(cs.resourcesList.length, 1);

  // 2. Summary with empty resources: [] -> no overwrite
  h.bridge.state.chats[0] = { ...chat, _summary: true, resources: [], resourceSummary: { total: 1, primaryTotal: 1 } };
  h.wb.onWorkspaceRendered({ kind: "chat", id: "chat_1" });
  assert.equal(cs.resourcesList.length, 1);
  h.wb.onChatUpdated({ ...chat, _summary: true, resources: [] });
  assert.equal(cs.resourcesList.length, 1);

  // 3. Summary with non-empty resources does not clobber already-populated cache
  assert.equal(h.wb._test.syncChatResourcesToState(cs, { id: "chat_1", _summary: true, resources: [{ id: "r_partial" }] }), false);
  assert.equal(cs.resourcesList[0].id, "r1");

  // 4. Non-summary pseudo-empty resources: [] contradicting resourceSummary.total > 0 -> no overwrite
  h.wb.onChatUpdated({ ...chat, _summary: false, resources: [], resourceSummary: { total: 2, primaryTotal: 1 } });
  assert.equal(cs.resourcesList.length, 1);

  // 5. Real deletion (non-summary, resources: [], resourceSummary.total === 0) -> clears to []
  h.wb.onChatUpdated({ ...chat, _summary: false, resources: [], resourceSummary: { total: 0, primaryTotal: 0 } });
  assert.deepEqual([...cs.resourcesList], []);

  // 6. Real deletion without resourceSummary on non-summary chat via onWorkspaceRendered -> clears to []
  cs.resourcesList = [...initialRes];
  h.bridge.state.chats[0] = { ...chat, _summary: false, resources: [], resourceSummary: undefined };
  h.wb.onWorkspaceRendered({ kind: "chat", id: "chat_1" });
  assert.deepEqual([...cs.resourcesList], []);
});

test("missing resources auto-heal triggers fetch once per cooldown and caps repeated empty responses", async () => {
  let resourceFetches = 0;
  const chat = {
    id: "chat_heal",
    title: "自愈对话",
    _summary: true,
    resourceSummary: { total: 3, primaryTotal: 2 },
    previewServers: [],
    members: [],
  };
  const h = createWorkbenchHarness({
    chats: [chat],
    activeChatId: "chat_heal",
    onApi: async (url) => {
      if (url.endsWith("/resources")) {
        resourceFetches++;
        return { resources: resourceFetches === 1 ? [] : [{ id: "r_healed", kind: "doc", title: "已补齐", tier: "primary" }] };
      }
      if (url.includes("/preview-servers")) return { servers: [] };
      if (url.includes("/workspaces")) return { workspaces: [] };
      return {};
    },
  });

  // First update triggers heal fetch
  h.wb.onChatUpdated(chat);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resourceFetches, 1);

  // Immediate repeat update is throttled by cooldown
  h.wb.onChatUpdated(chat);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resourceFetches, 1);

  // Force past cooldown: second empty-history attempt runs and heals
  const cs = h.wb._automation.getChatState("chat_heal");
  cs._resourcesHealLastAt = Date.now() - 20000;
  h.wb.onChatUpdated(chat);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resourceFetches, 2);
  assert.equal(cs.resourcesList[0].id, "r_healed");
  assert.equal(cs._resourcesHealAttempts, 0);

  // Verify hard cap of 2 consecutive attempts for unchanged summary signature
  cs.resourcesList = null;
  cs._resourcesHealAttempts = 2;
  cs._resourcesHealLastAt = Date.now() - 60000;
  assert.equal(h.wb._test.maybeHealMissingResources(cs, chat), false);
});

test("getPrimaryResourceCount falls back to resourceSummary.primaryTotal only when raw list is empty", () => {
  const h = createWorkbenchHarness({ chats: [], activeChatId: "" });
  assert.equal(
    h.wb.getPrimaryResourceCount({ id: "c_sum", _summary: true, resourceSummary: { total: 5, primaryTotal: 3 } }),
    3,
  );
  assert.equal(
    h.wb.getPrimaryResourceCount({ id: "c_empty", _summary: true, resources: [], resourceSummary: { total: 2, primaryTotal: 2 } }),
    2,
  );
  assert.equal(
    h.wb.getPrimaryResourceCount({
      id: "c_full",
      resources: [{ id: "r1", kind: "doc", path: "/ws/a.md", source: "auto", tier: "primary" }],
      resourceSummary: { total: 1, primaryTotal: 9 },
    }),
    1,
  );
});

test("isNoisyAutoResourceClient, getResourceTier, and isOverviewWorthyResource align with explicitFileLink and artifact dirs", () => {
  const h = createWorkbenchHarness();
  const { isNoisyAutoResourceClient, getResourceTier, isOverviewWorthyResource } = h.wb._test;

  const explicitScratchPng = {
    id: "r_shot",
    kind: "evidence",
    path: "/Users/me/.gemini/brain/abc/scratch/verify.png",
    source: "auto",
    tier: "primary",
    meta: { explicitFileLink: true },
  };
  const explicitManifestJson = {
    id: "r_json",
    kind: "doc",
    path: "/ws/out/assets-manifest.json",
    source: "auto",
    tier: "primary",
    meta: { explicitFileLink: true },
  };
  const autoScratchPng = { ...explicitScratchPng, id: "r_auto_shot", meta: {} };
  const autoManifestJson = { ...explicitManifestJson, id: "r_auto_json", meta: {} };

  assert.equal(isNoisyAutoResourceClient(explicitScratchPng), false);
  assert.equal(isNoisyAutoResourceClient(explicitManifestJson), false);
  assert.equal(isNoisyAutoResourceClient(autoScratchPng), true);
  assert.equal(isNoisyAutoResourceClient(autoManifestJson), true);

  // Hard noise paths and noisy temp/log extensions remain blocked even for explicitFileLink
  for (const badPath of [
    "/ws/node_modules/pkg/assets-manifest.json",
    "/ws/.git/hooks/a.png",
    "/ws/.system_generated/logs/out.png",
    "/ws/.cache/assets-manifest.json",
    "/ws/.dev-runtime/state/out.png",
    "/ws/out/foo.metadata.json",
    "/ws/out/run.log",
    "/ws/out/tmp.tmp",
  ]) {
    assert.equal(
      isNoisyAutoResourceClient({ id: badPath, kind: "doc", path: badPath, source: "auto", meta: { explicitFileLink: true } }),
      true,
      `Expected hard-noise path to remain filtered: ${badPath}`,
    );
  }

  // Tier and overview-worthiness
  const dirArtifact = {
    id: "r_dir",
    kind: "artifact",
    subtype: "dir",
    mimeType: "inode/directory",
    path: "/ws/dist",
    source: "auto",
    tier: "primary",
  };
  const primaryArtifact = { id: "r_art", kind: "artifact", path: "/ws/app.zip", source: "auto", tier: "primary" };
  const secondaryArtifact = { id: "r_art_sec", kind: "artifact", path: "/ws/tmp.o", source: "auto", tier: "secondary" };
  const explicitUntiered = { id: "r_exp", kind: "artifact", path: "/ws/out.html", source: "auto", meta: { explicitFileLink: true } };

  assert.equal(getResourceTier(explicitUntiered), "primary");
  assert.equal(isOverviewWorthyResource(explicitUntiered), true);
  assert.equal(getResourceTier(dirArtifact), "primary");
  assert.equal(isOverviewWorthyResource(dirArtifact), true);
  assert.equal(getResourceTier(primaryArtifact), "primary");
  assert.equal(isOverviewWorthyResource(primaryArtifact), true);
  assert.equal(isOverviewWorthyResource(explicitScratchPng), true);
  assert.equal(isOverviewWorthyResource(explicitManifestJson), true);
  assert.equal(getResourceTier(secondaryArtifact), "secondary");
  assert.equal(isOverviewWorthyResource(secondaryArtifact), false);
});

test("pickCompactRecentResources guarantees category diversity, keeps pinned first, and renderOverviewInto shows 6 rows with memberLabel", () => {
  const resources = [
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `shot_${i}`,
      kind: "evidence",
      title: `截图 ${i}`,
      path: `/ws/shot_${i}.png`,
      source: "auto",
      tier: "primary",
      memberLabel: "qa-playtest",
      updatedAt: 2000 + i * 10,
    })),
    {
      id: "doc_1",
      kind: "doc",
      title: "验收报告",
      path: "/ws/report.md",
      source: "auto",
      tier: "primary",
      memberLabel: "dev-core",
      updatedAt: 1500,
    },
    {
      id: "dir_1",
      kind: "artifact",
      subtype: "dir",
      mimeType: "inode/directory",
      title: "产物目录",
      path: "/ws/dist",
      source: "auto",
      tier: "primary",
      memberLabel: "dev-build",
      updatedAt: 1400,
    },
    {
      id: "prev_1",
      kind: "browser",
      subtype: "preview_url",
      title: "预览站点",
      url: "https://demo.localhost/",
      source: "auto",
      tier: "primary",
      updatedAt: 1300,
    },
  ];

  const chat = { id: "chat_ov", title: "概览测试", resources, previewServers: [], members: [] };
  const h = createWorkbenchHarness({ chats: [chat], activeChatId: "chat_ov" });

  const { picked } = h.wb._test.pickCompactRecentResources(resources, 6);
  const pickedIds = picked.map((x) => x.res.id);
  assert.equal(pickedIds.length, 6);
  assert.ok(pickedIds.includes("shot_5"), "newest screenshot included");
  assert.ok(pickedIds.includes("shot_4"), "backfilled screenshot included");
  assert.ok(pickedIds.includes("shot_3"), "backfilled screenshot included");
  assert.ok(pickedIds.includes("doc_1"), "doc bucket guaranteed");
  assert.ok(pickedIds.includes("dir_1"), "artifact/dir bucket guaranteed");
  assert.ok(pickedIds.includes("prev_1"), "preview bucket guaranteed");
  assert.deepEqual([...pickedIds], ["shot_5", "shot_4", "shot_3", "doc_1", "dir_1", "prev_1"]);

  // Pinned resource takes priority over unpinned newer entries
  const withPinned = [
    ...resources,
    { id: "pinned_doc", kind: "doc", title: "置顶规范", path: "/ws/pinned.md", source: "manual", tier: "primary", pinned: true, updatedAt: 100 },
  ];
  const pinnedPick = h.wb._test.pickCompactRecentResources(withPinned, 6).picked.map((x) => x.res.id);
  assert.equal(pinnedPick[0], "pinned_doc");
  assert.equal(pinnedPick.length, 6);

  // renderOverviewInto renders 6 rows with neutral memberLabel
  h.wb._test.renderOverviewInto(chat, h.overviewHost, { force: true });
  const html = h.overviewHost.innerHTML;
  const rowMatches = html.match(/class="wb-ov-res-row/g) || [];
  assert.equal(rowMatches.length, 6);
  assert.ok(html.includes('class="wb-ov-res-author">qa-playtest</span>'));
  assert.ok(html.includes('class="wb-ov-res-author">dev-core</span>'));
  assert.ok(html.includes('class="wb-ov-res-author">dev-build</span>'));
  assert.ok(html.includes("全部 9"));

  // Check CSS adheres to Calm Monochrome with legible light/dark contrast tokens
  const css = fs.readFileSync(WORKBENCH_CSS_PATH, "utf8");
  const authorRule = css.match(/\.wb-ov-res-author\s*\{[^}]*\}/)?.[0] || "";
  assert.ok(authorRule.includes("color: var(--ov-author)"), "author label must use neutral --ov-author token");
  assert.doesNotMatch(authorRule, /opacity:\s*0\.72/, "author label must not keep overly dim opacity");
  assert.ok(authorRule.includes("text-overflow: ellipsis"), "author label must truncate cleanly");
  assert.doesNotMatch(authorRule, /background|border-left|border-color/);

  const hexLum = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const contrast = (a, b) => {
    const [hi, lo] = [hexLum(a), hexLum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const lightAuthor = css.match(/\.wb-overview-card\s*\{[^}]*--ov-author:\s*(#[0-9a-fA-F]{6})/)?.[1] || "";
  const darkAuthor = css.match(/html\.dark\s+\.wb-overview-card\s*\{[^}]*--ov-author:\s*(#[0-9a-fA-F]{6})/)?.[1] || "";
  assert.ok(lightAuthor && contrast(lightAuthor, "#ffffff") >= 4.2, `light --ov-author (${lightAuthor}) must have >=4.2:1 contrast`);
  assert.ok(darkAuthor && contrast(darkAuthor, "#282828") >= 4.5, `dark --ov-author (${darkAuthor}) must have >=4.5:1 contrast`);
  assert.ok(contrast(darkAuthor, "#2f2f2f") >= 4.5, `dark --ov-author (${darkAuthor}) must stay >=4.5:1 on hover surface`);
});

test("loadResourcesAndServers and onResourceUpdatedEvent sync topbar workbench badge immediately without switching chats", async () => {
  const fullResources = Array.from({ length: 5 }, (_, i) => ({
    id: `res_${i}`,
    kind: "doc",
    title: `交付文档 ${i}`,
    path: `/ws/doc-${i}.md`,
    source: "agent",
    tier: "primary",
    updatedAt: 500 + i,
  }));
  const chat = {
    id: "chat_badge",
    title: "角标同步对话",
    _summary: true,
    resourceSummary: { total: 5, primaryTotal: 5 },
    previewServers: [],
    members: [],
  };
  const h = createWorkbenchHarness({
    chats: [chat],
    activeChatId: "chat_badge",
    initialBadgeText: "41",
    onApi: async (url) => {
      if (url.endsWith("/resources")) return { resources: fullResources };
      if (url.includes("/preview-servers")) return { servers: [] };
      if (url.includes("/workspaces")) return { workspaces: [] };
      return {};
    },
  });

  // Trigger auto-heal -> loadResourcesAndServers() populates fullResources and refreshes stale badge 41 -> 5
  h.wb.onChatUpdated(chat);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.toggleBtn.querySelector(".tb-wb-badge")?.textContent, "5");
  assert.equal(h.toggleBtn.getAttribute("aria-label"), "工作台 (5)");

  // Resource list shrinks via onResourceUpdatedEvent -> badge updates to 1
  h.wb.onResourceUpdatedEvent({ chatId: "chat_badge", resources: [fullResources[0]] });
  assert.equal(h.toggleBtn.querySelector(".tb-wb-badge")?.textContent, "1");
  assert.equal(h.toggleBtn.getAttribute("aria-label"), "工作台 (1)");

  // Removing last resource removes badge element cleanly
  h.wb.onResourceUpdatedEvent({ chatId: "chat_badge", resources: [] });
  assert.equal(h.toggleBtn.querySelector(".tb-wb-badge"), null);
  assert.equal(h.toggleBtn.getAttribute("aria-label"), "工作台");

  // Guard: splitView leaves topbar badge alone
  h.bridge.state.splitView = true;
  h.wb.onResourceUpdatedEvent({ chatId: "chat_badge", resources: fullResources });
  assert.equal(h.toggleBtn.querySelector(".tb-wb-badge"), null);
});
