import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAdminServer } from "../src/admin-server.mjs";
import { hashPassword } from "../src/remote-auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT_DIR, "src", "ui");
const TUNNEL_SCRIPT = path.join(ROOT_DIR, "scripts", "remote-tunnel.sh");

function makeTempDir(prefix = "wb-push-routes-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeClientSubscription(endpoint) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const authBuf = crypto.randomBytes(16);
  return {
    ecdh,
    authBuf,
    subscription: {
      endpoint,
      keys: {
        p256dh: ecdh.getPublicKey(null, "uncompressed").toString("base64url"),
        auth: authBuf.toString("base64url"),
      },
    },
  };
}

function decryptAes128GcmPayload(encrypted, clientEcdh, authBuf) {
  const salt = encrypted.subarray(0, 16);
  const rs = encrypted.readUInt32BE(16);
  const idLen = encrypted.readUInt8(20);
  assert.equal(rs, 4096);
  assert.equal(idLen, 65);
  const serverPub = encrypted.subarray(21, 21 + idLen);
  const body = encrypted.subarray(21 + idLen);
  const ciphertext = body.subarray(0, body.length - 16);
  const authTag = body.subarray(body.length - 16);

  const uaPub = clientEcdh.getPublicKey(null, "uncompressed");
  const sharedSecret = clientEcdh.computeSecret(serverPub);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "ascii"), uaPub, serverPub]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", sharedSecret, authBuf, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "ascii"), 16),
  );
  const nonce = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "ascii"), 12),
  );

  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end--;
  assert.equal(padded[end], 0x02);
  return padded.subarray(0, end);
}

function extractCookieHeader(response) {
  const raw = response.headers.getSetCookie?.() || [];
  for (const item of raw) {
    const part = item.split(";")[0].trim();
    if (part.startsWith("workbench_sid=")) return part;
  }
  const single = response.headers.get("set-cookie") || "";
  return single.split(";")[0].trim();
}

function connectSseStream(url, headers = {}) {
  const controller = new AbortController();
  const events = [];
  let buffer = "";
  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });

  const pump = (async () => {
    const res = await fetch(url, {
      headers: { Accept: "text/event-stream", ...headers },
      signal: controller.signal,
    });
    assert.equal(res.status, 200, `SSE ${url} returned ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      while (true) {
        const sep = buffer.indexOf("\n\n");
        if (sep < 0) break;
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let eventName = "message";
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (!line || line.startsWith(":")) continue;
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length > 0) {
          const raw = dataLines.join("\n");
          let data = raw;
          try {
            data = JSON.parse(raw);
          } catch {}
          events.push({ event: eventName, data });
          if (eventName === "ready" || eventName === "sse_hello") readyResolve();
        }
      }
    }
  })().catch((err) => {
    if (err?.name !== "AbortError") throw err;
  });

  return {
    events,
    ready,
    async waitForEvent(name, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find((e) => e.event === name);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for SSE event "${name}"`);
    },
    async close() {
      controller.abort();
      await pump.catch(() => {});
    },
  };
}

function createAuthTestServer(dataDir, { webPushFetchImpl, webPushEnabled } = {}) {
  const password = "push-test-password";
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({
      remoteAccess: {
        enabled: true,
        host: "127.0.0.1",
        tunnelPort: 0,
        allowLoopbackBypass: false,
        passwordHash: hashPassword(password),
      },
    }),
    "utf8",
  );
  const server = createAdminServer({
    rootDir: dataDir,
    uiDir: UI_DIR,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    disableAutomationAutoStart: true,
    webPushFetchImpl,
    webPushEnabled,
    logger: { log() {}, warn() {}, error() {} },
  });
  return { server, password };
}

