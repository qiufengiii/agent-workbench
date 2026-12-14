import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

import { BrowserBridge, isNetworkEntryFailed, redactSensitiveText } from "../src/browser-bridge.mjs";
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
    Object.entries(process.env).filter(([k]) => !/_(BRIDGE_URL|CHAT_ID|PREVIEW_DOMAIN|BROWSER_CTL)$/i.test(k)),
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
        if (trimmed.startsWith("#")) return node.id === trimmed.slice(1);
        const attrMatch = trimmed.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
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

  const viewportEl = createMockElement("div", { onIframeSrcSet });
  viewportEl.setAttribute("data-wb-browser-viewport", "");

  const bodyEl = createMockElement("div", { onIframeSrcSet });
  bodyEl.setAttribute("data-wb-body", "");
  bodyEl.appendChild(bgPill);
  bodyEl.appendChild(agentBusyBar);
  bodyEl.appendChild(viewportEl);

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
    bridge,
    nativeMessages,
    apiCalls,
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

test("workbench.js native mode background automation is zero-interference, separates navState/telemetry sources, and supports manual sync & explicit foreground", async () => {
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
      }
    },
  });

  const cs = h.wb._automation.getOrCreateChatState("chat_native");
  // Pre-seed human foreground browser state
  cs.browser.url = "https://human-fg.example/page";
  cs.browser.title = "Human Foreground";
  cs.browser.canGoBack = true;
  cs.browser.canGoForward = true;
  cs.browser.serversDrawerOpen = true;
  const initialTabId = cs.activeTabId;

  // 1. Workbench CLOSED: default background navigate must NOT open workbench, switch tabs, close serversDrawerOpen, call syncBounds, or touch foreground state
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
  assert.equal(h.nativeMessages.filter((m) => m.action === "syncBounds").length, 0, "Background command must never call syncNativeBrowserBounds");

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
  assert.equal(h.bgPillText.textContent, "后台运行 · 同步");

  pendingResolvers.get("cmd_bg_2")({ ok: true, result: { clicked: true } });
  await bgClickP;
  assert.equal(cs.browser.bgBusyCount, 1);
  assert.equal(cs.browser.bgBusy, true, "bgBusy must stay true until all concurrent background commands finish");

  pendingResolvers.get("cmd_bg_3")({ ok: true, result: { value: "BG Dashboard" } });
  await bgEvalP;
  assert.equal(cs.browser.bgBusyCount, 0);
  assert.equal(cs.browser.bgBusy, false);
  assert.equal(h.bgPillText.textContent, "同步后台页面");
  assert.equal(h.bgPill.disabled, false);
  assert.equal(cs.activeTabId, filesTabId, "Active tab must remain 'files'");
  assert.equal(cs.browser.serversDrawerOpen, true, "serversDrawerOpen must remain untouched");
  assert.equal(
    h.nativeMessages.filter((m) => m.action === "syncBounds").length,
    syncCountBeforeConcurrent,
    "Concurrent background commands must never invoke syncNativeBrowserBounds",
  );

  // 3. handleNativeBrowserEvent discriminates source="background" vs source="foreground"
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_native",
    source: "background",
    url: "https://bg-slot.example/step-2",
    title: "BG Step 2",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    error: "",
  });
  assert.equal(cs.browser.bgUrl, "https://bg-slot.example/step-2");
  assert.equal(cs.browser.bgTitle, "BG Step 2");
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
  assert.equal(cs.browser.serversDrawerOpen, true, "Background command while on browser tab must NEVER close serversDrawerOpen");
  assert.equal(
    h.nativeMessages.filter((m) => m.action === "syncBounds").length,
    syncCountOnDrawer,
    "Background command while on browser tab must NEVER invoke syncNativeBrowserBounds",
  );

  // Foreground navState updates foreground fields cleanly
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

  // 4. Manual "同步后台页面" loads bgUrl into foreground slot and closes serversDrawerOpen
  const synced = h.wb.syncBackgroundToForeground("chat_native");
  assert.equal(synced, true);
  assert.equal(cs.browser.url, "https://bg-slot.example/step-2");
  assert.equal(cs.browser.serversDrawerOpen, false);
  assert.ok(
    h.nativeMessages.some((m) => m.action === "navigate" && m.url === "https://bg-slot.example/step-2" && m.chatId === "chat_native"),
    "Manual sync must navigate native foreground slot to bgUrl",
  );

  // 5. Explicit target="foreground" switches tab to browser, clears serversDrawerOpen, does NOT force background/noCursor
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

  pendingResolvers.get("cmd_fg_1")({
    ok: true,
    result: { url: "https://sso.example.test/login", title: "SSO Login", loading: false },
  });
  await fgCmdP;
  assert.equal(cs.browser.url, "https://sso.example.test/login");

  // 6. onChatRemoved sends native closeChat
  h.wb.onChatRemoved("chat_native");
  assert.ok(h.nativeMessages.some((m) => m.action === "closeChat" && m.chatId === "chat_native"));
});

