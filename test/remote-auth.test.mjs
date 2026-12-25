import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createAdminServer } from "../src/admin-server.mjs";
import { sanitizeConfigForDev } from "../src/runtime-profile.mjs";
import {
  DEV_TUNNEL_PORT,
  RELEASE_TUNNEL_PORT,
  SESSION_COOKIE_NAME,
  encodeQrMatrix,
  generateQrSvg,
  hashPassword,
  normalizeRemoteAccessConfig,
  rsComputeRemainder,
  sanitizeRedirectNext,
  verifyPassword,
} from "../src/remote-auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_SERVER_SRC = fs.readFileSync(path.resolve(__dirname, "..", "src", "admin-server.mjs"), "utf8");

function resolveAdminEnvKey(suffix, preferred) {
  if (ADMIN_SERVER_SRC.includes(preferred)) return preferred;
  const m = ADMIN_SERVER_SRC.match(new RegExp(`envSource\\.([A-Z0-9_]+_${suffix})\\b`));
  return m ? m[1] : preferred;
}

const REMOTE_PASSWORD_ENV_KEY = resolveAdminEnvKey("REMOTE_PASSWORD", "WORKBENCH_REMOTE_PASSWORD");
const ADMIN_HOST_ENV_KEY = resolveAdminEnvKey("ADMIN_HOST", "WORKBENCH_ADMIN_HOST");