test("PWA assets are publicly accessible under forced remote auth and /sw.js forces no-cache + Service-Worker-Allowed", async (t) => {
  const dir = makeTempDir("wb-push-public-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { server, password } = createAuthTestServer(dir);
  await server.start();
  t.after(() => server.stop());
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;

  // Public PWA assets return 200 anonymously
  const swRes = await fetch(`${baseUrl}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get("service-worker-allowed"), "/");
  assert.equal(swRes.headers.get("cache-control"), "no-cache");

  // Even when requested with its exact mtime ?v= param, /sw.js must remain no-cache
  const swMtime = Math.floor(fs.statSync(path.join(UI_DIR, "sw.js")).mtimeMs);
  const swVerRes = await fetch(`${baseUrl}/sw.js?v=${swMtime}`);
  assert.equal(swVerRes.status, 200);
  assert.equal(swVerRes.headers.get("service-worker-allowed"), "/");
  assert.equal(swVerRes.headers.get("cache-control"), "no-cache");

  const manifestRes = await fetch(`${baseUrl}/manifest.json`);
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get("content-type") || "", /application\/manifest\+json/i);

  for (const iconPath of ["/apple-touch-icon.png", "/icon-192.png", "/icon-512.png"]) {
    const iconRes = await fetch(`${baseUrl}${iconPath}`);
    assert.equal(iconRes.status, 200, `${iconPath} must be anonymous 200`);
    assert.match(iconRes.headers.get("content-type") || "", /image\/png/i);
    const bytes = Buffer.from(await iconRes.arrayBuffer());
    assert.ok(bytes.length > 100, `${iconPath} should contain PNG bytes`);
  }

  // /api/push/* endpoints require auth
  assert.equal((await fetch(`${baseUrl}/api/push/config`)).status, 401);
  assert.equal(
    (
      await fetch(`${baseUrl}/api/push/subscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/push/unsubscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/push/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    ).status,
    401,
  );

  // Authenticated index.html injects versioned pwa-push assets & mount point
  const loginRes = await fetch(`${baseUrl}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
    body: JSON.stringify({ password }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = extractCookieHeader(loginRes);
  assert.ok(cookie.startsWith("workbench_sid="));

  const indexRes = await fetch(`${baseUrl}/?unbundled=1`, { headers: { Cookie: cookie } });
  assert.equal(indexRes.status, 200);
  const html = await indexRes.text();
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="Workbench" \/>/);
  assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png" \/>/);
  assert.match(html, /href="\/pwa-push\.css\?v=\d+"/);
  assert.match(html, /src="\/pwa-push\.js\?v=\d+"/);
  assert.ok(html.indexOf('id="pwaPushSettingsMount"') < html.indexOf('id="lockedUseSettingsMount"'));
});

test("full /api/push/* lifecycle handles nested/flat subscribe, SSRF 400, test 201/410 pruning, and unsubscribe", async (t) => {
  const dir = makeTempDir("wb-push-lifecycle-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const c1 = makeClientSubscription("https://fcm.googleapis.com/fcm/send/device-1-secret");
  const c2 = makeClientSubscription("https://web.push.apple.com/device-2-gone-secret");
  const c3 = makeClientSubscription("https://updates.push.services.mozilla.com/wpush/v2/device-3-secret");
  const clients = new Map([
    [c1.subscription.endpoint, c1],
    [c2.subscription.endpoint, c2],
  ]);

  const sentPushes = [];
  const webPushFetchImpl = async (url, init) => {
    sentPushes.push({ url, init });
    if (url === c2.subscription.endpoint) {
      return { status: 410, statusText: "Gone", body: { cancel: async () => {} } };
    }
    return { status: 201, statusText: "Created", body: { cancel: async () => {} } };
  };

  const { server, password } = createAuthTestServer(dir, { webPushFetchImpl });
  await server.start();
  t.after(() => server.stop());
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;

  const loginRes = await fetch(`${baseUrl}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
    body: JSON.stringify({ password }),
  });
  const cookie = extractCookieHeader(loginRes);
  const authHeaders = {
    Cookie: cookie,
    Origin: baseUrl,
    "X-Requested-With": "fetch",
    "Content-Type": "application/json",
  };

  // GET /api/push/config
  const cfgRes = await fetch(`${baseUrl}/api/push/config`, { headers: { Cookie: cookie } });
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.ok, true);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.supported, true);
  assert.equal(cfg.publicKey, cfg.vapidPublicKey);
  assert.equal(Buffer.from(cfg.publicKey, "base64url").length, 65);
  assert.equal(cfg.subscriptionCount, 0);
  assert.equal("privateKey" in cfg, false);

  // Nested subscribe
  const sub1Res = await fetch(`${baseUrl}/api/push/subscribe`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      subscription: c1.subscription,
      deviceLabel: "iPhone 16 Pro",
      deviceName: "Ignored Fallback",
      userAgent: "CustomPWA/1.0",
    }),
  });
  assert.equal(sub1Res.status, 200);
  const sub1Json = await sub1Res.json();
  assert.equal(sub1Json.ok, true);
  assert.equal(sub1Json.subscription.deviceLabel, "iPhone 16 Pro");
  assert.equal(sub1Json.subscription.userAgent, "CustomPWA/1.0");
  assert.equal(sub1Json.subscriptionCount, 1);

  // Flat subscribe (missing userAgent falls back to header)
  const sub2Res = await fetch(`${baseUrl}/api/push/subscribe`, {
    method: "POST",
    headers: { ...authHeaders, "User-Agent": "HeaderFallbackUA/2.0" },
    body: JSON.stringify({
      endpoint: c2.subscription.endpoint,
      keys: c2.subscription.keys,
      deviceLabel: "iPad Safari",
    }),
  });
  assert.equal(sub2Res.status, 200);
  const sub2Json = await sub2Res.json();
  assert.equal(sub2Json.ok, true);
  assert.equal(sub2Json.subscription.userAgent, "HeaderFallbackUA/2.0");
  assert.equal(sub2Json.subscriptionCount, 2);

  // SSRF endpoint rejected with 400
  const ssrfRes = await fetch(`${baseUrl}/api/push/subscribe`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      endpoint: "https://127.0.0.1/internal/push",
      keys: c3.subscription.keys,
    }),
  });
  assert.equal(ssrfRes.status, 400);
  const ssrfJson = await ssrfRes.json();
  assert.equal(ssrfJson.ok, false);
  assert.match(ssrfJson.error, /blocked/i);

  // Invalid key rejected with 400
  const badKeyRes = await fetch(`${baseUrl}/api/push/subscribe`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      subscription: { endpoint: c3.subscription.endpoint, keys: { p256dh: "bad", auth: "bad" } },
    }),
  });
  assert.equal(badKeyRes.status, 400);
  const badKeyJson = await badKeyRes.json();
  assert.equal(badKeyJson.ok, false);
  assert.ok(badKeyJson.error);

  // POST /api/push/test -> 201 for c1, 410 auto-prunes c2
  const testRes = await fetch(`${baseUrl}/api/push/test`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      title: "路由测试推送",
      subtitle: "Wave 2",
      body: "确认全链路加密可用",
      chatId: "chat_route_42",
    }),
  });
  assert.equal(testRes.status, 200);
  const testJson = await testRes.json();
  assert.equal(testJson.ok, true);
  assert.equal(testJson.total, 2);
  assert.equal(testJson.sent, 1);
  assert.equal(testJson.removed, 1);
  assert.equal(testJson.failed, 0);
  assert.equal(sentPushes.length, 2);

  for (const push of sentPushes) {
    const client = clients.get(push.url);
    const decrypted = JSON.parse(
      decryptAes128GcmPayload(push.init.body, client.ecdh, client.authBuf).toString("utf8"),
    );
    assert.equal(decrypted.title, "路由测试推送");
    assert.equal(decrypted.chatId, "chat_route_42");
    assert.equal(decrypted.url, "/?chatId=chat_route_42");
  }

  // Confirm c2 was pruned in isolated stateDir/web-push.json
  const cfgAfterTest = await (await fetch(`${baseUrl}/api/push/config`, { headers: { Cookie: cookie } })).json();
  assert.equal(cfgAfterTest.subscriptionCount, 1);
  assert.equal(cfgAfterTest.subscriptions[0].id, sub1Json.subscription.id);
  assert.equal(fs.existsSync(path.join(dir, "state", "web-push.json")), true);

  // Subscribe c3 and unsubscribe via nested { subscription: { endpoint } } and { id }
  const sub3Json = await (
    await fetch(`${baseUrl}/api/push/subscribe`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ subscription: c3.subscription, deviceName: "Firefox Desktop" }),
    })
  ).json();
  assert.equal(sub3Json.subscription.deviceLabel, "Firefox Desktop");
  assert.equal(sub3Json.subscriptionCount, 2);

  const unsubNested = await (
    await fetch(`${baseUrl}/api/push/unsubscribe`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ subscription: { endpoint: c3.subscription.endpoint } }),
    })
  ).json();
  assert.equal(unsubNested.ok, true);
  assert.equal(unsubNested.removed, 1);
  assert.equal(unsubNested.subscriptionCount, 1);

  const unsubById = await (
    await fetch(`${baseUrl}/api/push/unsubscribe`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: sub1Json.subscription.id }),
    })
  ).json();
  assert.equal(unsubById.ok, true);
  assert.equal(unsubById.removed, 1);
  assert.equal(unsubById.subscriptionCount, 0);
});

