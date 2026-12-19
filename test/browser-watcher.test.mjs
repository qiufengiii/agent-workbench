import { describe, it } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

import {
  DEFAULT_WATCH_POLL_MS,
  MIN_WATCH_POLL_MS,
  MAX_WATCH_POLL_MS,
  DEFAULT_WATCH_TIMEOUT_MS,
  MIN_WATCH_TIMEOUT_MS,
  MAX_WATCH_TIMEOUT_MS,
  normalizeWatchCondition,
  buildWatchProbeExpression,
  evaluateWatchCondition,
  formatWatchTriggerPrompt,
  formatActiveWatchesPromptBlock,
  BrowserWatcherManager,
} from "../src/browser-watcher.mjs";

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

async function advanceTime(t, ms) {
  t.mock.timers.tick(ms);
  await flushMicrotasks(12);
}

function createSilentLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

function createMockBridge({
  activeBackgroundTabId = "bg-1",
  summary = null,
  dispatchImpl = null,
} = {}) {
  const calls = [];
  let currentSummary = summary || {
    url: "https://sso.example.com/login",
    title: "SSO Login",
    loading: false,
    foregroundNavState: {
      url: "https://fg.example.com/start",
      title: "Foreground Start",
      loading: false,
    },
    backgroundNavState: {
      url: "https://sso.example.com/login",
      title: "SSO Login",
      loading: false,
    },
    activeBackgroundTabId,
    backgroundTabs: [
      {
        tabId: activeBackgroundTabId,
        url: "https://sso.example.com/login",
        title: "SSO Login",
        loading: false,
        active: true,
      },
    ],
  };

  const bridge = {
    calls,
    setSummary(next) {
      currentSummary = next;
    },
    getBackgroundTabs() {
      return {
        activeBackgroundTabId: currentSummary.activeBackgroundTabId || "",
        tabs: currentSummary.backgroundTabs || [],
      };
    },
    getSummary() {
      return currentSummary;
    },
    async dispatchCommand(chatId, opts) {
      calls.push({ chatId, opts });
      if (typeof dispatchImpl === "function") {
        return dispatchImpl(chatId, opts, calls.length);
      }
      return {
        value: {
          url: currentSummary.backgroundNavState?.url || "",
          title: currentSummary.backgroundNavState?.title || "",
          readyState: "complete",
          selectorVisibleMap: {},
          textMatchMap: {},
          jsResult: null,
          jsError: "",
          textPreview: "",
        },
      };
    },
  };

  return bridge;
}

describe("browser-watcher constants and normalizeWatchCondition", () => {
  it("exports required timing constants", () => {
    assert.equal(DEFAULT_WATCH_POLL_MS, 1200);
    assert.equal(MIN_WATCH_POLL_MS, 500);
    assert.equal(MAX_WATCH_POLL_MS, 10000);
    assert.equal(DEFAULT_WATCH_TIMEOUT_MS, 600000);
    assert.equal(MIN_WATCH_TIMEOUT_MS, 10000);
    assert.equal(MAX_WATCH_TIMEOUT_MS, 1800000);
  });

  it("falls back to { urlChanged: true } when empty or invalid without throwing", () => {
    assert.deepEqual(normalizeWatchCondition(), { urlChanged: true });
    assert.deepEqual(normalizeWatchCondition(null), { urlChanged: true });
    assert.deepEqual(normalizeWatchCondition({}), { urlChanged: true });
    assert.deepEqual(normalizeWatchCondition({ until: {} }), { urlChanged: true });
    assert.deepEqual(normalizeWatchCondition({ selector: ["", "   "], text: [] }), { urlChanged: true });
  });

  it("merges nested until and top-level shorthands with deduplication", () => {
    const cond = normalizeWatchCondition({
      until: {
        urlChanged: true,
        urlContains: ["/home", " /home ", "/dashboard"],
        selector: ".avatar",
        textGone: ["请扫码登录", ""],
      },
      urlContains: ["/dashboard", "/workspace"],
      urlNotContains: "/login",
      urlMatches: "^https://app\\.example\\.com/",
      titleChanged: true,
      titleContains: ["工作台", "工作台"],
      selector: [".avatar", "#app-main"],
      selectorGone: ".qr-modal",
      text: "欢迎回来",
      js: "Boolean(window.__USER__)",
    });

    assert.deepEqual(cond, {
      urlChanged: true,
      urlContains: ["/home", "/dashboard", "/workspace"],
      urlNotContains: ["/login"],
      urlMatches: "^https://app\\.example\\.com/",
      titleChanged: true,
      titleContains: ["工作台"],
      selector: [".avatar", "#app-main"],
      selectorGone: [".qr-modal"],
      text: ["欢迎回来"],
      textGone: ["请扫码登录"],
      js: "Boolean(window.__USER__)",
    });
  });

  it("validates urlMatches regex syntax and enforces length limits", () => {
    assert.equal(normalizeWatchCondition({ urlMatches: /\/ok\/\d+/ }).urlMatches, "\\/ok\\/\\d+");

    assert.throws(
      () => normalizeWatchCondition({ urlMatches: "[unclosed" }),
      (err) => err.statusCode === 400 && /正则/.test(err.message),
    );
    assert.throws(
      () => normalizeWatchCondition({ urlMatches: "a".repeat(501) }),
      (err) => err.statusCode === 400,
    );
    assert.throws(
      () => normalizeWatchCondition({ js: "1+".repeat(1200) }),
      (err) => err.statusCode === 400,
    );
  });
});

describe("buildWatchProbeExpression", () => {
  function runProbeInFakeDom(expression, {
    url = "https://app.example.com/dashboard",
    title = "Dashboard",
    readyState = "complete",
    bodyText = "  Welcome   back  Alice!  ",
    elementsBySelector = {},
    windowExtra = {},
  } = {}) {
    const sandbox = {
      window: {
        location: { href: url },
        getComputedStyle(el) {
          return el.__style || { display: "block", visibility: "visible", opacity: "1" };
        },
        ...windowExtra,
      },
      document: {
        URL: url,
        title,
        readyState,
        body: { innerText: bodyText, textContent: bodyText },
        querySelectorAll(sel) {
          if (sel === ":::invalid") throw new Error("SyntaxError: invalid selector");
          return elementsBySelector[sel] || [];
        },
      },
      parseFloat,
    };
    return JSON.parse(JSON.stringify(vm.runInNewContext(expression, sandbox)));
  }

  it("collects url, title, readyState, selector visibility, text matches, textPreview and js result safely", () => {
    const expr = buildWatchProbeExpression({
      until: {
        selector: [".visible-el", ".hidden-display", ".hidden-zero", ":::invalid"],
        selectorGone: [".gone-el"],
        text: ["welcome back", "missing text"],
        textGone: ["请扫码登录"],
        js: "window.__USER__ && window.__USER__.id === 42",
      },
    });

    const longBody = "Welcome   back   Alice! " + "x".repeat(800);
    const result = runProbeInFakeDom(expr, {
      bodyText: longBody,
      elementsBySelector: {
        ".visible-el": [
          {
            hidden: false,
            __style: { display: "block", visibility: "visible", opacity: "1" },
            getClientRects: () => [{ width: 100, height: 24 }],
          },
        ],
        ".hidden-display": [
          {
            hidden: false,
            __style: { display: "none", visibility: "visible", opacity: "1" },
            getClientRects: () => [{ width: 100, height: 24 }],
          },
        ],
        ".hidden-zero": [
          {
            hidden: false,
            __style: { display: "block", visibility: "visible", opacity: "1" },
            getClientRects: () => [],
            offsetWidth: 0,
            offsetHeight: 0,
          },
        ],
        ".gone-el": [],
      },
      windowExtra: { __USER__: { id: 42 } },
    });

    assert.equal(result.url, "https://app.example.com/dashboard");
    assert.equal(result.title, "Dashboard");
    assert.equal(result.readyState, "complete");
    assert.deepEqual(result.selectorVisibleMap, {
      ".visible-el": true,
      ".hidden-display": false,
      ".hidden-zero": false,
      ":::invalid": false,
      ".gone-el": false,
    });
    assert.deepEqual(result.textMatchMap, {
      "welcome back": true,
      "missing text": false,
      "请扫码登录": false,
    });
    assert.equal(result.jsResult, true);
    assert.equal(result.jsError, "");
    assert.equal(result.textPreview.length, 500);
    assert.ok(result.textPreview.startsWith("Welcome back Alice!"));
  });

  it("handles statement js, runtime js errors, and invalid js syntax without breaking probe", () => {
    const stmtExpr = buildWatchProbeExpression({
      js: "const token = window.__TOKEN__; return token === 'abc';",
    });
    const stmtRes = runProbeInFakeDom(stmtExpr, { windowExtra: { __TOKEN__: "abc" } });
    assert.equal(stmtRes.jsResult, true);
    assert.equal(stmtRes.jsError, "");

    const runtimeErrExpr = buildWatchProbeExpression({
      js: "window.__MISSING__.prop",
    });
    const runtimeErrRes = runProbeInFakeDom(runtimeErrExpr);
    assert.equal(runtimeErrRes.url, "https://app.example.com/dashboard");
    assert.equal(runtimeErrRes.jsResult, false);
    assert.ok(runtimeErrRes.jsError.length > 0);

    const syntaxErrExpr = buildWatchProbeExpression({
      js: "if (true { broken",
    });
    const syntaxErrRes = runProbeInFakeDom(syntaxErrExpr);
    assert.equal(syntaxErrRes.url, "https://app.example.com/dashboard");
    assert.equal(syntaxErrRes.jsResult, false);
    assert.ok(syntaxErrRes.jsError.length > 0);
  });
});

