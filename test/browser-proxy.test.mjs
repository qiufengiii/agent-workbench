import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";

import { createAdminServer } from "../src/admin-server.mjs";
import {
  buildBrowserProxyRuntimeShim,
  buildCanonicalProxyUrl,
  isNoProxyMatch,
  parseBrowserProxyRoute,
  resolveBrowserProxyLogicalUrl,
  resolveEnvProxyUrl,
  rewriteCss,
  rewriteHtml,
  rewriteLocationHeader,
  rewriteSetCookieHeader,
  stripWorkbenchSessionCookie,
} from "../src/browser-proxy.mjs";

function makeTempDir(prefix = "wb-browser-proxy-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startHttpServer(handler, host = "127.0.0.1") {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  return {
    server,
    port: addr.port,
    baseUrl: host === "::1" ? `http://[::1]:${addr.port}` : `http://${host}:${addr.port}`,
    close: async () => {
      try {
        server.closeAllConnections?.();
      } catch {}
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function startTestAdminServer(extraOptions = {}) {
  const tmpDir = makeTempDir();
  const cfgPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ dryRun: true, startPaused: true, autoStartBridge: false }, null, 2),
    "utf8",
  );
  const admin = createAdminServer({
    rootDir: tmpDir,
    configPath: cfgPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    logger: { log() {}, warn() {}, error() {} },
    ...extraOptions,
  });
  const started = await admin.start();
  return {
    admin,
    baseUrl: `http://127.0.0.1:${started.port}`,
    port: started.port,
    tunnelPort: started.tunnelPort || 0,
    cleanup: async () => {
      await admin.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("unit: route parsing, IPv6 encoding, logical URL decoding, and proxy env matching", () => {
  // Raw host:port
  const r1 = parseBrowserProxyRoute("/api/browser-proxy/http/127.0.0.1:3000/app", "?k=1");
  assert.equal(r1.kind, "proxy");
  assert.equal(r1.scheme, "http");
  assert.equal(r1.hostInfo.hostname, "127.0.0.1");
  assert.equal(r1.hostInfo.port, 3000);
  assert.equal(r1.targetUrl, "http://127.0.0.1:3000/app?k=1");
  assert.equal(r1.needsTrailingSlashRedirect, false);

  // Percent-encoded host:port and IPv6
  const r2 = parseBrowserProxyRoute("/api/browser-proxy/http/%5B%3A%3A1%5D%3A3000/hello");
  assert.equal(r2.kind, "proxy");
  assert.equal(r2.hostInfo.hostname, "::1");
  assert.equal(r2.hostInfo.port, 3000);
  assert.equal(r2.hostInfo.canonicalHost, "[::1]:3000");
  assert.equal(r2.targetUrl, "http://[::1]:3000/hello");

  // Empty pathname triggers trailing-slash flag
  const r3 = parseBrowserProxyRoute("/api/browser-proxy/https/example.com");
  assert.equal(r3.kind, "proxy");
  assert.equal(r3.needsTrailingSlashRedirect, true);

  // Invalid schemes / authorities rejected
  assert.equal(parseBrowserProxyRoute("/api/browser-proxy/HTTPS/example.com/").kind, "invalid");
  assert.equal(parseBrowserProxyRoute("/api/browser-proxy/ftp/example.com/").kind, "invalid");
  assert.equal(parseBrowserProxyRoute("/api/browser-proxy/http/user@example.com/").kind, "invalid");
  assert.equal(parseBrowserProxyRoute("/api/browser-proxy/http/example.com:99999/").kind, "invalid");
  assert.equal(parseBrowserProxyRoute("/api/browser-proxy/http/example.com:0/").kind, "invalid");

  // Canonical URL builder
  assert.equal(
    buildCanonicalProxyUrl("https://example.com:443/docs?a=1#h"),
    "/api/browser-proxy/https/example.com/docs?a=1#h",
  );
  assert.equal(
    buildCanonicalProxyUrl("http://[::1]:3000/v1"),
    "/api/browser-proxy/http/%5B%3A%3A1%5D%3A3000/v1",
  );
  assert.equal(buildCanonicalProxyUrl("javascript:alert(1)"), null);

  // Logical URL decoder
  assert.equal(
    resolveBrowserProxyLogicalUrl("http://127.0.0.1:18765/api/browser-proxy/https/demo.localhost/page?x=1#sec"),
    "https://demo.localhost/page?x=1#sec",
  );

  // Proxy env & NO_PROXY rules: localhost / 127.0.0.1 / ::1 / *.localhost always bypass proxy
  const env = {
    HTTP_PROXY: "http://proxy.internal:8080",
    HTTPS_PROXY: "http://proxy.internal:8443",
    NO_PROXY: "internal.example, .corp.example, exact.example:9000",
  };
  assert.equal(resolveEnvProxyUrl("http", "127.0.0.1", 3000, env), null);
  assert.equal(resolveEnvProxyUrl("https", "localhost", 3000, env), null);
  assert.equal(resolveEnvProxyUrl("http", "::1", 3000, env), null);
  assert.equal(resolveEnvProxyUrl("https", "app.localhost", 443, env), null);
  assert.equal(resolveEnvProxyUrl("https", "api.corp.example", 443, env), null);
  assert.equal(resolveEnvProxyUrl("http", "exact.example", 9000, env), null);
  assert.equal(resolveEnvProxyUrl("http", "exact.example", 80, env)?.href, "http://proxy.internal:8080/");
  assert.equal(resolveEnvProxyUrl("https", "example.com", 443, env)?.href, "http://proxy.internal:8443/");
  assert.equal(isNoProxyMatch("anything.example", 443, "*"), true);
});

test("unit: Set-Cookie, Location, HTML, and CSS rewriting rules", () => {
  // Set-Cookie rewriting
  const rewrittenHttpCookies = rewriteSetCookieHeader(
    [
      "sid=abc123; Domain=.example.com; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=3600",
      "pref=dark; Path=/app/settings; SameSite=Strict",
      "escape=1; Path=/../../secret",
      "workbench_sid=forged; Path=/",
    ],
    { activeProxyPrefix: "/api/browser-proxy/https/example.com", isClientHttps: false },
  );
  assert.equal(rewrittenHttpCookies.length, 3);
  assert.ok(!/Domain=/i.test(rewrittenHttpCookies[0]));
  assert.ok(!/;\s*Secure\b/i.test(rewrittenHttpCookies[0]));
  assert.match(rewrittenHttpCookies[0], /HttpOnly/);
  assert.match(rewrittenHttpCookies[0], /SameSite=Lax/);
  assert.match(rewrittenHttpCookies[0], /Path=\/api\/browser-proxy\/https\/example\.com\/$/);
  assert.match(rewrittenHttpCookies[1], /SameSite=Lax/);
  assert.match(rewrittenHttpCookies[1], /Path=\/api\/browser-proxy\/https\/example\.com\/app\/settings$/);
  assert.match(rewrittenHttpCookies[2], /Path=\/api\/browser-proxy\/https\/example\.com\/secret$/);

  // HTTPS client retains Secure flag
  const rewrittenHttpsCookies = rewriteSetCookieHeader("sid=xyz; Secure; SameSite=Strict; Path=/", {
    activeProxyPrefix: "/api/browser-proxy/https/example.com",
    isClientHttps: true,
  });
  assert.match(rewrittenHttpsCookies[0], /;\s*Secure\b/);
  assert.match(rewrittenHttpsCookies[0], /SameSite=Lax/);

  // Workbench session cookie stripped from outbound Cookie header
  assert.equal(stripWorkbenchSessionCookie("workbench_sid=secret123; app_sid=keepme"), "app_sid=keepme");
  assert.equal(stripWorkbenchSessionCookie("workbench_sid=secret123"), "");

  // Location rewriting (absolute, protocol-relative, root-relative, relative, already-proxied)
  const locCtx = {
    targetUrl: "https://example.com/flow/step1",
    currentOrigin: "https://example.com",
    activeProxyPrefix: "/api/browser-proxy/https/example.com",
  };
  assert.equal(
    rewriteLocationHeader("https://other.example.org/auth?x=1", locCtx),
    "/api/browser-proxy/https/other.example.org/auth?x=1",
  );
  assert.equal(
    rewriteLocationHeader("//cdn.example.net/v2/app", locCtx),
    "/api/browser-proxy/https/cdn.example.net/v2/app",
  );
  assert.equal(
    rewriteLocationHeader("/dashboard?ok=1", locCtx),
    "/api/browser-proxy/https/example.com/dashboard?ok=1",
  );
  assert.equal(
    rewriteLocationHeader("step2?next=1", locCtx),
    "/api/browser-proxy/https/example.com/flow/step2?next=1",
  );
  assert.equal(
    rewriteLocationHeader("/api/browser-proxy/https/example.com/already", locCtx),
    "/api/browser-proxy/https/example.com/already",
  );

  // CSS rewriting (url(/...), url(//...), url(http(s)://...), @import, skip data:)
  const cssOut = rewriteCss(
    [
      '@import "/styles/reset.css";',
      "@import 'https://fonts.example.org/inter.css';",
      '@import url("//cdn.example.net/theme.css");',
      "body {",
      "  background: url(/img/bg.png);",
      '  icon: url("data:image/svg+xml;utf8,<svg></svg>");',
      "  mask: url(#clip);",
      "  font: url('https://cdn.example.net/font.woff2?v=2');",
      "  already: url(/api/browser-proxy/https/example.com/keep.png);",
      "}",
    ].join("\n"),
    {
      targetUrl: "https://example.com/assets/main.css",
      currentOrigin: "https://example.com",
      activeProxyPrefix: "/api/browser-proxy/https/example.com",
    },
  );
  assert.match(cssOut, /@import "\/api\/browser-proxy\/https\/example\.com\/styles\/reset\.css";/);
  assert.match(cssOut, /@import '\/api\/browser-proxy\/https\/fonts\.example\.org\/inter\.css';/);
  assert.match(cssOut, /url\("\/api\/browser-proxy\/https\/cdn\.example\.net\/theme\.css"\)/);
  assert.match(cssOut, /url\(\/api\/browser-proxy\/https\/example\.com\/img\/bg\.png\)/);
  assert.match(cssOut, /url\("data:image\/svg\+xml;utf8,<svg><\/svg>"\)/);
  assert.match(cssOut, /url\(#clip\)/);
  assert.match(cssOut, /url\('\/api\/browser-proxy\/https\/cdn\.example\.net\/font\.woff2\?v=2'\)/);
  assert.match(cssOut, /url\(\/api\/browser-proxy\/https\/example\.com\/keep\.png\)/);

  // HTML rewriting (<meta> CSP/XFO removal, <base>, integrity stripping, attrs, srcset, skip special schemes & scripts)
  const htmlOut = rewriteHtml(
    `<!doctype html><html><head>
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'">
      <meta http-equiv="X-Frame-Options" content="DENY">
      <base href="/sub/">
      <link rel="stylesheet" href="app.css" integrity="sha384-css">
      <script src="/bundle.js" integrity="sha384-js"></script>
      <style>.hero{background:url(/bg.jpg)}</style>
    </head><body>
      <a id="l1" href="/docs">Docs</a>
      <a id="l2" href="//cdn.example.net/file">ProtoRel</a>
      <a id="l3" href="https://other.example.org/p?a=1&amp;b=2">Ext</a>
      <a id="l4" href="/api/browser-proxy/https/example.com/noop">NoDouble1</a>
      <a id="l5" href="/api/preview-proxy/srv1/noop">NoDouble2</a>
      <a id="l6" href="#section">Hash</a>
      <a id="l7" href="mailto:test@example.com">Mail</a>
      <a id="l8" href="tel:+12345">Tel</a>
      <a id="l9" href="javascript:void(0)">Js</a>
      <img src="data:image/png;base64,AAAA" srcset="/a-1x.png 1x, https://cdn.example.net/a-2x.png 2x">
      <img src="blob:https://example.com/uuid-1">
      <form action="/login"></form>
      <video poster="//cdn.example.net/poster.jpg"></video>
      <script>var raw = '<a href="/untouched-inside-script">';</script>
    </body></html>`,
    {
      targetUrl: "https://example.com/index.html",
      currentOrigin: "https://example.com",
      activeProxyPrefix: "/api/browser-proxy/https/example.com",
      targetScheme: "https",
      telemetryTag: '<script data-wb-telemetry="1"></script>',
      inspectorTag: '<script data-wb-inspector="1"></script>',
    },
  );
  assert.ok(!/http-equiv="Content-Security-Policy"/i.test(htmlOut));
  assert.ok(!/http-equiv="X-Frame-Options"/i.test(htmlOut));
  assert.ok(!/integrity=/i.test(htmlOut));
  assert.match(htmlOut, /<base href="\/api\/browser-proxy\/https\/example\.com\/sub\/">/);
  assert.match(htmlOut, /href="\/api\/browser-proxy\/https\/example\.com\/sub\/app\.css"/);
  assert.match(htmlOut, /src="\/api\/browser-proxy\/https\/example\.com\/bundle\.js"/);
  assert.match(htmlOut, /url\(\/api\/browser-proxy\/https\/example\.com\/bg\.jpg\)/);
  assert.match(htmlOut, /href="\/api\/browser-proxy\/https\/example\.com\/docs"/);
  assert.match(htmlOut, /href="\/api\/browser-proxy\/https\/cdn\.example\.net\/file"/);
  assert.match(htmlOut, /href="\/api\/browser-proxy\/https\/other\.example\.org\/p\?a=1&amp;b=2"/);
  assert.match(htmlOut, /href="\/api\/browser-proxy\/https\/example\.com\/noop"/);
  assert.match(htmlOut, /href="\/api\/preview-proxy\/srv1\/noop"/);
  assert.match(htmlOut, /href="#section"/);
  assert.match(htmlOut, /href="mailto:test@example\.com"/);
  assert.match(htmlOut, /href="tel:\+12345"/);
  assert.match(htmlOut, /href="javascript:void\(0\)"/);
  assert.match(htmlOut, /src="data:image\/png;base64,AAAA"/);
  assert.match(
    htmlOut,
    /srcset="\/api\/browser-proxy\/https\/example\.com\/a-1x\.png 1x, \/api\/browser-proxy\/https\/cdn\.example\.net\/a-2x\.png 2x"/,
  );
  assert.match(htmlOut, /src="blob:https:\/\/example\.com\/uuid-1"/);
  assert.match(htmlOut, /action="\/api\/browser-proxy\/https\/example\.com\/login"/);
  assert.match(htmlOut, /poster="\/api\/browser-proxy\/https\/cdn\.example\.net\/poster\.jpg"/);
  assert.match(htmlOut, /var raw = '<a href="\/untouched-inside-script">';/);
  assert.ok(htmlOut.indexOf('data-wb-telemetry="1"') < htmlOut.indexOf('data-wb-browser-proxy-shim="1"'));
  assert.match(htmlOut, /data-wb-inspector="1"/);
});

test("unit: injected runtime shim intercepts fetch, XHR, history, window.open, <a> clicks, and dynamic DOM attrs", () => {
  const shimTag = buildBrowserProxyRuntimeShim({
    proxyPrefix: "/api/browser-proxy/https/example.com",
    targetBaseUrl: "https://example.com",
    targetScheme: "https",
  });
  const code = shimTag.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, "");

  const postedMessages = [];
  const fetchedUrls = [];
  const xhrOpenedUrls = [];
  const pushedUrls = [];
  const assignedUrls = [];
  const docListeners = new Map();
  const winListeners = new Map();

  const mockLocation = {
    origin: "http://127.0.0.1:18766",
    pathname: "/api/browser-proxy/https/example.com/start",
    search: "?q=1",
    hash: "",
    get href() {
      return `${this.origin}${this.pathname}${this.search}${this.hash}`;
    },
    assign(u) {
      assignedUrls.push(u);
    },
  };

  function MockXHR() {}
  MockXHR.prototype.open = function (method, url) {
    xhrOpenedUrls.push({ method, url });
  };

  function MockElement(tagName) {
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map();
  }
  MockElement.prototype.setAttribute = function (k, v) {
    this.attrs.set(k, v);
  };
  MockElement.prototype.getAttribute = function (k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  };
  MockElement.prototype.hasAttribute = function (k) {
    return this.attrs.has(k);
  };

  const sandbox = {
    URL,
    setTimeout: () => 0,
    location: mockLocation,
    history: {
      pushState(_s, _t, u) {
        pushedUrls.push(u);
        const parsed = new URL(u, mockLocation.href);
        mockLocation.pathname = parsed.pathname;
        mockLocation.search = parsed.search;
        mockLocation.hash = parsed.hash;
      },
      replaceState(_s, _t, u) {
        pushedUrls.push(u);
      },
    },
    document: {
      title: "Demo Title",
      documentElement: null,
      addEventListener(type, fn) {
        docListeners.set(type, fn);
      },
    },
    Element: MockElement,
    XMLHttpRequest: MockXHR,
    fetch(input) {
      fetchedUrls.push(input);
      return Promise.resolve({ ok: true });
    },
    open() {
      throw new Error("Native window.open should have been intercepted");
    },
    addEventListener(type, fn) {
      winListeners.set(type, fn);
    },
    parent: {
      postMessage(msg, targetOrigin) {
        postedMessages.push({
          msg: JSON.parse(JSON.stringify(msg)),
          targetOrigin: String(targetOrigin),
        });
      },
    },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(code, sandbox);

  // Initial nav event emitted
  assert.deepEqual(postedMessages[0], {
    msg: { type: "workbench-proxy-nav", url: "https://example.com/start?q=1", title: "Demo Title" },
    targetOrigin: "http://127.0.0.1:18766",
  });

  // popstate & hashchange emit workbench-proxy-nav
  mockLocation.hash = "#overview";
  winListeners.get("hashchange")?.();
  assert.deepEqual(postedMessages[postedMessages.length - 1].msg, {
    type: "workbench-proxy-nav",
    url: "https://example.com/start?q=1#overview",
    title: "Demo Title",
  });
  mockLocation.hash = "";
  winListeners.get("popstate")?.();
  assert.deepEqual(postedMessages[postedMessages.length - 1].msg, {
    type: "workbench-proxy-nav",
    url: "https://example.com/start?q=1",
    title: "Demo Title",
  });

  // fetch interception (root-relative, external, and no double-rewrite)
  sandbox.window.fetch("/api/users");
  sandbox.window.fetch("https://api.other.example/v1/items");
  sandbox.window.fetch("/api/browser-proxy/https/example.com/already");
  assert.deepEqual(fetchedUrls, [
    "/api/browser-proxy/https/example.com/api/users",
    "/api/browser-proxy/https/api.other.example/v1/items",
    "/api/browser-proxy/https/example.com/already",
  ]);

  // XHR interception
  const xhr = new sandbox.XMLHttpRequest();
  xhr.open("POST", "/api/submit");
  xhr.open("GET", "https://cdn.other.example/data.json");
  assert.deepEqual(xhrOpenedUrls, [
    { method: "POST", url: "/api/browser-proxy/https/example.com/api/submit" },
    { method: "GET", url: "/api/browser-proxy/https/cdn.other.example/data.json" },
  ]);

  // history.pushState keeps prefix and emits workbench-proxy-nav
  sandbox.document.title = "Settings";
  sandbox.history.pushState({}, "", "/settings/profile");
  assert.equal(pushedUrls[0], "/api/browser-proxy/https/example.com/settings/profile");
  const lastNav = postedMessages[postedMessages.length - 1];
  assert.deepEqual(lastNav.msg, {
    type: "workbench-proxy-nav",
    url: "https://example.com/settings/profile",
    title: "Settings",
  });

  // window.open emits workbench-proxy-open
  sandbox.window.open("https://docs.example.org/guide");
  const openMsg = postedMessages[postedMessages.length - 1];
  assert.deepEqual(openMsg.msg, {
    type: "workbench-proxy-open",
    url: "https://docs.example.org/guide",
    newTab: true,
  });

  // <a> click handling: _blank -> workbench-proxy-open, _top -> stays inside iframe via location.assign
  const clickHandler = docListeners.get("click");
  assert.equal(typeof clickHandler, "function");

  let preventedBlank = false;
  const blankLink = new MockElement("a");
  blankLink.attrs.set("href", "/reports/q1");
  blankLink.attrs.set("target", "_blank");
  blankLink.closest = () => blankLink;
  clickHandler({
    defaultPrevented: false,
    target: blankLink,
    preventDefault: () => {
      preventedBlank = true;
    },
  });
  assert.equal(preventedBlank, true);
  assert.deepEqual(postedMessages[postedMessages.length - 1].msg, {
    type: "workbench-proxy-open",
    url: "https://example.com/reports/q1",
    newTab: true,
  });

  let preventedTop = false;
  const topLink = new MockElement("a");
  topLink.attrs.set("href", "/inside-frame");
  topLink.attrs.set("target", "_top");
  topLink.closest = () => topLink;
  clickHandler({
    defaultPrevented: false,
    target: topLink,
    preventDefault: () => {
      preventedTop = true;
    },
  });
  assert.equal(preventedTop, true);
  assert.equal(assignedUrls[0], "/api/browser-proxy/https/example.com/inside-frame");

  // Dynamic setAttribute on script/img/form rewrites root-relative & external URLs and blocks integrity
  const dynScript = new MockElement("script");
  dynScript.setAttribute("src", "/chunk.js");
  dynScript.setAttribute("integrity", "sha384-abc");
  assert.equal(dynScript.getAttribute("src"), "/api/browser-proxy/https/example.com/chunk.js");
  assert.equal(dynScript.getAttribute("integrity"), null);

  const dynImg = new MockElement("img");
  dynImg.setAttribute("src", "https://cdn.example.net/pic.png");
  assert.equal(dynImg.getAttribute("src"), "/api/browser-proxy/https/cdn.example.net/pic.png");

  // Already proxied URL is not double-rewritten
  const dynLink = new MockElement("link");
  dynLink.setAttribute("href", "/api/browser-proxy/https/example.com/already.css");
  assert.equal(dynLink.getAttribute("href"), "/api/browser-proxy/https/example.com/already.css");

  // Already rewritten target="_blank" link decodes back to real URL in workbench-proxy-open
  const rewrittenBlankLink = new MockElement("a");
  rewrittenBlankLink.attrs.set("href", "/api/browser-proxy/https/other.example.org/item?id=9");
  rewrittenBlankLink.attrs.set("target", "_blank");
  rewrittenBlankLink.closest = () => rewrittenBlankLink;
  clickHandler({
    defaultPrevented: false,
    target: rewrittenBlankLink,
    preventDefault: () => {},
  });
  assert.deepEqual(postedMessages[postedMessages.length - 1].msg, {
    type: "workbench-proxy-open",
    url: "https://other.example.org/item?id=9",
    newTab: true,
  });
});

test("integration: full browser-proxy pipeline (headers, 302, gzip HTML/CSS, Set-Cookie, passthrough, loop guard, *.localhost, timeout/unreachable, remote auth)", async () => {
  const receivedHeaders = [];
  const rawBinaryPayload = zlib.gzipSync(Buffer.from("console.log('passthrough-js-ok');", "utf8"));

  const upstream = await startHttpServer((req, res) => {
    const u = new URL(req.url || "/", `http://${req.headers.host}`);
    if (u.pathname === "/headers") {
      receivedHeaders.push({ ...req.headers });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ headers: req.headers }));
      return;
    }
    if (u.pathname === "/page") {
      const html = `<!doctype html><html><head>
        <title>Upstream Page</title>
        <meta http-equiv="Content-Security-Policy" content="frame-ancestors 'none'">
        <meta http-equiv="X-Frame-Options" content="SAMEORIGIN">
        <link rel="stylesheet" href="/style.css" integrity="sha256-bad">
        <script src="/app.js" integrity="sha384-bad"></script>
      </head><body>
        <a href="/next">Next</a>
        <a href="https://external.example.org/docs">External</a>
      </body></html>`;
      const gz = zlib.gzipSync(Buffer.from(html, "utf8"));
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Encoding": "gzip",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
        "Content-Security-Policy-Report-Only": "default-src 'none'",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Set-Cookie": [
          "session=tok123; Domain=127.0.0.1; Path=/; Secure; HttpOnly; SameSite=None",
          "mode=pro; Path=/app; SameSite=Strict",
        ],
      });
      res.end(gz);
      return;
    }
    if (u.pathname === "/style.css") {
      const css = '@import "/base.css"; body { background: url(//cdn.example.net/bg.png); mask: url(data:image/png;base64,AA); }';
      const br = zlib.brotliCompressSync(Buffer.from(css, "utf8"));
      res.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        "Content-Encoding": "br",
      });
      res.end(br);
      return;
    }
    if (u.pathname === "/app.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Content-Encoding": "gzip",
        "X-Custom-Passthrough": "yes",
      });
      res.end(rawBinaryPayload);
      return;
    }
    if (u.pathname === "/redir-abs") {
      res.writeHead(302, { Location: "https://target.example.org/welcome?from=1" });
      res.end();
      return;
    }
    if (u.pathname === "/redir-proto") {
      res.writeHead(301, { Location: "//cdn.example.net/v1/index.html" });
      res.end();
      return;
    }
    if (u.pathname === "/redir-root") {
      res.writeHead(307, { Location: "/page?ok=1" });
      res.end();
      return;
    }
    if (u.pathname === "/flow/redir-rel") {
      res.writeHead(303, { Location: "../page" });
      res.end();
      return;
    }
    if (u.pathname === "/slow") {
      // Never respond so timeout triggers
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>Root</title></head><body>OK</body></html>");
  });

  // Start an unused port then immediately close it to guarantee ECONNREFUSED
  const deadSrv = await startHttpServer((_req, res) => res.end());
  const deadPort = deadSrv.port;
  await deadSrv.close();

  // Mock resourceManager with a running *.localhost preview server
  const fakePreviewServer = {
    id: "srv_demo_localhost",
    chatId: "chat_1",
    domain: "demo.localhost",
    url: "https://demo.localhost",
    localUrl: `http://127.0.0.1:${upstream.port}`,
    port: upstream.port,
    status: "running",
  };

  const { admin, baseUrl, port: adminPort, cleanup } = await startTestAdminServer({
    browserProxyTimeoutMs: 180,
  });

  // Stub resourceManager.listPreviewServers to include our *.localhost server
  const origListPreviewServers = admin.resourceManager.listPreviewServers.bind(admin.resourceManager);
  admin.resourceManager.listPreviewServers = (chatId = "") => [
    fakePreviewServer,
    ...origListPreviewServers(chatId),
  ];

  try {
    const upstreamHostPort = `127.0.0.1:${upstream.port}`;
    const encodedHostPort = encodeURIComponent(upstreamHostPort);

    // 1. Compatibility entry ?url=... -> 302 to canonical route
    const entryResp = await fetch(
      `${baseUrl}/api/browser-proxy?url=${encodeURIComponent(`http://${upstreamHostPort}/page?x=1`)}`,
      { redirect: "manual" },
    );
    assert.equal(entryResp.status, 302);
    assert.equal(entryResp.headers.get("location"), `/api/browser-proxy/http/${upstreamHostPort}/page?x=1`);

    // 2. Empty pathname -> 302 trailing slash redirect
    const noSlashResp = await fetch(`${baseUrl}/api/browser-proxy/http/${upstreamHostPort}?q=2`, {
      redirect: "manual",
    });
    assert.equal(noSlashResp.status, 302);
    assert.equal(noSlashResp.headers.get("location"), `/api/browser-proxy/http/${upstreamHostPort}/?q=2`);

    // 3. Request header rewriting (Host, Origin, Referer, UA, Accept-Encoding, strip workbench_sid)
    const hdrResp = await fetch(`${baseUrl}/api/browser-proxy/http/${encodedHostPort}/headers`, {
      headers: {
        Origin: baseUrl,
        Referer: `${baseUrl}/api/browser-proxy/http/${upstreamHostPort}/from?step=1`,
        Cookie: "workbench_sid=admin_secret; user_pref=compact",
        "User-Agent": "",
      },
    });
    assert.equal(hdrResp.status, 200);
    const hdrJson = await hdrResp.json();
    assert.equal(hdrJson.headers.host, upstreamHostPort);
    assert.equal(hdrJson.headers.origin, `http://${upstreamHostPort}`);
    assert.equal(hdrJson.headers.referer, `http://${upstreamHostPort}/from?step=1`);
    assert.equal(hdrJson.headers.cookie, "user_pref=compact");
    assert.match(hdrJson.headers["user-agent"], /Mozilla\/5\.0/);
    assert.equal(hdrJson.headers["accept-encoding"], "gzip, deflate, br");

    // 4. HTML response: strip XFO/CSP/COEP/COOP/CORP, decompress gzip, rewrite links & Set-Cookie, inject shim+telemetry+inspector
    const pageResp = await fetch(`${baseUrl}/api/browser-proxy/http/${upstreamHostPort}/page`);
    assert.equal(pageResp.status, 200);
    for (const h of [
      "x-frame-options",
      "content-security-policy",
      "content-security-policy-report-only",
      "cross-origin-embedder-policy",
      "cross-origin-opener-policy",
      "cross-origin-resource-policy",
    ]) {
      assert.equal(pageResp.headers.get(h), null, `header ${h} must be stripped`);
    }
    const setCookies = pageResp.headers.getSetCookie();
    assert.equal(setCookies.length, 2);
    assert.ok(!/Domain=/i.test(setCookies[0]));
    assert.ok(!/;\s*Secure\b/i.test(setCookies[0]));
    assert.match(setCookies[0], /SameSite=Lax/);
    assert.match(setCookies[0], new RegExp(`Path=/api/browser-proxy/http/${upstreamHostPort}/$`));
    assert.match(setCookies[1], /SameSite=Lax/);
    assert.match(setCookies[1], new RegExp(`Path=/api/browser-proxy/http/${upstreamHostPort}/app$`));

    const pageHtml = await pageResp.text();
    assert.ok(!/http-equiv="Content-Security-Policy"/i.test(pageHtml));
    assert.ok(!/http-equiv="X-Frame-Options"/i.test(pageHtml));
    assert.ok(!/integrity=/i.test(pageHtml));
    assert.match(pageHtml, new RegExp(`href="/api/browser-proxy/http/${upstreamHostPort}/style\\.css"`));
    assert.match(pageHtml, new RegExp(`src="/api/browser-proxy/http/${upstreamHostPort}/app\\.js"`));
    assert.match(pageHtml, new RegExp(`href="/api/browser-proxy/http/${upstreamHostPort}/next"`));
    assert.match(pageHtml, /href="\/api\/browser-proxy\/https\/external\.example\.org\/docs"/);
    assert.match(pageHtml, /data-wb-browser-proxy-shim="1"/);
    assert.match(pageHtml, /data-wb-telemetry="1"/);
    assert.match(pageHtml, /data-wb-inspector="1"/);

    // 5. Brotli CSS decompression & rewriting
    const cssResp = await fetch(`${baseUrl}/api/browser-proxy/http/${upstreamHostPort}/style.css`);
    assert.equal(cssResp.status, 200);
    const cssText = await cssResp.text();
    assert.match(cssText, new RegExp(`@import "/api/browser-proxy/http/${upstreamHostPort}/base\\.css"`));
    assert.match(cssText, /url\(\/api\/browser-proxy\/http\/cdn\.example\.net\/bg\.png\)/);
    assert.match(cssText, /url\(data:image\/png;base64,AA\)/);

    // 6. Non-HTML/CSS zero-buffer passthrough preserves gzip encoding & bytes
    const jsRawResp = await new Promise((resolve, reject) => {
      http.get(`${baseUrl}/api/browser-proxy/http/${upstreamHostPort}/app.js`, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }).on("error", reject);
    });
    assert.equal(jsRawResp.status, 200);
    assert.equal(jsRawResp.headers["content-encoding"], "gzip");
    assert.equal(jsRawResp.headers["x-custom-passthrough"], "yes");
    assert.deepEqual(jsRawResp.body, rawBinaryPayload);

    // 7. 3xx Location rewriting (absolute, protocol-relative, root-relative, relative)
    const rAbs = await fetch(`${baseUrl}/api/browser-proxy/http/${upstreamHostPort}/redir-abs`, { redirect: "manual" });
    assert.equal(rAbs.status, 302);
    assert.equal(rAbs.headers.get("location"), "/api/browser-proxy/https/target.example.org/welcome?from=1");

    const rProto = await fetch(`${baseUrl}/api/browser-proxy/http/${upstreamHostPort}/redir-proto`, { redirect: "manual" });
    assert.equal(rProto.status, 301);
    assert.equal(rProto.headers.get("location"), "/api/browser-proxy/http/cdn.example.net/v1/index.html");

    const rRoot = await fetch(`${baseUrl}/api/browser-proxy/http/${upstreamHostPort}/redir-root`, { redirect: "manual" });
    assert.equal(rRoot.status, 307);
    assert.equal(rRoot.headers.get("location"), `/api/browser-proxy/http/${upstreamHostPort}/page?ok=1`);

    const rRel = await fetch(`${baseUrl}/api/browser-proxy/http/${upstreamHostPort}/flow/redir-rel`, { redirect: "manual" });
    assert.equal(rRel.status, 303);
    assert.equal(rRel.headers.get("location"), `/api/browser-proxy/http/${upstreamHostPort}/page`);

    // 8. Anti self-proxy loop protection -> 400 friendly HTML page
    const loopBrowserResp = await fetch(
      `${baseUrl}/api/browser-proxy/http/127.0.0.1:${adminPort}/api/browser-proxy/https/example.com/`,
      { headers: { Accept: "text/html" } },
    );
    assert.equal(loopBrowserResp.status, 400);
    assert.match(loopBrowserResp.headers.get("content-type") || "", /text\/html/i);
    const loopBrowserHtml = await loopBrowserResp.text();
    assert.match(loopBrowserHtml, /嵌套代理循环/);

    const loopPreviewResp = await fetch(
      `${baseUrl}/api/browser-proxy/http/localhost:${adminPort}/api/preview-proxy/srv_demo_localhost/`,
    );
    assert.equal(loopPreviewResp.status, 400);
    assert.match(loopPreviewResp.headers.get("content-type") || "", /text\/html/i);

    // 9. *.localhost smart routing to running preview server on 127.0.0.1:<port>
    const localhostResp = await fetch(`${baseUrl}/api/browser-proxy/https/demo.localhost/page`);
    assert.equal(localhostResp.status, 200);
    const localhostHtml = await localhostResp.text();
    assert.match(localhostHtml, /Upstream Page/);
    assert.match(localhostHtml, /href="\/api\/browser-proxy\/https\/demo\.localhost\/next"/);
    assert.equal(
      admin.browserWatcher.resolveLogicalUrl(`${baseUrl}/api/browser-proxy/https/demo.localhost/page?a=1#h`),
      "https://demo.localhost/page?a=1#h",
    );

    // 10. Timeout -> 504 friendly HTML error page for HTML requests, JSON for API requests
    const timeoutHtmlResp = await fetch(`${baseUrl}/api/browser-proxy/http/${upstreamHostPort}/slow`, {
      headers: { Accept: "text/html" },
    });
    assert.equal(timeoutHtmlResp.status, 504);
    assert.match(timeoutHtmlResp.headers.get("content-type") || "", /text\/html/i);
    const timeoutHtml = await timeoutHtmlResp.text();
    assert.match(timeoutHtml, /超时/);
    assert.match(timeoutHtml, /location\.reload\(\)/);
    assert.match(timeoutHtml, /在系统浏览器打开/);
    assert.match(timeoutHtml, new RegExp(`href="http://${upstreamHostPort}/slow"`));

    const timeoutJsonResp = await fetch(`${baseUrl}/api/browser-proxy/http/${upstreamHostPort}/slow`, {
      headers: { Accept: "application/json" },
    });
    assert.equal(timeoutJsonResp.status, 504);
    const timeoutJson = await timeoutJsonResp.json();
    assert.equal(timeoutJson.ok, false);

    // 11. Unreachable port -> 502 friendly HTML error page for navigation, JSON for static asset
    const deadHtmlResp = await fetch(`${baseUrl}/api/browser-proxy/http/127.0.0.1:${deadPort}/`, {
      headers: { Accept: "text/html" },
    });
    assert.equal(deadHtmlResp.status, 502);
    assert.match(deadHtmlResp.headers.get("content-type") || "", /text\/html/i);
    const deadHtml = await deadHtmlResp.text();
    assert.match(deadHtml, /拒绝连接|无法访问/);
    assert.match(deadHtml, /重试/);
    assert.match(deadHtml, /在系统浏览器打开/);

    const deadAssetResp = await fetch(`${baseUrl}/api/browser-proxy/http/127.0.0.1:${deadPort}/bundle.js`);
    assert.equal(deadAssetResp.status, 502);
    assert.match(deadAssetResp.headers.get("content-type") || "", /application\/json/i);
  } finally {
    await cleanup();
    await upstream.close();
  }
});

