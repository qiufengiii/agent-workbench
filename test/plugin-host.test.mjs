import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { PluginHost, createPluginHost } from "../src/plugin-host.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix = "workbench-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSilentLogger() {
  const logs = [];
  const push = (level) => (msg, meta) => logs.push({ level, msg, meta });
  return {
    logs,
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
    debug: push("debug"),
    log: push("log"),
  };
}

function writePlugin(parentDir, folderName, manifest, indexSource) {
  const dir = path.join(parentDir, folderName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest, null, 2), "utf8");
  const entryName = manifest.entry || "index.mjs";
  if (indexSource !== null && indexSource !== undefined) {
    const entryPath = path.join(dir, entryName);
    fs.mkdirSync(path.dirname(entryPath), { recursive: true });
    fs.writeFileSync(entryPath, indexSource, "utf8");
  }
  return dir;
}

function createMockHttpPair({ method = "POST", url = "/", headers = {}, body = "" } = {}) {
  const req = Readable.from(body ? [Buffer.from(body, "utf8")] : []);
  req.method = method;
  req.url = url;
  req.headers = headers;

  const res = {
    statusCode: 200,
    headers: {},
    headersSent: false,
    writableEnded: false,
    rawBody: "",
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      this.headers = { ...this.headers, ...hdrs };
      this.headersSent = true;
      return this;
    },
    end(chunk = "") {
      if (chunk) this.rawBody += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      this.writableEnded = true;
      return this;
    },
    json() {
      return this.rawBody ? JSON.parse(this.rawBody) : null;
    },
  };
  return { req, res };
}