describe("evaluateWatchCondition", () => {
  const baseline = {
    url: "https://sso.example.com/login/",
    title: "Sign In",
  };

  it("evaluates urlChanged including SPA hash routing and ignores trailing-slash noise, empty baseline, or about:blank", () => {
    assert.equal(
      evaluateWatchCondition({ urlChanged: true }, { url: "https://sso.example.com/login" }, baseline).matched,
      false,
    );
    assert.equal(
      evaluateWatchCondition({ urlChanged: true }, { url: "about:blank" }, baseline).matched,
      false,
    );
    // Empty or blank baseline must NOT trigger urlChanged or titleChanged
    assert.equal(
      evaluateWatchCondition({ urlChanged: true }, { url: "https://sso.example.com/login" }, { url: "", title: "" }).matched,
      false,
    );
    assert.equal(
      evaluateWatchCondition({ urlChanged: true }, { url: "https://sso.example.com/login" }, { url: "about:blank", title: "" }).matched,
      false,
    );
    assert.equal(
      evaluateWatchCondition({ titleChanged: true }, { title: "Initial Title" }, { url: "https://a.com", title: "" }).matched,
      false,
    );
    const spaRes = evaluateWatchCondition(
      { urlChanged: true },
      { url: "https://app.example.com/#/dashboard", textPreview: "Dashboard overview" },
      { url: "https://app.example.com/#/login", title: "Login" },
    );
    assert.equal(spaRes.matched, true);
    assert.deepEqual(spaRes.matchedConditions, ["urlChanged"]);
    assert.equal(spaRes.textPreview, "Dashboard overview");
  });

  it("evaluates all condition types cleanly", () => {
    // urlContains
    assert.equal(
      evaluateWatchCondition({ urlContains: ["/dashboard"] }, { url: "https://app.example.com/dashboard" }, baseline).matched,
      true,
    );

    // urlNotContains (multi-item requires ALL excluded so staying on /login won't false-trigger on /sso)
    assert.equal(
      evaluateWatchCondition({ urlNotContains: ["/login", "/sso"] }, { url: "https://app.example.com/login" }, baseline).matched,
      false,
    );
    assert.equal(
      evaluateWatchCondition({ urlNotContains: ["/login", "/sso"] }, { url: "https://app.example.com/home" }, baseline).matched,
      true,
    );
    assert.equal(
      evaluateWatchCondition({ urlNotContains: ["/login"] }, { url: "" }, baseline).matched,
      false,
    );

    // urlMatches
    assert.equal(
      evaluateWatchCondition({ urlMatches: "^https://app\\.example\\.com/orders/\\d+$" }, { url: "https://app.example.com/orders/99" }, baseline).matched,
      true,
    );

    // titleChanged & titleContains
    assert.equal(
      evaluateWatchCondition({ titleChanged: true }, { title: "" }, baseline).matched,
      false,
    );
    assert.equal(
      evaluateWatchCondition({ titleChanged: true }, { title: "Home" }, baseline).matched,
      true,
    );
    assert.equal(
      evaluateWatchCondition({ titleContains: ["console"] }, { title: "Admin Console" }, baseline).matched,
      true,
    );

    // selector & selectorGone (missing map must NOT false-trigger selectorGone)
    assert.equal(
      evaluateWatchCondition({ selectorGone: [".qr-modal"] }, { url: "https://a.com" }, baseline).matched,
      false,
    );
    assert.equal(
      evaluateWatchCondition({ selectorGone: [".qr-modal", ".captcha"] }, { selectorVisibleMap: { ".qr-modal": false, ".captcha": true } }, baseline).matched,
      false,
    );
    assert.equal(
      evaluateWatchCondition({ selectorGone: [".qr-modal", ".captcha"] }, { selectorVisibleMap: { ".qr-modal": false, ".captcha": false } }, baseline).matched,
      true,
    );
    assert.equal(
      evaluateWatchCondition({ selector: [".avatar"] }, { selectorVisibleMap: { ".avatar": true } }, baseline).matched,
      true,
    );

    // text & textGone (missing map must NOT false-trigger textGone)
    assert.equal(
      evaluateWatchCondition({ textGone: ["请扫码"] }, { url: "https://a.com" }, baseline).matched,
      false,
    );
    assert.equal(
      evaluateWatchCondition({ textGone: ["请扫码", "安全验证"] }, { textMatchMap: { "请扫码": false, "安全验证": false } }, baseline).matched,
      true,
    );
    assert.equal(
      evaluateWatchCondition({ text: ["登录成功"] }, { textMatchMap: { "登录成功": true } }, baseline).matched,
      true,
    );

    // js
    assert.equal(
      evaluateWatchCondition({ js: "window.ok" }, { jsResult: true, jsError: "" }, baseline).matched,
      true,
    );
    assert.equal(
      evaluateWatchCondition({ js: "window.ok" }, { jsResult: true, jsError: "boom" }, baseline).matched,
      false,
    );
    assert.equal(
      evaluateWatchCondition({ js: "window.ok" }, { jsResult: false, jsError: "" }, baseline).matched,
      false,
    );
  });

  it("supports any vs all matchMode accurately", () => {
    const cond = normalizeWatchCondition({
      urlNotContains: ["/login"],
      selector: [".user-menu"],
      text: ["工作台"],
    });
    const partialProbe = {
      url: "https://app.example.com/home",
      selectorVisibleMap: { ".user-menu": false },
      textMatchMap: { "工作台": false },
      textPreview: "Loading...",
    };

    const anyRes = evaluateWatchCondition(cond, partialProbe, baseline, "any");
    assert.equal(anyRes.matched, true);
    assert.deepEqual(anyRes.matchedConditions, ["urlNotContains:/login"]);

    const allPartialRes = evaluateWatchCondition(cond, partialProbe, baseline, "all");
    assert.equal(allPartialRes.matched, false);
    assert.equal(allPartialRes.textPreview, "");

    const allFullRes = evaluateWatchCondition(
      cond,
      {
        url: "https://app.example.com/home",
        selectorVisibleMap: { ".user-menu": true },
        textMatchMap: { "工作台": true },
        textPreview: "欢迎进入工作台",
      },
      baseline,
      "all",
    );
    assert.equal(allFullRes.matched, true);
    assert.equal(allFullRes.matchedConditions.length, 3);
    assert.equal(allFullRes.textPreview, "欢迎进入工作台");
  });
});