test("workbench.js Web non-native mode runs offscreen background automation host per-chat iframe pool cleanly and destroys on onChatRemoved", async () => {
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

  let h;
  h = createWorkbenchHarness({
    native: false,
    activeChatId: "chat_human",
    chats,
    onIframeSrcSet(iframe, src) {
      if (src && src !== "about:blank") {
        iframe.contentDocument.title = "BG Preview App";
        setTimeout(() => iframe.dispatchEvent({ type: "load" }), 5);
      }
    },
  });

  // Workbench is CLOSED and user is viewing chat_human (NOT chat_bg)
  assert.equal(h.wb.isOpen(), false);
  const humanState = h.wb._automation.getOrCreateChatState("chat_human");
  humanState.browser.url = "https://human-tab.example/";

  // 1. Background navigate on chat_bg creates offscreen automation host + per-chat iframe via preview proxy
  await h.wb.handleBrowserCommand({
    cmdId: "web_bg_nav",
    chatId: "chat_bg",
    action: "navigate",
    params: { url: "https://chat-bg.dev.example.test/dashboard" },
  });

  const host = h.doc.getElementById(h.tokens.bgHostId);
  assert.ok(host, `#${h.tokens.bgHostId} should be created`);
  assert.equal(host.getAttribute("aria-hidden"), "true");
  assert.match(host.style.cssText, /left:-12000px/);
  assert.match(host.style.cssText, /opacity:0/);
  assert.match(host.style.cssText, /pointer-events:none/);

  const entry = h.wb._automation.getBgIframeEntry("chat_bg");
  assert.ok(entry?.iframe);
  assert.equal(entry.iframe.getAttribute("tabindex"), "-1");
  assert.equal(entry.iframe.getAttribute("aria-hidden"), "true");
  assert.equal(entry.iframe.getAttribute(h.tokens.bgIframeAttr), "chat_bg");
  assert.equal(entry.src, "/api/preview-proxy/srv_bg_1/dashboard");
  assert.equal(h.wb.isOpen(), false, "Web background navigate must not open workbench");

  const bgState = h.wb._automation.getChatState("chat_bg");
  assert.equal(bgState.browser.bgUrl, "https://chat-bg.dev.example.test/dashboard");
  assert.equal(bgState.browser.bgTitle, "BG Preview App");
  assert.equal(bgState.browser.url, "", "Foreground url on chat_bg must remain empty");
  assert.equal(humanState.browser.url, "https://human-tab.example/", "Human active chat foreground url must remain untouched");

  // Wire mock iframe postMessage responder to simulate injected preview-proxy executor
  const receivedByIframe = [];
  const origPost = entry.iframe.contentWindow.postMessage;
  entry.iframe.contentWindow.postMessage = (data, origin) => {
    origPost(data, origin);
    receivedByIframe.push({ data, origin });
    if (data?.type === `${h.tokens.msgPrefix}-browser-cmd`) {
      setTimeout(() => {
        h.dispatchWindowMessage({
          origin: h.win.location.origin,
          source: entry.iframe.contentWindow,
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
    { ...h.wb._automation.findIframeMessageOrigin(entry.iframe.contentWindow) },
    {
      chatId: "chat_bg",
      source: "background",
    },
  );
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: entry.iframe.contentWindow,
    data: {
      type: `${h.tokens.msgPrefix}-browser-telemetry`,
      events: [{ category: "console", level: "error", text: "bg iframe boom", ts: 1700004000000 }],
    },
  });
  assert.equal(bgState.browser.consoleLogs.length, 1);
  assert.equal(bgState.browser.consoleLogs[0].telemetrySource, "background");
  assert.equal(humanState.browser.consoleLogs.length, 0, "Background iframe telemetry must not leak into active human chat");

  // Background iframe must never toggle foreground inspectMode
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: entry.iframe.contentWindow,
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

  // 5. onChatRemoved destroys background iframe cleanly
  assert.equal(h.wb._automation.getBgIframeCount(), 1);
  h.wb.onChatRemoved("chat_bg");
  assert.equal(h.wb._automation.getBgIframeCount(), 0);
  assert.equal(h.wb._automation.getBgIframeEntry("chat_bg"), null);
  assert.equal(host.children.length, 0, `Background iframe must be removed from #${h.tokens.bgHostId}`);
  assert.equal(entry.iframe.src, "about:blank");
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

  // 2. Verify Swift native isolation contracts in macos/main.swift
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?override var acceptsFirstResponder:\s*Bool\s*\{\s*false\s*\}/);
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?override var canBecomeKeyView:\s*Bool\s*\{\s*false\s*\}/);
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?override func becomeFirstResponder\(\)\s*->\s*Bool\s*\{\s*false\s*\}/);
  assert.match(swiftSrc, /private final class BackgroundAutomationWebView:\s*WKWebView\s*\{[\s\S]*?override func hitTest\(_ point: NSPoint\)\s*->\s*NSView\?\s*\{\s*nil\s*\}/);

  assert.match(
    swiftSrc,
    /override func makeFirstResponder\(_ responder: NSResponder\?\)\s*->\s*Bool\s*\{[\s\S]*?if v is BackgroundAutomationWebView\s*\{\s*return false\s*\}/,
    "UnifiedTitlebarWindow.makeFirstResponder must reject BackgroundAutomationWebView and descendants",
  );

  assert.match(
    swiftSrc,
    /private func ensureAutomationSlot\(chatId: String\)[\s\S]*?BackgroundAutomationWebView\([\s\S]*?bwv\.isHidden = true[\s\S]*?positioned:\s*\.below,\s*relativeTo:\s*mainWV/,
  );
  assert.match(swiftSrc, /if isBackground\s*\{\s*cfg\.mediaTypesRequiringUserActionForPlayback = \.all\s*\}/);

  // resolvedCommandTarget defaults to .background
  assert.match(
    swiftSrc,
    /private func resolvedCommandTarget\([\s\S]*?return chosen == BrowserSlotSource\.foreground\.rawValue \? \.foreground : \.background/,
  );

  // closeChat tears down both browserSlots and automationSlots
  assert.match(
    swiftSrc,
    /case "closeChat":[\s\S]*?teardownBrowserSlot\(chatId: chatId\)[\s\S]*?teardownAutomationSlot\(chatId: chatId\)/,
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
    /createWebViewWith[\s\S]*?else if isBackground\s*\{[\s\S]*?blocked background custom scheme in createWebViewWith[\s\S]*?\}\s*else\s*\{[\s\S]*?NSWorkspace\.shared\.open\(url\)/,
  );
  assert.match(
    swiftSrc,
    /decidePolicyFor navigationAction[\s\S]*?if isBackground\s*\{[\s\S]*?blocked background custom scheme via decidePolicyFor[\s\S]*?decisionHandler\(\.cancel\)[\s\S]*?return\s*\}/,
  );

  // 3. Verify workbench.css keeps browser toolbar single-row (zero vertical viewport shift)
  assert.match(cssSrc, /\.wb-browser-bar\s*\{[^}]*flex-wrap:\s*nowrap;/);
  assert.match(cssSrc, /\.wb-browser-bar\s+\.wb-bg-pill\s*\{[^}]*height:\s*26px;/);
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