test("PluginHost discovers and loads built-in open-source plugins (channel-webhook and review-github)", async () => {
  const logger = createSilentLogger();
  const dataDir = makeTempDir("workbench-data-");
  const host = createPluginHost({
    codeDir: REPO_ROOT,
    dataDir,
    disableLocalPlugins: true,
    logger,
  });

  try {
    const list = await host.loadAll();
    const byId = new Map(list.map((p) => [p.id, p]));

    assert.equal(byId.get("channel-webhook")?.status, "loaded");
    assert.equal(byId.get("channel-webhook")?.source, "builtin");
    assert.equal(byId.get("review-github")?.status, "loaded");
    assert.equal(byId.get("review-github")?.source, "builtin");

    // Channel plugin verification
    const channels = host.getChannels();
    const webhookChannel = channels.find((c) => c.id === "webhook");
    assert.ok(webhookChannel);
    assert.equal(webhookChannel.configKey, "webhookChannel");
    assert.equal(webhookChannel.isEnabled({}), false);
    assert.equal(webhookChannel.isEnabled({ webhookChannel: { enabled: true } }), true);

    // Config normalization
    const normalized = host.normalizePluginConfigs({ webhookChannel: { enabled: true, timeoutMs: 500 } });
    assert.equal(normalized.webhookChannel.enabled, true);
    assert.equal(normalized.webhookChannel.timeoutMs, 1000); // clamped to MIN_TIMEOUT_MS

    // Code review provider verification
    const primaryReview = host.getPrimaryCodeReview();
    assert.ok(primaryReview);
    assert.equal(primaryReview.id, "github-gitlab");

    const ghMatched = host.matchCodeReviewUrl("Please review https://github.com/acme/toolkit/pull/128/files today");
    assert.ok(ghMatched);
    assert.equal(ghMatched.providerId, "github-gitlab");
    assert.equal(ghMatched.parsed.platform, "github");
    assert.equal(ghMatched.parsed.owner, "acme");
    assert.equal(ghMatched.parsed.repo, "toolkit");
    assert.equal(ghMatched.parsed.number, 128);
    assert.equal(ghMatched.url, "https://github.com/acme/toolkit/pull/128");

    const glMatched = host.matchCodeReviewUrl("Check https://gitlab.com/org/team/service/-/merge_requests/42?view=inline");
    assert.ok(glMatched);
    assert.equal(glMatched.parsed.platform, "gitlab");
    assert.equal(glMatched.parsed.projectPath, "org/team/service");
    assert.equal(glMatched.parsed.number, 42);
    assert.equal(glMatched.url, "https://gitlab.com/org/team/service/-/merge_requests/42");

    assert.equal(host.matchCodeReviewUrl("https://example.com/docs/readme"), null);

    // Shorthand parsing & prompts
    const shortGh = primaryReview.parseInput("acme/toolkit#99");
    assert.equal(shortGh.url, "https://github.com/acme/toolkit/pull/99");
    const shortGl = primaryReview.parseInput("org/team/service!7");
    assert.equal(shortGl.url, "https://gitlab.com/org/team/service/-/merge_requests/7");

    const peerPrompt = primaryReview.getPeerReviewRulesPrompt();
    const botPrompt = primaryReview.getBotReviewRulesPrompt();
    const rolePrompt = primaryReview.getCollabRolePrompt({ reviewMode: "author_gateway" });
    assert.match(peerPrompt, /Independent Read-Only Code Review Protocol/i);
    assert.match(botPrompt, /GitHub PRs and GitLab MRs/i);
    assert.match(rolePrompt, /Code Review Coordinator/i);

    await host.unloadAll();
    assert.equal(host.getPluginList().length, 0);
    assert.equal(host.getChannels().length, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("channel-webhook inbound route enforces enabled flag, secret/HMAC verification, and dispatches messages", async () => {
  const dataDir = makeTempDir("workbench-wh-");
  const host = createPluginHost({
    codeDir: REPO_ROOT,
    dataDir,
    disableLocalPlugins: true,
    logger: createSilentLogger(),
  });

  try {
    await host.loadAll();

    const received = [];
    const channelDef = host.getChannels().find((c) => c.id === "webhook");
    const sentOutbound = [];
    const adapter = channelDef.createAdapter({
      config: {
        webhookChannel: {
          enabled: true,
          secret: "top-secret-key",
          outboundUrl: "https://hooks.example.test/reply",
        },
      },
      onMessage: (msg) => received.push(msg),
      fetch: async (url, init) => {
        sentOutbound.push({ url, init });
        return { ok: true, status: 200, text: async () => '{"ok":true}' };
      },
    });
    await adapter.start();

    // 1. Disabled config -> 403
    {
      const { req, res } = createMockHttpPair({
        method: "POST",
        url: "/api/plugins/channel-webhook/inbound",
        body: JSON.stringify({ text: "hello" }),
      });
      const handled = await host.handleHttpRequest(req, res, { config: { webhookChannel: { enabled: false } } });
      assert.equal(handled, true);
      assert.equal(res.statusCode, 403);
    }

    // 2. Wrong secret -> 401
    {
      const { req, res } = createMockHttpPair({
        method: "POST",
        url: "/api/plugins/channel-webhook/inbound",
        headers: { authorization: "Bearer wrong-secret" },
        body: JSON.stringify({ text: "hello" }),
      });
      await host.handleHttpRequest(req, res, {
        config: { webhookChannel: { enabled: true, secret: "top-secret-key" } },
      });
      assert.equal(res.statusCode, 401);
    }

    // 3. Valid HMAC-SHA256 signature -> 200 and dispatches to active adapter
    {
      const payloadStr = JSON.stringify({
        sessionId: "room-42",
        senderId: "u1",
        senderName: "Alice",
        text: "Run diagnostics",
      });
      const sig = `sha256=${crypto.createHmac("sha256", "top-secret-key").update(payloadStr).digest("hex")}`;
      const { req, res } = createMockHttpPair({
        method: "POST",
        url: "/api/plugins/channel-webhook/inbound",
        headers: { "x-hub-signature-256": sig },
        body: payloadStr,
      });
      await host.handleHttpRequest(req, res, {
        config: { webhookChannel: { enabled: true, secret: "top-secret-key" } },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.sessionId, "room-42");
      assert.equal(received.length, 1);
      assert.equal(received[0].text, "Run diagnostics");
      assert.equal(received[0].senderName, "Alice");
    }

    // 4. Outbound reply via adapter signs payload and posts to outboundUrl
    const sendRes = await adapter.sendMessage({ sessionId: "room-42", text: "Diagnostics passed" });
    assert.equal(sendRes.ok, true);
    assert.equal(sentOutbound.length, 1);
    assert.equal(sentOutbound[0].url, "https://hooks.example.test/reply");
    assert.match(sentOutbound[0].init.headers["X-Hub-Signature-256"], /^sha256=[a-f0-9]{64}$/);

    await host.unloadAll();
    assert.equal(adapter.isRunning(), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("PluginHost respects multi-dir discovery order and strictly skips local/user plugins when disabled", async () => {
  const tmpRoot = makeTempDir("workbench-dirs-");
  const codeDir = path.join(tmpRoot, "code");
  const dataDir = path.join(tmpRoot, "data");
  const homeDir = path.join(tmpRoot, "home");
  const cfgDir = path.join(tmpRoot, "cfg-plugins");
  const envDir = path.join(tmpRoot, "env-plugins");
  const extraDir = path.join(tmpRoot, "extra-plugins");

  try {
    writePlugin(
      path.join(codeDir, "plugins"),
      "p-builtin",
      { id: "p-builtin", name: "Built-in", version: "1.0.0", entry: "index.mjs", capabilities: ["triage"], defaultEnabled: true },
      `export function register(api) { api.registerTriageProvider({ id: "t-builtin", priority: 10 }); }`,
    );
    writePlugin(
      path.join(codeDir, "local-plugins"),
      "p-local",
      { id: "p-local", name: "Local", version: "1.0.0", entry: "index.mjs", capabilities: ["triage"], defaultEnabled: true },
      `export async function createPlugin(api) { api.registerTriageProvider({ id: "t-local", priority: 50 }); }`,
    );
    writePlugin(
      path.join(dataDir, "plugins"),
      "p-data",
      { id: "p-data", name: "Data", version: "1.0.0", entry: "index.mjs", capabilities: ["triage"], defaultEnabled: true },
      `export default function (api) { api.registerTriageProvider({ id: "t-data", priority: 30 }); }`,
    );
    writePlugin(
      path.join(homeDir, ".agent-workbench", "plugins"),
      "p-user",
      { id: "p-user", name: "User", version: "1.0.0", entry: "index.mjs", capabilities: ["triage"], defaultEnabled: true },
      `export default { register(api) { api.registerTriageProvider({ id: "t-user", priority: 20 }); } };`,
    );
    writePlugin(
      cfgDir,
      "p-cfg",
      { id: "p-cfg", name: "Cfg", version: "1.0.0", entry: "index.mjs", capabilities: ["triage"], defaultEnabled: true },
      `export function register(api) { api.registerTriageProvider({ id: "t-cfg", priority: 40 }); }`,
    );
    writePlugin(
      envDir,
      "p-env",
      { id: "p-env", name: "Env", version: "1.0.0", entry: "index.mjs", capabilities: ["triage"], defaultEnabled: true },
      `export function register(api) { api.registerTriageProvider({ id: "t-env", priority: 60 }); }`,
    );
    writePlugin(
      extraDir,
      "p-extra",
      { id: "p-extra", name: "Extra", version: "1.0.0", entry: "index.mjs", capabilities: ["triage"], defaultEnabled: true },
      `export function register(api) { api.registerTriageProvider({ id: "t-extra", priority: 5 }); }`,
    );

    // 1. Default mode loads all 7 plugins in discovery order; triage providers sort by priority desc
    const fullHost = new PluginHost({
      codeDir,
      dataDir,
      homeDir,
      config: { plugins: { dirs: [cfgDir] } },
      env: { WORKBENCH_PLUGINS_DIRS: envDir },
      extraDirs: [extraDir],
      logger: createSilentLogger(),
    });
    const fullList = await fullHost.loadAll();
    assert.deepEqual(
      fullList.map((p) => p.id),
      ["p-builtin", "p-local", "p-data", "p-user", "p-cfg", "p-env", "p-extra"],
    );
    assert.deepEqual(
      fullHost.getTriageProviders().map((t) => t.id),
      ["t-env", "t-local", "t-cfg", "t-data", "t-user", "t-builtin", "t-extra"],
    );

    // 2. disableLocalPlugins option strictly skips all non-builtin directories
    const optDisabledHost = new PluginHost({
      codeDir,
      dataDir,
      homeDir,
      disableLocalPlugins: true,
      config: { plugins: { dirs: [cfgDir] } },
      env: { WORKBENCH_PLUGINS_DIRS: envDir },
      extraDirs: [extraDir],
      logger: createSilentLogger(),
    });
    const optList = await optDisabledHost.loadAll();
    assert.deepEqual(optList.map((p) => p.id), ["p-builtin"]);

    // 3. WORKBENCH_DISABLE_LOCAL_PLUGINS=1 env var strictly skips all non-builtin directories
    const envDisabledHost = new PluginHost({
      codeDir,
      dataDir,
      homeDir,
      config: { plugins: { dirs: [cfgDir] } },
      env: { WORKBENCH_DISABLE_LOCAL_PLUGINS: "1", WORKBENCH_PLUGINS_DIRS: envDir },
      extraDirs: [extraDir],
      logger: createSilentLogger(),
    });
    const envList = await envDisabledHost.loadAll();
    assert.deepEqual(envList.map((p) => p.id), ["p-builtin"]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("PluginHost supports enable/disable config, fault isolation with rollback, SPI extensions, routes, and safe UI asset resolution", async () => {
  const tmpRoot = makeTempDir("workbench-spi-");
  const codeDir = path.join(tmpRoot, "code");
  const pluginsDir = path.join(codeDir, "plugins");
  const outsideSecret = path.join(tmpRoot, "secret.txt");
  fs.writeFileSync(outsideSecret, "TOP_SECRET", "utf8");

  try {
    // 1. Healthy full-SPI plugin with UI assets and symlink attack attempt
    const richDir = writePlugin(
      pluginsDir,
      "rich-plugin",
      {
        id: "rich-plugin",
        name: "Rich Plugin",
        version: "2.1.0",
        description: "Exercises all SPI registration points",
        entry: "index.mjs",
        capabilities: ["code-review", "collab", "route", "ui", "models"],
        defaultEnabled: true,
      },
      `
export async function register(api) {
  api.log("info", "loading rich plugin");
  api.registerCodeReview({
    id: "custom-forge",
    name: "Custom Forge",
    priority: 100,
    matchUrl(text) {
      const m = String(text || "").match(/https:\\/\\/forge\\.example\\.org\\/([^/]+)\\/([^/]+)\\/cr\\/(\\d+)/);
      return m ? { url: m[0], owner: m[1], repo: m[2], number: Number(m[3]) } : null;
    },
    parseInput(input) {
      const m = String(input || "").match(/https:\\/\\/forge\\.example\\.org\\/([^/]+)\\/([^/]+)\\/cr\\/(\\d+)/);
      return m ? { owner: m[1], repo: m[2], number: Number(m[3]), url: m[0] } : null;
    },
    buildCanonicalUrl(meta) {
      return \`https://forge.example.org/\${meta.owner}/\${meta.repo}/cr/\${meta.number}\`;
    },
  });
  api.registerCollabExtension({
    id: "rich-collab",
    roles: [{ id: "auditor", label: "Auditor" }],
    groupActions: ["audit_check"],
    buildPromptHints() { return "Use audit_check for security reviews."; },
    buildRoleRules({ role }) { return role === "dev" ? "Follow strict audit checklist." : ""; },
    repoRoleRules: [{ id: "rich-repo-rule", repos: ["sample-repo"], skillDir: "~/.codex/skills/sample", roles: { dev: { entry: "SKILL.md" } } }],
  });
  api.registerRoute({
    id: "prefix-route",
    method: "GET",
    prefix: "/api/plugins/rich",
    handler(req, res, ctx) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, pathname: ctx.pathname, pluginId: ctx.pluginId }));
    },
  });
  api.registerRoute({
    id: "boom-route",
    method: "POST",
    path: "/api/plugins/boom",
    handler() {
      throw new Error("handler exploded");
    },
  });
  api.registerUiExtension({
    id: "rich-ui",
    uiDir: "ui",
    navItems: [{ id: "rich-tab", label: "Rich" }],
    scripts: ["panel.js", "../escape.js"],
    styles: ["nested/panel.css"],
    settingsSections: [{ id: "rich-settings", title: "Rich Settings" }],
  });
  api.registerModelPresets({
    providerId: "agy",
    models: [{ id: "custom-model-v1", label: "Custom Model v1", provider: "Custom" }],
  });
}
`,
    );
    fs.mkdirSync(path.join(richDir, "ui", "nested"), { recursive: true });
    fs.writeFileSync(path.join(richDir, "ui", "panel.js"), "console.log('panel');", "utf8");
    fs.writeFileSync(path.join(richDir, "ui", "nested", "panel.css"), ".panel{}", "utf8");
    fs.symlinkSync(outsideSecret, path.join(richDir, "ui", "leak-link.txt"));

    // 2. Broken plugin that partially registers a route before throwing
    writePlugin(
      pluginsDir,
      "broken-plugin",
      { id: "broken-plugin", name: "Broken", version: "1.0.0", entry: "index.mjs", defaultEnabled: true },
      `
export function register(api) {
  api.registerRoute({ id: "partial", path: "/api/should-rollback", handler() {} });
  throw new Error("boom during register");
}
`,
    );

    // 3. Opt-in plugin (defaultEnabled: false), enabled via config.plugins.enabled
    writePlugin(
      pluginsDir,
      "opt-in-plugin",
      { id: "opt-in-plugin", name: "Opt-In", version: "1.0.0", entry: "index.mjs", defaultEnabled: false },
      `export function register(api) { api.registerTriageProvider({ id: "opt-triage", priority: 1 }); }`,
    );

    // 4. Disabled plugin via config.plugins.disabled
    writePlugin(
      pluginsDir,
      "muted-plugin",
      { id: "muted-plugin", name: "Muted", version: "1.0.0", entry: "index.mjs", defaultEnabled: true },
      `export function register() { throw new Error("should never run"); }`,
    );

    // 5. Malicious manifest entry attempting path traversal
    writePlugin(
      pluginsDir,
      "escape-entry",
      { id: "escape-entry", name: "Escape", version: "1.0.0", entry: "../../secret.txt", defaultEnabled: true },
      null,
    );

    const logger = createSilentLogger();
    const host = createPluginHost({
      codeDir,
      dataDir: path.join(tmpRoot, "data"),
      disableLocalPlugins: true,
      config: {
        plugins: {
          disabled: ["muted-plugin"],
          enabled: ["opt-in-plugin"],
        },
      },
      logger,
    });

    const list = await host.loadAll();
    const byId = new Map(list.map((p) => [p.id, p]));

    assert.equal(byId.get("rich-plugin")?.status, "loaded");
    assert.equal(byId.get("opt-in-plugin")?.status, "loaded");
    assert.equal(byId.get("muted-plugin")?.status, "disabled");
    assert.equal(byId.get("broken-plugin")?.status, "error");
    assert.match(byId.get("broken-plugin")?.error, /boom during register/);
    assert.equal(byId.get("escape-entry")?.status, "error");
    assert.match(byId.get("escape-entry")?.error, /escapes plugin directory/i);

    // Rolled-back partial route from broken-plugin must NOT exist
    assert.equal(host.getRoutes().some((r) => r.path === "/api/should-rollback"), false);

    // Collab extensions & model presets
    assert.equal(host.getCollabExtensions().length, 1);
    assert.equal(host.getCollabExtensions()[0].id, "rich-collab");
    assert.equal(typeof host.getCollabExtensions()[0].buildRoleRules, "function");
    assert.equal(host.getRepoRoleRules().length, 1);
    assert.equal(host.getRepoRoleRules()[0].id, "rich-repo-rule");
    assert.equal(host.getModelPresetExtensions().length, 1);
    assert.equal(host.getModelPresetExtensions()[0].models[0].id, "custom-model-v1");

    // Prefix route boundary check: /api/plugins/rich/items matches, /api/plugins/richer does NOT
    {
      const { req, res } = createMockHttpPair({ method: "GET", url: "/api/plugins/rich/items?a=1" });
      assert.equal(await host.handleHttpRequest(req, res), true);
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().pathname, "/api/plugins/rich/items");
    }
    {
      const { req, res } = createMockHttpPair({ method: "GET", url: "/api/plugins/richer" });
      assert.equal(await host.handleHttpRequest(req, res), false);
    }

    // Throwing route handler returns 500 cleanly without crashing host
    {
      const { req, res } = createMockHttpPair({ method: "POST", url: "/api/plugins/boom" });
      assert.equal(await host.handleHttpRequest(req, res), true);
      assert.equal(res.statusCode, 500);
      assert.equal(res.json().ok, false);
    }

    // UI manifest filters out traversal script path and builds safe asset URLs
    const uiManifest = host.getUiManifest();
    assert.equal(uiManifest.navItems.length, 1);
    assert.equal(uiManifest.scripts.length, 1);
    assert.equal(uiManifest.scripts[0].url, "/api/plugins/rich-plugin/assets/panel.js");
    assert.equal(uiManifest.styles[0].url, "/api/plugins/rich-plugin/assets/nested/panel.css");

    // resolveUiAsset strict traversal protection
    const validJs = host.resolveUiAsset("rich-plugin", "panel.js");
    const validCss = host.resolveUiAsset("rich-plugin", "nested/panel.css");
    assert.ok(validJs && validJs.endsWith(path.join("ui", "panel.js")));
    assert.ok(validCss && validCss.endsWith(path.join("ui", "nested", "panel.css")));

    assert.equal(host.resolveUiAsset("rich-plugin", "../plugin.json"), null);
    assert.equal(host.resolveUiAsset("rich-plugin", "nested/../../plugin.json"), null);
    assert.equal(host.resolveUiAsset("rich-plugin", "%2e%2e%2fplugin.json"), null);
    assert.equal(host.resolveUiAsset("rich-plugin", "/etc/passwd"), null);
    assert.equal(host.resolveUiAsset("rich-plugin", "panel.js\0.png"), null);
    assert.equal(host.resolveUiAsset("rich-plugin", "nested\\panel.css"), null);
    assert.equal(host.resolveUiAsset("rich-plugin", "leak-link.txt"), null); // symlink escape blocked
    assert.equal(host.resolveUiAsset("unknown-plugin", "panel.js"), null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("PluginHost aggregates channel capabilities & endpoints, respects isEnabled, and exposes endpoints in getUiManifest()", async () => {
  const tmpRoot = makeTempDir("workbench-ch-caps-");
  const codeDir = path.join(tmpRoot, "code");
  const pluginsDir = path.join(codeDir, "plugins");

  try {
    // 1. Pure open-source mode (built-in plugins without hostRestart capabilities/endpoints)
    const ossHost = createPluginHost({
      codeDir: REPO_ROOT,
      dataDir: path.join(tmpRoot, "oss-data"),
      disableLocalPlugins: true,
      logger: createSilentLogger(),
    });
    await ossHost.loadAll();
    assert.deepEqual(ossHost.getChannelCapabilities({}), {});
    assert.deepEqual(ossHost.getChannelEndpoints({}), {});
    assert.deepEqual(ossHost.getUiManifest({}).endpoints, {});

    // 2. Multiple channel plugins with capabilities & endpoints (including disabled & malformed entries)
    writePlugin(
      pluginsDir,
      "desktop-bridge",
      { id: "desktop-bridge", name: "Desktop Bridge", version: "1.0.0", entry: "index.mjs", capabilities: ["channel", "route"], defaultEnabled: true },
      `
export function register(api) {
  api.registerChannel({
    id: "desktop-bridge",
    name: "Desktop Bridge",
    configKey: "desktopBridge",
    capabilities: { hostRestart: true, streaming: true },
    endpoints: {
      hostRestart: "/api/desktop/host-restart/",
      sessions: "api/desktop/sessions",
      unsafe: "//evil.example/steal",
      empty: "   ",
    },
    isEnabled(cfg = {}) {
      return cfg?.desktopBridge?.enabled !== false;
    },
    createAdapter() {
      return { isConnected: () => false, getStatus: () => ({ connected: false }) };
    },
  });
}
`,
    );

    writePlugin(
      pluginsDir,
      "secondary-channel",
      { id: "secondary-channel", name: "Secondary", version: "1.0.0", entry: "index.mjs", capabilities: ["channel"], defaultEnabled: true },
      `
export function register(api) {
  api.registerChannel({
    id: "secondary-channel",
    name: "Secondary Channel",
    configKey: "secondaryChannel",
    capabilities: { hostRestart: false, mentions: true },
    endpoints: {
      hostRestart: "/api/secondary/host-restart",
      health: "/api/secondary/health",
    },
    isEnabled(cfg = {}) {
      return Boolean(cfg?.secondaryChannel?.enabled);
    },
    createAdapter() {
      return { isConnected: () => false, getStatus: () => ({ connected: false }) };
    },
  });
}
`,
    );

    const host = createPluginHost({
      codeDir,
      dataDir: path.join(tmpRoot, "data"),
      disableLocalPlugins: true,
      config: { desktopBridge: { enabled: true }, secondaryChannel: { enabled: true } },
      logger: createSilentLogger(),
    });
    await host.loadAll();

    // Mutation-safe copies on getChannels()
    const channels = host.getChannels();
    const primary = channels.find((c) => c.id === "desktop-bridge");
    assert.ok(primary);
    assert.deepEqual(primary.capabilities, { hostRestart: true, streaming: true });
    assert.deepEqual(primary.endpoints, {
      hostRestart: "/api/desktop/host-restart",
      sessions: "/api/desktop/sessions",
    });
    primary.capabilities.hostRestart = false;
    primary.endpoints.hostRestart = "/mutated";
    assert.equal(host.getChannels().find((c) => c.id === "desktop-bridge").capabilities.hostRestart, true);

    // Aggregated capabilities: true from desktop-bridge is NOT clobbered by false from secondary-channel
    const capsBoth = host.getChannelCapabilities({ desktopBridge: { enabled: true }, secondaryChannel: { enabled: true } });
    assert.deepEqual(capsBoth, { hostRestart: true, streaming: true, mentions: true });

    // Aggregated endpoints: first enabled channel wins per key, unsafe/empty rejected
    const epsBoth = host.getChannelEndpoints({ desktopBridge: { enabled: true }, secondaryChannel: { enabled: true } });
    assert.deepEqual(epsBoth, {
      hostRestart: "/api/desktop/host-restart",
      sessions: "/api/desktop/sessions",
      health: "/api/secondary/health",
    });

    // getUiManifest(cfg) exposes aggregated endpoints for enabled channels
    const manifestBoth = host.getUiManifest({ desktopBridge: { enabled: true }, secondaryChannel: { enabled: true } });
    assert.deepEqual(manifestBoth.endpoints, epsBoth);

    // When desktop-bridge is disabled via live config, its capabilities and endpoints drop out
    const disabledCfg = { desktopBridge: { enabled: false }, secondaryChannel: { enabled: false } };
    assert.deepEqual(host.getChannelCapabilities(disabledCfg), {});
    assert.deepEqual(host.getChannelEndpoints(disabledCfg), {});
    assert.deepEqual(host.getUiManifest(disabledCfg).endpoints, {});
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
