import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  BrowserBridge,
  CLOSED_FOREGROUND_TAB_TOMBSTONE_MS,
  MAX_BACKGROUND_TABS,
  MAX_FOREGROUND_TABS,
  isNetworkEntryFailed,
  normalizeComparableUrl,
  redactSensitiveText,
} from "../src/browser-bridge.mjs";
import { parseBrowserCtlArgs, runBrowserCtl } from "../src/browser-ctl.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BROWSER_CTL_PATH = path.resolve(__dirname, "..", "src", "browser-ctl.mjs");
const WORKBENCH_JS_PATH = path.resolve(__dirname, "..", "src", "ui", "workbench.js");
const WORKBENCH_CSS_PATH = path.resolve(__dirname, "..", "src", "ui", "workbench.css");
const MAIN_SWIFT_PATH = path.resolve(__dirname, "..", "macos", "main.swift");

function resolveWorkbenchGlobal(win) {
  if (win.AgentWorkbench) return win.AgentWorkbench;
  if (win.Workbench) return win.Workbench;
  const key = Object.keys(win).find((k) => /Workbench$/.test(k) && win[k] && typeof win[k].init === "function");
  return key ? win[key] : null;
}

function extractWorkbenchTokens(code) {
  return {
    nativeFlagKey:
      code.match(/window\.(__[A-Z0-9_]+_NATIVE_BROWSER__)/)?.[1] || "__WORKBENCH_NATIVE_BROWSER__",
    bgHostId:
      code.match(/getElementById\(["']([A-Za-z]+BgAutomationHost)["']\)/)?.[1] || "workbenchBgAutomationHost",
    bgIframeAttr:
      code.match(/setAttribute\(["'](data-[a-z]+-bg-iframe)["']/)?.[1] || "data-workbench-bg-iframe",
    msgPrefix: code.match(/type:\s*["']([a-z]+)-browser-cmd["']/)?.[1] || "workbench",
  };
}

function loadWorkbenchDevtools() {
  const code = fs.readFileSync(WORKBENCH_JS_PATH, "utf8");
  const storage = new Map();
  const sandbox = {
    window: { innerWidth: 1440, addEventListener() {} },
    document: {
      addEventListener() {},
      getElementById() { return null; },
      querySelector() { return null; },
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    URL,
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.window.window = sandbox.window;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: WORKBENCH_JS_PATH });
  return resolveWorkbenchGlobal(sandbox.window)._devtools;
}

function loadSwiftTelemetryHarness() {
  const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");
  const startMarker = 'private func buildTelemetryUserScript(chatId: String) -> String {';
  const startIdx = swiftSrc.indexOf(startMarker);
  assert.ok(startIdx >= 0, "buildTelemetryUserScript not found in macos/main.swift");
  const rawStart = swiftSrc.indexOf('#"""\n', startIdx);
  const rawEnd = swiftSrc.indexOf('\n"""#', rawStart);
  assert.ok(rawStart >= 0 && rawEnd > rawStart, "raw JS literal bounds not found in macos/main.swift");
  const jsSource = swiftSrc
    .slice(rawStart + '#"""\n'.length, rawEnd)
    .replace("\\#(chatIdLiteral)", JSON.stringify("chat_swift_test"));

  const listeners = new Map();
  const postedBatches = [];
  let poCallback = null;
  let now = 1700001000000;

  class MockPerformanceObserver {
    constructor(cb) {
      this.cb = cb;
      poCallback = cb;
    }
    observe() {}
  }

  const mockWindow = {
    location: { href: "https://chat-demo.dev.example.test/app" },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    webkit: {
      messageHandlers: {
        nativeBrowserInner: {
          postMessage(msg) {
            postedBatches.push(msg);
          },
        },
      },
    },
  };
  const mockDoc = {
    visibilityState: "visible",
    addEventListener() {},
  };
  const FakeDate = { now: () => now };
  const pendingTimers = [];
  const sandbox = {
    window: mockWindow,
    document: mockDoc,
    PerformanceObserver: MockPerformanceObserver,
    performance: { now: () => 0 },
    URL,
    Date: FakeDate,
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout(fn) {
      const id = pendingTimers.length + 1;
      pendingTimers.push({ id, fn, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = pendingTimers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  };
  mockWindow.window = mockWindow;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(jsSource, sandbox, { filename: "macos/main.swift#telemetry" });

  return {
    advanceTime(ms) {
      now += ms;
    },
    triggerResourceError(tagName, url) {
      for (const fn of listeners.get("error") || []) {
        fn({ target: { tagName, src: url, currentSrc: url, href: url } });
      }
    },
    triggerPerformanceResources(entries) {
      assert.equal(typeof poCallback, "function", "PerformanceObserver callback should be registered");
      poCallback({ getEntries: () => entries });
    },
    flushTimers() {
      for (const t of pendingTimers) {
        if (!t.cleared) {
          t.cleared = true;
          t.fn();
        }
      }
    },
    allEvents() {
      return postedBatches.flatMap((b) => b.events || []);
    },
    networkEvents() {
      return postedBatches.flatMap((b) => b.events || []).filter((e) => e.category === "network");
    },
  };
}

function runCliSubprocess(args, env = {}) {
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/_(BRIDGE_URL|CHAT_ID|MEMBER_ID|PREVIEW_DOMAIN|BROWSER_CTL)$/i.test(k)),
  );
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BROWSER_CTL_PATH, ...args],
      { env: { ...baseEnv, ...env }, timeout: 10000 },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      },
    );
  });
}

test("BrowserBridge ingests console/network telemetry with redaction, 4KB capping, dedup, ring buffers, filtering, and clearing", () => {
  const emitted = [];
  const bridge = new BrowserBridge({
    maxConsole: 12,
    maxNetwork: 12,
    logger: { log() {}, warn() {}, error() {} },
    onEvent: (type, payload) => emitted.push({ type, payload }),
  });

  const t0 = 1700000000000;
  const bigBody = "A".repeat(6000);

  // 1. Ingest console + network + navState, including sensitive tokens and 4KB+ payloads
  const summary1 = bridge.ingestTelemetry("chat_1", {
    navState: { url: "https://demo.dev.example.test/app", title: "Demo App", loading: false },
    events: [
      {
        category: "console",
        level: "error",
        text: "Auth failed with Bearer eyJhbGciOiJIUzI1NiJ9.supersecret and Cookie: sid=abc123; token=xyz",
        stack: "Error: boom\n    at app.js:12:3",
        source: "app.js:12",
        ts: t0,
      },
      {
        category: "console",
        level: "warn",
        text: "Deprecated API call",
        ts: t0 + 100,
      },
      {
        category: "console",
        level: "info",
        text: bigBody,
        ts: t0 + 200,
      },
      {
        category: "network",
        kind: "fetch",
        method: "POST",
        url: "https://demo.dev.example.test/api/login",
        status: 502,
        statusText: "Bad Gateway",
        ok: false,
        failed: true,
        durationMs: 42.7,
        requestBodyPreview: '{"access_token":"secret_tok_999","user":"alice"}',
        responseBodyPreview: `Authorization: Bearer topsecret123456\n${bigBody}`,
        ts: t0 + 300,
      },
      // Duplicate resource event for same URL within 1500ms -> MUST be deduplicated (and enrich transferSize)
      {
        category: "network",
        kind: "resource",
        method: "GET",
        url: "https://demo.dev.example.test/api/login",
        status: 502,
        transferSize: 512,
        initiatorType: "fetch",
        ts: t0 + 500,
      },
      // Resource arriving slightly BEFORE xhr for same URL -> xhr replaces redundant resource
      {
        category: "network",
        kind: "resource",
        method: "GET",
        url: "https://demo.dev.example.test/api/items",
        status: 200,
        ts: t0 + 600,
      },
      {
        category: "network",
        kind: "xhr",
        method: "GET",
        url: "https://demo.dev.example.test/api/items",
        status: 200,
        ok: true,
        failed: false,
        durationMs: 18,
        ts: t0 + 620,
      },
      // Distinct resource outside 1500ms window -> kept
      {
        category: "network",
        kind: "resource",
        method: "GET",
        url: "https://demo.dev.example.test/assets/font.woff2",
        status: 404,
        failed: true,
        initiatorType: "css",
        ts: t0 + 2500,
      },
      // Network error (status 0)
      {
        category: "network",
        kind: "fetch",
        method: "GET",
        url: "https://demo.dev.example.test/api/offline",
        status: 0,
        error: "TypeError: Failed to fetch",
        ts: t0 + 2600,
      },
    ],
  });

  assert.equal(summary1.url, "https://demo.dev.example.test/app");
  assert.equal(summary1.title, "Demo App");
  assert.equal(summary1.consoleTotal, 3);
  assert.equal(summary1.errorCount, 1);
  assert.equal(summary1.warnCount, 1);
  assert.equal(summary1.networkTotal, 4, "Resource duplicate within 1500ms should be deduped");
  assert.equal(summary1.failedNetworkCount, 3);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].type, "browser_telemetry");
  assert.equal(emitted[0].payload.addedConsole, 3);
  assert.equal(emitted[0].payload.addedNetwork, 4);

  // Verify redaction and 4KB capping
  const allConsole = bridge.getConsoleLogs("chat_1");
  assert.match(allConsole.entries[0].id, /^clog_\d+$/);
  assert.ok(!allConsole.entries[0].text.includes("supersecret"));
  assert.ok(!allConsole.entries[0].text.includes("abc123"));
  assert.match(allConsole.entries[0].text, /Bearer \[REDACTED\]/);
  assert.match(allConsole.entries[0].text, /Cookie: \[REDACTED\]/);
  assert.ok(allConsole.entries[2].text.length <= 4096);
  assert.ok(allConsole.entries[2].text.endsWith("...[truncated]"));

  const allNet = bridge.getNetworkLogs("chat_1");
  const loginReq = allNet.entries.find((e) => e.url.endsWith("/api/login"));
  assert.ok(loginReq);
  assert.match(loginReq.id, /^nlog_\d+$/);
  assert.equal(loginReq.transferSize, 512, "Enriched transferSize from deduplicated resource event");
  assert.ok(!loginReq.requestBodyPreview.includes("secret_tok_999"));
  assert.ok(!loginReq.responseBodyPreview.includes("topsecret123456"));
  assert.ok(loginReq.responseBodyPreview.length <= 4096);

  // Verify console filtering (level, q, since, limit)
  const errOnly = bridge.getConsoleLogs("chat_1", { level: "error" });
  assert.equal(errOnly.entries.length, 1);
  assert.equal(errOnly.errorCount, 1);
  const qFiltered = bridge.getConsoleLogs("chat_1", { q: "deprecated" });
  assert.equal(qFiltered.entries.length, 1);
  assert.equal(qFiltered.entries[0].level, "warn");
  const sinceFiltered = bridge.getConsoleLogs("chat_1", { since: t0 + 150 });
  assert.equal(sinceFiltered.entries.length, 1);
  assert.equal(sinceFiltered.entries[0].level, "info");

  // Verify network filtering (failedOnly, kind, status exact & class, filter)
  assert.equal(bridge.getNetworkLogs("chat_1", { failedOnly: true }).entries.length, 3);
  assert.equal(bridge.getNetworkLogs("chat_1", { status: "502" }).entries.length, 1);
  assert.equal(bridge.getNetworkLogs("chat_1", { status: "5xx" }).entries.length, 1);
  assert.equal(bridge.getNetworkLogs("chat_1", { status: "4xx" }).entries.length, 1);
  assert.equal(bridge.getNetworkLogs("chat_1", { status: "2xx" }).entries.length, 1);
  assert.equal(bridge.getNetworkLogs("chat_1", { status: "err" }).entries.length, 1);
  assert.equal(bridge.getNetworkLogs("chat_1", { kind: "xhr" }).entries.length, 1);
  assert.equal(bridge.getNetworkLogs("chat_1", { kind: "api" }).entries.length, 3);
  assert.equal(bridge.getNetworkLogs("chat_1", { filter: "woff2" }).entries.length, 1);

  // Ring buffer eviction at maxConsole=12 / maxNetwork=12
  bridge.ingestTelemetry("chat_1", {
    events: Array.from({ length: 15 }, (_, i) => ({
      category: "console",
      level: "log",
      text: `msg-${i}`,
      ts: t0 + 3000 + i,
    })),
  });
  const afterRing = bridge.getConsoleLogs("chat_1");
  assert.equal(afterRing.entries.length, 12);
  assert.equal(afterRing.entries[0].text, "msg-3");
  assert.equal(afterRing.entries[11].text, "msg-14");

  // Scope clearing emits explicit clearedScope while ingestTelemetry omits it
  assert.equal("clearedScope" in emitted[0].payload, false, "ingestTelemetry must not emit clearedScope");

  const afterClearConsole = bridge.clearTelemetry("chat_1", { scope: "console" });
  assert.equal(afterClearConsole.consoleTotal, 0);
  assert.equal(afterClearConsole.networkTotal, 4);
  assert.equal(emitted[emitted.length - 1].payload.clearedScope, "console");

  const afterClearNet = bridge.clearTelemetry("chat_1", { scope: "network" });
  assert.equal(afterClearNet.networkTotal, 0);
  assert.equal(emitted[emitted.length - 1].payload.clearedScope, "network");

  bridge.clearTelemetry("chat_1");
  assert.equal(emitted[emitted.length - 1].payload.clearedScope, "all");

  // Standalone redaction check
  assert.equal(redactSensitiveText("Authorization: Basic dXNlcjpwYXNzMTIz"), "Authorization: [REDACTED]");
});

test("BrowserBridge command dispatch handles resolve, duplicate ignore, error, 503 no-client, 504 timeout, clearChat, and close", async () => {
  let clients = 0;
  const sentCmds = [];
  const bridge = new BrowserBridge({
    getClientCount: () => clients,
    broadcastSse: (event, payload) => sentCmds.push({ event, payload }),
    defaultTimeoutMs: 120,
    logger: { log() {}, warn() {}, error() {} },
  });

  // 1. No connected UI client -> 503
  await assert.rejects(
    () => bridge.dispatchCommand("chat_a", { action: "state" }),
    (err) => err instanceof Error && err.statusCode === 503 && err.message.includes("当前没有已连接的控制台窗口"),
  );

  // 2. Successful dispatch + first resolve wins + duplicate resolve ignored + navState updated
  clients = 1;
  const p1 = bridge.dispatchCommand("chat_a", { action: "navigate", params: { url: "https://a.test" } });
  assert.equal(sentCmds.length, 1);
  assert.equal(sentCmds[0].event, "browser_cmd");
  const cmdId1 = sentCmds[0].payload.cmdId;
  assert.match(cmdId1, /^bcmd_/);

  assert.equal(
    bridge.resolveCommandResult(cmdId1, { ok: true, result: { url: "https://a.test/home", title: "Home" } }),
    true,
  );
  // Duplicate result safely ignored
  assert.equal(bridge.resolveCommandResult(cmdId1, { ok: false, error: "late duplicate" }), false);
  const res1 = await p1;
  assert.deepEqual(res1, { url: "https://a.test/home", title: "Home" });
  assert.equal(bridge.getSummary("chat_a").url, "https://a.test/home");

  // 3. Error resolution rejects caller
  const pErr = bridge.dispatchCommand("chat_a", { action: "click", params: { selector: "#missing" } });
  const cmdIdErr = sentCmds[1].payload.cmdId;
  assert.equal(bridge.resolveCommandResult(cmdIdErr, { ok: false, error: "Element not found: #missing" }), true);
  await assert.rejects(() => pErr, /Element not found: #missing/);

  // 4. Timeout -> 504, and subsequent resolve returns false
  const pTimeout = bridge.dispatchCommand("chat_a", { action: "wait_for", params: { text: "never" }, timeoutMs: 100 });
  const cmdIdTimeout = sentCmds[2].payload.cmdId;
  await assert.rejects(
    () => pTimeout,
    (err) => err instanceof Error && err.statusCode === 504 && /timed out/i.test(err.message),
  );
  assert.equal(bridge.resolveCommandResult(cmdIdTimeout, { ok: true, result: {} }), false);

  // 5. clearChat rejects pending commands for that chat only
  bridge.ingestTelemetry("chat_b", { events: [{ category: "console", level: "log", text: "keep" }] });
  const pClearA = bridge.dispatchCommand("chat_a", { action: "dom", timeoutMs: 5000 });
  const pKeepB = bridge.dispatchCommand("chat_b", { action: "dom", timeoutMs: 5000 });
  const cmdIdB = sentCmds[sentCmds.length - 1].payload.cmdId;
  bridge.clearChat("chat_a");
  await assert.rejects(() => pClearA, /cleared/);
  assert.equal(bridge.getSummary("chat_a").consoleTotal, 0);
  assert.equal(bridge.resolveCommandResult(cmdIdB, { ok: true, result: { ok: true } }), true);
  assert.deepEqual(await pKeepB, { ok: true });

  // 6. close() rejects all pending commands cleanly
  const pClose = bridge.dispatchCommand("chat_b", { action: "state", timeoutMs: 5000 });
  bridge.close();
  await assert.rejects(() => pClose, /closed/);
});

test("parseBrowserCtlArgs parses all subcommands, env overrides, and rejects invalid arguments", () => {
  const env = { WORKBENCH_BRIDGE_URL: "http://127.0.0.1:19999/", WORKBENCH_CHAT_ID: "chat_env_1" };

  assert.equal(parseBrowserCtlArgs(["--help"], env).help, true);

  const st = parseBrowserCtlArgs(["state", "--live"], env);
  assert.equal(st.method, "GET");
  assert.equal(st.url, "http://127.0.0.1:19999/api/chats/chat_env_1/browser/state?live=1");

  const nav = parseBrowserCtlArgs(["--chat", "chat_override", "navigate", "https://foo.dev", "--wait", "400", "--timeout", "12000"], env);
  assert.equal(nav.method, "POST");
  assert.equal(nav.url, "http://127.0.0.1:19999/api/chats/chat_override/browser/command");
  assert.deepEqual(nav.body, {
    action: "navigate",
    params: { url: "https://foo.dev", waitMs: 400, timeoutMs: 12000 },
    timeoutMs: 17400,
  });

  assert.equal(parseBrowserCtlArgs(["reload"], env).body.action, "reload");
  assert.equal(parseBrowserCtlArgs(["back"], env).body.action, "back");
  assert.equal(parseBrowserCtlArgs(["forward"], env).body.action, "forward");

  const cGet = parseBrowserCtlArgs(["console", "--level", "error", "--q", "boom", "--limit", "25", "--since", "1000"], env);
  assert.equal(cGet.method, "GET");
  assert.equal(cGet.url, "http://127.0.0.1:19999/api/chats/chat_env_1/browser/console?level=error&q=boom&limit=25&since=1000");

  const cClear = parseBrowserCtlArgs(["console", "--clear"], env);
  assert.equal(cClear.method, "DELETE");
  assert.equal(cClear.url, "http://127.0.0.1:19999/api/chats/chat_env_1/browser/console");

  const nGet = parseBrowserCtlArgs(["network", "--failed", "--kind=fetch", "--filter", "/api", "--status", "5xx", "--limit", "50"], env);
  assert.equal(nGet.method, "GET");
  assert.equal(nGet.url, "http://127.0.0.1:19999/api/chats/chat_env_1/browser/network?failed=1&kind=fetch&filter=%2Fapi&status=5xx&limit=50");

  const nClear = parseBrowserCtlArgs(["network", "--clear"], env);
  assert.equal(nClear.method, "DELETE");

  assert.deepEqual(parseBrowserCtlArgs(["click", "--selector", "button.save"], env).body, {
    action: "click",
    params: { selector: "button.save" },
  });
  assert.deepEqual(parseBrowserCtlArgs(["click", "--x", "120", "--y", "340"], env).body, {
    action: "click",
    params: { x: 120, y: 340 },
  });

  assert.deepEqual(parseBrowserCtlArgs(["type", "--selector", "#q", "--text", "hello", "--clear", "--enter"], env).body, {
    action: "type",
    params: { selector: "#q", text: "hello", clear: true, pressEnter: true },
  });
  assert.deepEqual(parseBrowserCtlArgs(["fill", "--selector", "#q", "--text", "world"], env).body, {
    action: "fill",
    params: { selector: "#q", text: "world", clear: true, pressEnter: false },
  });

  assert.deepEqual(parseBrowserCtlArgs(["select", "--selector", "#role", "--value", "admin"], env).body, {
    action: "select",
    params: { selector: "#role", value: "admin" },
  });

  assert.deepEqual(parseBrowserCtlArgs(["scroll", "--selector", ".list", "--delta-y", "-250"], env).body, {
    action: "scroll",
    params: { selector: ".list", deltaY: -250 },
  });

  assert.deepEqual(parseBrowserCtlArgs(["press", "Escape", "--selector", "#modal"], env).body, {
    action: "press_key",
    params: { key: "Escape", selector: "#modal" },
  });

  assert.deepEqual(parseBrowserCtlArgs(["wait", "--text", "Loaded", "--timeout", "8000"], env).body, {
    action: "wait_for",
    params: { text: "Loaded", timeoutMs: 8000 },
    timeoutMs: 11000,
  });

  assert.deepEqual(parseBrowserCtlArgs(["dom", "--selector", "main", "--mode", "text", "--max-chars", "5000"], env).body, {
    action: "dom",
    params: { mode: "text", selector: "main", maxChars: 5000 },
  });

  assert.deepEqual(parseBrowserCtlArgs(["eval", "document.title"], env).body, {
    action: "eval",
    params: { expression: "document.title" },
  });

  assert.deepEqual(parseBrowserCtlArgs(["screenshot", "--title", "Login Page", "--linked-test", "res_1"], env).body, {
    action: "screenshot",
    params: { title: "Login Page", linkedTestId: "res_1" },
  });

  // Validation errors
  assert.throws(() => parseBrowserCtlArgs(["state"], {}), /Missing chatId/);
  assert.throws(() => parseBrowserCtlArgs(["navigate"], env), /requires a URL/);
  assert.throws(() => parseBrowserCtlArgs(["click"], env), /click requires/);
  assert.throws(() => parseBrowserCtlArgs(["type", "--selector", "#a"], env), /requires --text/);
  assert.throws(() => parseBrowserCtlArgs(["wait"], env), /wait requires/);
  assert.throws(() => parseBrowserCtlArgs(["eval"], env), /eval requires/);
  assert.throws(() => parseBrowserCtlArgs(["bogus"], env), /Unknown browser-ctl command/);
});

test("browser-ctl end-to-end roundtrip against mock HTTP server + BrowserBridge (including CLI subprocess)", async () => {
  const bridge = new BrowserBridge({
    getClientCount: () => 1,
    broadcastSse: (_ev, { cmdId, action, params }) => {
      // Simulate connected UI immediately executing command and posting result
      setTimeout(() => {
        if (action === "eval" && params.expression === "throw") {
          bridge.resolveCommandResult(cmdId, { ok: false, error: "ReferenceError: bad" });
        } else {
          bridge.resolveCommandResult(cmdId, {
            ok: true,
            result: { executed: action, params, url: "https://app.dev.example.test/", title: "App" },
          });
        }
      }, 5);
    },
    logger: { log() {}, warn() {}, error() {} },
  });

  bridge.ingestTelemetry("chat_e2e", {
    navState: { url: "https://app.dev.example.test/", title: "App", loading: false },
    events: [
      { category: "console", level: "error", text: "Uncaught TypeError: boom", ts: 1000 },
      { category: "network", kind: "fetch", method: "GET", url: "https://app.dev.example.test/api/fail", status: 500, failed: true, ts: 1100 },
    ],
  });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    let rawBody = "";
    for await (const chunk of req) rawBody += chunk.toString("utf8");
    const body = rawBody ? JSON.parse(rawBody) : {};

    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    try {
      const m = u.pathname.match(/^\/api\/chats\/([^/]+)\/browser\/(state|console|network|command)$/);
      if (!m) return send(404, { ok: false, error: "Not Found" });
      const chatId = decodeURIComponent(m[1]);
      const endpoint = m[2];

      if (endpoint === "state" && req.method === "GET") {
        const summary = bridge.getSummary(chatId);
        if (u.searchParams.get("live") === "1") {
          const live = await bridge.dispatchCommand(chatId, { action: "state" });
          return send(200, { ok: true, summary, live });
        }
        return send(200, { ok: true, summary });
      }
      if (endpoint === "console") {
        if (req.method === "DELETE") return send(200, { ok: true, summary: bridge.clearTelemetry(chatId, { scope: "console" }) });
        const logs = bridge.getConsoleLogs(chatId, {
          level: u.searchParams.get("level") || "all",
          q: u.searchParams.get("q") || "",
          limit: Number(u.searchParams.get("limit") || 100),
          since: Number(u.searchParams.get("since") || 0),
        });
        return send(200, { ok: true, ...logs, summary: bridge.getSummary(chatId) });
      }
      if (endpoint === "network") {
        if (req.method === "DELETE") return send(200, { ok: true, summary: bridge.clearTelemetry(chatId, { scope: "network" }) });
        const logs = bridge.getNetworkLogs(chatId, {
          failedOnly: u.searchParams.get("failed") === "1",
          kind: u.searchParams.get("kind") || "all",
          filter: u.searchParams.get("filter") || "",
          status: u.searchParams.get("status") || "",
          limit: Number(u.searchParams.get("limit") || 100),
        });
        return send(200, { ok: true, ...logs, summary: bridge.getSummary(chatId) });
      }
      if (endpoint === "command" && req.method === "POST") {
        const result = await bridge.dispatchCommand(chatId, body);
        return send(200, { ok: true, result });
      }
      return send(405, { ok: false, error: "Method Not Allowed" });
    } catch (err) {
      return send(err.statusCode || 500, { ok: false, error: err.message });
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const cliEnv = { WORKBENCH_BRIDGE_URL: baseUrl, WORKBENCH_CHAT_ID: "chat_e2e" };

  try {
    // 1. runBrowserCtl roundtrips
    const consoleRes = await runBrowserCtl(["console", "--level", "error", "--q", "boom"], { env: cliEnv });
    assert.equal(consoleRes.ok, true);
    assert.equal(consoleRes.entries.length, 1);

    const netRes = await runBrowserCtl(["network", "--failed", "--status", "5xx"], { env: cliEnv });
    assert.equal(netRes.ok, true);
    assert.equal(netRes.entries.length, 1);

    const liveState = await runBrowserCtl(["state", "--live"], { env: cliEnv });
    assert.equal(liveState.ok, true);
    assert.equal(liveState.live.executed, "state");

    const navRes = await runBrowserCtl(["navigate", "https://app.dev.example.test/settings", "--wait", "100"], { env: cliEnv });
    assert.equal(navRes.result.executed, "navigate");
    assert.equal(navRes.result.params.waitMs, 100);

    const clearNet = await runBrowserCtl(["network", "--clear"], { env: cliEnv });
    assert.equal(clearNet.summary.networkTotal, 0);

    // 2. Real CLI subprocess execution: success (exit 0, valid JSON on stdout)
    const okSub = await runCliSubprocess(["click", "--text", "Submit"], cliEnv);
    assert.equal(okSub.code, 0);
    const parsedOk = JSON.parse(okSub.stdout);
    assert.equal(parsedOk.ok, true);
    assert.equal(parsedOk.result.executed, "click");
    assert.equal(parsedOk.result.params.text, "Submit");

    // 3. Real CLI subprocess execution: error (exit 1, JSON error on stderr)
    const errSub = await runCliSubprocess(["eval", "throw"], cliEnv);
    assert.equal(errSub.code, 1);
    const parsedErr = JSON.parse(errSub.stderr);
    assert.equal(parsedErr.ok, false);
    assert.match(parsedErr.error, /ReferenceError: bad/);
  } finally {
    bridge.close();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }
});

test("BrowserBridge does not flag WKWebView status-0 resources as failed and reconciles same-URL resource errors", () => {
  const bridge = new BrowserBridge({ logger: { log() {}, warn() {}, error() {} } });
  const t0 = 1700002000000;

  assert.equal(isNetworkEntryFailed({ kind: "resource", status: 0, ok: true, failed: false }), false);
  assert.equal(isNetworkEntryFailed({ kind: "resource", status: 0, ok: false, failed: true }), true);
  assert.equal(isNetworkEntryFailed({ kind: "resource", status: 404, failed: false }), true);
  assert.equal(isNetworkEntryFailed({ kind: "fetch", status: 0, failed: false }), true);
  assert.equal(isNetworkEntryFailed({ kind: "xhr", status: 0 }), true);

  // 1. Healthy WKWebView Vite ESM modules (status 0, failed false) are not failures and excluded from --status err
  const s1 = bridge.ingestTelemetry("chat_wk", {
    events: [
      {
        category: "network",
        kind: "resource",
        method: "GET",
        url: "https://chat-demo.dev.example.test/src/main.tsx",
        status: 0,
        ok: true,
        failed: false,
        durationMs: 12,
        initiatorType: "script",
        ts: t0,
      },
      {
        category: "network",
        kind: "resource",
        method: "GET",
        url: "https://chat-demo.dev.example.test/src/App.tsx",
        status: 0,
        ok: true,
        failed: false,
        durationMs: 9,
        initiatorType: "script",
        ts: t0 + 10,
      },
    ],
  });
  assert.equal(s1.networkTotal, 2);
  assert.equal(s1.failedNetworkCount, 0);
  assert.equal(bridge.getNetworkLogs("chat_wk", { failedOnly: true }).entries.length, 0);
  assert.equal(bridge.getNetworkLogs("chat_wk", { status: "err" }).entries.length, 0);
  assert.equal(bridge.getNetworkLogs("chat_wk", { status: "0" }).entries.length, 2);

  // 2. Order A: DOM error (failed: true, status: 0) then PerformanceObserver (status: 0, failed: false) -> stays failed, enriched, no duplicate
  bridge.ingestTelemetry("chat_wk", {
    events: [
      {
        category: "network",
        kind: "resource",
        url: "https://chat-demo.dev.example.test/broken-a.js",
        status: 0,
        ok: false,
        failed: true,
        error: "Resource failed to load",
        initiatorType: "script",
        ts: t0 + 100,
      },
      {
        category: "network",
        kind: "resource",
        url: "https://chat-demo.dev.example.test/broken-a.js",
        status: 0,
        ok: true,
        failed: false,
        durationMs: 27,
        transferSize: 180,
        initiatorType: "script",
        ts: t0 + 140,
      },
    ],
  });
  const brokenA = bridge.getNetworkLogs("chat_wk", { filter: "broken-a.js" }).entries;
  assert.equal(brokenA.length, 1);
  assert.equal(brokenA[0].failed, true);
  assert.equal(brokenA[0].ok, false);
  assert.equal(brokenA[0].durationMs, 27);
  assert.equal(brokenA[0].transferSize, 180);

  // 3. Order B: PerformanceObserver (status: 0, failed: false) then DOM error (failed: true, status: 0) -> upgraded in-place, no duplicate
  bridge.ingestTelemetry("chat_wk", {
    events: [
      {
        category: "network",
        kind: "resource",
        url: "https://chat-demo.dev.example.test/broken-b.js",
        status: 0,
        ok: true,
        failed: false,
        durationMs: 19,
        initiatorType: "other",
        ts: t0 + 200,
      },
    ],
  });
  bridge.ingestTelemetry("chat_wk", {
    events: [
      {
        category: "network",
        kind: "resource",
        url: "https://chat-demo.dev.example.test/broken-b.js",
        status: 0,
        ok: false,
        failed: true,
        error: "Resource failed to load",
        initiatorType: "script",
        ts: t0 + 240,
      },
    ],
  });
  const brokenB = bridge.getNetworkLogs("chat_wk", { filter: "broken-b.js" }).entries;
  assert.equal(brokenB.length, 1);
  assert.equal(brokenB[0].failed, true);
  assert.equal(brokenB[0].durationMs, 19);
  assert.equal(brokenB[0].initiatorType, "script");

  // 4. Order C & D: DOM error (status: 0) + PerformanceObserver (status: 404) in either order -> single 404 entry
  bridge.ingestTelemetry("chat_wk", {
    events: [
      {
        category: "network",
        kind: "resource",
        url: "https://chat-demo.dev.example.test/broken-c.js",
        status: 0,
        ok: false,
        failed: true,
        error: "Resource failed to load",
        ts: t0 + 300,
      },
      {
        category: "network",
        kind: "resource",
        url: "https://chat-demo.dev.example.test/broken-c.js",
        status: 404,
        ok: false,
        failed: true,
        durationMs: 21,
        error: "HTTP 404",
        ts: t0 + 320,
      },
      {
        category: "network",
        kind: "resource",
        url: "https://chat-demo.dev.example.test/broken-d.js",
        status: 404,
        ok: false,
        failed: true,
        durationMs: 33,
        error: "HTTP 404",
        ts: t0 + 400,
      },
      {
        category: "network",
        kind: "resource",
        url: "https://chat-demo.dev.example.test/broken-d.js",
        status: 0,
        ok: false,
        failed: true,
        error: "Resource failed to load",
        ts: t0 + 415,
      },
    ],
  });
  const brokenC = bridge.getNetworkLogs("chat_wk", { filter: "broken-c.js" }).entries;
  const brokenD = bridge.getNetworkLogs("chat_wk", { filter: "broken-d.js" }).entries;
  assert.equal(brokenC.length, 1);
  assert.equal(brokenC[0].status, 404);
  assert.equal(brokenC[0].durationMs, 21);
  assert.equal(brokenD.length, 1);
  assert.equal(brokenD[0].status, 404);
  assert.equal(brokenD[0].durationMs, 33);

  // 5. Order E: Failed resource followed by genuine HTTP 200 retry -> NOT merged
  bridge.ingestTelemetry("chat_wk", {
    events: [
      {
        category: "network",
        kind: "resource",
        url: "https://chat-demo.dev.example.test/retry.js",
        status: 0,
        ok: false,
        failed: true,
        error: "Resource failed to load",
        ts: t0 + 500,
      },
      {
        category: "network",
        kind: "resource",
        url: "https://chat-demo.dev.example.test/retry.js",
        status: 200,
        ok: true,
        failed: false,
        durationMs: 15,
        ts: t0 + 650,
      },
    ],
  });
  const retryEntries = bridge.getNetworkLogs("chat_wk", { filter: "retry.js" }).entries;
  assert.equal(retryEntries.length, 2);
  assert.equal(retryEntries[0].failed, true);
  assert.equal(retryEntries[1].failed, false);
  assert.equal(retryEntries[1].status, 200);

  // Total failed entries: broken-a, broken-b, broken-c, broken-d, retry(1st) = 5; status=err matches status-0 failures (a, b, retry) + 404 with error text (c, d)
  assert.equal(bridge.getSummary("chat_wk").failedNetworkCount, 5);
  assert.equal(bridge.getNetworkLogs("chat_wk", { failedOnly: true }).entries.length, 5);
  assert.equal(bridge.getNetworkLogs("chat_wk", { status: "err" }).entries.length, 5);
});

test("workbench.js Network DevTools treats WKWebView status-0 resources as neutral (—) while preserving real errors", () => {
  const dt = loadWorkbenchDevtools();

  // 1. Unified failure detection & status badge presentation
  assert.equal(dt.isNetworkEntryFailed({ kind: "resource", status: 0, ok: true, failed: false }), false);
  assert.deepEqual({ ...dt.getNetworkStatusPresentation({ kind: "resource", status: 0, ok: true, failed: false }) }, {
    st: 0,
    isFail: false,
    statusCls: "s-other",
    statusLabel: "—",
  });

  assert.equal(dt.isNetworkEntryFailed({ kind: "resource", status: 0, ok: false, failed: true }), true);
  assert.deepEqual({ ...dt.getNetworkStatusPresentation({ kind: "resource", status: 0, ok: false, failed: true }) }, {
    st: 0,
    isFail: true,
    statusCls: "s-err",
    statusLabel: "ERR",
  });

  assert.equal(dt.isNetworkEntryFailed({ kind: "fetch", status: 0, failed: false }), true);
  assert.deepEqual({ ...dt.getNetworkStatusPresentation({ kind: "fetch", status: 0, failed: false }) }, {
    st: 0,
    isFail: true,
    statusCls: "s-err",
    statusLabel: "ERR",
  });

  assert.deepEqual({ ...dt.getNetworkStatusPresentation({ kind: "fetch", status: 200, ok: true, failed: false }) }, {
    st: 200,
    isFail: false,
    statusCls: "s-2xx",
    statusLabel: "200",
  });
  assert.deepEqual({ ...dt.getNetworkStatusPresentation({ kind: "resource", status: 304, ok: true, failed: false }) }, {
    st: 304,
    isFail: false,
    statusCls: "s-3xx",
    statusLabel: "304",
  });
  assert.deepEqual({ ...dt.getNetworkStatusPresentation({ kind: "fetch", status: 502, ok: false, failed: true }) }, {
    st: 502,
    isFail: true,
    statusCls: "s-err",
    statusLabel: "502",
  });

  // 2. Healthy Vite ESM modules produce zero failed counts, neutral badge, and empty anomaly quote
  const healthyBrowser = {
    url: "https://chat-demo.dev.example.test/",
    devtoolsTab: "network",
    networkFilter: "all",
    networkSearch: "",
    expandedLogIds: new Set(),
    consoleLogs: [],
    networkLogs: [
      { _lid: "r1", kind: "resource", method: "GET", url: "https://chat-demo.dev.example.test/src/main.tsx", status: 0, ok: true, failed: false, durationMs: 11 },
      { _lid: "r2", kind: "resource", method: "GET", url: "https://chat-demo.dev.example.test/@vite/client", status: 0, ok: true, failed: false, durationMs: 4 },
    ],
  };
  const healthyCounts = dt.getDevtoolsCounts(healthyBrowser);
  assert.equal(healthyCounts.networkTotal, 2);
  assert.equal(healthyCounts.failedNetCount, 0);
  assert.equal(healthyCounts.problemCount, 0);

  const healthyAllHtml = dt.renderDevtoolsListHtml(healthyBrowser);
  assert.match(healthyAllHtml, /wb-dt-status s-other">—<\/span>/);
  assert.ok(!healthyAllHtml.includes("s-err"));
  assert.ok(!healthyAllHtml.includes("is-failed"));
  assert.ok(!healthyAllHtml.includes(">ERR<"));

  const healthyFailedHtml = dt.renderDevtoolsListHtml({ ...healthyBrowser, networkFilter: "failed" });
  assert.match(healthyFailedHtml, /当前筛选条件下无网络请求/);
  assert.equal(dt.formatFailedNetworkQuote(healthyBrowser), "");

  // 3. Mixed logs: counts, failed filter, styling, and dt-quote-net include ONLY real failures
  const mixedBrowser = {
    ...healthyBrowser,
    networkLogs: [
      ...healthyBrowser.networkLogs,
      { _lid: "f200", kind: "fetch", method: "GET", url: "https://chat-demo.dev.example.test/api/ok", status: 200, ok: true, failed: false },
      { _lid: "rfail", kind: "resource", method: "GET", url: "https://chat-demo.dev.example.test/missing.js", status: 0, ok: false, failed: true, error: "Resource failed to load" },
      { _lid: "ferr", kind: "fetch", method: "POST", url: "https://chat-demo.dev.example.test/api/offline", status: 0, ok: false, failed: true, error: "Failed to fetch" },
      { _lid: "f502", kind: "fetch", method: "GET", url: "https://chat-demo.dev.example.test/api/bad", status: 502, ok: false, failed: true, error: "HTTP 502" },
    ],
  };
  const mixedCounts = dt.getDevtoolsCounts(mixedBrowser);
  assert.equal(mixedCounts.networkTotal, 6);
  assert.equal(mixedCounts.failedNetCount, 3);
  assert.equal(mixedCounts.problemCount, 3);

  const failedOnlyHtml = dt.renderDevtoolsListHtml({ ...mixedBrowser, networkFilter: "failed" });
  assert.ok(!failedOnlyHtml.includes("main.tsx"));
  assert.ok(!failedOnlyHtml.includes("/api/ok"));
  assert.ok(failedOnlyHtml.includes("missing.js"));
  assert.ok(failedOnlyHtml.includes("/api/offline"));
  assert.ok(failedOnlyHtml.includes("/api/bad"));
  assert.match(failedOnlyHtml, /wb-dt-row is-failed" data-dt-row="rfail"/);
  assert.match(failedOnlyHtml, /wb-dt-status s-err">ERR<\/span>/);
  assert.match(failedOnlyHtml, /wb-dt-status s-err">502<\/span>/);

  const quote = dt.formatFailedNetworkQuote(mixedBrowser);
  assert.ok(!quote.includes("main.tsx"));
  assert.ok(!quote.includes("/api/ok"));
  assert.match(quote, /\[ERR\] GET https:\/\/chat-demo\.dev\.example\.test\/missing\.js/);
  assert.match(quote, /\[ERR\] POST https:\/\/chat-demo\.dev\.example\.test\/api\/offline/);
  assert.match(quote, /\[502\] GET https:\/\/chat-demo\.dev\.example\.test\/api\/bad/);

  // 4. Local reconciliation merges same-URL resource error & PerformanceObserver timing without duplicates
  const logs = [
    { kind: "resource", url: "https://chat-demo.dev.example.test/x.js", status: 0, ok: true, failed: false, durationMs: 14, ts: 1000 },
  ];
  assert.equal(
    dt.reconcileResourceNetworkLog(logs, {
      kind: "resource",
      url: "https://chat-demo.dev.example.test/x.js",
      status: 0,
      ok: false,
      failed: true,
      error: "Resource failed to load",
      ts: 1050,
    }),
    true,
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0].failed, true);
  assert.equal(logs[0].durationMs, 14);
});

test("macos/main.swift telemetry script avoids duplicate/overwrite between resource error and PerformanceObserver", () => {
  const h = loadSwiftTelemetryHarness();

  // 1. Healthy WKWebView resource without responseStatus -> status 0, ok true, failed false
  h.triggerPerformanceResources([
    { name: "https://chat-demo.dev.example.test/src/main.tsx", initiatorType: "script", duration: 15, transferSize: 0 },
  ]);
  h.flushTimers();
  assert.equal(h.networkEvents().length, 1);
  assert.equal(h.networkEvents()[0].status, 0);
  assert.equal(h.networkEvents()[0].ok, true);
  assert.equal(h.networkEvents()[0].failed, false);

  // 2. DOM error fires BEFORE PerformanceObserver (status undefined -> 0): trailing non-failed entry is suppressed
  h.advanceTime(100);
  const urlErrFirst = "https://chat-demo.dev.example.test/fail-first.js";
  h.triggerResourceError("SCRIPT", urlErrFirst);
  h.advanceTime(20);
  h.triggerPerformanceResources([
    { name: urlErrFirst, initiatorType: "script", duration: 9, transferSize: 0 },
  ]);
  h.flushTimers();
  const errFirstEvents = h.networkEvents().filter((e) => e.url === urlErrFirst);
  assert.equal(errFirstEvents.length, 1);
  assert.equal(errFirstEvents[0].failed, true);
  assert.equal(errFirstEvents[0].status, 0);

  // 3. PerformanceObserver (status undefined -> 0) fires BEFORE DOM error while queued: upgraded in-place, no duplicate
  h.advanceTime(100);
  const urlPoFirst = "https://chat-demo.dev.example.test/po-first.js";
  h.triggerPerformanceResources([
    { name: urlPoFirst, initiatorType: "other", duration: 31, transferSize: 0 },
  ]);
  h.advanceTime(15);
  h.triggerResourceError("SCRIPT", urlPoFirst);
  h.flushTimers();
  const poFirstEvents = h.networkEvents().filter((e) => e.url === urlPoFirst);
  assert.equal(poFirstEvents.length, 1);
  assert.equal(poFirstEvents[0].failed, true);
  assert.equal(poFirstEvents[0].ok, false);
  assert.equal(poFirstEvents[0].durationMs, 31);
  assert.equal(poFirstEvents[0].initiatorType, "script");

  // 4. Confirmed HTTP 200 in queue is NOT overwritten if a subsequent load of the same URL fails
  h.advanceTime(100);
  const urlOkThenErr = "https://chat-demo.dev.example.test/ok-then-fail.js";
  h.triggerPerformanceResources([
    { name: urlOkThenErr, initiatorType: "script", responseStatus: 200, duration: 8, transferSize: 120 },
  ]);
  h.advanceTime(10);
  h.triggerResourceError("SCRIPT", urlOkThenErr);
  h.flushTimers();
  const okThenErrEvents = h.networkEvents().filter((e) => e.url === urlOkThenErr);
  assert.equal(okThenErrEvents.length, 2);
  assert.equal(okThenErrEvents[0].status, 200);
  assert.equal(okThenErrEvents[0].failed, false);
  assert.equal(okThenErrEvents[1].status, 0);
  assert.equal(okThenErrEvents[1].failed, true);

  // 5. Retry returning HTTP 200 after a DOM error is NOT suppressed
  h.advanceTime(100);
  const urlRetryOk = "https://chat-demo.dev.example.test/retry-ok.js";
  h.triggerResourceError("SCRIPT", urlRetryOk);
  h.advanceTime(80);
  h.triggerPerformanceResources([
    { name: urlRetryOk, initiatorType: "script", responseStatus: 200, duration: 12, transferSize: 256 },
  ]);
  h.flushTimers();
  const retryOkEvents = h.networkEvents().filter((e) => e.url === urlRetryOk);
  assert.equal(retryOkEvents.length, 2);
  assert.equal(retryOkEvents[0].failed, true);
  assert.equal(retryOkEvents[1].failed, false);
  assert.equal(retryOkEvents[1].status, 200);
});

// ==================== Background Automation (Zero-Interference) Regression Suite ====================

function createMockClassList() {
  const set = new Set();
  return {
    add(...cls) {
      for (const c of cls) if (c) set.add(String(c));
    },
    remove(...cls) {
      for (const c of cls) set.delete(String(c));
    },
    toggle(c, force) {
      const key = String(c);
      if (force === undefined) {
        if (set.has(key)) {
          set.delete(key);
          return false;
        }
        set.add(key);
        return true;
      }
      if (force) {
        set.add(key);
        return true;
      }
      set.delete(key);
      return false;
    },
    contains(c) {
      return set.has(String(c));
    },
    toArray() {
      return [...set];
    },
  };
}

function createMockElement(tagName, { onIframeSrcSet = null } = {}) {
  const tag = String(tagName || "div").toUpperCase();
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  const classList = createMockClassList();
  let _id = "";
  let _innerHTML = "";
  let _textContent = "";
  let _src = "";
  const styleObj = {
    cssText: "",
    setProperty(k, v) {
      this[k] = String(v);
    },
    removeProperty(k) {
      delete this[k];
    },
  };

  const el = {
    nodeType: 1,
    tagName: tag,
    children,
    parentNode: null,
    style: styleObj,
    classList,
    disabled: false,
    title: "",
    value: "",
    dataset: {},
    clientWidth: 440,
    clientHeight: 720,
    scrollTop: 0,
    scrollHeight: 720,
    get id() {
      return _id;
    },
    set id(v) {
      _id = String(v || "");
      attrs.set("id", _id);
    },
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(v) {
      _innerHTML = String(v ?? "");
      const clearDescendantListeners = (node) => {
        for (const c of node.children || []) {
          if (typeof c._clearListeners === "function") c._clearListeners();
          clearDescendantListeners(c);
        }
      };
      clearDescendantListeners(el);
    },
    _clearListeners() {
      listeners.clear();
    },
    get textContent() {
      return _textContent;
    },
    set textContent(v) {
      _textContent = String(v ?? "");
    },
    get firstElementChild() {
      return children[0] || null;
    },
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v ?? "");
      attrs.set(key, val);
      if (key === "id") _id = val;
      if (key === "src") _src = val;
    },
    getAttribute(k) {
      const key = String(k);
      if (key === "id") return _id || null;
      return attrs.has(key) ? attrs.get(key) : null;
    },
    hasAttribute(k) {
      return attrs.has(String(k));
    },
    removeAttribute(k) {
      attrs.delete(String(k));
    },
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode && child.parentNode !== el) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = el;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) {
        children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    remove() {
      if (el.parentNode) el.parentNode.removeChild(el);
    },
    contains(node) {
      if (node === el) return true;
      for (const c of children) {
        if (c === node || (typeof c.contains === "function" && c.contains(node))) return true;
      }
      return false;
    },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, once: Boolean(opts && opts.once) });
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.findIndex((x) => x.fn === fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const type = ev?.type || String(ev || "");
      const arr = [...(listeners.get(type) || [])];
      for (const entry of arr) {
        if (entry.once) el.removeEventListener(type, entry.fn);
        entry.fn(ev);
      }
      return true;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const matches = (node, s) => {
        const trimmed = s.trim();
        if (!trimmed) return false;
        if (trimmed.startsWith("#")) {
          const notMatch = trimmed.match(/^#([a-zA-Z0-9_-]+):not\(\.([a-zA-Z0-9_-]+)\)$/);
          if (notMatch) return node.id === notMatch[1] && !node.classList.contains(notMatch[2]);
          return node.id === trimmed.slice(1);
        }
        if (trimmed.startsWith(".")) {
          const notMatch = trimmed.match(/^\.([a-zA-Z0-9_-]+):not\(\.([a-zA-Z0-9_-]+)\)$/);
          if (notMatch) return node.classList.contains(notMatch[1]) && !node.classList.contains(notMatch[2]);
          return node.classList.contains(trimmed.slice(1));
        }
        const attrNotMatch = trimmed.match(/^\[([^=\]]+)(?:=["']([^"']*)["'])?\]:not\(\.([a-zA-Z0-9_-]+)\)$/);
        if (attrNotMatch) {
          const [, k, v, notCls] = attrNotMatch;
          if (!node.hasAttribute(k) || node.classList.contains(notCls)) return false;
          return v === undefined ? true : node.getAttribute(k) === v;
        }
        const attrMatch = trimmed.match(/^\[([^=\]]+)(?:=["']([^"']*)["'])?\]$/);
        if (attrMatch) {
          const [, k, v] = attrMatch;
          if (!node.hasAttribute(k)) return false;
          return v === undefined ? true : node.getAttribute(k) === v;
        }
        return false;
      };
      const parts = String(sel || "").trim().split(/\s+/);
      const last = parts[parts.length - 1] || "";
      const walk = (node) => {
        for (const c of node.children || []) {
          if (matches(c, last)) out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    getBoundingClientRect() {
      return { left: 820, top: 96, width: 520, height: 680, right: 1340, bottom: 776 };
    },
    closest() {
      return null;
    },
  };

  if (tag === "IFRAME") {
    const postedToIframe = [];
    el.contentDocument = { title: "" };
    el.contentWindow = {
      postedMessages: postedToIframe,
      postMessage(data, origin) {
        postedToIframe.push({ data, origin });
      },
      history: {
        back() {},
        forward() {},
      },
      location: {
        reload() {
          if (onIframeSrcSet) onIframeSrcSet(el, _src);
        },
      },
    };
    Object.defineProperty(el, "src", {
      get() {
        return _src;
      },
      set(v) {
        _src = String(v ?? "");
        attrs.set("src", _src);
        if (onIframeSrcSet) onIframeSrcSet(el, _src);
      },
      enumerable: true,
      configurable: true,
    });
  }

  return el;
}

function createWorkbenchHarness({
  native = true,
  activeChatId = "chat_1",
  chats = [],
  onNativeMessage = null,
  onApi = null,
  onIframeSrcSet = null,
} = {}) {
  const code = fs.readFileSync(WORKBENCH_JS_PATH, "utf8");
  const storage = new Map();
  const nativeMessages = [];
  const apiCalls = [];
  const windowListeners = new Map();

  const body = createMockElement("body", { onIframeSrcSet });
  const workspaceMain = createMockElement("div", { onIframeSrcSet });
  workspaceMain.id = "workspaceMain";
  const workbenchPane = createMockElement("aside", { onIframeSrcSet });
  workbenchPane.id = "workbenchPane";

  // Pre-build workbench toolbar/body scaffolding so in-place DOM updates can be observed cleanly
  const bgPill = createMockElement("button", { onIframeSrcSet });
  bgPill.setAttribute("data-wb-bg-pill", "");
  bgPill.setAttribute("data-wb-sync-bg", "");
  bgPill.classList.add("wb-btn", "wb-bg-pill", "hidden");
  bgPill.disabled = true;
  const bgDot = createMockElement("span", { onIframeSrcSet });
  bgDot.setAttribute("data-wb-bg-dot", "");
  const bgPillText = createMockElement("span", { onIframeSrcSet });
  bgPillText.setAttribute("data-wb-bg-pill-text", "");
  bgPill.appendChild(bgDot);
  bgPill.appendChild(bgPillText);

  const agentBusyBar = createMockElement("span", { onIframeSrcSet });
  agentBusyBar.setAttribute("data-wb-agent-busy-bar", "");
  agentBusyBar.classList.add("wb-agent-busy-pill", "hidden");
  const agentBusyText = createMockElement("span", { onIframeSrcSet });
  agentBusyText.setAttribute("data-wb-agent-busy-text", "");
  agentBusyBar.appendChild(agentBusyText);

  const urlInput = createMockElement("input", { onIframeSrcSet });
  urlInput.setAttribute("data-wb-browser-url", "");
  const urlDropdown = createMockElement("div", { onIframeSrcSet });
  urlDropdown.setAttribute("data-wb-url-dropdown", "");
  urlDropdown.classList.add("wb-browser-dropdown", "hidden");
  const backBtn = createMockElement("button", { onIframeSrcSet });
  backBtn.setAttribute("data-wb-nav", "back");
  const forwardBtn = createMockElement("button", { onIframeSrcSet });
  forwardBtn.setAttribute("data-wb-nav", "forward");
  const reloadBtn = createMockElement("button", { onIframeSrcSet });
  reloadBtn.setAttribute("data-wb-nav", "reload");
  const inspectBtn = createMockElement("button", { onIframeSrcSet });
  inspectBtn.setAttribute("data-wb-browser-inspect", "");
  const snapBtn = createMockElement("button", { onIframeSrcSet });
  snapBtn.setAttribute("data-wb-browser-snap", "");
  const externalBtn = createMockElement("button", { onIframeSrcSet });
  externalBtn.setAttribute("data-wb-browser-external", "");
  const serversBtn = createMockElement("button", { onIframeSrcSet });
  serversBtn.setAttribute("data-wb-browser-servers", "");

  const devtoolsDrawer = createMockElement("section", { onIframeSrcSet });
  devtoolsDrawer.setAttribute("data-wb-devtools-drawer", "");
  const dtResizer = createMockElement("div", { onIframeSrcSet });
  dtResizer.setAttribute("data-dt-resizer", "");
  devtoolsDrawer.appendChild(dtResizer);

  const viewportEl = createMockElement("div", { onIframeSrcSet });
  viewportEl.setAttribute("data-wb-browser-viewport", "");

  const bodyEl = createMockElement("div", { onIframeSrcSet });
  bodyEl.setAttribute("data-wb-body", "");
  bodyEl.appendChild(backBtn);
  bodyEl.appendChild(forwardBtn);
  bodyEl.appendChild(reloadBtn);
  bodyEl.appendChild(urlInput);
  bodyEl.appendChild(urlDropdown);
  bodyEl.appendChild(bgPill);
  bodyEl.appendChild(agentBusyBar);
  bodyEl.appendChild(inspectBtn);
  bodyEl.appendChild(snapBtn);
  bodyEl.appendChild(serversBtn);
  bodyEl.appendChild(externalBtn);
  bodyEl.appendChild(viewportEl);
  bodyEl.appendChild(devtoolsDrawer);

  const tabsEl = createMockElement("div", { onIframeSrcSet });
  tabsEl.setAttribute("data-wb-tabs", "");

  workbenchPane.appendChild(tabsEl);
  workbenchPane.appendChild(bodyEl);
  workspaceMain.appendChild(workbenchPane);
  body.appendChild(workspaceMain);

  const byId = (id) => {
    if (id === "workspaceMain") return workspaceMain;
    if (id === "workbenchPane") return workbenchPane;
    const walk = (node) => {
      if (node.id === id) return node;
      for (const c of node.children || []) {
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(body);
  };

  const doc = {
    body,
    visibilityState: "visible",
    activeElement: null,
    createElement(tag) {
      return createMockElement(tag, { onIframeSrcSet });
    },
    getElementById: byId,
    querySelector(sel) {
      const s = String(sel || "").trim();
      if (s.startsWith("#workbenchPane ")) {
        return workbenchPane.querySelector(s.slice("#workbenchPane ".length));
      }
      if (s === "#workbenchPane") return workbenchPane;
      if (s === "#workspaceMain") return workspaceMain;
      return body.querySelector(s);
    },
    querySelectorAll(sel) {
      const s = String(sel || "").trim();
      if (s.startsWith("#workbenchPane ")) {
        return workbenchPane.querySelectorAll(s.slice("#workbenchPane ".length));
      }
      return body.querySelectorAll(s);
    },
    addEventListener() {},
  };

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { origin: "http://127.0.0.1:18766", hostname: "127.0.0.1", href: "http://127.0.0.1:18766/" },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = windowListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    open() {},
  };

  const tokens = extractWorkbenchTokens(code);
  if (native) {
    win[tokens.nativeFlagKey] = true;
    win.webkit = {
      messageHandlers: {
        nativeBrowser: {
          postMessage(msg) {
            nativeMessages.push(msg);
            if (onNativeMessage) onNativeMessage(msg, win);
          },
        },
      },
    };
  }

  const pendingRafs = new Map();
  let rafSeq = 1;
  const rafStats = { scheduled: 0, cancelled: 0, executed: 0 };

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
    requestAnimationFrame: (fn) => {
      const id = rafSeq++;
      rafStats.scheduled++;
      const timer = setTimeout(() => {
        if (!pendingRafs.has(id)) return;
        pendingRafs.delete(id);
        rafStats.executed++;
        fn();
      }, 0);
      pendingRafs.set(id, timer);
      return id;
    },
    cancelAnimationFrame: (id) => {
      const timer = pendingRafs.get(id);
      if (timer) {
        clearTimeout(timer);
        pendingRafs.delete(id);
        rafStats.cancelled++;
      }
    },
  };
  win.window = win;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: WORKBENCH_JS_PATH });

  const bridge = {
    state: {
      activeView: activeChatId ? { kind: "chat", id: activeChatId } : null,
      splitView: false,
      chats: chats.length
        ? chats
        : [{ id: activeChatId || "chat_1", title: "Test Chat", resources: [], previewServers: [], members: [] }],
    },
    esc: (s) => String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[m]),
    fmtTime: () => "12:00:00",
    shortDirLabel: (p) => String(p || "").split("/").pop() || String(p || ""),
    showToast() {},
    closeSplitViewForWorkbench() {},
    getDraftAttachments: () => [],
    setDraftAttachments() {},
    refreshChatComposerAttachments() {},
    insertTextIntoChatComposer() {},
    renderCollabMemberDrawerHtml: () => "",
    bindCollabMemberDrawer() {},
    async api(url, opts = {}) {
      let parsedBody = null;
      if (opts && typeof opts.body === "string") {
        try {
          parsedBody = JSON.parse(opts.body);
        } catch {}
      }
      const rec = { url, method: opts?.method || "GET", body: parsedBody };
      apiCalls.push(rec);
      if (onApi) {
        const custom = await onApi(rec);
        if (custom !== undefined) return custom;
      }
      return { ok: true, resources: [], servers: [], workspaces: [], entries: [] };
    },
  };

  const wb = resolveWorkbenchGlobal(sandbox.window);
  wb.init(bridge);

  return {
    wb,
    tokens,
    win,
    doc,
    body,
    workbenchPane,
    bgPill,
    bgDot,
    bgPillText,
    agentBusyBar,
    urlInput,
    urlDropdown,
    backBtn,
    forwardBtn,
    reloadBtn,
    inspectBtn,
    snapBtn,
    externalBtn,
    serversBtn,
    viewportEl,
    devtoolsDrawer,
    dtResizer,
    bodyEl,
    rafStats,
    bridge,
    nativeMessages,
    apiCalls,
    dispatchWindowEvent(type, ev = {}) {
      for (const fn of [...(windowListeners.get(type) || [])]) {
        fn({ type, ...ev });
      }
    },
    dispatchWindowMessage(ev) {
      for (const fn of windowListeners.get("message") || []) {
        fn(ev);
      }
    },
  };
}

function createFakeChatSessionFactoryForTest(handler) {
  let seq = 0;
  return (opts) => {
    const id = `fake-bg-conv-${++seq}`;
    return {
      alive: true,
      conversationId: opts.resumeConversationId || id,
      async sendTurn(prompt) {
        const res = await handler({ ...opts, prompt, conversationId: opts.resumeConversationId || id });
        return typeof res === "string"
          ? { conversation_id: opts.resumeConversationId || id, response: res, workLog: [] }
          : { conversation_id: opts.resumeConversationId || id, workLog: [], ...res };
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    };
  };
}

async function waitForCondition(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

test("BrowserBridge dual-slot background/foreground isolation: default target, navState preservation, source telemetry filtering & per-slot dedup", async () => {
  const dispatched = [];
  const emitted = [];
  const bridge = new BrowserBridge({
    getClientCount: () => 1,
    broadcastSse: (event, payload) => dispatched.push({ event, payload }),
    onEvent: (type, payload) => emitted.push({ type, payload }),
    logger: { log() {}, warn() {}, error() {} },
  });

  // 1. Foreground navState established first
  bridge.ingestTelemetry("chat_iso", {
    source: "foreground",
    navState: { url: "https://human.example/doc", title: "Human Doc", loading: false, source: "foreground" },
    events: [
      { category: "console", level: "warn", text: "fg warn", source: "app.js:1", ts: 1000 },
      {
        category: "network",
        kind: "resource",
        method: "GET",
        url: "https://shared.example/bundle.js",
        status: 0,
        ok: true,
        failed: false,
        ts: 1010,
      },
    ],
  });

  // 2. Default dispatchCommand MUST target "background" and MUST NOT clobber foregroundNavState or summary.url
  const bgNavP = bridge.dispatchCommand("chat_iso", {
    action: "navigate",
    params: { url: "https://agent-bg.example/app" },
  });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].payload.target, "background");
  assert.equal(
    bridge.resolveCommandResult(dispatched[0].payload.cmdId, {
      ok: true,
      result: { url: "https://agent-bg.example/app", title: "Agent BG", loading: false },
    }),
    true,
  );
  await bgNavP;

  const summaryAfterBg = bridge.getSummary("chat_iso");
  assert.equal(summaryAfterBg.url, "https://human.example/doc", "Foreground summary.url must not be overwritten by background nav");
  assert.equal(summaryAfterBg.title, "Human Doc");
  assert.equal(summaryAfterBg.foregroundNavState.url, "https://human.example/doc");
  assert.equal(summaryAfterBg.backgroundNavState.url, "https://agent-bg.example/app");
  assert.equal(summaryAfterBg.backgroundNavState.title, "Agent BG");

  // 3. Explicit target="foreground" and params.target="foreground" both resolve to foreground
  const fgNavP = bridge.dispatchCommand("chat_iso", {
    action: "navigate",
    target: "foreground",
    params: { url: "https://human.example/page2" },
  });
  assert.equal(dispatched[1].payload.target, "foreground");
  bridge.resolveCommandResult(dispatched[1].payload.cmdId, {
    ok: true,
    target: "foreground",
    result: { url: "https://human.example/page2", title: "Page 2" },
  });
  await fgNavP;
  assert.equal(bridge.getSummary("chat_iso").foregroundNavState.url, "https://human.example/page2");
  assert.equal(bridge.getSummary("chat_iso").backgroundNavState.url, "https://agent-bg.example/app");

  const fgViaParamP = bridge.dispatchCommand("chat_iso", {
    action: "state",
    params: { target: "foreground" },
  });
  assert.equal(dispatched[2].payload.target, "foreground");
  bridge.resolveCommandResult(dispatched[2].payload.cmdId, { ok: true, result: { ok: true } });
  await fgViaParamP;

  // 4. Background telemetry preserves script source + telemetrySource="background", uses background pageUrl, and isolates resource dedup per slot
  bridge.ingestTelemetry("chat_iso", {
    source: "background",
    events: [
      {
        category: "console",
        level: "warn",
        text: "[background-dialog] auto-handled alert: Saved -> dismissed",
        source: "native-background-dialog",
        ts: 1050,
      },
      {
        category: "network",
        kind: "resource",
        method: "GET",
        url: "https://shared.example/bundle.js",
        status: 0,
        ok: false,
        failed: true,
        error: "Resource failed to load",
        ts: 1060,
      },
    ],
  });

  const bgConsole = bridge.getConsoleLogs("chat_iso", { source: "background" });
  assert.equal(bgConsole.entries.length, 1);
  assert.equal(bgConsole.entries[0].telemetrySource, "background");
  assert.equal(bgConsole.entries[0].source, "native-background-dialog");
  assert.equal(bgConsole.entries[0].pageUrl, "https://agent-bg.example/app");

  const fgConsole = bridge.getConsoleLogs("chat_iso", { source: "foreground" });
  assert.equal(fgConsole.entries.length, 1);
  assert.equal(fgConsole.entries[0].text, "fg warn");

  // Same-URL resource within 1500ms across foreground vs background must NOT merge
  const allNet = bridge.getNetworkLogs("chat_iso", { source: "all" });
  assert.equal(allNet.entries.length, 2, "Foreground and background resources for same URL must remain isolated");
  const fgNet = bridge.getNetworkLogs("chat_iso", { source: "foreground" });
  const bgNet = bridge.getNetworkLogs("chat_iso", { source: "background" });
  assert.equal(fgNet.entries.length, 1);
  assert.equal(fgNet.entries[0].failed, false);
  assert.equal(bgNet.entries.length, 1);
  assert.equal(bgNet.entries[0].failed, true);

  // 5. Chat with ONLY background navigation falls back summary.url to backgroundNavState until foreground navigates
  bridge.ingestTelemetry("chat_bg_only", {
    source: "background",
    navState: { url: "https://bg-only.example/", title: "BG Only", loading: false, source: "background" },
  });
  assert.equal(bridge.getSummary("chat_bg_only").url, "https://bg-only.example/");
  assert.equal(bridge.getSummary("chat_bg_only").foregroundNavState.url, "");
  assert.equal(bridge.getSummary("chat_bg_only").backgroundNavState.url, "https://bg-only.example/");

  bridge.close();
});

test("parseBrowserCtlArgs supports --target (background|foreground) and --source filtering while rejecting invalid values", () => {
  const env = { WORKBENCH_BRIDGE_URL: "http://127.0.0.1:19999", WORKBENCH_CHAT_ID: "chat_cli_bg" };

  // Default interactive commands omit target (server defaults to background)
  const navDefault = parseBrowserCtlArgs(["navigate", "https://example.test"], env);
  assert.equal("target" in navDefault.body, false);

  // Explicit --target foreground / background (before and after subcommand, and --target=...)
  assert.equal(parseBrowserCtlArgs(["--target", "foreground", "navigate", "https://example.test"], env).body.target, "foreground");
  assert.equal(parseBrowserCtlArgs(["click", "--selector", "#btn", "--target", "foreground"], env).body.target, "foreground");
  assert.equal(parseBrowserCtlArgs(["type", "--selector", "#q", "--text", "hi", "--target=background"], env).body.target, "background");
  assert.equal(parseBrowserCtlArgs(["dom", "--mode", "text", "--target", "foreground"], env).body.target, "foreground");
  assert.equal(parseBrowserCtlArgs(["eval", "document.title", "--target", "foreground"], env).body.target, "foreground");
  assert.equal(parseBrowserCtlArgs(["screenshot", "--target", "foreground"], env).body.target, "foreground");
  assert.equal(parseBrowserCtlArgs(["reload", "--target", "foreground"], env).body.target, "foreground");
  assert.equal(parseBrowserCtlArgs(["back", "--target", "background"], env).body.target, "background");
  assert.equal(parseBrowserCtlArgs(["forward", "--target", "foreground"], env).body.target, "foreground");
  assert.equal(parseBrowserCtlArgs(["press", "Enter", "--target", "foreground"], env).body.target, "foreground");
  assert.equal(parseBrowserCtlArgs(["wait", "--selector", "#ok", "--target", "foreground"], env).body.target, "foreground");
  assert.equal(parseBrowserCtlArgs(["select", "--selector", "#s", "--value", "1", "--target", "foreground"], env).body.target, "foreground");
  assert.equal(parseBrowserCtlArgs(["scroll", "--delta-y", "200", "--target", "foreground"], env).body.target, "foreground");

  // state --live --target foreground -> query string
  const liveFg = parseBrowserCtlArgs(["state", "--live", "--target", "foreground"], env);
  assert.equal(liveFg.url, "http://127.0.0.1:19999/api/chats/chat_cli_bg/browser/state?live=1&target=foreground");

  // console & network --source filtering
  const conBg = parseBrowserCtlArgs(["console", "--level", "warn", "--source", "background"], env);
  assert.equal(conBg.url, "http://127.0.0.1:19999/api/chats/chat_cli_bg/browser/console?level=warn&source=background");

  const netFg = parseBrowserCtlArgs(["network", "--failed", "--source=foreground"], env);
  assert.equal(netFg.url, "http://127.0.0.1:19999/api/chats/chat_cli_bg/browser/network?failed=1&source=foreground");

  // Invalid --target rejected
  assert.throws(() => parseBrowserCtlArgs(["click", "--selector", "#x", "--target", "side"], env), /Invalid --target/);
  assert.throws(() => parseBrowserCtlArgs(["state", "--target", ""], env), /Invalid --target/);
});

test("workbench.js native mode background automation defaults to real-time auto-sync, stays non-intrusive off-tab, mirrors background slot live & supports pause/resume/foreground", async () => {
  const pendingResolvers = new Map();
  const h = createWorkbenchHarness({
    native: true,
    activeChatId: "chat_native",
    onNativeMessage(msg, win) {
      if (msg.action === "execCommand") {
        pendingResolvers.set(msg.cmdId, (outcome) => {
          const dispatchNativeEvt =
            win.__workbenchNativeBrowserEvent ||
            win[Object.keys(win).find((k) => /^__[a-z]+NativeBrowserEvent$/.test(k))];
          dispatchNativeEvt({
            type: "commandResult",
            cmdId: msg.cmdId,
            chatId: msg.chatId,
            target: msg.target,
            ...outcome,
          });
        });
      } else if (msg.action === "captureSnapshot") {
        const dispatchNativeEvt =
          win.__workbenchNativeBrowserEvent ||
          win[Object.keys(win).find((k) => /^__[a-z]+NativeBrowserEvent$/.test(k))];
        setTimeout(() => {
          dispatchNativeEvt({
            type: "snapshot",
            requestId: msg.requestId,
            chatId: msg.chatId,
            url: "https://bg-slot.example/step-2",
            title: "BG Step 2",
            dataBase64: "iVBORw0KGgo=",
          });
        }, 0);
      }
    },
  });

  const cs = h.wb._automation.getOrCreateChatState("chat_native");
  assert.equal(cs.browser.autoSyncBg, true, "autoSyncBg must default to true");
  assert.equal(cs.browser.viewingBackground, false);
  assert.equal(cs.browser.bgCanGoBack, false);
  assert.equal(cs.browser.bgCanGoForward, false);

  // Pre-seed human foreground browser state
  cs.browser.url = "https://human-fg.example/page";
  cs.browser.title = "Human Foreground";
  cs.browser.canGoBack = true;
  cs.browser.canGoForward = true;
  cs.browser.serversDrawerOpen = true;
  const initialTabId = cs.activeTabId;

  // 1. Workbench CLOSED: default background navigate sets viewingBackground=true (since autoSyncBg=true)
  //    but must NEVER open workbench, switch tabs, close serversDrawerOpen, call syncBounds, or touch foreground state
  assert.equal(h.wb.isOpen(), false);
  const bgCmd1P = h.wb.handleBrowserCommand({
    cmdId: "cmd_bg_1",
    chatId: "chat_native",
    action: "navigate",
    params: { url: "https://bg-slot.example/dashboard" },
  });
  await waitForCondition(() => pendingResolvers.has("cmd_bg_1"));

  const sent1 = h.nativeMessages.find((m) => m.action === "execCommand" && m.cmdId === "cmd_bg_1");
  assert.ok(sent1);
  assert.equal(sent1.target, "background");
  assert.equal(sent1.params.background, true);
  assert.equal(sent1.params.noCursor, true);
  assert.equal(h.wb.isOpen(), false, "Background command must never open workbench");
  assert.equal(cs.activeTabId, initialTabId, "Background command must never switch tabs");
  assert.equal(cs.browser.serversDrawerOpen, true, "Background command must never close serversDrawerOpen");
  assert.equal(cs.browser.agentBusy, false, "Background command must not flip foreground agentBusy");
  assert.equal(cs.browser.bgBusy, true);
  assert.equal(cs.browser.viewingBackground, true, "Default autoSyncBg should arm viewingBackground=true");
  assert.equal(h.nativeMessages.filter((m) => m.action === "syncBounds").length, 0, "Background command must never call syncNativeBrowserBounds while closed");

  pendingResolvers.get("cmd_bg_1")({
    ok: true,
    result: { url: "https://bg-slot.example/dashboard", title: "BG Dashboard", loading: false },
  });
  await bgCmd1P;

  assert.equal(cs.browser.url, "https://human-fg.example/page");
  assert.equal(cs.browser.title, "Human Foreground");
  assert.equal(cs.browser.canGoBack, true);
  assert.equal(cs.browser.canGoForward, true);
  assert.equal(cs.browser.bgUrl, "https://bg-slot.example/dashboard");
  assert.equal(cs.browser.bgTitle, "BG Dashboard");
  assert.equal(cs.browser.bgBusy, false);
  assert.equal(cs.browser.viewingBackground, true);
  assert.equal(h.wb._automation.getDisplayedBrowserSlot(cs.browser), "background");
  assert.equal(h.wb._automation.getDisplayedBrowserUrl(cs.browser), "https://bg-slot.example/dashboard");

  const cmdResCall1 = h.apiCalls.find((c) => c.url.endsWith("/browser/command-result") && c.body?.cmdId === "cmd_bg_1");
  assert.equal(cmdResCall1?.body?.ok, true);
  assert.equal(cmdResCall1?.body?.target, "background");

  // 2. Workbench OPEN on a non-browser tab ("files"): concurrent background commands must NOT switch tabs, call syncBounds, or clobber foreground
  h.wb.openTab("chat_native", { kind: "files", title: "文件" });
  assert.equal(h.wb.isOpen(), true);
  const filesTabId = cs.activeTabId;
  const syncCountBeforeConcurrent = h.nativeMessages.filter((m) => m.action === "syncBounds").length;

  const bgClickP = h.wb.handleBrowserCommand({
    cmdId: "cmd_bg_2",
    chatId: "chat_native",
    action: "click",
    params: { selector: "#submit" },
  });
  const bgEvalP = h.wb.handleBrowserCommand({
    cmdId: "cmd_bg_3",
    chatId: "chat_native",
    action: "eval",
    params: { expression: "document.title" },
  });
  await waitForCondition(() => pendingResolvers.has("cmd_bg_2") && pendingResolvers.has("cmd_bg_3"));

  assert.equal(cs.browser.bgBusyCount, 2);
  assert.equal(cs.browser.bgBusy, true);
  assert.equal(h.bgPill.classList.contains("hidden"), false, "Inline bg pill should become visible in-place");
  assert.equal(h.bgPill.classList.contains("is-busy"), true);
  assert.equal(h.bgPill.classList.contains("is-live"), true);
  assert.equal(h.bgPillText.textContent, "实时同步中");

  pendingResolvers.get("cmd_bg_2")({ ok: true, result: { clicked: true } });
  await bgClickP;
  assert.equal(cs.browser.bgBusyCount, 1);
  assert.equal(cs.browser.bgBusy, true, "bgBusy must stay true until all concurrent background commands finish");

  pendingResolvers.get("cmd_bg_3")({ ok: true, result: { value: "BG Dashboard" } });
  await bgEvalP;
  assert.equal(cs.browser.bgBusyCount, 0);
  assert.equal(cs.browser.bgBusy, false);
  assert.equal(h.bgPillText.textContent, "实时同步");
  assert.equal(h.bgPill.disabled, false);
  assert.equal(cs.activeTabId, filesTabId, "Active tab must remain 'files'");
  assert.equal(cs.browser.serversDrawerOpen, true, "serversDrawerOpen must remain untouched");
  assert.equal(
    h.nativeMessages.filter((m) => m.action === "syncBounds").length,
    syncCountBeforeConcurrent,
    "Concurrent background commands on non-browser tab must never invoke syncNativeBrowserBounds",
  );

  // 3. handleNativeBrowserEvent discriminates source="background" vs source="foreground" and preserves bgCanGoBack/Forward
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_native",
    source: "background",
    url: "https://bg-slot.example/step-2",
    title: "BG Step 2",
    loading: false,
    canGoBack: true,
    canGoForward: false,
    error: "",
  });
  assert.equal(cs.browser.bgUrl, "https://bg-slot.example/step-2");
  assert.equal(cs.browser.bgTitle, "BG Step 2");
  assert.equal(cs.browser.bgCanGoBack, true);
  assert.equal(cs.browser.bgCanGoForward, false);
  assert.equal(cs.browser.url, "https://human-fg.example/page", "Background navState must not overwrite foreground url");
  assert.equal(cs.browser.title, "Human Foreground");
  assert.equal(cs.browser.canGoBack, true);
  assert.equal(cs.browser.canGoForward, true);

  // Background dialog console warning telemetry -> tagged telemetrySource="background" and renders 后台 badge
  h.wb._automation.handleNativeBrowserEvent({
    type: "telemetry",
    chatId: "chat_native",
    source: "background",
    events: [
      {
        category: "console",
        level: "warn",
        text: "[background-dialog] auto-handled confirm: Continue? -> true",
        source: "native-background-dialog",
        ts: 1700003000000,
      },
      {
        category: "network",
        kind: "fetch",
        method: "POST",
        url: "https://bg-slot.example/api/save",
        status: 500,
        ok: false,
        failed: true,
        ts: 1700003000100,
      },
    ],
  });
  assert.equal(cs.browser.consoleLogs[0].telemetrySource, "background");
  assert.equal(cs.browser.networkLogs[0].telemetrySource, "background");
  const bgTelPost = h.apiCalls.find(
    (c) => c.url.endsWith("/browser/telemetry") && c.body?.source === "background" && Array.isArray(c.body?.events) && c.body.events.length === 2,
  );
  assert.ok(bgTelPost, "Urgent background telemetry should flush with source='background'");
  assert.equal(bgTelPost.body.navState?.source, "background");
  assert.equal(bgTelPost.body.navState?.url, "https://bg-slot.example/step-2");
  const conHtml = h.wb._devtools.renderDevtoolsListHtml({ ...cs.browser, devtoolsTab: "console" });
  const netHtml = h.wb._devtools.renderDevtoolsListHtml({ ...cs.browser, devtoolsTab: "network" });
  assert.match(conHtml, /wb-dt-src-tag[^>]*>后台<\/span>/);
  assert.match(netHtml, /wb-dt-src-tag[^>]*>后台<\/span>/);

  // 3b. Workbench OPEN on browser tab with serversDrawerOpen=true: background command must NOT close drawer or call syncBounds
  h.wb.openTab("chat_native", { kind: "browser", title: "浏览器" });
  cs.browser.serversDrawerOpen = true;
  await new Promise((r) => setTimeout(r, 15));
  const syncCountOnDrawer = h.nativeMessages.filter((m) => m.action === "syncBounds").length;
  const bgOnDrawerP = h.wb.handleBrowserCommand({
    cmdId: "cmd_bg_drawer",
    chatId: "chat_native",
    action: "dom",
    params: { mode: "interactive" },
  });
  await waitForCondition(() => pendingResolvers.has("cmd_bg_drawer"));
  pendingResolvers.get("cmd_bg_drawer")({ ok: true, result: { mode: "interactive", count: 1, elements: [] } });
  await bgOnDrawerP;
  assert.equal(cs.browser.serversDrawerOpen, true, "Background command while serversDrawerOpen=true must NEVER close drawer");
  assert.equal(
    h.nativeMessages.filter((m) => m.action === "syncBounds").length,
    syncCountOnDrawer,
    "Background command while serversDrawerOpen=true must NEVER invoke syncNativeBrowserBounds",
  );

  // Foreground navState updates foreground fields cleanly without overwriting background state
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_native",
    source: "foreground",
    url: "https://human-fg.example/page-next",
    title: "Human Next",
    loading: false,
    canGoBack: true,
    canGoForward: false,
    error: "",
  });
  assert.equal(cs.browser.url, "https://human-fg.example/page-next");
  assert.equal(cs.browser.title, "Human Next");
  assert.equal(cs.browser.canGoForward, false);
  assert.equal(cs.browser.bgUrl, "https://bg-slot.example/step-2");

  // 4. syncBackgroundToForeground closes serversDrawerOpen and immediately mirrors background slot (displaySlot="background")
  //    WITHOUT overwriting foreground b.url or forcing foreground navigate!
  const navBeforeLive = h.nativeMessages.filter((m) => m.action === "navigate").length;
  const synced = h.wb.syncBackgroundToForeground("chat_native");
  assert.equal(synced, true);
  assert.equal(cs.browser.autoSyncBg, true);
  assert.equal(cs.browser.viewingBackground, true);
  assert.equal(cs.browser.serversDrawerOpen, false);
  assert.equal(cs.browser.url, "https://human-fg.example/page-next", "Live background mirror must preserve independent foreground url");
  await new Promise((r) => setTimeout(r, 20));
  const lastVisibleSync = [...h.nativeMessages].reverse().find((m) => m.action === "syncBounds" && m.visible === true);
  assert.ok(lastVisibleSync, "Revealing browser tab should send visible syncBounds");
  assert.equal(lastVisibleSync.displaySlot, "background");
  assert.equal(lastVisibleSync.url, "https://bg-slot.example/step-2");
  assert.equal(
    h.nativeMessages.filter((m) => m.action === "navigate").length,
    navBeforeLive,
    "Mirroring background slot must NOT call navigateNativeIfNeeded on foreground slot",
  );

  // 4b. Toolbar actions while viewing background carry slot: "background"
  h.backBtn.dispatchEvent({ type: "click" });
  h.forwardBtn.dispatchEvent({ type: "click" });
  h.reloadBtn.dispatchEvent({ type: "click" });
  h.inspectBtn.dispatchEvent({ type: "click" });
  h.externalBtn.dispatchEvent({ type: "click" });
  h.snapBtn.dispatchEvent({ type: "click" });
  await new Promise((r) => setTimeout(r, 15));
  for (const act of ["back", "forward", "reload", "setInspectMode", "openExternal", "captureSnapshot"]) {
    const sent = [...h.nativeMessages].reverse().find((m) => m.action === act);
    assert.ok(sent, `Toolbar action ${act} should be dispatched`);
    assert.equal(sent.slot, "background", `Toolbar action ${act} must target slot="background" when viewing background`);
  }

  // 4c. Live in-place navState update while already on browser live stage updates URL/back/fwd without rerendering body
  const prevBodyHtml = h.bodyEl.innerHTML;
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_native",
    source: "background",
    url: "https://bg-slot.example/step-3",
    title: "BG Step 3",
    loading: false,
    canGoBack: true,
    canGoForward: true,
    error: "",
  });
  assert.equal(h.bodyEl.innerHTML, prevBodyHtml, "Live navState on existing viewport stage should update in-place without body rerender");
  assert.equal(h.urlInput.value, "https://bg-slot.example/step-3");
  assert.equal(h.backBtn.disabled, false);
  assert.equal(h.forwardBtn.disabled, false);

  // 4d. Pause auto-sync via bgPill click -> switches back to foreground slot, pill reads "已暂停同步"
  h.bgPill.dispatchEvent({ type: "click" });
  assert.equal(cs.browser.autoSyncBg, false);
  assert.equal(cs.browser.viewingBackground, false);
  assert.equal(h.bgPillText.textContent, "已暂停同步");
  assert.equal(h.bgPill.classList.contains("is-paused"), true);
  assert.equal(h.urlInput.value, "https://human-fg.example/page-next");
  const fgSyncAfterPause = [...h.nativeMessages].reverse().find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(fgSyncAfterPause?.displaySlot, "foreground");
  assert.equal(fgSyncAfterPause?.url, "https://human-fg.example/page-next");

  // While paused, new background navState updates bgUrl silently without stealing screen back
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_native",
    source: "background",
    url: "https://bg-slot.example/step-4",
    title: "BG Step 4",
    loading: false,
  });
  assert.equal(cs.browser.viewingBackground, false, "Paused autoSyncBg must stay on foreground");
  assert.equal(cs.browser.bgUrl, "https://bg-slot.example/step-4");
  assert.equal(h.urlInput.value, "https://human-fg.example/page-next");

  // Resume auto-sync via bgPill click -> immediately returns to live background slot
  h.bgPill.dispatchEvent({ type: "click" });
  assert.equal(cs.browser.autoSyncBg, true);
  assert.equal(cs.browser.viewingBackground, true);
  assert.equal(h.bgPillText.textContent, "实时同步");
  assert.equal(h.urlInput.value, "https://bg-slot.example/step-4");

  // 4e. Manual URL entry while IDLE (!bgBusy): switches to foreground while KEEPING autoSyncBg=true ("后台页面")
  h.urlInput.value = "https://manual-idle.example/";
  h.urlInput.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.equal(cs.browser.viewingBackground, false);
  assert.equal(cs.browser.autoSyncBg, true, "Manual URL change while idle must preserve autoSyncBg=true");
  assert.equal(cs.browser.url, "https://manual-idle.example/");
  assert.equal(h.wb._automation.formatBgPillLabel(cs.browser), "后台页面");

  // Next background task automatically resumes live view since autoSyncBg stayed true!
  const bgNextP = h.wb.handleBrowserCommand({
    cmdId: "cmd_bg_auto_resume",
    chatId: "chat_native",
    action: "navigate",
    params: { url: "https://bg-slot.example/step-5" },
  });
  await waitForCondition(() => pendingResolvers.has("cmd_bg_auto_resume"));
  assert.equal(cs.browser.viewingBackground, true, "New background task while autoSyncBg=true must auto-mirror live");
  assert.equal(cs.browser.bgBusy, true);
  assert.equal(h.bgPillText.textContent, "实时同步中");

  // Manual URL entry while BUSY (bgBusy=true): switches to foreground AND sets autoSyncBg=false to avoid fighting
  h.urlInput.value = "https://manual-during-busy.example/";
  h.urlInput.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.equal(cs.browser.viewingBackground, false);
  assert.equal(cs.browser.autoSyncBg, false, "Manual URL change while bgBusy=true must pause autoSyncBg");
  assert.equal(h.wb._automation.formatBgPillLabel(cs.browser), "已暂停同步");

  pendingResolvers.get("cmd_bg_auto_resume")({
    ok: true,
    result: { url: "https://bg-slot.example/step-5", title: "BG Step 5", loading: false },
  });
  await bgNextP;
  assert.equal(cs.browser.viewingBackground, false, "Completed busy task must not steal focus after user paused via manual URL");

  // Entering the current bgUrl in address bar directly restores live background sync!
  h.urlInput.value = "https://bg-slot.example/step-5";
  h.urlInput.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.equal(cs.browser.autoSyncBg, true);
  assert.equal(cs.browser.viewingBackground, true);

  // 5. Explicit target="foreground" switches viewingBackground=false, switches tab to browser, clears serversDrawerOpen
  cs.browser.serversDrawerOpen = true;
  h.wb.openTab("chat_native", { kind: "files", title: "文件" });
  const fgCmdP = h.wb.handleBrowserCommand({
    cmdId: "cmd_fg_1",
    chatId: "chat_native",
    action: "navigate",
    target: "foreground",
    params: { url: "https://sso.example.test/login" },
  });
  await waitForCondition(() => pendingResolvers.has("cmd_fg_1"));
  const sentFg = h.nativeMessages.find((m) => m.action === "execCommand" && m.cmdId === "cmd_fg_1");
  assert.equal(sentFg.target, "foreground");
  assert.equal(sentFg.params.background, undefined);
  assert.equal(sentFg.params.noCursor, undefined);
  const activeTabAfterFg = cs.tabs.find((t) => t.id === cs.activeTabId);
  assert.equal(activeTabAfterFg?.kind, "browser", "Explicit foreground command should switch to browser tab");
  assert.equal(cs.browser.serversDrawerOpen, false);
  assert.equal(cs.browser.viewingBackground, false, "Explicit target='foreground' must switch viewingBackground=false");

  pendingResolvers.get("cmd_fg_1")({
    ok: true,
    result: { url: "https://sso.example.test/login", title: "SSO Login", loading: false },
  });
  await fgCmdP;
  assert.equal(cs.browser.url, "https://sso.example.test/login");
  assert.equal(cs.browser.viewingBackground, false);

  // 5b. Empty browser tab smoothly transitions from empty placeholder -> live background mirror on first background nav
  const hEmpty = createWorkbenchHarness({
    native: true,
    activeChatId: "chat_empty",
    onNativeMessage(msg, win) {
      if (msg.action === "execCommand") {
        const dispatchNativeEvt =
          win.__workbenchNativeBrowserEvent ||
          win[Object.keys(win).find((k) => /^__[a-z]+NativeBrowserEvent$/.test(k))];
        setTimeout(() => {
          dispatchNativeEvt({
            type: "commandResult",
            cmdId: msg.cmdId,
            chatId: msg.chatId,
            target: msg.target,
            ok: true,
            result: { url: msg.params.url, title: "First BG Page", loading: false },
          });
        }, 0);
      }
    },
  });
  hEmpty.wb.openTab("chat_empty", { kind: "browser", title: "浏览器" });
  const emptySlot = hEmpty.wb._automation.getChatSlot("chat_empty");
  assert.equal(emptySlot.lastBrowserViewportMode, "empty");
  await hEmpty.wb.handleBrowserCommand({
    cmdId: "cmd_first_bg",
    chatId: "chat_empty",
    action: "navigate",
    params: { url: "https://first-bg.example/app" },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(emptySlot.lastBrowserViewportMode, "live", "Empty browser stage should smoothly transition to live on first bg nav");
  const firstBgSync = [...hEmpty.nativeMessages].reverse().find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(firstBgSync?.displaySlot, "background");
  assert.equal(firstBgSync?.url, "https://first-bg.example/app");

  // 6. onChatRemoved sends native closeChat
  h.wb.onChatRemoved("chat_native");
  assert.ok(h.nativeMessages.some((m) => m.action === "closeChat" && m.chatId === "chat_native"));
});

test("workbench.js Web non-native mode runs per-chat bg iframe with zero-reload live geometric mirroring and clean offscreen hiding", async () => {
  const chats = [
    { id: "chat_human", title: "Human Viewing", resources: [], previewServers: [], members: [] },
    {
      id: "chat_bg",
      title: "Background Agent Chat",
      resources: [],
      previewDomain: "chat-bg.dev.example.test",
      previewServers: [
        {
          id: "srv_bg_1",
          status: "running",
          domain: "chat-bg.dev.example.test",
          url: "https://chat-bg.dev.example.test",
          localUrl: "http://127.0.0.1:45123",
          port: 45123,
        },
      ],
      members: [],
    },
  ];

  let srcSetCount = 0;
  let h;
  h = createWorkbenchHarness({
    native: false,
    activeChatId: "chat_human",
    chats,
    onIframeSrcSet(iframe, src) {
      if (src && src !== "about:blank") {
        srcSetCount++;
        iframe.contentDocument.title = "BG Preview App";
        setTimeout(() => iframe.dispatchEvent({ type: "load" }), 5);
      }
    },
  });

  // Workbench is CLOSED and user is viewing chat_human (NOT chat_bg)
  assert.equal(h.wb.isOpen(), false);
  const humanState = h.wb._automation.getOrCreateChatState("chat_human");
  humanState.browser.url = "https://human-tab.example/";

  // 1. Background navigate on chat_bg creates non-stacking host + offscreen-hidden per-chat iframe via preview proxy
  await h.wb.handleBrowserCommand({
    cmdId: "web_bg_nav",
    chatId: "chat_bg",
    action: "navigate",
    params: { url: "https://chat-bg.dev.example.test/dashboard" },
  });

  const host = h.doc.getElementById(h.tokens.bgHostId);
  assert.ok(host, `#${h.tokens.bgHostId} should be created`);
  assert.equal(host.getAttribute("aria-hidden"), "true");
  assert.match(host.style.cssText, /pointer-events:none/);
  assert.doesNotMatch(host.style.cssText, /opacity:0/, "Host must not trap child mirrored iframes with opacity:0");

  const entry = h.wb._automation.getBgIframeEntry("chat_bg");
  const originalIframe = entry?.iframe;
  assert.ok(originalIframe);
  assert.equal(originalIframe.getAttribute("tabindex"), "-1");
  assert.equal(originalIframe.getAttribute("aria-hidden"), "true");
  assert.equal(originalIframe.getAttribute(h.tokens.bgIframeAttr), "chat_bg");
  assert.equal(originalIframe.style.position, "fixed");
  assert.equal(originalIframe.style.left, "-10000px");
  assert.equal(originalIframe.style.top, "-10000px");
  assert.equal(originalIframe.style.width, "1280px");
  assert.equal(originalIframe.style.height, "800px");
  assert.equal(originalIframe.style.opacity, "0");
  assert.equal(originalIframe.style.pointerEvents, "none");
  assert.equal(entry.src, "/api/preview-proxy/srv_bg_1/dashboard");
  assert.equal(h.wb.isOpen(), false, "Web background navigate must not open workbench");

  const bgState = h.wb._automation.getChatState("chat_bg");
  assert.equal(bgState.browser.autoSyncBg, true);
  assert.equal(bgState.browser.viewingBackground, true);
  assert.equal(bgState.browser.bgUrl, "https://chat-bg.dev.example.test/dashboard");
  assert.equal(bgState.browser.bgTitle, "BG Preview App");
  assert.equal(bgState.browser.url, "", "Foreground url on chat_bg must remain empty");
  assert.equal(humanState.browser.url, "https://human-tab.example/", "Human active chat foreground url must remain untouched");

  // Wire mock iframe postMessage responder to simulate injected preview-proxy executor
  const receivedByIframe = [];
  const origPost = originalIframe.contentWindow.postMessage;
  let bgBackCalls = 0;
  let bgFwdCalls = 0;
  originalIframe.contentWindow.history.back = () => { bgBackCalls++; };
  originalIframe.contentWindow.history.forward = () => { bgFwdCalls++; };
  originalIframe.contentWindow.postMessage = (data, origin) => {
    origPost(data, origin);
    receivedByIframe.push({ data, origin });
    if (data?.type === `${h.tokens.msgPrefix}-browser-cmd`) {
      setTimeout(() => {
        h.dispatchWindowMessage({
          origin: h.win.location.origin,
          source: originalIframe.contentWindow,
          data: {
            type: `${h.tokens.msgPrefix}-browser-cmd-result`,
            cmdId: data.cmdId,
            ok: true,
            result: { action: data.action, gotBackground: data.params?.background, gotNoCursor: data.params?.noCursor },
          },
        });
      }, 5);
    }
  };

  // 2. Execute click / type / dom / eval in background while workbench closed & viewing another chat
  for (const [idx, spec] of [
    ["click", { selector: "#save" }],
    ["type", { selector: "#name", text: "Alice" }],
    ["dom", { mode: "interactive" }],
    ["eval", { expression: "1 + 1" }],
  ].entries()) {
    const [action, params] = spec;
    const cmdId = `web_bg_${action}_${idx}`;
    await h.wb.handleBrowserCommand({ cmdId, chatId: "chat_bg", action, params });
    const posted = receivedByIframe.find((m) => m.data.cmdId === cmdId);
    assert.ok(posted, `Iframe should receive ${action} command`);
    assert.equal(posted.data.params.background, true);
    assert.equal(posted.data.params.noCursor, true);
    const ack = h.apiCalls.find((c) => c.url.endsWith("/browser/command-result") && c.body?.cmdId === cmdId);
    assert.equal(ack?.body?.ok, true);
    assert.equal(ack?.body?.target, "background");
  }

  // 3. Telemetry from background iframe routes to chat_bg (NOT chat_human!) with source="background"
  assert.deepEqual(
    { ...h.wb._automation.findIframeMessageOrigin(originalIframe.contentWindow) },
    {
      chatId: "chat_bg",
      source: "background",
    },
  );
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: originalIframe.contentWindow,
    data: {
      type: `${h.tokens.msgPrefix}-browser-telemetry`,
      events: [{ category: "console", level: "error", text: "bg iframe boom", ts: 1700004000000 }],
    },
  });
  assert.equal(bgState.browser.consoleLogs.length, 1);
  assert.equal(bgState.browser.consoleLogs[0].telemetrySource, "background");
  assert.equal(humanState.browser.consoleLogs.length, 0, "Background iframe telemetry must not leak into active human chat");

  // Offscreen background iframe must never toggle inspectMode when not visible
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: originalIframe.contentWindow,
    data: { type: `${h.tokens.msgPrefix}-inspect-mode-changed`, enabled: true },
  });
  assert.equal(bgState.browser.inspectMode, false);
  assert.equal(humanState.browser.inspectMode, false);

  // 4. Explicit foreground on non-active chat in Web mode returns clear error instead of hijacking UI
  await h.wb.handleBrowserCommand({
    cmdId: "web_fg_wrong_chat",
    chatId: "chat_bg",
    action: "navigate",
    target: "foreground",
    params: { url: "https://chat-bg.dev.example.test/dashboard" },
  });
  const fgErrAck = h.apiCalls.find((c) => c.url.endsWith("/browser/command-result") && c.body?.cmdId === "web_fg_wrong_chat");
  assert.equal(fgErrAck?.body?.ok, false);
  assert.match(fgErrAck?.body?.error || "", /Web 前景浏览器模式下请先切换到目标协作对话/);
  assert.equal(h.wb.isOpen(), false);

  // 5. Switch to chat_bg and open Browser tab -> zero-reload geometric mirroring aligns bgIframe over viewport!
  const srcCountBeforeMirror = srcSetCount;
  h.bridge.state.activeView = { kind: "chat", id: "chat_bg" };
  h.wb.onWorkspaceRendered();
  h.wb.openTab("chat_bg", { kind: "browser", title: "浏览器" });
  const bgSlot = h.wb._automation.getChatSlot("chat_bg");
  // Mount mock viewport & toolbar controls inside the dynamically created chat_bg active browser tab pane so bounds & actions can be asserted
  const bgPane = h.wb._automation.getBrowserTabPane("chat_bg")?.paneEl || bgSlot.bodyEl;
  const bgViewport = h.doc.createElement("div");
  bgViewport.setAttribute("data-wb-browser-viewport", "");
  bgViewport.setAttribute("data-wb-viewport-mode", "live");
  const bgDrop = h.doc.createElement("div");
  bgDrop.setAttribute("data-wb-url-dropdown", "");
  bgDrop.classList.add("wb-browser-dropdown", "hidden");
  bgPane.appendChild(bgViewport);
  bgPane.appendChild(bgDrop);

  const mirrored = h.wb._automation.syncWebBgIframeBounds("chat_bg");
  assert.equal(mirrored, true);
  assert.equal(h.wb._automation.getBgIframeEntry("chat_bg").iframe, originalIframe, "Must keep exact same iframe node without reparenting");
  assert.equal(originalIframe.parentNode, host, "Iframe must remain inside bgHostEl without DOM reparenting");
  assert.equal(srcSetCount, srcCountBeforeMirror, "Live mirroring must cause ZERO iframe reloads");
  assert.equal(originalIframe.style.position, "fixed");
  assert.equal(originalIframe.style.left, "820px");
  assert.equal(originalIframe.style.top, "96px");
  assert.equal(originalIframe.style.width, "520px");
  assert.equal(originalIframe.style.height, "680px");
  assert.equal(originalIframe.style.opacity, "1");
  assert.equal(originalIframe.style.pointerEvents, "auto");
  assert.ok(Number(originalIframe.style.zIndex) >= 28);
  assert.equal(originalIframe.getAttribute("aria-hidden"), null);
  assert.equal(originalIframe.getAttribute("tabindex"), null);

  // Opening a blocking overlay (.wb-browser-dropdown) immediately hides bgIframe offscreen without reload
  bgDrop.classList.remove("hidden");
  assert.equal(h.wb._automation.syncWebBgIframeBounds("chat_bg"), false);
  assert.equal(originalIframe.style.left, "-10000px");
  assert.equal(originalIframe.style.top, "-10000px");
  assert.equal(originalIframe.style.opacity, "0");
  assert.equal(originalIframe.style.pointerEvents, "none");
  assert.equal(srcSetCount, srcCountBeforeMirror, "Hiding offscreen must not reload iframe");

  // Closing dropdown immediately restores live geometry
  bgDrop.classList.add("hidden");
  assert.equal(h.wb._automation.syncWebBgIframeBounds("chat_bg"), true);
  assert.equal(originalIframe.style.opacity, "1");
  assert.equal(originalIframe.style.left, "820px");

  // Opening serversDrawerOpen immediately hides bgIframe offscreen
  bgState.browser.serversDrawerOpen = true;
  assert.equal(h.wb._automation.syncWebBgIframeBounds("chat_bg"), false);
  assert.equal(originalIframe.style.opacity, "0");
  bgState.browser.serversDrawerOpen = false;
  assert.equal(h.wb._automation.syncWebBgIframeBounds("chat_bg"), true);

  // Pausing auto-sync moves bgIframe offscreen without reload; resuming puts it right back
  h.wb._automation.toggleBackgroundLiveSync("chat_bg");
  assert.equal(bgState.browser.autoSyncBg, false);
  assert.equal(bgState.browser.viewingBackground, false);
  assert.equal(originalIframe.style.opacity, "0");
  assert.equal(originalIframe.style.left, "-10000px");
  assert.equal(srcSetCount, srcCountBeforeMirror);

  h.wb._automation.toggleBackgroundLiveSync("chat_bg");
  assert.equal(bgState.browser.autoSyncBg, true);
  assert.equal(bgState.browser.viewingBackground, true);
  assert.equal(originalIframe.style.opacity, "1");
  assert.equal(originalIframe.style.left, "820px");
  assert.equal(srcSetCount, srcCountBeforeMirror);

  // Switching to non-browser tab ("files") moves bgIframe offscreen immediately
  h.wb.openTab("chat_bg", { kind: "files", title: "文件" });
  assert.equal(originalIframe.style.opacity, "0");
  assert.equal(originalIframe.style.left, "-10000px");

  // Switching back to browser tab restores live bgIframe cleanly & inspect-mode messages work when mirrored
  h.wb.openTab("chat_bg", { kind: "browser", title: "浏览器" });
  assert.equal(originalIframe.style.opacity, "1");
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: originalIframe.contentWindow,
    data: { type: `${h.tokens.msgPrefix}-inspect-mode-changed`, enabled: true },
  });
  assert.equal(bgState.browser.inspectMode, true, "Inspect mode updates from live mirrored bgIframe should be accepted");
  // Toolbar buttons bound on chat_bg browser tab pane (back/forward/inspect) operate on bgIframe when viewing background
  const bgBackBtn = h.doc.createElement("button");
  bgBackBtn.setAttribute("data-wb-nav", "back");
  const bgFwdBtn = h.doc.createElement("button");
  bgFwdBtn.setAttribute("data-wb-nav", "forward");
  bgPane.appendChild(bgBackBtn);
  bgPane.appendChild(bgFwdBtn);
  h.wb.openTab("chat_bg", { kind: "browser", title: "浏览器" });
  h.wb._automation.syncBackgroundToForeground("chat_bg");
  // Trigger a fresh bind by toggling serversDrawerOpen off via syncBackgroundToForeground
  bgState.browser.serversDrawerOpen = true;
  h.wb.syncBackgroundToForeground("chat_bg");
  bgBackBtn.dispatchEvent({ type: "click" });
  bgFwdBtn.dispatchEvent({ type: "click" });
  assert.equal(bgBackCalls, 1, "Web toolbar back button should call bgIframe history.back() when viewing background");
  assert.equal(bgFwdCalls, 1, "Web toolbar forward button should call bgIframe history.forward() when viewing background");

  // 6. onChatRemoved destroys background iframe cleanly
  assert.equal(h.wb._automation.getBgIframeCount(), 1);
  h.wb.onChatRemoved("chat_bg");
  assert.equal(h.wb._automation.getBgIframeCount(), 0);
  assert.equal(h.wb._automation.getBgIframeEntry("chat_bg"), null);
  assert.equal(host.children.length, 0, `Background iframe must be removed from #${h.tokens.bgHostId}`);
  assert.equal(originalIframe.src, "about:blank");
});

test("admin-server.mjs injected iframe automation script skips fake cursor and avoids top-level focus/ancestor-scroll in background mode", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-bg-script-test-"));
  const appDir = path.join(rootDir, "app");
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(
    path.join(appDir, "index.html"),
    '<!doctype html><html><head><title>Proxy BG Test</title></head><body><button id="cta">Save</button><input id="name" /><select id="role"><option value="qa">QA</option><option value="dev">Dev</option></select></body></html>',
    "utf8",
  );

  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: { allowAllSessions: true, agent: { cwd: appDir } },
  });
  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Injected Script BG Test", defaultCwd: appDir }),
      })
    ).json();
    const chatId = createRes.chat.id;
    const srvRes = await (
      await fetch(`${base}/api/chats/${chatId}/preview-servers/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: appDir, mode: "static", label: "BG Static" }),
      })
    ).json();
    assert.equal(srvRes.ok, true);

    const html = await (await fetch(`${base}/api/preview-proxy/${encodeURIComponent(srvRes.server.id)}/`)).text();
    const m = html.match(/<script data-([a-z]+)-telemetry="1">([\s\S]*?)<\/script>/);
    assert.ok(m, "Injected telemetry+cmd script should exist in proxied HTML");
    const scriptPrefix = m[1];
    const scriptBody = m[2];
    const msgPrefix = scriptBody.match(/type\s*!==\s*["']([a-z]+)-browser-cmd["']/)?.[1] || "workbench";

    // Build mock iframe DOM sandbox to execute the real injected script
    const focusCalls = [];
    const scrollIntoViewCalls = [];
    const windowScrollToCalls = [];
    const dispatchedEvents = [];
    const parentMessages = [];
    let cursorHostMounted = false;
    const windowListeners = new Map();

    const makeDomNode = (tagName, id, { rect = { left: 20, top: 1200, width: 100, height: 32, right: 120, bottom: 1232 }, text = "" } = {}) => {
      const node = {
        nodeType: 1,
        tagName: tagName.toUpperCase(),
        id,
        value: "",
        innerText: text,
        textContent: text,
        className: "",
        style: { cssText: "" },
        classList: createMockClassList(),
        children: [],
        parentElement: null,
        getAttribute: () => "",
        setAttribute() {},
        getBoundingClientRect: () => rect,
        scrollIntoView() {
          scrollIntoViewCalls.push(id);
        },
        focus() {
          focusCalls.push(id);
        },
        dispatchEvent(ev) {
          dispatchedEvents.push({ id, type: ev?.type, key: ev?.key });
          return true;
        },
        scrollBy() {},
        scrollTo() {},
        closest: () => null,
      };
      return node;
    };

    const ctaBtn = makeDomNode("button", "cta", { text: "Save" });
    const nameInput = makeDomNode("input", "name");
    const roleSelect = makeDomNode("select", "role");
    const nodesBySel = { "#cta": ctaBtn, "#name": nameInput, "#role": roleSelect };

    const docElChildren = [];
    const mockDoc = {
      title: "Proxy BG Test",
      readyState: "complete",
      activeElement: null,
      body: { innerText: "Save", outerHTML: "<body><button id=\"cta\">Save</button></body>", dispatchEvent() {} },
      documentElement: {
        contains: (n) => docElChildren.includes(n),
        appendChild(n) {
          if (n?.id === `__${scriptPrefix}_agent_cursor_host__`) cursorHostMounted = true;
          docElChildren.push(n);
          return n;
        },
      },
      getElementById(id) {
        return docElChildren.find((n) => n.id === id) || null;
      },
      createElement(tag) {
        const el = createMockElement(tag);
        el.attachShadow = () => createMockElement("shadow-root");
        return el;
      },
      createElementNS(_ns, tag) {
        return createMockElement(tag);
      },
      querySelector(sel) {
        return nodesBySel[sel] || null;
      },
      querySelectorAll(sel) {
        return nodesBySel[sel] ? [nodesBySel[sel]] : [ctaBtn, nameInput, roleSelect];
      },
      addEventListener() {},
    };

    const parentWin = {
      postMessage(msg, origin) {
        parentMessages.push({ msg, origin });
      },
    };
    const iframeWin = {
      innerWidth: 1280,
      innerHeight: 800,
      scrollX: 0,
      scrollY: 0,
      parent: parentWin,
      location: { origin: base, href: `${base}/api/preview-proxy/${srvRes.server.id}/` },
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      scrollTo(x, y) {
        windowScrollToCalls.push([x, y]);
        iframeWin.scrollX = x;
        iframeWin.scrollY = y;
      },
      scrollBy(dx, dy) {
        iframeWin.scrollX += dx;
        iframeWin.scrollY += dy;
      },
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
      HTMLInputElement: { prototype: {} },
      HTMLTextAreaElement: { prototype: {} },
    };
    iframeWin.window = iframeWin;

    class MockEvent {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    }

    const sandbox = {
      window: iframeWin,
      location: iframeWin.location,
      document: mockDoc,
      Event: MockEvent,
      MouseEvent: MockEvent,
      KeyboardEvent: MockEvent,
      FocusEvent: MockEvent,
      URL,
      console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
      setTimeout,
      clearTimeout,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(scriptBody, sandbox, { filename: "injected-proxy-telemetry-cmd.js" });

    const sendCmd = async (cmdId, action, params) => {
      const prevLen = parentMessages.length;
      for (const fn of windowListeners.get("message") || []) {
        fn({
          source: parentWin,
          origin: base,
          data: { type: `${msgPrefix}-browser-cmd`, cmdId, action, params },
        });
      }
      await waitForCondition(() => parentMessages.slice(prevLen).some((m) => m.msg?.type === `${msgPrefix}-browser-cmd-result` && m.msg?.cmdId === cmdId));
      return parentMessages.find((m) => m.msg?.type === `${msgPrefix}-browser-cmd-result` && m.msg?.cmdId === cmdId).msg;
    };

    // 1. Background mode commands: NO el.focus(), NO el.scrollIntoView(), NO cursor host mounted!
    const rClick = await sendCmd("bg_c1", "click", { selector: "#cta", background: true, noCursor: true });
    assert.equal(rClick.ok, true);
    assert.equal(rClick.result.clicked, true);

    const rType = await sendCmd("bg_t1", "type", { selector: "#name", text: "Alice", background: true, noCursor: true, pressEnter: true });
    assert.equal(rType.ok, true);
    assert.equal(nameInput.value, "Alice");

    const rSelect = await sendCmd("bg_s1", "select", { selector: "#role", value: "qa", background: true, noCursor: true });
    assert.equal(rSelect.ok, true);
    assert.equal(roleSelect.value, "qa");

    const rPress = await sendCmd("bg_p1", "press_key", { selector: "#name", key: "Escape", background: true, noCursor: true });
    assert.equal(rPress.ok, true);

    assert.equal(cursorHostMounted, false, "Background mode must NEVER mount fake agent cursor overlay");
    assert.deepEqual(focusCalls, [], "Background mode must NEVER call el.focus() (prevents stealing top-level focus)");
    assert.deepEqual(scrollIntoViewCalls, [], "Background mode must NEVER call scrollIntoView() (prevents scrolling ancestor frames)");
    assert.ok(windowScrollToCalls.length >= 1, "Background mode should scroll only iframe's own window");
    assert.ok(
      dispatchedEvents.some((e) => e.id === "name" && e.type === "focusin"),
      "Background mode should still emit synthetic focusin on form controls",
    );
    assert.ok(dispatchedEvents.some((e) => e.id === "cta" && e.type === "click"));
    assert.ok(dispatchedEvents.some((e) => e.id === "name" && e.type === "keydown" && e.key === "Escape"));

    // 2. Foreground mode (no background / noCursor): DOES call focus, scrollIntoView, and mounts fake cursor
    const rFgClick = await sendCmd("fg_c1", "click", { selector: "#cta" });
    assert.equal(rFgClick.ok, true);
    assert.equal(cursorHostMounted, true, "Foreground click should mount agent cursor overlay");
    assert.deepEqual(focusCalls, ["cta"]);
    assert.deepEqual(scrollIntoViewCalls, ["cta"]);
  } finally {
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("macos/main.swift background automation script, Swift focus/dialog/scheme/teardown contracts & workbench.css non-wrapping bar", async () => {
  const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");
  const cssSrc = fs.readFileSync(WORKBENCH_CSS_PATH, "utf8");

  // 1. Extract & execute buildAutomationFunctionBody() in VM sandbox to test skipCursor on background vs foreground
  const fnMarker = "private func buildAutomationFunctionBody() -> String {";
  const fnIdx = swiftSrc.indexOf(fnMarker);
  assert.ok(fnIdx >= 0, "buildAutomationFunctionBody not found in macos/main.swift");
  const bodyStart = swiftSrc.indexOf('#"""\n', fnIdx);
  const bodyEnd = swiftSrc.indexOf('\n"""#', bodyStart);
  assert.ok(bodyStart >= 0 && bodyEnd > bodyStart);
  const jsBody = swiftSrc.slice(bodyStart + '#"""\n'.length, bodyEnd);

  let swiftCursorMounted = false;
  let btnClicked = false;
  const mockBtn = {
    nodeType: 1,
    tagName: "BUTTON",
    id: "go",
    innerText: "Go",
    textContent: "Go",
    className: "",
    getAttribute: () => "",
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 80, height: 30, right: 90, bottom: 40 }),
    scrollIntoView() {},
    focus() {},
    dispatchEvent() {},
    click() {
      btnClicked = true;
    },
  };
  const mockInput = {
    nodeType: 1,
    tagName: "INPUT",
    id: "q",
    value: "",
    className: "",
    getAttribute: () => "",
    getBoundingClientRect: () => ({ left: 10, top: 60, width: 140, height: 30, right: 150, bottom: 90 }),
    scrollIntoView() {},
    focus() {},
    dispatchEvent() {},
  };
  const nodes = { "#go": mockBtn, "#q": mockInput };
  const docRootChildren = [];
  const swiftDoc = {
    title: "Swift Auto Page",
    readyState: "complete",
    activeElement: mockInput,
    body: { innerText: "Go", textContent: "Go", outerHTML: "<body></body>" },
    documentElement: {
      clientWidth: 1280,
      clientHeight: 800,
      scrollHeight: 1600,
      appendChild(n) {
        if (n?.id === "__workbench_agent_cursor_host__") swiftCursorMounted = true;
        docRootChildren.push(n);
        return n;
      },
    },
    getElementById: (id) => docRootChildren.find((x) => x.id === id) || null,
    createElement(tag) {
      const el = createMockElement(tag);
      el.attachShadow = () => createMockElement("shadow-root");
      return el;
    },
    createElementNS: (_ns, tag) => createMockElement(tag),
    querySelector: (s) => nodes[s] || null,
    querySelectorAll: (s) => (nodes[s] ? [nodes[s]] : []),
  };
  class SimpleEvt {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }
  const swiftWin = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    location: { href: "https://swift-bg.example/" },
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    scrollBy(dx, dy) {
      swiftWin.scrollX += dx;
      swiftWin.scrollY += dy;
    },
    scrollTo(x, y) {
      swiftWin.scrollX = x;
      swiftWin.scrollY = y;
    },
    HTMLInputElement: { prototype: {} },
    HTMLTextAreaElement: { prototype: {} },
    HTMLSelectElement: { prototype: {} },
  };
  swiftWin.window = swiftWin;
  const swiftSandbox = {
    window: swiftWin,
    document: swiftDoc,
    Event: SimpleEvt,
    MouseEvent: SimpleEvt,
    PointerEvent: SimpleEvt,
    InputEvent: SimpleEvt,
    KeyboardEvent: SimpleEvt,
    setTimeout,
    clearTimeout,
  };
  swiftSandbox.globalThis = swiftSandbox;
  const runSwiftAuto = vm.runInNewContext(`(async function(cmd, params) {\n${jsBody}\n})`, swiftSandbox, {
    filename: "macos/main.swift#automation",
  });

  // Background click + type + scroll -> works cleanly without mounting cursor host
  const bgClickRes = await runSwiftAuto("click", { selector: "#go", background: true, noCursor: true });
  assert.equal(bgClickRes.ok, true);
  assert.equal(btnClicked, true);
  const bgTypeRes = await runSwiftAuto("type", { selector: "#q", text: "hello", background: true, noCursor: true });
  assert.equal(bgTypeRes.ok, true);
  assert.equal(mockInput.value, "hello");
  const bgScrollRes = await runSwiftAuto("scroll", { deltaY: 320, background: true, noCursor: true });
  assert.equal(bgScrollRes.ok, true);
  assert.equal(bgScrollRes.result.scrollY, 320);
  assert.equal(swiftCursorMounted, false, "Swift automation script must skip fake cursor in background mode");

  // Foreground click (noCursor: false) -> mounts cursor host
  const fgClickRes = await runSwiftAuto("click", { selector: "#go", background: false, noCursor: false });
  assert.equal(fgClickRes.ok, true);
  assert.equal(swiftCursorMounted, true, "Foreground click should mount fake cursor overlay");

  // 2. Verify Swift native isolation & live mirror contracts in macos/main.swift
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?var isInteractiveVisible:\s*Bool\s*=\s*false/);
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?var passThroughMouseEvents:\s*Bool\s*=\s*false/);
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?var isRemoteControlling:\s*Bool\s*=\s*false/);
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?override var acceptsFirstResponder:\s*Bool\s*\{\s*canAcceptUserInitiatedFocus\(\)\s*\}/);
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?override var canBecomeKeyView:\s*Bool\s*\{\s*false\s*\}/);
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?override func becomeFirstResponder\(\)\s*->\s*Bool\s*\{\s*guard canAcceptUserInitiatedFocus\(\) else \{\s*return false\s*\}/);
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?override func hitTest\(_ point: NSPoint\)\s*->\s*NSView\?\s*\{\s*(?:if isRemoteControlling\s*\{\s*return super\.hitTest\(point\)\s*\}\s*)?guard isInteractiveVisible,\s*!isHidden,\s*!passThroughMouseEvents else \{\s*return nil\s*\}/);

  assert.match(
    swiftSrc,
    /override func makeFirstResponder\(_ responder: NSResponder\?\)\s*->\s*Bool\s*\{[\s\S]*?if let bgWV = v as\? BackgroundAutomationWebView\s*\{\s*guard bgWV\.canAcceptUserInitiatedFocus\(in: self\) else \{\s*return false\s*\}/,
    "UnifiedTitlebarWindow.makeFirstResponder must gate BackgroundAutomationWebView on user-initiated focus",
  );

  assert.match(
    swiftSrc,
    /private func ensureAutomationSlot\([\s\S]*?chatId: String[\s\S]*?BackgroundAutomationWebView\([\s\S]*?bwv\.isInteractiveVisible = false[\s\S]*?bwv\.isHidden = true[\s\S]*?positioned:\s*\.below,\s*relativeTo:\s*mainWV/,
  );
  assert.match(
    swiftSrc,
    /private func handleSyncBounds\(_ dict: \[String: Any\]\)[\s\S]*?resolvedSlotSource\(from: dict,\s*key: "displaySlot",\s*defaultSource: \.foreground\)/,
    "handleSyncBounds must route displaySlot between foreground and background slots",
  );
  assert.match(
    swiftSrc,
    /private func applyBrowserBounds\(\)[\s\S]*?if let bg = bwv as\? BackgroundAutomationWebView\s*\{\s*bg\.isInteractiveVisible = true/,
    "applyBrowserBounds must enable isInteractiveVisible only when mirroring background slot",
  );
  assert.match(
    swiftSrc,
    /private func hideSlotWebView\([\s\S]*?if let bg = bwv as\? BackgroundAutomationWebView\s*\{\s*bg\.isInteractiveVisible = false/,
    "hideSlotWebView must reset isInteractiveVisible when hiding background slot",
  );
  assert.match(swiftSrc, /if isBackground\s*\{\s*cfg\.mediaTypesRequiringUserActionForPlayback = \.all\s*\}/);

  // resolvedCommandTarget defaults to .background
  assert.match(
    swiftSrc,
    /private func resolvedCommandTarget\([\s\S]*?return chosen == BrowserSlotSource\.foreground\.rawValue \? \.foreground : \.background/,
  );

  // closeBrowserTab tears down a single foreground tab slot; closeBackgroundTab tears down a single bg tab; closeChat tears down all slots
  assert.match(
    swiftSrc,
    /case "closeBrowserTab":[\s\S]*?teardownBrowserSlot\(chatId: chatId,\s*tabId: tabId\)/,
  );
  assert.match(
    swiftSrc,
    /case "closeBackgroundTab":[\s\S]*?teardownAutomationSlot\(chatId:[\s\S]*?tabId:/,
  );
  assert.match(
    swiftSrc,
    /case "closeChat":[\s\S]*?teardownAllBrowserSlots\(forChatId: chatId\)[\s\S]*?teardownAllAutomationSlots\(forChatId: chatId\)/,
  );

  // WKUIDelegate silent background alert / confirm / prompt BEFORE NSAlert.runModal(), emitting [background-dialog] telemetry
  assert.match(swiftSrc, /\[background-dialog\] auto-handled/);
  assert.match(
    swiftSrc,
    /runJavaScriptAlertPanelWithMessage[\s\S]*?automationSlot\(for: webView\)[\s\S]*?emitBackgroundDialogTelemetry[\s\S]*?completionHandler\(\)[\s\S]*?return[\s\S]*?NSAlert\(\)/,
  );
  assert.match(
    swiftSrc,
    /runJavaScriptConfirmPanelWithMessage[\s\S]*?automationSlot\(for: webView\)[\s\S]*?emitBackgroundDialogTelemetry[\s\S]*?completionHandler\(true\)[\s\S]*?return[\s\S]*?NSAlert\(\)/,
  );
  assert.match(
    swiftSrc,
    /runJavaScriptTextInputPanelWithPrompt[\s\S]*?automationSlot\(for: webView\)[\s\S]*?emitBackgroundDialogTelemetry[\s\S]*?completionHandler\(reply\)[\s\S]*?return[\s\S]*?NSAlert\(\)/,
  );

  // createWebViewWith & decidePolicyFor block background custom schemes without NSWorkspace.shared.open
  assert.match(
    swiftSrc,
    /createWebViewWith[\s\S]*?if isBackground\s*\{[\s\S]*?blocked background custom scheme in createWebViewWith[\s\S]*?return nil[\s\S]*?nextNativeBackgroundTabId\(prefix:\s*"bg-pop"[\s\S]*?NSWorkspace\.shared\.open\(url\)/,
  );
  assert.match(
    swiftSrc,
    /decidePolicyFor navigationAction[\s\S]*?if isBackground\s*\{[\s\S]*?blocked background custom scheme via decidePolicyFor[\s\S]*?decisionHandler\(\.cancel\)[\s\S]*?return\s*\}/,
  );

  // 3. Verify workbench.css keeps browser toolbar single-row, preserves bg pill short label at 440px, and stays calm monochrome
  assert.match(cssSrc, /\.wb-browser-bar\s*\{[^}]*flex-wrap:\s*nowrap;/);
  assert.match(cssSrc, /@container\s*\(max-width:\s*580px\)\s*\{[\s\S]*?\.wb-browser-bar\s+\.wb-bg-pill\s+\.wb-bar-txt\s*\{\s*display:\s*inline;/);
  assert.match(cssSrc, /@container\s*\(max-width:\s*480px\)\s*\{[\s\S]*?\.wb-browser-bar\s*\{[^}]*gap:\s*3px;[\s\S]*?\.wb-browser-url-wrap\s*\{[^}]*min-width:\s*70px;/);
  assert.match(cssSrc, /@container\s*\(max-width:\s*380px\)\s*\{[\s\S]*?\.wb-browser-bar\s+\.wb-bg-pill\s+\.wb-bar-txt\s*\{\s*display:\s*none;/);
  assert.match(cssSrc, /\.wb-browser-bar\s+\.wb-bg-pill\s*\{[^}]*height:\s*26px;/);
  assert.match(cssSrc, /\.wb-browser-bar\s+\.wb-bg-pill\s*\{[^}]*border:\s*none;/);
  assert.match(cssSrc, /\.wb-bg-pill\.is-live\s*\{/);
  assert.match(cssSrc, /html\.dark\s+\.wb-bg-pill\.is-live\s*\{/);
  assert.match(cssSrc, /\.wb-bg-pill\.is-paused\s*\{/);
  assert.match(cssSrc, /html\.dark\s+\.wb-bg-pill\.is-paused\s*\{/);
  assert.match(cssSrc, /\.wb-bg-dot\s*\{[^}]*animation:\s*none;/);
  assert.match(cssSrc, /\.wb-non-browser-stage,\s*\.wb-browser-panes-host,\s*\.wb-browser-tab-pane\s*\{/);
  assert.match(cssSrc, /\.wb-browser-dropdown-divider\s*\{/);
  assert.match(cssSrc, /\.wb-browser-new-tab-item\s*\{/);
});

test("workbench.js QA regression suite: idle passive navState/load never hijacks manual foreground, cross-slot inspectMode is isolated/reset, DevTools resizer emits setResizing+blur cleanup, and Web rAF coalesces/cancels on hide", async () => {
  // ---- A. Native mode: passive idle background navState, cross-slot inspectMode isolation/reset, DevTools vertical resizer ----
  const h = createWorkbenchHarness({
    native: true,
    activeChatId: "chat_qa",
  });
  const cs = h.wb._automation.getOrCreateChatState("chat_qa");
  cs.browser.url = "https://manual-fg.example/docs";
  cs.browser.title = "Manual FG";
  cs.browser.bgUrl = "https://bg-idle.example/v1";
  cs.browser.bgTitle = "BG v1";
  cs.browser.autoSyncBg = true;
  cs.browser.viewingBackground = false;
  cs.browser.bgBusy = false;

  h.wb.openTab("chat_qa", { kind: "browser", title: "浏览器" });
  h.urlInput.value = "https://manual-fg.example/docs";
  await new Promise((r) => setTimeout(r, 20));
  const syncCountBeforePassive = h.nativeMessages.filter((m) => m.action === "syncBounds").length;

  // 1a. Passive background navState while idle (!bgBusy && !viewingBackground) MUST NOT steal foreground!
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_qa",
    source: "background",
    url: "https://bg-idle.example/v2-hmr",
    title: "BG v2 HMR",
    loading: false,
    canGoBack: true,
    canGoForward: false,
    error: "",
  });
  assert.equal(cs.browser.viewingBackground, false, "Idle passive background navState must NEVER hijack manual foreground");
  assert.equal(cs.browser.bgUrl, "https://bg-idle.example/v2-hmr", "bgUrl should still update silently");
  assert.equal(cs.browser.bgTitle, "BG v2 HMR");
  assert.equal(cs.browser.bgCanGoBack, true);
  assert.equal(h.urlInput.value, "https://manual-fg.example/docs");
  assert.equal(h.bgPillText.textContent, "后台页面");
  assert.equal(
    h.nativeMessages.filter((m) => m.action === "syncBounds").length,
    syncCountBeforePassive,
    "Idle passive background navState must not emit syncBounds",
  );

  // 2a. Native inspectModeChanged from non-displayed slot must be ignored regardless of enabled=true or enabled=false
  cs.browser.inspectMode = true;
  assert.equal(h.wb._automation.getDisplayedBrowserSlot(cs.browser), "foreground");
  h.wb._automation.handleNativeBrowserEvent({
    type: "inspectModeChanged",
    chatId: "chat_qa",
    source: "background",
    enabled: false,
  });
  assert.equal(cs.browser.inspectMode, true, "Non-displayed background inspectModeChanged(false) must not clear foreground inspectMode");

  // 2b. Switching to background via openTab(url === bgUrl) resets active foreground inspectMode before flipping viewingBackground=true
  const inspectResetsBefore = h.nativeMessages.filter((m) => m.action === "setInspectMode" && m.enabled === false).length;
  h.wb.openTab("chat_qa", { kind: "browser", url: "https://bg-idle.example/v2-hmr" });
  assert.equal(cs.browser.viewingBackground, true);
  assert.equal(cs.browser.inspectMode, false, "openTab matching bgUrl must reset inspectMode before flipping to background");
  assert.ok(
    h.nativeMessages.filter((m) => m.action === "setInspectMode" && m.enabled === false).length > inspectResetsBefore,
    "openTab matching bgUrl must notify native setInspectMode(false)",
  );

  // While displaying background with inspectMode=true, foreground inspectModeChanged(false/true) must be ignored
  cs.browser.inspectMode = true;
  h.wb._automation.handleNativeBrowserEvent({
    type: "inspectModeChanged",
    chatId: "chat_qa",
    source: "foreground",
    enabled: false,
  });
  assert.equal(cs.browser.inspectMode, true, "Non-displayed foreground inspectModeChanged(false) must not clear background inspectMode");
  h.wb._automation.handleNativeBrowserEvent({
    type: "inspectModeChanged",
    chatId: "chat_qa",
    source: "foreground",
    enabled: true,
  });
  assert.equal(cs.browser.inspectMode, true);

  // 3a. DevTools vertical resizer emits setResizing true/false and cleans up on window blur fallback
  const resizingBefore = h.nativeMessages.filter((m) => m.action === "setResizing").length;
  h.dtResizer.dispatchEvent({ type: "mousedown", clientY: 500, preventDefault() {} });
  const afterDown = h.nativeMessages.filter((m) => m.action === "setResizing").slice(resizingBefore);
  assert.equal(afterDown.length, 1);
  assert.equal(afterDown[0].resizing, true, "DevTools vertical resizer mousedown must send setResizing: true");
  assert.equal(h.dtResizer.classList.contains("dragging"), true);

  // Simulate losing window focus mid-drag (no mouseup!)
  h.dispatchWindowEvent("blur");
  const afterBlur = h.nativeMessages.filter((m) => m.action === "setResizing").slice(resizingBefore);
  assert.equal(afterBlur.length, 2);
  assert.equal(afterBlur[1].resizing, false, "DevTools vertical resizer window blur fallback must send setResizing: false");
  assert.equal(h.dtResizer.classList.contains("dragging"), false);

  // ---- B. Web mode: passive bg iframe load, cross-slot Web message isolation, bg command inspect reset, rAF coalescing & cancel on hide ----
  const pickedDrafts = [];
  const chats = [
    {
      id: "chat_web_qa",
      title: "Web QA Chat",
      resources: [],
      previewDomain: "web-qa.dev.example.test",
      previewServers: [
        {
          id: "srv_web_qa",
          status: "running",
          domain: "web-qa.dev.example.test",
          url: "https://web-qa.dev.example.test",
          localUrl: "http://127.0.0.1:45222",
          port: 45222,
        },
      ],
      members: [],
    },
  ];
  const hw = createWorkbenchHarness({
    native: false,
    activeChatId: "chat_web_qa",
    chats,
    onIframeSrcSet(iframe, src) {
      if (src && src !== "about:blank") {
        iframe.contentDocument.title = "Web BG App";
        setTimeout(() => iframe.dispatchEvent({ type: "load" }), 5);
      }
    },
  });
  hw.bridge.setDraftAttachments = (_k, list) => {
    pickedDrafts.splice(0, pickedDrafts.length, ...list);
  };

  await hw.wb.handleBrowserCommand({
    cmdId: "qa_web_bg_nav",
    chatId: "chat_web_qa",
    action: "navigate",
    params: { url: "https://web-qa.dev.example.test/bg" },
  });
  const wcs = hw.wb._automation.getChatState("chat_web_qa");
  const bgEntry = hw.wb._automation.getBgIframeEntry("chat_web_qa");

  // Open browser tab on manual foreground URL while idle (!bgBusy -> viewingBackground=false, autoSyncBg=true)
  hw.wb.openTab("chat_web_qa", { kind: "browser", url: "https://web-qa.dev.example.test/fg" });
  const fgIframe = hw.doc.createElement("iframe");
  fgIframe.setAttribute("data-wb-browser-iframe", "");
  fgIframe.setAttribute("data-wb-chat-id", "chat_web_qa");
  fgIframe.src = "/api/preview-proxy/srv_web_qa/fg";
  hw.bodyEl.appendChild(fgIframe);

  assert.equal(wcs.browser.viewingBackground, false);
  assert.equal(wcs.browser.autoSyncBg, true);
  assert.equal(wcs.browser.bgBusy, false);

  // 1b. Passive bgIframe "load" while idle on manual foreground MUST NOT hijack viewingBackground or reveal bgIframe!
  bgEntry.iframe.contentDocument.title = "Passive BG Reload";
  bgEntry.iframe.dispatchEvent({ type: "load" });
  assert.equal(wcs.browser.viewingBackground, false, "Passive Web bgIframe load while idle must NEVER hijack manual foreground");
  assert.equal(wcs.browser.bgTitle, "Passive BG Reload");
  assert.equal(bgEntry.iframe.style.opacity, "0", "bgIframe must stay offscreen after passive load while on manual foreground");

  // 2c. Background command (Web reload) flipping viewingBackground false -> true must reset foreground inspectMode
  wcs.browser.inspectMode = true;
  await hw.wb.handleBrowserCommand({
    cmdId: "qa_web_bg_reload",
    chatId: "chat_web_qa",
    action: "reload",
  });
  assert.equal(wcs.browser.viewingBackground, true);
  assert.equal(wcs.browser.inspectMode, false, "Web bg reload switching to background must reset prior foreground inspectMode");
  assert.equal(bgEntry.iframe.style.opacity, "1", "bgIframe should now be mirrored live");

  // 2d. While viewing background, lingering foreground iframe inspect/elementPicked messages must be rejected!
  wcs.browser.inspectMode = true;
  hw.dispatchWindowMessage({
    origin: hw.win.location.origin,
    source: fgIframe.contentWindow,
    data: { type: `${hw.tokens.msgPrefix}-inspect-mode-changed`, enabled: false },
  });
  assert.equal(wcs.browser.inspectMode, true, "Underlying foreground iframe must not overwrite background inspectMode");
  hw.dispatchWindowMessage({
    origin: hw.win.location.origin,
    source: fgIframe.contentWindow,
    data: { type: `${hw.tokens.msgPrefix}-element-picked`, element: { tagName: "div", selector: "#stale-fg" } },
  });
  assert.equal(pickedDrafts.length, 0, "Underlying foreground iframe elementPicked must be rejected while viewing background");

  // 3b. Web scheduleNativeBrowserBoundsSync coalesces burst calls into 1 rAF and hideNativeBrowserImmediately cancels pending rAF!
  await new Promise((r) => setTimeout(r, 15));
  const schedBefore = hw.rafStats.scheduled;
  const cancelBefore = hw.rafStats.cancelled;
  const execBefore = hw.rafStats.executed;
  hw.wb._automation.scheduleNativeBrowserBoundsSync({ defer: true });
  hw.wb._automation.scheduleNativeBrowserBoundsSync({ defer: true });
  hw.wb._automation.scheduleNativeBrowserBoundsSync({ defer: true });
  assert.equal(hw.rafStats.scheduled - schedBefore, 1, "Multiple Web scheduleNativeBrowserBoundsSync calls must coalesce into 1 rAF");

  // Hide immediately BEFORE the rAF fires -> must cancel the pending rAF and keep bgIframe offscreen!
  hw.wb.hideNativeBrowserImmediately("chat_web_qa");
  assert.equal(hw.rafStats.cancelled - cancelBefore, 1, "hideNativeBrowserImmediately must cancel pending Web rAF");
  assert.equal(bgEntry.iframe.style.opacity, "0");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hw.rafStats.executed, execBefore, "Cancelled Web rAF must never fire after hideNativeBrowserImmediately");
  assert.equal(bgEntry.iframe.style.opacity, "0", "bgIframe must remain offscreen after cancelled rAF window");
});

test("Admin Server + CollabChatManager E2E: default background target, explicit foreground target, telemetry source filters & browser_open foreground option", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-bg-e2e-test-"));
  const appDir = path.join(rootDir, "app");
  fs.mkdirSync(appDir, { recursive: true });

  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: { allowAllSessions: true, agent: { cwd: appDir } },
    chatSessionFactory: createFakeChatSessionFactoryForTest(async ({ prompt }) => {
      if (prompt.includes("OPEN_DEFAULT_BG")) {
        return '已后台预热。\n```group-actions\n[{"type":"browser_open","url":"http://127.0.0.1:41234/bg-default","title":"BG Default"}]\n```';
      }
      if (prompt.includes("OPEN_EXPLICIT_FG")) {
        return '已前景打开。\n```group-actions\n[{"type":"browser_open","url":"http://127.0.0.1:41234/fg-login","title":"SSO Login","foreground":true}]\n```';
      }
      if (prompt.includes("OPEN_TARGET_FG")) {
        return '已前景打开2。\n```group-actions\n[{"type":"browser_open","url":"http://127.0.0.1:41234/fg-target","target":"foreground"}]\n```';
      }
      return "ok";
    }),
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;
  let sseReq = null;
  const sseEvents = [];

  const openSse = () =>
    new Promise((resolve, reject) => {
      sseReq = http.get(`${base}/api/events`, (res) => {
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let sep;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const rawBlock = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            let eventName = "message";
            const dataLines = [];
            for (const line of rawBlock.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length) {
              try {
                sseEvents.push({ event: eventName, data: JSON.parse(dataLines.join("\n")) });
              } catch {}
            }
          }
        });
        resolve(res);
      });
      sseReq.on("error", reject);
    });

  try {
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "BG Automation E2E", defaultCwd: appDir }),
      })
    ).json();
    assert.equal(createRes.ok, true);
    const chatId = createRes.chat.id;

    await openSse();
    await waitForCondition(() => sseEvents.some((e) => e.event === "status"));

    // Helper: wait for next browser_cmd matching predicate and reply with command-result
    const ackNextCmd = async (predicate, replyPayload = {}) => {
      await waitForCondition(() => sseEvents.some((e) => e.event === "browser_cmd" && predicate(e.data)));
      const evt = [...sseEvents].reverse().find((e) => e.event === "browser_cmd" && predicate(e.data));
      await fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cmdId: evt.data.cmdId,
          target: evt.data.target,
          ok: true,
          result: { url: evt.data.params?.url || "https://ok.example/", title: "OK", ...replyPayload },
        }),
      });
      return evt.data;
    };

    // 1. POST /browser/command without target -> defaults to "background"
    const bgCmdP = fetch(`${base}/api/chats/${chatId}/browser/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "click", params: { selector: "#go" } }),
    }).then((r) => r.json());
    const bgCmdEvt = await ackNextCmd((d) => d.action === "click");
    assert.equal(bgCmdEvt.target, "background");
    assert.equal((await bgCmdP).ok, true);

    // 2. POST /browser/command with explicit target="foreground" -> dispatches "foreground"
    const fgCmdP = fetch(`${base}/api/chats/${chatId}/browser/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reload", target: "foreground", params: {} }),
    }).then((r) => r.json());
    const fgCmdEvt = await ackNextCmd((d) => d.action === "reload");
    assert.equal(fgCmdEvt.target, "foreground");
    assert.equal((await fgCmdP).ok, true);

    // 3. GET /browser/state?live=1 defaults to "background"; ?live=1&target=foreground dispatches "foreground"
    const liveBgP = fetch(`${base}/api/chats/${chatId}/browser/state?live=1`).then((r) => r.json());
    const liveBgEvt = await ackNextCmd((d) => d.action === "state" && d.target === "background", { interactiveCount: 3 });
    assert.equal(liveBgEvt.target, "background");
    assert.equal((await liveBgP).interactiveCount, 3);

    const liveFgP = fetch(`${base}/api/chats/${chatId}/browser/state?live=1&target=foreground`).then((r) => r.json());
    const liveFgEvt = await ackNextCmd((d) => d.action === "state" && d.target === "foreground", { interactiveCount: 7 });
    assert.equal(liveFgEvt.target, "foreground");
    assert.equal((await liveFgP).interactiveCount, 7);

    // 4. Telemetry source filtering over HTTP API
    await fetch(`${base}/api/chats/${chatId}/browser/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "foreground",
        navState: { url: "https://fg.example/home", title: "FG Home", loading: false, source: "foreground" },
        events: [
          { category: "console", level: "error", text: "FG error", ts: Date.now() - 200 },
          { category: "network", kind: "fetch", method: "GET", url: "https://fg.example/api/a", status: 500, failed: true, ts: Date.now() - 180 },
        ],
      }),
    });
    await fetch(`${base}/api/chats/${chatId}/browser/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "background",
        navState: { url: "https://bg.example/test", title: "BG Test", loading: false, source: "background" },
        events: [
          { category: "console", level: "warn", text: "[background-dialog] auto-handled alert: hi -> dismissed", source: "native-background-dialog", ts: Date.now() - 100 },
          { category: "network", kind: "fetch", method: "POST", url: "https://bg.example/api/b", status: 502, failed: true, ts: Date.now() - 80 },
        ],
      }),
    });

    const bgCon = await (await fetch(`${base}/api/chats/${chatId}/browser/console?source=background`)).json();
    const fgCon = await (await fetch(`${base}/api/chats/${chatId}/browser/console?source=foreground`)).json();
    assert.equal(bgCon.entries.length, 1);
    assert.match(bgCon.entries[0].text, /\[background-dialog\]/);
    assert.equal(fgCon.entries.length, 1);
    assert.equal(fgCon.entries[0].text, "FG error");

    const bgNet = await (await fetch(`${base}/api/chats/${chatId}/browser/network?source=background&failed=1`)).json();
    const fgNet = await (await fetch(`${base}/api/chats/${chatId}/browser/network?source=foreground&failed=1`)).json();
    assert.equal(bgNet.entries.length, 1);
    assert.equal(bgNet.entries[0].status, 502);
    assert.equal(fgNet.entries.length, 1);
    assert.equal(fgNet.entries[0].status, 500);

    const stateAfter = await (await fetch(`${base}/api/chats/${chatId}/browser/state`)).json();
    assert.equal(stateAfter.summary.foregroundNavState.url, "https://fg.example/home");
    assert.equal(stateAfter.summary.backgroundNavState.url, "https://bg.example/test");

    // 5. CollabChatManager browser_open: default -> background, foreground:true -> foreground, target:"foreground" -> foreground
    const m1P = fetch(`${base}/api/chats/${chatId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "OPEN_DEFAULT_BG" }),
    }).then((r) => r.json());
    const openBgEvt = await ackNextCmd((d) => d.action === "navigate" && d.params?.url === "http://127.0.0.1:41234/bg-default");
    assert.equal(openBgEvt.target, "background", "browser_open without foreground flag must default to background");
    assert.equal((await m1P).ok, true);

    const m2P = fetch(`${base}/api/chats/${chatId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "OPEN_EXPLICIT_FG" }),
    }).then((r) => r.json());
    const openFgEvt = await ackNextCmd((d) => d.action === "navigate" && d.params?.url === "http://127.0.0.1:41234/fg-login");
    assert.equal(openFgEvt.target, "foreground", "browser_open with foreground:true must dispatch foreground");
    assert.equal((await m2P).ok, true);

    const m3P = fetch(`${base}/api/chats/${chatId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "OPEN_TARGET_FG" }),
    }).then((r) => r.json());
    const openFgTargetEvt = await ackNextCmd((d) => d.action === "navigate" && d.params?.url === "http://127.0.0.1:41234/fg-target");
    assert.equal(openFgTargetEvt.target, "foreground", 'browser_open with target:"foreground" must dispatch foreground');
    assert.equal((await m3P).ok, true);
  } finally {
    try {
      sseReq?.destroy();
    } catch {}
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("BrowserBridge O(1) incremental counters stay exact across ring-buffer overflow, reconciliation, replacement, and clear", () => {
  const events = [];
  const bb = new BrowserBridge({
    maxConsole: 10,
    maxNetwork: 10,
    onEvent: (type, payload) => events.push({ type, payload }),
  });

  // Push 12 console entries (first 2 evicted: 1 error, 1 warn) -> remaining 10 have 2 errors, 3 warns
  const consoleBatch = [
    { category: "console", level: "error", text: "evicted err", ts: 1 },
    { category: "console", level: "warn", text: "evicted warn", ts: 2 },
    { category: "console", level: "error", text: "kept err 1", ts: 3 },
    { category: "console", level: "error", text: "kept err 2", ts: 4 },
    { category: "console", level: "warn", text: "kept warn 1", ts: 5 },
    { category: "console", level: "warn", text: "kept warn 2", ts: 6 },
    { category: "console", level: "warn", text: "kept warn 3", ts: 7 },
    { category: "console", level: "info", text: "info 1", ts: 8 },
    { category: "console", level: "info", text: "info 2", ts: 9 },
    { category: "console", level: "info", text: "info 3", ts: 10 },
    { category: "console", level: "log", text: "log 1", ts: 11 },
    { category: "console", level: "debug", text: "debug 1", ts: 12 },
  ];
  const s1 = bb.ingestTelemetry("c1", { events: consoleBatch });
  assert.equal(s1.consoleTotal, 10);
  assert.equal(s1.errorCount, 2);
  assert.equal(s1.warnCount, 3);

  // Network: resource status=0 (non-failed) reconciled with failed resource -> increments failedNetworkCount
  const s2 = bb.ingestTelemetry("c1", {
    events: [
      { category: "network", kind: "resource", url: "https://a.test/img.png", status: 0, failed: false, ts: 1000 },
      { category: "network", kind: "resource", url: "https://a.test/img.png", status: 0, failed: true, error: "load error", ts: 1100 },
      // Failed resource later replaced by passing fetch -> decrements failedNetworkCount
      { category: "network", kind: "resource", url: "https://a.test/api", status: 500, failed: true, ts: 2000 },
      { category: "network", kind: "fetch", url: "https://a.test/api", status: 200, ok: true, failed: false, ts: 2100 },
    ],
  });
  assert.equal(s2.networkTotal, 2);
  assert.equal(s2.failedNetworkCount, 1);

  // No-op telemetry batch emits zero redundant events
  const prevEmitCount = events.length;
  bb.ingestTelemetry("c1", { events: [] });
  assert.equal(events.length, prevEmitCount);

  // Scoped clears reset counters cleanly
  const s3 = bb.clearTelemetry("c1", { scope: "console" });
  assert.equal(s3.errorCount, 0);
  assert.equal(s3.warnCount, 0);
  assert.equal(s3.failedNetworkCount, 1);

  const s4 = bb.clearTelemetry("c1", { scope: "network" });
  assert.equal(s4.failedNetworkCount, 0);
});

// ==================== Multi-Browser-Tab Support & Zero-Reload Persistent Container Suite ====================

function createMultiTabWorkbenchHarness({
  native = true,
  activeChatId = "chat_mt",
  chats = [],
  onNativeMessage = null,
  onApi = null,
  onIframeSrcSet = null,
} = {}) {
  const code = fs.readFileSync(WORKBENCH_JS_PATH, "utf8");
  const storage = new Map();
  const nativeMessages = [];
  const apiCalls = [];
  const windowListeners = new Map();
  const createdIframes = [];
  const draftAttachments = new Map();

  function parseHtmlIntoPane(paneEl, html, mkEl) {
    paneEl.children.length = 0;
    const s = String(html || "");
    if (!s.trim()) return;

    const wrap = mkEl("div");
    wrap.classList.add("wb-browser-wrap");

    const backBtn = mkEl("button");
    backBtn.setAttribute("data-wb-nav", "back");
    const fwdBtn = mkEl("button");
    fwdBtn.setAttribute("data-wb-nav", "forward");
    const reloadBtn = mkEl("button");
    reloadBtn.setAttribute("data-wb-nav", "reload");

    const urlMatch = s.match(/data-wb-browser-url[^>]*value="([^"]*)"/i);
    const urlInput = mkEl("input");
    urlInput.classList.add("wb-browser-url");
    urlInput.setAttribute("data-wb-browser-url", "");
    urlInput.value = urlMatch ? urlMatch[1] : "";

    const dropBtn = mkEl("button");
    dropBtn.setAttribute("data-wb-url-drop-btn", "");

    const dropdown = mkEl("div");
    dropdown.classList.add("wb-browser-dropdown", "hidden");
    dropdown.setAttribute("data-wb-url-dropdown", "");
    if (s.includes("data-wb-dropdown-new-browser-tab")) {
      const newBlankBtn = mkEl("button");
      newBlankBtn.setAttribute("data-wb-dropdown-new-browser-tab", "");
      dropdown.appendChild(newBlankBtn);
    }

    const moreBtn = mkEl("button");
    moreBtn.classList.add("wb-btn", "wb-browser-more-btn");
    moreBtn.setAttribute("data-wb-browser-more-btn", "");
    const moreMenu = mkEl("div");
    moreMenu.classList.add("wb-browser-dropdown", "wb-browser-more-menu", "hidden");
    moreMenu.setAttribute("data-wb-browser-more-menu", "");
    if (s.includes("data-wb-more-new-browser-tab")) {
      const moreNewBtn = mkEl("button");
      moreNewBtn.setAttribute("data-wb-more-new-browser-tab", "");
      moreMenu.appendChild(moreNewBtn);
    }

    const bgPill = mkEl("button");
    bgPill.setAttribute("data-wb-bg-pill", "");
    bgPill.setAttribute("data-wb-sync-bg", "");
    bgPill.classList.add("wb-btn", "wb-bg-pill");
    const bgPillTag = s.match(/<button[^>]*data-wb-bg-pill[^>]*>/i)?.[0] || "";
    if (/\bhidden\b/.test(bgPillTag)) bgPill.classList.add("hidden");
    if (/\bis-live\b/.test(bgPillTag)) bgPill.classList.add("is-live");
    if (/\bis-busy\b/.test(bgPillTag)) bgPill.classList.add("is-busy");
    if (/\bis-paused\b/.test(bgPillTag)) bgPill.classList.add("is-paused");
    bgPill.disabled = /\bdisabled\b/.test(bgPillTag);
    const bgDot = mkEl("span");
    bgDot.setAttribute("data-wb-bg-dot", "");
    const bgPillText = mkEl("span");
    bgPillText.setAttribute("data-wb-bg-pill-text", "");
    const bgLblMatch = s.match(/data-wb-bg-pill-text>([^<]*)</i);
    bgPillText.textContent = bgLblMatch ? bgLblMatch[1] : "";
    bgPill.appendChild(bgDot);
    bgPill.appendChild(bgPillText);

    const agentBusyBar = mkEl("span");
    agentBusyBar.setAttribute("data-wb-agent-busy-bar", "");
    agentBusyBar.classList.add("wb-agent-busy-pill", "hidden");
    const agentBusyText = mkEl("span");
    agentBusyText.setAttribute("data-wb-agent-busy-text", "");
    agentBusyBar.appendChild(agentBusyText);

    const inspectBtn = mkEl("button");
    inspectBtn.setAttribute("data-wb-browser-inspect", "");
    if (/class="wb-btn active"[^>]*data-wb-browser-inspect/.test(s)) inspectBtn.classList.add("active");
    const devtoolsBtn = mkEl("button");
    devtoolsBtn.setAttribute("data-wb-browser-devtools", "");
    const devtoolsBadge = mkEl("span");
    devtoolsBadge.setAttribute("data-wb-devtools-badge", "");
    devtoolsBtn.appendChild(devtoolsBadge);
    const snapBtn = mkEl("button");
    snapBtn.setAttribute("data-wb-browser-snap", "");
    const serversBtn = s.includes("data-wb-browser-servers") ? mkEl("button") : null;
    if (serversBtn) serversBtn.setAttribute("data-wb-browser-servers", "");
    const externalBtn = mkEl("button");
    externalBtn.setAttribute("data-wb-browser-external", "");

    const helperBar = mkEl("div");
    helperBar.setAttribute("data-wb-browser-helper", "");
    helperBar.classList.add("wb-browser-helper-bar");
    const helperMsg = mkEl("span");
    helperMsg.setAttribute("data-wb-helper-msg", "");
    helperBar.appendChild(helperMsg);

    const vpModeMatch = s.match(/data-wb-viewport-mode="([^"]*)"/i);
    const viewport = mkEl("div");
    viewport.classList.add("wb-browser-viewport");
    viewport.setAttribute("data-wb-browser-viewport", "");
    if (vpModeMatch) viewport.setAttribute("data-wb-viewport-mode", vpModeMatch[1]);
    if (s.includes('data-wb-browser-empty="1"')) {
      const emptyMarker = mkEl("div");
      emptyMarker.setAttribute("data-wb-browser-empty", "1");
      viewport.appendChild(emptyMarker);
    }

    const iframeMatch = s.match(/<iframe[^>]*data-wb-browser-iframe[^>]*>/i);
    if (iframeMatch) {
      const tag = iframeMatch[0];
      const iframe = mkEl("iframe");
      iframe.setAttribute("data-wb-browser-iframe", "");
      const cidM = tag.match(/data-wb-chat-id="([^"]*)"/i);
      const tidM = tag.match(/data-wb-tab-id="([^"]*)"/i);
      const srcM = tag.match(/src="([^"]*)"/i);
      if (cidM) iframe.setAttribute("data-wb-chat-id", cidM[1]);
      if (tidM) iframe.setAttribute("data-wb-tab-id", tidM[1]);
      iframe.src = srcM ? srcM[1] : "";
      let sx = 0;
      let sy = 0;
      iframe.contentWindow.scrollTo = (x, y) => {
        sx = Number(x) || 0;
        sy = Number(y) || 0;
      };
      Object.defineProperty(iframe.contentWindow, "scrollX", {
        get: () => sx,
        set: (v) => {
          sx = Number(v) || 0;
        },
      });
      Object.defineProperty(iframe.contentWindow, "scrollY", {
        get: () => sy,
        set: (v) => {
          sy = Number(v) || 0;
        },
      });
      viewport.appendChild(iframe);
      createdIframes.push(iframe);
    }

    const drawer = mkEl("section");
    drawer.setAttribute("data-wb-devtools-drawer", "");
    if (/class="wb-devtools-drawer hidden"/.test(s)) drawer.classList.add("hidden");
    const dtResizer = mkEl("div");
    dtResizer.setAttribute("data-dt-resizer", "");
    const dtConTab = mkEl("button");
    dtConTab.setAttribute("data-dt-tab", "console");
    const dtNetTab = mkEl("button");
    dtNetTab.setAttribute("data-dt-tab", "network");
    const dtToolbar = mkEl("div");
    dtToolbar.setAttribute("data-wb-devtools-toolbar", "");
    const dtList = mkEl("div");
    dtList.setAttribute("data-wb-devtools-list", "");
    drawer.appendChild(dtResizer);
    drawer.appendChild(dtConTab);
    drawer.appendChild(dtNetTab);
    drawer.appendChild(dtToolbar);
    drawer.appendChild(dtList);

    for (const child of [
      backBtn,
      fwdBtn,
      reloadBtn,
      urlInput,
      dropBtn,
      dropdown,
      bgPill,
      agentBusyBar,
      inspectBtn,
      moreBtn,
      moreMenu,
      devtoolsBtn,
      snapBtn,
      ...(serversBtn ? [serversBtn] : []),
      externalBtn,
      helperBar,
      viewport,
      drawer,
    ]) {
      wrap.appendChild(child);
    }
    paneEl.appendChild(wrap);
  }

  function parseHtmlIntoTabs(tabsEl, html, mkEl) {
    tabsEl.children.length = 0;
    const tabRegex = /data-wb-tab="([^"]+)"[\s\S]*?<span class="wb-tab-title">([^<]*)<\/span>/g;
    let m;
    while ((m = tabRegex.exec(String(html || ""))) !== null) {
      const [, tid, title] = m;
      const tabNode = mkEl("div");
      tabNode.classList.add("wb-tab");
      tabNode.setAttribute("data-wb-tab", tid);
      const titleSpan = mkEl("span");
      titleSpan.classList.add("wb-tab-title");
      titleSpan.textContent = title;
      const closeBtn = mkEl("button");
      closeBtn.classList.add("wb-tab-close");
      closeBtn.setAttribute("data-wb-close-tab", tid);
      tabNode.appendChild(titleSpan);
      tabNode.appendChild(closeBtn);
      tabsEl.appendChild(tabNode);
    }
  }

  const mkEl = (tag) => {
    const el = createMockElement(tag, { onIframeSrcSet });
    const origDesc = Object.getOwnPropertyDescriptor(el, "innerHTML");
    Object.defineProperty(el, "innerHTML", {
      get: origDesc.get,
      set(v) {
        origDesc.set.call(el, v);
        if (el.hasAttribute("data-wb-tabs")) {
          parseHtmlIntoTabs(el, v, mkEl);
        } else if (el.hasAttribute("data-wb-browser-tab-pane")) {
          parseHtmlIntoPane(el, v, mkEl);
        } else if (el.hasAttribute("data-wb-non-browser-stage")) {
          el.children.length = 0;
          const raw = String(v || "");
          if (raw.trim()) {
            const marker = mkEl("div");
            marker.setAttribute("data-wb-stage-content", "1");
            el.appendChild(marker);
            if (raw.includes("data-wb-omni-list")) {
              const omniList = mkEl("div");
              omniList.setAttribute("data-wb-omni-list", "");
              el.appendChild(omniList);
            }
          }
        }
      },
      enumerable: true,
      configurable: true,
    });
    el.scrollIntoView = () => {};
    el.focus = () => {};
    el.select = () => {};
    const origQsa = el.querySelectorAll;
    el.querySelectorAll = (sel) => {
      const parts = String(sel || "").trim().split(/\s+/);
      if (parts.length > 1) {
        const parents = origQsa.call(el, parts[0]);
        const out = [];
        for (const p of parents) {
          for (const hit of p.querySelectorAll(parts.slice(1).join(" "))) {
            if (!out.includes(hit)) out.push(hit);
          }
        }
        return out;
      }
      return origQsa.call(el, sel);
    };
    return el;
  };

  const body = mkEl("body");
  const workspaceMain = mkEl("div");
  workspaceMain.id = "workspaceMain";
  const workbenchPane = mkEl("aside");
  workbenchPane.id = "workbenchPane";
  workbenchPane.classList.add("wb-shell", "hidden");
  workspaceMain.appendChild(workbenchPane);
  body.appendChild(workspaceMain);

  const byId = (id) => {
    if (id === "workspaceMain") return workspaceMain;
    if (id === "workbenchPane") return workbenchPane;
    const walk = (node) => {
      if (node.id === id) return node;
      for (const c of node.children || []) {
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(body);
  };

  const doc = {
    body,
    visibilityState: "visible",
    hidden: false,
    activeElement: null,
    createElement: mkEl,
    getElementById: byId,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener() {},
  };

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { origin: "http://127.0.0.1:18766", hostname: "127.0.0.1", href: "http://127.0.0.1:18766/" },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = windowListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    open() {},
  };

  const tokens = extractWorkbenchTokens(code);
  if (native) {
    win[tokens.nativeFlagKey] = true;
    win.webkit = {
      messageHandlers: {
        nativeBrowser: {
          postMessage(msg) {
            nativeMessages.push(msg);
            if (onNativeMessage) onNativeMessage(msg, win);
          },
        },
      },
    };
  }

  let rafSeq = 1;
  const rafTimers = new Map();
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
    requestAnimationFrame: (fn) => {
      const id = rafSeq++;
      const t = setTimeout(() => {
        rafTimers.delete(id);
        fn();
      }, 0);
      rafTimers.set(id, t);
      return id;
    },
    cancelAnimationFrame: (id) => {
      const t = rafTimers.get(id);
      if (t) {
        clearTimeout(t);
        rafTimers.delete(id);
      }
    },
  };
  win.window = win;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: WORKBENCH_JS_PATH });

  const bridge = {
    state: {
      activeView: activeChatId ? { kind: "chat", id: activeChatId } : null,
      splitView: false,
      chats: chats.length
        ? chats
        : [{ id: activeChatId || "chat_mt", title: "Multi-Tab Chat", resources: [], previewServers: [], members: [] }],
    },
    esc: (s) => String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[m]),
    fmtTime: () => "12:00:00",
    shortDirLabel: (p) => String(p || "").split("/").pop() || String(p || ""),
    showToast() {},
    closeSplitViewForWorkbench() {},
    getDraftAttachments: (k) => draftAttachments.get(k) || [],
    setDraftAttachments(k, list) {
      draftAttachments.set(k, list);
    },
    refreshChatComposerAttachments() {},
    insertTextIntoChatComposer() {},
    renderCollabMemberDrawerHtml: () => "",
    bindCollabMemberDrawer() {},
    async api(url, opts = {}) {
      let parsedBody = null;
      if (opts && typeof opts.body === "string") {
        try {
          parsedBody = JSON.parse(opts.body);
        } catch {}
      }
      const rec = { url, method: opts?.method || "GET", body: parsedBody };
      apiCalls.push(rec);
      if (onApi) {
        const custom = await onApi(rec);
        if (custom !== undefined) return custom;
      }
      return { ok: true, resources: [], servers: [], workspaces: [], entries: [] };
    },
  };

  const wb = resolveWorkbenchGlobal(sandbox.window);
  wb.init(bridge);

  return {
    wb,
    tokens,
    win,
    doc,
    workbenchPane,
    bridge,
    nativeMessages,
    apiCalls,
    createdIframes,
    draftAttachments,
    dispatchWindowMessage(ev) {
      for (const fn of [...(windowListeners.get("message") || [])]) {
        fn(ev);
      }
    },
  };
}

test("Multi-browser-tabs (Native): independent tabs, open rules, tabId bridge protocol, closeBrowserTab, and seamless autoSyncBg synergy", async () => {
  const pendingResolvers = new Map();
  const h = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_mt_native",
    onNativeMessage(msg, win) {
      if (msg.action === "execCommand") {
        pendingResolvers.set(msg.cmdId, (outcome) => {
          const emit = win.__workbenchNativeBrowserEvent;
          emit({
            type: "commandResult",
            cmdId: msg.cmdId,
            chatId: msg.chatId,
            tabId: msg.tabId || "",
            target: msg.target,
            ...outcome,
          });
        });
      } else if (msg.action === "captureSnapshot") {
        setTimeout(() => {
          win.__workbenchNativeBrowserEvent({
            type: "snapshot",
            requestId: msg.requestId,
            chatId: msg.chatId,
            tabId: msg.tabId || "",
            url: "https://tab-two.example/docs",
            title: "Tab Two Docs",
            dataBase64: "iVBORw0KGgo=",
          });
        }, 0);
      }
    },
  });

  const cs = h.wb._automation.getOrCreateChatState("chat_mt_native");

  // 1. Open 3 independent browser tabs via URL, tabbar new-browser button, and dropdown new-tab entry
  h.wb.openTab("chat_mt_native", { kind: "browser", url: "https://tab-one.example/home", title: "Tab One" });
  const tab1 = cs.tabs.find((t) => t.kind === "browser");
  assert.ok(tab1);
  const bt1 = h.wb._automation.getBrowserTabState("chat_mt_native", tab1.id);
  assert.equal(bt1.url, "https://tab-one.example/home");
  assert.equal(bt1.autoSyncBg, true, "First/sole browser tab keeps autoSyncBg=true when idle");
  assert.equal(bt1.bgFollowDetached, true, "Manual URL on sole tab while idle detaches passive follow");

  // Open second distinct URL -> creates independent Tab 2 with autoSyncBg=false
  h.wb.openTab("chat_mt_native", { kind: "browser", url: "https://tab-two.example/docs", title: "Tab Two" });
  const browserTabsAfter2 = cs.tabs.filter((t) => t.kind === "browser");
  assert.equal(browserTabsAfter2.length, 2, "Second distinct URL must create a second independent browser tab");
  const tab2 = browserTabsAfter2[1];
  const bt2 = h.wb._automation.getBrowserTabState("chat_mt_native", tab2.id);
  assert.equal(bt2.url, "https://tab-two.example/docs");
  assert.equal(bt2.autoSyncBg, false, "Secondary independent tab must default to autoSyncBg=false when Tab 1 already has autoSyncBg=true");
  assert.equal(bt2.bgManualPause, false);
  assert.equal(bt1.url, "https://tab-one.example/home", "Tab 1 URL must remain completely unaffected");
  assert.equal(cs.browser.url, "https://tab-two.example/docs", "cs.browser facade must proxy to currently active Tab 2");

  // Clicking browser '···' menu [data-wb-more-new-browser-tab] creates a clean blank Tab 3 (autoSyncBg=false, bgPill hidden while idle)
  const slot = h.wb._automation.getChatSlot("chat_mt_native");
  const pane2ForMore = h.wb._automation.getBrowserTabPane("chat_mt_native", tab2.id)?.paneEl;
  const moreNewBrowserBtn = pane2ForMore.querySelector("[data-wb-more-new-browser-tab]");
  assert.ok(moreNewBrowserBtn, "Browser '···' menu must expose [data-wb-more-new-browser-tab] button");
  moreNewBrowserBtn.dispatchEvent({ type: "click" });
  const browserTabsAfter3 = cs.tabs.filter((t) => t.kind === "browser");
  assert.equal(browserTabsAfter3.length, 3, "Clicking [data-wb-more-new-browser-tab] must open a 3rd independent blank browser tab");
  const tab3 = browserTabsAfter3[2];
  const bt3 = h.wb._automation.getBrowserTabState("chat_mt_native", tab3.id);
  assert.equal(bt3.url, "");
  assert.equal(bt3.autoSyncBg, false);
  const pane3 = h.wb._automation.getBrowserTabPane("chat_mt_native", tab3.id)?.paneEl;
  assert.equal(pane3.querySelector("[data-wb-bg-pill]").classList.contains("hidden"), true, "Blank independent tab must hide bg pill when no bg activity");

  // 2. Open rules: blank tab reuse, same-URL focus, newTab:true force-new, Launcher fromLauncher
  // Opening a new non-Launcher URL while blank Tab 3 exists -> reuses blank Tab 3 instead of creating Tab 4
  h.wb.openTab("chat_mt_native", { kind: "browser", url: "https://tab-three.example/api", title: "Tab Three" });
  assert.equal(cs.tabs.filter((t) => t.kind === "browser").length, 3, "Non-Launcher URL should reuse existing blank browser tab");
  assert.equal(cs.activeTabId, tab3.id);
  assert.equal(bt3.url, "https://tab-three.example/api");

  // Opening an already-displayed URL without newTab -> focuses Tab 1 without creating duplicates
  h.wb.openTab("chat_mt_native", { kind: "browser", url: "https://tab-one.example/home" });
  assert.equal(cs.tabs.filter((t) => t.kind === "browser").length, 3);
  assert.equal(cs.activeTabId, tab1.id);

  // Opening the same URL with newTab:true -> forces a 4th independent browser tab
  h.wb.openTab("chat_mt_native", { kind: "browser", url: "https://tab-one.example/home", newTab: true });
  assert.equal(cs.tabs.filter((t) => t.kind === "browser").length, 4, "newTab:true must always open a separate browser tab");
  const tab4 = cs.tabs.filter((t) => t.kind === "browser")[3];

  // Dropdown [data-wb-dropdown-new-browser-tab] opens a blank tab too
  const pane4 = h.wb._automation.getBrowserTabPane("chat_mt_native", tab4.id)?.paneEl;
  const dropNewBtn = pane4.querySelector("[data-wb-dropdown-new-browser-tab]");
  assert.ok(dropNewBtn, "Address bar dropdown must include [data-wb-dropdown-new-browser-tab]");
  dropNewBtn.dispatchEvent({ type: "click" });
  assert.equal(cs.tabs.filter((t) => t.kind === "browser").length, 5);
  const tab5 = cs.tabs.filter((t) => t.kind === "browser")[4];

  // Launcher with no URL (fromLauncher:true) always opens a new blank browser tab
  h.wb.openTab("chat_mt_native", { kind: "browser", title: "浏览器", fromLauncher: true });
  assert.equal(cs.tabs.filter((t) => t.kind === "browser").length, 6);
  const tab6 = cs.tabs.filter((t) => t.kind === "browser")[5];

  // Close extra tabs (tab4, tab5, tab6) -> each sends closeBrowserTab with exact tabId, NEVER closeChat!
  for (const extra of [tab4, tab5, tab6]) {
    const beforeLen = h.nativeMessages.length;
    h.wb._automation.closeTab("chat_mt_native", extra.id);
    const msgs = h.nativeMessages.slice(beforeLen);
    assert.ok(
      msgs.some((m) => m.action === "closeBrowserTab" && m.tabId === extra.id && m.chatId === "chat_mt_native"),
      `Closing ${extra.id} must emit closeBrowserTab with tabId`,
    );
    assert.equal(msgs.some((m) => m.action === "closeChat"), false, "Closing a single tab must never emit closeChat");
    assert.equal(h.wb._automation.getBrowserTabState("chat_mt_native", extra.id), null);
  }
  assert.equal(cs.tabs.filter((t) => t.kind === "browser").length, 3);

  // Clicking tabbar '+' button directly opens a new launcher ("新标签页") tab without adding browser tabs
  const addTabBtn = slot.tabbarEl.querySelector("[data-wb-tabbar-add-btn]");
  assert.ok(addTabBtn, "Tabbar actions must expose [data-wb-tabbar-add-btn]");
  assert.equal(slot.tabbarEl.querySelector("[data-wb-tabbar-add-menu]"), null, "Tabbar must not render removed '+' dropdown menu");
  addTabBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  const launcherTab = cs.tabs.find((t) => t.id === cs.activeTabId);
  assert.equal(launcherTab?.kind, "launcher", "Clicking [data-wb-tabbar-add-btn] must open a launcher tab");
  assert.equal(launcherTab?.title, "新标签页");
  assert.equal(cs.tabs.filter((t) => t.kind === "browser").length, 3);
  h.wb._automation.closeTab("chat_mt_native", launcherTab.id);

  // 3. Per-tab independent state (devtools, serversDrawerOpen, history, inspectMode) & tabId in all native messages
  h.wb.openTab("chat_mt_native", { kind: "browser", url: "https://tab-one.example/home" }); // focus tab1
  bt1.devtoolsOpen = true;
  bt1.devtoolsTab = "network";
  bt1.networkFilter = "failed";
  bt1.serversDrawerOpen = false;
  await new Promise((r) => setTimeout(r, 20));

  const syncCountBeforeSwitch = h.nativeMessages.length;
  h.wb.openTab("chat_mt_native", { kind: "browser", url: "https://tab-two.example/docs" }); // focus tab2
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bt2.devtoolsOpen, false, "Tab 2 devtoolsOpen must stay independent of Tab 1");
  assert.equal(bt2.devtoolsTab, "console");
  assert.equal(bt2.networkFilter, "all");
  const syncAfterSwitchTo2 = h.nativeMessages
    .slice(syncCountBeforeSwitch)
    .find((m) => m.action === "syncBounds" && m.visible === true);
  assert.ok(syncAfterSwitchTo2, "Switching between two foreground browser tabs with identical rects must still emit syncBounds");
  assert.equal(syncAfterSwitchTo2.tabId, tab2.id);
  assert.equal(syncAfterSwitchTo2.displaySlot, "foreground");
  assert.equal(syncAfterSwitchTo2.url, "https://tab-two.example/docs");

  // Toolbar actions on Tab 2 must all carry tabId === tab2.id
  const pane2 = h.wb._automation.getBrowserTabPane("chat_mt_native", tab2.id).paneEl;
  pane2.querySelector("[data-wb-nav='back']").dispatchEvent({ type: "click" });
  pane2.querySelector("[data-wb-nav='forward']").dispatchEvent({ type: "click" });
  pane2.querySelector("[data-wb-nav='reload']").dispatchEvent({ type: "click" });
  pane2.querySelector("[data-wb-browser-inspect]").dispatchEvent({ type: "click" });
  pane2.querySelector("[data-wb-browser-external]").dispatchEvent({ type: "click" });
  pane2.querySelector("[data-wb-browser-snap]").dispatchEvent({ type: "click" });
  await new Promise((r) => setTimeout(r, 15));
  for (const act of ["back", "forward", "reload", "setInspectMode", "openExternal", "captureSnapshot"]) {
    const sent = [...h.nativeMessages].reverse().find((m) => m.action === act);
    assert.ok(sent, `Expected native message for ${act}`);
    assert.equal(sent.tabId, tab2.id, `Native ${act} message must carry active tabId`);
  }

  // Switching from Tab 2 (inspectMode=true) -> Tab 1 automatically resets Tab 2's inspectMode with tabId=tab2.id
  assert.equal(bt2.inspectMode, true);
  const resetStart = h.nativeMessages.length;
  const tab1Btn = slot.tabsEl.querySelector(`[data-wb-tab="${tab1.id}"]`);
  tab1Btn.dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bt2.inspectMode, false, "Leaving Tab 2 must reset Tab 2 inspectMode");
  assert.ok(
    h.nativeMessages.slice(resetStart).some((m) => m.action === "setInspectMode" && m.enabled === false && m.tabId === tab2.id),
    "Leaving Tab 2 must send setInspectMode(false) with tab2.id",
  );
  const syncBackTo1 = h.nativeMessages.slice(resetStart).find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(syncBackTo1?.tabId, tab1.id, "Switching back to Tab 1 must emit syncBounds with tab1.id");

  // 4. Cross-tab isolation for native navState, inspectModeChanged, elementPicked
  // Tab 1 is currently active; Tab 2 receives foreground navState -> updates ONLY Tab 2 without touching Tab 1 or calling syncBounds
  const syncBeforeBgTabNav = h.nativeMessages.filter((m) => m.action === "syncBounds").length;
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_mt_native",
    tabId: tab2.id,
    source: "foreground",
    url: "https://tab-two.example/docs/v2",
    title: "Tab Two v2",
    loading: false,
    canGoBack: true,
    canGoForward: false,
  });
  assert.equal(bt2.url, "https://tab-two.example/docs/v2");
  assert.equal(bt2.title, "Tab Two v2");
  assert.equal(bt2.canGoBack, true);
  assert.equal(tab2.title, "Tab Two v2");
  assert.equal(bt1.url, "https://tab-one.example/home", "Tab 2 navState must never overwrite Tab 1");
  assert.equal(bt1.canGoBack, false);
  assert.equal(
    h.nativeMessages.filter((m) => m.action === "syncBounds").length,
    syncBeforeBgTabNav,
    "Hidden Tab 2 navState must not emit syncBounds while Tab 1 is active",
  );

  // Stale/closed tabId navState is ignored safely
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_mt_native",
    tabId: tab4.id,
    source: "foreground",
    url: "https://stale-closed.example/",
    title: "Stale Closed",
    loading: false,
  });
  assert.equal(bt1.url, "https://tab-one.example/home");
  assert.equal(bt2.url, "https://tab-two.example/docs/v2");

  // Hidden Tab 2 sending inspectModeChanged(true) or elementPicked must be rejected!
  h.wb._automation.handleNativeBrowserEvent({
    type: "inspectModeChanged",
    chatId: "chat_mt_native",
    tabId: tab2.id,
    source: "foreground",
    enabled: true,
  });
  assert.equal(bt1.inspectMode, false);
  assert.equal(bt2.inspectMode, false, "Hidden tab must not arm inspectMode");
  h.wb._automation.handleNativeBrowserEvent({
    type: "elementPicked",
    chatId: "chat_mt_native",
    tabId: tab2.id,
    source: "foreground",
    element: { tagName: "button", selector: "#hidden-tab2" },
  });
  assert.equal(h.bridge.getDraftAttachments("chat:chat_mt_native").length, 0, "Hidden tab elementPicked must be rejected");

  // Active Tab 1 elementPicked succeeds
  h.wb._automation.handleNativeBrowserEvent({
    type: "elementPicked",
    chatId: "chat_mt_native",
    tabId: tab1.id,
    source: "foreground",
    element: { tagName: "button", selector: "#active-tab1" },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.bridge.getDraftAttachments("chat:chat_mt_native").length, 1);
  assert.equal(h.bridge.getDraftAttachments("chat:chat_mt_native")[0].pageUrl, "https://tab-one.example/home");

  // 5. Multi-tab + Background Real-Time Auto-Sync synergy
  // Switch user to independent Tab 2 (autoSyncBg=false) while Tab 1 keeps autoSyncBg=true
  slot.tabsEl.querySelector(`[data-wb-tab="${tab2.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cs.activeTabId, tab2.id);

  const syncBeforeBgTask = h.nativeMessages.filter((m) => m.action === "syncBounds").length;
  const bgCmdP = h.wb.handleBrowserCommand({
    cmdId: "mt_bg_1",
    chatId: "chat_mt_native",
    action: "navigate",
    params: { url: "https://bg-auto.example/live-step-1" },
  });
  await waitForCondition(() => pendingResolvers.has("mt_bg_1"));

  // Tab 2 MUST NOT be hijacked or overwritten; its bg pill updates in-place to "后台运行中"
  assert.equal(cs.activeTabId, tab2.id);
  assert.equal(bt2.viewingBackground, false, "Independent Tab 2 must never be hijacked by background task");
  assert.equal(bt2.url, "https://tab-two.example/docs/v2");
  assert.equal(pane2.querySelector("[data-wb-browser-url]").value, "https://tab-two.example/docs/v2");
  assert.equal(pane2.querySelector("[data-wb-bg-pill]").classList.contains("hidden"), false);
  assert.equal(pane2.querySelector("[data-wb-bg-pill-text]").textContent, "后台运行中");
  assert.equal(
    h.nativeMessages.filter((m) => m.action === "syncBounds").length,
    syncBeforeBgTask,
    "Background task while user is on independent Tab 2 must not hijack native viewport",
  );
  // Meanwhile Tab 1 (autoSyncBg=true) automatically armed viewingBackground=true!
  assert.equal(bt1.viewingBackground, true, "Tab 1 with autoSyncBg=true must automatically arm viewingBackground=true");
  assert.equal(bt1.bgFollowDetached, false);

  pendingResolvers.get("mt_bg_1")({
    ok: true,
    result: { url: "https://bg-auto.example/live-step-1", title: "BG Live 1", loading: false },
  });
  await bgCmdP;
  assert.equal(pane2.querySelector("[data-wb-bg-pill-text]").textContent, "后台页面");

  // Switch back to Tab 1 -> immediately presents latest live background page!
  const syncBeforeSwitchToLiveTab1 = h.nativeMessages.length;
  slot.tabsEl.querySelector(`[data-wb-tab="${tab1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  const liveSyncTab1 = h.nativeMessages
    .slice(syncBeforeSwitchToLiveTab1)
    .find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(liveSyncTab1?.tabId, tab1.id);
  assert.equal(liveSyncTab1?.displaySlot, "background");
  assert.equal(liveSyncTab1?.url, "https://bg-auto.example/live-step-1");

  // Explicit foreground execCommand carries target tabId
  const fgCmdP = h.wb.handleBrowserCommand({
    cmdId: "mt_fg_1",
    chatId: "chat_mt_native",
    action: "navigate",
    target: "foreground",
    params: { url: "https://fg-target.example/", tabId: tab3.id },
  });
  await waitForCondition(() => pendingResolvers.has("mt_fg_1"));
  const sentFgCmd = h.nativeMessages.find((m) => m.action === "execCommand" && m.cmdId === "mt_fg_1");
  assert.equal(sentFgCmd?.target, "foreground");
  assert.equal(sentFgCmd?.tabId, tab3.id, "Foreground execCommand must carry target tabId");
  pendingResolvers.get("mt_fg_1")({
    ok: true,
    result: { url: "https://fg-target.example/", title: "FG Target", loading: false },
  });
  await fgCmdP;
  assert.equal(bt3.url, "https://fg-target.example/");

  // Deleting chat emits closeChat
  h.wb.onChatRemoved("chat_mt_native");
  assert.ok(h.nativeMessages.some((m) => m.action === "closeChat" && m.chatId === "chat_mt_native"));
});

test("Multi-browser-tabs (Web): persistent panes keep multiple iframes alive zero-reload across browser & files tab switches and isolate iframe messages by tabId", async () => {
  const chats = [
    {
      id: "chat_mt_web",
      title: "Web Multi-Tab Chat",
      resources: [],
      previewDomain: "mt-web.dev.example.test",
      previewServers: [
        {
          id: "srv_mt_web",
          status: "running",
          domain: "mt-web.dev.example.test",
          url: "https://mt-web.dev.example.test",
          localUrl: "http://127.0.0.1:45999",
          port: 45999,
        },
      ],
      members: [],
    },
  ];

  const h = createMultiTabWorkbenchHarness({
    native: false,
    activeChatId: "chat_mt_web",
    chats,
    onIframeSrcSet(iframe, src) {
      if (src && src !== "about:blank") {
        iframe.contentDocument.title = `Title:${src}`;
        setTimeout(() => iframe.dispatchEvent({ type: "load" }), 5);
      }
    },
  });

  const cs = h.wb._automation.getOrCreateChatState("chat_mt_web");

  // Open Tab 1 and Tab 2 (both same-origin proxied local preview URLs)
  h.wb.openTab("chat_mt_web", { kind: "browser", url: "https://mt-web.dev.example.test/page-a", title: "Page A" });
  const tab1 = cs.tabs.find((t) => t.kind === "browser");
  const pane1Entry = h.wb._automation.getBrowserTabPane("chat_mt_web", tab1.id);
  const iframe1 = pane1Entry.paneEl.querySelector("[data-wb-browser-iframe]");
  assert.ok(iframe1);
  assert.equal(iframe1.getAttribute("data-wb-chat-id"), "chat_mt_web");
  assert.equal(iframe1.getAttribute("data-wb-tab-id"), tab1.id);
  iframe1.contentWindow.scrollY = 410;

  h.wb.openTab("chat_mt_web", { kind: "browser", url: "https://mt-web.dev.example.test/page-b", title: "Page B" });
  const tab2 = cs.tabs.filter((t) => t.kind === "browser")[1];
  const pane2Entry = h.wb._automation.getBrowserTabPane("chat_mt_web", tab2.id);
  const iframe2 = pane2Entry.paneEl.querySelector("[data-wb-browser-iframe]");
  assert.ok(iframe2);
  assert.notEqual(iframe1, iframe2);
  assert.equal(iframe2.getAttribute("data-wb-tab-id"), tab2.id);
  iframe2.contentWindow.scrollY = 230;

  // Pane 1 is hidden (NOT destroyed), Pane 2 is visible
  assert.equal(pane1Entry.paneEl.classList.contains("hidden"), true);
  assert.equal(pane2Entry.paneEl.classList.contains("hidden"), false);
  assert.equal(iframe1.src, "/api/preview-proxy/srv_mt_web/page-a");
  assert.equal(iframe2.src, "/api/preview-proxy/srv_mt_web/page-b");
  const countAfterTwoTabs = h.createdIframes.length;

  // findIframeMessageOrigin isolates active Tab 2 vs hidden Tab 1 via data-wb-tab-id
  assert.deepEqual(
    { ...h.wb._automation.findIframeMessageOrigin(iframe2.contentWindow) },
    { chatId: "chat_mt_web", tabId: tab2.id, source: "foreground" },
  );
  assert.deepEqual(
    { ...h.wb._automation.findIframeMessageOrigin(iframe1.contentWindow) },
    { chatId: "chat_mt_web", tabId: tab1.id, source: "foreground", stale: true },
  );

  // Hidden Tab 1 sending inspect-mode-changed or element-picked must NOT affect active Tab 2!
  const bt1 = h.wb._automation.getBrowserTabState("chat_mt_web", tab1.id);
  const bt2 = h.wb._automation.getBrowserTabState("chat_mt_web", tab2.id);
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframe1.contentWindow,
    data: { type: `${h.tokens.msgPrefix}-inspect-mode-changed`, enabled: true },
  });
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframe1.contentWindow,
    data: { type: `${h.tokens.msgPrefix}-element-picked`, element: { tagName: "div", selector: "#from-hidden-tab1" } },
  });
  assert.equal(bt1.inspectMode, false);
  assert.equal(bt2.inspectMode, false);
  assert.equal(h.bridge.getDraftAttachments("chat:chat_mt_web").length, 0);

  // Active Tab 2 sending inspect-mode-changed works!
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframe2.contentWindow,
    data: { type: `${h.tokens.msgPrefix}-inspect-mode-changed`, enabled: true },
  });
  assert.equal(bt2.inspectMode, true);
  assert.equal(bt1.inspectMode, false);

  // Switch Tab 2 -> Files tab -> Tab 1 -> Tab 2: BOTH iframes must stay the EXACT same DOM nodes with ZERO reload!
  h.wb.openTab("chat_mt_web", { kind: "files", title: "文件" });
  const slot = h.wb._automation.getChatSlot("chat_mt_web");
  assert.equal(slot.browserPanesHostEl.classList.contains("hidden"), true);
  assert.equal(slot.nonBrowserStageEl.classList.contains("hidden"), false);
  assert.equal(iframe1.src, "/api/preview-proxy/srv_mt_web/page-a", "Switching to Files must NOT destroy Tab 1 iframe");
  assert.equal(iframe2.src, "/api/preview-proxy/srv_mt_web/page-b", "Switching to Files must NOT destroy Tab 2 iframe");
  assert.equal(bt2.inspectMode, false, "Switching to Files must reset Tab 2 inspectMode");

  // Click Tab 1 in tabbar -> reveals exact same iframe1 & restores scrollY=410
  slot.tabsEl.querySelector(`[data-wb-tab="${tab1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(slot.browserPanesHostEl.classList.contains("hidden"), false);
  assert.equal(pane1Entry.paneEl.classList.contains("hidden"), false);
  assert.equal(pane2Entry.paneEl.classList.contains("hidden"), true);
  assert.equal(pane1Entry.paneEl.querySelector("[data-wb-browser-iframe]"), iframe1, "Tab 1 iframe must be reused zero-reload");
  assert.equal(h.createdIframes.length, countAfterTwoTabs, "Zero iframe recreations across Files & Tab switches");
  assert.equal(iframe1.contentWindow.scrollY, 410, "Tab 1 scroll position must be preserved");

  // Click Tab 2 in tabbar -> reveals exact same iframe2 & restores scrollY=230
  slot.tabsEl.querySelector(`[data-wb-tab="${tab2.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(pane2Entry.paneEl.querySelector("[data-wb-browser-iframe]"), iframe2, "Tab 2 iframe must be reused zero-reload");
  assert.equal(h.createdIframes.length, countAfterTwoTabs);
  assert.equal(iframe2.contentWindow.scrollY, 230, "Tab 2 scroll position must be preserved");

  // Close Tab 2 (tabs order is [tab1, tab2, files] -> closing index 1 activates files, while Tab 1 & iframe1 stay alive zero-reload!)
  h.wb._automation.closeTab("chat_mt_web", tab2.id);
  assert.equal(iframe2.src, "about:blank", "Closing Tab 2 must teardown Tab 2 iframe");
  assert.equal(h.wb._automation.getBrowserTabPane("chat_mt_web", tab2.id), null);
  assert.equal(pane1Entry.paneEl.querySelector("[data-wb-browser-iframe]"), iframe1, "Surviving Tab 1 iframe must NOT reload");
  assert.equal(iframe1.src, "/api/preview-proxy/srv_mt_web/page-a");
  assert.equal(h.createdIframes.length, countAfterTwoTabs);

  // Clicking back to surviving Tab 1 reveals exact same iframe1 with zero reload
  slot.tabsEl.querySelector(`[data-wb-tab="${tab1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(pane1Entry.paneEl.classList.contains("hidden"), false, "Switching to surviving Tab 1 reveals its pane");
  assert.equal(pane1Entry.paneEl.querySelector("[data-wb-browser-iframe]"), iframe1);
  assert.equal(h.createdIframes.length, countAfterTwoTabs);

  // Background automation runs while user opens independent Tab 3 (autoSyncBg=false) -> Web bgIframe stays offscreen on Tab 3, mirrors live on Tab 1!
  h.wb.openTab("chat_mt_web", { kind: "browser", url: "https://mt-web.dev.example.test/page-c", title: "Page C" });
  const tab3 = cs.tabs.filter((t) => t.kind === "browser")[1];
  const bt3 = h.wb._automation.getBrowserTabState("chat_mt_web", tab3.id);
  assert.equal(bt3.autoSyncBg, false);

  await h.wb.handleBrowserCommand({
    cmdId: "mt_web_bg_nav",
    chatId: "chat_mt_web",
    action: "navigate",
    params: { url: "https://mt-web.dev.example.test/bg-live" },
  });
  const bgEntry = h.wb._automation.getBgIframeEntry("chat_mt_web");
  assert.ok(bgEntry?.iframe);
  assert.equal(bt3.viewingBackground, false, "Web bg command must not hijack independent Tab 3");
  assert.equal(bgEntry.iframe.style.opacity, "0", "Web bgIframe must remain offscreen while viewing independent Tab 3");
  assert.equal(bt1.viewingBackground, true, "Tab 1 (autoSyncBg=true) must arm viewingBackground=true");

  // Switch to Tab 1 -> Web bgIframe immediately mirrors live over Tab 1 viewport!
  slot.tabsEl.querySelector(`[data-wb-tab="${tab1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(bgEntry.iframe.style.opacity, "1", "Switching back to autoSyncBg Tab 1 must immediately mirror Web bgIframe live");
  assert.equal(bgEntry.iframe.style.left, "820px");

  // Switch back to Tab 3 -> Web bgIframe immediately hides offscreen without reloading Tab 3!
  slot.tabsEl.querySelector(`[data-wb-tab="${tab3.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(bgEntry.iframe.style.opacity, "0", "Switching to independent Tab 3 must hide Web bgIframe offscreen");

  // Close Tab 3 (rightmost tab after files) -> close files first so Tab 3 -> Tab 1 direct browser-to-browser close reveal is verified too
  const filesTab = cs.tabs.find((t) => t.kind === "files");
  h.wb._automation.closeTab("chat_mt_web", filesTab.id);
  h.wb._automation.closeTab("chat_mt_web", tab3.id);
  assert.equal(cs.activeTabId, tab1.id, "Closing Tab 3 directly reveals surviving Tab 1");
  assert.equal(pane1Entry.paneEl.classList.contains("hidden"), false);
  assert.equal(bgEntry.iframe.style.opacity, "1", "Revealing live-background Tab 1 after closing Tab 3 mirrors bgIframe immediately");
});

test("QA P1 regressions: Web onBrowserPaneRevealed mounts missing foreground iframe after bg placeholder & in-flight foreground commands skip closed tabs / removed chats", async () => {
  // ---- 1. Web onBrowserPaneRevealed: pane initially rendered as data-wb-bg-live-stage (no foreground iframe) ----
  const chats = [
    {
      id: "chat_reveal_web",
      title: "Reveal Regression Chat",
      resources: [],
      previewDomain: "reveal-qa.dev.example.test",
      previewServers: [
        {
          id: "srv_reveal_qa",
          status: "running",
          domain: "reveal-qa.dev.example.test",
          url: "https://reveal-qa.dev.example.test",
          localUrl: "http://127.0.0.1:45888",
          port: 45888,
        },
      ],
      members: [],
    },
  ];

  const hw = createMultiTabWorkbenchHarness({
    native: false,
    activeChatId: "chat_reveal_web",
    chats,
    onIframeSrcSet(iframe, src) {
      if (src && src !== "about:blank") {
        iframe.contentDocument.title = `Loaded:${src}`;
        setTimeout(() => iframe.dispatchEvent({ type: "load" }), 5);
      }
    },
  });

  // Start background automation BEFORE opening any browser tab -> pendingBrowserTab arms viewingBackground=true
  await hw.wb.handleBrowserCommand({
    cmdId: "qa_rev_bg_nav",
    chatId: "chat_reveal_web",
    action: "navigate",
    params: { url: "https://reveal-qa.dev.example.test/bg-live" },
  });

  // Pre-seed a foreground URL while viewingBackground is true, then open the Browser tab -> pane renders bg placeholder (NO foreground iframe!)
  const wcs = hw.wb._automation.getChatState("chat_reveal_web");
  wcs.browser.url = "https://reveal-qa.dev.example.test/fg-app";
  hw.wb.openTab("chat_reveal_web", { kind: "browser", title: "浏览器" });
  const revTab = wcs.tabs.find((t) => t.kind === "browser");
  const revPane = hw.wb._automation.getBrowserTabPane("chat_reveal_web", revTab.id);
  assert.ok(revPane?.paneEl);
  assert.equal(revPane.paneEl.querySelector("[data-wb-browser-iframe]"), null, "Initial live-bg render must show bg placeholder without foreground iframe");
  assert.ok(revPane.paneEl.innerHTML.includes("data-wb-bg-live-stage"));

  // Switch off to Files tab so the browser pane is hidden
  hw.wb.openTab("chat_reveal_web", { kind: "files", title: "文件" });
  assert.equal(wcs.activeTabId !== revTab.id, true);

  // Trigger an explicit foreground command ("click") while off-tab -> openWorkbench reveals revTab -> onBrowserPaneRevealed MUST detect missing foreground iframe and mount it!
  const fgClickP = hw.wb.handleBrowserCommand({
    cmdId: "qa_rev_fg_click",
    chatId: "chat_reveal_web",
    action: "click",
    target: "foreground",
    params: { selector: "#submit-btn" },
  });

  // Wait for the newly mounted foreground iframe and wire its command responder
  await waitForCondition(() => Boolean(revPane.paneEl.querySelector("[data-wb-browser-iframe]")));
  const mountedFgIframe = revPane.paneEl.querySelector("[data-wb-browser-iframe]");
  assert.ok(mountedFgIframe, "onBrowserPaneRevealed must mount foreground iframe instead of staying stuck on data-wb-bg-live-stage");
  assert.equal(mountedFgIframe.src, "/api/preview-proxy/srv_reveal_qa/fg-app");

  const origPost = mountedFgIframe.contentWindow.postMessage;
  mountedFgIframe.contentWindow.postMessage = (data, origin) => {
    origPost(data, origin);
    if (data?.type === `${hw.tokens.msgPrefix}-browser-cmd`) {
      setTimeout(() => {
        hw.dispatchWindowMessage({
          origin: hw.win.location.origin,
          source: mountedFgIframe.contentWindow,
          data: {
            type: `${hw.tokens.msgPrefix}-browser-cmd-result`,
            cmdId: data.cmdId,
            ok: true,
            result: { clicked: true, selector: data.params?.selector },
          },
        });
      }, 5);
    }
  };
  // In case the command posted right after sleepMs(110), inspect already posted messages too
  setTimeout(() => {
    const already = mountedFgIframe.contentWindow.postedMessages.find((m) => m.data?.cmdId === "qa_rev_fg_click");
    if (already) {
      hw.dispatchWindowMessage({
        origin: hw.win.location.origin,
        source: mountedFgIframe.contentWindow,
        data: {
          type: `${hw.tokens.msgPrefix}-browser-cmd-result`,
          cmdId: "qa_rev_fg_click",
          ok: true,
          result: { clicked: true, selector: "#submit-btn" },
        },
      });
    }
  }, 130);

  await fgClickP;
  const fgClickAck = hw.apiCalls.find((c) => c.url.endsWith("/browser/command-result") && c.body?.cmdId === "qa_rev_fg_click");
  assert.equal(fgClickAck?.body?.ok, true, "Foreground click must succeed after onBrowserPaneRevealed mounts missing foreground iframe");

  // ---- 2. Native in-flight foreground command: closing target tab or removing chat mid-flight skips state write, nativeCurrentUrlByChat & telemetry ----
  const pendingResolvers = new Map();
  const hn = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_inflight_native",
    onNativeMessage(msg, win) {
      if (msg.action === "execCommand") {
        pendingResolvers.set(msg.cmdId, (outcome) => {
          win.__workbenchNativeBrowserEvent({
            type: "commandResult",
            cmdId: msg.cmdId,
            chatId: msg.chatId,
            tabId: msg.tabId || "",
            target: msg.target,
            ...outcome,
          });
        });
      }
    },
  });

  const ncs = hn.wb._automation.getOrCreateChatState("chat_inflight_native");
  hn.wb.openTab("chat_inflight_native", { kind: "browser", url: "https://keep-tab1.example/", title: "Keep 1" });
  const keepTab1 = ncs.tabs.find((t) => t.kind === "browser");
  hn.wb.openTab("chat_inflight_native", { kind: "browser", url: "https://doomed-tab2.example/", title: "Doomed 2" });
  const doomedTab2 = ncs.tabs.filter((t) => t.kind === "browser")[1];

  const inflightTabCloseP = hn.wb.handleBrowserCommand({
    cmdId: "fg_tab_closed_midflight",
    chatId: "chat_inflight_native",
    action: "navigate",
    target: "foreground",
    params: { url: "https://ghost-after-close.example/", tabId: doomedTab2.id },
  });
  await waitForCondition(() => pendingResolvers.has("fg_tab_closed_midflight"));

  // Close doomedTab2 BEFORE the native command resolves!
  hn.wb._automation.closeTab("chat_inflight_native", doomedTab2.id);
  assert.equal(hn.wb._automation.getBrowserTabState("chat_inflight_native", doomedTab2.id), null);
  assert.equal(hn.wb._automation.getNativeCurrentUrl("chat_inflight_native", doomedTab2.id), null);

  const apiLenBeforeResolve = hn.apiCalls.length;
  pendingResolvers.get("fg_tab_closed_midflight")({
    ok: true,
    result: { url: "https://ghost-after-close.example/", title: "Ghost Page", loading: false },
  });
  await inflightTabCloseP;

  assert.equal(hn.wb._automation.getBrowserTabState("chat_inflight_native", doomedTab2.id), null, "Closed tab state must not be resurrected");
  assert.equal(
    hn.wb._automation.getNativeCurrentUrl("chat_inflight_native", doomedTab2.id),
    null,
    "In-flight command for closed tab must NOT leak key back into nativeCurrentUrlByChat",
  );
  assert.equal(
    hn.wb._automation.getBrowserTabState("chat_inflight_native", keepTab1.id)?.url,
    "https://keep-tab1.example/",
    "Closed Tab 2 late completion must never pollute surviving Tab 1",
  );
  const ghostTel = hn.apiCalls
    .slice(apiLenBeforeResolve)
    .filter((c) => c.url.endsWith("/browser/telemetry") && c.body?.navState?.url === "https://ghost-after-close.example/");
  assert.equal(ghostTel.length, 0, "Closed tab late completion must NOT send dirty navState telemetry");

  // Removing entire chat mid-flight also skips state write, nativeCurrentUrlByChat & telemetry
  const inflightChatRemoveP = hn.wb.handleBrowserCommand({
    cmdId: "fg_chat_removed_midflight",
    chatId: "chat_inflight_native",
    action: "navigate",
    target: "foreground",
    params: { url: "https://ghost-after-chat-remove.example/", tabId: keepTab1.id },
  });
  await waitForCondition(() => pendingResolvers.has("fg_chat_removed_midflight"));

  hn.wb.onChatRemoved("chat_inflight_native");
  const apiLenBeforeChatRemoveResolve = hn.apiCalls.length;
  pendingResolvers.get("fg_chat_removed_midflight")({
    ok: true,
    result: { url: "https://ghost-after-chat-remove.example/", title: "Removed Chat Ghost", loading: false },
  });
  await inflightChatRemoveP;

  assert.equal(hn.wb._automation.getChatState("chat_inflight_native"), null);
  assert.equal(
    hn.wb._automation.getNativeCurrentUrlKeys().some((k) => k === "chat_inflight_native" || k.startsWith("chat_inflight_native::")),
    false,
    "Removed chat late command must NOT leak keys into nativeCurrentUrlByChat",
  );
  const removedChatTel = hn.apiCalls
    .slice(apiLenBeforeChatRemoveResolve)
    .filter((c) => c.url.endsWith("/browser/telemetry") && c.body?.navState?.url === "https://ghost-after-chat-remove.example/");
  assert.equal(removedChatTel.length, 0, "Removed chat late command must NOT send dirty navState telemetry");

  // ---- 3. Web in-flight foreground navigate: closing tab before iframe load skips dirty telemetry & state write ----
  let releaseWebFgLoad = null;
  const hw2 = createMultiTabWorkbenchHarness({
    native: false,
    activeChatId: "chat_inflight_web",
    onIframeSrcSet(iframe, src) {
      if (src === "https://slow-doomed.example/" || src === "/api/browser-proxy/https/slow-doomed.example/") {
        releaseWebFgLoad = () => {
          iframe.contentDocument.title = "Slow Ghost";
          iframe.dispatchEvent({ type: "load" });
        };
      } else if (src && src !== "about:blank") {
        setTimeout(() => iframe.dispatchEvent({ type: "load" }), 5);
      }
    },
  });

  const wcs2 = hw2.wb._automation.getOrCreateChatState("chat_inflight_web");
  hw2.wb.openTab("chat_inflight_web", { kind: "browser", url: "https://web-keep.example/", title: "Web Keep" });
  hw2.wb.openTab("chat_inflight_web", { kind: "browser", url: "https://web-doomed.example/", title: "Web Doomed" });
  const webDoomedTab = wcs2.tabs.filter((t) => t.kind === "browser")[1];

  const webInflightP = hw2.wb.handleBrowserCommand({
    cmdId: "web_fg_tab_closed_midflight",
    chatId: "chat_inflight_web",
    action: "navigate",
    target: "foreground",
    params: { url: "https://slow-doomed.example/", tabId: webDoomedTab.id },
  });
  await waitForCondition(() => typeof releaseWebFgLoad === "function");

  // Close webDoomedTab while navigate is awaiting iframe load
  hw2.wb._automation.closeTab("chat_inflight_web", webDoomedTab.id);
  const webApiLenBeforeLoad = hw2.apiCalls.length;
  releaseWebFgLoad();
  await webInflightP;

  assert.equal(hw2.wb._automation.getBrowserTabState("chat_inflight_web", webDoomedTab.id), null);
  const webGhostTel = hw2.apiCalls
    .slice(webApiLenBeforeLoad)
    .filter((c) => c.url.endsWith("/browser/telemetry") && c.body?.navState?.url === "https://slow-doomed.example/");
  assert.equal(webGhostTel.length, 0, "Web closed tab late iframe load must NOT send dirty navState telemetry");
});

test("BrowserBridge native direct channel: prioritizes native SSE without double-dispatching to web SSE, works with 0 web clients, emits activity lifecycle, and falls back when offline", async () => {
  let webClients = 2;
  let nativeClients = 1;
  const webEvents = [];
  const nativeEvents = [];

  const bridge = new BrowserBridge({
    getClientCount: () => webClients,
    broadcastSse: (event, payload) => webEvents.push({ event, payload }),
    getNativeClientCount: () => nativeClients,
    broadcastNativeSse: (event, payload) => nativeEvents.push({ event, payload }),
    defaultTimeoutMs: 120,
    logger: { log() {}, warn() {}, error() {} },
  });

  // 1. Native + Web both online -> dispatch ONLY to native SSE, emit browser_native_activity(start/end) to web SSE
  const p1 = bridge.dispatchCommand("chat_nat", {
    action: "navigate",
    target: "background",
    tabId: "tab_bg_1",
    params: { url: "https://lockscreen.example/app" },
  });
  assert.equal(bridge.getPendingCommandCount(), 1);
  assert.equal(nativeEvents.length, 1);
  assert.equal(nativeEvents[0].event, "browser_cmd");
  assert.equal(nativeEvents[0].payload.chatId, "chat_nat");
  assert.equal(nativeEvents[0].payload.action, "navigate");
  assert.equal(nativeEvents[0].payload.target, "background");
  assert.equal(nativeEvents[0].payload.tabId, "tab_bg_1");
  assert.deepEqual(nativeEvents[0].payload.params, { url: "https://lockscreen.example/app" });

  assert.equal(
    webEvents.filter((e) => e.event === "browser_cmd").length,
    0,
    "Must NEVER broadcast browser_cmd to web SSE when native direct channel is online",
  );
  assert.equal(webEvents.length, 1);
  assert.equal(webEvents[0].event, "browser_native_activity");
  assert.equal(webEvents[0].payload.phase, "start");
  assert.equal(webEvents[0].payload.cmdId, nativeEvents[0].payload.cmdId);
  assert.equal(webEvents[0].payload.chatId, "chat_nat");
  assert.equal(webEvents[0].payload.action, "navigate");
  assert.equal(webEvents[0].payload.target, "background");
  assert.equal(webEvents[0].payload.tabId, "tab_bg_1");
  assert.equal(webEvents[0].payload.url, "https://lockscreen.example/app");
  assert.equal(webEvents[0].payload.activeBackgroundTabId, "tab_bg_1");
  assert.equal(Array.isArray(webEvents[0].payload.backgroundTabs), true);
  assert.equal(webEvents[0].payload.backgroundTabs[0].tabId, "tab_bg_1");

  assert.equal(
    bridge.resolveCommandResult(nativeEvents[0].payload.cmdId, {
      ok: true,
      target: "background",
      tabId: "tab_bg_1",
      result: { url: "https://lockscreen.example/app/home", title: "Lock Home", loading: false },
    }),
    true,
  );
  assert.deepEqual(await p1, { url: "https://lockscreen.example/app/home", title: "Lock Home", loading: false });
  assert.equal(bridge.getPendingCommandCount(), 0);
  assert.equal(webEvents.length, 2);
  assert.equal(webEvents[1].event, "browser_native_activity");
  assert.equal(webEvents[1].payload.phase, "end");
  assert.equal(webEvents[1].payload.cmdId, nativeEvents[0].payload.cmdId);
  assert.equal(webEvents[1].payload.chatId, "chat_nat");
  assert.equal(webEvents[1].payload.action, "navigate");
  assert.equal(webEvents[1].payload.target, "background");
  assert.equal(webEvents[1].payload.tabId, "tab_bg_1");
  assert.equal(webEvents[1].payload.ok, true);
  assert.equal(webEvents[1].payload.error, "");
  assert.equal(webEvents[1].payload.url, "https://lockscreen.example/app/home");
  assert.equal(webEvents[1].payload.title, "Lock Home");
  assert.equal(webEvents[1].payload.loading, false);
  assert.equal(webEvents[1].payload.activeBackgroundTabId, "tab_bg_1");
  assert.equal(webEvents[1].payload.backgroundTabs[0].title, "Lock Home");

  // 2. Web SSE = 0 (main window closed / screen locked), Native SSE = 1 -> command still dispatches & resolves cleanly
  webClients = 0;
  nativeClients = 1;
  const p2 = bridge.dispatchCommand("chat_nat", {
    action: "click",
    params: { selector: "#run" },
  });
  assert.equal(nativeEvents.length, 2);
  const cmdId2 = nativeEvents[1].payload.cmdId;
  assert.equal(bridge.resolveCommandResult(cmdId2, { ok: true, result: { clicked: true } }), true);
  assert.deepEqual(await p2, { clicked: true });

  // 2b. Native error & timeout both broadcast browser_native_activity(phase: "end", ok: false)
  webClients = 1;
  const webLenBeforeErr = webEvents.length;
  const pErr = bridge.dispatchCommand("chat_nat", { action: "click", params: { selector: "#missing" } });
  const cmdIdErr = nativeEvents[nativeEvents.length - 1].payload.cmdId;
  bridge.resolveCommandResult(cmdIdErr, { ok: false, error: "Element missing" });
  await assert.rejects(() => pErr, /Element missing/);
  const errEnd = webEvents.slice(webLenBeforeErr).find((e) => e.event === "browser_native_activity" && e.payload.phase === "end");
  assert.ok(errEnd);
  assert.equal(errEnd.payload.ok, false);
  assert.equal(errEnd.payload.error, "Element missing");
  assert.equal(errEnd.payload.loading, false);

  const webLenBeforeTo = webEvents.length;
  const pTo = bridge.dispatchCommand("chat_nat", { action: "wait_for", params: { text: "never" }, timeoutMs: 100 });
  await assert.rejects(() => pTo, (err) => err.statusCode === 504);
  const toEnd = webEvents.slice(webLenBeforeTo).find((e) => e.event === "browser_native_activity" && e.payload.phase === "end");
  assert.ok(toEnd);
  assert.equal(toEnd.payload.ok, false);
  assert.match(toEnd.payload.error, /timed out/i);
  assert.equal(bridge.getPendingCommandCount(), 0);

  // 3. Native SSE = 0, Web SSE = 1 -> automatic fallback to ordinary web SSE browser_cmd
  nativeClients = 0;
  webClients = 1;
  const nativeLenBeforeFallback = nativeEvents.length;
  const webLenBeforeFallback = webEvents.length;
  const pFallback = bridge.dispatchCommand("chat_nat", { action: "dom", params: { mode: "interactive" } });
  assert.equal(nativeEvents.length, nativeLenBeforeFallback, "Offline native channel must receive no commands");
  const webSlice = webEvents.slice(webLenBeforeFallback);
  assert.equal(webSlice.length, 1);
  assert.equal(webSlice[0].event, "browser_cmd");
  assert.equal(webSlice[0].payload.action, "dom");
  bridge.resolveCommandResult(webSlice[0].payload.cmdId, { ok: true, result: { count: 4 } });
  assert.deepEqual(await pFallback, { count: 4 });
  assert.equal(
    webEvents.slice(webLenBeforeFallback).filter((e) => e.event === "browser_native_activity").length,
    0,
    "Fallback web path must not emit browser_native_activity",
  );

  // 4. Both offline -> 503
  webClients = 0;
  nativeClients = 0;
  await assert.rejects(
    () => bridge.dispatchCommand("chat_nat", { action: "state" }),
    (err) => err.statusCode === 503,
  );
});

test("Admin Server E2E: /api/native-browser/events auth & routing, screenshot resource persistence, telemetry & /api/status workbenchActivity", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-native-sse-e2e-"));
  const appDir = path.join(rootDir, "app");
  fs.mkdirSync(appDir, { recursive: true });

  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: { allowAllSessions: true, agent: { cwd: appDir } },
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  const openSseStream = (pathname, headers = {}) =>
    new Promise((resolve, reject) => {
      const events = [];
      const req = http.get(`${base}${pathname}`, { headers }, (res) => {
        if (res.statusCode !== 200) {
          let raw = "";
          res.on("data", (c) => {
            raw += c.toString("utf8");
          });
          res.on("end", () => resolve({ statusCode: res.statusCode, headers: res.headers, body: raw, req, res, events }));
          return;
        }
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let sep;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const rawBlock = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            let eventName = "message";
            const dataLines = [];
            for (const line of rawBlock.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length) {
              try {
                events.push({ event: eventName, data: JSON.parse(dataLines.join("\n")) });
              } catch {}
            }
          }
        });
        resolve({ statusCode: res.statusCode, headers: res.headers, req, res, events });
      });
      req.on("error", reject);
    });

  let nativeStream = null;
  let webStream = null;
  try {
    // 1. Spoofed non-loopback proxy header without auth must be rejected with 403
    const rejected = await openSseStream("/api/native-browser/events", { "x-forwarded-for": "203.0.113.10" });
    assert.equal(rejected.statusCode, 403);

    // 2. Create chat for command/telemetry E2E
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Native SSE Lockscreen E2E", defaultCwd: appDir }),
      })
    ).json();
    assert.equal(createRes.ok, true);
    const chatId = createRes.chat.id;

    // 3. Connect ONLY native SSE (0 web SSE clients) -> receives ready event + standard SSE headers
    nativeStream = await openSseStream("/api/native-browser/events");
    assert.equal(nativeStream.statusCode, 200);
    assert.match(String(nativeStream.headers["content-type"] || ""), /text\/event-stream/i);
    assert.match(String(nativeStream.headers["cache-control"] || ""), /no-cache/i);
    await waitForCondition(() => nativeStream.events.some((e) => e.event === "ready" && e.data?.ok === true));

    // 4. Dispatch navigate with 0 web clients -> works over native SSE, and /api/status exposes workbenchActivity
    const navCmdP = fetch(`${base}/api/chats/${chatId}/browser/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "navigate",
        target: "background",
        tabId: "tab_lock_1",
        params: { url: "https://locked.example/dashboard" },
      }),
    }).then((r) => r.json());

    await waitForCondition(() => nativeStream.events.some((e) => e.event === "browser_cmd" && e.data?.action === "navigate"));
    const navCmdEvt = nativeStream.events.find((e) => e.event === "browser_cmd" && e.data?.action === "navigate");
    assert.equal(navCmdEvt.data.tabId, "tab_lock_1");

    const statusWhilePending = await (await fetch(`${base}/api/status`)).json();
    assert.equal(statusWhilePending.ok, true);
    assert.equal(typeof statusWhilePending.status.workbenchActivity.activeAgentRuns, "number");
    assert.equal(statusWhilePending.status.workbenchActivity.pendingBrowserCommands, 1);
    assert.equal(statusWhilePending.status.workbenchActivity.nativeBrowserClients, 1);

    const ackRes = await (
      await fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cmdId: navCmdEvt.data.cmdId,
          ok: true,
          target: "background",
          tabId: "tab_lock_1",
          result: { url: "https://locked.example/dashboard", title: "Dashboard", loading: false },
        }),
      })
    ).json();
    assert.equal(ackRes.ok, true);
    assert.equal(ackRes.matched, true);
    const navRes = await navCmdP;
    assert.equal(navRes.ok, true);
    assert.equal(navRes.result.title, "Dashboard");

    const statusAfterResolve = await (await fetch(`${base}/api/status`)).json();
    assert.equal(statusAfterResolve.status.workbenchActivity.pendingBrowserCommands, 0);

    // 5. Screenshot via native direct channel still persists dataBase64 as PNG resource
    const tinyPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const shotP = fetch(`${base}/api/chats/${chatId}/browser/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "screenshot",
        params: { title: "Locked Screen Shot" },
      }),
    }).then((r) => r.json());
    await waitForCondition(() => nativeStream.events.some((e) => e.event === "browser_cmd" && e.data?.action === "screenshot"));
    const shotEvt = nativeStream.events.find((e) => e.event === "browser_cmd" && e.data?.action === "screenshot");
    await fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cmdId: shotEvt.data.cmdId,
        ok: true,
        target: "background",
        result: { dataBase64: tinyPngBase64, url: "https://locked.example/dashboard", title: "Dashboard" },
      }),
    });
    const shotRes = await shotP;
    assert.equal(shotRes.ok, true);
    assert.ok(shotRes.result.resourceId);
    assert.ok(shotRes.result.path && fs.existsSync(shotRes.result.path));
    assert.equal(shotRes.result.pageUrl, "https://locked.example/dashboard");

    // 6. Direct Swift telemetry POST with { source, tabId, events, navState } ingests cleanly
    const telRes = await (
      await fetch(`${base}/api/chats/${chatId}/browser/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "background",
          tabId: "tab_lock_1",
          navState: { url: "https://locked.example/dashboard", title: "Dashboard", loading: false },
          events: [{ category: "console", level: "error", text: "Direct native console error", ts: Date.now() }],
        }),
      })
    ).json();
    assert.equal(telRes.ok, true);
    assert.equal(telRes.summary.errorCount, 1);

    // 7. Connect ordinary web /api/events alongside native SSE:
    //    command goes ONLY to native SSE, web SSE gets browser_native_activity(start & end) and ZERO browser_cmd
    webStream = await openSseStream("/api/events");
    assert.equal(webStream.statusCode, 200);
    await waitForCondition(() => webStream.events.some((e) => e.event === "status"));

    const clickP = fetch(`${base}/api/chats/${chatId}/browser/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "click", target: "background", params: { selector: "#save" } }),
    }).then((r) => r.json());
    await waitForCondition(() => nativeStream.events.some((e) => e.event === "browser_cmd" && e.data?.action === "click"));
    const clickEvt = nativeStream.events.find((e) => e.event === "browser_cmd" && e.data?.action === "click");
    await waitForCondition(() =>
      webStream.events.some((e) => e.event === "browser_native_activity" && e.data?.cmdId === clickEvt.data.cmdId && e.data?.phase === "start"),
    );
    assert.equal(
      webStream.events.filter((e) => e.event === "browser_cmd").length,
      0,
      "Ordinary web SSE must NOT receive browser_cmd while native SSE is connected",
    );

    await fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cmdId: clickEvt.data.cmdId,
        ok: true,
        target: "background",
        result: { clicked: true, url: "https://locked.example/saved", title: "Saved" },
      }),
    });
    assert.equal((await clickP).ok, true);
    await waitForCondition(() =>
      webStream.events.some((e) => e.event === "browser_native_activity" && e.data?.cmdId === clickEvt.data.cmdId && e.data?.phase === "end"),
    );

    // 8. Disconnect native SSE -> server cleans up nativeBrowserClients and automatically falls back to web SSE
    nativeStream.req.destroy();
    nativeStream = null;
    await waitForCondition(async () => {
      const s = await (await fetch(`${base}/api/status`)).json();
      return s.status.workbenchActivity.nativeBrowserClients === 0;
    });

    const fallbackP = fetch(`${base}/api/chats/${chatId}/browser/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "state" }),
    }).then((r) => r.json());
    await waitForCondition(() => webStream.events.some((e) => e.event === "browser_cmd" && e.data?.action === "state"));
    const fbEvt = webStream.events.find((e) => e.event === "browser_cmd" && e.data?.action === "state");
    await fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cmdId: fbEvt.data.cmdId, ok: true, result: { fallback: true } }),
    });
    assert.deepEqual((await fallbackP).result, { fallback: true });
  } finally {
    nativeStream?.req?.destroy?.();
    webStream?.req?.destroy?.();
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Frontend app.js & workbench.js: browser_native_activity zero-intrusion UI sync and deliveredToServer telemetry/navState dedup", async () => {
  // 1. Verify src/ui/app.js wires browser_native_activity SSE listener to AgentWorkbench.onNativeBrowserActivityEvent
  const appJsSrc = fs.readFileSync(path.resolve(__dirname, "..", "src", "ui", "app.js"), "utf8");
  assert.match(
    appJsSrc,
    /addEventListener\(\s*["']browser_native_activity["'][\s\S]*?onNativeBrowserActivityEvent/,
    "src/ui/app.js must forward browser_native_activity SSE events to AgentWorkbench.onNativeBrowserActivityEvent",
  );

  const h = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_nat_ui",
    chats: [
      {
        id: "chat_nat_ui",
        title: "Native Activity UI Chat",
        resources: [],
        previewServers: [],
        members: [],
      },
    ],
  });

  const cs = h.wb._automation.getOrCreateChatState("chat_nat_ui");
  const shared = cs.browserShared;

  // 2. Workbench collapsed: background browser_native_activity updates shared state WITHOUT expanding workbench
  assert.equal(h.wb.isOpen("chat_nat_ui"), false);
  h.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "nat_bg_1",
    chatId: "chat_nat_ui",
    action: "navigate",
    target: "background",
    tabId: "",
    url: "https://nat-sync.example/step1",
  });
  assert.equal(h.wb.isOpen("chat_nat_ui"), false, "Background native activity must NEVER open collapsed workbench");
  assert.equal(shared.bgBusy, true);
  assert.equal(shared.bgBusyCount, 1);
  assert.match(shared.bgActionLabel, /nat-sync\.example\/step1/);
  assert.equal(shared.bgUrl, "https://nat-sync.example/step1");
  assert.equal(shared.bgLoading, true);

  // Duplicate start with same cmdId must NOT double-increment bgBusyCount
  h.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "nat_bg_1",
    chatId: "chat_nat_ui",
    action: "navigate",
    target: "background",
    tabId: "",
    url: "https://nat-sync.example/step1",
  });
  assert.equal(shared.bgBusyCount, 1);

  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "nat_bg_1",
    chatId: "chat_nat_ui",
    action: "navigate",
    target: "background",
    tabId: "",
    ok: true,
    error: "",
    url: "https://nat-sync.example/step1-done",
    title: "Step 1 Done",
    loading: false,
  });
  assert.equal(h.wb.isOpen("chat_nat_ui"), false);
  assert.equal(shared.bgBusy, false);
  assert.equal(shared.bgBusyCount, 0);
  assert.equal(shared.bgActionLabel, "");
  assert.equal(shared.bgUrl, "https://nat-sync.example/step1-done");
  assert.equal(shared.bgTitle, "Step 1 Done");
  assert.equal(shared.bgLoading, false);

  // 3. Open autoSyncBg Browser Tab 1, independent Browser Tab 2, and Files tab -> verify zero-intrusion sync
  h.wb.openTab("chat_nat_ui", { kind: "browser", url: "https://tab1.example/", title: "Tab 1" });
  const tab1 = cs.tabs.find((t) => t.kind === "browser");
  const bt1 = h.wb._automation.getBrowserTabState("chat_nat_ui", tab1.id);
  assert.equal(bt1.autoSyncBg, true);

  h.wb.openTab("chat_nat_ui", { kind: "browser", url: "https://tab2.example/", title: "Tab 2" });
  const tab2 = cs.tabs.filter((t) => t.kind === "browser")[1];
  const bt2 = h.wb._automation.getBrowserTabState("chat_nat_ui", tab2.id);
  assert.equal(bt2.autoSyncBg, false);

  h.wb.openTab("chat_nat_ui", { kind: "files", title: "文件" });
  const filesTab = cs.tabs.find((t) => t.kind === "files");
  assert.equal(cs.activeTabId, filesTab.id);

  // While user is on Files tab, background native activity must NOT switch active tab away from Files
  h.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "nat_bg_2",
    chatId: "chat_nat_ui",
    action: "navigate",
    target: "background",
    url: "https://nat-sync.example/step2",
  });
  assert.equal(cs.activeTabId, filesTab.id, "Background native activity must NEVER switch user's active tab");
  assert.equal(bt1.viewingBackground, true, "autoSyncBg Tab 1 should arm viewingBackground=true");
  assert.equal(bt2.viewingBackground, false, "Independent Tab 2 must remain untouched");

  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "nat_bg_2",
    chatId: "chat_nat_ui",
    action: "navigate",
    target: "background",
    ok: true,
    url: "https://nat-sync.example/step2",
    title: "Step 2",
    loading: false,
  });
  assert.equal(cs.activeTabId, filesTab.id);

  // Switch to Tab 1 and focus its URL input -> background native activity must NOT overwrite focused input
  const slot = h.wb._automation.getChatSlot("chat_nat_ui");
  slot.tabsEl.querySelector(`[data-wb-tab="${tab1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  const pane1 = h.wb._automation.getBrowserTabPane("chat_nat_ui", tab1.id);
  const urlInput1 = pane1.paneEl.querySelector("[data-wb-browser-url]");
  assert.ok(urlInput1);
  urlInput1.value = "https://user-typing.example/";
  h.doc.activeElement = urlInput1;

  h.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "nat_bg_3",
    chatId: "chat_nat_ui",
    action: "navigate",
    target: "background",
    url: "https://nat-sync.example/step3",
  });
  assert.equal(h.doc.activeElement, urlInput1, "Must NEVER steal focus from active input");
  assert.equal(urlInput1.value, "https://user-typing.example/", "Must NOT overwrite user-focused URL input");

  // Unfocus URL input -> end event syncs URL input to latest background URL
  h.doc.activeElement = null;
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "nat_bg_3",
    chatId: "chat_nat_ui",
    action: "navigate",
    target: "background",
    ok: true,
    url: "https://nat-sync.example/step3",
    title: "Step 3",
    loading: false,
  });
  assert.equal(urlInput1.value, "https://nat-sync.example/step3");

  // 4. Foreground native activity updates toolbar & agentBusy cleanly (and late/untracked end won't corrupt counters)
  h.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "nat_fg_1",
    chatId: "chat_nat_ui",
    action: "navigate",
    target: "foreground",
    tabId: tab2.id,
    url: "https://fg-nat.example/login",
  });
  assert.equal(shared.agentBusy, true);
  assert.equal(shared.fgBusyCount, 1);
  assert.equal(bt2.url, "https://fg-nat.example/login");
  assert.equal(bt2.loading, true);

  // Untracked end for an unknown cmdId must NOT decrement active fgBusyCount
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "nat_fg_unknown",
    chatId: "chat_nat_ui",
    action: "click",
    target: "foreground",
    tabId: tab2.id,
    ok: true,
  });
  assert.equal(shared.fgBusyCount, 1);
  assert.equal(shared.agentBusy, true);

  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "nat_fg_1",
    chatId: "chat_nat_ui",
    action: "navigate",
    target: "foreground",
    tabId: tab2.id,
    ok: true,
    url: "https://fg-nat.example/login-ok",
    title: "Login OK",
    loading: false,
  });
  assert.equal(shared.fgBusyCount, 0);
  assert.equal(shared.agentBusy, false);
  assert.equal(shared.agentActionLabel, "");
  assert.equal(bt2.url, "https://fg-nat.example/login-ok");
  assert.equal(bt2.title, "Login OK");
  assert.equal(bt2.loading, false);

  // 5. handleNativeBrowserEvent telemetry & navState with deliveredToServer: true -> updates local UI/memory, skips server POST
  const countTelemetryPosts = () => h.apiCalls.filter((c) => c.url.endsWith("/browser/telemetry")).length;
  const postsBefore = countTelemetryPosts();

  h.win.__workbenchNativeBrowserEvent({
    type: "telemetry",
    chatId: "chat_nat_ui",
    source: "background",
    deliveredToServer: true,
    events: [
      { category: "console", level: "error", text: "Deduped native console error", ts: Date.now() },
      { category: "network", kind: "fetch", method: "GET", url: "https://nat-sync.example/api/err", status: 500, failed: true, ts: Date.now() },
    ],
  });
  assert.equal(shared.consoleLogs.some((e) => e.text === "Deduped native console error"), true, "Local consoleLogs must still update");
  assert.equal(shared.networkLogs.some((e) => e.url === "https://nat-sync.example/api/err"), true, "Local networkLogs must still update");
  assert.equal(shared.telemetryOutbox.length, 0, "deliveredToServer=true must NOT enqueue telemetryOutbox");
  assert.equal(countTelemetryPosts(), postsBefore, "deliveredToServer=true telemetry must NOT POST to server");

  h.win.__workbenchNativeBrowserEvent({
    type: "navState",
    chatId: "chat_nat_ui",
    source: "background",
    deliveredToServer: true,
    url: "https://nat-sync.example/direct-nav",
    title: "Direct Nav",
    loading: false,
  });
  assert.equal(shared.bgUrl, "https://nat-sync.example/direct-nav");
  assert.equal(shared.bgTitle, "Direct Nav");
  assert.equal(countTelemetryPosts(), postsBefore, "deliveredToServer=true bg navState must NOT POST to server");

  h.win.__workbenchNativeBrowserEvent({
    type: "navState",
    chatId: "chat_nat_ui",
    source: "foreground",
    tabId: tab2.id,
    deliveredToServer: true,
    url: "https://fg-nat.example/direct-fg",
    title: "Direct FG",
    loading: false,
  });
  assert.equal(bt2.url, "https://fg-nat.example/direct-fg");
  assert.equal(bt2.title, "Direct FG");
  assert.equal(countTelemetryPosts(), postsBefore, "deliveredToServer=true fg navState must NOT POST to server");

  // 6. Without deliveredToServer flag ->照常 POST to /api/chats/:chatId/browser/telemetry (backward compatibility)
  h.win.__workbenchNativeBrowserEvent({
    type: "telemetry",
    chatId: "chat_nat_ui",
    source: "background",
    events: [{ category: "console", level: "error", text: "Legacy native console error", ts: Date.now() }],
  });
  assert.equal(countTelemetryPosts(), postsBefore + 1, "Legacy telemetry without deliveredToServer must POST to server");

  h.win.__workbenchNativeBrowserEvent({
    type: "navState",
    chatId: "chat_nat_ui",
    source: "background",
    url: "https://nat-sync.example/direct-nav",
    title: "Direct Nav",
    loading: false,
  });
  assert.equal(countTelemetryPosts(), postsBefore + 2, "Legacy bg navState without deliveredToServer must POST to server");

  h.win.__workbenchNativeBrowserEvent({
    type: "navState",
    chatId: "chat_nat_ui",
    source: "foreground",
    tabId: tab2.id,
    url: "https://fg-nat.example/direct-fg",
    title: "Direct FG",
    loading: false,
  });
  assert.equal(countTelemetryPosts(), postsBefore + 3, "Legacy fg navState without deliveredToServer must POST to server");
});

test("QA P1 regressions (Scheme A): SSE reconnect/status activity reconciliation & stale timer, blank foreground tab empty-stage exit, and multi-tab omitted tabId isolation/rollback", async () => {
  // ---- P1-1a: Verify src/ui/app.js wires reconcileNativeBrowserActivity on SSE reconnect, reconnect status refresh, and status SSE events ----
  const appJsSrc = fs.readFileSync(path.resolve(__dirname, "..", "src", "ui", "app.js"), "utf8");
  assert.match(
    appJsSrc,
    /if\s*\(\s*recovered\s*\)\s*\{[\s\S]*?reconcileNativeBrowserActivity\?\.\(\{\s*reason:\s*["']sse_reconnect["']\s*\}\)/,
    "es.onopen recovery must reconcile leaked native browser activity",
  );
  assert.match(
    appJsSrc,
    /es\.addEventListener\(\s*["']status["'][\s\S]*?reconcileNativeBrowserActivity\?\.\(/,
    "status SSE handler must reconcile native browser activity when pendingBrowserCommands === 0",
  );
  assert.match(
    appJsSrc,
    /refreshStateAfterReconnect[\s\S]*?reconcileNativeBrowserActivity\?\.\([\s\S]*?reconnect_status/,
    "refreshStateAfterReconnect must reconcile native browser activity with /api/status snapshot",
  );

  // ---- P1-1b: Reconcile leaked bg/fg activeNativeCmds on pendingBrowserCommands===0, SSE reconnect, and per-command stale timeout ----
  const h1 = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_p1_reconcile",
    chats: [
      { id: "chat_p1_reconcile", title: "P1 Reconcile Chat", resources: [], previewServers: [], members: [] },
    ],
  });
  const cs1 = h1.wb._automation.getOrCreateChatState("chat_p1_reconcile");
  const sh1 = cs1.browserShared;
  h1.wb.openTab("chat_p1_reconcile", { kind: "browser", url: "https://orig.example/", title: "Orig" });
  const rTab1 = cs1.tabs.find((t) => t.kind === "browser");
  const rBt1 = h1.wb._automation.getBrowserTabState("chat_p1_reconcile", rTab1.id);

  // Leak 1 bg cmd + 1 fg cmd (missing phase: "end" due to lock-screen SSE drop)
  h1.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "leak_bg_1",
    chatId: "chat_p1_reconcile",
    action: "navigate",
    target: "background",
    url: "https://bg-leaked.example/",
  });
  h1.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "leak_fg_1",
    chatId: "chat_p1_reconcile",
    action: "navigate",
    target: "foreground",
    tabId: rTab1.id,
    url: "https://fg-leaked.example/",
  });
  assert.equal(h1.wb._automation.getActiveNativeCmdCount(), 2);
  assert.equal(sh1.bgBusyCount, 1);
  assert.equal(sh1.fgBusyCount, 1);
  assert.equal(sh1.bgBusy, true);
  assert.equal(sh1.agentBusy, true);
  assert.equal(rBt1.loading, true);

  // status with pendingBrowserCommands > 0 MUST NOT prematurely clear active commands
  assert.equal(
    h1.wb.reconcileNativeBrowserActivity({
      status: { workbenchActivity: { activeAgentRuns: 1, pendingBrowserCommands: 2 } },
      reason: "status_event",
    }),
    0,
  );
  assert.equal(h1.wb._automation.getActiveNativeCmdCount(), 2);
  assert.equal(sh1.bgBusyCount, 1);
  assert.equal(sh1.fgBusyCount, 1);

  // status with pendingBrowserCommands === 0 clears all leaked commands, decrements counts, and rolls back stuck loading/optimistic URL
  assert.equal(
    h1.wb.reconcileNativeBrowserActivity({
      status: { workbenchActivity: { activeAgentRuns: 0, pendingBrowserCommands: 0 } },
      reason: "status_event",
    }),
    2,
  );
  assert.equal(h1.wb._automation.getActiveNativeCmdCount(), 0);
  assert.equal(sh1.bgBusyCount, 0);
  assert.equal(sh1.bgBusy, false);
  assert.equal(sh1.bgActionLabel, "");
  assert.equal(sh1.bgLoading, false);
  assert.equal(sh1.fgBusyCount, 0);
  assert.equal(sh1.agentBusy, false);
  assert.equal(sh1.agentActionLabel, "");
  assert.equal(rBt1.loading, false);
  assert.equal(rBt1.url, "https://orig.example/", "Reconciled leaked fg navigate should restore pre-start URL");

  // SSE reconnect recovery clears leaked commands even without explicit status payload
  h1.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "leak_reconnect_1",
    chatId: "chat_p1_reconcile",
    action: "click",
    target: "background",
  });
  assert.equal(h1.wb._automation.getActiveNativeCmdCount(), 1);
  assert.equal(sh1.bgBusyCount, 1);
  assert.equal(h1.wb.reconcileNativeBrowserActivity({ reason: "sse_reconnect" }), 1);
  assert.equal(h1.wb._automation.getActiveNativeCmdCount(), 0);
  assert.equal(sh1.bgBusyCount, 0);
  assert.equal(sh1.bgBusy, false);

  // Late end arriving after reconcile must NOT drive busy counts negative
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "leak_reconnect_1",
    chatId: "chat_p1_reconcile",
    action: "click",
    target: "background",
    ok: true,
  });
  assert.equal(sh1.bgBusyCount, 0);

  // Per-command stale timeout timer automatically reclaims leaked command when no end & no status arrives
  h1.wb._automation.setNativeActivityTimeoutMs(60);
  h1.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "leak_timer_1",
    chatId: "chat_p1_reconcile",
    action: "navigate",
    target: "background",
    url: "https://timeout-reclaim.example/",
  });
  assert.equal(h1.wb._automation.getActiveNativeCmdCount(), 1);
  assert.equal(sh1.bgBusyCount, 1);
  await waitForCondition(() => h1.wb._automation.getActiveNativeCmdCount() === 0, 1000);
  assert.equal(sh1.bgBusyCount, 0);
  assert.equal(sh1.bgBusy, false);
  assert.equal(sh1.bgLoading, false);

  // ---- P1-2: Blank foreground browser tab exits empty stage and triggers scheduleNativeBrowserBoundsSync on end ----
  const h2 = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_p1_empty",
    chats: [
      { id: "chat_p1_empty", title: "P1 Empty Tab Chat", resources: [], previewServers: [], members: [] },
    ],
  });
  const cs2 = h2.wb._automation.getOrCreateChatState("chat_p1_empty");
  h2.wb.openTab("chat_p1_empty", { kind: "browser", title: "空白浏览器" });
  const emptyTab = cs2.tabs.find((t) => t.kind === "browser");
  const emptyBt = h2.wb._automation.getBrowserTabState("chat_p1_empty", emptyTab.id);
  const emptyPane = h2.wb._automation.getBrowserTabPane("chat_p1_empty", emptyTab.id);
  assert.equal(emptyBt.url, "");
  assert.equal(emptyPane.viewportMode, "empty");
  assert.equal(
    emptyPane.paneEl.querySelector("[data-wb-browser-viewport]").getAttribute("data-wb-viewport-mode"),
    "empty",
  );

  // Focus external composer element -> exiting empty stage must NOT steal external focus
  const externalComposer = { id: "externalChatComposer" };
  h2.doc.activeElement = externalComposer;
  const nativeMsgCountBefore = h2.nativeMessages.length;

  h2.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "fg_empty_nav",
    chatId: "chat_p1_empty",
    action: "navigate",
    target: "foreground",
    tabId: emptyTab.id,
    url: "https://blank-to-live.example/",
  });
  // start updated fgBt.url optimistically, yet viewport is still empty before end
  assert.equal(emptyBt.url, "https://blank-to-live.example/");
  assert.equal(emptyPane.viewportMode, "empty");

  h2.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_empty_nav",
    chatId: "chat_p1_empty",
    action: "navigate",
    target: "foreground",
    tabId: emptyTab.id,
    ok: true,
    url: "https://blank-to-live.example/ready",
    title: "Live Page",
    loading: false,
  });
  assert.equal(emptyBt.url, "https://blank-to-live.example/ready");
  assert.equal(emptyBt.title, "Live Page");
  assert.equal(emptyPane.viewportMode, "live", "Blank foreground tab must exit empty stage to live on end");
  assert.equal(
    emptyPane.paneEl.querySelector("[data-wb-browser-viewport]").getAttribute("data-wb-viewport-mode"),
    "live",
  );
  assert.equal(h2.doc.activeElement, externalComposer, "Exiting empty stage must NOT steal external input focus");
  await waitForCondition(() =>
    h2.nativeMessages
      .slice(nativeMsgCountBefore)
      .some((m) => m.action === "syncBounds" && m.visible === true && m.tabId === emptyTab.id),
  );

  // Collapsed workbench with blank tab must NEVER auto-expand workbench on foreground end
  h2.wb.hide("chat_p1_empty");
  assert.equal(h2.wb.isOpen("chat_p1_empty"), false);
  emptyBt.url = "";
  emptyPane.viewportMode = "empty";
  h2.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "fg_empty_collapsed",
    chatId: "chat_p1_empty",
    action: "navigate",
    target: "foreground",
    tabId: emptyTab.id,
    url: "https://still-collapsed.example/",
  });
  h2.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_empty_collapsed",
    chatId: "chat_p1_empty",
    action: "navigate",
    target: "foreground",
    tabId: emptyTab.id,
    ok: true,
    url: "https://still-collapsed.example/",
    title: "Collapsed",
    loading: false,
  });
  assert.equal(h2.wb.isOpen("chat_p1_empty"), false, "Foreground native activity must NEVER expand collapsed workbench");

  // ---- P1-3: Multi-tab foreground command omitting tabId on start must NOT corrupt guessed tab_1 when end targets tab_2 ----
  const h3 = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_p1_multitab",
    chats: [
      { id: "chat_p1_multitab", title: "P1 Multi-Tab Chat", resources: [], previewServers: [], members: [] },
    ],
  });
  const cs3 = h3.wb._automation.getOrCreateChatState("chat_p1_multitab");
  h3.wb.openTab("chat_p1_multitab", { kind: "browser", url: "https://tab1-keep.example/", title: "Tab 1 Keep" });
  const mTab1 = cs3.tabs.find((t) => t.kind === "browser");
  const mBt1 = h3.wb._automation.getBrowserTabState("chat_p1_multitab", mTab1.id);

  h3.wb.openTab("chat_p1_multitab", { kind: "browser", url: "https://tab2-old.example/", title: "Tab 2 Old" });
  const mTab2 = cs3.tabs.filter((t) => t.kind === "browser")[1];
  const mBt2 = h3.wb._automation.getBrowserTabState("chat_p1_multitab", mTab2.id);

  // Switch active tab back to mTab1 so mTab1 is the active/guessed tab
  const slot3 = h3.wb._automation.getChatSlot("chat_p1_multitab");
  slot3.tabsEl.querySelector(`[data-wb-tab="${mTab1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(cs3.activeTabId, mTab1.id);

  // Case A: start omits tabId while 2 browser tabs exist -> mTab1 must NOT be clobbered with wrong URL or loading=true
  h3.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "fg_omit_tabid",
    chatId: "chat_p1_multitab",
    action: "navigate",
    target: "foreground",
    tabId: "",
    url: "https://tab2-new.example/",
  });
  assert.equal(cs3.browserShared.agentBusy, true);
  assert.equal(mBt1.url, "https://tab1-keep.example/", "Omitted tabId on multi-tab start must NOT overwrite tab_1 URL");
  assert.equal(mBt1.loading, false, "Omitted tabId on multi-tab start must NOT set tab_1 loading=true");

  // end reports authoritative tab_2 -> mTab2 updates cleanly, mTab1 remains untouched, active tab does NOT switch
  h3.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_omit_tabid",
    chatId: "chat_p1_multitab",
    action: "navigate",
    target: "foreground",
    tabId: mTab2.id,
    ok: true,
    url: "https://tab2-new.example/",
    title: "Tab 2 New",
    loading: false,
  });
  assert.equal(cs3.browserShared.agentBusy, false);
  assert.equal(cs3.activeTabId, mTab1.id, "Foreground end for background tab_2 must NOT switch user away from tab_1");
  assert.equal(mBt1.url, "https://tab1-keep.example/");
  assert.equal(mBt1.loading, false);
  assert.equal(mBt2.url, "https://tab2-new.example/");
  assert.equal(mBt2.title, "Tab 2 New");
  assert.equal(mBt2.loading, false);

  // Case B: Even if start targeted tab_1 explicitly and end actually resolved on tab_2, rollback cleans tab_1 completely
  h3.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "fg_mismatch_tabid",
    chatId: "chat_p1_multitab",
    action: "navigate",
    target: "foreground",
    tabId: mTab1.id,
    url: "https://tab2-redirected.example/",
  });
  assert.equal(mBt1.url, "https://tab2-redirected.example/");
  assert.equal(mBt1.loading, true);

  h3.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_mismatch_tabid",
    chatId: "chat_p1_multitab",
    action: "navigate",
    target: "foreground",
    tabId: mTab2.id,
    ok: true,
    url: "https://tab2-redirected.example/",
    title: "Tab 2 Redirected",
    loading: false,
  });
  assert.equal(mBt1.url, "https://tab1-keep.example/", "Mismatched startTabId must roll back tab_1 URL cleanly");
  assert.equal(mBt1.loading, false, "Mismatched startTabId must clear tab_1 loading cleanly");
  assert.equal(mBt2.url, "https://tab2-redirected.example/");
  assert.equal(mBt2.title, "Tab 2 Redirected");
  assert.equal(mBt2.loading, false);
});

test("Background multi-tab BrowserBridge: smart navigate routing, MAX_BACKGROUND_TABS=8 LRU eviction, new_tab/switch_tab/close_tab, and popup telemetry upsert", async () => {
  assert.equal(MAX_BACKGROUND_TABS, 8);
  assert.equal(normalizeComparableUrl("https://Demo.Test/app/#sec"), "https://demo.test/app");
  assert.equal(normalizeComparableUrl("https://demo.test/app/"), "https://demo.test/app");
  assert.notEqual(normalizeComparableUrl("https://demo.test/app?p=1"), normalizeComparableUrl("https://demo.test/app?p=2"));

  const nativeCmds = [];
  const webEvents = [];
  const bridgeEvents = [];
  const bridge = new BrowserBridge({
    getClientCount: () => 1,
    broadcastSse: (event, payload) => webEvents.push({ event, payload }),
    getNativeClientCount: () => 1,
    broadcastNativeSse: (event, payload) => nativeCmds.push({ event, payload }),
    onEvent: (type, payload) => bridgeEvents.push({ type, payload }),
    logger: { log() {}, warn() {}, error() {} },
  });

  const runCmd = async (opts, replyResult = {}) => {
    const beforeLen = nativeCmds.length;
    const p = bridge.dispatchCommand("chat_mbg", opts);
    const sent = nativeCmds[beforeLen];
    assert.ok(sent, "command should be dispatched");
    const cmdPayload = sent.payload;
    bridge.resolveCommandResult(cmdPayload.cmdId, {
      ok: true,
      target: cmdPayload.target,
      tabId: cmdPayload.tabId,
      result: { url: cmdPayload.params?.url || "", title: `Title:${cmdPayload.tabId}`, loading: false, ...replyResult },
    });
    const res = await p;
    return { cmd: cmdPayload, res };
  };

  // 1. First navigate allocates bg-1
  const r1 = await runCmd({ action: "navigate", params: { url: "https://site.test/page-a/" } });
  assert.equal(r1.cmd.tabId, "bg-1");
  assert.equal(bridge.getSummary("chat_mbg").activeBackgroundTabId, "bg-1");
  assert.equal(bridge.getSummary("chat_mbg").backgroundTabs.length, 1);

  // 2. Navigating to different URL auto-allocates bg-2 (preserving bg-1!)
  const r2 = await runCmd({ action: "navigate", params: { url: "https://site.test/page-b" } });
  assert.equal(r2.cmd.tabId, "bg-2");
  assert.equal(bridge.getBackgroundTabs("chat_mbg").activeBackgroundTabId, "bg-2");
  assert.equal(bridge.getBackgroundTabs("chat_mbg").tabs.length, 2);

  // 3. Navigating to same normalized URL (ignoring trailing slash & #hash) reuses bg-1 & switches active
  const r1Reuse = await runCmd({ action: "navigate", params: { url: "https://SITE.TEST/page-a#top" } });
  assert.equal(r1Reuse.cmd.tabId, "bg-1", "Normalized equivalent URL must switch to and reuse existing tab bg-1");
  assert.equal(bridge.getBackgroundTabs("chat_mbg").activeBackgroundTabId, "bg-1");
  assert.equal(bridge.getBackgroundTabs("chat_mbg").tabs.length, 2);

  // 4. Explicit newTab: true forces a brand new tab bg-3 even for same URL
  const r3 = await runCmd({ action: "navigate", newTab: true, params: { url: "https://site.test/page-a" } });
  assert.equal(r3.cmd.tabId, "bg-3");
  assert.equal(bridge.getBackgroundTabs("chat_mbg").tabs.length, 3);

  // 5. Explicit sameTab: true reuses current active tab bg-3 even for a brand new URL
  const r3Same = await runCmd({ action: "navigate", sameTab: true, params: { url: "https://site.test/page-c" } });
  assert.equal(r3Same.cmd.tabId, "bg-3");
  assert.equal(bridge.getBackgroundTabs("chat_mbg").tabs.length, 3);
  assert.equal(bridge.getSummary("chat_mbg").backgroundNavState.url, "https://site.test/page-c");

  // 6. Blank new_tab allocates bg-4 (empty url), then default navigate reuses that blank active tab bg-4
  const rBlank = await runCmd({ action: "new_tab", params: {} }, { url: "", title: "" });
  assert.equal(rBlank.cmd.tabId, "bg-4");
  assert.equal(bridge.getBackgroundTabs("chat_mbg").activeBackgroundTabId, "bg-4");
  const r4Fill = await runCmd({ action: "navigate", params: { url: "https://site.test/page-d" } });
  assert.equal(r4Fill.cmd.tabId, "bg-4", "Default navigate should reuse blank active background tab");

  // 7. Non-navigate command without tabId binds active (bg-4); explicit tabId targets bg-2
  const rClickActive = await runCmd({ action: "click", params: { selector: "#ok" } }, { clicked: true });
  assert.equal(rClickActive.cmd.tabId, "bg-4");
  const rClickBg2 = await runCmd({ action: "click", tabId: "bg-2", params: { selector: "#btn2" } }, { clicked: true });
  assert.equal(rClickBg2.cmd.tabId, "bg-2");

  // 8. switch_tab switches active to bg-1; nonexistent tab throws 404
  const rSwitch = await runCmd({ action: "switch_tab", tabId: "bg-1", params: { tabId: "bg-1" } });
  assert.equal(rSwitch.cmd.tabId, "bg-1");
  assert.equal(bridge.getBackgroundTabs("chat_mbg").activeBackgroundTabId, "bg-1");
  await assert.rejects(
    () => bridge.dispatchCommand("chat_mbg", { action: "switch_tab", tabId: "bg-missing" }),
    (err) => err.statusCode === 404,
  );

  // 9. close_tab removes bg-3 and emits closedTabId in browser_native_activity(end)
  const webLenBeforeClose = webEvents.length;
  const rClose = await runCmd({ action: "close_tab", tabId: "bg-3", params: { tabId: "bg-3" } });
  assert.equal(rClose.res.closed, true);
  assert.equal(rClose.res.closedTabId, "bg-3");
  assert.equal(bridge.getBackgroundTabs("chat_mbg").tabs.some((t) => t.tabId === "bg-3"), false);
  const closeEndEvt = webEvents
    .slice(webLenBeforeClose)
    .find((e) => e.event === "browser_native_activity" && e.payload.phase === "end");
  assert.equal(closeEndEvt?.payload?.closedTabId, "bg-3");

  // 10. Popup telemetry (target=_blank -> bg-pop-1) upserts into backgroundTabs & switches active when makeActive=true
  const telSummary = bridge.ingestTelemetry("chat_mbg", {
    source: "background",
    tabId: "bg-pop-1",
    navState: { url: "https://popup.test/auth", title: "Popup Auth", loading: false, makeActive: true },
  });
  assert.equal(telSummary.activeBackgroundTabId, "bg-pop-1");
  assert.equal(telSummary.backgroundNavState.url, "https://popup.test/auth");
  const popTelemetryEvt = bridgeEvents[bridgeEvents.length - 1];
  assert.equal(popTelemetryEvt.type, "browser_telemetry");
  assert.equal(popTelemetryEvt.payload.tabId, "bg-pop-1");
  assert.equal(popTelemetryEvt.payload.activeBackgroundTabId, "bg-pop-1");
  assert.equal(popTelemetryEvt.payload.backgroundTabs.some((t) => t.tabId === "bg-pop-1"), true);

  // 11. LRU eviction at MAX_BACKGROUND_TABS = 8
  // Create a fresh chat to verify exact LRU ordering deterministically
  const lruChat = "chat_lru_8";
  const runLru = async (opts) => {
    const before = nativeCmds.length;
    const p = bridge.dispatchCommand(lruChat, opts);
    const sent = nativeCmds[before];
    bridge.resolveCommandResult(sent.payload.cmdId, {
      ok: true,
      target: "background",
      tabId: sent.payload.tabId,
      result: { url: sent.payload.params?.url || "", title: sent.payload.tabId, loading: false },
    });
    await p;
    return sent.payload;
  };
  for (let i = 1; i <= 8; i++) {
    await new Promise((r) => setTimeout(r, 2));
    const cmd = await runLru({ action: "navigate", params: { url: `https://lru.test/p${i}` } });
    assert.equal(cmd.tabId, `bg-${i}`);
  }
  assert.equal(bridge.getBackgroundTabs(lruChat).tabs.length, 8);
  // Touch bg-1 so bg-2 becomes the least recently used non-active tab
  await new Promise((r) => setTimeout(r, 4));
  await runLru({ action: "click", tabId: "bg-1", params: { selector: "#touch" } });
  await new Promise((r) => setTimeout(r, 4));

  const webLenBeforeEvict = webEvents.length;
  const cmd9 = await runLru({ action: "navigate", params: { url: "https://lru.test/p9" } });
  assert.equal(cmd9.tabId, "bg-9");
  assert.deepEqual(cmd9.evictedTabIds, ["bg-2"], "9th tab must LRU-evict untouched bg-2 instead of recently touched bg-1");
  const tabsAfterEvict = bridge.getBackgroundTabs(lruChat).tabs;
  assert.equal(tabsAfterEvict.length, 8);
  assert.equal(tabsAfterEvict.some((t) => t.tabId === "bg-2"), false);
  assert.equal(tabsAfterEvict.some((t) => t.tabId === "bg-1"), true);
  assert.equal(tabsAfterEvict.some((t) => t.tabId === "bg-9"), true);
  const evictStartEvt = webEvents
    .slice(webLenBeforeEvict)
    .find((e) => e.event === "browser_native_activity" && e.payload.phase === "start");
  assert.deepEqual(evictStartEvt?.payload?.evictedTabIds, ["bg-2"]);
});

test("browser-ctl CLI multi-tab args & Admin Server /browser/tabs REST + action routes", async () => {
  const env = { WORKBENCH_BRIDGE_URL: "http://127.0.0.1:19999", WORKBENCH_CHAT_ID: "chat_cli_mt" };

  // 1. CLI argument parsing for multi-tab commands & flags
  const helpRes = parseBrowserCtlArgs(["--help"], env);
  assert.match(helpRes.usage, /\btabs\b/);
  assert.match(helpRes.usage, /--tab <tabId>/);
  assert.match(helpRes.usage, /--new-tab/);
  assert.match(helpRes.usage, /--same-tab/);

  const tabsReq = parseBrowserCtlArgs(["tabs"], env);
  assert.equal(tabsReq.method, "GET");
  assert.equal(tabsReq.url, "http://127.0.0.1:19999/api/chats/chat_cli_mt/browser/tabs");

  const newTabReq = parseBrowserCtlArgs(["new-tab", "https://cli.test/new"], env);
  assert.equal(newTabReq.method, "POST");
  assert.deepEqual(newTabReq.body, { action: "new_tab", params: { url: "https://cli.test/new" } });

  const switchReq = parseBrowserCtlArgs(["switch-tab", "bg-2"], env);
  assert.deepEqual(switchReq.body, { action: "switch_tab", params: { tabId: "bg-2" }, tabId: "bg-2" });

  const closeReq = parseBrowserCtlArgs(["close-tab", "bg-2"], env);
  assert.deepEqual(closeReq.body, { action: "close_tab", params: { tabId: "bg-2" }, tabId: "bg-2" });

  const closeActiveReq = parseBrowserCtlArgs(["close-tab"], env);
  assert.deepEqual(closeActiveReq.body, { action: "close_tab", params: {} });

  const navNewReq = parseBrowserCtlArgs(["navigate", "https://cli.test/a", "--new-tab"], env);
  assert.deepEqual(navNewReq.body, { action: "navigate", params: { url: "https://cli.test/a" }, newTab: true });

  const navSameReq = parseBrowserCtlArgs(["navigate", "https://cli.test/b", "--same-tab"], env);
  assert.deepEqual(navSameReq.body, { action: "navigate", params: { url: "https://cli.test/b" }, sameTab: true });

  assert.throws(
    () => parseBrowserCtlArgs(["navigate", "https://cli.test/c", "--new-tab", "--same-tab"], env),
    /cannot combine --new-tab with --same-tab/,
  );

  const clickTabReq = parseBrowserCtlArgs(["--tab", "bg-2", "click", "--selector", "#go"], env);
  assert.deepEqual(clickTabReq.body, { action: "click", params: { selector: "#go" }, tabId: "bg-2" });

  const stateTabReq = parseBrowserCtlArgs(["state", "--live", "--tab", "bg-2"], env);
  assert.equal(stateTabReq.url, "http://127.0.0.1:19999/api/chats/chat_cli_mt/browser/state?live=1&tabId=bg-2");

  // 2. Admin Server HTTP E2E for /browser/tabs, DELETE /browser/tabs/:tabId, and command actions
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-bg-tabs-api-"));
  const appDir = path.join(rootDir, "app");
  fs.mkdirSync(appDir, { recursive: true });
  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: { allowAllSessions: true, agent: { cwd: appDir } },
  });
  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;
  let nativeReq = null;
  const nativeEvts = [];

  try {
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "BG Tabs REST E2E", defaultCwd: appDir }),
      })
    ).json();
    const chatId = createRes.chat.id;

    await new Promise((resolve, reject) => {
      nativeReq = http.get(`${base}/api/native-browser/events`, (res) => {
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let sep;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            let eventName = "message";
            const dataLines = [];
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length) {
              try {
                const parsed = JSON.parse(dataLines.join("\n"));
                nativeEvts.push({ event: eventName, data: parsed });
                if (eventName === "browser_cmd") {
                  void fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      cmdId: parsed.cmdId,
                      ok: true,
                      target: parsed.target,
                      tabId: parsed.tabId,
                      result: {
                        url: parsed.params?.url || "",
                        title: `Page ${parsed.tabId}`,
                        loading: false,
                      },
                    }),
                  });
                }
              } catch {}
            }
          }
        });
        resolve();
      });
      nativeReq.on("error", reject);
    });
    await waitForCondition(() => nativeEvts.some((e) => e.event === "ready"));

    const cliEnv = { WORKBENCH_BRIDGE_URL: base, WORKBENCH_CHAT_ID: chatId };
    await runBrowserCtl(["navigate", "https://api-tabs.test/one"], { env: cliEnv });
    await runBrowserCtl(["navigate", "https://api-tabs.test/two"], { env: cliEnv });

    const listViaGet = await runBrowserCtl(["tabs"], { env: cliEnv });
    assert.equal(listViaGet.ok, true);
    assert.equal(listViaGet.activeBackgroundTabId, "bg-2");
    assert.equal(listViaGet.tabs.length, 2);

    const listViaAction = await (
      await fetch(`${base}/api/chats/${chatId}/browser/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "tabs" }),
      })
    ).json();
    assert.equal(listViaAction.ok, true);
    assert.equal(listViaAction.result.tabs.length, 2);
    assert.equal(listViaAction.result.activeBackgroundTabId, "bg-2");

    await runBrowserCtl(["switch-tab", "bg-1"], { env: cliEnv });
    assert.equal((await runBrowserCtl(["tabs"], { env: cliEnv })).activeBackgroundTabId, "bg-1");

    const delRes = await (
      await fetch(`${base}/api/chats/${chatId}/browser/tabs/bg-2`, { method: "DELETE" })
    ).json();
    assert.equal(delRes.ok, true);
    assert.equal(delRes.closedTabId, "bg-2");
    assert.equal(delRes.tabs.length, 1);
    assert.equal(delRes.tabs[0].tabId, "bg-1");
  } finally {
    nativeReq?.destroy?.();
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Workbench UI multi-background tabs (Native & Web fallback): independent mapped tabs, non-intrusive follow, per-tab native controls, manual close & Web bgIframe pool", async () => {
  // ---- Part 1: Native mode multi-background tab mapping & zero-intrusion ----
  const h = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_ui_mbg",
    chats: [
      { id: "chat_ui_mbg", title: "UI Multi-BG Chat", resources: [], previewServers: [], members: [] },
    ],
  });
  const cs = h.wb._automation.getOrCreateChatState("chat_ui_mbg");

  // 1a. Collapsed workbench: bg-1 and bg-2 arrive -> create 2 mapped browser tabs WITHOUT expanding workbench
  assert.equal(h.wb.isOpen("chat_ui_mbg"), false);
  h.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "uibg_1",
    chatId: "chat_ui_mbg",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    url: "https://mbg.test/one",
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://mbg.test/one", title: "", loading: true, active: true, updatedAt: 100 }],
  });
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "uibg_1",
    chatId: "chat_ui_mbg",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    ok: true,
    url: "https://mbg.test/one",
    title: "Page One",
    loading: false,
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://mbg.test/one", title: "Page One", loading: false, active: true, updatedAt: 101 }],
  });
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "uibg_2",
    chatId: "chat_ui_mbg",
    action: "navigate",
    target: "background",
    tabId: "bg-2",
    ok: true,
    url: "https://mbg.test/two",
    title: "Page Two",
    loading: false,
    activeBackgroundTabId: "bg-2",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://mbg.test/one", title: "Page One", loading: false, active: false, updatedAt: 101 },
      { tabId: "bg-2", url: "https://mbg.test/two", title: "Page Two", loading: false, active: true, updatedAt: 102 },
    ],
  });
  assert.equal(h.wb.isOpen("chat_ui_mbg"), false, "Multi-bg mapping must NEVER expand collapsed workbench");
  const mappedBrowsers = cs.tabs.filter((t) => t.kind === "browser");
  assert.equal(mappedBrowsers.length, 2, "Two distinct bg tabs must map to 2 separate workbench browser tabs");
  const uiTab1 = mappedBrowsers.find((t) => h.wb._automation.getBrowserTabState("chat_ui_mbg", t.id)?.boundBgTabId === "bg-1");
  const uiTab2 = mappedBrowsers.find((t) => h.wb._automation.getBrowserTabState("chat_ui_mbg", t.id)?.boundBgTabId === "bg-2");
  assert.ok(uiTab1 && uiTab2);
  assert.equal(h.wb._automation.getDisplayedBrowserUrl(h.wb._automation.getBrowserTabState("chat_ui_mbg", uiTab1.id).view), "https://mbg.test/one");
  assert.equal(h.wb._automation.getDisplayedBrowserUrl(h.wb._automation.getBrowserTabState("chat_ui_mbg", uiTab2.id).view), "https://mbg.test/two");

  // 1b. Open workbench on Files tab -> background bg-3 arrives via telemetry (e.g. target=_blank popup) -> NEVER switches away from Files!
  h.wb.openTab("chat_ui_mbg", { kind: "files", title: "文件" });
  const filesTab = cs.tabs.find((t) => t.kind === "files");
  assert.equal(cs.activeTabId, filesTab.id);

  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_ui_mbg",
    source: "background",
    tabId: "bg-pop-1",
    activeBackgroundTabId: "bg-pop-1",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://mbg.test/one", title: "Page One", loading: false, active: false, updatedAt: 101 },
      { tabId: "bg-2", url: "https://mbg.test/two", title: "Page Two", loading: false, active: false, updatedAt: 102 },
      { tabId: "bg-pop-1", url: "https://mbg.test/popup", title: "Popup", loading: false, active: true, updatedAt: 103 },
    ],
  });
  assert.equal(cs.activeTabId, filesTab.id, "New background popup tab must NEVER switch user away from Files tab");
  assert.equal(cs.tabs.filter((t) => t.kind === "browser").length, 3);
  const uiTabPop = cs.tabs.find((t) => t.kind === "browser" && h.wb._automation.getBrowserTabState("chat_ui_mbg", t.id)?.boundBgTabId === "bg-pop-1");
  assert.ok(uiTabPop);

  // 1c. User clicks uiTab1 -> syncBounds & toolbar actions preserve frontend tabId and carry explicit bgTabId:"bg-1"
  const slot = h.wb._automation.getChatSlot("chat_ui_mbg");
  const msgStart1 = h.nativeMessages.length;
  slot.tabsEl.querySelector(`[data-wb-tab="${uiTab1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  const syncBg1 = h.nativeMessages.slice(msgStart1).find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(syncBg1?.slot, "background");
  assert.equal(syncBg1?.displaySlot, "background");
  assert.equal(syncBg1?.tabId, uiTab1.id, "syncBounds must keep frontend tabId to avoid polluting Swift foreground activeBrowserTabId");
  assert.equal(syncBg1?.bgTabId, "bg-1", "syncBounds must explicitly pass bgTabId for bound background tab");
  assert.equal(syncBg1?.url, "https://mbg.test/one");

  const pane1 = h.wb._automation.getBrowserTabPane("chat_ui_mbg", uiTab1.id).paneEl;
  const reloadStart = h.nativeMessages.length;
  pane1.querySelector("[data-wb-nav='reload']").dispatchEvent({ type: "click" });
  pane1.querySelector("[data-wb-browser-inspect]").dispatchEvent({ type: "click" });
  pane1.querySelector("[data-wb-browser-external]").dispatchEvent({ type: "click" });
  const navMsgs = h.nativeMessages.slice(reloadStart);
  assert.equal(navMsgs.some((m) => m.action === "reload" && m.slot === "background" && m.tabId === uiTab1.id && m.bgTabId === "bg-1"), true);
  assert.equal(navMsgs.some((m) => m.action === "setInspectMode" && m.slot === "background" && m.tabId === uiTab1.id && m.bgTabId === "bg-1"), true);
  assert.equal(navMsgs.some((m) => m.action === "openExternal" && m.slot === "background" && m.tabId === uiTab1.id && m.bgTabId === "bg-1"), true);

  // 1d. Because user manually clicked uiTab1 (bg-1) while activeBgTabId was bg-pop-1, bgTabFollowPaused=true locks user on uiTab1;
  //     bg-4 arriving & evicting bg-pop-1 must NEVER hijack uiTab1. Clicking sync button resumes follow to uiTab4, and subsequent bg-5 follows smoothly without stealing external focus!
  assert.equal(cs.browserShared.bgTabFollowPaused, true, "Clicking non-active bg tab must pause auto-follow");
  const externalInput = { id: "chatComposer" };
  h.doc.activeElement = externalInput;
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "uibg_4",
    chatId: "chat_ui_mbg",
    action: "navigate",
    target: "background",
    tabId: "bg-4",
    ok: true,
    url: "https://mbg.test/four",
    title: "Page Four",
    loading: false,
    activeBackgroundTabId: "bg-4",
    evictedTabIds: ["bg-pop-1"],
    backgroundTabs: [
      { tabId: "bg-1", url: "https://mbg.test/one", title: "Page One", loading: false, active: false, updatedAt: 101 },
      { tabId: "bg-2", url: "https://mbg.test/two", title: "Page Two", loading: false, active: false, updatedAt: 102 },
      { tabId: "bg-4", url: "https://mbg.test/four", title: "Page Four", loading: false, active: true, updatedAt: 104 },
    ],
  });
  const uiTab4 = cs.tabs.find((t) => t.kind === "browser" && h.wb._automation.getBrowserTabState("chat_ui_mbg", t.id)?.boundBgTabId === "bg-4");
  assert.ok(uiTab4);
  assert.equal(cs.activeTabId, uiTab1.id, "Manually selected uiTab1 must NEVER be hijacked when bg-4 opens while follow is paused");
  assert.equal(
    cs.tabs.some((t) => t.id === uiTabPop.id),
    false,
    "Evicted bg-pop-1 mapped workbench tab should be automatically removed",
  );
  assert.equal(
    h.apiCalls.some((c) => c.method === "DELETE" && c.url.includes("bg-pop-1")),
    false,
    "Server-initiated eviction must NOT loop back DELETE request",
  );

  // Clicking sync pill resumes follow -> jumps to active bg-4, and next bg-5 smoothly follows without stealing external composer focus
  pane1.querySelector("[data-wb-sync-bg]").dispatchEvent({ type: "click" });
  assert.equal(cs.browserShared.bgTabFollowPaused, false);
  assert.equal(cs.activeTabId, uiTab4.id, "Clicking sync pill should resume follow to active bg-4");

  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "uibg_5",
    chatId: "chat_ui_mbg",
    action: "navigate",
    target: "background",
    tabId: "bg-5",
    ok: true,
    url: "https://mbg.test/five",
    title: "Page Five",
    loading: false,
    activeBackgroundTabId: "bg-5",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://mbg.test/one", title: "Page One", loading: false, active: false, updatedAt: 101 },
      { tabId: "bg-2", url: "https://mbg.test/two", title: "Page Two", loading: false, active: false, updatedAt: 102 },
      { tabId: "bg-4", url: "https://mbg.test/four", title: "Page Four", loading: false, active: false, updatedAt: 104 },
      { tabId: "bg-5", url: "https://mbg.test/five", title: "Page Five", loading: false, active: true, updatedAt: 105 },
    ],
  });
  const uiTab5 = cs.tabs.find((t) => t.kind === "browser" && h.wb._automation.getBrowserTabState("chat_ui_mbg", t.id)?.boundBgTabId === "bg-5");
  assert.ok(uiTab5);
  assert.equal(cs.activeTabId, uiTab5.id, "Active unpaused bg tab should smoothly follow latest active bg-5");
  assert.equal(h.doc.activeElement, externalInput, "Smooth bg tab follow must NEVER steal external composer focus");

  // 1e. User manually closes uiTab2 -> sends closeBackgroundTab(tabId=uiTab2.id, bgTabId="bg-2") & DELETE .../bg-2?skipDispatch=1
  const closeMsgStart = h.nativeMessages.length;
  const closeApiStart = h.apiCalls.length;
  h.wb._automation.closeTab("chat_ui_mbg", uiTab2.id);
  assert.equal(
    h.nativeMessages
      .slice(closeMsgStart)
      .some((m) => m.action === "closeBackgroundTab" && m.chatId === "chat_ui_mbg" && m.tabId === uiTab2.id && m.bgTabId === "bg-2"),
    true,
    "Manual close of mapped bg tab must notify native closeBackgroundTab with frontend tabId & explicit bgTabId",
  );
  assert.equal(
    h.apiCalls.slice(closeApiStart).some((c) => c.method === "DELETE" && c.url.endsWith("/browser/tabs/bg-2?skipDispatch=1")),
    true,
    "Manual close of mapped bg tab must call DELETE /browser/tabs/bg-2?skipDispatch=1",
  );

  // ---- Part 2: Web fallback multi-bgIframe pool keyed by chatId::bgTabId ----
  const hw = createMultiTabWorkbenchHarness({
    native: false,
    activeChatId: "chat_web_mbg",
    chats: [
      {
        id: "chat_web_mbg",
        title: "Web Multi-BG Chat",
        resources: [],
        previewDomain: "web-mbg.dev.example.test",
        previewServers: [
          {
            id: "srv_web_mbg",
            status: "running",
            domain: "web-mbg.dev.example.test",
            url: "https://web-mbg.dev.example.test",
            localUrl: "http://127.0.0.1:45777",
            port: 45777,
          },
        ],
        members: [],
      },
    ],
    onIframeSrcSet(iframe, src) {
      if (src && src !== "about:blank") {
        iframe.contentDocument.title = `Web:${src}`;
        setTimeout(() => iframe.dispatchEvent({ type: "load" }), 5);
      }
    },
  });

  await hw.wb.handleBrowserCommand({
    cmdId: "web_mbg_1",
    chatId: "chat_web_mbg",
    action: "navigate",
    tabId: "bg-1",
    params: { url: "https://web-mbg.dev.example.test/page-1" },
  });
  await hw.wb.handleBrowserCommand({
    cmdId: "web_mbg_2",
    chatId: "chat_web_mbg",
    action: "navigate",
    tabId: "bg-2",
    params: { url: "https://web-mbg.dev.example.test/page-2" },
  });
  assert.equal(hw.wb._automation.getBgIframeCount(), 2, "Web fallback should keep 2 separate bgIframes keyed by chatId::bgTabId");
  const wEntry1 = hw.wb._automation.getBgIframeEntry("chat_web_mbg", "bg-1");
  const wEntry2 = hw.wb._automation.getBgIframeEntry("chat_web_mbg", "bg-2");
  assert.ok(wEntry1 && wEntry2 && wEntry1.iframe !== wEntry2.iframe);
  assert.equal(wEntry1.iframe.getAttribute("data-workbench-bg-tab"), "bg-1");
  assert.equal(wEntry2.iframe.getAttribute("data-workbench-bg-tab"), "bg-2");

  // Close bg-2 via close_tab -> destroys bg-2 iframe while preserving bg-1 iframe!
  await hw.wb.handleBrowserCommand({
    cmdId: "web_mbg_close2",
    chatId: "chat_web_mbg",
    action: "close_tab",
    tabId: "bg-2",
    params: { tabId: "bg-2" },
  });
  assert.equal(hw.wb._automation.getBgIframeCount(), 1);
  assert.equal(hw.wb._automation.getBgIframeEntry("chat_web_mbg", "bg-2"), null);
  assert.ok(hw.wb._automation.getBgIframeEntry("chat_web_mbg", "bg-1"));
});

test("QA P0/P1/P2 regressions (Background Multi-Tab): Swift close_tab nextActive payload, DELETE ?skipDispatch=1, backgroundTabClosed event, explicit bgTabId separation, and opener LRU protection", async () => {
  // ---- P0-1: Swift close_tab returns top-level tabId=nextActive ("bg-1") & result.closedTabId="bg-2" -> MUST close bg-2, keep bg-1 ----
  const nativeCmds = [];
  const webEvents = [];
  const bridge = new BrowserBridge({
    getClientCount: () => 1,
    broadcastSse: (event, payload) => webEvents.push({ event, payload }),
    getNativeClientCount: () => 1,
    broadcastNativeSse: (event, payload) => nativeCmds.push({ event, payload }),
    logger: { log() {}, warn() {}, error() {} },
  });

  const nav1P = bridge.dispatchCommand("chat_p0_close", { action: "navigate", params: { url: "https://p0.test/one" } });
  const nav1Cmd = nativeCmds[nativeCmds.length - 1].payload;
  bridge.resolveCommandResult(nav1Cmd.cmdId, {
    ok: true,
    target: "background",
    tabId: "bg-1",
    result: { url: "https://p0.test/one", title: "One", loading: false },
  });
  await nav1P;

  const nav2P = bridge.dispatchCommand("chat_p0_close", { action: "navigate", params: { url: "https://p0.test/two" } });
  const nav2Cmd = nativeCmds[nativeCmds.length - 1].payload;
  bridge.resolveCommandResult(nav2Cmd.cmdId, {
    ok: true,
    target: "background",
    tabId: "bg-2",
    result: { url: "https://p0.test/two", title: "Two", loading: false },
  });
  await nav2P;

  const webLenBeforeClose = webEvents.length;
  const close2P = bridge.dispatchCommand("chat_p0_close", {
    action: "close_tab",
    tabId: "bg-2",
    params: { tabId: "bg-2" },
  });
  const close2Cmd = nativeCmds[nativeCmds.length - 1].payload;
  assert.equal(close2Cmd.tabId, "bg-2");
  // Simulate exact macOS Swift dispatchCommandResult payload for close_tab:
  // top-level tabId is nextActive ("bg-1"), while result.closedTabId is the closed tab ("bg-2")
  bridge.resolveCommandResult(close2Cmd.cmdId, {
    ok: true,
    target: "background",
    tabId: "bg-1",
    result: {
      closedTabId: "bg-2",
      activeTabId: "bg-1",
      tabId: "bg-1",
      target: "background",
    },
  });
  const close2Res = await close2P;
  assert.equal(close2Res.closed, true);
  assert.equal(close2Res.closedTabId, "bg-2", "Must close target bg-2 instead of nextActive bg-1");
  assert.equal(close2Res.activeBackgroundTabId, "bg-1");
  assert.deepEqual(
    bridge.getBackgroundTabs("chat_p0_close").tabs.map((t) => t.tabId),
    ["bg-1"],
    "Only bg-1 must survive after closing bg-2",
  );
  const close2End = webEvents
    .slice(webLenBeforeClose)
    .find((e) => e.event === "browser_native_activity" && e.payload.phase === "end");
  assert.equal(close2End?.payload?.closedTabId, "bg-2");
  assert.equal(close2End?.payload?.tabId, "bg-2");
  assert.equal(close2End?.payload?.activeBackgroundTabId, "bg-1");
  assert.deepEqual(
    close2End?.payload?.backgroundTabs.map((t) => t.tabId),
    ["bg-1"],
  );

  // ---- P2: ingestTelemetry background popup protects openedFromTabId (opener) during MAX_BACKGROUND_TABS=8 LRU eviction ----
  const popChat = "chat_p2_opener";
  for (let i = 1; i <= MAX_BACKGROUND_TABS; i++) {
    await new Promise((r) => setTimeout(r, 2));
    bridge.ingestTelemetry(popChat, {
      source: "background",
      tabId: `bg-${i}`,
      navState: { url: `https://opener.test/p${i}`, title: `P${i}`, loading: false, makeActive: true },
    });
  }
  assert.equal(bridge.getBackgroundTabs(popChat).tabs.length, 8);
  // bg-1 is the oldest (lowest lastAccessedAt), yet it opens bg-pop-1 with openedFromTabId: "bg-1" -> bg-1 MUST be protected, evicting bg-2!
  const popSummary = bridge.ingestTelemetry(popChat, {
    source: "background",
    tabId: "bg-pop-1",
    navState: {
      url: "https://opener.test/popup",
      title: "Popup",
      loading: false,
      makeActive: true,
      openedFromTabId: "bg-1",
    },
  });
  assert.equal(popSummary.activeBackgroundTabId, "bg-pop-1");
  const popTabIds = popSummary.backgroundTabs.map((t) => t.tabId);
  assert.equal(popTabIds.length, 8);
  assert.equal(popTabIds.includes("bg-1"), true, "Opener tab bg-1 must be protected from LRU eviction");
  assert.equal(popTabIds.includes("bg-pop-1"), true);
  assert.equal(popTabIds.includes("bg-2"), false, "Oldest unprotected tab bg-2 should be evicted instead");

  // ---- P1-2a: Admin Server DELETE /api/chats/:chatId/browser/tabs/:tabId?skipDispatch=1 skips native close_tab and broadcasts activity ----
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-skip-dispatch-"));
  const appDir = path.join(rootDir, "app");
  fs.mkdirSync(appDir, { recursive: true });
  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: { allowAllSessions: true, agent: { cwd: appDir } },
  });
  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;
  let nativeReq = null;
  let webReq = null;
  const nativeEvts = [];
  const webSseEvts = [];
  const openStream = (pathname, arr) =>
    new Promise((resolve, reject) => {
      const req = http.get(`${base}${pathname}`, (res) => {
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let sep;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            let eventName = "message";
            const dataLines = [];
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length) {
              try {
                arr.push({ event: eventName, data: JSON.parse(dataLines.join("\n")) });
              } catch {}
            }
          }
        });
        resolve(req);
      });
      req.on("error", reject);
    });

  try {
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "SkipDispatch E2E", defaultCwd: appDir }),
      })
    ).json();
    const chatId = createRes.chat.id;

    nativeReq = await openStream("/api/native-browser/events", nativeEvts);
    webReq = await openStream("/api/events", webSseEvts);
    await waitForCondition(() => nativeEvts.some((e) => e.event === "ready"));
    await waitForCondition(() => webSseEvts.some((e) => e.event === "status"));

    // Seed bg-1 & bg-2 via direct telemetry
    await fetch(`${base}/api/chats/${chatId}/browser/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "background",
        tabId: "bg-1",
        navState: { url: "https://sd.test/1", title: "SD 1", loading: false, makeActive: true },
      }),
    });
    await fetch(`${base}/api/chats/${chatId}/browser/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "background",
        tabId: "bg-2",
        navState: { url: "https://sd.test/2", title: "SD 2", loading: false, makeActive: true },
      }),
    });

    const nativeCmdCountBefore = nativeEvts.filter((e) => e.event === "browser_cmd").length;
    const delRes = await (
      await fetch(`${base}/api/chats/${chatId}/browser/tabs/bg-2?skipDispatch=1`, { method: "DELETE" })
    ).json();
    assert.equal(delRes.ok, true);
    assert.equal(delRes.closed, true);
    assert.equal(delRes.closedTabId, "bg-2");
    assert.equal(delRes.activeBackgroundTabId, "bg-1");
    assert.deepEqual(
      delRes.tabs.map((t) => t.tabId),
      ["bg-1"],
    );
    assert.equal(
      nativeEvts.filter((e) => e.event === "browser_cmd").length,
      nativeCmdCountBefore,
      "DELETE ?skipDispatch=1 must NOT dispatch close_tab back to native SSE",
    );
    await waitForCondition(() =>
      webSseEvts.some(
        (e) =>
          e.event === "browser_native_activity" &&
          e.data?.phase === "end" &&
          e.data?.closedTabId === "bg-2" &&
          e.data?.activeBackgroundTabId === "bg-1",
      ),
    );
  } finally {
    nativeReq?.destroy?.();
    webReq?.destroy?.();
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  // ---- P1-2b & P1-3: workbench.js backgroundTabClosed handling & explicit bgTabId (bound & unbound) without clobbering tabId ----
  const h = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_p1_bg_proto",
    chats: [
      { id: "chat_p1_bg_proto", title: "BG Protocol Chat", resources: [], previewServers: [], members: [] },
    ],
  });
  const cs = h.wb._automation.getOrCreateChatState("chat_p1_bg_proto");

  // 1. Unbound legacy background tab (boundBgTabId === ""): syncBounds & toolbar actions keep frontend tabId & pass explicit bgTabId:""
  h.wb.openTab("chat_p1_bg_proto", { kind: "browser", title: "浏览器" });
  const legacyUiTab = cs.tabs.find((t) => t.kind === "browser");
  const legacyBt = h.wb._automation.getBrowserTabState("chat_p1_bg_proto", legacyUiTab.id);
  cs.browserShared.bgUrl = "https://legacy-bg.test/";
  cs.browserShared.bgTitle = "Legacy BG";
  legacyBt.viewingBackground = true;
  assert.equal(legacyBt.boundBgTabId, "");

  const unboundMsgStart = h.nativeMessages.length;
  h.wb.syncNativeBrowserBounds({ force: true });
  const unboundSync = h.nativeMessages.slice(unboundMsgStart).find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(unboundSync?.displaySlot, "background");
  assert.equal(unboundSync?.tabId, legacyUiTab.id, "Unbound bg syncBounds must preserve frontend tabId");
  assert.equal(unboundSync?.bgTabId, "", "Unbound bg syncBounds must explicitly pass empty bgTabId");

  const unboundPane = h.wb._automation.getBrowserTabPane("chat_p1_bg_proto", legacyUiTab.id).paneEl;
  const unboundToolStart = h.nativeMessages.length;
  unboundPane.querySelector("[data-wb-nav='reload']").dispatchEvent({ type: "click" });
  const unboundReload = h.nativeMessages.slice(unboundToolStart).find((m) => m.action === "reload");
  assert.equal(unboundReload?.slot, "background");
  assert.equal(unboundReload?.tabId, legacyUiTab.id);
  assert.equal(unboundReload?.bgTabId, "");

  // 2. Bound multi-bg tabs bg-1 & bg-2 -> address bar navigate & captureSnapshot keep frontend tabId and pass explicit bgTabId
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1_bind_1",
    chatId: "chat_p1_bg_proto",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    ok: true,
    url: "https://proto.test/1",
    title: "Proto 1",
    loading: false,
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://proto.test/1", title: "Proto 1", loading: false, active: true, updatedAt: 201 }],
  });
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1_bind_2",
    chatId: "chat_p1_bg_proto",
    action: "navigate",
    target: "background",
    tabId: "bg-2",
    ok: true,
    url: "https://proto.test/2",
    title: "Proto 2",
    loading: false,
    activeBackgroundTabId: "bg-2",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://proto.test/1", title: "Proto 1", loading: false, active: false, updatedAt: 201 },
      { tabId: "bg-2", url: "https://proto.test/2", title: "Proto 2", loading: false, active: true, updatedAt: 202 },
    ],
  });
  const bgUiTab2 = cs.tabs.find(
    (t) => t.kind === "browser" && h.wb._automation.getBrowserTabState("chat_p1_bg_proto", t.id)?.boundBgTabId === "bg-2",
  );
  assert.ok(bgUiTab2);
  const bgPane2 = h.wb._automation.getBrowserTabPane("chat_p1_bg_proto", bgUiTab2.id).paneEl;
  const urlInput2 = bgPane2.querySelector("[data-wb-browser-url]");
  const navStart = h.nativeMessages.length;
  urlInput2.value = "https://proto.test/2-edited";
  urlInput2.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  const navMsg2 = h.nativeMessages.slice(navStart).find((m) => m.action === "navigate");
  assert.equal(navMsg2?.slot, "background");
  assert.equal(navMsg2?.tabId, bgUiTab2.id, "Bound bg address-bar navigate must preserve frontend tabId");
  assert.equal(navMsg2?.bgTabId, "bg-2", "Bound bg address-bar navigate must pass explicit bgTabId");

  // 3. handleNativeBrowserEvent(type: "backgroundTabClosed") removes bg-2 mapped tab & syncs activeBgTabId="bg-1" without looping DELETE
  const apiLenBeforeBgClosed = h.apiCalls.length;
  h.win.__workbenchNativeBrowserEvent({
    type: "backgroundTabClosed",
    chatId: "chat_p1_bg_proto",
    tabId: "bg-2",
    activeTabId: "bg-1",
    source: "background",
  });
  assert.equal(
    cs.tabs.some((t) => t.id === bgUiTab2.id),
    false,
    "backgroundTabClosed must remove mapped workbench tab for bg-2",
  );
  assert.equal(cs.browserShared.activeBgTabId, "bg-1");
  assert.equal(cs.browserShared.bgUrl, "https://proto.test/1");
  assert.equal(
    h.apiCalls.slice(apiLenBeforeBgClosed).some((c) => c.method === "DELETE"),
    false,
    "backgroundTabClosed from native must NOT fire redundant DELETE request",
  );
});

test("BrowserBridge silent: true emits zero browser_native_activity across all lifecycles, propagates silent to Web channel, and preserves lastAccessedAt / updatedAt / LRU", async () => {
  const nativeCmds = [];
  const webEvents = [];
  const bridgeEvents = [];
  let nativeClients = 1;
  const bridge = new BrowserBridge({
    getClientCount: () => 1,
    broadcastSse: (event, payload) => webEvents.push({ event, payload }),
    getNativeClientCount: () => nativeClients,
    broadcastNativeSse: (event, payload) => nativeCmds.push({ event, payload }),
    onEvent: (type, payload) => bridgeEvents.push({ type, payload }),
    defaultTimeoutMs: 120,
    logger: { log() {}, warn() {}, error() {} },
  });

  const cid = "chat_silent_probe";
  // Seed MAX_BACKGROUND_TABS tabs (bg-1 oldest ... bg-8 newest) to also verify LRU non-interference
  for (let i = 1; i <= MAX_BACKGROUND_TABS; i++) {
    await new Promise((r) => setTimeout(r, 3));
    bridge.ingestTelemetry(cid, {
      source: "background",
      tabId: `bg-${i}`,
      navState: { url: `https://silent.test/p${i}`, title: `Page ${i}`, loading: false, makeActive: true },
    });
  }

  const beforeTabs = bridge.getBackgroundTabs(cid).tabs;
  const beforeBg1 = beforeTabs.find((t) => t.tabId === "bg-1");
  const beforeUpdatedAt = bridge.getSummary(cid).updatedAt;
  assert.ok(beforeBg1 && beforeBg1.lastAccessedAt > 0);
  assert.ok(beforeUpdatedAt > 0);

  await new Promise((r) => setTimeout(r, 15));
  const activityCountBefore = () => webEvents.filter((e) => e.event === "browser_native_activity").length;
  const startActivityCount = activityCountBefore();

  // 1. Silent probe via top-level silent: true (ok path with nav-like fields returned)
  const pOk = bridge.dispatchCommand(cid, {
    action: "eval",
    params: { expression: "({ url: location.href, title: document.title })" },
    target: "background",
    tabId: "bg-1",
    silent: true,
  });
  const cmdOk = nativeCmds[nativeCmds.length - 1].payload;
  assert.equal(cmdOk.silent, true);
  assert.equal(activityCountBefore(), startActivityCount, "silent start must NOT emit browser_native_activity");
  bridge.resolveCommandResult(cmdOk.cmdId, {
    ok: true,
    target: "background",
    tabId: "bg-1",
    result: { url: "https://silent.test/p1", title: "Page 1", readyState: "complete" },
  });
  const resOk = await pOk;
  assert.equal(resOk.readyState, "complete");
  assert.equal(activityCountBefore(), startActivityCount, "silent resolve(ok) must NOT emit browser_native_activity");

  // 2. Silent probe via params.silent: true compatibility (primitive result path)
  const pParamSilent = bridge.dispatchCommand(cid, {
    action: "eval",
    params: { expression: "1 + 1", silent: true },
    target: "background",
    tabId: "bg-1",
  });
  const cmdParamSilent = nativeCmds[nativeCmds.length - 1].payload;
  assert.equal(cmdParamSilent.silent, true);
  bridge.resolveCommandResult(cmdParamSilent.cmdId, { ok: true, result: 2 });
  assert.equal(await pParamSilent, 2);
  assert.equal(activityCountBefore(), startActivityCount, "params.silent: true must NOT emit browser_native_activity");

  // Verify bg-1 lastAccessedAt and bucket.updatedAt were NOT refreshed by silent probes
  const afterSilentBg1 = bridge.getBackgroundTabs(cid).tabs.find((t) => t.tabId === "bg-1");
  assert.equal(afterSilentBg1.lastAccessedAt, beforeBg1.lastAccessedAt, "silent probe must NOT refresh tab lastAccessedAt");
  assert.equal(bridge.getSummary(cid).updatedAt, beforeUpdatedAt, "silent probe must NOT refresh bucket.updatedAt");

  // 3. Verify LRU eviction still evicts bg-1 (oldest), proving silent probes didn't perturb LRU order
  const pNewNav = bridge.dispatchCommand(cid, {
    action: "navigate",
    params: { url: "https://silent.test/p9" },
    target: "background",
  });
  const cmdNav = nativeCmds[nativeCmds.length - 1].payload;
  assert.deepEqual(cmdNav.evictedTabIds, ["bg-1"], "bg-1 must still be evicted as LRU oldest after silent probes");
  bridge.resolveCommandResult(cmdNav.cmdId, { ok: true, result: { url: "https://silent.test/p9", title: "Page 9" } });
  await pNewNav;

  const activityAfterNonSilent = activityCountBefore();
  assert.ok(activityAfterNonSilent > startActivityCount, "non-silent navigate should still emit native activity");

  // 4. Silent error path: zero native activity & no tab.error pollution
  const pErr = bridge.dispatchCommand(cid, {
    action: "eval",
    params: { expression: "boom()" },
    target: "background",
    tabId: "bg-2",
    silent: true,
  });
  const cmdErr = nativeCmds[nativeCmds.length - 1].payload;
  bridge.resolveCommandResult(cmdErr.cmdId, { ok: false, error: "transient navigation error" });
  await assert.rejects(() => pErr, /transient navigation error/);
  assert.equal(activityCountBefore(), activityAfterNonSilent, "silent error must NOT emit browser_native_activity");
  assert.equal(bridge.getBackgroundTabs(cid).tabs.find((t) => t.tabId === "bg-2")?.error, "");

  // 5. Silent timeout path: zero native activity & no tab.error pollution
  const pTimeout = bridge.dispatchCommand(cid, {
    action: "eval",
    params: { expression: "slow()" },
    target: "background",
    tabId: "bg-2",
    timeoutMs: 100,
    silent: true,
  });
  await assert.rejects(() => pTimeout, (err) => err.statusCode === 504);
  assert.equal(activityCountBefore(), activityAfterNonSilent, "silent timeout must NOT emit browser_native_activity");
  assert.equal(bridge.getBackgroundTabs(cid).tabs.find((t) => t.tabId === "bg-2")?.error, "");

  // 6. Silent clearChat path: zero native activity
  const pClear = bridge.dispatchCommand("chat_silent_clear", {
    action: "eval",
    params: { expression: "1" },
    timeoutMs: 5000,
    silent: true,
  });
  bridge.clearChat("chat_silent_clear");
  await assert.rejects(() => pClear, (err) => err.statusCode === 410);
  assert.equal(activityCountBefore(), activityAfterNonSilent, "silent clearChat must NOT emit browser_native_activity");

  // 7. Web channel propagates silent: true on cmdPayload, omits silent on normal commands
  nativeClients = 0;
  const webCmdStart = webEvents.length;
  const pWebSilent = bridge.dispatchCommand("chat_web_silent", {
    action: "eval",
    params: { expression: "document.title" },
    silent: true,
  });
  const webSilentEv = webEvents.slice(webCmdStart).find((e) => e.event === "browser_cmd");
  assert.equal(webSilentEv?.payload?.silent, true, "Web channel cmdPayload must carry silent: true");
  bridge.resolveCommandResult(webSilentEv.payload.cmdId, { ok: true, result: "Title" });
  assert.equal(await pWebSilent, "Title");

  const webNormalStart = webEvents.length;
  const pWebNormal = bridge.dispatchCommand("chat_web_silent", {
    action: "state",
  });
  const webNormalEv = webEvents.slice(webNormalStart).find((e) => e.event === "browser_cmd");
  assert.equal("silent" in (webNormalEv?.payload || {}), false, "Non-silent Web cmdPayload should not carry silent flag");
  bridge.resolveCommandResult(webNormalEv.payload.cmdId, { ok: true, result: { url: "https://web.test" } });
  await pWebNormal;

  // 8. Silent close() path on native channel: zero native activity
  nativeClients = 1;
  const pClose = bridge.dispatchCommand("chat_silent_close", {
    action: "eval",
    params: { expression: "1" },
    timeoutMs: 5000,
    silent: true,
  });
  bridge.close();
  await assert.rejects(() => pClose, (err) => err.statusCode === 503);
  assert.equal(activityCountBefore(), activityAfterNonSilent, "silent close() must NOT emit browser_native_activity");
});

test("BrowserBridge emits browser_command on dispatch and browser_tab_closed only when tab is actually closed", async () => {
  const nativeCmds = [];
  const emitted = [];
  let nativeClients = 1;
  let webClients = 1;
  const bridge = new BrowserBridge({
    getClientCount: () => webClients,
    broadcastSse: () => {},
    getNativeClientCount: () => nativeClients,
    broadcastNativeSse: (event, payload) => nativeCmds.push({ event, payload }),
    onEvent: (type, payload) => emitted.push({ type, payload }),
    logger: { log() {}, warn() {}, error() {} },
  });

  bridge.ingestTelemetry("chat_ev", {
    source: "background",
    tabId: "bg-1",
    navState: { url: "https://ev.test/1", title: "Ev 1", loading: false, makeActive: true },
  });
  bridge.ingestTelemetry("chat_ev", {
    source: "background",
    tabId: "bg-2",
    navState: { url: "https://ev.test/2", title: "Ev 2", loading: false, makeActive: true },
  });

  // 1. Non-silent background command emits browser_command with silent: false
  const pClick = bridge.dispatchCommand("chat_ev", {
    action: "click",
    params: { selector: "#go" },
    target: "background",
    tabId: "bg-2",
  });
  const cmdEvents1 = emitted.filter((e) => e.type === "browser_command");
  assert.equal(cmdEvents1.length, 1);
  assert.deepEqual(cmdEvents1[0].payload, {
    chatId: "chat_ev",
    action: "click",
    target: "background",
    tabId: "bg-2",
    silent: false,
  });
  bridge.resolveCommandResult(nativeCmds[nativeCmds.length - 1].payload.cmdId, { ok: true, result: { clicked: true } });
  await pClick;

  // 2. Silent foreground probe emits browser_command with silent: true
  const pProbe = bridge.dispatchCommand("chat_ev", {
    action: "eval",
    params: { expression: "location.href", silent: true },
    target: "foreground",
  });
  const cmdEvents2 = emitted.filter((e) => e.type === "browser_command");
  assert.equal(cmdEvents2.length, 2);
  assert.deepEqual(cmdEvents2[1].payload, {
    chatId: "chat_ev",
    action: "eval",
    target: "foreground",
    tabId: "",
    silent: true,
  });
  bridge.resolveCommandResult(nativeCmds[nativeCmds.length - 1].payload.cmdId, { ok: true, result: "https://fg.test" });
  await pProbe;

  // 3. No connected client (503) must NOT emit browser_command
  nativeClients = 0;
  webClients = 0;
  await assert.rejects(
    () => bridge.dispatchCommand("chat_ev", { action: "state" }),
    (err) => err.statusCode === 503,
  );
  assert.equal(emitted.filter((e) => e.type === "browser_command").length, 2);

  // 4. closeBackgroundTabRecord emits browser_tab_closed only when closed: true
  const missClose = bridge.closeBackgroundTabRecord("chat_ev", "bg-missing");
  assert.equal(missClose.closed, false);
  assert.equal(emitted.filter((e) => e.type === "browser_tab_closed").length, 0);

  const hitClose = bridge.closeBackgroundTabRecord("chat_ev", "bg-2");
  assert.equal(hitClose.closed, true);
  const closedEvents1 = emitted.filter((e) => e.type === "browser_tab_closed");
  assert.equal(closedEvents1.length, 1);
  assert.deepEqual(closedEvents1[0].payload, { chatId: "chat_ev", tabId: "bg-2" });

  // Closing the same tab again is a no-op and emits nothing
  const dupClose = bridge.closeBackgroundTabRecord("chat_ev", "bg-2");
  assert.equal(dupClose.closed, false);
  assert.equal(emitted.filter((e) => e.type === "browser_tab_closed").length, 1);

  // 5. close_tab command emits browser_command on dispatch and browser_tab_closed on resolve
  nativeClients = 1;
  const pCloseTab = bridge.dispatchCommand("chat_ev", { action: "close_tab", tabId: "bg-1" });
  const closeCmdEv = emitted.filter((e) => e.type === "browser_command").at(-1);
  assert.deepEqual(closeCmdEv.payload, {
    chatId: "chat_ev",
    action: "close_tab",
    target: "background",
    tabId: "bg-1",
    silent: false,
  });
  bridge.resolveCommandResult(nativeCmds[nativeCmds.length - 1].payload.cmdId, {
    ok: true,
    result: { closedTabId: "bg-1" },
  });
  await pCloseTab;
  const closedEvents2 = emitted.filter((e) => e.type === "browser_tab_closed");
  assert.equal(closedEvents2.length, 2);
  assert.deepEqual(closedEvents2[1].payload, { chatId: "chat_ev", tabId: "bg-1" });

  bridge.close();
});

test("parseBrowserCtlArgs & runBrowserCtl support watch / watches / unwatch, MEMBER_ID env fallback, repeated/comma conditions, and validation", async () => {
  const env = {
    WORKBENCH_BRIDGE_URL: "http://127.0.0.1:19999/",
    WORKBENCH_CHAT_ID: "chat_watch_1",
    WORKBENCH_MEMBER_ID: "mem_env_1",
  };

  // Help text documents watch / watches / unwatch
  const helpRes = parseBrowserCtlArgs(["--help"], env);
  assert.equal(helpRes.help, true);
  assert.match(helpRes.usage, /\bwatches\b/);
  assert.match(helpRes.usage, /\bwatch\b/);
  assert.match(helpRes.usage, /\bunwatch\b/);

  // 1. watches -> GET /api/chats/:chatId/browser/watches
  const listReq = parseBrowserCtlArgs(["watches"], env);
  assert.equal(listReq.command, "watches");
  assert.equal(listReq.method, "GET");
  assert.equal(listReq.url, "http://127.0.0.1:19999/api/chats/chat_watch_1/browser/watches");
  assert.equal(listReq.body, null);

  // 2. watch full feature set: repeated & comma conditions, regex braces, CSS :is(), JS commas, boolean flags, target/tab
  const fullWatch = parseBrowserCtlArgs(
    [
      "--target",
      "background",
      "--tab",
      "bg-2",
      "watch",
      "--reason",
      "需要扫码登录",
      "--resume",
      "登录成功后继续验证首页",
      "--selector",
      "button:is(.ok, .save)",
      "--selector",
      ".user-avatar, .nav-profile",
      "--selector-gone",
      ".qr-modal, .login-box",
      "--text",
      "已登录",
      "--text",
      "欢迎回来,工作台",
      "--text-gone",
      "请扫码,登录超时",
      "--url-changed",
      "--url-contains",
      "/dashboard,/home",
      "--url-not-contains",
      "/login,/sso",
      "--url-matches",
      "^https://app\\.test/orders/[0-9]{1,4}$",
      "--title-changed",
      "--title-contains",
      "控制台,首页",
      "--js",
      "document.querySelectorAll('.a, .b').length > 0",
      "--match-mode",
      "all",
      "--poll",
      "1500",
      "--timeout",
      "120000",
      "--no-bring-to-front",
    ],
    env,
  );
  assert.equal(fullWatch.command, "watch");
  assert.equal(fullWatch.method, "POST");
  assert.equal(fullWatch.url, "http://127.0.0.1:19999/api/chats/chat_watch_1/browser/watches");
  assert.deepEqual(fullWatch.body, {
    memberId: "mem_env_1",
    reason: "需要扫码登录",
    resumePrompt: "登录成功后继续验证首页",
    until: {
      selector: ["button:is(.ok, .save)", ".user-avatar", ".nav-profile"],
      selectorGone: [".qr-modal", ".login-box"],
      text: ["已登录", "欢迎回来", "工作台"],
      textGone: ["请扫码", "登录超时"],
      urlChanged: true,
      urlContains: ["/dashboard", "/home"],
      urlNotContains: ["/login", "/sso"],
      urlMatches: "^https://app\\.test/orders/[0-9]{1,4}$",
      titleChanged: true,
      titleContains: ["控制台", "首页"],
      js: "document.querySelectorAll('.a, .b').length > 0",
    },
    matchMode: "all",
    pollIntervalMs: 1500,
    timeoutMs: 120000,
    bringToFront: false,
    target: "background",
    tabId: "bg-2",
  });

  // 3. Default bringToFront: true, default urlChanged when no explicit condition flag, --member override, and generic *_MEMBER_ID fallback
  const defaultWatch = parseBrowserCtlArgs(["watch", "--reason", "请完成认证"], {
    CUSTOM_BRIDGE_URL: "http://127.0.0.1:18888",
    CUSTOM_CHAT_ID: "chat_custom",
    CUSTOM_APP_MEMBER_ID: "mem_generic_2",
  });
  assert.equal(defaultWatch.url, "http://127.0.0.1:18888/api/chats/chat_custom/browser/watches");
  assert.deepEqual(defaultWatch.body, {
    memberId: "mem_generic_2",
    reason: "请完成认证",
    until: { urlChanged: true },
    bringToFront: true,
  });

  const overrideMemberWatch = parseBrowserCtlArgs(
    ["watch", "--member", "mem_explicit", "--url-matches", "^/home", "--url-matches", "^/dash", "--js", "window.a", "--js", "window.b", "--match-mode", "all"],
    env,
  );
  assert.equal(overrideMemberWatch.body.memberId, "mem_explicit");
  assert.equal(overrideMemberWatch.body.until.urlMatches, "(?:^/home)|(?:^/dash)");
  assert.equal(overrideMemberWatch.body.until.js, "Boolean((window.a)) && Boolean((window.b))");

  // 4. Existing single-value flags stay 100% backwards-compatible (last value wins, scalar string)
  const clickCompat = parseBrowserCtlArgs(["click", "--selector", "#first", "--selector", "#second"], env);
  assert.deepEqual(clickCompat.body, { action: "click", params: { selector: "#second" } });
  const typeCompat = parseBrowserCtlArgs(["type", "--selector", "#in", "--text", "hello, world"], env);
  assert.deepEqual(typeCompat.body, {
    action: "type",
    params: { selector: "#in", text: "hello, world", clear: false, pressEnter: false },
  });

  // 5. unwatch variants (P2-1: default scoped to WORKBENCH_MEMBER_ID / --member-id; --all clears whole chat)
  const unwatchOne = parseBrowserCtlArgs(["unwatch", "bwatch_123"], env);
  assert.equal(unwatchOne.command, "unwatch");
  assert.equal(unwatchOne.method, "DELETE");
  assert.equal(unwatchOne.url, "http://127.0.0.1:19999/api/chats/chat_watch_1/browser/watches/bwatch_123");
  assert.equal(unwatchOne.body, null);

  const unwatchEncoded = parseBrowserCtlArgs(["unwatch", "w/1 2"], env);
  assert.equal(unwatchEncoded.url, "http://127.0.0.1:19999/api/chats/chat_watch_1/browser/watches/w%2F1%202");

  const unwatchAllFlag = parseBrowserCtlArgs(["unwatch", "--all"], env);
  assert.equal(unwatchAllFlag.method, "DELETE");
  assert.equal(
    unwatchAllFlag.url,
    "http://127.0.0.1:19999/api/chats/chat_watch_1/browser/watches",
    "unwatch --all must clear whole chat even when WORKBENCH_MEMBER_ID is set",
  );

  const unwatchDefaultMember = parseBrowserCtlArgs(["unwatch"], env);
  assert.equal(unwatchDefaultMember.method, "DELETE");
  assert.equal(
    unwatchDefaultMember.url,
    "http://127.0.0.1:19999/api/chats/chat_watch_1/browser/watches?memberId=mem_env_1",
    "unwatch without watchId or --all must scope to WORKBENCH_MEMBER_ID",
  );

  const unwatchExplicitMemberId = parseBrowserCtlArgs(["unwatch", "--member-id", "mem/other 2"], env);
  assert.equal(
    unwatchExplicitMemberId.url,
    "http://127.0.0.1:19999/api/chats/chat_watch_1/browser/watches?memberId=mem%2Fother%202",
  );

  const unwatchExplicitMember = parseBrowserCtlArgs(["unwatch", "--member", "mem_short"], env);
  assert.equal(
    unwatchExplicitMember.url,
    "http://127.0.0.1:19999/api/chats/chat_watch_1/browser/watches?memberId=mem_short",
  );

  const unwatchNoMemberEnv = parseBrowserCtlArgs(["unwatch"], {
    WORKBENCH_BRIDGE_URL: "http://127.0.0.1:19999/",
    WORKBENCH_CHAT_ID: "chat_watch_1",
  });
  assert.equal(
    unwatchNoMemberEnv.url,
    "http://127.0.0.1:19999/api/chats/chat_watch_1/browser/watches",
    "unwatch without watchId and without memberId falls back to chat-level DELETE",
  );

  // 6. Boundary validation errors
  assert.throws(() => parseBrowserCtlArgs(["watch", "--url-changed", "--match-mode", "xor"], env), /Invalid --match-mode/);
  assert.throws(() => parseBrowserCtlArgs(["watch", "--url-changed", "--match-mode"], env), /Invalid --match-mode/);
  assert.throws(() => parseBrowserCtlArgs(["watch", "--url-changed", "--poll", "abc"], env), /Invalid numeric value for --poll/);
  assert.throws(() => parseBrowserCtlArgs(["watch", "--url-changed", "--poll", "0"], env), /Invalid --poll/);
  assert.throws(() => parseBrowserCtlArgs(["watch", "--url-changed", "--poll", "-50"], env), /Invalid --poll/);
  assert.throws(() => parseBrowserCtlArgs(["watch", "--url-changed", "--timeout", "nan"], env), /Invalid numeric value for --timeout/);
  assert.throws(() => parseBrowserCtlArgs(["watch", "--url-changed", "--timeout", "0"], env), /Invalid --timeout/);
  assert.throws(() => parseBrowserCtlArgs(["watch", "--url-matches", "[unclosed"], env), /Invalid regex for --url-matches/);
  assert.throws(() => parseBrowserCtlArgs(["watch", "--selector"], env), /Missing value for --selector/);
  assert.throws(() => parseBrowserCtlArgs(["watch", "--text", ""], env), /Missing value for --text/);
  assert.throws(() => parseBrowserCtlArgs(["watch", "--target", "side", "--url-changed"], env), /Invalid --target/);
  assert.throws(() => parseBrowserCtlArgs(["unwatch", "bwatch_1", "--all"], env), /cannot combine watchId with --all/);
  assert.throws(() => parseBrowserCtlArgs(["unwatch", "--member-id", "mem_1", "--all"], env), /cannot combine --member\/--member-id with --all/);

  // 7. End-to-end HTTP roundtrip via runBrowserCtl & CLI subprocess
  const received = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk.toString("utf8");
    const body = raw ? JSON.parse(raw) : null;
    received.push({ method: req.method, url: req.url, body });
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "POST") {
      res.end(JSON.stringify({ ok: true, watch: { id: "bwatch_e2e_1", ...body } }));
      return;
    }
    if (req.method === "GET") {
      res.end(JSON.stringify({ ok: true, watches: [{ id: "bwatch_e2e_1" }] }));
      return;
    }
    res.end(JSON.stringify({ ok: true, cancelled: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const cliEnv = {
    WORKBENCH_BRIDGE_URL: baseUrl,
    WORKBENCH_CHAT_ID: "chat_watch_e2e",
    WORKBENCH_MEMBER_ID: "mem_e2e_1",
  };
  try {
    const createRes = await runBrowserCtl(
      ["watch", "--reason", "登录", "--text", "已登录", "--text", "欢迎", "--no-bring-to-front"],
      { env: cliEnv },
    );
    assert.equal(createRes.ok, true);
    assert.equal(createRes.watch.memberId, "mem_e2e_1");
    assert.deepEqual(createRes.watch.until.text, ["已登录", "欢迎"]);
    assert.equal(createRes.watch.bringToFront, false);

    const listJson = await runBrowserCtl(["watches"], { env: cliEnv });
    assert.equal(listJson.ok, true);
    assert.equal(listJson.watches.length, 1);

    const subDelOne = await runCliSubprocess(["unwatch", "bwatch_e2e_1"], cliEnv);
    assert.equal(subDelOne.code, 0);
    assert.equal(JSON.parse(subDelOne.stdout).ok, true);

    const subDelMember = await runCliSubprocess(["unwatch"], cliEnv);
    assert.equal(subDelMember.code, 0);
    assert.equal(JSON.parse(subDelMember.stdout).ok, true);

    const subDelAll = await runCliSubprocess(["unwatch", "--all"], cliEnv);
    assert.equal(subDelAll.code, 0);
    assert.equal(JSON.parse(subDelAll.stdout).ok, true);

    assert.deepEqual(
      received.map((r) => `${r.method} ${r.url}`),
      [
        "POST /api/chats/chat_watch_e2e/browser/watches",
        "GET /api/chats/chat_watch_e2e/browser/watches",
        "DELETE /api/chats/chat_watch_e2e/browser/watches/bwatch_e2e_1",
        "DELETE /api/chats/chat_watch_e2e/browser/watches?memberId=mem_e2e_1",
        "DELETE /api/chats/chat_watch_e2e/browser/watches",
      ],
    );
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }
});

test("macos/main.swift silent probe contract: parses & forwards silent, skips power assertion/slot creation/reload/clearUserInteraction", () => {
  const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");

  const extractBlock = (startMarker, endMarker) => {
    const s = swiftSrc.indexOf(startMarker);
    assert.ok(s >= 0, `Marker not found in macos/main.swift: ${startMarker}`);
    const e = swiftSrc.indexOf(endMarker, s + startMarker.length);
    assert.ok(e > s, `End marker not found after ${startMarker}: ${endMarker}`);
    return swiftSrc.slice(s, e);
  };

  // 1. handleNativeSSEEvent parses silent from dict/params and passes silent: silent to executeAgentCommand
  const sseBlock = extractBlock("private func handleNativeSSEEvent(", "private func postDirectJSON(");
  assert.match(
    sseBlock,
    /let\s+silent\s*=\s*boolValue\(dict\["silent"\]\)\s*\|\|\s*boolValue\(params\["silent"\]\)/,
    "handleNativeSSEEvent must parse silent from dict or params",
  );
  assert.match(sseBlock, /executeAgentCommand\([\s\S]*?silent:\s*silent/, "handleNativeSSEEvent must forward silent to executeAgentCommand");

  // 2. execCommand bridge path parses silent from dict/params and passes silent: silent to executeAgentCommand
  const execCmdBlock = extractBlock('case "execCommand":', "default:");
  assert.match(
    execCmdBlock,
    /let\s+silent\s*=\s*boolValue\(dict\["silent"\]\)\s*\|\|\s*boolValue\(params\["silent"\]\)/,
    "execCommand must parse silent from dict or params",
  );
  assert.match(execCmdBlock, /executeAgentCommand\([\s\S]*?silent:\s*silent/, "execCommand must forward silent to executeAgentCommand");

  // 3. executeAgentCommand guards power assertion, ghost slot creation, and termination reload when silent == true
  const execAgentBlock = extractBlock("private func executeAgentCommand(", "private func performAgentCommand(");
  assert.match(execAgentBlock, /silent:\s*Bool\s*=\s*false/, "executeAgentCommand must accept silent: Bool = false");
  assert.match(
    execAgentBlock,
    /if\s+!silent\s*\{\s*beginActiveNativeBrowserCommand\(cmdId:\s*cmdId\)\s*\}/,
    "executeAgentCommand must skip beginActiveNativeBrowserCommand when silent == true",
  );
  assert.match(
    execAgentBlock,
    /if\s+silent\s*\{\s*slotOpt\s*=\s*existingSlot\(chatId:\s*normChat,\s*tabId:\s*resolvedTargetTabId,\s*source:\s*target\)\s*\}/,
    "executeAgentCommand must use existingSlot without creating ghost WKWebView when silent == true",
  );
  assert.match(
    execAgentBlock,
    /error:\s*silent\s*\?\s*"目标浏览器标签页未打开"/,
    "executeAgentCommand must return clear error when silent target slot is not open",
  );
  assert.match(
    execAgentBlock,
    /if\s+silent\s*&&\s*\(slot\.isRecoveringAfterTermination\s*\|\|\s*slot\.needsReloadAfterTermination\)/,
    "executeAgentCommand must NOT trigger termination auto-reload when silent == true",
  );
  const performCalls = execAgentBlock.match(/performAgentCommand\([\s\S]*?\)/g) || [];
  assert.ok(performCalls.length >= 3, "executeAgentCommand should forward silent on all performAgentCommand call sites");
  for (const call of performCalls) {
    assert.match(call, /silent:\s*silent/, `performAgentCommand call must forward silent: ${call}`);
  }

  // 4. performAgentCommand skips activeAutomationCommandIds insertion and clearUserInteraction when silent == true
  const performBlock = extractBlock("private func performAgentCommand(", "private func executeEvalCommand(");
  assert.match(performBlock, /silent:\s*Bool\s*=\s*false/, "performAgentCommand must accept silent: Bool = false");
  assert.match(
    performBlock,
    /if\s+slot\.isBackground\s*&&\s*!silent\s*\{\s*slot\.activeAutomationCommandIds\.insert\(cmdId\)\s*\(bwv as\? BackgroundAutomationWebView\)\?\.clearUserInteraction\(\)\s*\}/,
    "performAgentCommand must NOT insert cmdId or clearUserInteraction on silent probes",
  );

  // 5. finishActiveNativeBrowserCommand is idempotent when beginActiveNativeBrowserCommand was skipped
  const finishBlock = extractBlock("private func finishActiveNativeBrowserCommand(", "private func updateDynamicSleepAssertion(");
  assert.match(
    finishBlock,
    /if\s+activeNativeBrowserCommandIds\.remove\(cmdId\)\s*!=\s*nil\s*\{\s*updateDynamicSleepAssertion\(\)\s*\}/,
    "finishActiveNativeBrowserCommand must only call updateDynamicSleepAssertion when cmdId was tracked",
  );
});

test("Multi-tab switching fix regressions: zero bounce-back on Swift applyBrowserBounds navState, in-place renderTabBar without losing clicks during high-freq bg ops, smooth follow + sync resume, and mixed tab bounds", async () => {
  // ---- 1. Zero background activity: switching bg-2 -> bg-1 while Swift applyBrowserBounds emits navState(bg-1) + echoed telemetry MUST NEVER bounce back to bg-2 ----
  const h1 = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_sw_idle",
    chats: [{ id: "chat_sw_idle", title: "Idle Switch Chat", resources: [], previewServers: [], members: [] }],
    onNativeMessage(msg, win) {
      if (msg.action === "syncBounds" && msg.visible === true && msg.displaySlot === "background" && msg.bgTabId) {
        // Simulate real Swift applyBrowserBounds() immediately emitting navState(for: revealedSlot, force: true)
        win.__workbenchNativeBrowserEvent({
          type: "navState",
          chatId: msg.chatId,
          source: "background",
          tabId: msg.bgTabId,
          url: msg.url,
          title: msg.bgTabId === "bg-1" ? "Idle Page One" : "Idle Page Two",
          loading: false,
          canGoBack: true,
          canGoForward: false,
          error: "",
        });
      }
    },
  });
  const cs1 = h1.wb._automation.getOrCreateChatState("chat_sw_idle");
  h1.wb.openTab("chat_sw_idle", { kind: "browser", title: "浏览器" });

  // Seed bg-1 and bg-2 (activeBgTabId = "bg-2", zero background tasks currently running)
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "idle_nav_1",
    chatId: "chat_sw_idle",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    ok: true,
    url: "https://idle-switch.test/1",
    title: "Idle Page One",
    loading: false,
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://idle-switch.test/1", title: "Idle Page One", loading: false, active: true, updatedAt: 100 }],
  });
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "idle_nav_2",
    chatId: "chat_sw_idle",
    action: "navigate",
    target: "background",
    tabId: "bg-2",
    ok: true,
    url: "https://idle-switch.test/2",
    title: "Idle Page Two",
    loading: false,
    activeBackgroundTabId: "bg-2",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://idle-switch.test/1", title: "Idle Page One", loading: false, active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://idle-switch.test/2", title: "Idle Page Two", loading: false, active: true, updatedAt: 101 },
    ],
  });
  const tabBg1 = cs1.tabs.find((t) => t.kind === "browser" && h1.wb._automation.getBrowserTabState("chat_sw_idle", t.id)?.boundBgTabId === "bg-1");
  const tabBg2 = cs1.tabs.find((t) => t.kind === "browser" && h1.wb._automation.getBrowserTabState("chat_sw_idle", t.id)?.boundBgTabId === "bg-2");
  assert.ok(tabBg1 && tabBg2);
  assert.equal(cs1.activeTabId, tabBg2.id, "Unpaused initial flow should smoothly follow bg-1 -> bg-2");
  assert.equal(cs1.browserShared.bgBusy, false);

  const slot1 = h1.wb._automation.getChatSlot("chat_sw_idle");
  const syncStartToBg1 = h1.nativeMessages.length;
  // Click tabBg1 -> triggers syncBounds(bgTabId:"bg-1") -> Swift callback emits passive navState(bg-1)
  slot1.tabsEl.querySelector(`[data-wb-tab="${tabBg1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 25));

  // Also simulate server echoing browser_telemetry with activeBackgroundTabId="bg-2"
  h1.wb.onBrowserTelemetryEvent({
    chatId: "chat_sw_idle",
    source: "background",
    tabId: "bg-1",
    activeBackgroundTabId: "bg-2",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://idle-switch.test/1", title: "Idle Page One", loading: false, active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://idle-switch.test/2", title: "Idle Page Two", loading: false, active: true, updatedAt: 101 },
    ],
  });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(cs1.activeTabId, tabBg1.id, "Clicking bg-1 while activeBgTabId=bg-2 must NEVER bounce back to bg-2");
  assert.equal(cs1.browserShared.bgTabFollowPaused, true, "Switching away from activeBgTabId must pause auto-follow");
  const visibleSyncsToBg1 = h1.nativeMessages
    .slice(syncStartToBg1)
    .filter((m) => m.action === "syncBounds" && m.visible === true);
  assert.ok(visibleSyncsToBg1.length >= 1, "Switching to bg-1 must emit visible syncBounds");
  const lastSyncBg1 = visibleSyncsToBg1[visibleSyncsToBg1.length - 1];
  assert.equal(lastSyncBg1.displaySlot, "background");
  assert.equal(lastSyncBg1.tabId, tabBg1.id);
  assert.equal(lastSyncBg1.bgTabId, "bg-1");
  assert.equal(lastSyncBg1.url, "https://idle-switch.test/1");

  // Repeat switching bg-1 -> bg-2 -> bg-1 via delegated click on tabsEl -> remains rock solid
  const tabBg2El = slot1.tabsEl.querySelector(`[data-wb-tab="${tabBg2.id}"]`);
  slot1.tabsEl.dispatchEvent({
    type: "click",
    target: { closest: (sel) => (sel === "[data-wb-tab]" ? tabBg2El : null) },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cs1.activeTabId, tabBg2.id);

  const tabBg1El = slot1.tabsEl.querySelector(`[data-wb-tab="${tabBg1.id}"]`);
  slot1.tabsEl.dispatchEvent({
    type: "click",
    target: { closest: (sel) => (sel === "[data-wb-tab]" ? tabBg1El : null) },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cs1.activeTabId, tabBg1.id, "Delegated click back to bg-1 must stay pinned on bg-1");

  // ---- 2. High-frequency bg-2 ops + opening bg-3 while user switches to bg-1 / foreground tab / terminal: renderTabBar patches in-place without rebuilding nodes or stealing activeTabId ----
  h1.wb.openTab("chat_sw_idle", { kind: "browser", url: "https://fg-independent.test/docs", title: "FG Docs", newTab: true });
  const tabFg = cs1.tabs.find((t) => t.kind === "browser" && t.id !== tabBg1.id && t.id !== tabBg2.id);
  h1.wb.openTab("chat_sw_idle", { kind: "terminal", title: "终端" });
  const tabTerm = cs1.tabs.find((t) => t.kind === "terminal");
  assert.ok(tabFg && tabTerm);

  // Switch user to bg-1 first and snapshot exact DOM element identities + scrollIntoView counters
  slot1.tabsEl.querySelector(`[data-wb-tab="${tabBg1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cs1.activeTabId, tabBg1.id);

  const origTabBg1Node = slot1.tabsEl.querySelector(`[data-wb-tab="${tabBg1.id}"]`);
  const origTabBg2Node = slot1.tabsEl.querySelector(`[data-wb-tab="${tabBg2.id}"]`);
  const origTabFgNode = slot1.tabsEl.querySelector(`[data-wb-tab="${tabFg.id}"]`);
  const origTabTermNode = slot1.tabsEl.querySelector(`[data-wb-tab="${tabTerm.id}"]`);
  let scrollIntoViewCalls = 0;
  for (const node of [origTabBg1Node, origTabBg2Node, origTabFgNode, origTabTermNode]) {
    node.scrollIntoView = () => {
      scrollIntoViewCalls++;
    };
  }

  // Rapid busy start/end/navState bursts on bg-2
  for (let step = 1; step <= 4; step++) {
    h1.wb.onNativeBrowserActivityEvent({
      phase: "start",
      cmdId: `burst_${step}`,
      chatId: "chat_sw_idle",
      action: "click",
      target: "background",
      tabId: "bg-2",
      activeBackgroundTabId: "bg-2",
      backgroundTabs: [
        { tabId: "bg-1", url: "https://idle-switch.test/1", title: "Idle Page One", loading: false, active: false, updatedAt: 100 },
        { tabId: "bg-2", url: "https://idle-switch.test/2", title: `BG2 Step ${step}`, loading: false, active: true, updatedAt: 110 + step },
      ],
    });
    assert.equal(
      slot1.tabsEl.querySelector(`[data-wb-tab="${tabBg1.id}"]`),
      origTabBg1Node,
      "renderTabBar must patch in-place during bg busy start without recreating bg-1 tab node",
    );
    assert.equal(
      slot1.tabsEl.querySelector(`[data-wb-tab="${tabBg2.id}"]`),
      origTabBg2Node,
      "renderTabBar must patch in-place during bg busy start without recreating bg-2 tab node",
    );
    assert.ok(origTabBg2Node.querySelector(".wb-tab-bg-dot"), "Busy dot should be inserted in-place while bg-2 is busy");
    assert.equal(cs1.activeTabId, tabBg1.id, "High-frequency bg-2 start must never steal activeTabId from bg-1");

    h1.wb.onNativeBrowserActivityEvent({
      phase: "end",
      cmdId: `burst_${step}`,
      chatId: "chat_sw_idle",
      action: "click",
      target: "background",
      tabId: "bg-2",
      ok: true,
      url: "https://idle-switch.test/2",
      title: `BG2 Step ${step}`,
      loading: false,
      activeBackgroundTabId: "bg-2",
      backgroundTabs: [
        { tabId: "bg-1", url: "https://idle-switch.test/1", title: "Idle Page One", loading: false, active: false, updatedAt: 100 },
        { tabId: "bg-2", url: "https://idle-switch.test/2", title: `BG2 Step ${step}`, loading: false, active: true, updatedAt: 120 + step },
      ],
    });
    assert.equal(origTabBg2Node.querySelector(".wb-tab-bg-dot"), null, "Busy dot should be removed in-place when bg-2 becomes idle");
    assert.equal(origTabBg2Node.querySelector(".wb-tab-title").textContent, `BG2 Step ${step}`, "Tab title should update in-place");
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(scrollIntoViewCalls, 0, "renderTabBar must NOT call scrollIntoView when activeTabId did not change");

  // Background opens brand new bg-3 while user is on bg-1 -> appends bg-3 incrementally WITHOUT destroying surviving nodes or pulling activeTabId!
  h1.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "burst_open_3",
    chatId: "chat_sw_idle",
    action: "navigate",
    target: "background",
    tabId: "bg-3",
    url: "https://idle-switch.test/3",
    activeBackgroundTabId: "bg-3",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://idle-switch.test/1", title: "Idle Page One", loading: false, active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://idle-switch.test/2", title: "BG2 Step 4", loading: false, active: false, updatedAt: 124 },
      { tabId: "bg-3", url: "https://idle-switch.test/3", title: "Page Three", loading: true, active: true, updatedAt: 130 },
    ],
  });
  const tabBg3 = cs1.tabs.find((t) => t.kind === "browser" && h1.wb._automation.getBrowserTabState("chat_sw_idle", t.id)?.boundBgTabId === "bg-3");
  assert.ok(tabBg3);
  assert.equal(cs1.activeTabId, tabBg1.id, "Opening bg-3 must never yank user away from bg-1");
  assert.equal(slot1.tabsEl.querySelector(`[data-wb-tab="${tabBg1.id}"]`), origTabBg1Node, "Surviving bg-1 tab node must not be destroyed when bg-3 is appended");
  assert.equal(slot1.tabsEl.querySelector(`[data-wb-tab="${tabFg.id}"]`), origTabFgNode, "Surviving fg tab node must not be destroyed when bg-3 is appended");
  assert.equal(slot1.tabsEl.querySelector(`[data-wb-tab="${tabTerm.id}"]`), origTabTermNode, "Surviving terminal tab node must not be destroyed when bg-3 is appended");

  // User switches to independent foreground tab & terminal while bg-3 finishes and bg-4 opens -> never yanked back!
  origTabFgNode.dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cs1.activeTabId, tabFg.id);
  const fgSyncMsg = [...h1.nativeMessages].reverse().find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(fgSyncMsg?.displaySlot, "foreground");
  assert.equal(fgSyncMsg?.tabId, tabFg.id);
  assert.equal(fgSyncMsg?.url, "https://fg-independent.test/docs");

  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "burst_open_3",
    chatId: "chat_sw_idle",
    action: "navigate",
    target: "background",
    tabId: "bg-3",
    ok: true,
    url: "https://idle-switch.test/3",
    title: "Page Three",
    loading: false,
    activeBackgroundTabId: "bg-3",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://idle-switch.test/1", title: "Idle Page One", loading: false, active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://idle-switch.test/2", title: "BG2 Step 4", loading: false, active: false, updatedAt: 124 },
      { tabId: "bg-3", url: "https://idle-switch.test/3", title: "Page Three", loading: false, active: true, updatedAt: 131 },
    ],
  });
  assert.equal(cs1.activeTabId, tabFg.id, "Completing bg-3 must never yank user away from foreground browser tab");

  origTabTermNode.dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cs1.activeTabId, tabTerm.id);
  const termHideMsg = [...h1.nativeMessages].reverse().find((m) => m.action === "syncBounds");
  assert.equal(termHideMsg?.visible, false, "Switching to terminal must hide native browser immediately");

  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "burst_open_4",
    chatId: "chat_sw_idle",
    action: "navigate",
    target: "background",
    tabId: "bg-4",
    ok: true,
    url: "https://idle-switch.test/4",
    title: "Page Four",
    loading: false,
    activeBackgroundTabId: "bg-4",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://idle-switch.test/1", title: "Idle Page One", loading: false, active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://idle-switch.test/2", title: "BG2 Step 4", loading: false, active: false, updatedAt: 124 },
      { tabId: "bg-3", url: "https://idle-switch.test/3", title: "Page Three", loading: false, active: false, updatedAt: 131 },
      { tabId: "bg-4", url: "https://idle-switch.test/4", title: "Page Four", loading: false, active: true, updatedAt: 140 },
    ],
  });
  const tabBg4 = cs1.tabs.find((t) => t.kind === "browser" && h1.wb._automation.getBrowserTabState("chat_sw_idle", t.id)?.boundBgTabId === "bg-4");
  assert.ok(tabBg4);
  assert.equal(cs1.activeTabId, tabTerm.id, "Opening bg-4 must never yank user away from terminal tab");

  // ---- 3. Smooth unpaused follow (bg-1 -> bg-2 -> popup), pause & toolbar sync resume, and focus-inside-pane protection ----
  // Click bg-1, inspect bgPill paused state, click sync button to resume follow -> jumps to active bg-4
  slot1.tabsEl.querySelector(`[data-wb-tab="${tabBg1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  const bg1Pane = h1.wb._automation.getBrowserTabPane("chat_sw_idle", tabBg1.id).paneEl;
  assert.equal(bg1Pane.querySelector("[data-wb-bg-pill-text]").textContent, "已暂停同步");

  const syncResumeStart = h1.nativeMessages.length;
  bg1Pane.querySelector("[data-wb-sync-bg]").dispatchEvent({ type: "click" });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(cs1.browserShared.bgTabFollowPaused, false, "Clicking sync button must reset bgTabFollowPaused");
  assert.equal(cs1.activeTabId, tabBg4.id, "Clicking sync button must jump to active bg-4");
  const resumeSyncMsg = [...h1.nativeMessages.slice(syncResumeStart)].reverse().find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(resumeSyncMsg?.bgTabId, "bg-4");

  // Now unpaused on bg-4 -> target=_blank popup (makeActive: true) smoothly follows to bg-pop-1
  h1.win.__workbenchNativeBrowserEvent({
    type: "navState",
    chatId: "chat_sw_idle",
    source: "background",
    tabId: "bg-pop-1",
    url: "https://idle-switch.test/popup",
    title: "Popup Tab",
    loading: false,
    makeActive: true,
    openedFromTabId: "bg-4",
  });
  const tabPop = cs1.tabs.find((t) => t.kind === "browser" && h1.wb._automation.getBrowserTabState("chat_sw_idle", t.id)?.boundBgTabId === "bg-pop-1");
  assert.ok(tabPop);
  assert.equal(cs1.activeTabId, tabPop.id, "Unpaused active bg tab should follow explicit makeActive=true popup");

  // Passive navState (without makeActive: true) for bg-2 must NOT switch away from tabPop
  h1.win.__workbenchNativeBrowserEvent({
    type: "navState",
    chatId: "chat_sw_idle",
    source: "background",
    tabId: "bg-2",
    url: "https://idle-switch.test/2-refreshed",
    title: "BG2 Refreshed",
    loading: false,
  });
  assert.equal(cs1.activeTabId, tabPop.id, "Passive navState without makeActive=true must never switch active tab");

  // Focus inside active browser pane protects against auto-follow even when unpaused
  const popPane = h1.wb._automation.getBrowserTabPane("chat_sw_idle", tabPop.id).paneEl;
  h1.doc.activeElement = popPane.querySelector("[data-wb-browser-url]");
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "burst_open_5_focus_guard",
    chatId: "chat_sw_idle",
    action: "navigate",
    target: "background",
    tabId: "bg-5",
    ok: true,
    url: "https://idle-switch.test/5",
    title: "Page Five",
    loading: false,
    activeBackgroundTabId: "bg-5",
    backgroundTabs: [
      { tabId: "bg-pop-1", url: "https://idle-switch.test/popup", title: "Popup Tab", loading: false, active: false, updatedAt: 145 },
      { tabId: "bg-5", url: "https://idle-switch.test/5", title: "Page Five", loading: false, active: true, updatedAt: 150 },
    ],
  });
  assert.equal(cs1.activeTabId, tabPop.id, "Active focus inside browser pane must block auto-follow switch");
  h1.doc.activeElement = null;

  // ---- 4. Multi-foreground & mixed tabs (Native + Web) free switching with accurate bounds ----
  h1.wb.openTab("chat_sw_idle", { kind: "browser", url: "https://fg-second.test/app", title: "FG Second", newTab: true });
  const tabFg2 = cs1.tabs.find((t) => t.kind === "browser" && t.url === "https://fg-second.test/app");
  assert.ok(tabFg2);
  await new Promise((r) => setTimeout(r, 20));

  for (const [targetTab, expectedSlot, expectedBgTabId, expectedUrl] of [
    [tabFg, "foreground", undefined, "https://fg-independent.test/docs"],
    [tabFg2, "foreground", undefined, "https://fg-second.test/app"],
    [tabBg2, "background", "bg-2", "https://idle-switch.test/2-refreshed"],
    [tabBg1, "background", "bg-1", "https://idle-switch.test/1"],
    [tabFg, "foreground", undefined, "https://fg-independent.test/docs"],
  ]) {
    const startIdx = h1.nativeMessages.length;
    slot1.tabsEl.querySelector(`[data-wb-tab="${targetTab.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cs1.activeTabId, targetTab.id);
    const syncMsg = [...h1.nativeMessages.slice(startIdx)].reverse().find((m) => m.action === "syncBounds" && m.visible === true);
    assert.ok(syncMsg, `Switching to ${targetTab.id} must emit visible syncBounds`);
    assert.equal(syncMsg.displaySlot, expectedSlot);
    assert.equal(syncMsg.tabId, targetTab.id);
    assert.equal(syncMsg.bgTabId, expectedBgTabId);
    assert.equal(syncMsg.url, expectedUrl);
  }

  // Web mode mixed multi-bg & foreground tabs: bg-1 <-> bg-2 <-> fg-1 <-> files isolates bgIframes accurately
  const hw = createMultiTabWorkbenchHarness({
    native: false,
    activeChatId: "chat_sw_web",
    chats: [
      {
        id: "chat_sw_web",
        title: "Web Switch Chat",
        resources: [],
        previewDomain: "sw-web.dev.example.test",
        previewServers: [
          {
            id: "srv_sw_web",
            status: "running",
            domain: "sw-web.dev.example.test",
            url: "https://sw-web.dev.example.test",
            localUrl: "http://127.0.0.1:45811",
            port: 45811,
          },
        ],
        members: [],
      },
    ],
    onIframeSrcSet(iframe, src) {
      if (src && src !== "about:blank") {
        iframe.contentDocument.title = `Web:${src}`;
        setTimeout(() => iframe.dispatchEvent({ type: "load" }), 5);
      }
    },
  });
  const wcs = hw.wb._automation.getOrCreateChatState("chat_sw_web");
  hw.wb.openTab("chat_sw_web", { kind: "browser", title: "浏览器" });
  await hw.wb.handleBrowserCommand({
    cmdId: "sw_web_1",
    chatId: "chat_sw_web",
    action: "navigate",
    tabId: "bg-1",
    params: { url: "https://sw-web.dev.example.test/one" },
  });
  await hw.wb.handleBrowserCommand({
    cmdId: "sw_web_2",
    chatId: "chat_sw_web",
    action: "navigate",
    tabId: "bg-2",
    params: { url: "https://sw-web.dev.example.test/two" },
  });
  hw.wb.openTab("chat_sw_web", { kind: "browser", url: "https://sw-web.dev.example.test/fg", title: "Web FG", newTab: true });
  hw.wb.openTab("chat_sw_web", { kind: "files", title: "文件" });

  const wTabBg1 = wcs.tabs.find((t) => t.kind === "browser" && hw.wb._automation.getBrowserTabState("chat_sw_web", t.id)?.boundBgTabId === "bg-1");
  const wTabBg2 = wcs.tabs.find((t) => t.kind === "browser" && hw.wb._automation.getBrowserTabState("chat_sw_web", t.id)?.boundBgTabId === "bg-2");
  const wTabFg = wcs.tabs.find((t) => t.kind === "browser" && t.id !== wTabBg1.id && t.id !== wTabBg2.id);
  const wTabFiles = wcs.tabs.find((t) => t.kind === "files");
  const wBg1Entry = hw.wb._automation.getBgIframeEntry("chat_sw_web", "bg-1");
  const wBg2Entry = hw.wb._automation.getBgIframeEntry("chat_sw_web", "bg-2");
  const wSlot = hw.wb._automation.getChatSlot("chat_sw_web");

  wSlot.tabsEl.querySelector(`[data-wb-tab="${wTabBg1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wcs.activeTabId, wTabBg1.id);
  assert.equal(wBg1Entry.iframe.style.opacity, "1", "Web bg-1 iframe must be mirrored when bg-1 tab is active");
  assert.equal(wBg2Entry.iframe.style.opacity, "0", "Web bg-2 iframe must stay offscreen when bg-1 tab is active");

  wSlot.tabsEl.querySelector(`[data-wb-tab="${wTabBg2.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wcs.activeTabId, wTabBg2.id);
  assert.equal(wBg1Entry.iframe.style.opacity, "0", "Web bg-1 iframe must hide when bg-2 tab is active");
  assert.equal(wBg2Entry.iframe.style.opacity, "1", "Web bg-2 iframe must be mirrored when bg-2 tab is active");

  wSlot.tabsEl.querySelector(`[data-wb-tab="${wTabFg.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wcs.activeTabId, wTabFg.id);
  assert.equal(wBg1Entry.iframe.style.opacity, "0", "Web bg-1 iframe must hide on foreground browser tab");
  assert.equal(wBg2Entry.iframe.style.opacity, "0", "Web bg-2 iframe must hide on foreground browser tab");

  wSlot.tabsEl.querySelector(`[data-wb-tab="${wTabFiles.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wcs.activeTabId, wTabFiles.id);
  assert.equal(wBg1Entry.iframe.style.opacity, "0");
  assert.equal(wBg2Entry.iframe.style.opacity, "0");

  // Web #workbenchBgAutomationHost non-stacking contract: MUST use position:absolute (NEVER position:fixed,
  // which creates a z=0 stacking context in Chromium/Blink & WebKit and traps child z-index:28 iframes behind .wb-shell z=26)
  const bgHostEl = hw.wb._automation.ensureBgAutomationHost();
  assert.ok(bgHostEl, "Web bg automation host element must exist");
  const bgHostCss = String(bgHostEl.style?.cssText || "");
  assert.match(bgHostCss, /(?:^|;)\s*position\s*:\s*absolute\b/i, "bgHost must use position:absolute to stay non-stacking");
  assert.doesNotMatch(bgHostCss, /\bposition\s*:\s*fixed\b/i, "bgHost must NEVER use position:fixed (creates z=0 stacking context in Blink/WebKit)");
  assert.doesNotMatch(bgHostCss, /\b(?:z-index|isolation|transform|filter|contain)\s*:/i, "bgHost must not set stacking-context properties");
  const wbJsSrc = fs.readFileSync(WORKBENCH_JS_PATH, "utf8");
  const ensureHostBlock = wbJsSrc.slice(
    wbJsSrc.indexOf("function ensureBgAutomationHost()"),
    wbJsSrc.indexOf("function getOrCreateBgIframe("),
  );
  assert.match(
    ensureHostBlock,
    /host\.style\.cssText\s*=\s*[\s\S]*?position:absolute;left:0;top:0;width:0;height:0;overflow:visible;pointer-events:none;/,
    "ensureBgAutomationHost must pin non-stacking position:absolute cssText",
  );
  assert.doesNotMatch(
    ensureHostBlock,
    /host\.style\.cssText\s*=\s*[\s\S]*?position\s*:\s*fixed/i,
    "ensureBgAutomationHost must NEVER regress to position:fixed",
  );

  // Swift static contracts for multi-tab switching hygiene
  const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");
  assert.match(
    swiftSrc,
    /if wasHidden && bwv\.url != nil \{\s*emitBrowserNavState\(for: slot, force: true, forceDirectServerSync: false\)\s*\}/,
    "applyBrowserBounds reveal should avoid redundant forced direct server telemetry sync",
  );
  assert.match(
    swiftSrc,
    /if displaySlot == \.background \{\s*displayedBackgroundTabId = resolvedUIBackgroundTabId\(from: dict, chatId: normActiveChat, preferDisplayed: false\)\s*\} else \{\s*displayedBackgroundTabId = ""\s*\}/,
    "handleSyncBounds must resolve unbound bg tabs against active bg tab and clear displayedBackgroundTabId on foreground switch",
  );
});

test("Full 5-area tab interaction audit regressions: bound-tab URL/dropdown nav, multi-bg sync pill pause/resume without blanking or hijacking fg tab, closeTab/eviction matrix, collapsed/empty-to-live reveal, and cross-tab/cross-chat isolation", async () => {
  // ---- Area 1: Bound background tab manual URL & dropdown pick + servers drawer close + paused tab title protection ----
  const h = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_audit_a",
    chats: [
      { id: "chat_audit_a", title: "Audit Chat A", resources: [], previewServers: [], members: [] },
      { id: "chat_audit_b", title: "Audit Chat B", resources: [], previewServers: [], members: [] },
    ],
  });
  const csA = h.wb._automation.getOrCreateChatState("chat_audit_a");
  h.wb.openTab("chat_audit_a", { kind: "browser", title: "浏览器" });
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "a1_nav1",
    chatId: "chat_audit_a",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    ok: true,
    url: "https://area1.test/one",
    title: "Old One",
    loading: false,
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://area1.test/one", title: "Old One", loading: false, active: true, updatedAt: 100 }],
  });
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "a1_nav2",
    chatId: "chat_audit_a",
    action: "navigate",
    target: "background",
    tabId: "bg-2",
    ok: true,
    url: "https://area1.test/two",
    title: "Page Two",
    loading: false,
    activeBackgroundTabId: "bg-2",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://area1.test/one", title: "Old One", loading: false, active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://area1.test/two", title: "Page Two", loading: false, active: true, updatedAt: 101 },
    ],
  });
  const tabA1 = csA.tabs.find((t) => t.kind === "browser" && h.wb._automation.getBrowserTabState("chat_audit_a", t.id)?.boundBgTabId === "bg-1");
  const tabA2 = csA.tabs.find((t) => t.kind === "browser" && h.wb._automation.getBrowserTabState("chat_audit_a", t.id)?.boundBgTabId === "bg-2");
  const btA1 = h.wb._automation.getBrowserTabState("chat_audit_a", tabA1.id);
  const btA2 = h.wb._automation.getBrowserTabState("chat_audit_a", tabA2.id);
  assert.ok(tabA1 && tabA2 && btA1 && btA2);

  // Switch to tabA1 (bg-1) while activeBgTabId="bg-2"
  const slotA = h.wb._automation.getChatSlot("chat_audit_a");
  slotA.tabsEl.querySelector(`[data-wb-tab="${tabA1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(csA.activeTabId, tabA1.id);

  // Open URL dropdown on tabA1 -> hides WKWebView; then navigate via URL input (while focused) -> MUST re-emit visible syncBounds, update title & URL, and NOT pollute activeBgTabId="bg-2"!
  const paneA1 = h.wb._automation.getBrowserTabPane("chat_audit_a", tabA1.id).paneEl;
  const dropBtnA1 = paneA1.querySelector("[data-wb-url-drop-btn]");
  const dropA1 = paneA1.querySelector("[data-wb-url-dropdown]");
  const urlInputA1 = paneA1.querySelector("[data-wb-browser-url]");
  const msgBeforeDrop = h.nativeMessages.length;
  dropBtnA1.dispatchEvent({ type: "click", stopPropagation() {} });
  assert.equal(dropA1.classList.contains("hidden"), false);
  assert.equal(
    h.nativeMessages.slice(msgBeforeDrop).some((m) => m.action === "syncBounds" && m.visible === false),
    true,
    "Opening dropdown must hide native WKWebView",
  );

  const msgBeforeNav = h.nativeMessages.length;
  h.doc.activeElement = urlInputA1;
  urlInputA1.value = "manual-new.example/path";
  urlInputA1.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  h.doc.activeElement = null;
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(dropA1.classList.contains("hidden"), true, "Navigating must close dropdown");
  assert.equal(urlInputA1.value, "https://manual-new.example/path", "Focused URL input should reflect normalized URL");
  assert.equal(tabA1.title, "manual-new.example", "Stale old bg title must NOT overwrite new manual URL title");
  assert.equal(csA.browserShared.activeBgTabId, "bg-2", "Manual nav on non-active bg-1 must NOT hijack activeBgTabId from bg-2");
  assert.equal(tabA2.url, "https://area1.test/two", "bg-2 tab must stay completely untouched");
  assert.equal(tabA2.title, "Page Two");
  const navAfterDrop = h.nativeMessages.slice(msgBeforeNav);
  assert.equal(
    navAfterDrop.some((m) => m.action === "navigate" && m.slot === "background" && m.tabId === tabA1.id && m.bgTabId === "bg-1" && m.url === "https://manual-new.example/path"),
    true,
  );
  const resyncAfterDrop = [...navAfterDrop].reverse().find((m) => m.action === "syncBounds" && m.visible === true);
  assert.ok(resyncAfterDrop, "Navigating on bound bg tab after dropdown close MUST immediately re-sync visible bounds");
  assert.equal(resyncAfterDrop.displaySlot, "background");
  assert.equal(resyncAfterDrop.bgTabId, "bg-1");
  assert.equal(resyncAfterDrop.url, "https://manual-new.example/path");

  // Preview servers drawer button/card are removed from browser UI; programmatic serversDrawerOpen guard still hides WKWebView & clears on manual URL nav
  assert.equal(paneA1.querySelector("[data-wb-browser-servers]"), null, "More menu must NOT expose [data-wb-browser-servers]");
  assert.equal(paneA1.querySelector("[data-wb-servers-box]"), null, "Browser pane must NOT render [data-wb-servers-box]");
  assert.doesNotMatch(paneA1.innerHTML || "", /data-wb-servers-box|data-wb-browser-servers|隔离预览服务|启动预览服务/);
  const msgBeforeSrv = h.nativeMessages.length;
  btA1.serversDrawerOpen = true;
  h.wb.syncNativeBrowserBounds();
  assert.equal(h.nativeMessages.slice(msgBeforeSrv).some((m) => m.action === "syncBounds" && m.visible === false), true);
  const paneA1AfterSrv = h.wb._automation.getBrowserTabPane("chat_audit_a", tabA1.id).paneEl;
  const urlInputA1Srv = paneA1AfterSrv.querySelector("[data-wb-browser-url]");
  urlInputA1Srv.value = "https://area1.test/after-servers";
  urlInputA1Srv.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(btA1.serversDrawerOpen, false, "Manual URL nav on bound bg tab must close serversDrawerOpen");

  // ---- Area 2: toggleBackgroundLiveSync on pure bg tab pauses follow WITHOUT blanking; on independent fg tab jumps to active bg WITHOUT mutating fg tab ----
  h.wb.openTab("chat_audit_a", { kind: "browser", url: "https://fg-stay.test/app", title: "FG Stay", newTab: true });
  const tabFg = csA.tabs.find((t) => t.kind === "browser" && t.id !== tabA1.id && t.id !== tabA2.id);
  const btFg = h.wb._automation.getBrowserTabState("chat_audit_a", tabFg.id);
  assert.ok(tabFg && btFg);
  assert.equal(btFg.autoSyncBg, false);
  assert.equal(btFg.boundBgTabId, "");

  // Click sync pill on independent fg tab -> jumps to active bg-2 & resets bgTabFollowPaused, leaving tabFg & tabA1 completely untouched!
  const paneFg = h.wb._automation.getBrowserTabPane("chat_audit_a", tabFg.id).paneEl;
  paneFg.querySelector("[data-wb-sync-bg]").dispatchEvent({ type: "click" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(csA.activeTabId, tabA2.id, "Clicking sync pill on fg tab must jump to active bg-2 tab");
  assert.equal(csA.browserShared.bgTabFollowPaused, false);
  assert.equal(btFg.autoSyncBg, false, "Clicking sync pill on independent fg tab must NOT mutate fg tab's autoSyncBg=true");
  assert.equal(btFg.viewingBackground, false);
  assert.equal(btFg.url, "https://fg-stay.test/app");
  assert.equal(btA1.boundBgTabId, "bg-1", "Non-active tabA1 must stay bound to bg-1");

  // Now on pure bound bg tab tabA2 (btA2.url === "", viewingBackground === true, bgTabFollowPaused === false):
  // Clicking sync pill pauses auto-follow WITHOUT clearing viewingBackground to empty stage!
  assert.equal(btA2.url, "");
  assert.equal(btA2.viewingBackground, true);
  const paneA2 = h.wb._automation.getBrowserTabPane("chat_audit_a", tabA2.id).paneEl;
  paneA2.querySelector("[data-wb-sync-bg]").dispatchEvent({ type: "click" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(csA.browserShared.bgTabFollowPaused, true, "Clicking live sync pill on pure bg tab must pause auto-follow");
  assert.equal(btA2.viewingBackground, true, "Pausing auto-follow on pure bg tab must NOT blank out viewingBackground");
  assert.equal(paneA2.querySelector("[data-wb-bg-pill-text]").textContent, "已暂停同步");

  // Opening bg-3 while paused must NOT hijack tabA2 AND must NOT hijack independent tabFg!
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "a2_nav3",
    chatId: "chat_audit_a",
    action: "navigate",
    target: "background",
    tabId: "bg-3",
    ok: true,
    url: "https://area1.test/three",
    title: "Page Three",
    loading: false,
    activeBackgroundTabId: "bg-3",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://area1.test/after-servers", title: "One", loading: false, active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://area1.test/two", title: "Page Two", loading: false, active: false, updatedAt: 101 },
      { tabId: "bg-3", url: "https://area1.test/three", title: "Page Three", loading: false, active: true, updatedAt: 102 },
    ],
  });
  const tabA3 = csA.tabs.find((t) => t.kind === "browser" && h.wb._automation.getBrowserTabState("chat_audit_a", t.id)?.boundBgTabId === "bg-3");
  assert.ok(tabA3, "bg-3 must append a new tab instead of overwriting independent tabFg");
  assert.equal(csA.activeTabId, tabA2.id, "Paused pure bg tab must not be yanked to bg-3");
  assert.equal(btFg.boundBgTabId, "", "Independent fg tab must never be bound to bg-3");
  assert.equal(btFg.url, "https://fg-stay.test/app");

  // ---- Area 5 (part 1): Hidden background tab inspectModeChanged(true) & elementPicked must be rejected ----
  const draftsBefore = h.bridge.getDraftAttachments("chat:chat_audit_a").length;
  h.win.__workbenchNativeBrowserEvent({
    type: "inspectModeChanged",
    chatId: "chat_audit_a",
    source: "background",
    tabId: tabA3.id,
    bgTabId: "bg-3",
    enabled: true,
  });
  assert.equal(h.wb._automation.getBrowserTabState("chat_audit_a", tabA3.id).inspectMode, false, "Hidden bg tab must NOT arm inspectMode");
  h.win.__workbenchNativeBrowserEvent({
    type: "elementPicked",
    chatId: "chat_audit_a",
    source: "background",
    tabId: tabA3.id,
    bgTabId: "bg-3",
    element: { tagName: "button", selector: "#hidden-bg3" },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.bridge.getDraftAttachments("chat:chat_audit_a").length, draftsBefore, "Hidden bg tab elementPicked must be rejected");

  // ---- Area 5 (part 2): Cross-chat Chat A <-> Chat B + Collapse & Reopen preserves exact per-chat bg tab ----
  const csB = h.wb._automation.getOrCreateChatState("chat_audit_b");
  h.bridge.state.activeView = { kind: "chat", id: "chat_audit_b" };
  h.wb.onWorkspaceRendered();
  h.wb.openTab("chat_audit_b", { kind: "browser", title: "浏览器" });
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "b_nav1",
    chatId: "chat_audit_b",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    ok: true,
    url: "https://chat-b.test/page",
    title: "Chat B Page",
    loading: false,
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://chat-b.test/page", title: "Chat B Page", loading: false, active: true, updatedAt: 200 }],
  });
  await new Promise((r) => setTimeout(r, 20));
  const tabB1 = csB.tabs.find((t) => t.kind === "browser");
  assert.ok(tabB1);

  // Switch back to Chat A -> hides Chat B and restores Chat A's tabA2 (bg-2, NOT bg-3!)
  const switchBackStart = h.nativeMessages.length;
  h.bridge.state.activeView = { kind: "chat", id: "chat_audit_a" };
  h.wb.onWorkspaceRendered();
  await new Promise((r) => setTimeout(r, 25));
  const backMsgs = h.nativeMessages.slice(switchBackStart);
  assert.equal(backMsgs.some((m) => m.action === "syncBounds" && m.visible === false && m.chatId === "chat_audit_b"), true);
  const showChatA = [...backMsgs].reverse().find((m) => m.action === "syncBounds" && m.visible === true && m.chatId === "chat_audit_a");
  assert.equal(showChatA?.tabId, tabA2.id);
  assert.equal(showChatA?.bgTabId, "bg-2");

  // Collapse Chat A (hideWorkbench) -> hides WKWebView; Reopen Chat A (openWorkbench) -> restores tabA2 (bg-2)
  const collapseStart = h.nativeMessages.length;
  h.wb.close("chat_audit_a");
  assert.equal(h.wb.isOpen("chat_audit_a"), false);
  assert.equal(h.nativeMessages.slice(collapseStart).some((m) => m.action === "syncBounds" && m.visible === false && m.chatId === "chat_audit_a"), true);

  const reopenStart = h.nativeMessages.length;
  h.wb.toggleForChat("chat_audit_a");
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(h.wb.isOpen("chat_audit_a"), true);
  const reopenSync = [...h.nativeMessages.slice(reopenStart)].reverse().find((m) => m.action === "syncBounds" && m.visible === true && m.chatId === "chat_audit_a");
  assert.equal(reopenSync?.tabId, tabA2.id);
  assert.equal(reopenSync?.bgTabId, "bg-2");

  // ---- Area 3: Close inactive bg tab, close active bg tab, hybrid tab bg-close revert, and closing all bg tabs resets bgTabFollowPaused ----
  // Close inactive tabA1 (bg-1) -> keeps tabA2 active
  h.wb._automation.closeTab("chat_audit_a", tabA1.id);
  assert.equal(csA.activeTabId, tabA2.id);
  assert.equal(csA.browserTabs.has(tabA1.id), false);
  assert.equal(h.wb._automation.getBrowserTabPane("chat_audit_a", tabA1.id), null);

  // Give tabA2 a fallback foreground URL so server-side close of bg-2 reverts tabA2 cleanly to foreground!
  btA2.url = "https://hybrid-fg.test/home";
  btA2.title = "Hybrid FG";
  const revertStart = h.nativeMessages.length;
  h.win.__workbenchNativeBrowserEvent({
    type: "backgroundTabClosed",
    chatId: "chat_audit_a",
    tabId: "bg-2",
    activeTabId: "bg-3",
    source: "background",
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(csA.tabs.some((t) => t.id === tabA2.id), true, "Hybrid tab with foreground url must survive bg-2 close");
  assert.equal(btA2.boundBgTabId, "");
  assert.equal(btA2.viewingBackground, false);
  assert.equal(tabA2.url, "https://hybrid-fg.test/home");
  assert.equal(tabA2.title, "Hybrid FG");
  const revertSync = [...h.nativeMessages.slice(revertStart)].reverse().find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(revertSync?.displaySlot, "foreground", "Hybrid tab reverting from closed bg-2 must re-sync foreground bounds");
  assert.equal(revertSync?.url, "https://hybrid-fg.test/home");

  // Close last remaining bg tab (tabA3 -> bg-3) -> resets bgTabFollowPaused to false!
  assert.equal(csA.browserShared.bgTabFollowPaused, true);
  h.wb._automation.closeTab("chat_audit_a", tabA3.id);
  assert.equal(csA.browserShared.bgTabs.size, 0);
  assert.equal(csA.browserShared.bgTabFollowPaused, false, "Closing all background tabs must reset bgTabFollowPaused");

  // Close remaining tabs (tabA2, tabFg) -> collapses workbench cleanly
  h.wb._automation.closeTab("chat_audit_a", tabA2.id);
  h.wb._automation.closeTab("chat_audit_a", tabFg.id);
  assert.equal(csA.tabs.length, 0);
  assert.equal(csA.open, false);
  assert.equal(h.wb._automation.getChatSlot("chat_audit_a"), null);

  // ---- Area 4: Collapsed/hidden background-created tabs (unrendered pane + blank new_tab -> loaded URL) reveal immediately ----
  const h4 = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_collapsed_bg",
    chats: [{ id: "chat_collapsed_bg", title: "Collapsed BG Chat", resources: [], previewServers: [], members: [] }],
  });
  const cs4 = h4.wb._automation.getOrCreateChatState("chat_collapsed_bg");
  assert.equal(h4.wb.isOpen("chat_collapsed_bg"), false);
  // Create bg-1 (with URL) and bg-2 (blank new_tab) while workbench is collapsed!
  h4.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "c4_1",
    chatId: "chat_collapsed_bg",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    ok: true,
    url: "https://collapsed.test/one",
    title: "Collapsed One",
    loading: false,
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://collapsed.test/one", title: "Collapsed One", loading: false, active: true, updatedAt: 300 }],
  });
  h4.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "c4_2",
    chatId: "chat_collapsed_bg",
    action: "new_tab",
    target: "background",
    tabId: "bg-2",
    activeBackgroundTabId: "bg-2",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://collapsed.test/one", title: "Collapsed One", loading: false, active: false, updatedAt: 300 },
      { tabId: "bg-2", url: "", title: "", loading: false, active: true, updatedAt: 301 },
    ],
  });
  assert.equal(h4.wb.isOpen("chat_collapsed_bg"), false);
  const cTab1 = cs4.tabs.find((t) => t.kind === "browser" && h4.wb._automation.getBrowserTabState("chat_collapsed_bg", t.id)?.boundBgTabId === "bg-1");
  const cTab2 = cs4.tabs.find((t) => t.kind === "browser" && h4.wb._automation.getBrowserTabState("chat_collapsed_bg", t.id)?.boundBgTabId === "bg-2");
  assert.ok(cTab1 && cTab2);

  // Open workbench (initially on launcher), click unrendered cTab1 -> immediately renders live stage & emits visible syncBounds!
  h4.wb.toggleForChat("chat_collapsed_bg");
  const slot4 = h4.wb._automation.getChatSlot("chat_collapsed_bg");
  const c1Start = h4.nativeMessages.length;
  slot4.tabsEl.querySelector(`[data-wb-tab="${cTab1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await new Promise((r) => setTimeout(r, 25));
  const c1Sync = [...h4.nativeMessages.slice(c1Start)].reverse().find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(c1Sync?.bgTabId, "bg-1");
  assert.equal(c1Sync?.url, "https://collapsed.test/one");

  // Click blank cTab2 -> synchronously hides WKWebView so cTab1 doesn't cover empty stage
  const c2BlankStart = h4.nativeMessages.length;
  slot4.tabsEl.querySelector(`[data-wb-tab="${cTab2.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(
    h4.nativeMessages.slice(c2BlankStart).some((m) => m.action === "syncBounds" && m.visible === false),
    true,
    "Switching from live tab to blank bg tab must immediately hide previous WKWebView",
  );

  // Now bg-2 finishes navigating to a real URL -> smoothly transitions from empty stage to live & emits visible syncBounds!
  const c2LiveStart = h4.nativeMessages.length;
  h4.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "c4_2_nav",
    chatId: "chat_collapsed_bg",
    action: "navigate",
    target: "background",
    tabId: "bg-2",
    ok: true,
    url: "https://collapsed.test/two",
    title: "Collapsed Two",
    loading: false,
    activeBackgroundTabId: "bg-2",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://collapsed.test/one", title: "Collapsed One", loading: false, active: false, updatedAt: 300 },
      { tabId: "bg-2", url: "https://collapsed.test/two", title: "Collapsed Two", loading: false, active: true, updatedAt: 305 },
    ],
  });
  await new Promise((r) => setTimeout(r, 25));
  const c2Sync = [...h4.nativeMessages.slice(c2LiveStart)].reverse().find((m) => m.action === "syncBounds" && m.visible === true);
  assert.equal(c2Sync?.bgTabId, "bg-2");
  assert.equal(c2Sync?.url, "https://collapsed.test/two");

  // Swift static contracts for teardownBrowserSlot & handleSyncBounds foreground-tab hygiene
  const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");
  assert.match(
    swiftSrc,
    /let hadForegroundSlot = \(browserSlots\[key\] != nil\)[\s\S]*?if hadForegroundSlot \|\| lastDisplayedSlotSource == \.foreground \{/,
    "teardownBrowserSlot must not blank active background slots when closing a pure background tab with no foreground slot",
  );
  assert.match(
    swiftSrc,
    /if !visible \{[\s\S]*?displayedBackgroundTabId = ""[\s\S]*?hideBrowserWebView\(disableInspect: false\)/,
    "handleSyncBounds(!visible) must clear displayedBackgroundTabId",
  );
  assert.match(
    swiftSrc,
    /if canRecordForegroundTab \{\s*activeBrowserTabId = tabId\s*if displaySlot == \.foreground && !tabId\.isEmpty \{\s*recordActiveForegroundTab\(chatId: activeChatId, tabId: tabId\)\s*\}\s*\}/,
    "handleSyncBounds must only record lastActiveForegroundTabIdByChat when displaySlot == .foreground",
  );
});

test("QA Playwright E2E regressions (B5 hydration, A4.1 cross-origin bgTitle race, A4.3 independent foreground same-URL nav)", async () => {
  // ---- 1. B5a: Fresh page reload hydrates server background tabs without expanding collapsed workbench or stealing active tab ----
  let serverTabsB5a = [
    { tabId: "bg-1", url: "http://127.0.0.1:4101/alpha", title: "Page Alpha", loading: false, active: false, updatedAt: 100 },
    { tabId: "bg-2", url: "http://127.0.0.1:4101/beta", title: "Page Beta", loading: false, active: true, updatedAt: 200 },
  ];
  let serverActiveB5a = "bg-2";
  const hB5a = createMultiTabWorkbenchHarness({
    native: false,
    activeChatId: "chat_b5_reload",
    onApi(rec) {
      if (rec.url === "/api/chats/chat_b5_reload/browser/tabs" && rec.method === "GET") {
        return {
          ok: true,
          activeBackgroundTabId: serverActiveB5a,
          tabs: serverTabsB5a,
        };
      }
      return undefined;
    },
  });

  hB5a.wb.onWorkspaceRendered();
  await waitForCondition(
    () => (hB5a.wb._automation.getChatState("chat_b5_reload")?.browserShared?.bgTabs?.size || 0) === 2,
    2000,
  );
  const csB5a = hB5a.wb._automation.getChatState("chat_b5_reload");
  assert.equal(hB5a.wb.isOpen("chat_b5_reload"), false, "B5a: hydration must NOT expand collapsed workbench");
  assert.equal(csB5a.tabs.length, 3, "B5a: hydrated tabs should append bg-1 and bg-2 alongside launcher");
  assert.equal(csB5a.tabs.find((t) => t.id === csB5a.activeTabId)?.kind, "launcher", "B5a: active tab must remain launcher");
  assert.equal(csB5a.browserShared.activeBgTabId, "bg-2");

  // Opening workbench shows all hydrated tabs immediately; clicking bg-1 renders fallback Web iframe & valid URL
  hB5a.wb.toggleForChat("chat_b5_reload");
  const slotB5a = hB5a.wb._automation.getChatSlot("chat_b5_reload");
  const b5Tab1 = csB5a.tabs.find((t) => hB5a.wb._automation.getBrowserTabState("chat_b5_reload", t.id)?.boundBgTabId === "bg-1");
  const b5Tab2 = csB5a.tabs.find((t) => hB5a.wb._automation.getBrowserTabState("chat_b5_reload", t.id)?.boundBgTabId === "bg-2");
  assert.ok(b5Tab1 && b5Tab2, "B5a: both bg-1 and bg-2 must be mapped to workbench tabs");
  assert.ok(slotB5a.tabsEl.querySelector(`[data-wb-tab="${b5Tab1.id}"]`), "B5a: bg-1 tab must appear in tab bar");
  assert.ok(slotB5a.tabsEl.querySelector(`[data-wb-tab="${b5Tab2.id}"]`), "B5a: bg-2 tab must appear in tab bar");

  const telLenBeforeHydratedClick = hB5a.apiCalls.length;
  slotB5a.tabsEl.querySelector(`[data-wb-tab="${b5Tab1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(csB5a.activeTabId, b5Tab1.id);
  const b5Pane1 = hB5a.wb._automation.getBrowserTabPane("chat_b5_reload", b5Tab1.id)?.paneEl;
  assert.equal(b5Pane1?.querySelector("[data-wb-browser-url]")?.value, "http://127.0.0.1:4101/alpha");
  const fallbackIframe = b5Pane1?.querySelector("[data-wb-browser-iframe]");
  assert.ok(fallbackIframe, "B5a: hydrated Web bg tab without offscreen bgIframe must render live fallback iframe");
  assert.equal(
    fallbackIframe.getAttribute("src"),
    "/api/browser-proxy/http/127.0.0.1:4101/alpha",
    "B5a: hydrated Web bg tab fallback iframe must route through generic browser proxy",
  );
  // Firing load on hydrated fallback iframe must NOT emit bogus empty foreground telemetry
  fallbackIframe.dispatchEvent({ type: "load" });
  const bogusFgTel = hB5a.apiCalls
    .slice(telLenBeforeHydratedClick)
    .filter((c) => c.url.endsWith("/browser/telemetry") && c.body?.source === "foreground");
  assert.equal(bogusFgTel.length, 0, "B5a: hydrated bg fallback iframe load must never emit empty foreground telemetry");

  // ---- 2. B5b + B5c: Hydration on open non-browser tab & SSE reconnect refresh (adds bg-3, prunes closed bg-1, guards in-flight bg-4) ----
  let serverTabsB5b = [
    { tabId: "bg-1", url: "https://b5.test/one", title: "B5 One", loading: false, active: false, updatedAt: 100 },
    { tabId: "bg-2", url: "https://b5.test/two", title: "B5 Two", loading: false, active: true, updatedAt: 200 },
  ];
  let serverActiveB5b = "bg-2";
  let releaseDelayedTabsFetch = null;
  let delayNextTabsFetch = false;

  const hB5b = createMultiTabWorkbenchHarness({
    native: true,
    activeChatId: "chat_b5_sse",
    onApi(rec) {
      if (rec.url === "/api/chats/chat_b5_sse/browser/tabs" && rec.method === "GET") {
        if (delayNextTabsFetch) {
          delayNextTabsFetch = false;
          return new Promise((resolve) => {
            releaseDelayedTabsFetch = () =>
              resolve({ ok: true, activeBackgroundTabId: serverActiveB5b, tabs: serverTabsB5b });
          });
        }
        return { ok: true, activeBackgroundTabId: serverActiveB5b, tabs: serverTabsB5b };
      }
      return undefined;
    },
  });

  hB5b.wb.openTab("chat_b5_sse", { kind: "files", title: "文件" });
  const csB5b = hB5b.wb._automation.getChatState("chat_b5_sse");
  const filesTabId = csB5b.activeTabId;
  await waitForCondition(() => csB5b.browserShared.bgTabs.size === 2, 2000);
  assert.equal(csB5b.activeTabId, filesTabId, "B5b: initial hydration must NEVER steal active files tab");
  assert.equal(csB5b.tabs.filter((t) => t.kind === "browser").length, 2);

  // Simulate lock-screen disconnect where bg-1 was closed and bg-3 was created on server, then SSE reconnects
  serverTabsB5b = [
    { tabId: "bg-2", url: "https://b5.test/two", title: "B5 Two", loading: false, active: false, updatedAt: 200 },
    { tabId: "bg-3", url: "https://b5.test/three", title: "B5 Three", loading: false, active: true, updatedAt: 300 },
  ];
  serverActiveB5b = "bg-3";
  hB5b.wb.reconcileNativeBrowserActivity({ reason: "sse_reconnect" });
  await waitForCondition(() => csB5b.browserShared.bgTabs.has("bg-3") && !csB5b.browserShared.bgTabs.has("bg-1"), 2000);
  assert.equal(csB5b.activeTabId, filesTabId, "B5b: SSE reconnect re-hydration must NEVER steal active files tab");
  assert.equal(csB5b.browserShared.activeBgTabId, "bg-3");
  assert.deepEqual(
    Array.from(
      csB5b.tabs
        .filter((t) => t.kind === "browser")
        .map((t) => hB5b.wb._automation.getBrowserTabState("chat_b5_sse", t.id)?.boundBgTabId)
        .sort(),
    ),
    ["bg-2", "bg-3"],
    "B5b: SSE reconnect should prune server-closed bg-1 and hydrate newly created bg-3",
  );

  // B5c: In-flight SSE event creating bg-4 while reconnect GET /browser/tabs is pending must NOT be evicted by stale HTTP response
  delayNextTabsFetch = true;
  const raceHydrateP = hB5b.wb._automation.hydrateBackgroundTabsIfNeeded("chat_b5_sse", { force: true });
  await waitForCondition(() => typeof releaseDelayedTabsFetch === "function", 1000);
  hB5b.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "cmd_inflight_bg4",
    chatId: "chat_b5_sse",
    action: "new_tab",
    target: "background",
    tabId: "bg-4",
    ok: true,
    url: "https://b5.test/four",
    title: "B5 Four",
    loading: false,
    activeBackgroundTabId: "bg-4",
    backgroundTabs: [
      ...serverTabsB5b.map((t) => ({ ...t, active: false })),
      { tabId: "bg-4", url: "https://b5.test/four", title: "B5 Four", loading: false, active: true, updatedAt: 400 },
    ],
  });
  assert.equal(csB5b.browserShared.bgTabs.has("bg-4"), true);
  releaseDelayedTabsFetch();
  await raceHydrateP;
  assert.equal(
    csB5b.browserShared.bgTabs.has("bg-4"),
    true,
    "B5c: stale in-flight GET /browser/tabs response must NOT evict newer SSE-delivered bg-4",
  );

  // ---- 3. A4.1: Cross-origin manual URL entry on bg-1 while activeBgTabId=bg-2 must NEVER leak bg-2's shared.bgTitle ----
  const hA41 = createMultiTabWorkbenchHarness({
    native: false,
    activeChatId: "chat_a41",
    onIframeSrcSet(iframe, src) {
      if (src && src.includes("cross-origin.example/landing")) {
        // Simulate real browser cross-origin iframe throwing SecurityError on contentDocument access
        Object.defineProperty(iframe, "contentDocument", {
          configurable: true,
          get() {
            throw new Error("SecurityError: Blocked a frame with origin");
          },
        });
        // Fire load immediately (racing BEFORE any /telemetry SSE broadcast echo)
        iframe.dispatchEvent({ type: "load" });
      } else if (src && src !== "about:blank") {
        iframe.contentDocument.title = src.includes("/beta") ? "Page Beta" : "Page Alpha";
        iframe.dispatchEvent({ type: "load" });
      }
    },
  });

  const csA41 = hA41.wb._automation.getOrCreateChatState("chat_a41");
  hA41.wb.openTab("chat_a41", { kind: "browser", title: "浏览器" });
  await hA41.wb.handleBrowserCommand({
    cmdId: "a41_nav_1",
    chatId: "chat_a41",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    params: { url: "http://127.0.0.1:4201/alpha" },
  });
  await hA41.wb.handleBrowserCommand({
    cmdId: "a41_nav_2",
    chatId: "chat_a41",
    action: "new_tab",
    target: "background",
    tabId: "bg-2",
    params: { url: "http://127.0.0.1:4201/beta" },
  });
  assert.equal(csA41.browserShared.activeBgTabId, "bg-2");
  assert.equal(csA41.browserShared.bgTitle, "Page Beta");

  const a41Tab1 = csA41.tabs.find((t) => hA41.wb._automation.getBrowserTabState("chat_a41", t.id)?.boundBgTabId === "bg-1");
  const a41Tab2 = csA41.tabs.find((t) => hA41.wb._automation.getBrowserTabState("chat_a41", t.id)?.boundBgTabId === "bg-2");
  assert.ok(a41Tab1 && a41Tab2);

  // Switch to bg-1 and manually enter cross-origin URL
  const slotA41 = hA41.wb._automation.getChatSlot("chat_a41");
  slotA41.tabsEl.querySelector(`[data-wb-tab="${a41Tab1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  const a41Pane1 = hA41.wb._automation.getBrowserTabPane("chat_a41", a41Tab1.id)?.paneEl;
  const a41UrlInput = a41Pane1?.querySelector("[data-wb-browser-url]");
  const a41ApiStart = hA41.apiCalls.length;
  a41UrlInput.value = "https://cross-origin.example/landing";
  a41UrlInput.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });

  assert.equal(
    csA41.browserShared.bgTabs.get("bg-1")?.title,
    "cross-origin.example",
    "A4.1: cross-origin bg-1 iframe load must use shortUrlTitle(entry.url), NEVER bg-2's shared.bgTitle",
  );
  assert.equal(a41Tab1.title, "cross-origin.example", "A4.1: bg-1 tab title must be cross-origin.example");
  assert.equal(csA41.browserShared.bgTabs.get("bg-2")?.title, "Page Beta", "A4.1: bg-2 title must remain untouched");
  assert.equal(a41Tab2.title, "Page Beta", "A4.1: bg-2 tab title must remain untouched");
  const a41Bg1Tels = hA41.apiCalls
    .slice(a41ApiStart)
    .filter((c) => c.url.endsWith("/browser/telemetry") && c.body?.tabId === "bg-1");
  assert.ok(a41Bg1Tels.length >= 1, "A4.1: telemetry should be posted for bg-1");
  assert.equal(
    a41Bg1Tels.some((c) => c.body?.navState?.title === "Page Beta"),
    false,
    "A4.1: telemetry for bg-1 must NEVER transmit bg-2's Page Beta title",
  );

  // ---- 4. A4.3: Independent foreground tab entering exact same URL as bgUrl stays in-tab without jumping or leaving orphan blank tab ----
  for (const modeNative of [false, true]) {
    const hA43 = createMultiTabWorkbenchHarness({
      native: modeNative,
      activeChatId: modeNative ? "chat_a43_native" : "chat_a43_web",
    });
    const cid = modeNative ? "chat_a43_native" : "chat_a43_web";
    const csA43 = hA43.wb._automation.getOrCreateChatState(cid);
    hA43.wb.openTab(cid, { kind: "browser", title: "浏览器" });
    hA43.wb.onNativeBrowserActivityEvent({
      phase: "end",
      cmdId: "a43_bg_1",
      chatId: cid,
      action: "navigate",
      target: "background",
      tabId: "bg-1",
      ok: true,
      url: "https://bg.test/alpha",
      title: "Alpha",
      loading: false,
      activeBackgroundTabId: "bg-1",
      backgroundTabs: [{ tabId: "bg-1", url: "https://bg.test/alpha", title: "Alpha", loading: false, active: true, updatedAt: 100 }],
    });
    hA43.wb.onNativeBrowserActivityEvent({
      phase: "end",
      cmdId: "a43_bg_2",
      chatId: cid,
      action: "new_tab",
      target: "background",
      tabId: "bg-2",
      ok: true,
      url: "https://bg.test/beta",
      title: "Beta",
      loading: false,
      activeBackgroundTabId: "bg-2",
      backgroundTabs: [
        { tabId: "bg-1", url: "https://bg.test/alpha", title: "Alpha", loading: false, active: false, updatedAt: 100 },
        { tabId: "bg-2", url: "https://bg.test/beta", title: "Beta", loading: false, active: true, updatedAt: 200 },
      ],
    });
    assert.equal(csA43.browserShared.bgUrl, "https://bg.test/beta");

    // Pause follow by clicking bg-1
    const a43Bg1Tab = csA43.tabs.find((t) => hA43.wb._automation.getBrowserTabState(cid, t.id)?.boundBgTabId === "bg-1");
    const slotA43 = hA43.wb._automation.getChatSlot(cid);
    slotA43.tabsEl.querySelector(`[data-wb-tab="${a43Bg1Tab.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
    assert.equal(csA43.browserShared.bgTabFollowPaused, true);

    // Open a new independent blank foreground browser tab via + / newTab:true
    hA43.wb.openTab(cid, { kind: "browser", title: "浏览器", newTab: true }, { replaceLauncher: false });
    const fgTab = csA43.tabs.find((t) => t.id === csA43.activeTabId);
    const fgBt = hA43.wb._automation.getBrowserTabState(cid, fgTab.id);
    assert.equal(fgBt.boundBgTabId, "");
    assert.equal(fgBt.autoSyncBg, false);
    assert.equal(fgBt.url, "");

    // Enter exact same URL as shared.bgUrl ("https://bg.test/beta") and press Enter
    const fgPane = hA43.wb._automation.getBrowserTabPane(cid, fgTab.id)?.paneEl;
    const fgUrlInput = fgPane?.querySelector("[data-wb-browser-url]");
    const nativeStart = hA43.nativeMessages.length;
    fgUrlInput.value = "https://bg.test/beta";
    fgUrlInput.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });

    assert.equal(csA43.activeTabId, fgTab.id, `A4.3 (${modeNative ? "native" : "web"}): must stay on independent fg tab without jumping`);
    assert.equal(fgBt.url, "https://bg.test/beta", `A4.3 (${modeNative ? "native" : "web"}): fg tab must load target URL directly`);
    assert.equal(fgBt.viewingBackground, false, `A4.3 (${modeNative ? "native" : "web"}): fg tab must stay foreground`);
    assert.equal(fgBt.boundBgTabId, "", `A4.3 (${modeNative ? "native" : "web"}): fg tab must remain unbound`);
    assert.equal(fgTab.title, "bg.test", `A4.3 (${modeNative ? "native" : "web"}): fg tab title must update (not remain blank orphan)`);
    assert.equal(
      csA43.browserShared.bgTabFollowPaused,
      true,
      `A4.3 (${modeNative ? "native" : "web"}): bgTabFollowPaused must NOT be inadvertently reset`,
    );
    if (modeNative) {
      const fgNav = hA43.nativeMessages
        .slice(nativeStart)
        .find((m) => m.action === "navigate" && m.slot !== "background" && !m.bgTabId && m.tabId === fgTab.id);
      assert.equal(fgNav?.url, "https://bg.test/beta", "A4.3 (native): must navigate foreground WKWebView slot for fgTab");
    } else {
      const fgPaneAfter = hA43.wb._automation.getBrowserTabPane(cid, fgTab.id)?.paneEl;
      const fgIframe = fgPaneAfter?.querySelector("[data-wb-browser-iframe]");
      assert.equal(
        fgIframe?.getAttribute("src"),
        "/api/browser-proxy/https/bg.test/beta",
        "A4.3 (web): must render foreground proxied iframe for target URL",
      );
    }
  }
});

test("BrowserBridge foreground activeForegroundTabId tracking and bringToFront/newTab/reuseTab/sameTab native activity contract", async () => {
  const webEvents = [];
  const nativeEvents = [];
  const bridgeEvents = [];
  let nativeClients = 1;
  let webClients = 1;

  const bridge = new BrowserBridge({
    getClientCount: () => webClients,
    broadcastSse: (event, payload) => webEvents.push({ event, payload }),
    getNativeClientCount: () => nativeClients,
    broadcastNativeSse: (event, payload) => nativeEvents.push({ event, payload }),
    onEvent: (type, payload) => bridgeEvents.push({ type, payload }),
    defaultTimeoutMs: 120,
    logger: { log() {}, warn() {}, error() {} },
  });

  // 1. Empty summary exposes activeForegroundTabId: ""
  assert.equal(bridge.getSummary("chat_fg_contract").activeForegroundTabId, "");

  // 2. Foreground telemetry tracks activeForegroundTabId and exposes it in summary & browser_telemetry event
  const telSummary = bridge.ingestTelemetry("chat_fg_contract", {
    source: "foreground",
    tabId: "tab-3",
    navState: { url: "https://fg.example/page1", title: "FG Page 1", loading: false },
  });
  assert.equal(telSummary.activeForegroundTabId, "tab-3");
  assert.equal(bridge.getSummary("chat_fg_contract").activeForegroundTabId, "tab-3");
  const telEv = bridgeEvents.find((e) => e.type === "browser_telemetry");
  assert.equal(telEv?.payload?.activeForegroundTabId, "tab-3");
  assert.equal(telEv?.payload?.summary?.activeForegroundTabId, "tab-3");

  // Background telemetry must NOT overwrite activeForegroundTabId
  bridge.ingestTelemetry("chat_fg_contract", {
    source: "background",
    tabId: "bg-1",
    navState: { url: "https://bg.example/1", title: "BG 1", loading: false },
  });
  assert.equal(bridge.getSummary("chat_fg_contract").activeForegroundTabId, "tab-3");

  // 3. Explicit foreground navigate with bringToFront/newTab/reuseTab emits them in start & end browser_native_activity
  const webStartIdx = webEvents.length;
  const pNav = bridge.dispatchCommand("chat_fg_contract", {
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    newTab: true,
    params: { url: "https://fg.example/login" },
  });
  const navNativeCmd = nativeEvents[nativeEvents.length - 1].payload;
  assert.equal(navNativeCmd.target, "foreground");
  assert.equal(navNativeCmd.tabId, "fg-1", "foreground newTab without explicit tabId must pre-allocate fg-1");
  assert.equal(navNativeCmd.bringToFront, true);
  assert.equal(navNativeCmd.newTab, true);

  const navStartAct = webEvents
    .slice(webStartIdx)
    .find((e) => e.event === "browser_native_activity" && e.payload.phase === "start");
  assert.ok(navStartAct);
  assert.equal(navStartAct.payload.tabId, "fg-1", "browser_native_activity(start) must receive pre-allocated fg-1");
  assert.equal(navStartAct.payload.bringToFront, true);
  assert.equal(navStartAct.payload.newTab, true);
  assert.equal(navStartAct.payload.reuseTab, false);
  assert.equal(navStartAct.payload.activeForegroundTabId, "fg-1");
  assert.ok(Array.isArray(navStartAct.payload.foregroundTabs));
  assert.ok(navStartAct.payload.foregroundTabs.some((t) => t.tabId === "fg-1" && t.active === true));
  assert.ok(navStartAct.payload.foregroundTabs.some((t) => t.tabId === "tab-3" && t.active === false));

  bridge.resolveCommandResult(navNativeCmd.cmdId, {
    ok: true,
    target: "foreground",
    tabId: "tab-4",
    result: { url: "https://fg.example/login", title: "Login", loading: false },
  });
  await pNav;
  assert.equal(bridge.getSummary("chat_fg_contract").activeForegroundTabId, "tab-4");

  const navEndAct = webEvents
    .slice(webStartIdx)
    .find((e) => e.event === "browser_native_activity" && e.payload.phase === "end");
  assert.ok(navEndAct);
  assert.equal(navEndAct.payload.tabId, "tab-4");
  assert.equal(navEndAct.payload.activeForegroundTabId, "tab-4");
  assert.equal(navEndAct.payload.bringToFront, true);
  assert.equal(navEndAct.payload.newTab, true);
  assert.equal(navEndAct.payload.reuseTab, false);

  // 4. CLI non-silent foreground navigate/new_tab/switch_tab default bringToFront=true; sameTab maps to reuseTab=true
  for (const spec of [
    { action: "navigate", params: { url: "https://fg.example/cli" }, sameTab: true, expNewTab: false, expReuse: true },
    { action: "new_tab", params: { url: "https://fg.example/new" }, expNewTab: true, expReuse: false },
    { action: "switch_tab", tabId: "tab-3", params: { tabId: "tab-3" }, expNewTab: false, expReuse: false },
  ]) {
    const idx = webEvents.length;
    const p = bridge.dispatchCommand("chat_fg_contract", {
      action: spec.action,
      target: "foreground",
      tabId: spec.tabId || "",
      sameTab: Boolean(spec.sameTab),
      params: spec.params,
    });
    const cmd = nativeEvents[nativeEvents.length - 1].payload;
    const startEv = webEvents.slice(idx).find((e) => e.event === "browser_native_activity" && e.payload.phase === "start");
    assert.equal(startEv.payload.bringToFront, true, `${spec.action} foreground CLI must default bringToFront=true`);
    assert.equal(startEv.payload.newTab, spec.expNewTab);
    assert.equal(startEv.payload.reuseTab, spec.expReuse);

    bridge.resolveCommandResult(cmd.cmdId, {
      ok: true,
      target: "foreground",
      tabId: spec.tabId || "tab-5",
      result: { url: spec.params.url || "https://fg.example/page1", title: "OK", loading: false },
    });
    await p;
    const endEv = webEvents.slice(idx).find((e) => e.event === "browser_native_activity" && e.payload.phase === "end");
    assert.equal(endEv.payload.bringToFront, true);
    assert.equal(endEv.payload.tabId, spec.tabId || "tab-5");
    assert.equal(endEv.payload.activeForegroundTabId, spec.tabId || "tab-5");
  }

  // 5. Explicit bringToFront=false overrides foreground nav default; non-nav foreground click defaults bringToFront=false
  {
    const idx = webEvents.length;
    const pNoFront = bridge.dispatchCommand("chat_fg_contract", {
      action: "navigate",
      target: "foreground",
      bringToFront: false,
      params: { url: "https://fg.example/quiet" },
    });
    const cmd = nativeEvents[nativeEvents.length - 1].payload;
    bridge.resolveCommandResult(cmd.cmdId, { ok: true, target: "foreground", tabId: "tab-3", result: { url: "https://fg.example/quiet" } });
    await pNoFront;
    const acts = webEvents.slice(idx).filter((e) => e.event === "browser_native_activity");
    assert.equal(acts.length, 2);
    assert.equal(acts[0].payload.bringToFront, false);
    assert.equal(acts[1].payload.bringToFront, false);
  }
  {
    const idx = webEvents.length;
    const pClick = bridge.dispatchCommand("chat_fg_contract", {
      action: "click",
      target: "foreground",
      tabId: "tab-3",
      params: { selector: "#btn" },
    });
    const cmd = nativeEvents[nativeEvents.length - 1].payload;
    bridge.resolveCommandResult(cmd.cmdId, { ok: true, target: "foreground", tabId: "tab-3", result: { clicked: true } });
    await pClick;
    const acts = webEvents.slice(idx).filter((e) => e.event === "browser_native_activity");
    assert.equal(acts[0].payload.bringToFront, false);
    assert.equal(acts[1].payload.bringToFront, false);
  }

  // 6. Silent foreground probe does NOT overwrite existing activeForegroundTabId, but backfills when empty
  {
    const pSilent = bridge.dispatchCommand("chat_fg_contract", {
      action: "eval",
      target: "foreground",
      tabId: "tab-99",
      silent: true,
      params: { expression: "1" },
    });
    const cmd = nativeEvents[nativeEvents.length - 1].payload;
    bridge.resolveCommandResult(cmd.cmdId, { ok: true, target: "foreground", tabId: "tab-99", result: { value: 1 } });
    await pSilent;
    assert.equal(bridge.getSummary("chat_fg_contract").activeForegroundTabId, "tab-3", "silent probe must not clobber existing activeForegroundTabId");

    // Empty chat bucket gets backfilled safely
    const pSilentFill = bridge.dispatchCommand("chat_fg_fresh", {
      action: "eval",
      target: "foreground",
      silent: true,
      params: { expression: "1" },
    });
    const cmdFill = nativeEvents[nativeEvents.length - 1].payload;
    // Create bucket first (e.g. from background telemetry) so silent backfill can populate empty activeForegroundTabId
    bridge.ingestTelemetry("chat_fg_fresh", { source: "background", tabId: "bg-1", navState: { url: "https://bg.test/" } });
    bridge.resolveCommandResult(cmdFill.cmdId, { ok: true, target: "foreground", tabId: "tab-1", result: { value: 1 } });
    await pSilentFill;
    assert.equal(bridge.getSummary("chat_fg_fresh").activeForegroundTabId, "tab-1");
  }

  // 7. Web fallback channel preserves bringToFront/newTab/reuseTab/sameTab on browser_cmd
  nativeClients = 0;
  const webFallbackIdx = webEvents.length;
  const pWeb = bridge.dispatchCommand("chat_fg_contract", {
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    reuseTab: true,
    params: { url: "https://fg.example/web" },
  });
  const webCmd = webEvents.slice(webFallbackIdx).find((e) => e.event === "browser_cmd");
  assert.ok(webCmd);
  assert.equal(webCmd.payload.bringToFront, true);
  assert.equal(webCmd.payload.reuseTab, true);
  bridge.resolveCommandResult(webCmd.payload.cmdId, { ok: true, target: "foreground", tabId: "tab-6", result: { url: "https://fg.example/web" } });
  await pWeb;
  assert.equal(bridge.getSummary("chat_fg_contract").activeForegroundTabId, "tab-6");
});

test("CollabChatManager browser_open(foreground:true) and AdminServer SSE passthrough bringToFront/newTab/reuseTab/activeForegroundTabId", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fg-open-e2e-"));
  const appDir = path.join(rootDir, "app");
  fs.mkdirSync(appDir, { recursive: true });

  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: { allowAllSessions: true, agent: { cwd: appDir } },
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  const openSseStream = (pathname) =>
    new Promise((resolve, reject) => {
      const events = [];
      const req = http.get(`${base}${pathname}`, (res) => {
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let sep;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const rawBlock = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            let eventName = "message";
            const dataLines = [];
            for (const line of rawBlock.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length) {
              try {
                events.push({ event: eventName, data: JSON.parse(dataLines.join("\n")) });
              } catch {}
            }
          }
        });
        resolve({ req, res, events });
      });
      req.on("error", reject);
    });

  let nativeStream = null;
  let webStream = null;
  try {
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "FG Open E2E", defaultCwd: appDir }),
      })
    ).json();
    const chatId = createRes.chat.id;
    const chatObj = admin.collabChats._requireChat(chatId);
    const actor = chatObj.members[0];

    nativeStream = await openSseStream("/api/native-browser/events");
    webStream = await openSseStream("/api/events");
    await waitForCondition(() => nativeStream.events.some((e) => e.event === "ready"));
    await waitForCondition(() => webStream.events.some((e) => e.event === "status"));

    // 1. browser_open(foreground: true, newTab: true) passes bringToFront: true & newTab: true through SSE
    const openFgP = admin.collabChats._executeGroupAction(chatObj, actor, {
      type: "browser_open",
      url: "https://sso.example/login",
      title: "SSO",
      foreground: true,
      newTab: true,
    }, null);
    await waitForCondition(() => nativeStream.events.some((e) => e.event === "browser_cmd" && e.data?.target === "foreground"));
    const fgCmd = nativeStream.events.find((e) => e.event === "browser_cmd" && e.data?.target === "foreground");
    assert.equal(fgCmd.data.tabId, "fg-1");
    assert.equal(fgCmd.data.bringToFront, true);
    assert.equal(fgCmd.data.newTab, true);

    await waitForCondition(() =>
      webStream.events.some((e) => e.event === "browser_native_activity" && e.data?.cmdId === fgCmd.data.cmdId && e.data?.phase === "start"),
    );
    const fgStart = webStream.events.find(
      (e) => e.event === "browser_native_activity" && e.data?.cmdId === fgCmd.data.cmdId && e.data?.phase === "start",
    );
    assert.equal(fgStart.data.tabId, "fg-1");
    assert.equal(fgStart.data.bringToFront, true);
    assert.equal(fgStart.data.newTab, true);
    assert.equal(fgStart.data.reuseTab, false);
    assert.equal(fgStart.data.activeForegroundTabId, "fg-1");
    assert.ok(Array.isArray(fgStart.data.foregroundTabs));
    assert.ok(fgStart.data.foregroundTabs.some((t) => t.tabId === "fg-1" && t.active === true));

    await fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cmdId: fgCmd.data.cmdId,
        ok: true,
        target: "foreground",
        tabId: "tab-11",
        result: { url: "https://sso.example/login", title: "SSO", loading: false },
      }),
    });
    const openFgRes = await openFgP;
    assert.equal(openFgRes.ok, true);

    await waitForCondition(() =>
      webStream.events.some((e) => e.event === "browser_native_activity" && e.data?.cmdId === fgCmd.data.cmdId && e.data?.phase === "end"),
    );
    const fgEnd = webStream.events.find(
      (e) => e.event === "browser_native_activity" && e.data?.cmdId === fgCmd.data.cmdId && e.data?.phase === "end",
    );
    assert.equal(fgEnd.data.tabId, "tab-11");
    assert.equal(fgEnd.data.activeForegroundTabId, "tab-11");
    assert.equal(fgEnd.data.bringToFront, true);
    assert.equal(fgEnd.data.newTab, true);

    // 2. GET /browser/tabs exposes activeForegroundTabId
    const tabsRes = await (await fetch(`${base}/api/chats/${chatId}/browser/tabs`)).json();
    assert.equal(tabsRes.ok, true);
    assert.equal(tabsRes.activeForegroundTabId, "tab-11");
    assert.equal(tabsRes.summary.activeForegroundTabId, "tab-11");

    // 3. browser_open(foreground: false) does NOT set bringToFront
    const openBgP = admin.collabChats._executeGroupAction(chatObj, actor, {
      type: "browser_open",
      url: "https://bg-only.example/",
      foreground: false,
    }, null);
    await waitForCondition(() => nativeStream.events.some((e) => e.event === "browser_cmd" && e.data?.target === "background"));
    const bgCmd = nativeStream.events.find((e) => e.event === "browser_cmd" && e.data?.target === "background");
    await waitForCondition(() =>
      webStream.events.some((e) => e.event === "browser_native_activity" && e.data?.cmdId === bgCmd.data.cmdId && e.data?.phase === "start"),
    );
    const bgStart = webStream.events.find(
      (e) => e.event === "browser_native_activity" && e.data?.cmdId === bgCmd.data.cmdId && e.data?.phase === "start",
    );
    assert.equal(bgStart.data.bringToFront, false);
    assert.equal(bgStart.data.activeForegroundTabId, "tab-11");

    await fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cmdId: bgCmd.data.cmdId,
        ok: true,
        target: "background",
        tabId: bgCmd.data.tabId,
        result: { url: "https://bg-only.example/", title: "BG", loading: false },
      }),
    });
    await openBgP;
  } finally {
    nativeStream?.req?.destroy?.();
    webStream?.req?.destroy?.();
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("P0-1: BrowserBridge pre-allocates unique per-chat fg-N tabIds on foreground newTab/new_tab and clears stale activeForegroundTabId on empty-tabId foreground updates", async () => {
  const webEvents = [];
  const nativeEvents = [];
  const bridgeEvents = [];
  const bridge = new BrowserBridge({
    getClientCount: () => 1,
    broadcastSse: (event, payload) => webEvents.push({ event, payload }),
    getNativeClientCount: () => 1,
    broadcastNativeSse: (event, payload) => nativeEvents.push({ event, payload }),
    onEvent: (type, payload) => bridgeEvents.push({ type, payload }),
    defaultTimeoutMs: 200,
    logger: { log() {}, warn() {}, error() {} },
  });

  // 1. Seed existing foreground tab-1 on meta.appinn.net
  bridge.ingestTelemetry("chat_p0", {
    source: "foreground",
    tabId: "tab-1",
    navState: { url: "https://meta.appinn.net/", title: "Appinn", loading: false },
  });
  assert.equal(bridge.getSummary("chat_p0").activeForegroundTabId, "tab-1");

  // 2. Two consecutive concurrent foreground newTab:true commands pre-allocate distinct fg-1 & fg-2 without overwriting each other
  const webIdx1 = webEvents.length;
  const pNew1 = bridge.dispatchCommand("chat_p0", {
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    newTab: true,
    params: { url: "https://peerlist.io/" },
  });
  const cmd1 = nativeEvents[nativeEvents.length - 1].payload;
  const start1 = webEvents.slice(webIdx1).find((e) => e.event === "browser_native_activity" && e.payload.phase === "start");
  assert.equal(cmd1.tabId, "fg-1");
  assert.equal(start1.payload.tabId, "fg-1");
  assert.equal(start1.payload.bringToFront, true);
  assert.equal(start1.payload.newTab, true);

  const webIdx2 = webEvents.length;
  const pNew2 = bridge.dispatchCommand("chat_p0", {
    action: "new_tab",
    target: "foreground",
    params: {},
  });
  const cmd2 = nativeEvents[nativeEvents.length - 1].payload;
  const start2 = webEvents.slice(webIdx2).find((e) => e.event === "browser_native_activity" && e.payload.phase === "start");
  assert.equal(cmd2.tabId, "fg-2");
  assert.equal(start2.payload.tabId, "fg-2");
  assert.equal(start2.payload.url, "", "blank foreground new_tab must not inherit previous tab URL as startUrl");

  // Per-chat sequence isolation: another chat starts at fg-1
  const pOther = bridge.dispatchCommand("chat_other", {
    action: "navigate",
    target: "foreground",
    newTab: true,
    params: { url: "https://example.org/" },
  });
  const cmdOther = nativeEvents[nativeEvents.length - 1].payload;
  assert.equal(cmdOther.tabId, "fg-1");
  bridge.resolveCommandResult(cmdOther.cmdId, { ok: true, target: "foreground", result: { url: "https://example.org/" } });
  await pOther;
  assert.equal(bridge.getSummary("chat_other").activeForegroundTabId, "fg-1");

  // Resolving cmd1 & cmd2 without explicit tabId in result still preserves pre-allocated fg-1 / fg-2
  bridge.resolveCommandResult(cmd1.cmdId, {
    ok: true,
    target: "foreground",
    result: { url: "https://peerlist.io/", title: "Peerlist", loading: false },
  });
  await pNew1;
  assert.equal(bridge.getSummary("chat_p0").activeForegroundTabId, "fg-1");
  assert.equal(bridge.getSummary("chat_p0").foregroundNavState.url, "https://peerlist.io/");

  bridge.resolveCommandResult(cmd2.cmdId, {
    ok: true,
    target: "foreground",
    result: { url: "about:blank", title: "", loading: false },
  });
  const res2 = await pNew2;
  assert.equal(res2.tabId, "fg-2");
  assert.equal(bridge.getSummary("chat_p0").activeForegroundTabId, "fg-2");

  // Pre-existing explicit fg-3 is skipped by next auto-allocation (gets fg-4)
  bridge.ingestTelemetry("chat_p0", {
    source: "foreground",
    tabId: "fg-3",
    navState: { url: "https://manual-fg3.example/", title: "FG3", loading: false },
  });
  const pSkip = bridge.dispatchCommand("chat_p0", {
    action: "navigate",
    target: "foreground",
    newTab: true,
    params: { url: "https://auto-fg4.example/" },
  });
  const cmdSkip = nativeEvents[nativeEvents.length - 1].payload;
  assert.equal(cmdSkip.tabId, "fg-4");
  bridge.resolveCommandResult(cmdSkip.cmdId, { ok: true, target: "foreground", result: { url: "https://auto-fg4.example/" } });
  await pSkip;

  // 3. Non-active foreground telemetry without makeActive must NOT overwrite activeForegroundTabId; explicit makeActive switches it, then empty-tabId foreground telemetry clears it
  bridge.ingestTelemetry("chat_p0", {
    source: "foreground",
    tabId: "tab-1",
    navState: { url: "https://meta.appinn.net/", title: "Appinn", loading: false },
  });
  assert.equal(bridge.getSummary("chat_p0").activeForegroundTabId, "fg-4");

  bridge.ingestTelemetry("chat_p0", {
    source: "foreground",
    tabId: "tab-1",
    navState: { url: "https://meta.appinn.net/", title: "Appinn", loading: false, makeActive: true },
  });
  assert.equal(bridge.getSummary("chat_p0").activeForegroundTabId, "tab-1");

  // Console-only empty-tabId telemetry without navState must NOT clear activeForegroundTabId
  bridge.ingestTelemetry("chat_p0", {
    source: "foreground",
    tabId: "",
    events: [{ category: "console", level: "log", text: "hello", ts: Date.now() }],
  });
  assert.equal(bridge.getSummary("chat_p0").activeForegroundTabId, "tab-1");

  // Empty-tabId foreground navState update clears stale activeForegroundTabId to ""
  const evBeforeClear = bridgeEvents.length;
  const clearedTelSummary = bridge.ingestTelemetry("chat_p0", {
    source: "foreground",
    tabId: "",
    navState: { url: "https://peerlist.io/", title: "Peerlist", loading: false },
  });
  assert.equal(clearedTelSummary.activeForegroundTabId, "");
  assert.equal(clearedTelSummary.foregroundNavState.url, "https://peerlist.io/");
  const clearTelEv = bridgeEvents.slice(evBeforeClear).find((e) => e.type === "browser_telemetry");
  assert.equal(clearTelEv?.payload?.activeForegroundTabId, "");
  assert.equal(clearTelEv?.payload?.summary?.activeForegroundTabId, "");

  // 4. Empty-tabId foreground resolveCommandResult updating foregroundNavState MUST clear stale activeForegroundTabId
  bridge.ingestTelemetry("chat_p0", {
    source: "foreground",
    tabId: "tab-1",
    navState: { url: "https://meta.appinn.net/", title: "Appinn", loading: false },
  });
  assert.equal(bridge.getSummary("chat_p0").activeForegroundTabId, "tab-1");

  const webIdxOrphan = webEvents.length;
  const pOrphanNav = bridge.dispatchCommand("chat_p0", {
    action: "navigate",
    target: "foreground",
    params: { url: "https://peerlist.io/launch" },
  });
  const cmdOrphan = nativeEvents[nativeEvents.length - 1].payload;
  assert.equal(cmdOrphan.tabId, "");
  bridge.resolveCommandResult(cmdOrphan.cmdId, {
    ok: true,
    target: "foreground",
    tabId: "",
    result: { url: "https://peerlist.io/launch", title: "Peerlist Launch", loading: false },
  });
  await pOrphanNav;
  assert.equal(bridge.getSummary("chat_p0").foregroundNavState.url, "https://peerlist.io/launch");
  assert.equal(bridge.getSummary("chat_p0").activeForegroundTabId, "", "empty-tabId foreground resolveCommandResult must clear stale activeForegroundTabId");
  const orphanEnd = webEvents
    .slice(webIdxOrphan)
    .find((e) => e.event === "browser_native_activity" && e.payload.phase === "end");
  assert.equal(orphanEnd?.payload?.tabId, "");
  assert.equal(orphanEnd?.payload?.activeForegroundTabId, "");
});

test("BrowserBridge foregroundTabs snapshot, anti-crosstalk telemetry, makeActive switch, MAX_FOREGROUND_TABS LRU eviction, and closeForegroundTabRecord", async () => {
  assert.equal(MAX_FOREGROUND_TABS, 12);

  const webEvents = [];
  const nativeEvents = [];
  const bridgeEvents = [];
  const bridge = new BrowserBridge({
    getClientCount: () => 1,
    broadcastSse: (event, payload) => webEvents.push({ event, payload }),
    getNativeClientCount: () => 1,
    broadcastNativeSse: (event, payload) => nativeEvents.push({ event, payload }),
    onEvent: (type, payload) => bridgeEvents.push({ type, payload }),
    defaultTimeoutMs: 200,
    logger: { log() {}, warn() {}, error() {} },
  });

  const cid = "chat_fg_snap";
  assert.deepEqual(bridge.getSummary(cid).foregroundTabs, []);
  assert.deepEqual(bridge.getForegroundTabs(cid).foregroundTabs, []);

  // 1. Dispatch 4 foreground tabs; fg-4 becomes active immediately on dispatch
  for (const [idx, url] of [
    "https://fg1.example/a",
    "https://fg2.example/b",
    "https://fg3.example/c",
    "https://fg4.example/d",
  ].entries()) {
    const n = idx + 1;
    const p = bridge.dispatchCommand(cid, {
      action: "navigate",
      target: "foreground",
      newTab: true,
      params: { url },
    });
    const cmd = nativeEvents.at(-1).payload;
    assert.equal(cmd.tabId, `fg-${n}`);
    assert.equal(bridge.getSummary(cid).activeForegroundTabId, `fg-${n}`);
    assert.equal(bridge.getSummary(cid).foregroundNavState.url, url);
    assert.equal(bridge.getSummary(cid).foregroundNavState.loading, true);

    bridge.resolveCommandResult(cmd.cmdId, {
      ok: true,
      target: "foreground",
      tabId: `fg-${n}`,
      result: { url, title: `FG ${n}`, loading: false },
    });
    await p;
  }

  const snap4 = bridge.getSummary(cid);
  assert.equal(snap4.activeForegroundTabId, "fg-4");
  assert.equal(snap4.foregroundNavState.url, "https://fg4.example/d");
  assert.equal(snap4.foregroundTabs.length, 4);
  assert.equal(snap4.foregroundTabs.find((t) => t.tabId === "fg-4")?.active, true);
  assert.equal(snap4.foregroundTabs.find((t) => t.tabId === "fg-2")?.active, false);
  assert.deepEqual(snap4.backgroundTabs, []);

  // 2. Anti-crosstalk: non-active fg-2 & fg-3 telemetry updates their foregroundTabs records WITHOUT overwriting activeForegroundTabId or foregroundNavState
  const telEvIdx = bridgeEvents.length;
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-2",
    navState: { url: "https://fg2.example/background-redirect", title: "FG 2 Updated", loading: false },
  });
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-3",
    events: [{ category: "console", level: "log", text: "fg-3 tick", ts: Date.now() }],
  });

  const afterCrosstalk = bridge.getSummary(cid);
  assert.equal(afterCrosstalk.activeForegroundTabId, "fg-4", "inactive fg-2/fg-3 telemetry must NEVER clobber activeForegroundTabId");
  assert.equal(afterCrosstalk.foregroundNavState.url, "https://fg4.example/d", "inactive fg-2 telemetry must NEVER overwrite foregroundNavState.url");
  assert.equal(afterCrosstalk.foregroundNavState.title, "FG 4");
  assert.equal(afterCrosstalk.foregroundTabs.find((t) => t.tabId === "fg-2")?.url, "https://fg2.example/background-redirect");
  assert.equal(afterCrosstalk.foregroundTabs.find((t) => t.tabId === "fg-2")?.title, "FG 2 Updated");
  assert.equal(afterCrosstalk.foregroundTabs.find((t) => t.tabId === "fg-2")?.active, false);

  const fg2TelEv = bridgeEvents.slice(telEvIdx).find((e) => e.type === "browser_telemetry" && e.payload.tabId === "fg-2");
  assert.equal(fg2TelEv?.payload?.activeForegroundTabId, "fg-4");
  assert.equal(fg2TelEv?.payload?.foregroundTabs?.find((t) => t.tabId === "fg-2")?.url, "https://fg2.example/background-redirect");
  assert.equal(fg2TelEv?.payload?.foregroundTabs?.find((t) => t.tabId === "fg-4")?.active, true);

  // 3. Explicit makeActive: true switches activeForegroundTabId and foregroundNavState cleanly
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-2",
    navState: { url: "https://fg2.example/background-redirect", title: "FG 2 Updated", loading: false, makeActive: true },
  });
  const afterActivate = bridge.getSummary(cid);
  assert.equal(afterActivate.activeForegroundTabId, "fg-2");
  assert.equal(afterActivate.foregroundNavState.url, "https://fg2.example/background-redirect");
  assert.equal(afterActivate.foregroundNavState.title, "FG 2 Updated");
  assert.equal(afterActivate.foregroundTabs.find((t) => t.tabId === "fg-2")?.active, true);
  assert.equal(afterActivate.foregroundTabs.find((t) => t.tabId === "fg-4")?.active, false);

  // 4. Silent foreground resolveCommandResult updates fg-3 record without clobbering active fg-2
  const pSilentFg3 = bridge.dispatchCommand(cid, {
    action: "state",
    target: "foreground",
    tabId: "fg-3",
    silent: true,
    params: {},
  });
  const silentCmd = nativeEvents.at(-1).payload;
  bridge.resolveCommandResult(silentCmd.cmdId, {
    ok: true,
    target: "foreground",
    tabId: "fg-3",
    result: { url: "https://fg3.example/silent-state", title: "FG 3 Silent", loading: false },
  });
  await pSilentFg3;
  assert.equal(bridge.getSummary(cid).activeForegroundTabId, "fg-2");
  assert.equal(bridge.getSummary(cid).foregroundNavState.url, "https://fg2.example/background-redirect");
  assert.equal(bridge.getSummary(cid).foregroundTabs.find((t) => t.tabId === "fg-3")?.url, "https://fg3.example/silent-state");

  // 5. close_tab on foreground removes tab via closeForegroundTabRecord and falls back to MRU remaining tab
  const pCloseFg2 = bridge.dispatchCommand(cid, {
    action: "close_tab",
    target: "foreground",
    tabId: "fg-2",
    params: { tabId: "fg-2" },
  });
  const closeCmd = nativeEvents.at(-1).payload;
  bridge.resolveCommandResult(closeCmd.cmdId, {
    ok: true,
    target: "foreground",
    tabId: "fg-2",
    result: { closedTabId: "fg-2" },
  });
  const closeRes = await pCloseFg2;
  assert.equal(closeRes.closed, true);
  assert.equal(closeRes.closedTabId, "fg-2");
  assert.equal(closeRes.foregroundTabs.some((t) => t.tabId === "fg-2"), false);
  assert.ok(closeRes.activeForegroundTabId && closeRes.activeForegroundTabId !== "fg-2");
  assert.ok(
    bridgeEvents.some((e) => e.type === "browser_tab_closed" && e.payload.tabId === "fg-2" && e.payload.target === "foreground"),
  );

  // 6. LRU eviction enforces MAX_FOREGROUND_TABS = 12 while ALWAYS protecting activeForegroundTabId
  const cidLru = "chat_fg_lru";
  bridge.ingestTelemetry(cidLru, {
    source: "foreground",
    tabId: "fg-keep-active",
    navState: { url: "https://keep.example/", title: "Keep Active", loading: false, makeActive: true },
  });
  // Make fg-keep-active have the oldest lastAccessedAt to prove protection is explicit, not accidental
  const lruBucket = bridge._getBucket(cidLru);
  lruBucket.foregroundTabs.get("fg-keep-active").lastAccessedAt = 1;
  lruBucket.foregroundTabs.get("fg-keep-active").createdAt = 1;
  for (let i = 1; i <= MAX_FOREGROUND_TABS + 3; i++) {
    bridge.ingestTelemetry(cidLru, {
      source: "foreground",
      tabId: `fg-extra-${i}`,
      navState: { url: `https://extra.example/${i}`, title: `Extra ${i}`, loading: false },
    });
    const rec = lruBucket.foregroundTabs.get(`fg-extra-${i}`);
    if (rec) {
      rec.lastAccessedAt = 100 + i;
      rec.createdAt = 100 + i;
    }
  }
  const lruTabs = bridge.getForegroundTabs(cidLru);
  assert.equal(lruTabs.foregroundTabs.length, MAX_FOREGROUND_TABS);
  assert.equal(lruTabs.activeForegroundTabId, "fg-keep-active");
  assert.ok(
    lruTabs.foregroundTabs.some((t) => t.tabId === "fg-keep-active" && t.active === true),
    "activeForegroundTabId must NEVER be evicted during foreground LRU cleanup",
  );

  // 7. Closing the last foreground tab clears foregroundNavState & activeForegroundTabId, falling back navState to backgroundNavState
  const cidLast = "chat_fg_last_close";
  bridge.ingestTelemetry(cidLast, {
    source: "background",
    tabId: "bg-1",
    navState: { url: "https://bg-fallback.example/", title: "BG Fallback", loading: false },
  });
  bridge.ingestTelemetry(cidLast, {
    source: "foreground",
    tabId: "fg-only",
    navState: { url: "https://fg-only.example/", title: "FG Only", loading: false },
  });
  assert.equal(bridge.getSummary(cidLast).url, "https://fg-only.example/");
  const closedLast = bridge.closeForegroundTabRecord(cidLast, "fg-only");
  assert.equal(closedLast.closed, true);
  assert.equal(closedLast.activeForegroundTabId, "");
  assert.deepEqual(closedLast.foregroundTabs, []);
  assert.equal(closedLast.summary.foregroundNavState.url, "");
  assert.equal(closedLast.summary.url, "https://bg-fallback.example/");

  bridge.close();
});

test("AdminServer GET /browser/tabs, action=tabs, DELETE /browser/tabs/:tabId?target=foreground (and auto-detect), and Swift handleSyncBounds foreground makeActive contract", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-fg-tabs-api-"));
  const appDir = path.join(rootDir, "app");
  fs.mkdirSync(appDir, { recursive: true });

  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: { allowAllSessions: true, agent: { cwd: appDir } },
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  const openSseStream = (pathname) =>
    new Promise((resolve, reject) => {
      const events = [];
      const req = http.get(`${base}${pathname}`, (res) => {
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let sep;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const rawBlock = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            let eventName = "message";
            const dataLines = [];
            for (const line of rawBlock.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length) {
              try {
                events.push({ event: eventName, data: JSON.parse(dataLines.join("\n")) });
              } catch {}
            }
          }
        });
        resolve({ req, res, events });
      });
      req.on("error", reject);
    });

  let webStream = null;
  try {
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "FG Tabs API", defaultCwd: appDir }),
      })
    ).json();
    const chatId = createRes.chat.id;
    webStream = await openSseStream("/api/events");
    await waitForCondition(() => webStream.events.some((e) => e.event === "status"));

    // Seed bg-1 and two foreground tabs fg-1, fg-2 (fg-2 active via makeActive: true)
    await fetch(`${base}/api/chats/${chatId}/browser/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "background",
        tabId: "bg-1",
        navState: { url: "https://bg.example/1", title: "BG 1", loading: false },
      }),
    });
    await fetch(`${base}/api/chats/${chatId}/browser/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "foreground",
        tabId: "fg-1",
        navState: { url: "https://fg.example/1", title: "FG 1", loading: false },
      }),
    });
    await fetch(`${base}/api/chats/${chatId}/browser/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "foreground",
        tabId: "fg-2",
        navState: { url: "https://fg.example/2", title: "FG 2", loading: false, makeActive: true },
      }),
    });

    // 1. GET /browser/tabs returns foregroundTabs + activeForegroundTabId while keeping tabs as backgroundTabs
    const getTabs = await (await fetch(`${base}/api/chats/${chatId}/browser/tabs`)).json();
    assert.equal(getTabs.ok, true);
    assert.equal(getTabs.activeForegroundTabId, "fg-2");
    assert.equal(getTabs.foregroundTabs.length, 2);
    assert.equal(getTabs.foregroundTabs.find((t) => t.tabId === "fg-2")?.active, true);
    assert.equal(getTabs.activeBackgroundTabId, "bg-1");
    assert.equal(getTabs.tabs.length, 1);
    assert.equal(getTabs.tabs[0].tabId, "bg-1");
    assert.equal(getTabs.summary.foregroundTabs.length, 2);

    // 2. POST /browser/command { action: "tabs" } returns foregroundTabs + activeForegroundTabId
    const cmdTabs = await (
      await fetch(`${base}/api/chats/${chatId}/browser/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "tabs" }),
      })
    ).json();
    assert.equal(cmdTabs.ok, true);
    assert.equal(cmdTabs.result.activeForegroundTabId, "fg-2");
    assert.equal(cmdTabs.result.foregroundTabs.length, 2);
    assert.equal(cmdTabs.result.tabs.length, 1);
    assert.equal(cmdTabs.result.tabs[0].tabId, "bg-1");

    // 3. DELETE /browser/tabs/fg-2?target=foreground closes fg-2, falls back to fg-1, keeps bg-1, and broadcasts cleanup browser_telemetry
    const evStart1 = webStream.events.length;
    const delFg2 = await (
      await fetch(`${base}/api/chats/${chatId}/browser/tabs/fg-2?target=foreground`, { method: "DELETE" })
    ).json();
    assert.equal(delFg2.ok, true);
    assert.equal(delFg2.closed, true);
    assert.equal(delFg2.closedTabId, "fg-2");
    assert.equal(delFg2.activeForegroundTabId, "fg-1");
    assert.equal(delFg2.foregroundTabs.length, 1);
    assert.equal(delFg2.foregroundTabs[0].tabId, "fg-1");
    assert.equal(delFg2.foregroundTabs[0].active, true);
    assert.equal(delFg2.tabs.length, 1);
    assert.equal(delFg2.tabs[0].tabId, "bg-1");

    await waitForCondition(() =>
      webStream.events
        .slice(evStart1)
        .some((e) => e.event === "browser_telemetry" && e.data?.source === "foreground" && e.data?.closedTabId === "fg-2"),
    );
    const cleanEv1 = webStream.events
      .slice(evStart1)
      .find((e) => e.event === "browser_telemetry" && e.data?.source === "foreground" && e.data?.closedTabId === "fg-2");
    assert.equal(cleanEv1?.data?.activeForegroundTabId, "fg-1");
    assert.deepEqual(
      cleanEv1?.data?.foregroundTabs?.map((t) => t.tabId),
      ["fg-1"],
    );

    // 4. DELETE /browser/tabs/fg-1 WITHOUT ?target auto-detects foreground tab when absent from backgroundTabs
    const evStart2 = webStream.events.length;
    const delFg1 = await (await fetch(`${base}/api/chats/${chatId}/browser/tabs/fg-1`, { method: "DELETE" })).json();
    assert.equal(delFg1.ok, true);
    assert.equal(delFg1.closed, true);
    assert.equal(delFg1.activeForegroundTabId, "");
    assert.deepEqual(delFg1.foregroundTabs, []);
    assert.equal(delFg1.tabs.length, 1, "background tabs must remain untouched when auto-deleting foreground tab");
    assert.equal(delFg1.tabs[0].tabId, "bg-1");

    await waitForCondition(() =>
      webStream.events
        .slice(evStart2)
        .some((e) => e.event === "browser_telemetry" && e.data?.source === "foreground" && e.data?.closedTabId === "fg-1"),
    );

    // 5. Swift static contracts:
    //    - P1-B1: handleSyncBounds resolves valid non-empty/non-about:blank URL (skips blank), uses forceDirectServerSync: true on context switch and forceDirectServerSync: false on reveal of same tab
    //    - P1-B3: executeAgentCommand target == .foreground handles case "close_tab" via teardownBrowserSlot and returns closedTabId / activeTabId / activeForegroundTabId
    const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");
    assert.match(
      swiftSrc,
      /private func handleSyncBounds\(_ dict: \[String: Any\]\)[\s\S]*?let foregroundContextSwitched = tabId != prevBrowserTabId[\s\S]*?prevDisplayedSlotSource != \.foreground[\s\S]*?let revealedSameForegroundTab = !foregroundContextSwitched && !prevBrowserVisible[\s\S]*?raw\.lowercased\(\) != "about:blank"[\s\S]*?if foregroundContextSwitched \{\s*emitBrowserNavState\(for: fgSlot, urlOverride: urlOverride, force: true, makeActive: true, forceDirectServerSync: true\)\s*\} else \{\s*emitBrowserNavState\(for: fgSlot, urlOverride: urlOverride, force: true, makeActive: true, forceDirectServerSync: false\)\s*\}/,
      "handleSyncBounds must skip blank/about:blank slots, force direct server sync on foreground context switch, and use signature dedup (forceDirectServerSync: false) when revealing the same tab",
    );
    assert.match(
      swiftSrc,
      /if target == \.foreground \{[\s\S]*?case "close_tab":[\s\S]*?teardownBrowserSlot\(chatId: normChat, tabId: targetTabId\)[\s\S]*?"closedTabId": targetTabId,[\s\S]*?"activeTabId": nextActive,[\s\S]*?"activeForegroundTabId": nextActive,[\s\S]*?"target": BrowserSlotSource\.foreground\.rawValue,[\s\S]*?injectResultTabId: false/,
      "executeAgentCommand target == .foreground must handle close_tab via teardownBrowserSlot and return closedTabId / activeTabId / activeForegroundTabId",
    );
  } finally {
    webStream?.req?.destroy?.();
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("QA P1-B1/P1-B2/P1-B3 regressions: empty URL/title preservation, closed foreground tombstone against late passive telemetry & silent probes, explicit reopen clearing tombstone, and foreground close_tab roundtrip", async () => {
  assert.ok(CLOSED_FOREGROUND_TAB_TOMBSTONE_MS >= 1000);

  const webEvents = [];
  const nativeEvents = [];
  const bridgeEvents = [];
  const bridge = new BrowserBridge({
    getClientCount: () => 1,
    broadcastSse: (event, payload) => webEvents.push({ event, payload }),
    getNativeClientCount: () => 1,
    broadcastNativeSse: (event, payload) => nativeEvents.push({ event, payload }),
    onEvent: (type, payload) => bridgeEvents.push({ type, payload }),
    defaultTimeoutMs: 200,
    closedForegroundTabTtlMs: 80,
    logger: { log() {}, warn() {}, error() {} },
  });

  const cid = "chat_p1_b";

  // ---- P1-B1: _upsertForegroundTab never overwrites non-blank URL with "" / about:blank, and never overwrites non-empty title with "" when URL is unchanged ----
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-1",
    navState: { url: "https://fg1.example/dashboard", title: "FG1 Dashboard", loading: false, makeActive: true },
  });
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-1",
    navState: { url: "", title: "", loading: false, makeActive: true },
  });
  assert.equal(bridge.getSummary(cid).foregroundTabs[0].url, "https://fg1.example/dashboard");
  assert.equal(bridge.getSummary(cid).foregroundTabs[0].title, "FG1 Dashboard");
  assert.equal(bridge.getSummary(cid).foregroundNavState.url, "https://fg1.example/dashboard");

  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-1",
    navState: { url: "about:blank", title: "", loading: false, makeActive: true },
  });
  assert.equal(bridge.getSummary(cid).foregroundTabs[0].url, "https://fg1.example/dashboard");
  assert.equal(bridge.getSummary(cid).foregroundTabs[0].title, "FG1 Dashboard");

  // Same URL with empty title must preserve existing title
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-1",
    navState: { url: "https://fg1.example/dashboard", title: "", loading: true },
  });
  assert.equal(bridge.getSummary(cid).foregroundTabs[0].title, "FG1 Dashboard");

  // Navigating to a genuinely different non-blank URL MAY clear stale title
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-1",
    navState: { url: "https://fg1.example/settings", title: "", loading: true },
  });
  assert.equal(bridge.getSummary(cid).foregroundTabs[0].url, "https://fg1.example/settings");
  assert.equal(bridge.getSummary(cid).foregroundTabs[0].title, "");

  // ---- P1-B2: Closed foreground tab tombstone blocks late passive telemetry & silent probes, even when closing the last tab ----
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-2",
    navState: { url: "https://fg2.example/page", title: "FG2", loading: false, makeActive: true },
  });
  assert.equal(bridge.getSummary(cid).activeForegroundTabId, "fg-2");

  // Start a silent probe on fg-2, then close fg-2 before probe resolves
  const pLateSilent = bridge.dispatchCommand(cid, {
    action: "state",
    target: "foreground",
    tabId: "fg-2",
    silent: true,
    params: {},
  });
  const lateSilentCmd = nativeEvents.at(-1).payload;

  const closedFg2 = bridge.closeForegroundTabRecord(cid, "fg-2");
  assert.equal(closedFg2.closed, true);
  assert.equal(closedFg2.activeForegroundTabId, "fg-1");

  // Late passive telemetry with navState (no makeActive) must NOT resurrect fg-2 or emit telemetry
  const evBeforeLate = bridgeEvents.length;
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-2",
    navState: { url: "https://fg2.example/page", title: "FG2", loading: false },
  });
  assert.equal(bridge.getSummary(cid).foregroundTabs.some((t) => t.tabId === "fg-2"), false);
  assert.equal(bridge.getSummary(cid).activeForegroundTabId, "fg-1");
  assert.equal(
    bridgeEvents.slice(evBeforeLate).filter((e) => e.type === "browser_telemetry").length,
    0,
    "tombstoned passive telemetry without events must not broadcast zombie update",
  );

  // Late events-only passive telemetry for fg-2 must NOT resurrect fg-2
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-2",
    events: [{ category: "console", level: "log", text: "pagehide log", ts: Date.now() }],
  });
  assert.equal(bridge.getSummary(cid).foregroundTabs.some((t) => t.tabId === "fg-2"), false);

  // Late silent probe resolving after close must NOT resurrect fg-2
  bridge.resolveCommandResult(lateSilentCmd.cmdId, {
    ok: true,
    target: "foreground",
    tabId: "fg-2",
    result: { url: "https://fg2.example/page", title: "FG2", loading: false },
  });
  await pLateSilent;
  assert.equal(bridge.getSummary(cid).foregroundTabs.some((t) => t.tabId === "fg-2"), false);

  // Closing the LAST foreground tab (activeForegroundTabId === "") still blocks late passive telemetry for fg-1
  const closedFg1 = bridge.closeForegroundTabRecord(cid, "fg-1");
  assert.equal(closedFg1.closed, true);
  assert.equal(closedFg1.activeForegroundTabId, "");
  assert.deepEqual(closedFg1.foregroundTabs, []);
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-1",
    navState: { url: "https://fg1.example/settings", title: "Late FG1", loading: false },
  });
  assert.deepEqual(bridge.getSummary(cid).foregroundTabs, []);
  assert.equal(bridge.getSummary(cid).activeForegroundTabId, "");

  // Explicit makeActive: true clears tombstone and restores fg-1
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-1",
    navState: { url: "https://fg1.example/reopen", title: "Reopen FG1", loading: false, makeActive: true },
  });
  assert.equal(bridge.getSummary(cid).activeForegroundTabId, "fg-1");
  assert.equal(bridge.getSummary(cid).foregroundTabs.length, 1);

  // Explicit dispatchCommand clears tombstone for fg-2
  const pReopenFg2 = bridge.dispatchCommand(cid, {
    action: "navigate",
    target: "foreground",
    tabId: "fg-2",
    params: { url: "https://fg2.example/reopen" },
  });
  const reopenCmd = nativeEvents.at(-1).payload;
  assert.equal(bridge.getSummary(cid).activeForegroundTabId, "fg-2");
  assert.equal(bridge.getSummary(cid).foregroundTabs.some((t) => t.tabId === "fg-2"), true);
  bridge.resolveCommandResult(reopenCmd.cmdId, {
    ok: true,
    target: "foreground",
    tabId: "fg-2",
    result: { url: "https://fg2.example/reopen", title: "Reopen FG2", loading: false },
  });
  await pReopenFg2;

  // ---- P1-B3: Foreground close_tab command roundtrip aligns activeForegroundTabId and tombstones closed tab ----
  const pCloseCmd = bridge.dispatchCommand(cid, {
    action: "close_tab",
    target: "foreground",
    tabId: "fg-2",
    params: { tabId: "fg-2" },
  });
  const closeNativeCmd = nativeEvents.at(-1).payload;
  assert.equal(closeNativeCmd.action, "close_tab");
  assert.equal(closeNativeCmd.target, "foreground");
  assert.equal(closeNativeCmd.tabId, "fg-2");
  bridge.resolveCommandResult(closeNativeCmd.cmdId, {
    ok: true,
    target: "foreground",
    tabId: "fg-2",
    result: { closedTabId: "fg-2", activeTabId: "fg-1", activeForegroundTabId: "fg-1", target: "foreground" },
  });
  const closeOut = await pCloseCmd;
  assert.equal(closeOut.closed, true);
  assert.equal(closeOut.closedTabId, "fg-2");
  assert.equal(closeOut.activeForegroundTabId, "fg-1");
  assert.deepEqual(
    closeOut.foregroundTabs.map((t) => t.tabId),
    ["fg-1"],
  );

  // After TTL expires, tombstone clears automatically
  await new Promise((r) => setTimeout(r, 95));
  bridge.ingestTelemetry(cid, {
    source: "foreground",
    tabId: "fg-2",
    navState: { url: "https://fg2.example/after-ttl", title: "After TTL", loading: false },
  });
  assert.equal(bridge.getSummary(cid).foregroundTabs.some((t) => t.tabId === "fg-2"), true);
  assert.equal(bridge.getSummary(cid).activeForegroundTabId, "fg-1", "passive telemetry after TTL still obeys anti-crosstalk");

  bridge.close();
});
