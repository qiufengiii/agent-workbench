import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { MAX_HOOK_QUEUE_SIZE, STANDARD_HOOK_EVENTS, StandardHooksManager } from "../src/hooks/standard-hooks-manager.mjs";
import {
  isBlockedNonLoopbackIp,
  matchesHookEvent,
  resolvePluginCommandPath,
  stripContentFields,
  validateWebhookUrl,
} from "../src/hooks/hook-security.mjs";

function makeTempDir(prefix = "wb-hooks-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startLoopbackServer(handler, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, host, () => {
      const addr = server.address();
      const formattedHost = host.includes(":") ? `[${host}]` : host;
      resolve({
        server,
        url: `http://${formattedHost}:${addr.port}/hook`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("event matching supports exact and trailing wildcard patterns", () => {
  assert.ok(STANDARD_HOOK_EVENTS.includes("session.created"));
  assert.ok(STANDARD_HOOK_EVENTS.includes("quota.low"));
  assert.ok(STANDARD_HOOK_EVENTS.includes("hook.test"));

  assert.equal(matchesHookEvent("session.turn.completed", "session.turn.completed"), true);
  assert.equal(matchesHookEvent("session.turn.*", "session.turn.started"), true);
  assert.equal(matchesHookEvent("session.turn.*", "session.turn.interrupted"), true);
  assert.equal(matchesHookEvent("session.turn.*", "session.turn"), false);
  assert.equal(matchesHookEvent("session.turn.*", "session.message.delivered"), false);
  assert.equal(matchesHookEvent("*", "quota.reset"), true);
});

test("security helpers strip content, block private IPs, enforce HTTPS, and contain command paths", () => {
  const stripped = stripContentFields({
    chatId: "c1",
    messageId: "m1",
    content: "secret",
    nested: { text: "hidden", ok: true, items: [{ body: "gone", id: 7 }] },
  });
  assert.deepEqual(stripped, { chatId: "c1", messageId: "m1", nested: { ok: true, items: [{ id: 7 }] } });

  // Plaintext HTTP allowed only on loopback
  assert.equal(validateWebhookUrl("http://127.0.0.1:8080/h").loopback, true);
  assert.equal(validateWebhookUrl("http://[::1]:8080/h").loopback, true);
  assert.equal(validateWebhookUrl("http://localhost:8080/h").loopback, true);
  assert.throws(() => validateWebhookUrl("http://example.com/hook"), (e) => e.code === "HTTPS_REQUIRED");
  assert.throws(() => validateWebhookUrl("http://10.0.0.1/hook"), (e) => e.code === "HTTPS_REQUIRED");

  // Private / link-local / mapped IPv6 blocked even over HTTPS
  for (const ip of [
    "10.0.0.5",
    "172.16.4.1",
    "192.168.1.10",
    "169.254.169.254",
    "127.0.0.1",
    "100.64.0.1",
    "::1",
    "::ffff:169.254.169.254",
    "fe80::1",
    "fc00::1",
    "64:ff9b::10.0.0.1",
  ]) {
    assert.equal(isBlockedNonLoopbackIp(ip), true, `expected ${ip} blocked`);
  }
  assert.equal(isBlockedNonLoopbackIp("93.184.216.34"), false);
  assert.throws(() => validateWebhookUrl("https://169.254.169.254/latest"), (e) => e.code === "BLOCKED_PRIVATE_IP");
  assert.throws(() => validateWebhookUrl("https://user:pass@example.com/hook"), (e) => e.code === "INVALID_WEBHOOK_URL");

  // Symlink escape and absolute command rejection
  const root = makeTempDir();
  try {
    const pluginDir = path.join(root, "plugin");
    fs.mkdirSync(pluginDir, { recursive: true });
    const outsideFile = path.join(root, "outside.mjs");
    fs.writeFileSync(outsideFile, "console.log('escape');\n", "utf8");
    const linkPath = path.join(pluginDir, "escape.mjs");
    fs.symlinkSync(outsideFile, linkPath);

    assert.throws(() => resolvePluginCommandPath(pluginDir, "/bin/echo"), (e) => e.code === "COMMAND_PATH_ESCAPE");
    assert.throws(() => resolvePluginCommandPath(pluginDir, "../outside.mjs"), (e) => e.code === "COMMAND_PATH_ESCAPE");
    assert.throws(() => resolvePluginCommandPath(pluginDir, "escape.mjs"), (e) => e.code === "COMMAND_PATH_ESCAPE");

    const okFile = path.join(pluginDir, "run.mjs");
    fs.writeFileSync(okFile, "process.exit(0);\n", "utf8");
    const resolved = resolvePluginCommandPath(pluginDir, "run.mjs");
    assert.equal(resolved.realCommand, fs.realpathSync(okFile));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("directory command hook executes safely without shell and enforces content permission grant", async () => {
  const dataDir = makeTempDir();
  try {
    const pluginDir = path.join(dataDir, "state", "hooks", "audit-logger");
    fs.mkdirSync(pluginDir, { recursive: true });
    const outFile = path.join(pluginDir, "events.jsonl");
    const scriptPath = path.join(pluginDir, "handler.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        'import fs from "node:fs";',
        'let buf = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => { buf += c; });',
        'process.stdin.on("end", () => {',
        `  fs.appendFileSync(${JSON.stringify(outFile)}, buf, "utf8");`,
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(pluginDir, "hook.json"),
      JSON.stringify({
        name: "Audit Logger",
        permissions: ["content"],
        hooks: { "session.turn.*": { type: "command", command: "handler.mjs" } },
      }),
      "utf8",
    );

    const noPermDir = path.join(dataDir, "state", "hooks", "meta-only");
    fs.mkdirSync(noPermDir, { recursive: true });
    fs.writeFileSync(path.join(noPermDir, "noop.mjs"), "process.stdin.resume();\n", "utf8");
    fs.writeFileSync(
      path.join(noPermDir, "hook.json"),
      JSON.stringify({ name: "Meta Only", hooks: { "session.created": "noop.mjs" } }),
      "utf8",
    );

    const mgr = new StandardHooksManager({ dataDir });
    const hooks = mgr.listHooks();
    assert.equal(hooks.length, 2);

    // Without content permission declared, grant is rejected
    assert.throws(
      () => mgr.updateHook("dir:meta-only", { contentGranted: true }),
      (e) => e.code === "CONTENT_PERMISSION_NOT_DECLARED",
    );

    // By default content is stripped even when manifest declares permissions:['content']
    mgr.emitEvent("session.turn.completed", { chatId: "c1", content: "SENSITIVE_BODY", tokens: 42 });
    await mgr.flush();

    // Grant content explicitly -> content is passed through
    mgr.updateHook("dir:audit-logger", { contentGranted: true });
    mgr.emitEvent("session.turn.completed", { chatId: "c1", content: "VISIBLE_BODY", tokens: 99 });
    await mgr.flush();

    const lines = fs
      .readFileSync(outFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].contentIncluded, false);
    assert.equal("content" in lines[0].payload, false);
    assert.equal(lines[0].payload.tokens, 42);
    assert.equal(lines[1].contentIncluded, true);
    assert.equal(lines[1].payload.content, "VISIBLE_BODY");

    await mgr.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("webhook loopback delivery, redirect rejection, DNS rebinding block, and revoke queue drop", async () => {
  const dataDir = makeTempDir();
  const received = [];
  let delayMs = 0;
  let respondStatus = 200;

  const srv = await startLoopbackServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    received.push({ status: respondStatus, event: req.headers["x-workbench-event"], body: JSON.parse(body) });
    if (respondStatus >= 300 && respondStatus < 400) {
      res.writeHead(respondStatus, { Location: "http://127.0.0.1:9/redirect-target" });
      res.end();
      return;
    }
    res.writeHead(respondStatus, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });

  try {
    const mgr = new StandardHooksManager({
      dataDir,
      dnsLookupFn: async (hostname) => {
        if (hostname === "rebind.example.test") return [{ address: "10.20.30.40", family: 4 }];
        return [{ address: "93.184.216.34", family: 4 }];
      },
    });

    const wh = mgr.addWebhook({
      name: "Local Hook",
      url: srv.url,
      events: ["session.message.*", "quota.low"],
      contentGranted: true,
    });
    assert.equal(wh.effectiveContentAccess, true);

    // Persisted across refresh/restart
    const testRes = await mgr.testHook(wh.id, { content: "ping-secret" });
    assert.equal(testRes.ok, true);
    assert.equal(received[0].event, "hook.test");
    assert.equal(received[0].body.payload.content, "ping-secret");

    // 302 redirect must fail without following
    respondStatus = 302;
    const redirRes = await mgr.testHook(wh.id);
    assert.equal(redirRes.ok, false);
    assert.equal(redirRes.results[0].error, "REDIRECT_DISALLOWED_302");

    // Non-loopback hostname resolving to private IP must be blocked at dispatch
    const rebindHook = mgr.addWebhook({
      name: "Rebind",
      url: "https://rebind.example.test/hook",
      events: ["quota.low"],
    });
    const rebindRes = await mgr.testHook(rebindHook.id);
    assert.equal(rebindRes.ok, false);
    assert.match(rebindRes.results[0].error, /^BLOCKED_PRIVATE_IP/);
    mgr.removeHook(rebindHook.id);

    // Revoking contentGranted clears grant and drops queued events immediately
    respondStatus = 200;
    delayMs = 80;
    mgr.emitEvent("session.message.sending", { content: "first" });
    mgr.emitEvent("session.message.delivered", { content: "second" });
    mgr.emitEvent("session.message.failed", { content: "third" });
    const updated = mgr.updateHook(wh.id, { contentGranted: false });
    assert.equal(updated.contentGranted, false);
    assert.equal(updated.effectiveContentAccess, false);
    assert.ok(updated.stats.dropped >= 2, `expected queued items dropped, got ${updated.stats.dropped}`);
    await mgr.flush();
    await mgr.close();
  } finally {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("bounded FIFO queue caps at 256 and drops newest events without blocking", async () => {
  const dataDir = makeTempDir();
  let releaseAll;
  const gate = new Promise((r) => {
    releaseAll = r;
  });
  let notifyFirstHit;
  const firstHit = new Promise((r) => {
    notifyFirstHit = r;
  });
  let hitCount = 0;

  const srv = await startLoopbackServer(async (req, res) => {
    req.resume();
    hitCount += 1;
    if (hitCount === 1) notifyFirstHit();
    await gate;
    res.writeHead(200);
    res.end("ok");
  });

  try {
    const mgr = new StandardHooksManager({ dataDir });
    const wh = mgr.addWebhook({ name: "QueueCap", url: srv.url, events: ["quota.low"] });

    // Emit 1 in-flight + MAX_HOOK_QUEUE_SIZE queued + 14 overflow
    const total = MAX_HOOK_QUEUE_SIZE + 15;
    for (let i = 0; i < total; i += 1) {
      mgr.emitEvent("quota.low", { seq: i });
    }
    const mid = mgr.listHooks().find((h) => h.id === wh.id);
    assert.ok(mid.stats.dropped >= 14, `expected overflow dropped >= 14, got ${mid.stats.dropped}`);
    assert.equal(mid.stats.queued, MAX_HOOK_QUEUE_SIZE);

    await firstHit;
    assert.ok(hitCount >= 1);
    releaseAll();
    await mgr.close();
  } finally {
    releaseAll();
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("IPv6 loopback webhook delivery and command timeout enforcement", async () => {
  const dataDir = makeTempDir();
  let ipv6Srv = null;
  try {
    try {
      ipv6Srv = await startLoopbackServer((req, res) => {
        req.resume();
        res.writeHead(204);
        res.end();
      }, "::1");
    } catch {
      ipv6Srv = null;
    }

    const pluginDir = path.join(dataDir, "state", "hooks", "slow-cmd");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, "hang.mjs"), "setTimeout(() => {}, 10_000);\n", "utf8");
    fs.writeFileSync(
      path.join(pluginDir, "hook.json"),
      JSON.stringify({
        name: "Slow Cmd",
        timeoutMs: 1000,
        hooks: { "hook.test": { type: "command", command: "hang.mjs" } },
      }),
      "utf8",
    );

    const mgr = new StandardHooksManager({ dataDir });
    if (ipv6Srv) {
      const wh6 = mgr.addWebhook({ name: "IPv6 Loopback", url: ipv6Srv.url, events: ["quota.reset"] });
      const res6 = await mgr.testHook(wh6.id);
      assert.equal(res6.ok, true);
      assert.equal(res6.results[0].status, 204);
    }

    const slowRes = await mgr.testHook("dir:slow-cmd");
    assert.equal(slowRes.ok, false);
    assert.match(slowRes.results[0].error, /^COMMAND_TIMEOUT_1000MS$/);
    await mgr.close();
  } finally {
    if (ipv6Srv) await ipv6Srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("webhook HMAC-SHA256 signing hides plaintext secret in listHooks and clears on empty update", async () => {
  const dataDir = makeTempDir();
  const captured = [];
  const srv = await startLoopbackServer(async (req, res) => {
    let rawBody = "";
    req.setEncoding("utf8");
    for await (const chunk of req) rawBody += chunk;
    captured.push({ rawBody, sig: req.headers["x-workbench-signature-256"] || "" });
    res.writeHead(200);
    res.end("ok");
  });

  try {
    const secret = "whsec_test_signing_key_9f8e7d";
    const mgr = new StandardHooksManager({ dataDir });
    const created = mgr.addWebhook({
      name: "Signed Hook",
      url: srv.url,
      events: ["hook.test"],
      secret,
    });
    assert.equal(created.hasSecret, true);
    assert.equal("secret" in created, false);

    // Survives reload without exposing plaintext secret in listHooks()
    const reloaded = mgr.refresh().find((h) => h.id === created.id);
    assert.equal(reloaded.hasSecret, true);
    assert.equal("secret" in reloaded, false);

    const res1 = await mgr.testHook(created.id, { ping: 1 });
    assert.equal(res1.ok, true);
    const expectedSig = `sha256=${crypto.createHmac("sha256", secret).update(captured[0].rawBody, "utf8").digest("hex")}`;
    assert.equal(captured[0].sig, expectedSig);

    // Clearing secret removes signature header
    const cleared = mgr.updateHook(created.id, { secret: "" });
    assert.equal(cleared.hasSecret, false);
    const res2 = await mgr.testHook(created.id, { ping: 2 });
    assert.equal(res2.ok, true);
    assert.equal(captured[1].sig, "");

    await mgr.close();
  } finally {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
