import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_VAPID_SUBJECT,
  MAX_PUSH_PAYLOAD_BYTES,
  PUSH_RECORD_SIZE,
  WEB_PUSH_STORE_FILENAME,
  buildVapidAuthorizationHeader,
  createWebPushManager,
  encryptWebPushPayload,
  generateVapidKeyPair,
  normalizeVapidSubject,
  validatePushEndpoint,
} from "../src/web-push-manager.mjs";
import {
  buildForwardHeaders,
  createForwarderServer,
  resolveTlsOptions,
} from "../scripts/remote-forwarder.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FORWARDER_SCRIPT = path.resolve(__dirname, "..", "scripts", "remote-forwarder.mjs");

function makeTempDir(prefix = "wb-web-push-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeClientSubscription(endpoint = "https://fcm.googleapis.com/fcm/send/secret-token-123") {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    ecdh,
    authBuf: auth,
    subscription: {
      endpoint,
      keys: {
        p256dh: ecdh.getPublicKey(null, "uncompressed").toString("base64url"),
        auth: auth.toString("base64url"),
      },
    },
  };
}

function decryptAes128GcmPayload(encrypted, clientEcdh, authBuf) {
  assert.ok(Buffer.isBuffer(encrypted));
  assert.ok(encrypted.length >= 86 + 1 + 16, "encrypted payload must include header, delimiter, and tag");

  const salt = encrypted.subarray(0, 16);
  const rs = encrypted.readUInt32BE(16);
  const idLen = encrypted.readUInt8(20);
  assert.equal(rs, PUSH_RECORD_SIZE);
  assert.equal(idLen, 65);

  const serverPub = encrypted.subarray(21, 21 + idLen);
  assert.equal(serverPub[0], 0x04);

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
  assert.equal(padded[end], 0x02, "final record delimiter must be 0x02");
  return padded.subarray(0, end);
}

function publicKeyObjectFromRawUncompressed(rawB64u) {
  const raw = Buffer.from(rawB64u, "base64url");
  assert.equal(raw.length, 65);
  assert.equal(raw[0], 0x04);
  return crypto.createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: raw.subarray(1, 33).toString("base64url"),
      y: raw.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
}

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [FORWARDER_SCRIPT, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function generateSelfSignedCert(dir) {
  const certPath = path.join(dir, "cert.pem");
  const keyPath = path.join(dir, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "pipe" },
  );
  return { certPath, keyPath };
}