describe("prompt formatters", () => {
  it("formats trigger prompt for automatic and manual completions", () => {
    const watch = {
      id: "bwatch_1",
      target: "background",
      tabId: "bg-2",
      reason: "等待 SSO 扫码登录",
      baselineUrl: "https://sso.example.com/login",
      until: { urlContains: ["/dashboard"] },
      matchMode: "any",
      resumePrompt: "登录后请拉取工单列表",
    };

    const autoPrompt = formatWatchTriggerPrompt(watch, {
      manual: false,
      matchedConditions: ["urlContains:/dashboard"],
      summary: 'URL 包含 "/dashboard"',
      url: "https://app.example.com/dashboard",
      title: "App Dashboard",
      textPreview: "工单总数 12",
    });
    assert.match(autoPrompt, /浏览器状态监测已触发/);
    assert.match(autoPrompt, /bwatch_1/);
    assert.match(autoPrompt, /bg-2/);
    assert.match(autoPrompt, /sso\.example\.com\/login -> https:\/\/app\.example\.com\/dashboard/);
    assert.match(autoPrompt, /工单总数 12/);
    assert.match(autoPrompt, /登录后请拉取工单列表/);

    const manualPrompt = formatWatchTriggerPrompt(watch, {
      manual: true,
      matchedConditions: ["manual_complete"],
      url: "https://app.example.com/dashboard",
      title: "App Dashboard",
    });
    assert.match(manualPrompt, /用户手动触发续跑/);
    assert.match(manualPrompt, /我已完成/);
  });

  it("formats active watches prompt block and returns empty string when none", () => {
    assert.equal(formatActiveWatchesPromptBlock([]), "");
    const block = formatActiveWatchesPromptBlock([
      {
        id: "bwatch_1",
        memberLabel: "研发·前端",
        target: "background",
        tabId: "bg-1",
        reason: "等待验证码通过",
        until: { selectorGone: [".captcha"] },
        matchMode: "any",
        lastUrl: "https://app.example.com/verify",
        pausedForBusy: true,
      },
    ]);
    assert.match(block, /当前活跃的浏览器监测 \(1\)/);
    assert.match(block, /bwatch_1/);
    assert.match(block, /已暂挂/);
    assert.match(block, /等待验证码通过/);
  });
});