test("notifyDesktop fans out encrypted Web Push in parallel even when nativeBrowserClients > 0", async (t) => {
  const dir = makeTempDir("wb-push-fanout-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const phone = makeClientSubscription("https://web.push.apple.com/iphone-fanout-secret");
  let resolvePush;
  const pushReceived = new Promise((resolve) => {
    resolvePush = resolve;
  });

  const webPushFetchImpl = async (url, init) => {
    resolvePush({ url, init });
    return { status: 201, statusText: "Created", body: { cancel: async () => {} } };
  };

  const server = createAdminServer({
    rootDir: dir,
    uiDir: UI_DIR,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    disableAutomationAutoStart: true,
    webPushFetchImpl,
    logger: { log() {}, warn() {}, error() {} },
  });
  await server.start();
  t.after(() => server.stop());
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;

  // Subscribe phone via API
  const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription: phone.subscription, deviceLabel: "iPhone PWA" }),
  });
  assert.equal(subRes.status, 200);

  // Connect native macOS SSE client
  const nativeStream = connectSseStream(`${baseUrl}/api/native-browser/events`, {
    "X-Workbench-Client": "macos-native",
  });
  await nativeStream.ready;
  t.after(() => nativeStream.close());

  const outcome = server.notifyDesktop({
    title: "需要确认审批",
    subtitle: "协作群",
    body: "桌面在线时手机也要收到锁屏推送",
    chatId: "chat_fanout_99",
    itemId: "perm:req_99",
  });

  // Preserve original notifyDesktop return contract
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.channel, "native_sse");
  assert.equal(outcome.id, "perm:req_99");

  const nativeEv = await nativeStream.waitForEvent("desktop_notify");
  assert.equal(nativeEv.data.chatId, "chat_fanout_99");

  const pushReq = await Promise.race([
    pushReceived,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for Web Push fan-out")), 3000)),
  ]);
  assert.equal(pushReq.url, phone.subscription.endpoint);
  const decrypted = JSON.parse(
    decryptAes128GcmPayload(pushReq.init.body, phone.ecdh, phone.authBuf).toString("utf8"),
  );
  assert.equal(decrypted.id, "perm:req_99");
  assert.equal(decrypted.title, "需要确认审批");
  assert.equal(decrypted.chatId, "chat_fanout_99");
  assert.equal(decrypted.itemId, "perm:req_99");
  assert.equal(decrypted.url, "/?chatId=chat_fanout_99");
});