function makeTempDir(prefix = "wb-remote-auth-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeUiDir() {
  const uiDir = makeTempDir("wb-remote-ui-");
  fs.writeFileSync(
    path.join(uiDir, "index.html"),
    '<!doctype html><html><head><link rel="stylesheet" href="/styles.css" /><link rel="stylesheet" href="/mobile.css" /></head><body>Agent Workbench</body></html>',
    "utf8",
  );
  fs.writeFileSync(
    path.join(uiDir, "login.html"),
    "<!doctype html><html><head><title>Login</title></head><body><h1>Remote Login</h1></body></html>",
    "utf8",
  );
  fs.writeFileSync(path.join(uiDir, "styles.css"), "body { color: #fff; }\n", "utf8");
  fs.writeFileSync(path.join(uiDir, "mobile.css"), "@media (max-width: 820px) { body { margin: 0; } }\n", "utf8");
  fs.writeFileSync(path.join(uiDir, "app.js"), "console.log('ok');\n", "utf8");
  fs.writeFileSync(
    path.join(uiDir, "manifest.json"),
    JSON.stringify({ name: "Agent Workbench", display: "standalone" }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(uiDir, "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#000"/></svg>',
    "utf8",
  );
  return uiDir;
}

function rawRequest({ port, host = "127.0.0.1", method = "GET", path: reqPath = "/", headers = {}, body = null, tls = false }) {
  return new Promise((resolve, reject) => {
    const payload =
      body === null || body === undefined
        ? null
        : typeof body === "string"
          ? Buffer.from(body, "utf8")
          : Buffer.from(JSON.stringify(body), "utf8");
    const reqHeaders = { ...headers };
    if (payload && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {
      reqHeaders["Content-Type"] = "application/json";
    }
    if (payload) {
      reqHeaders["Content-Length"] = String(payload.length);
    }

    const mod = tls ? https : http;
    const req = mod.request(
      {
        hostname: host,
        port,
        method,
        path: reqPath,
        headers: reqHeaders,
        ...(tls ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON response
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function extractSessionCookie(headers) {
  const sc = headers["set-cookie"];
  const list = Array.isArray(sc) ? sc : sc ? [sc] : [];
  const prefix = `${SESSION_COOKIE_NAME}=`;
  for (const line of list) {
    const str = String(line);
    if (str.startsWith(prefix)) {
      const token = str.slice(prefix.length).split(";")[0];
      if (token) return { fullHeader: line, token, cookieHeader: `${SESSION_COOKIE_NAME}=${token}` };
    }
  }
  return null;
}

function makeNoopBridge(initialConfig = {}) {
  return {
    getStatus: () => ({ running: false, connected: false, paused: false, configSummary: {} }),
    reloadConfig: async () => ({ running: false, connected: false, paused: false, configSummary: {} }),
    start: async () => {},
    stop: async () => {},
    pause: () => {},
    resume: () => {},
    setMrGateway: () => {},
    setActiveCollabChatsProvider: () => {},
    setAutoReplyEscalator: () => {},
    setBotCollabLauncher: () => {},
    onAuditEvent: () => {},
    onStatusChange: () => {},
    getAuditLog: () => [],
    getThreads: () => [],
    isPinnedGroup: () => false,
    config: initialConfig,
  };
}

test("Password hashing uses random scrypt salts and timingSafeEqual verification", () => {
  const h1 = hashPassword("super-secret-123");
  const h2 = hashPassword("super-secret-123");
  assert.match(h1, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.notEqual(h1, h2);
  assert.equal(verifyPassword("super-secret-123", h1), true);
  assert.equal(verifyPassword("super-secret-123", h2), true);
  assert.equal(verifyPassword("wrong-secret-123", h1), false);
  assert.equal(verifyPassword("super-secret-123", "plain$abc$def"), false);
  assert.equal(verifyPassword("super-secret-123", ""), false);
  assert.throws(() => hashPassword("12345"), /at least 6/);
});

test("Pure-JS QR Code SVG generator auto-sizes V1..V9 with valid finder/timing/Reed-Solomon blocks", () => {
  const urls = [
    "http://a.b",
    "http://192.168.1.5:18765/auth/pair?t=short12345",
    "http://10.20.30.40:18765/auth/pair?t=abcdefghijklmnopqrstuvwxyz012345",
    "https://long-dev-host.example.test:18768/auth/pair?t=0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
  ];
  for (const url of urls) {
    const qr = encodeQrMatrix(url);
    assert.ok(qr.version >= 1 && qr.version <= 9);
    assert.equal(qr.size, 17 + 4 * qr.version);
    // Top-left 7x7 finder outer border & 3x3 center
    assert.equal(qr.modules[0][0], true);
    assert.equal(qr.modules[1][1], false);
    assert.equal(qr.modules[3][3], true);
    // Top-right & bottom-left finder centers
    assert.equal(qr.modules[3][qr.size - 4], true);
    assert.equal(qr.modules[qr.size - 4][3], true);
    // Fixed dark module at (4*version + 9, 8)
    assert.equal(qr.modules[qr.size - 8][8], true);
    // Timing pattern alternates starting dark at index 8
    assert.equal(qr.modules[6][8], true);
    assert.equal(qr.modules[6][9], false);
    assert.equal(qr.modules[8][6], true);
    assert.equal(qr.modules[9][6], false);
    // Reed-Solomon check: recomputing remainder over data+ec yields all zeros
    for (let b = 0; b < qr.dataBlocks.length; b++) {
      const fullBlock = [...qr.dataBlocks[b], ...qr.ecBlocks[b]];
      const syndrome = rsComputeRemainder(fullBlock, qr.ecPerBlock);
      assert.equal(
        syndrome.every((x) => x === 0),
        true,
        `RS syndrome should be zero for ${url} block ${b}`,
      );
    }

    const svg = generateQrSvg(url);
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.includes(`viewBox="0 0 ${qr.size + 8} ${qr.size + 8}"`));
    assert.ok(svg.includes("<path d="));
    assert.ok(svg.endsWith("</svg>"));
  }
});

test("sanitizeConfigForDev forces remoteAccess.enabled=false, tunnelPort=0, tls.enabled=false and defaults match tunnel mode", () => {
  const sanitized = sanitizeConfigForDev({
    remoteAccess: {
      enabled: true,
      host: "0.0.0.0",
      tunnelPort: 18767,
      publicBaseUrl: "http://10.20.30.40:18765",
      allowLoopbackBypass: false,
      passwordHash: "scrypt$aa$bb",
      tls: { enabled: true, port: 18768, certPath: "/a.pem", keyPath: "/b.pem" },
    },
  });
  assert.equal(sanitized.remoteAccess.enabled, false);
  assert.equal(sanitized.remoteAccess.tunnelPort, 0);
  assert.equal(sanitized.remoteAccess.tls.enabled, false);

  const relDefaults = normalizeRemoteAccessConfig({}, { isDev: false });
  assert.equal(relDefaults.host, "127.0.0.1");
  assert.equal(relDefaults.tunnelPort, RELEASE_TUNNEL_PORT);
  assert.equal(relDefaults.publicBaseUrl, "");

  const devDefaults = normalizeRemoteAccessConfig({}, { isDev: true });
  assert.equal(devDefaults.host, "127.0.0.1");
  assert.equal(devDefaults.tunnelPort, DEV_TUNNEL_PORT);

  // sanitizeRedirectNext security & loop edge cases
  assert.equal(sanitizeRedirectNext("/login"), "/");
  assert.equal(sanitizeRedirectNext("/login?foo=1"), "/");
  assert.equal(sanitizeRedirectNext("/login/"), "/");
  assert.equal(sanitizeRedirectNext("/\r\nX-Injected:1"), "/");
  assert.equal(sanitizeRedirectNext("/\u0000bad"), "/");
  assert.equal(sanitizeRedirectNext("//evil.com/steal"), "/");
  assert.equal(sanitizeRedirectNext("/?chat=42"), "/?chat=42");
});

test("Host resolution precedence and secure-by-default auto-password guard (env & generated)", async () => {
  // Case 1: WORKBENCH_REMOTE_PASSWORD initializes passwordHash when remoteAccess.enabled=true without hash
  const dir1 = makeTempDir();
  const cfgPath1 = path.join(dir1, "config.json");
  const uiDir = makeFakeUiDir();
  const initCfg1 = {
    remoteAccess: { enabled: true, host: "0.0.0.0", tunnelPort: 0, allowLoopbackBypass: false, passwordHash: "" },
  };
  fs.writeFileSync(cfgPath1, JSON.stringify(initCfg1, null, 2), "utf8");

  const admin1 = createAdminServer({
    rootDir: dir1,
    configPath: cfgPath1,
    uiDir,
    port: 0,
    bridge: makeNoopBridge(initCfg1),
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    env: { [REMOTE_PASSWORD_ENV_KEY]: "env-password-999" },
  });

  const info1 = await admin1.start();
  try {
    // Should resolve to config remoteAccess.host ("0.0.0.0") when no CLI/env host given
    assert.equal(info1.host, "0.0.0.0");
    const disk1 = JSON.parse(fs.readFileSync(cfgPath1, "utf8"));
    assert.match(disk1.remoteAccess.passwordHash, /^scrypt\$/);
    assert.equal(verifyPassword("env-password-999", disk1.remoteAccess.passwordHash), true);

    const loginRes = await rawRequest({
      port: info1.port,
      method: "POST",
      path: "/auth/login",
      body: { password: "env-password-999" },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.json.ok, true);
  } finally {
    await admin1.stop();
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  // Case 2: No remote password env -> auto-generates high-entropy passcode, persists, logs ONCE
  const dir2 = makeTempDir();
  const cfgPath2 = path.join(dir2, "config.json");
  const initCfg2 = {
    remoteAccess: { enabled: true, host: "127.0.0.1", tunnelPort: 0, allowLoopbackBypass: false, passwordHash: "" },
  };
  fs.writeFileSync(cfgPath2, JSON.stringify(initCfg2, null, 2), "utf8");

  const admin2 = createAdminServer({
    rootDir: dir2,
    configPath: cfgPath2,
    uiDir,
    port: 0,
    bridge: makeNoopBridge(initCfg2),
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    env: { [ADMIN_HOST_ENV_KEY]: "127.0.0.1" },
  });

  const info2 = await admin2.start();
  let generatedPwd = "";
  try {
    assert.equal(info2.host, "127.0.0.1");
    const logContent = fs.readFileSync(path.join(dir2, "state", "admin.log"), "utf8");
    const match = logContent.match(/Auto-generated initial password \(logged ONCE\): ([a-z0-9]{12,})/);
    assert.ok(match, "Should log auto-generated initial password once in startup log");
    generatedPwd = match[1];
    assert.ok(generatedPwd.length >= 16);

    const loginOk = await rawRequest({
      port: info2.port,
      method: "POST",
      path: "/auth/login",
      body: { password: generatedPwd },
    });
    assert.equal(loginOk.status, 200);
  } finally {
    await admin2.stop();
  }

  // Restart on same dataDir -> must NOT regenerate password or log another generated passcode
  const admin2Restart = createAdminServer({
    rootDir: dir2,
    configPath: cfgPath2,
    uiDir,
    port: 0,
    bridge: makeNoopBridge(),
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    env: {},
  });
  const info2b = await admin2Restart.start();
  try {
    const logContent = fs.readFileSync(path.join(dir2, "state", "admin.log"), "utf8");
    const matches = [...logContent.matchAll(/Auto-generated initial password \(logged ONCE\):/g)];
    assert.equal(matches.length, 1, "Initial password should only be generated and logged once");

    const loginAfterRestart = await rawRequest({
      port: info2b.port,
      method: "POST",
      path: "/auth/login",
      body: { password: generatedPwd },
    });
    assert.equal(loginAfterRestart.status, 200);
  } finally {
    await admin2Restart.stop();
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});

test("Strict loopback bypass vs proxy-header and Host-header anti-bypass, plus public/protected gating", async () => {
  const dir = makeTempDir();
  const uiDir = makeFakeUiDir();
  const cfgPath = path.join(dir, "config.json");
  const passwordHash = hashPassword("my-pass-1234");
  const cfg = {
    remoteAccess: {
      enabled: true,
      host: "0.0.0.0",
      tunnelPort: 0,
      allowLoopbackBypass: true,
      passwordHash,
      sessionTtlDays: 7,
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    uiDir,
    host: "127.0.0.1",
    port: 0,
    bridge: makeNoopBridge(cfg),
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    env: {},
  });
  const { port } = await admin.start();

  try {
    // 1. Clean loopback request with loopback Host is trusted & bypassed
    const localStatus = await rawRequest({
      port,
      path: "/api/status",
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(localStatus.status, 200);
    assert.equal(localStatus.json.ok, true);

    const localAuthStatus = await rawRequest({
      port,
      path: "/auth/status",
      headers: { Host: `localhost:${port}` },
    });
    assert.equal(localAuthStatus.status, 200);
    assert.equal(localAuthStatus.json.isLoopback, true);
    assert.equal(localAuthStatus.json.authenticated, true);
    assert.equal(localAuthStatus.json.authRequired, true);

    // Localhost without session cookie can still view /login (not force-redirected)
    const localLoginPage = await rawRequest({
      port,
      path: "/login",
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(localLoginPage.status, 200);
    assert.match(localLoginPage.text, /Remote Login/);

    // 2. Every proxy header MUST defeat loopback bypass
    const proxyHeadersList = [
      { "X-Forwarded-For": "10.0.0.9" },
      { "X-Forwarded-Host": "bridge.example.test" },
      { "X-Forwarded-Proto": "https" },
      { "X-Real-IP": "10.0.0.9" },
      { Forwarded: "for=10.0.0.9" },
      { Via: "1.1 reverse-proxy" },
    ];
    for (const ph of proxyHeadersList) {
      const r = await rawRequest({
        port,
        path: "/api/status",
        headers: { Host: `127.0.0.1:${port}`, ...ph },
      });
      assert.equal(r.status, 401, `Expected 401 when header ${Object.keys(ph)[0]} is present`);
      assert.equal(r.json.code, "AUTH_REQUIRED");
    }

    // 3. Non-loopback Host header MUST defeat loopback bypass
    for (const badHost of [`192.168.1.50:${port}`, `localhost.evil.com:${port}`, `127.0.0.1.evil.com:${port}`]) {
      const r = await rawRequest({
        port,
        path: "/api/status",
        headers: { Host: badHost },
      });
      assert.equal(r.status, 401, `Expected 401 for non-loopback Host=${badHost}`);
      assert.equal(r.json.code, "AUTH_REQUIRED");
    }

    // 4. Remote unauthenticated public vs protected paths
    const remoteHeaders = { Host: `192.168.1.50:${port}` };
    const authStatusRemote = await rawRequest({ port, path: "/auth/status", headers: remoteHeaders });
    assert.equal(authStatusRemote.status, 200);
    assert.equal(authStatusRemote.json.authenticated, false);
    assert.equal(authStatusRemote.json.isLoopback, false);
    assert.equal(authStatusRemote.json.hasPassword, true);

    const manifestRes = await rawRequest({ port, path: "/manifest.json", headers: remoteHeaders });
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers["content-type"], /application\/manifest\+json|application\/json/);

    const iconRes = await rawRequest({ port, path: "/icon.svg", headers: remoteHeaders });
    assert.equal(iconRes.status, 200);
    assert.match(iconRes.headers["content-type"], /image\/svg\+xml/);

    // Navigation "/" -> 302 to /login?next=%2F
    const rootRedirect = await rawRequest({ port, path: "/?chat=abc", headers: remoteHeaders });
    assert.equal(rootRedirect.status, 302);
    assert.equal(rootRedirect.headers.location, "/login?next=%2F%3Fchat%3Dabc");

    // Non-navigation asset -> 401
    const jsAsset = await rawRequest({ port, path: "/app.js", headers: remoteHeaders });
    assert.equal(jsAsset.status, 401);
    assert.equal(jsAsset.json.code, "AUTH_REQUIRED");

    // /api/events, /api/preview-proxy/*, /api/attachments/* -> 401
    for (const p of ["/api/events", "/api/preview-proxy/srv-1/", "/api/attachments/att-1", "/api/chats"]) {
      const r = await rawRequest({ port, path: p, headers: remoteHeaders });
      assert.equal(r.status, 401, `Expected 401 on unauthenticated ${p}`);
      assert.equal(r.json.code, "AUTH_REQUIRED");
    }
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});

test("Login, Cookie & Bearer auth, CSRF protection, SSE header, QR pairing replay rejection, rate limit, persistence & revoke", async () => {
  const dir = makeTempDir();
  const uiDir = makeFakeUiDir();
  const cfgPath = path.join(dir, "config.json");
  const passwordHash = hashPassword("correct-horse-battery");
  let fakeNow = Date.now();

  const cfg = {
    topicFilter: { enabled: true, patterns: ["project"] },
    remoteAccess: {
      enabled: true,
      host: "0.0.0.0",
      tunnelPort: 0,
      allowLoopbackBypass: false,
      passwordHash,
      sessionTtlDays: 7,
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

  const startServer = async () => {
    const srv = createAdminServer({
      rootDir: dir,
      configPath: cfgPath,
      uiDir,
      host: "127.0.0.1",
      port: 0,
      bridge: makeNoopBridge(cfg),
      autoStartBridge: false,
      autoStartMrPolling: false,
      takeOverStandalone: false,
      now: () => fakeNow,
      env: {},
    });
    const started = await srv.start();
    return { srv, port: started.port };
  };

  let { srv, port } = await startServer();

  try {
    // 1. Even clean localhost is gated when allowLoopbackBypass=false
    const unauth = await rawRequest({ port, path: "/api/status" });
    assert.equal(unauth.status, 401);

    // 2. Login with correct password
    const loginOk = await rawRequest({
      port,
      method: "POST",
      path: "/auth/login",
      headers: { "User-Agent": "iPhone Safari Test" },
      body: { password: "correct-horse-battery" },
    });
    assert.equal(loginOk.status, 200);
    assert.equal(loginOk.json.ok, true);
    assert.ok(loginOk.json.session.id);

    const cookie = extractSessionCookie(loginOk.headers);
    assert.ok(cookie, `Set-Cookie ${SESSION_COOKIE_NAME} must be returned`);
    assert.match(cookie.fullHeader, /HttpOnly/i);
    assert.match(cookie.fullHeader, /SameSite=Lax/i);
    assert.match(cookie.fullHeader, /Path=\//i);
    assert.doesNotMatch(cookie.fullHeader, /;\s*Secure/i);

    // Verify session file mode 0600 and stores ONLY hash (never raw token)
    const sessionsFile = path.join(dir, "state", "remote-sessions.json");
    assert.equal(fs.existsSync(sessionsFile), true);
    const mode = fs.statSync(sessionsFile).mode & 0o777;
    assert.equal(mode, 0o600);
    const rawSessionsText = fs.readFileSync(sessionsFile, "utf8");
    assert.equal(rawSessionsText.includes(cookie.token), false, "Raw session token must NEVER be stored on disk");

    // Authenticated GET /login redirects to / (and sanitizes open redirect, /login loop, and control chars)
    const loginRedirect = await rawRequest({
      port,
      path: "/login?next=//evil.com/steal",
      headers: { Cookie: cookie.cookieHeader },
    });
    assert.equal(loginRedirect.status, 302);
    assert.equal(loginRedirect.headers.location, "/");

    const loginSelfLoop = await rawRequest({
      port,
      path: "/login?next=/login?foo=1",
      headers: { Cookie: cookie.cookieHeader },
    });
    assert.equal(loginSelfLoop.status, 302);
    assert.equal(loginSelfLoop.headers.location, "/");

    const loginCtrlInject = await rawRequest({
      port,
      path: "/login?next=/%0d%0aX-Injected:1",
      headers: { Cookie: cookie.cookieHeader },
    });
    assert.equal(loginCtrlInject.status, 302);
    assert.equal(loginCtrlInject.headers.location, "/");

    // Authenticated GET / version-busts /mobile.css
    const indexRes = await rawRequest({
      port,
      path: "/?unbundled=1",
      headers: { Cookie: cookie.cookieHeader },
    });
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.text, /href="\/mobile\.css\?v=\d+"/);

    const mobileCssRes = await rawRequest({
      port,
      path: "/mobile.css",
      headers: { Cookie: cookie.cookieHeader },
    });
    assert.equal(mobileCssRes.status, 200);
    assert.match(mobileCssRes.headers["content-type"], /text\/css/);

    // 3. CSRF protection on Cookie-authenticated mutating requests
    const csrfCrossOrigin = await rawRequest({
      port,
      method: "POST",
      path: "/api/bridge/pause",
      headers: { Cookie: cookie.cookieHeader, Origin: "https://evil.example.com" },
    });
    assert.equal(csrfCrossOrigin.status, 403);
    assert.equal(csrfCrossOrigin.json.code, "CSRF_FAILED");

    const csrfMissing = await rawRequest({
      port,
      method: "POST",
      path: "/api/bridge/pause",
      headers: { Cookie: cookie.cookieHeader },
    });
    assert.equal(csrfMissing.status, 403);
    assert.equal(csrfMissing.json.code, "CSRF_FAILED");

    const csrfSameOrigin = await rawRequest({
      port,
      method: "POST",
      path: "/api/bridge/pause",
      headers: { Cookie: cookie.cookieHeader, Origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(csrfSameOrigin.status, 200);

    const csrfXrw = await rawRequest({
      port,
      method: "POST",
      path: "/api/bridge/resume",
      headers: { Cookie: cookie.cookieHeader, "X-Requested-With": "fetch" },
    });
    assert.equal(csrfXrw.status, 200);

    // Bearer-authenticated POST bypasses CSRF without Origin or X-Requested-With
    const bearerPost = await rawRequest({
      port,
      method: "POST",
      path: "/api/bridge/pause",
      headers: { Authorization: `Bearer ${cookie.token}` },
    });
    assert.equal(bearerPost.status, 200);

    // 4. GET /api/config redacts passwordHash & PUT /api/config preserves it
    const getCfg = await rawRequest({
      port,
      path: "/api/config",
      headers: { Cookie: cookie.cookieHeader },
    });
    assert.equal(getCfg.status, 200);
    assert.equal(getCfg.json.config.remoteAccess.passwordHash, "");
    assert.equal(getCfg.json.config.remoteAccess.hasPassword, true);

    const putCfg = await rawRequest({
      port,
      method: "PUT",
      path: "/api/config",
      headers: { Cookie: cookie.cookieHeader, "X-Requested-With": "fetch" },
      body: {
        config: {
          ...getCfg.json.config,
          topicFilter: { enabled: false, patterns: [] },
        },
      },
    });
    assert.equal(putCfg.status, 200);
    assert.equal(putCfg.json.config.remoteAccess.passwordHash, "");
    assert.equal(putCfg.json.config.remoteAccess.hasPassword, true);
    const savedOnDisk = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(savedOnDisk.remoteAccess.passwordHash, passwordHash);
    assert.equal(savedOnDisk.remoteAccess.hasPassword, undefined);

    // Also omitting remoteAccess completely preserves it
    const putCfgOmit = await rawRequest({
      port,
      method: "PUT",
      path: "/api/config",
      headers: { Cookie: cookie.cookieHeader, "X-Requested-With": "fetch" },
      body: { config: { topicFilter: { enabled: true, patterns: ["abc"] } } },
    });
    assert.equal(putCfgOmit.status, 200);
    const savedOnDisk2 = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(savedOnDisk2.remoteAccess.passwordHash, passwordHash);

    // 5. One-time QR pairing ticket: works once, rejects replay, expires after 3 min
    const pairResp = await rawRequest({
      port,
      method: "POST",
      path: "/api/remote/pair",
      headers: { Cookie: cookie.cookieHeader, "X-Requested-With": "fetch" },
      body: { baseUrl: `http://127.0.0.1:${port}` },
    });
    assert.equal(pairResp.status, 200);
    assert.equal(pairResp.json.ok, true);
    assert.ok(pairResp.json.ticket);
    assert.ok(pairResp.json.pairUrl.includes(`/auth/pair?t=${encodeURIComponent(pairResp.json.ticket)}`));
    assert.ok(pairResp.json.qrSvg.startsWith("<svg "));

    // First use succeeds -> 302 / + sets session cookie
    const pairUse1 = await rawRequest({
      port,
      path: `/auth/pair?t=${encodeURIComponent(pairResp.json.ticket)}`,
      headers: { "User-Agent": "Android Chrome" },
    });
    assert.equal(pairUse1.status, 302);
    assert.equal(pairUse1.headers.location, "/");
    const pairCookie = extractSessionCookie(pairUse1.headers);
    assert.ok(pairCookie);

    const pairedCheck = await rawRequest({
      port,
      path: "/api/status",
      headers: { Cookie: pairCookie.cookieHeader },
    });
    assert.equal(pairedCheck.status, 200);

    // Replay of same ticket fails -> 302 /login?error=pair_expired (no Set-Cookie)
    const pairReplay = await rawRequest({
      port,
      path: `/auth/pair?t=${encodeURIComponent(pairResp.json.ticket)}`,
    });
    assert.equal(pairReplay.status, 302);
    assert.equal(pairReplay.headers.location, "/login?error=pair_expired");
    assert.equal(extractSessionCookie(pairReplay.headers), null);

    // Expired ticket (> 3 min) fails
    const pairResp2 = await rawRequest({
      port,
      method: "POST",
      path: "/api/remote/pair",
      headers: { Cookie: cookie.cookieHeader, "X-Requested-With": "fetch" },
      body: { baseUrl: `http://127.0.0.1:${port}` },
    });
    fakeNow += 3 * 60 * 1000 + 1000;
    const pairExpired = await rawRequest({
      port,
      path: `/auth/pair?t=${encodeURIComponent(pairResp2.json.ticket)}`,
    });
    assert.equal(pairExpired.status, 302);
    assert.equal(pairExpired.headers.location, "/login?error=pair_expired");

    // 6. Rate limiting: 8 failed login attempts in 10 min -> locked 15 min (429 + retryAfterSec)
    const attackerHeaders = { "X-Forwarded-For": "10.99.88.77" };
    for (let i = 0; i < 8; i++) {
      const fail = await rawRequest({
        port,
        method: "POST",
        path: "/auth/login",
        headers: attackerHeaders,
        body: { password: "wrong-password" },
      });
      assert.equal(fail.status, 401);
    }
    // 9th attempt EVEN WITH CORRECT PASSWORD is locked (429)
    const locked = await rawRequest({
      port,
      method: "POST",
      path: "/auth/login",
      headers: attackerHeaders,
      body: { password: "correct-horse-battery" },
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.ok, false);
    assert.ok(locked.json.retryAfterSec >= 800 && locked.json.retryAfterSec <= 900);
    assert.ok(Number(locked.headers["retry-after"]) >= 800);

    // Different IP is NOT affected by attacker lockout
    const otherIpLogin = await rawRequest({
      port,
      method: "POST",
      path: "/auth/login",
      headers: { "X-Forwarded-For": "10.99.88.78" },
      body: { password: "correct-horse-battery" },
    });
    assert.equal(otherIpLogin.status, 200);

    // Advance clock past 15 min lockout -> attacker IP unlocks
    fakeNow += 15 * 60 * 1000 + 1000;
    const unlockedLogin = await rawRequest({
      port,
      method: "POST",
      path: "/auth/login",
      headers: attackerHeaders,
      body: { password: "correct-horse-battery" },
    });
    assert.equal(unlockedLogin.status, 200);

    // Rate limiting on /auth/pair too
    const pairAttackerHeaders = { "X-Forwarded-For": "10.99.88.79" };
    for (let i = 0; i < 8; i++) {
      const r = await rawRequest({ port, path: "/auth/pair?t=bogus", headers: pairAttackerHeaders });
      assert.equal(r.status, 302);
    }
    const pairLocked = await rawRequest({ port, path: "/auth/pair?t=bogus", headers: pairAttackerHeaders });
    assert.equal(pairLocked.status, 429);
    assert.ok(pairLocked.json.retryAfterSec > 0);

    // 7. SSE /api/events sends X-Accel-Buffering: no and stays open until session revoked
    const sseResult = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/events",
          method: "GET",
          headers: { Cookie: pairCookie.cookieHeader },
        },
        (res) => {
          let closed = false;
          res.on("close", () => {
            closed = true;
          });
          res.once("data", (chunk) => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              firstChunk: chunk.toString("utf8"),
              isClosed: () => closed,
              destroy: () => req.destroy(),
            });
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(sseResult.status, 200);
    assert.equal(sseResult.headers["x-accel-buffering"], "no");
    assert.match(sseResult.firstChunk, /event: status/);

    // 8. Persist sessions across server restart
    sseResult.destroy();
    await srv.stop();
    ({ srv, port } = await startServer());

    const afterRestartInfo = await rawRequest({
      port,
      path: "/api/remote/info",
      headers: { Cookie: cookie.cookieHeader },
    });
    assert.equal(afterRestartInfo.status, 200);
    assert.equal(afterRestartInfo.json.ok, true);
    assert.equal(afterRestartInfo.json.enabled, true);
    assert.equal(afterRestartInfo.json.hasPassword, true);
    assert.equal(afterRestartInfo.json.activeListeningHost, "127.0.0.1");
    assert.equal(afterRestartInfo.json.needsRestart, true);
    assert.ok(Array.isArray(afterRestartInfo.json.lanAddresses));
    assert.ok(afterRestartInfo.json.sessions.length >= 2);
    assert.equal(
      afterRestartInfo.json.sessions.some((s) => s.isCurrent === true),
      true,
    );
    assert.equal(
      afterRestartInfo.json.sessions.every((s) => !("tokenHash" in s)),
      true,
    );

    // 9. Revoke single session & revoke all sessions
    const otherSession = afterRestartInfo.json.sessions.find((s) => !s.isCurrent);
    assert.ok(otherSession);
    const revokeOne = await rawRequest({
      port,
      method: "DELETE",
      path: `/api/remote/sessions/${encodeURIComponent(otherSession.id)}`,
      headers: { Cookie: cookie.cookieHeader, "X-Requested-With": "fetch" },
    });
    assert.equal(revokeOne.status, 200);
    assert.equal(revokeOne.json.revokedCount, 1);

    const revokeAll = await rawRequest({
      port,
      method: "DELETE",
      path: "/api/remote/sessions",
      headers: { Cookie: cookie.cookieHeader, "X-Requested-With": "fetch" },
    });
    assert.equal(revokeAll.status, 200);
    assert.ok(revokeAll.json.revokedCount >= 1);

    // Previously valid cookies now fail with 401
    const afterRevokeAll = await rawRequest({
      port,
      path: "/api/status",
      headers: { Cookie: cookie.cookieHeader },
    });
    assert.equal(afterRevokeAll.status, 401);
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});

test("PUT /api/remote/settings, POST /api/remote/password, and POST /auth/logout workflows", async () => {
  const dir = makeTempDir();
  const uiDir = makeFakeUiDir();
  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ remoteAccess: { enabled: false } }, null, 2), "utf8");

  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    uiDir,
    host: "127.0.0.1",
    port: 0,
    tunnelBindPort: 0,
    bridge: makeNoopBridge(),
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    env: {},
  });
  const { port } = await admin.start();

  try {
    // Enabling without password returns 400
    const badEnable = await rawRequest({
      port,
      method: "PUT",
      path: "/api/remote/settings",
      body: { enabled: true },
    });
    assert.equal(badEnable.status, 400);

    // Setting password via POST /api/remote/password works
    const shortPwd = await rawRequest({
      port,
      method: "POST",
      path: "/api/remote/password",
      body: { password: "123" },
    });
    assert.equal(shortPwd.status, 400);

    const setPwd = await rawRequest({
      port,
      method: "POST",
      path: "/api/remote/password",
      body: { password: "first-password-1" },
    });
    assert.equal(setPwd.status, 200);
    assert.equal(setPwd.json.hasPassword, true);

    // Now enabling via PUT /api/remote/settings succeeds
    const enableRes = await rawRequest({
      port,
      method: "PUT",
      path: "/api/remote/settings",
      body: { enabled: true, host: "0.0.0.0", allowLoopbackBypass: true, sessionTtlDays: 14 },
    });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.json.enabled, true);
    assert.equal(enableRes.json.host, "0.0.0.0");
    assert.equal(enableRes.json.sessionTtlDays, 14);
    assert.equal(enableRes.json.needsRestart, true);

    // Login & logout flow
    const loginRes = await rawRequest({
      port,
      method: "POST",
      path: "/auth/login",
      body: { password: "first-password-1" },
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractSessionCookie(loginRes.headers);
    assert.ok(cookie);

    const logoutRes = await rawRequest({
      port,
      method: "POST",
      path: "/auth/logout",
      headers: {
        Host: `192.168.1.50:${port}`,
        Cookie: cookie.cookieHeader,
        "X-Requested-With": "fetch",
      },
    });
    assert.equal(logoutRes.status, 200);
    assert.match(String(logoutRes.headers["set-cookie"] || ""), /Max-Age=0/i);

    const checkAfterLogout = await rawRequest({
      port,
      path: "/api/status",
      headers: { Host: `192.168.1.50:${port}`, Cookie: cookie.cookieHeader },
    });
    assert.equal(checkAfterLogout.status, 401);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});

test("Optional TLS listener starts alongside HTTP, sets Secure cookie over HTTPS, and stops cleanly", async () => {
  const dir = makeTempDir();
  const uiDir = makeFakeUiDir();
  const certPath = path.join(dir, "cert.pem");
  const keyPath = path.join(dir, "key.pem");

  // Generate ephemeral self-signed cert in temp dir
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
    ],
    { stdio: "ignore" },
  );

  const cfgPath = path.join(dir, "config.json");
  const cfg = {
    remoteAccess: {
      enabled: true,
      host: "127.0.0.1",
      tunnelPort: 0,
      allowLoopbackBypass: false,
      passwordHash: hashPassword("tls-secret-123"),
      tls: {
        enabled: true,
        port: 0,
        certPath,
        keyPath,
      },
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    uiDir,
    host: "127.0.0.1",
    port: 0,
    bridge: makeNoopBridge(cfg),
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    env: {},
  });

  const started = await admin.start();
  try {
    assert.ok(started.port > 0);
    assert.ok(started.tlsPort > 0);
    assert.notEqual(started.port, started.tlsPort);

    // Primary HTTP still works
    const httpStatus = await rawRequest({ port: started.port, path: "/auth/status" });
    assert.equal(httpStatus.status, 200);

    // HTTPS login sets Secure cookie attribute
    const tlsLogin = await rawRequest({
      port: started.tlsPort,
      tls: true,
      method: "POST",
      path: "/auth/login",
      body: { password: "tls-secret-123" },
    });
    assert.equal(tlsLogin.status, 200);
    const cookie = extractSessionCookie(tlsLogin.headers);
    assert.ok(cookie);
    assert.match(cookie.fullHeader, /;\s*Secure/i);

    const tlsRemoteInfo = await rawRequest({
      port: started.tlsPort,
      tls: true,
      path: "/api/remote/info",
      headers: { Cookie: cookie.cookieHeader },
    });
    assert.equal(tlsRemoteInfo.status, 200);
    assert.equal(tlsRemoteInfo.json.tls.active, true);
    assert.equal(tlsRemoteInfo.json.tls.activePort, started.tlsPort);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});

test("Dedicated force-auth tunnelPort listener defeats Host spoofing, honors XFF for IP/rate-limit, Secure cookie via XFP, and publicBaseUrl pairing", async () => {
  const dir = makeTempDir();
  const uiDir = makeFakeUiDir();
  const cfgPath = path.join(dir, "config.json");
  const passwordHash = hashPassword("tunnel-secret-888");
  const publicBaseUrl = "http://10.20.30.40:18765";

  const cfg = {
    remoteAccess: {
      enabled: true,
      host: "127.0.0.1",
      tunnelPort: 18767,
      publicBaseUrl: `${publicBaseUrl}/`,
      allowLoopbackBypass: true,
      passwordHash,
      sessionTtlDays: 7,
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    uiDir,
    port: 0,
    tunnelBindPort: 0, // Bind OS ephemeral port on 127.0.0.1 to avoid colliding with live 18767
    bridge: makeNoopBridge(cfg),
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    env: {},
  });

  const started = await admin.start();
  const mainPort = started.port;
  const tunnelPort = started.tunnelPort;

  try {
    // Main listener binds 127.0.0.1 (never needs 0.0.0.0 in tunnel mode), tunnel listener active on 127.0.0.1:<tunnelPort>
    assert.equal(started.host, "127.0.0.1");
    assert.ok(mainPort > 0);
    assert.ok(tunnelPort > 0);
    assert.notEqual(mainPort, tunnelPort);

    // 1. Main port stays loopback-trusted for local Mac app
    const mainLocalStatus = await rawRequest({
      port: mainPort,
      path: "/api/status",
      headers: { Host: `127.0.0.1:${mainPort}` },
    });
    assert.equal(mainLocalStatus.status, 200);
    assert.equal(mainLocalStatus.json.ok, true);

    const mainAuthStatus = await rawRequest({
      port: mainPort,
      path: "/auth/status",
      headers: { Host: `127.0.0.1:${mainPort}` },
    });
    assert.equal(mainAuthStatus.status, 200);
    assert.equal(mainAuthStatus.json.isLoopback, true);
    assert.equal(mainAuthStatus.json.authenticated, true);

    // 2. Tunnel port UNCONDITIONALLY rejects unauthenticated requests EVEN WITH spoofed Host: 127.0.0.1:<mainPort> and ZERO proxy headers!
    for (const spoofHost of [`127.0.0.1:${mainPort}`, `localhost:${mainPort}`, `127.0.0.1:${tunnelPort}`]) {
      const spoofApi = await rawRequest({
        port: tunnelPort,
        path: "/api/status",
        headers: { Host: spoofHost },
      });
      assert.equal(spoofApi.status, 401, `tunnelPort MUST reject spoofed Host=${spoofHost} with 401`);
      assert.equal(spoofApi.json.code, "AUTH_REQUIRED");

      const spoofRoot = await rawRequest({
        port: tunnelPort,
        path: "/",
        headers: { Host: spoofHost },
      });
      assert.equal(spoofRoot.status, 302);
      assert.equal(spoofRoot.headers.location, "/login?next=%2F");

      const spoofAuthStatus = await rawRequest({
        port: tunnelPort,
        path: "/auth/status",
        headers: { Host: spoofHost },
      });
      assert.equal(spoofAuthStatus.status, 200);
      assert.equal(spoofAuthStatus.json.authRequired, true);
      assert.equal(spoofAuthStatus.json.isLoopback, false);
      assert.equal(spoofAuthStatus.json.authenticated, false);
    }

    // 3. X-Forwarded-For on tunnelPort isolates rate-limiting per phone IP and records phone IP in sessions
    const phoneAHeaders = { "X-Forwarded-For": "10.11.22.33", "User-Agent": "PhoneA-Safari" };
    const phoneBHeaders = { "X-Forwarded-For": "10.44.55.66", "User-Agent": "PhoneB-Chrome" };
    for (let i = 0; i < 8; i++) {
      const bad = await rawRequest({
        port: tunnelPort,
        method: "POST",
        path: "/auth/login",
        headers: phoneAHeaders,
        body: { password: "wrong-password" },
      });
      assert.equal(bad.status, 401);
    }
    const phoneALocked = await rawRequest({
      port: tunnelPort,
      method: "POST",
      path: "/auth/login",
      headers: phoneAHeaders,
      body: { password: "tunnel-secret-888" },
    });
    assert.equal(phoneALocked.status, 429);
    assert.ok(phoneALocked.json.retryAfterSec > 0);

    // Phone B (different XFF IP) succeeds and gets NO Secure flag when X-Forwarded-Proto=http
    const phoneBLogin = await rawRequest({
      port: tunnelPort,
      method: "POST",
      path: "/auth/login",
      headers: { ...phoneBHeaders, "X-Forwarded-Proto": "http" },
      body: { password: "tunnel-secret-888" },
    });
    assert.equal(phoneBLogin.status, 200);
    const phoneBCookie = extractSessionCookie(phoneBLogin.headers);
    assert.ok(phoneBCookie);
    assert.doesNotMatch(phoneBCookie.fullHeader, /;\s*Secure/i);

    // 4. X-Forwarded-Proto: https on tunnelPort DOES add Secure flag (HTTPS reverse proxy)
    const phoneCLogin = await rawRequest({
      port: tunnelPort,
      method: "POST",
      path: "/auth/login",
      headers: {
        "X-Forwarded-For": "10.77.88.99",
        "X-Forwarded-Proto": "https",
        "User-Agent": "PhoneC-HttpsProxy",
      },
      body: { password: "tunnel-secret-888" },
    });
    assert.equal(phoneCLogin.status, 200);
    const phoneCCookie = extractSessionCookie(phoneCLogin.headers);
    assert.ok(phoneCCookie);
    assert.match(phoneCCookie.fullHeader, /;\s*Secure/i);

    // Meanwhile on main HTTP port (trustProxyClientIp=false), spoofed X-Forwarded-Proto: https does NOT set Secure
    const mainSpoofXfp = await rawRequest({
      port: mainPort,
      method: "POST",
      path: "/auth/login",
      headers: { "X-Forwarded-Proto": "https" },
      body: { password: "tunnel-secret-888" },
    });
    assert.equal(mainSpoofXfp.status, 200);
    const mainSpoofCookie = extractSessionCookie(mainSpoofXfp.headers);
    assert.ok(mainSpoofCookie);
    assert.doesNotMatch(mainSpoofCookie.fullHeader, /;\s*Secure/i);

    // 5. CSRF on tunnelPort honors X-Forwarded-Host for same-origin and blocks cross-origin
    const tunnelCsrfOk = await rawRequest({
      port: tunnelPort,
      method: "POST",
      path: "/api/bridge/pause",
      headers: {
        Cookie: phoneBCookie.cookieHeader,
        Host: `127.0.0.1:${tunnelPort}`,
        "X-Forwarded-Host": "10.20.30.40:18765",
        Origin: "http://10.20.30.40:18765",
      },
    });
    assert.equal(tunnelCsrfOk.status, 200);

    const tunnelCsrfBad = await rawRequest({
      port: tunnelPort,
      method: "POST",
      path: "/api/bridge/pause",
      headers: {
        Cookie: phoneBCookie.cookieHeader,
        Host: `127.0.0.1:${tunnelPort}`,
        "X-Forwarded-Host": "10.20.30.40:18765",
        Origin: "https://evil.example.com",
      },
    });
    assert.equal(tunnelCsrfBad.status, 403);
    assert.equal(tunnelCsrfBad.json.code, "CSRF_FAILED");

    // 6. GET /api/remote/info exposes tunnelPort, activeTunnelPort, publicBaseUrl, and forwarded phone IPs
    const infoRes = await rawRequest({
      port: mainPort,
      path: "/api/remote/info",
      headers: { Host: `127.0.0.1:${mainPort}` },
    });
    assert.equal(infoRes.status, 200);
    assert.equal(infoRes.json.tunnelPort, 18767);
    assert.equal(infoRes.json.activeTunnelPort, tunnelPort);
    assert.equal(infoRes.json.publicBaseUrl, publicBaseUrl);
    assert.equal(infoRes.json.needsRestart, false);
    assert.equal(
      infoRes.json.sessions.some((s) => s.ip === "10.44.55.66" && s.userAgent === "PhoneB-Chrome"),
      true,
      "Session should record forwarded client IP from tunnelPort",
    );
    assert.equal(
      infoRes.json.sessions.some((s) => s.ip === "10.77.88.99"),
      true,
    );

    // 7. POST /api/remote/pair uses publicBaseUrl by default when baseUrl is omitted
    const pairDefault = await rawRequest({
      port: mainPort,
      method: "POST",
      path: "/api/remote/pair",
      headers: { Host: `127.0.0.1:${mainPort}`, "X-Requested-With": "fetch" },
      body: {},
    });
    assert.equal(pairDefault.status, 200);
    assert.ok(pairDefault.json.pairUrl.startsWith(`${publicBaseUrl}/auth/pair?t=`));
    assert.ok(pairDefault.json.qrSvg.startsWith("<svg "));

    // Ticket works through tunnelPort and rejects replay
    const pairTunnelRes = await rawRequest({
      port: tunnelPort,
      path: `/auth/pair?t=${encodeURIComponent(pairDefault.json.ticket)}`,
      headers: { "X-Forwarded-For": "10.55.66.77", "User-Agent": "PairedPhone" },
    });
    assert.equal(pairTunnelRes.status, 302);
    assert.equal(pairTunnelRes.headers.location, "/");
    assert.ok(extractSessionCookie(pairTunnelRes.headers));

    // 8. PUT /api/remote/settings validates and updates tunnelPort & publicBaseUrl
    const badTunnelPort = await rawRequest({
      port: mainPort,
      method: "PUT",
      path: "/api/remote/settings",
      headers: { Host: `127.0.0.1:${mainPort}`, "X-Requested-With": "fetch" },
      body: { tunnelPort: 80 },
    });
    assert.equal(badTunnelPort.status, 400);

    const badPublicUrl = await rawRequest({
      port: mainPort,
      method: "PUT",
      path: "/api/remote/settings",
      headers: { Host: `127.0.0.1:${mainPort}`, "X-Requested-With": "fetch" },
      body: { publicBaseUrl: "ftp://invalid.example" },
    });
    assert.equal(badPublicUrl.status, 400);

    const updateSettings = await rawRequest({
      port: mainPort,
      method: "PUT",
      path: "/api/remote/settings",
      headers: { Host: `127.0.0.1:${mainPort}`, "X-Requested-With": "fetch" },
      body: {
        tunnelPort: 18777,
        publicBaseUrl: "https://remote-18765.example.test///",
      },
    });
    assert.equal(updateSettings.status, 200);
    assert.equal(updateSettings.json.tunnelPort, 18777);
    assert.equal(updateSettings.json.publicBaseUrl, "https://remote-18765.example.test");
  } finally {
    await admin.stop();
    // Confirm tunnel listener is cleanly closed after stop()
    await assert.rejects(
      () => rawRequest({ port: tunnelPort, path: "/auth/status" }),
      /ECONNREFUSED|ECONNRESET|socket hang up/i,
    );
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});

test("PUT /api/remote/settings hot-starts and hot-stops force-auth tunnel listener without restart", async () => {
  const dir = makeTempDir();
  const uiDir = makeFakeUiDir();
  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ remoteAccess: { enabled: false, host: "127.0.0.1", tunnelPort: 0 } }, null, 2),
    "utf8",
  );

  // Allocate a free ephemeral port for live tunnel hot-start test
  const probeSrv = http.createServer();
  await new Promise((resolve) => probeSrv.listen(0, "127.0.0.1", resolve));
  const hotTunnelPort = probeSrv.address().port;
  await new Promise((resolve) => probeSrv.close(resolve));

  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    uiDir,
    host: "127.0.0.1",
    port: 0,
    bridge: makeNoopBridge(),
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    env: {},
  });
  const { port: mainPort } = await admin.start();

  try {
    // Initially disabled: tunnel port not active
    const initInfo = await rawRequest({ port: mainPort, path: "/api/remote/info" });
    assert.equal(initInfo.status, 200);
    assert.equal(initInfo.json.activeTunnelPort, 0);
    assert.equal(initInfo.json.needsRestart, false);

    // Set password & enable with hotTunnelPort -> tunnel starts immediately without restart
    const setPwd = await rawRequest({
      port: mainPort,
      method: "POST",
      path: "/api/remote/password",
      headers: { "X-Requested-With": "fetch" },
      body: { password: "hot-rebind-pass-1" },
    });
    assert.equal(setPwd.status, 200);

    const enabledRes = await rawRequest({
      port: mainPort,
      method: "PUT",
      path: "/api/remote/settings",
      headers: { "X-Requested-With": "fetch" },
      body: { enabled: true, host: "127.0.0.1", tunnelPort: hotTunnelPort },
    });
    assert.equal(enabledRes.status, 200);
    assert.equal(enabledRes.json.activeTunnelPort, hotTunnelPort);
    assert.equal(enabledRes.json.needsRestart, false);

    // Hot-started tunnel listener immediately enforces authentication
    const tunnelUnauth = await rawRequest({
      port: hotTunnelPort,
      path: "/api/chats",
      headers: { Host: `127.0.0.1:${mainPort}` },
    });
    assert.equal(tunnelUnauth.status, 401);

    // Disabling hot-stops the tunnel listener immediately
    const disabledRes = await rawRequest({
      port: mainPort,
      method: "PUT",
      path: "/api/remote/settings",
      headers: { "X-Requested-With": "fetch" },
      body: { enabled: false },
    });
    assert.equal(disabledRes.status, 200);
    assert.equal(disabledRes.json.activeTunnelPort, 0);
    assert.equal(disabledRes.json.needsRestart, false);

    await assert.rejects(
      () => rawRequest({ port: hotTunnelPort, path: "/auth/status" }),
      /ECONNREFUSED|ECONNRESET|socket hang up/i,
    );
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});

test("hashPasswordAsync and verifyPasswordAsync interoperate with sync scrypt helpers", async () => {
  const { hashPasswordAsync, verifyPasswordAsync } = await import("../src/remote-auth.mjs");
  const asyncHash = await hashPasswordAsync("AsyncSecret!2026");
  assert.ok(asyncHash.startsWith("scrypt$"));
  assert.equal(verifyPassword("AsyncSecret!2026", asyncHash), true);
  assert.equal(await verifyPasswordAsync("AsyncSecret!2026", asyncHash), true);
  assert.equal(await verifyPasswordAsync("WrongPassword", asyncHash), false);

  const syncHash = hashPassword("SyncSecret!2026");
  assert.equal(await verifyPasswordAsync("SyncSecret!2026", syncHash), true);
  assert.equal(await verifyPasswordAsync("Nope", syncHash), false);
});

test("RemoteAuthManager async session touch persist cannot resurrect a concurrently revoked session", async () => {
  const { RemoteAuthManager } = await import("../src/remote-auth.mjs");
  const dir = makeTempDir();
  let fakeNow = 1700000000000;
  try {
    const mgr = new RemoteAuthManager({
      dataDir: dir,
      config: { enabled: true, passwordHash: hashPassword("SecretPass123!") },
      now: () => fakeNow,
      logger: { log() {}, warn() {}, error() {} },
    });
    const created = mgr.createSession({ ip: "10.0.0.5", userAgent: "test-agent" });

    // Advance past SESSION_TOUCH_PERSIST_INTERVAL_MS so _lookupToken triggers async persist
    fakeNow += 120_000;
    const auth = mgr.authenticateRequest({
      socket: { remoteAddress: "10.0.0.5" },
      headers: { host: "10.0.0.1:18765", authorization: `Bearer ${created.token}` },
    });
    assert.equal(auth.authenticated, true);

    // Immediately revoke synchronously while async persist is in flight
    const revoked = mgr.revokeSessionById(created.session.id);
    assert.equal(revoked, 1);

    // Wait for any background async persist to finish
    await new Promise((r) => setTimeout(r, 60));

    // Reload from disk: revoked session must NOT be resurrected and no leftover .tmp files
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, "state", "remote-sessions.json"), "utf8"));
    assert.equal(persisted.sessions.length, 0, "async touch write must not resurrect revoked session");
    const leftovers = fs.readdirSync(path.join(dir, "state")).filter((f) => f.includes(".tmp."));
    assert.equal(leftovers.length, 0, "stale temp files must be cleaned up");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