describe("BrowserWatcherManager", () => {
  it("creates watch with full serialization fields, replaces same (chatId, memberId), and emits started event", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const bridge = createMockBridge({ activeBackgroundTabId: "bg-3" });
    const events = [];
    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onEvent: (type, payload) => events.push({ type, payload }),
    });

    const first = mgr.createWatch({
      chatId: "chat_1",
      memberId: "mem_1",
      memberLabel: "研发",
      reason: "等待扫码",
      urlContains: "/home",
      pollIntervalMs: 100, // clamped to 500
      timeoutMs: 1000, // clamped to 10000
    });

    assert.equal(first.replacedWatchId, null);
    assert.equal(first.watch.tabId, "bg-3");
    assert.equal(first.watch.bringToFront, true);
    assert.equal(first.watch.pollIntervalMs, MIN_WATCH_POLL_MS);
    assert.equal(first.watch.timeoutMs, MIN_WATCH_TIMEOUT_MS);
    assert.equal(first.watch.baselineUrl, "https://sso.example.com/login");
    assert.equal(first.watch.baselineTitle, "SSO Login");
    assert.equal(first.watch.status, "watching");
    assert.equal(first.watch.pausedForBusy, false);

    // Check all required serialized keys exist
    for (const key of [
      "id", "chatId", "memberId", "memberLabel", "target", "tabId", "bringToFront",
      "reason", "until", "matchMode", "baselineUrl", "baselineTitle", "lastUrl",
      "lastTitle", "pollIntervalMs", "timeoutMs", "createdAt", "expiresAt",
      "lastCheckedAt", "checkCount", "status", "pausedForBusy",
    ]) {
      assert.ok(key in first.watch, `missing serialized field: ${key}`);
    }

    assert.equal(events.length, 1);
    assert.equal(events[0].type, "browser_watch_updated");
    assert.equal(events[0].payload.phase, "started");
    assert.equal(events[0].payload.bringToFront, true);
    assert.equal(events[0].payload.matchInfo, null);
    assert.equal(events[0].payload.activeWatches.length, 1);

    // Different memberId in same chat coexists
    const otherMember = mgr.createWatch({
      chatId: "chat_1",
      memberId: "mem_2",
      memberLabel: "测试",
      tabId: "bg-4",
      bringToFront: false,
      until: { titleContains: "Done" },
    });
    assert.equal(otherMember.replacedWatchId, null);
    assert.equal(otherMember.watch.bringToFront, false);
    assert.equal(mgr.listWatches("chat_1").length, 2);

    // Same (chatId, memberId) replaces first watch
    const replaced = mgr.createWatch({
      chatId: "chat_1",
      memberId: "mem_1",
      memberLabel: "研发",
      until: { text: "已完成" },
    });
    assert.equal(replaced.replacedWatchId, first.watch.id);
    assert.equal(mgr.getWatch(first.watch.id), null);
    assert.equal(mgr.listWatches("chat_1").length, 2);

    mgr.close();
  });

  it("fires initial silent probe at 200ms, handles both WKWebView { value } and raw object shapes, and backs off after 120s", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const triggers = [];
    let probeCount = 0;

    const bridge = createMockBridge({
      dispatchImpl: async (_chatId, opts) => {
        probeCount += 1;
        assert.equal(opts.action, "eval");
        assert.equal(opts.silent, true);
        assert.equal(opts.timeoutMs, 4500);
        // Simulate transient navigation error on probe #2
        if (probeCount === 2) {
          throw new Error("Execution context was destroyed during navigation");
        }
        // Return raw object shape on probe #1, WKWebView { value } shape later
        if (probeCount === 1) {
          return {
            url: "https://sso.example.com/login",
            title: "SSO Login",
            readyState: "complete",
            selectorVisibleMap: { ".done": false },
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "Please scan QR",
          };
        }
        return {
          value: {
            url: "https://sso.example.com/login",
            title: "SSO Login",
            readyState: "complete",
            selectorVisibleMap: { ".done": false },
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "Still waiting",
          },
        };
      },
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      logger: createSilentLogger(),
    });

    const { watch } = mgr.createWatch({
      chatId: "chat_backoff",
      memberId: "mem_1",
      selector: ".done",
      pollIntervalMs: 1000,
      timeoutMs: 300000,
    });

    // At 199ms not probed yet; at 200ms initial probe fires
    await advanceTime(t, 199);
    assert.equal(probeCount, 0);
    await advanceTime(t, 1);
    assert.equal(probeCount, 1);

    // At +1000ms probe #2 fires and transiently throws -> watch stays alive!
    await advanceTime(t, 1000);
    assert.equal(probeCount, 2);
    assert.ok(mgr.getWatch(watch.id));
    assert.equal(triggers.length, 0);

    // Fast-forward past 120s (in 1000ms ticks until >= 120s elapsed)
    for (let i = 0; i < 121; i++) {
      await advanceTime(t, 1000);
    }
    const countAt122s = probeCount;
    // Now elapsed > 120s, effective poll interval should be backed off to 2000ms
    await advanceTime(t, 1000);
    assert.equal(probeCount, countAt122s, "should not poll at 1000ms after 120s backoff");
    await advanceTime(t, 1000);
    assert.equal(probeCount, countAt122s + 1, "should poll at 2000ms after 120s backoff");

    mgr.close();
  });

  it("debounces triggering while page is loading (350ms re-probes up to 2500ms) and triggers once stable", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const triggers = [];
    let phase = "loading";

    const bridge = createMockBridge({
      dispatchImpl: async () => ({
        value: {
          url: "https://app.example.com/dashboard",
          title: "Dashboard",
          readyState: phase,
          selectorVisibleMap: {},
          textMatchMap: {},
          jsResult: null,
          jsError: "",
          textPreview: phase === "complete" ? "Dashboard loaded" : "Loading...",
        },
      }),
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      logger: createSilentLogger(),
    });

    mgr.createWatch({
      chatId: "chat_loading",
      memberId: "mem_1",
      urlContains: "/dashboard",
      pollIntervalMs: 1200,
    });

    // t=200ms: condition matched but readyState=loading -> holds off
    await advanceTime(t, 200);
    assert.equal(triggers.length, 0);
    assert.equal(bridge.calls.length, 1);

    // t=550ms (+350ms): still loading -> holds off
    await advanceTime(t, 350);
    assert.equal(triggers.length, 0);
    assert.equal(bridge.calls.length, 2);

    // Page finishes loading before next 350ms re-probe
    phase = "complete";
    await advanceTime(t, 350);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].matchInfo.url, "https://app.example.com/dashboard");
    assert.equal(triggers[0].matchInfo.textPreview, "Dashboard loaded");
    assert.equal(mgr.listWatches("chat_loading").length, 0);

    mgr.close();
  });

  it("caps loading stabilization at 2500ms and triggers even if summary.loading stays true", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const triggers = [];
    const bridge = createMockBridge({
      summary: {
        url: "https://app.example.com/dashboard",
        title: "Dashboard",
        loading: true,
        backgroundNavState: { url: "https://app.example.com/dashboard", title: "Dashboard", loading: true },
        activeBackgroundTabId: "bg-1",
        backgroundTabs: [{ tabId: "bg-1", url: "https://app.example.com/dashboard", title: "Dashboard", loading: true }],
      },
      dispatchImpl: async () => ({
        value: {
          url: "https://app.example.com/dashboard",
          title: "Dashboard",
          readyState: "interactive",
          selectorVisibleMap: {},
          textMatchMap: {},
          jsResult: null,
          jsError: "",
          textPreview: "Partial content",
        },
      }),
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      logger: createSilentLogger(),
    });

    mgr.createWatch({
      chatId: "chat_cap",
      memberId: "mem_1",
      baselineUrl: "https://sso.example.com/login",
      urlContains: "/dashboard",
    });

    await advanceTime(t, 200);
    assert.equal(triggers.length, 0);

    // Advance 2499ms total across stabilization re-probes -> still waiting
    for (let i = 0; i < 7; i++) {
      await advanceTime(t, 350);
    }
    assert.equal(triggers.length, 0);

    // Final 50ms reaches 2500ms cap -> triggers
    await advanceTime(t, 50);
    assert.equal(triggers.length, 1);

    mgr.close();
  });

  it("responds rapidly to telemetry events (80ms debounce), converges pure URL conditions, and cancels evicted tabs", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const triggers = [];
    const events = [];

    // Even if dispatchCommand transiently fails, pure URL/title telemetry match converges cleanly
    const bridge = createMockBridge({
      dispatchImpl: async () => {
        throw new Error("no native client");
      },
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      onEvent: (type, payload) => events.push({ type, payload }),
      logger: createSilentLogger(),
    });

    const { watch: w1 } = mgr.createWatch({
      chatId: "chat_tel",
      memberId: "mem_1",
      tabId: "bg-1",
      until: { urlContains: "/home" },
      pollIntervalMs: 5000,
    });
    const { watch: w2 } = mgr.createWatch({
      chatId: "chat_tel",
      memberId: "mem_2",
      tabId: "bg-evict",
      until: { urlChanged: true },
      pollIntervalMs: 5000,
    });

    // Telemetry #1: URL changed while loading=true + bg-evict evicted
    mgr.handleTelemetryEvent({
      chatId: "chat_tel",
      source: "background",
      tabId: "bg-1",
      evictedTabIds: ["bg-evict"],
      backgroundTabs: [
        { tabId: "bg-1", url: "https://app.example.com/home", title: "Home", loading: true },
      ],
    });

    // Evicted tab watch should be cancelled immediately with reason=tab_closed
    assert.equal(mgr.getWatch(w2.id), null);
    assert.ok(events.some((e) => e.payload.phase === "cancelled" && e.payload.watch.id === w2.id && e.payload.reason === "tab_closed"));

    // w1 should not fire yet while loading=true
    await advanceTime(t, 90);
    assert.equal(triggers.length, 0);

    // Telemetry #2: loading transitions to false -> 80ms debounce fires fast convergence
    mgr.handleTelemetryEvent({
      chatId: "chat_tel",
      source: "background",
      tabId: "bg-1",
      backgroundTabs: [
        { tabId: "bg-1", url: "https://app.example.com/home", title: "Home", loading: false },
      ],
    });

    await advanceTime(t, 79);
    assert.equal(triggers.length, 0);
    await advanceTime(t, 1);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].watch.id, w1.id);
    assert.equal(triggers[0].matchInfo.url, "https://app.example.com/home");

    mgr.close();
  });

  it("pauses when member is busy and resumes 250ms after notifyMemberTurnFinished", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let busy = true;
    const triggers = [];
    const bridge = createMockBridge({
      dispatchImpl: async () => ({
        value: {
          url: "https://app.example.com/done",
          title: "Done",
          readyState: "complete",
          selectorVisibleMap: {},
          textMatchMap: {},
          jsResult: null,
          jsError: "",
          textPreview: "All set",
        },
      }),
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      isMemberBusy: () => busy,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
    });

    const { watch } = mgr.createWatch({
      chatId: "chat_busy",
      memberId: "mem_1",
      urlContains: "/done",
    });
    assert.equal(watch.pausedForBusy, true);

    // While busy, neither initial probe nor telemetry triggers
    await advanceTime(t, 2000);
    assert.equal(bridge.calls.length, 0);
    assert.equal(triggers.length, 0);

    // Member finishes turn
    busy = false;
    const resumedCount = mgr.notifyMemberTurnFinished("chat_busy", "mem_1");
    assert.equal(resumedCount, 1);
    assert.equal(mgr.getWatch(watch.id).pausedForBusy, false);

    // Should probe after 250ms and trigger
    await advanceTime(t, 249);
    assert.equal(triggers.length, 0);
    await advanceTime(t, 1);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].matchInfo.url, "https://app.example.com/done");

    mgr.close();
  });

  it("auto-cancels on non-silent agent browser mutations and tab closures without cancelling on silent/read commands", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const events = [];
    const bridge = createMockBridge({ activeBackgroundTabId: "bg-1" });
    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onEvent: (type, payload) => events.push({ type, payload }),
    });

    const { watch: wBg1 } = mgr.createWatch({
      chatId: "chat_mut",
      memberId: "mem_1",
      target: "background",
      tabId: "bg-1",
    });
    const { watch: wBg2 } = mgr.createWatch({
      chatId: "chat_mut",
      memberId: "mem_2",
      target: "background",
      tabId: "bg-2",
    });
    const { watch: wFg } = mgr.createWatch({
      chatId: "chat_mut",
      memberId: "mem_3",
      target: "foreground",
    });

    // Silent mutation or read-only action must NOT cancel
    assert.deepEqual(
      mgr.notifyAgentBrowserMutation("chat_mut", { action: "click", target: "background", tabId: "bg-1", silent: true }),
      [],
    );
    assert.deepEqual(
      mgr.notifyAgentBrowserMutation("chat_mut", { action: "dom", target: "background", tabId: "bg-1", silent: false }),
      [],
    );
    assert.equal(mgr.listWatches("chat_mut").length, 3);

    // Active click on bg-1 cancels only wBg1 with reason=agent_resumed
    assert.deepEqual(
      mgr.notifyAgentBrowserMutation("chat_mut", { action: "click", target: "background", tabId: "bg-1", silent: false }),
      [wBg1.id],
    );
    assert.equal(mgr.getWatch(wBg1.id), null);
    assert.ok(events.some((e) => e.payload.watch.id === wBg1.id && e.payload.reason === "agent_resumed"));

    // close_tab on bg-2 cancels wBg2 with reason=tab_closed
    assert.deepEqual(
      mgr.notifyAgentBrowserMutation("chat_mut", { action: "close_tab", tabId: "bg-2", silent: false }),
      [wBg2.id],
    );
    assert.equal(mgr.getWatch(wBg2.id), null);
    assert.ok(events.some((e) => e.payload.watch.id === wBg2.id && e.payload.reason === "tab_closed"));

    // Foreground navigate cancels wFg
    assert.deepEqual(
      mgr.notifyAgentBrowserMutation("chat_mut", { action: "navigate", target: "foreground", silent: false }),
      [wFg.id],
    );
    assert.equal(mgr.listWatches("chat_mut").length, 0);

    // Direct handleTabClosed cancels matching background watch
    const { watch: wBg3 } = mgr.createWatch({
      chatId: "chat_mut",
      memberId: "mem_4",
      target: "background",
      tabId: "bg-9",
    });
    assert.deepEqual(mgr.handleTabClosed("chat_mut", "bg-9"), [wBg3.id]);
    assert.equal(mgr.getWatch(wBg3.id), null);
    assert.ok(events.some((e) => e.payload.watch.id === wBg3.id && e.payload.reason === "tab_closed"));

    mgr.close();
  });

  it("supports manualResumeWatch with 2000ms probe and graceful summary fallback", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const triggers = [];
    const events = [];

    // Case 1: probe succeeds
    const bridgeOk = createMockBridge({
      dispatchImpl: async (_chatId, opts) => {
        assert.equal(opts.timeoutMs, 2000);
        assert.equal(opts.silent, true);
        return {
          value: {
            url: "https://app.example.com/after-manual",
            title: "After Manual",
            readyState: "complete",
            textPreview: "手动完成后的页面内容",
          },
        };
      },
    });
    const mgr1 = new BrowserWatcherManager({
      browserBridge: bridgeOk,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      onEvent: (type, payload) => events.push({ type, payload }),
    });

    const { watch: wOk } = mgr1.createWatch({ chatId: "chat_m1", memberId: "mem_1" });
    const res1 = await mgr1.manualResumeWatch(wOk.id);
    assert.ok(res1);
    assert.equal(res1.watch.status, "resumed_manual");
    assert.equal(res1.matchInfo.manual, true);
    assert.deepEqual(res1.matchInfo.matchedConditions, ["manual_complete"]);
    assert.equal(res1.matchInfo.url, "https://app.example.com/after-manual");
    assert.equal(res1.matchInfo.textPreview, "手动完成后的页面内容");
    assert.equal(triggers.length, 1);
    assert.ok(events.some((e) => e.payload.phase === "resumed_manual" && e.payload.watch.id === wOk.id));
    // Calling again is a no-op
    assert.equal(await mgr1.manualResumeWatch(wOk.id), null);
    mgr1.close();

    // Case 2: probe fails -> fallback to browserBridge.getSummary
    const triggers2 = [];
    const bridgeFail = createMockBridge({
      summary: {
        url: "https://fallback.example.com/page",
        title: "Fallback Title",
        loading: false,
        backgroundNavState: { url: "https://fallback.example.com/page", title: "Fallback Title", loading: false },
        activeBackgroundTabId: "bg-1",
        backgroundTabs: [{ tabId: "bg-1", url: "https://fallback.example.com/page", title: "Fallback Title", loading: false }],
      },
      dispatchImpl: async () => {
        throw new Error("probe timeout");
      },
    });
    const mgr2 = new BrowserWatcherManager({
      browserBridge: bridgeFail,
      onTrigger: (watch, matchInfo) => triggers2.push({ watch, matchInfo }),
      logger: createSilentLogger(),
    });
    const { watch: wFail } = mgr2.createWatch({
      chatId: "chat_m2",
      memberId: "mem_1",
      baselineUrl: "https://sso.example.com/login",
    });
    const res2 = await mgr2.manualResumeWatch(wFail.id);
    assert.equal(res2.matchInfo.url, "https://fallback.example.com/page");
    assert.equal(res2.matchInfo.title, "Fallback Title");
    assert.equal(res2.matchInfo.manual, true);
    assert.deepEqual(res2.matchInfo.matchedConditions, ["manual_complete"]);
    assert.equal(triggers2.length, 1);
    mgr2.close();
  });

  it("handles timeout cleanup, cancelWatchesForChat, and close() without dangling timers", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const timeouts = [];
    const events = [];
    const bridge = createMockBridge();
    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onTimeout: (watch) => timeouts.push(watch),
      onEvent: (type, payload) => events.push({ type, payload }),
    });

    const { watch: wTimeout } = mgr.createWatch({
      chatId: "chat_to",
      memberId: "mem_1",
      selector: ".never-appears",
      timeoutMs: MIN_WATCH_TIMEOUT_MS,
      pollIntervalMs: 5000,
    });

    await advanceTime(t, MIN_WATCH_TIMEOUT_MS);
    assert.equal(timeouts.length, 1);
    assert.equal(timeouts[0].id, wTimeout.id);
    assert.equal(timeouts[0].status, "timeout");
    assert.equal(mgr.getWatch(wTimeout.id), null);
    assert.ok(events.some((e) => e.payload.phase === "timeout" && e.payload.watch.id === wTimeout.id));

    // cancelWatchesForChat with and without memberId filter
    mgr.createWatch({ chatId: "chat_c", memberId: "mem_a", selector: ".x" });
    mgr.createWatch({ chatId: "chat_c", memberId: "mem_b", selector: ".y" });
    const cancelledA = mgr.cancelWatchesForChat("chat_c", { memberId: "mem_a", reason: "member_stopped" });
    assert.equal(cancelledA.length, 1);
    assert.equal(mgr.listWatches("chat_c").length, 1);
    const cancelledRest = mgr.cancelWatchesForChat("chat_c", { reason: "chat_deleted" });
    assert.equal(cancelledRest.length, 1);
    assert.equal(mgr.listWatches("chat_c").length, 0);

    // close() cancels all active watches & timers cleanly
    const callsBeforeClose = bridge.calls.length;
    const timeoutsBeforeClose = timeouts.length;
    mgr.createWatch({ chatId: "chat_close", memberId: "mem_1", selector: ".z", timeoutMs: 10000 });
    mgr.close();
    assert.equal(mgr.listWatches().length, 0);

    // Advance far into the future -> zero probes, zero timeouts
    await advanceTime(t, 3600000);
    assert.equal(bridge.calls.length, callsBeforeClose);
    assert.equal(timeouts.length, timeoutsBeforeClose);
  });

  it("resets stabilization if page redirects back to unmatched URL during loading", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const triggers = [];
    let current = { url: "https://app.example.com/dashboard", readyState: "loading" };

    const bridge = createMockBridge({
      dispatchImpl: async () => ({
        value: {
          url: current.url,
          title: "Page",
          readyState: current.readyState,
          selectorVisibleMap: {},
          textMatchMap: {},
          jsResult: null,
          jsError: "",
          textPreview: "",
        },
      }),
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      logger: createSilentLogger(),
    });

    mgr.createWatch({
      chatId: "chat_redir",
      memberId: "mem_1",
      urlContains: "/dashboard",
      pollIntervalMs: 1200,
    });

    // t=200ms: matched /dashboard while loading -> enters stabilization
    await advanceTime(t, 200);
    assert.equal(triggers.length, 0);

    // Server redirects back to /login before next 350ms check
    current = { url: "https://sso.example.com/login", readyState: "complete" };
    await advanceTime(t, 350);
    assert.equal(triggers.length, 0);
    assert.equal(mgr.listWatches("chat_redir").length, 1);

    // Later user succeeds and reaches /dashboard stably
    current = { url: "https://app.example.com/dashboard", readyState: "complete" };
    await advanceTime(t, 1200);
    assert.equal(triggers.length, 1);

    mgr.close();
  });

  it("prevents concurrent overlapping probes, pauses mid-flight if member becomes busy, and drops stale replaced probes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let busy = false;
    const triggers = [];
    const resolvers = [];

    const bridge = createMockBridge({
      dispatchImpl: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      isMemberBusy: () => busy,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      logger: createSilentLogger(),
    });

    const { watch: w1 } = mgr.createWatch({
      chatId: "chat_race",
      memberId: "mem_1",
      urlContains: "/ok",
      pollIntervalMs: 1000,
    });

    // t=200ms: first probe starts and stays in-flight
    await advanceTime(t, 200);
    assert.equal(resolvers.length, 1);

    // Telemetry fires while probe #1 is still in-flight -> must NOT start a second overlapping probe
    mgr.handleTelemetryEvent({
      chatId: "chat_race",
      source: "background",
      tabId: "bg-1",
      backgroundTabs: [{ tabId: "bg-1", url: "https://app.example.com/mid", title: "Mid", loading: false }],
    });
    await advanceTime(t, 100);
    assert.equal(resolvers.length, 1, "inFlightProbe must prevent overlapping eval");

    // Member turns busy while probe #1 is in-flight; probe #1 resolves with a matching page -> must NOT trigger
    busy = true;
    resolvers.shift()({
      value: {
        url: "https://app.example.com/ok",
        title: "OK",
        readyState: "complete",
        selectorVisibleMap: {},
        textMatchMap: {},
        jsResult: null,
        jsError: "",
        textPreview: "Success",
      },
    });
    await flushMicrotasks();
    assert.equal(triggers.length, 0);
    assert.equal(mgr.getWatch(w1.id).pausedForBusy, true);

    // Resume member -> probe #2 fires after 250ms, then watch is replaced before probe #2 resolves
    busy = false;
    mgr.notifyMemberTurnFinished("chat_race", "mem_1");
    await advanceTime(t, 250);
    assert.equal(resolvers.length, 1);

    const { watch: w2, replacedWatchId } = mgr.createWatch({
      chatId: "chat_race",
      memberId: "mem_1",
      urlContains: "/final",
    });
    assert.equal(replacedWatchId, w1.id);

    // Stale probe from w1 resolves -> must be ignored
    resolvers.shift()({
      value: {
        url: "https://app.example.com/ok",
        title: "OK",
        readyState: "complete",
        selectorVisibleMap: {},
        textMatchMap: {},
        jsResult: null,
        jsError: "",
        textPreview: "",
      },
    });
    await flushMicrotasks();
    assert.equal(triggers.length, 0);
    assert.ok(mgr.getWatch(w2.id));

    mgr.close();
  });

  it("handles foreground target watches and foreground telemetry", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const triggers = [];
    const bridge = createMockBridge({
      dispatchImpl: async (_chatId, opts) => {
        assert.equal(opts.target, "foreground");
        assert.equal(opts.tabId, undefined);
        return {
          url: "https://fg.example.com/verified",
          title: "Verified",
          readyState: "complete",
          selectorVisibleMap: {},
          textMatchMap: {},
          jsResult: null,
          jsError: "",
          textPreview: "Verified OK",
        };
      },
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      logger: createSilentLogger(),
    });

    const { watch } = mgr.createWatch({
      chatId: "chat_fg",
      memberId: "mem_1",
      target: "foreground",
      titleContains: "Verified",
      pollIntervalMs: 5000,
    });
    assert.equal(watch.target, "foreground");
    assert.equal(watch.tabId, "");
    assert.equal(watch.baselineUrl, "https://fg.example.com/start");

    mgr.handleTelemetryEvent({
      chatId: "chat_fg",
      source: "foreground",
      summary: {
        url: "https://fg.example.com/verified",
        title: "Verified",
        loading: false,
        foregroundNavState: {
          url: "https://fg.example.com/verified",
          title: "Verified",
          loading: false,
        },
      },
    });

    await advanceTime(t, 80);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].watch.id, watch.id);
    assert.equal(triggers[0].matchInfo.title, "Verified");

    mgr.close();
  });

  it("backfills empty baselineUrl/baselineTitle on first valid observation without false-triggering, triggers on real change, and does not block non-baseline conditions", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const triggers = [];
    let currentProbe = {
      url: "https://sso.example.com/login",
      title: "SSO Login",
      readyState: "complete",
      selectorVisibleMap: { ".ready": false },
      textMatchMap: {},
      jsResult: null,
      jsError: "",
      textPreview: "Login page",
    };

    const emptySummary = {
      url: "",
      title: "",
      loading: false,
      foregroundNavState: { url: "", title: "", loading: false },
      backgroundNavState: { url: "", title: "", loading: false },
      activeBackgroundTabId: "bg-1",
      backgroundTabs: [{ tabId: "bg-1", url: "", title: "", loading: false, active: true }],
    };

    const bridge = createMockBridge({
      summary: emptySummary,
      dispatchImpl: async () => ({ value: { ...currentProbe } }),
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      logger: createSilentLogger(),
    });

    // Case A: empty baseline with urlChanged + titleChanged -> frame 1 backfills baseline without triggering, frame 2 change triggers
    const { watch: w1 } = mgr.createWatch({
      chatId: "chat_empty_base",
      memberId: "mem_1",
      until: { urlChanged: true, titleChanged: true },
      matchMode: "any",
      pollIntervalMs: 1000,
    });
    assert.equal(w1.baselineUrl, "");
    assert.equal(w1.baselineTitle, "");

    // Frame 1 (t=200ms): establishes baseline, must NOT trigger
    await advanceTime(t, 200);
    assert.equal(triggers.length, 0);
    const afterFrame1 = mgr.getWatch(w1.id);
    assert.ok(afterFrame1);
    assert.equal(afterFrame1.baselineUrl, "https://sso.example.com/login");
    assert.equal(afterFrame1.baselineTitle, "SSO Login");

    // Frame 2 (t=1200ms): real navigation occurs -> triggers urlChanged & titleChanged
    currentProbe = {
      ...currentProbe,
      url: "https://app.example.com/dashboard",
      title: "Dashboard",
      textPreview: "Welcome to dashboard",
    };
    await advanceTime(t, 1000);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].watch.id, w1.id);
    assert.equal(triggers[0].watch.baselineUrl, "https://sso.example.com/login");
    assert.equal(triggers[0].matchInfo.url, "https://app.example.com/dashboard");
    assert.ok(triggers[0].matchInfo.matchedConditions.includes("urlChanged"));
    assert.ok(triggers[0].matchInfo.matchedConditions.includes("titleChanged"));

    // Case B: empty baseline + non-baseline selector condition -> frame 1 backfills baseline AND still matches selector
    currentProbe = {
      url: "https://app.example.com/already-ready",
      title: "Already Ready",
      readyState: "complete",
      selectorVisibleMap: { ".ready": true },
      textMatchMap: {},
      jsResult: null,
      jsError: "",
      textPreview: "Ready",
    };
    const { watch: w2 } = mgr.createWatch({
      chatId: "chat_empty_base",
      memberId: "mem_2",
      until: { urlChanged: true, selector: [".ready"] },
      matchMode: "any",
      pollIntervalMs: 1000,
    });
    await advanceTime(t, 200);
    assert.equal(triggers.length, 2);
    assert.equal(triggers[1].watch.id, w2.id);
    assert.deepEqual(triggers[1].matchInfo.matchedConditions, ["selector:.ready"]);

    // Case C: telemetry first frame backfills empty baseline without false-triggering; second telemetry change triggers
    const { watch: w3 } = mgr.createWatch({
      chatId: "chat_empty_tel",
      memberId: "mem_3",
      tabId: "bg-1",
      until: { urlChanged: true },
      pollIntervalMs: 5000,
    });
    mgr.handleTelemetryEvent({
      chatId: "chat_empty_tel",
      source: "background",
      tabId: "bg-1",
      backgroundTabs: [{ tabId: "bg-1", url: "https://sso.example.com/start", title: "Start", loading: false }],
    });
    await advanceTime(t, 100);
    assert.equal(triggers.length, 2);
    assert.equal(mgr.getWatch(w3.id).baselineUrl, "https://sso.example.com/start");

    currentProbe = {
      ...currentProbe,
      url: "https://app.example.com/after-start",
      title: "After Start",
    };
    mgr.handleTelemetryEvent({
      chatId: "chat_empty_tel",
      source: "background",
      tabId: "bg-1",
      backgroundTabs: [{ tabId: "bg-1", url: "https://app.example.com/after-start", title: "After Start", loading: false }],
    });
    await advanceTime(t, 80);
    assert.equal(triggers.length, 3);
    assert.equal(triggers[2].watch.id, w3.id);
    assert.equal(triggers[2].matchInfo.url, "https://app.example.com/after-start");

    mgr.close();
  });

  it("maps /api/preview-proxy URLs via resolveLogicalUrl so baseline matches without false trigger and dashboard transition matches urlChanged + urlContains", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const triggers = [];
    let currentUrl = "http://127.0.0.1:53329/api/preview-proxy/srv_1/";

    const resolveLogicalUrl = (rawUrl) => {
      try {
        const u = new URL(rawUrl);
        const m = u.pathname.match(/^\/api\/preview-proxy\/srv_1(\/.*)?$/);
        if (!m) return rawUrl;
        return `https://qa.localhost${m[1] || "/"}${u.search}${u.hash}`;
      } catch {
        return rawUrl;
      }
    };

    const bridge = createMockBridge({
      summary: {
        url: "https://qa.localhost/",
        title: "QA Home",
        loading: false,
        backgroundNavState: { url: "https://qa.localhost/", title: "QA Home", loading: false },
        activeBackgroundTabId: "bg-1",
        backgroundTabs: [{ tabId: "bg-1", url: "https://qa.localhost/", title: "QA Home", loading: false, active: true }],
      },
      dispatchImpl: async () => ({
        value: {
          url: currentUrl,
          title: "QA Page",
          readyState: "complete",
          selectorVisibleMap: {},
          textMatchMap: {},
          jsResult: null,
          jsError: "",
          textPreview: "QA content",
        },
      }),
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      resolveLogicalUrl,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      logger: createSilentLogger(),
    });

    const { watch } = mgr.createWatch({
      chatId: "chat_proxy",
      memberId: "mem_1",
      baselineUrl: "https://qa.localhost/",
      until: { urlChanged: true, urlContains: ["/dashboard"] },
      matchMode: "all",
      pollIntervalMs: 1000,
    });

    // Frame 1 (t=200ms): proxy root maps to https://qa.localhost/ == baselineUrl -> must NOT trigger
    await advanceTime(t, 200);
    assert.equal(triggers.length, 0);
    assert.equal(mgr.getWatch(watch.id).lastUrl, "https://qa.localhost/");

    // Frame 2 (t=1200ms): proxy navigates to /dashboard?a=1#tab -> maps to https://qa.localhost/dashboard?a=1#tab -> triggers both urlChanged & urlContains
    currentUrl = "http://127.0.0.1:53329/api/preview-proxy/srv_1/dashboard?a=1#tab";
    await advanceTime(t, 1000);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].matchInfo.url, "https://qa.localhost/dashboard?a=1#tab");
    assert.deepEqual(triggers[0].matchInfo.matchedConditions, ["urlChanged", "urlContains:/dashboard"]);

    const prompt = formatWatchTriggerPrompt(triggers[0].watch, triggers[0].matchInfo);
    assert.match(prompt, /https:\/\/qa\.localhost\/ -> https:\/\/qa\.localhost\/dashboard\?a=1#tab/);
    assert.doesNotMatch(prompt, /preview-proxy/);

    mgr.close();
  });

  it("leaves no active real timers after close()", () => {
    const bridge = createMockBridge();
    const mgr = new BrowserWatcherManager({ browserBridge: bridge });
    mgr.createWatch({ chatId: "chat_real", memberId: "mem_1", timeoutMs: 60000 });
    mgr.handleTelemetryEvent({
      chatId: "chat_real",
      source: "background",
      tabId: "bg-1",
      backgroundTabs: [{ tabId: "bg-1", url: "https://app.example.com/x", title: "X", loading: false }],
    });
    mgr.close();
    assert.equal(mgr.listWatches().length, 0);
  });

  it("preserves explicit foreground tabId, backfills from activeForegroundTabId/telemetry/probe, and isolates multiple foreground tabs", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const events = [];
    const triggers = [];
    const probedOpts = [];
    let currentProbeRes = {
      tabId: "tab-2",
      value: {
        url: "https://fg2.example/step1",
        title: "FG2 Step 1",
        readyState: "complete",
        selectorVisibleMap: {},
        textMatchMap: {},
        jsResult: null,
        jsError: "",
        textPreview: "step1",
      },
    };
    const bridge = createMockBridge({
      summary: {
        url: "https://fg1.example/home",
        title: "FG1 Home",
        loading: false,
        activeForegroundTabId: "tab-1",
        foregroundNavState: { url: "https://fg1.example/home", title: "FG1 Home", loading: false },
        backgroundNavState: { url: "", title: "", loading: false },
        activeBackgroundTabId: "",
        backgroundTabs: [],
      },
      dispatchImpl: async (_chatId, opts) => {
        probedOpts.push({ ...opts });
        return currentProbeRes;
      },
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onEvent: (type, payload) => events.push({ type, payload }),
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      logger: createSilentLogger(),
    });

    // 1. Explicit foreground tabId is preserved (NOT dropped to ""), does not steal tab-1's baseline, and passes tabId to _runProbe
    const { watch: wExplicit } = mgr.createWatch({
      chatId: "chat_fg_multi",
      memberId: "mem_1",
      target: "foreground",
      tabId: "tab-2",
      until: { urlContains: ["/done"] },
      pollIntervalMs: 1000,
    });
    assert.equal(wExplicit.target, "foreground");
    assert.equal(wExplicit.tabId, "tab-2");
    assert.equal(wExplicit.baselineUrl, "", "explicit tab-2 watch must not inherit active tab-1 foregroundNavState as baseline");
    const startedEv = events.find((e) => e.payload?.phase === "started" && e.payload?.watch?.id === wExplicit.id);
    assert.equal(startedEv?.payload?.watch?.tabId, "tab-2");

    await advanceTime(t, 200);
    assert.equal(probedOpts.length, 1);
    assert.equal(probedOpts[0].target, "foreground");
    assert.equal(probedOpts[0].tabId, "tab-2");
    assert.equal(probedOpts[0].silent, true);

    // 2. Telemetry from DIFFERENT foreground tab-1 must NOT trigger or pollute tab-2 watch
    mgr.handleTelemetryEvent({
      chatId: "chat_fg_multi",
      source: "foreground",
      tabId: "tab-1",
      activeForegroundTabId: "tab-1",
      summary: {
        url: "https://fg1.example/done",
        title: "Tab1 Done",
        loading: false,
        activeForegroundTabId: "tab-1",
        foregroundNavState: { url: "https://fg1.example/done", title: "Tab1 Done", loading: false },
      },
    });
    await advanceTime(t, 120);
    assert.equal(triggers.length, 0, "tab-1 foreground telemetry must NEVER trigger tab-2 watch");
    assert.equal(mgr.getWatch(wExplicit.id)?.lastUrl, "https://fg2.example/step1");

    // 3. Mutation on DIFFERENT foreground tab-1 must NOT cancel tab-2 watch
    assert.deepEqual(
      mgr.notifyAgentBrowserMutation("chat_fg_multi", {
        action: "navigate",
        target: "foreground",
        tabId: "tab-1",
        silent: false,
      }),
      [],
    );
    assert.ok(mgr.getWatch(wExplicit.id));

    // 4. Unspecified foreground tabId backfills from summary.activeForegroundTabId ("tab-1")
    const { watch: wFromSummary } = mgr.createWatch({
      chatId: "chat_fg_multi",
      memberId: "mem_2",
      target: "foreground",
      until: { urlContains: ["/verified"] },
      pollIntervalMs: 5000,
    });
    assert.equal(wFromSummary.tabId, "tab-1");
    assert.equal(wFromSummary.baselineUrl, "https://fg1.example/home");

    // Manual resume on foreground watch passes its tabId to snapshot probe
    const probeLenBeforeResume = probedOpts.length;
    await mgr.manualResumeWatch(wFromSummary.id);
    assert.equal(probedOpts[probeLenBeforeResume].target, "foreground");
    assert.equal(probedOpts[probeLenBeforeResume].tabId, "tab-1");

    // 5. Mutation on matching foreground tab-2 cancels tab-2 watch cleanly
    assert.deepEqual(
      mgr.notifyAgentBrowserMutation("chat_fg_multi", {
        action: "click",
        target: "foreground",
        tabId: "tab-2",
        silent: false,
      }),
      [wExplicit.id],
    );

    // 6. Empty initial foreground tabId backfills from probe result / telemetry and surfaces on triggered event
    bridge.setSummary({
      url: "",
      title: "",
      loading: false,
      activeForegroundTabId: "",
      foregroundNavState: { url: "", title: "", loading: false },
      backgroundNavState: { url: "", title: "", loading: false },
      activeBackgroundTabId: "",
      backgroundTabs: [],
    });
    const { watch: wBackfill } = mgr.createWatch({
      chatId: "chat_fg_backfill",
      memberId: "mem_3",
      target: "foreground",
      until: { urlContains: ["/ok"] },
      pollIntervalMs: 1000,
    });
    assert.equal(wBackfill.tabId, "");

    currentProbeRes = {
      tabId: "tab-9",
      value: {
        url: "https://fg9.example/wait",
        title: "Wait",
        readyState: "complete",
        selectorVisibleMap: {},
        textMatchMap: {},
        jsResult: null,
        jsError: "",
        textPreview: "wait",
      },
    };
    await advanceTime(t, 200);
    assert.equal(mgr.getWatch(wBackfill.id)?.tabId, "tab-9", "probe result tabId must backfill empty foreground watch tabId");

    // Subsequent probe uses backfilled tab-9
    currentProbeRes = {
      tabId: "tab-9",
      value: {
        url: "https://fg9.example/ok",
        title: "Done",
        readyState: "complete",
        selectorVisibleMap: {},
        textMatchMap: {},
        jsResult: null,
        jsError: "",
        textPreview: "done",
      },
    };
    const countBeforeNext = probedOpts.length;
    await advanceTime(t, 1000);
    assert.equal(probedOpts[countBeforeNext].tabId, "tab-9");
    const triggeredEv = events.find((e) => e.payload?.phase === "triggered" && e.payload?.watch?.id === wBackfill.id);
    assert.equal(triggeredEv?.payload?.watch?.tabId, "tab-9");

    // 7. Empty initial foreground tabId also backfills from foreground telemetry event
    const { watch: wTelBackfill } = mgr.createWatch({
      chatId: "chat_fg_tel_fill",
      memberId: "mem_4",
      target: "foreground",
      until: { urlContains: ["/never"] },
      pollIntervalMs: 10000,
    });
    assert.equal(wTelBackfill.tabId, "");
    mgr.handleTelemetryEvent({
      chatId: "chat_fg_tel_fill",
      source: "foreground",
      tabId: "tab-12",
      activeForegroundTabId: "tab-12",
      summary: {
        url: "https://fg12.example/step",
        title: "Step",
        loading: false,
        activeForegroundTabId: "tab-12",
        foregroundNavState: { url: "https://fg12.example/step", title: "Step", loading: false },
      },
    });
    assert.equal(mgr.getWatch(wTelBackfill.id)?.tabId, "tab-12");

    mgr.close();
  });

  it("reads exact target tab state from summary.foregroundTabs and payload.foregroundTabs even when another foreground tab is active, and cancels on foreground handleTabClosed", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const triggers = [];
    const events = [];
    let probeUrl = "https://fg2.example/oauth/start";
    const bridge = createMockBridge({
      summary: {
        url: "https://fg4.example/home",
        title: "FG4 Active",
        loading: false,
        activeForegroundTabId: "fg-4",
        foregroundNavState: { url: "https://fg4.example/home", title: "FG4 Active", loading: false },
        foregroundTabs: [
          { tabId: "fg-2", url: "https://fg2.example/oauth/start", title: "FG2 OAuth", loading: false, active: false, updatedAt: 100 },
          { tabId: "fg-4", url: "https://fg4.example/home", title: "FG4 Active", loading: false, active: true, updatedAt: 200 },
        ],
        backgroundNavState: { url: "", title: "", loading: false },
        activeBackgroundTabId: "",
        backgroundTabs: [],
      },
      dispatchImpl: async (_chatId, opts) => {
        if (opts.tabId === "fg-2") {
          return {
            tabId: "fg-2",
            value: {
              url: probeUrl,
              title: probeUrl.includes("/done") ? "FG2 Done" : "FG2 OAuth",
              readyState: "complete",
              selectorVisibleMap: {},
              textMatchMap: {},
              jsResult: null,
              jsError: "",
              textPreview: "oauth",
            },
          };
        }
        return {
          tabId: "fg-4",
          value: {
            url: "https://fg4.example/home",
            title: "FG4 Active",
            readyState: "complete",
            selectorVisibleMap: {},
            textMatchMap: {},
            jsResult: null,
            jsError: "",
            textPreview: "home",
          },
        };
      },
    });

    const mgr = new BrowserWatcherManager({
      browserBridge: bridge,
      onTrigger: (watch, matchInfo) => triggers.push({ watch, matchInfo }),
      onEvent: (type, payload) => events.push({ type, payload }),
      logger: createSilentLogger(),
    });

    // 1. Watch on non-active fg-2 gets its exact baseline from summary.foregroundTabs (NOT active fg-4's foregroundNavState)
    const { watch: wFg2 } = mgr.createWatch({
      chatId: "chat_fg_exact",
      memberId: "mem_1",
      target: "foreground",
      tabId: "fg-2",
      until: { urlContains: ["/oauth/done"] },
      pollIntervalMs: 5000,
    });
    const { watch: wFg4 } = mgr.createWatch({
      chatId: "chat_fg_exact",
      memberId: "mem_2",
      target: "foreground",
      tabId: "fg-4",
      until: { urlContains: ["/oauth/done"] },
      pollIntervalMs: 5000,
    });
    assert.equal(wFg2.baselineUrl, "https://fg2.example/oauth/start");
    assert.equal(wFg2.baselineTitle, "FG2 OAuth");
    assert.equal(wFg4.baselineUrl, "https://fg4.example/home");

    // 2. Telemetry for inactive fg-2 arrives while fg-4 stays activeForegroundTabId & foregroundNavState remains fg-4
    probeUrl = "https://fg2.example/oauth/done";
    mgr.handleTelemetryEvent({
      chatId: "chat_fg_exact",
      source: "foreground",
      tabId: "fg-2",
      activeForegroundTabId: "fg-4",
      foregroundTabs: [
        { tabId: "fg-2", url: "https://fg2.example/oauth/done", title: "FG2 Done", loading: false, active: false, updatedAt: 300 },
        { tabId: "fg-4", url: "https://fg4.example/home", title: "FG4 Active", loading: false, active: true, updatedAt: 200 },
      ],
      summary: {
        url: "https://fg4.example/home",
        title: "FG4 Active",
        loading: false,
        activeForegroundTabId: "fg-4",
        foregroundNavState: { url: "https://fg4.example/home", title: "FG4 Active", loading: false },
        foregroundTabs: [
          { tabId: "fg-2", url: "https://fg2.example/oauth/done", title: "FG2 Done", loading: false, active: false, updatedAt: 300 },
          { tabId: "fg-4", url: "https://fg4.example/home", title: "FG4 Active", loading: false, active: true, updatedAt: 200 },
        ],
      },
    });

    await advanceTime(t, 80);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].watch.id, wFg2.id);
    assert.equal(triggers[0].matchInfo.url, "https://fg2.example/oauth/done");
    assert.ok(mgr.getWatch(wFg4.id), "fg-4 watch must remain untouched by fg-2 telemetry");

    // 3. handleTabClosed with target="foreground" cancels fg-4 watch cleanly
    assert.deepEqual(mgr.handleTabClosed("chat_fg_exact", "fg-4", "foreground"), [wFg4.id]);
    assert.equal(mgr.getWatch(wFg4.id), null);
    assert.ok(events.some((e) => e.payload?.watch?.id === wFg4.id && e.payload?.reason === "tab_closed"));

    mgr.close();
  });
});