test("app.js wiring and remote-tunnel.sh TLS flags/validation contracts", () => {
  const appSrc = fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8");
  assert.match(appSrc, /window\.WorkbenchPwaPush\?\.onOpenTab\?\.\(\)/);
  assert.match(appSrc, /window\.WorkbenchPwaPush\?\.init\?\.\(\{/);
  assert.match(appSrc, /mountEl:\s*document\.getElementById\("pwaPushSettingsMount"\)/);
  assert.match(appSrc, /window\.WorkbenchPwaPush\?\.registerServiceWorker\?\.\(\);/);
  assert.match(appSrc, /window\.WorkbenchPwaPush\?\.consumeInitialDeepLink\?\.\(\);/);

  const helpRes = spawnSync("/bin/bash", [TUNNEL_SCRIPT, "--help"], { encoding: "utf8" });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--tls-cert/);
  assert.match(helpRes.stdout, /--tls-key/);
  assert.match(helpRes.stdout, /WORKBENCH_REMOTE_TLS_CERT/);
  assert.match(helpRes.stdout, /WORKBENCH_REMOTE_TLS_KEY/);

  const onlyCert = spawnSync("/bin/bash", [TUNNEL_SCRIPT, "help", "--tls-cert", "/tmp/c.pem"], {
    encoding: "utf8",
  });
  assert.notEqual(onlyCert.status, 0);
  assert.match(onlyCert.stderr, /must be provided together/);

  const onlyKeyEnv = spawnSync("/bin/bash", [TUNNEL_SCRIPT, "help"], {
    encoding: "utf8",
    env: { ...process.env, WORKBENCH_REMOTE_TLS_KEY: "/tmp/k.pem" },
  });
  assert.notEqual(onlyKeyEnv.status, 0);
  assert.match(onlyKeyEnv.stderr, /must be provided together/);
});

test("admin-server applies VAPID subject precedence without rotating keys and uses getSubscriptionCount() in notifyDesktop", async (t) => {
  const dir = makeTempDir("wb-push-subject-prec-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, "state", "web-push.json");

  // 1. config.webPush.subject
  const s1 = createAdminServer({
    rootDir: dir,
    uiDir: UI_DIR,
    host: "127.0.0.1",
    port: 0,
    initialConfig: { webPush: { subject: "mailto:cfg@example.com" } },
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    disableAutomationAutoStart: true,
    logger: { log() {}, warn() {}, error() {} },
  });
  const pubKey = s1.webPushManager.getPublicConfig().vapidPublicKey;
  assert.equal(JSON.parse(fs.readFileSync(storePath, "utf8")).vapid.subject, "mailto:cfg@example.com");

  // 2. WORKBENCH_VAPID_SUBJECT overrides config.webPush.subject without rotating keys
  const s2 = createAdminServer({
    rootDir: dir,
    uiDir: UI_DIR,
    host: "127.0.0.1",
    port: 0,
    env: { ...process.env, WORKBENCH_VAPID_SUBJECT: "https://env.example.org" },
    initialConfig: { webPush: { subject: "mailto:cfg@example.com" } },
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    disableAutomationAutoStart: true,
    logger: { log() {}, warn() {}, error() {} },
  });
  assert.equal(s2.webPushManager.getPublicConfig().vapidPublicKey, pubKey);
  assert.equal(JSON.parse(fs.readFileSync(storePath, "utf8")).vapid.subject, "https://env.example.org");

  // 3. options.webPushSubject overrides WORKBENCH_VAPID_SUBJECT without rotating keys
  const s3 = createAdminServer({
    rootDir: dir,
    uiDir: UI_DIR,
    host: "127.0.0.1",
    port: 0,
    webPushSubject: "mailto:opt@example.net",
    env: { ...process.env, WORKBENCH_VAPID_SUBJECT: "https://env.example.org" },
    initialConfig: { webPush: { subject: "mailto:cfg@example.com" } },
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    disableAutomationAutoStart: true,
    logger: { log() {}, warn() {}, error() {} },
  });
  assert.equal(s3.webPushManager.getPublicConfig().vapidPublicKey, pubKey);
  assert.equal(JSON.parse(fs.readFileSync(storePath, "utf8")).vapid.subject, "mailto:opt@example.net");

  // 4. notifyDesktop calls getSubscriptionCount() and avoids getPublicConfig()
  let countCalls = 0;
  let configCalls = 0;
  let notifyCalls = 0;
  const spyMgr = {
    getSubscriptionCount() {
      countCalls += 1;
      return 0;
    },
    getPublicConfig() {
      configCalls += 1;
      return { supported: true, vapidPublicKey: pubKey, subscriptionCount: 0, subscriptions: [] };
    },
    async notify() {
      notifyCalls += 1;
      return { sent: 0, failed: 0, removed: 0, total: 0, results: [] };
    },
  };
  const s4 = createAdminServer({
    rootDir: dir,
    uiDir: UI_DIR,
    host: "127.0.0.1",
    port: 0,
    webPushManager: spyMgr,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    disableAutomationAutoStart: true,
    logger: { log() {}, warn() {}, error() {} },
  });
  s4.notifyDesktop({ title: "Perf Check", body: "No subscribers" });
  assert.equal(countCalls, 1);
  assert.equal(configCalls, 0);
  assert.equal(notifyCalls, 0);
});