test("integration: respects HTTP_PROXY for external hosts while bypassing loopback & *.localhost", async () => {
  const proxiedRequests = [];
  const forwardProxy = await startHttpServer((req, res) => {
    proxiedRequests.push({ url: req.url, host: req.headers.host });
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end('<!doctype html><html><body><a href="/via-proxy">ViaProxy</a></body></html>');
  });

  const { baseUrl, cleanup } = await startTestAdminServer({
    browserProxyEnv: {
      HTTP_PROXY: forwardProxy.baseUrl,
      NO_PROXY: "",
    },
  });

  try {
    const resp = await fetch(`${baseUrl}/api/browser-proxy/http/external-test.example/hello?k=1`);
    assert.equal(resp.status, 200);
    const html = await resp.text();
    assert.match(html, /href="\/api\/browser-proxy\/http\/external-test\.example\/via-proxy"/);
    assert.equal(proxiedRequests.length, 1);
    assert.equal(proxiedRequests[0].url, "http://external-test.example/hello?k=1");
    assert.equal(proxiedRequests[0].host, "external-test.example");
  } finally {
    await cleanup();
    await forwardProxy.close();
  }
});

test("integration: remote auth protects /api/browser-proxy/* routes", async () => {
  const { tunnelPort, cleanup } = await startTestAdminServer({
    tunnelPort: 1,
    tunnelBindPort: 0,
  });

  try {
    assert.ok(tunnelPort > 0, "force-auth tunnel listener should start");
    const unauthResp = await fetch(`http://127.0.0.1:${tunnelPort}/api/browser-proxy/https/example.com/`);
    assert.equal(unauthResp.status, 401);
    const body = await unauthResp.json();
    assert.equal(body.code, "AUTH_REQUIRED");
  } finally {
    await cleanup();
  }
});