function httpGetJson({ port, path: reqPath = "/", tls = false, headers = {} }) {
  return new Promise((resolve, reject) => {
    const mod = tls ? https : http;
    const req = mod.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: reqPath,
        headers,
        ...(tls ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("generateVapidKeyPair and buildVapidAuthorizationHeader produce verifiable ES256 JWT", () => {
  const pair = generateVapidKeyPair();
  const rawPub = Buffer.from(pair.publicKey, "base64url");
  assert.equal(rawPub.length, 65);
  assert.equal(rawPub[0], 0x04);
  assert.equal(pair.privateKey.kty, "EC");
  assert.equal(pair.privateKey.crv, "P-256");
  assert.ok(pair.privateKey.d);

  const nowMs = Date.UTC(2026, 11, 22, 4, 0, 0);
  const endpoint = "https://fcm.googleapis.com/fcm/send/device-token-abc";
  const subject = "mailto:admin@example.com";
  const authHeader = buildVapidAuthorizationHeader({
    endpoint,
    subject,
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    nowMs,
  });

  const match = authHeader.match(/^vapid t=([^,\s]+), k=([^\s]+)$/);
  assert.ok(match, `unexpected Authorization header format: ${authHeader}`);
  const [, jwt, keyStr] = match;
  assert.equal(keyStr, pair.publicKey);

  const parts = jwt.split(".");
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  const signature = Buffer.from(parts[2], "base64url");

  assert.deepEqual(header, { typ: "JWT", alg: "ES256" });
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.equal(claims.sub, subject);
  assert.equal(claims.exp, Math.floor(nowMs / 1000) + 12 * 3600);
  assert.equal(signature.length, 64);

  const pubKeyObj = publicKeyObjectFromRawUncompressed(keyStr);
  const verified = crypto.verify(
    "sha256",
    Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"),
    { key: pubKeyObj, dsaEncoding: "ieee-p1363" },
    signature,
  );
  assert.equal(verified, true);

  const otherPair = generateVapidKeyPair();
  assert.throws(() =>
    buildVapidAuthorizationHeader({
      endpoint,
      subject,
      publicKey: otherPair.publicKey,
      privateKey: pair.privateKey,
      nowMs,
    }),
  );
  assert.throws(() =>
    buildVapidAuthorizationHeader({
      endpoint: "http://fcm.googleapis.com/fcm/send/insecure",
      subject,
      publicKey: pair.publicKey,
      privateKey: pair.privateKey,
      nowMs,
    }),
  );
});

test("encryptWebPushPayload round-trips RFC 8291 aes128gcm byte-for-byte", () => {
  const client = makeClientSubscription();
  const originalObj = {
    id: "push_123",
    title: "任务完成 · Agent Workbench",
    subtitle: "push-core-dev",
    body: "零依赖 Web Push 加密验证 🚀 中文与 Emoji 逐字节一致",
    chatId: "chat_abc",
    itemId: "item_xyz",
    url: "/?chat=chat_abc",
    ts: 1797909317910,
  };
  const originalBuf = Buffer.from(JSON.stringify(originalObj), "utf8");

  const enc1 = encryptWebPushPayload(originalBuf, client.subscription);
  const enc2 = encryptWebPushPayload(originalBuf, client.subscription.keys);
  assert.notEqual(Buffer.compare(enc1, enc2), 0, "fresh salt/ephemeral key must produce distinct ciphertext");

  const dec1 = decryptAes128GcmPayload(enc1, client.ecdh, client.authBuf);
  const dec2 = decryptAes128GcmPayload(enc2, client.ecdh, client.authBuf);
  assert.equal(Buffer.compare(dec1, originalBuf), 0);
  assert.equal(Buffer.compare(dec2, originalBuf), 0);

  // Empty payload boundary
  const emptyEnc = encryptWebPushPayload("", client.subscription.keys);
  const emptyDec = decryptAes128GcmPayload(emptyEnc, client.ecdh, client.authBuf);
  assert.equal(emptyDec.length, 0);

  // Single-record size overflow rejected
  assert.throws(() =>
    encryptWebPushPayload(Buffer.alloc(PUSH_RECORD_SIZE - 16, 0x61), client.subscription.keys),
  );
});

test("validatePushEndpoint blocks SSRF and allows public HTTPS push endpoints", () => {
  const allowed = [
    "https://fcm.googleapis.com/fcm/send/abc123",
    "https://web.push.apple.com/QAbcDef123456",
    "https://updates.push.services.mozilla.com/wpush/v2/token",
    "https://[2606:2800:220:1:248:1893:25c8:1946]/push/abc",
  ];
  for (const url of allowed) {
    const res = validatePushEndpoint(url);
    assert.equal(res.url, new URL(url).toString());
  }

  const blocked = [
    "",
    "http://fcm.googleapis.com/fcm/send/abc",
    "ftp://fcm.googleapis.com/push",
    "https://user:pass@fcm.googleapis.com/push",
    "https://localhost/push",
    "https://localhost./push",
    "https://sub.localhost/push",
    "https://macbook.local/push",
    "https://printer.local./push",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://intranet/push",
    "https://127.0.0.1/push",
    "https://127.4.5.6/push",
    "https://127.1/push",
    "https://0177.0.0.1/push",
    "https://0x7f000001/push",
    "https://2130706433/push",
    "https://0.0.0.0/push",
    "https://10.0.0.1/push",
    "https://172.16.0.1/push",
    "https://172.31.255.255/push",
    "https://192.168.1.100/push",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.64.0.1/push",
    "https://224.0.0.1/push",
    "https://[::1]/push",
    "https://[::]/push",
    "https://[::ffff:127.0.0.1]/push",
    "https://[::ffff:10.0.0.1]/push",
    "https://[::ffff:192.168.1.1]/push",
    "https://[::ffff:169.254.169.254]/push",
    "https://[::ffff:0:127.0.0.1]/push",
    "https://[::ffff:0:169.254.169.254]/push",
    "https://[2001::1]/push",
    "https://[64:ff9b::1]/push",
    "https://[fc00::1]/push",
    "https://[fd12:3456::1]/push",
    "https://[fe80::1]/push",
    "https://[64:ff9b::127.0.0.1]/push",
    "https://[2002:7f00:0001::]/push",
    "https://[fe80::1%25eth0]/push",
  ];
  for (const url of blocked) {
    assert.throws(() => validatePushEndpoint(url), `expected blocked endpoint: ${url}`);
  }
});

test("createWebPushManager persists VAPID keys, deduplicates subscriptions, and sanitizes public config", (t) => {
  const stateDir = makeTempDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const mgr1 = createWebPushManager({ stateDir });
  const storePath = path.join(stateDir, WEB_PUSH_STORE_FILENAME);
  assert.equal(fs.existsSync(storePath), true);
  assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);

  const pub1 = mgr1.getPublicConfig();
  assert.equal(pub1.supported, true);
  assert.equal(pub1.subscriptionCount, 0);
  assert.equal(Buffer.from(pub1.vapidPublicKey, "base64url").length, 65);
  assert.equal("privateKey" in pub1, false);

  const c1 = makeClientSubscription("https://web.push.apple.com/secret-device-path-1");
  const c1Updated = makeClientSubscription("https://web.push.apple.com/secret-device-path-1");
  const s1 = mgr1.subscribe({
    endpoint: c1.subscription.endpoint,
    keys: c1.subscription.keys,
    deviceLabel: "iPhone 16 Pro",
    userAgent: "Mozilla/5.0 iPhone",
  });
  const s1b = mgr1.subscribe({
    endpoint: c1Updated.subscription.endpoint,
    keys: c1Updated.subscription.keys,
    deviceLabel: "iPhone 16 Pro Max",
    userAgent: "Mozilla/5.0 iPhone",
  });
  assert.equal(s1.id, s1b.id);
  assert.equal(s1b.deviceLabel, "iPhone 16 Pro Max");
  assert.equal(s1b.endpointHost, "web.push.apple.com");
  assert.equal("endpoint" in s1b, false);
  assert.equal("keys" in s1b, false);
  assert.equal("p256dh" in s1b, false);
  assert.equal("auth" in s1b, false);
  assert.equal(JSON.stringify(s1b).includes("secret-device-path-1"), false);

  // Invalid keys rejected
  assert.throws(() =>
    mgr1.subscribe({
      endpoint: "https://fcm.googleapis.com/fcm/send/bad-key",
      keys: { p256dh: Buffer.alloc(33, 0x02).toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") },
    }),
  );
  assert.throws(() =>
    mgr1.subscribe({
      endpoint: "https://fcm.googleapis.com/fcm/send/off-curve",
      keys: {
        p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0)]).toString("base64url"),
        auth: crypto.randomBytes(16).toString("base64url"),
      },
    }),
  );
  assert.throws(() =>
    mgr1.subscribe({
      endpoint: "https://fcm.googleapis.com/fcm/send/bad-auth",
      keys: { p256dh: c1.subscription.keys.p256dh, auth: crypto.randomBytes(12).toString("base64url") },
    }),
  );

  // Reloading manager preserves VAPID keys and subscriptions
  const mgr2 = createWebPushManager({ stateDir });
  const pub2 = mgr2.getPublicConfig();
  assert.equal(pub2.vapidPublicKey, pub1.vapidPublicKey);
  assert.equal(pub2.subscriptionCount, 1);
  assert.equal(pub2.subscriptions[0].id, s1.id);
  assert.equal(JSON.stringify(pub2).includes("secret-device-path-1"), false);

  // Unsubscribe non-matching is a no-op; matching removes and persists
  assert.deepEqual(mgr2.unsubscribe({ id: "sub_missing" }), { removed: 0, subscriptionCount: 1 });
  assert.deepEqual(mgr2.unsubscribe({ id: s1.id }), { removed: 1, subscriptionCount: 0 });
  const mgr3 = createWebPushManager({ stateDir });
  assert.equal(mgr3.getPublicConfig().subscriptionCount, 0);

  // Corrupt state file regenerates cleanly
  fs.writeFileSync(storePath, "{broken-json", "utf8");
  const mgrRecovered = createWebPushManager({ stateDir, logger: { warn() {} } });
  assert.equal(Buffer.from(mgrRecovered.getPublicConfig().vapidPublicKey, "base64url").length, 65);
  assert.equal(mgrRecovered.getPublicConfig().subscriptionCount, 0);
});

test("notify and sendTest handle 201/410/404/500 responses, 3KB cap, and auto-prune expired subscriptions", async (t) => {
  const stateDir = makeTempDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const c201 = makeClientSubscription("https://fcm.googleapis.com/fcm/send/sub-201-secret");
  const c410 = makeClientSubscription("https://web.push.apple.com/sub-410-secret");
  const c500 = makeClientSubscription("https://updates.push.services.mozilla.com/wpush/v2/sub-500-secret");
  const clientsByUrl = new Map([
    [c201.subscription.endpoint, c201],
    [c410.subscription.endpoint, c410],
    [c500.subscription.endpoint, c500],
  ]);

  const seenRequests = [];
  const fetchImpl = async (url, init) => {
    seenRequests.push({ url, init });
    if (url === c201.subscription.endpoint) {
      return { status: 201, statusText: "Created", body: { cancel: async () => {} } };
    }
    if (url === c410.subscription.endpoint) {
      return { status: 410, statusText: "Gone", body: { cancel: async () => {} } };
    }
    return {
      status: 500,
      statusText: "Internal Server Error",
      text: async () => `boom at ${url}`,
    };
  };

  const mgr = createWebPushManager({ stateDir, fetchImpl });
  const sub201 = mgr.subscribe({ endpoint: c201.subscription.endpoint, keys: c201.subscription.keys, deviceLabel: "OK" });
  const sub410 = mgr.subscribe({ endpoint: c410.subscription.endpoint, keys: c410.subscription.keys, deviceLabel: "Gone" });
  const sub500 = mgr.subscribe({ endpoint: c500.subscription.endpoint, keys: c500.subscription.keys, deviceLabel: "Fail" });

  // Send oversized Unicode payload to exercise 3KB truncation and end-to-end decryption
  const notifyRes = await mgr.notify({
    id: "n_1",
    title: "新回复",
    subtitle: "研发组",
    body: "测试消息内容😀".repeat(600),
    chatId: "chat_1",
    itemId: "item_1",
    url: "/?chat=chat_1",
    ts: 1700000000000,
  });

  assert.equal(notifyRes.total, 3);
  assert.equal(notifyRes.sent, 1);
  assert.equal(notifyRes.removed, 1);
  assert.equal(notifyRes.failed, 1);

  assert.equal(seenRequests.length, 3);
  for (const req of seenRequests) {
    assert.equal(req.init.method, "POST");
    assert.equal(req.init.redirect, "manual");
    assert.equal(req.init.headers["Content-Encoding"], "aes128gcm");
    assert.equal(req.init.headers["Content-Type"], "application/octet-stream");
    assert.ok(Number(req.init.headers.TTL) > 0);
    assert.equal(req.init.headers.Urgency, "high");
    assert.match(req.init.headers.Authorization, /^vapid t=[^,\s]+, k=[^\s]+$/);

    const client = clientsByUrl.get(req.url);
    const decrypted = decryptAes128GcmPayload(req.init.body, client.ecdh, client.authBuf);
    assert.ok(decrypted.length <= MAX_PUSH_PAYLOAD_BYTES, `payload exceeded 3KB: ${decrypted.length}`);
    const parsed = JSON.parse(decrypted.toString("utf8"));
    assert.equal(parsed.id, "n_1");
    assert.equal(parsed.title, "新回复");
    assert.equal(parsed.subtitle, "研发组");
    assert.equal(parsed.chatId, "chat_1");
    assert.equal(parsed.itemId, "item_1");
    assert.equal(parsed.url, "/?chat=chat_1");
    assert.equal(parsed.ts, 1700000000000);
  }

  const afterCfg = mgr.getPublicConfig();
  assert.equal(afterCfg.subscriptionCount, 2);
  const live201 = afterCfg.subscriptions.find((s) => s.id === sub201.id);
  const live410 = afterCfg.subscriptions.find((s) => s.id === sub410.id);
  const live500 = afterCfg.subscriptions.find((s) => s.id === sub500.id);
  assert.ok(live201.lastSentAt);
  assert.equal(live201.lastError, null);
  assert.equal(live410, undefined);
  assert.ok(live500.lastError && live500.lastError.includes("500"));
  assert.equal(live500.lastError.includes("sub-500-secret"), false, "lastError must not leak endpoint token");

  // Auto-pruned 410 stays gone after reload
  const reloaded = createWebPushManager({ stateDir, fetchImpl });
  assert.equal(reloaded.getPublicConfig().subscriptionCount, 2);

  // sendTest targets only specified id; 201 clears previous lastError on sub500
  seenRequests.length = 0;
  const okFetch = async (url, init) => {
    seenRequests.push({ url, init });
    return { status: 200, statusText: "OK", body: { cancel: async () => {} } };
  };
  const mgrOk = createWebPushManager({ stateDir, fetchImpl: okFetch });
  const testRes = await mgrOk.sendTest({ id: sub500.id, title: "Ping", body: "Recovered" });
  assert.equal(testRes.total, 1);
  assert.equal(testRes.sent, 1);
  assert.equal(seenRequests[0].url, c500.subscription.endpoint);
  const recovered500 = mgrOk.getPublicConfig().subscriptions.find((s) => s.id === sub500.id);
  assert.equal(recovered500.lastError, null);
  assert.ok(recovered500.lastSentAt);

  // 404 also auto-removes subscription
  const mgr404 = createWebPushManager({
    stateDir,
    fetchImpl: async () => ({ status: 404, statusText: "Not Found" }),
  });
  const res404 = await mgr404.sendTest({ id: sub500.id });
  assert.equal(res404.removed, 1);
  assert.equal(mgr404.getPublicConfig().subscriptionCount, 1);

  // Thrown network error doesn't crash notify
  const mgrThrow = createWebPushManager({
    stateDir,
    fetchImpl: async (url) => {
      throw new Error(`network down for ${url}`);
    },
  });
  const resThrow = await mgrThrow.notify({ title: "Down" });
  assert.equal(resThrow.failed, 1);
  assert.equal(resThrow.results[0].ok, false);
  const afterThrow = mgrThrow.getPublicConfig().subscriptions[0];
  assert.ok(afterThrow.lastError.includes("network down"));
  assert.equal(afterThrow.lastError.includes("sub-201-secret"), false);
});

test("notify does not delete a subscription refreshed while a stale 410 is in flight", async (t) => {
  const stateDir = makeTempDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const oldClient = makeClientSubscription("https://fcm.googleapis.com/fcm/send/refresh-race");
  const newClient = makeClientSubscription("https://fcm.googleapis.com/fcm/send/refresh-race");

  let release410;
  const gate = new Promise((resolve) => {
    release410 = resolve;
  });
  const mgr = createWebPushManager({
    stateDir,
    fetchImpl: async () => {
      await gate;
      return { status: 410, statusText: "Gone" };
    },
  });

  mgr.subscribe({ endpoint: oldClient.subscription.endpoint, keys: oldClient.subscription.keys });
  const inFlight = mgr.notify({ title: "Old" });
  mgr.subscribe({ endpoint: newClient.subscription.endpoint, keys: newClient.subscription.keys });
  release410();

  await inFlight;
  assert.equal(mgr.getPublicConfig().subscriptionCount, 1);
  assert.equal(mgr.getSubscriptionCount(), 1);
});

test("DEFAULT_VAPID_SUBJECT is non-localhost, migrates legacy mailto:workbench@localhost without rotating keys, and validates subjects", (t) => {
  const stateDir = makeTempDir("wb-vapid-subject-");
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  assert.equal(DEFAULT_VAPID_SUBJECT.includes("localhost"), false);
  assert.equal(normalizeVapidSubject(""), DEFAULT_VAPID_SUBJECT);
  assert.equal(normalizeVapidSubject("mailto:ops@example.com"), "mailto:ops@example.com");
  assert.equal(normalizeVapidSubject("https://push.example.com"), "https://push.example.com");

  const invalidSubjects = [
    "mailto:workbench@localhost",
    "mailto:admin@sub.localhost",
    "mailto:admin@box.local",
    "mailto:admin@nodot",
    "mailto:admin@127.0.0.1",
    "https://localhost/",
    "https://127.0.0.1/",
    "https://printer.local/",
    "http://example.com/",
    "https://user:pass@example.com/",
  ];
  for (const bad of invalidSubjects) {
    assert.throws(() => normalizeVapidSubject(bad), `expected invalid subject: ${bad}`);
  }

  // Seed legacy state file with old mailto:workbench@localhost default
  const pair = generateVapidKeyPair();
  const c = makeClientSubscription("https://web.push.apple.com/legacy-sub-token");
  const storePath = path.join(stateDir, WEB_PUSH_STORE_FILENAME);
  fs.writeFileSync(
    storePath,
    JSON.stringify({
      version: 1,
      vapid: {
        publicKey: pair.publicKey,
        privateKey: pair.privateKey,
        subject: "mailto:workbench@localhost",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      subscriptions: [
        {
          id: "sub_legacy_1",
          endpoint: c.subscription.endpoint,
          endpointHost: "web.push.apple.com",
          keys: c.subscription.keys,
          deviceLabel: "Legacy iPhone",
          userAgent: "Safari",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          lastSentAt: null,
          lastError: null,
        },
      ],
    }),
    { mode: 0o600 },
  );

  // Migrates legacy default subject without rotating key pair or dropping subscriptions
  const migratedMgr = createWebPushManager({ stateDir });
  assert.equal(migratedMgr.getPublicConfig().vapidPublicKey, pair.publicKey);
  assert.equal(migratedMgr.getSubscriptionCount(), 1);
  const migratedStore = JSON.parse(fs.readFileSync(storePath, "utf8"));
  assert.equal(migratedStore.vapid.subject, DEFAULT_VAPID_SUBJECT);

  // Explicit subject override persists without rotating key pair
  const overrideMgr = createWebPushManager({ stateDir, subject: "mailto:push@example.org" });
  assert.equal(overrideMgr.getPublicConfig().vapidPublicKey, pair.publicKey);
  const overrideStore = JSON.parse(fs.readFileSync(storePath, "utf8"));
  assert.equal(overrideStore.vapid.subject, "mailto:push@example.org");
});

test("DNS lookup anti-SSRF blocks domains resolving to private/loopback IPs and redacts URL tokens in lastError", async (t) => {
  const stateDir = makeTempDir("wb-dns-ssrf-");
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const nipEndpoint = "https://127.0.0.1.nip.io/fcm/send/secret-path-token-77?auth=querysecret99";
  const client = makeClientSubscription(nipEndpoint);
  let fetchCalls = 0;

  // 1. Resolves to loopback -> blocked before fetch
  const mgrBlocked = createWebPushManager({
    stateDir,
    fetchImpl: async () => {
      fetchCalls += 1;
      return { status: 201, statusText: "Created" };
    },
    dnsLookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  mgrBlocked.subscribe({ endpoint: nipEndpoint, keys: client.subscription.keys, deviceLabel: "Nip" });
  const r1 = await mgrBlocked.notify({ title: "Blocked" });
  assert.equal(fetchCalls, 0);
  assert.equal(r1.failed, 1);
  assert.match(r1.results[0].error, /blocked IP/i);

  // 2. Mixed public + link-local -> blocked before fetch
  const mgrMixed = createWebPushManager({
    stateDir,
    fetchImpl: async () => {
      fetchCalls += 1;
      return { status: 201, statusText: "Created" };
    },
    dnsLookupImpl: async () => [
      { address: "142.250.190.78", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ],
  });
  const r2 = await mgrMixed.notify({ title: "Mixed" });
  assert.equal(fetchCalls, 0);
  assert.equal(r2.failed, 1);
  assert.match(r2.results[0].error, /blocked IP/i);

  // 3. Public IP only -> succeeds
  const mgrAllowed = createWebPushManager({
    stateDir,
    fetchImpl: async () => {
      fetchCalls += 1;
      return { status: 201, statusText: "Created", body: { cancel: async () => {} } };
    },
    dnsLookupImpl: async () => [{ address: "142.250.190.78", family: 4 }],
  });
  const r3 = await mgrAllowed.notify({ title: "Allowed" });
  assert.equal(fetchCalls, 1);
  assert.equal(r3.sent, 1);

  // 4. Error redacts pathname tokens and query parameters even when full URL is absent
  const mgrRedact = createWebPushManager({
    stateDir,
    fetchImpl: async () => {
      throw new Error("upstream failed for /fcm/send/secret-path-token-77?auth=querysecret99");
    },
    dnsLookupImpl: async () => [{ address: "142.250.190.78", family: 4 }],
  });
  const r4 = await mgrRedact.notify({ title: "Redact" });
  assert.equal(r4.failed, 1);
  assert.equal(r4.results[0].error.includes("secret-path-token-77"), false);
  assert.equal(r4.results[0].error.includes("querysecret99"), false);
});

test("remote-forwarder supports HTTP compatibility, TLS pairing validation, and HTTPS forwarding", async (t) => {
  const tempDir = makeTempDir("wb-forwarder-tls-");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  // --help documents TLS flags and env vars
  const helpRes = await runCli(["--help"]);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /--tls-cert/);
  assert.match(helpRes.stdout, /--tls-key/);
  assert.match(helpRes.stdout, /FORWARDER_TLS_CERT/);
  assert.match(helpRes.stdout, /FORWARDER_TLS_KEY/);

  // Pairing validation (unit + CLI flags + env vars)
  assert.equal(resolveTlsOptions({}), null);
  assert.throws(() => resolveTlsOptions({ tlsCert: "/tmp/only-cert.pem" }));
  assert.throws(() => resolveTlsOptions({ tlsKey: "/tmp/only-key.pem" }));

  const onlyCertCli = await runCli(["--tls-cert", path.join(tempDir, "cert.pem")]);
  assert.notEqual(onlyCertCli.code, 0);
  assert.match(onlyCertCli.stderr, /tls-cert/i);

  const onlyKeyCli = await runCli(["--tls-key", path.join(tempDir, "key.pem")]);
  assert.notEqual(onlyKeyCli.code, 0);
  assert.match(onlyKeyCli.stderr, /tls-key/i);

  const onlyCertEnv = await runCli([], { FORWARDER_TLS_CERT: path.join(tempDir, "cert.pem") });
  assert.notEqual(onlyCertEnv.code, 0);
  assert.match(onlyCertEnv.stderr, /FORWARDER_TLS_CERT/);

  const missingValCli = await runCli(["--tls-cert"]);
  assert.notEqual(missingValCli.code, 0);
  assert.match(missingValCli.stderr, /Missing value for --tls-cert/);

  // Direct buildForwardHeaders TLS precedence check
  const tlsFwd = buildForwardHeaders({
    headers: { host: "example.com:443", "x-forwarded-proto": "http" },
    socket: { remoteAddress: "127.0.0.1", encrypted: true },
  });
  assert.equal(tlsFwd.forwardedProto, "https");

  // Upstream echo server
  const upstream = http.createServer((req, res) => {
    const body = JSON.stringify({
      url: req.url,
      forwardedProto: req.headers["x-forwarded-proto"],
      forwardedHost: req.headers["x-forwarded-host"],
    });
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const upstreamPort = upstream.address().port;

  // Plain HTTP mode (100% compatible)
  const silentLogger = { log() {} };
  const httpFwd = createForwarderServer({
    listenHost: "127.0.0.1",
    listenPort: 0,
    targetHost: "127.0.0.1",
    targetPort: upstreamPort,
    logger: silentLogger,
  });
  const httpInfo = await httpFwd.start();
  t.after(() => httpFwd.stop());

  const httpRes = await httpGetJson({ port: httpInfo.listenPort, path: "/echo" });
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.body.forwardedProto, "http");

  const httpLoopbackProtoRes = await httpGetJson({
    port: httpInfo.listenPort,
    path: "/echo",
    headers: { "x-forwarded-proto": "https" },
  });
  assert.equal(httpLoopbackProtoRes.body.forwardedProto, "https");

  // HTTPS mode with real self-signed certificate
  const { certPath, keyPath } = generateSelfSignedCert(tempDir);
  const httpsFwd = createForwarderServer({
    listenHost: "127.0.0.1",
    listenPort: 0,
    targetHost: "127.0.0.1",
    targetPort: upstreamPort,
    tlsCert: certPath,
    tlsKey: keyPath,
    logger: silentLogger,
  });
  const httpsInfo = await httpsFwd.start();
  t.after(() => httpsFwd.stop());

  const httpsRes = await httpGetJson({ port: httpsInfo.listenPort, path: "/echo-tls", tls: true });
  assert.equal(httpsRes.status, 200);
  assert.equal(httpsRes.body.forwardedProto, "https");

  const httpsSpoofRes = await httpGetJson({
    port: httpsInfo.listenPort,
    path: "/echo-tls",
    tls: true,
    headers: { "x-forwarded-proto": "http" },
  });
  assert.equal(httpsSpoofRes.body.forwardedProto, "https");
});
