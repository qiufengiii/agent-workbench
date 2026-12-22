#!/usr/bin/env node
/**
 * Stateless HTTP + SSE + WebSocket-upgrade reverse proxy for agent-workbench.
 *
 * Runs on an intranet jump/SSH host (zero Mac code, config, state, or secrets
 * on the remote host) and forwards traffic into a reverse SSH tunnel bound on
 * loopback (e.g. 127.0.0.1:18769 -> Mac 127.0.0.1:18767 force-auth listener).
 *
 * Pure Node.js 22+ built-ins only; zero external dependencies.
 */

import http from "node:http";
import https from "node:https";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_LISTEN_HOST = "0.0.0.0";
export const DEFAULT_LISTEN_PORT = 18765;
export const DEFAULT_TARGET_HOST = "127.0.0.1";
export const DEFAULT_TARGET_PORT = 18769;

const OFFLINE_MESSAGE = "办公 Mac 隧道未连接，请确认 Mac 在线并启动 remote-tunnel";

export function normalizeIp(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s.replace(/^::ffff:/i, "");
}

export function isLoopbackIp(raw) {
  const ip = normalizeIp(raw);
  return ip === "127.0.0.1" || ip === "::1" || ip === "localhost";
}

/**
 * Compute trusted forwarding headers.
 * - Direct non-loopback peer: OVERWRITE X-Forwarded-For with real socket peer IP
 *   so LAN clients cannot spoof IPs to bypass rate limits.
 * - Loopback peer (e.g. local HTTPS reverse proxy on the same host): preserve incoming
 *   X-Forwarded-For / X-Forwarded-Proto / X-Forwarded-Host when present.
 */
export function buildForwardHeaders(req) {
  const peerIp = normalizeIp(req.socket?.remoteAddress);
  const peerIsLoopback = isLoopbackIp(peerIp);

  let forwardedFor = peerIp;
  if (peerIsLoopback) {
    const incomingXff = String(req.headers["x-forwarded-for"] || "").trim();
    if (incomingXff) {
      forwardedFor = incomingXff;
    }
  }

  const incomingProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const forwardedProto = req.socket?.encrypted
    ? "https"
    : peerIsLoopback && (incomingProto === "https" || incomingProto === "http")
      ? incomingProto
      : "http";

  const incomingFwdHost = String(req.headers["x-forwarded-host"] || "")
    .split(",")[0]
    .trim();
  const forwardedHost =
    peerIsLoopback && incomingFwdHost ? incomingFwdHost : String(req.headers.host || "").trim();

  const clientIp = forwardedFor.split(",")[0].trim() || peerIp;

  return {
    peerIp,
    peerIsLoopback,
    clientIp,
    forwardedFor,
    forwardedHost,
    forwardedProto,
  };
}

export function probeTcpTarget(host, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (connected) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {}
      resolve(connected);
    };

    const sock = net.createConnection({ host, port });
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

function wantsJsonError(req, urlPath) {
  if (urlPath.startsWith("/api/")) return true;
  if (String(req.headers["x-requested-with"] || "").toLowerCase() === "fetch") return true;
  if (urlPath === "/auth/status" || urlPath === "/auth/login" || urlPath === "/auth/logout") {
    return true;
  }
  const accept = String(req.headers.accept || "").toLowerCase();
  if (accept.includes("application/json") && !accept.includes("text/html")) return true;
  return false;
}

function renderOfflineHtml({ targetHost, targetPort, errCode }) {
  const safeDetail = `${targetHost}:${targetPort}${errCode ? ` (${errCode})` : ""}`
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0a0a0a" />
  <title>隧道未连接 · Agent Workbench</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #0b0c10;
      --card: #15171e;
      --border: rgba(255, 255, 255, 0.1);
      --text: #f3f4f6;
      --muted: #9ca3af;
      --accent: #3b82f6;
      --warn: #f59e0b;
      --code-bg: rgba(255, 255, 255, 0.06);
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f5f6f8;
        --card: #ffffff;
        --border: rgba(15, 23, 42, 0.1);
        --text: #111827;
        --muted: #6b7280;
        --accent: #2563eb;
        --warn: #d97706;
        --code-bg: rgba(15, 23, 42, 0.05);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: max(20px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right))
               max(20px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px 20px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.25);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 600;
      color: var(--warn);
      margin-bottom: 12px;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: var(--warn);
    }
    h1 {
      margin: 0 0 10px;
      font-size: 20px;
      line-height: 1.35;
    }
    p {
      margin: 0 0 14px;
      font-size: 14px;
      line-height: 1.6;
      color: var(--muted);
    }
    pre {
      margin: 0 0 18px;
      padding: 12px 14px;
      border-radius: 10px;
      background: var(--code-bg);
      font-size: 13px;
      overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    button {
      flex: 1;
      height: 44px;
      border: 0;
      border-radius: 10px;
      background: var(--accent);
      color: #fff;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
    }
    button:active { opacity: 0.88; }
    .meta {
      margin-top: 14px;
      font-size: 12px;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      gap: 8px;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge"><span class="dot"></span>503 · Tunnel Disconnected</div>
    <h1>办公 Mac 隧道未连接</h1>
    <p>${OFFLINE_MESSAGE}</p>
    <pre>./scripts/remote-tunnel.sh start</pre>
    <div class="actions">
      <button type="button" onclick="location.reload()">重新检查</button>
    </div>
    <div class="meta">
      <span>Upstream: ${safeDetail}</span>
      <span id="probeState">自动检测中…</span>
    </div>
  </main>
  <script>
    (function () {
      var el = document.getElementById("probeState");
      function poll() {
        fetch("/__forwarder_health", { cache: "no-store" })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d && d.tunnelConnected) {
              if (el) el.textContent = "隧道已恢复，正在刷新…";
              location.reload();
              return;
            }
            if (el) el.textContent = "等待隧道恢复…";
          })
          .catch(function () {});
      }
      setInterval(poll, 6000);
    })();
  </script>
</body>
</html>
`;
}

function sendOfflineResponse(req, res, { urlPath, targetHost, targetPort, errCode }) {
  if (res.headersSent) {
    try {
      res.end();
    } catch {}
    return;
  }
  if (wantsJsonError(req, urlPath)) {
    const payload = JSON.stringify({
      ok: false,
      error: OFFLINE_MESSAGE,
      code: "TUNNEL_OFFLINE",
      upstreamError: errCode || "ECONNREFUSED",
    });
    res.writeHead(503, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Retry-After": "5",
      "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
    return;
  }

  const html = renderOfflineHtml({ targetHost, targetPort, errCode });
  res.writeHead(503, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Retry-After": "5",
    "Content-Length": Buffer.byteLength(html),
  });
  res.end(html);
}

function buildRawUpgradeRequest(req, fwd) {
  const lines = [`${req.method || "GET"} ${req.url || "/"} HTTP/${req.httpVersion || "1.1"}`];
  const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i];
    const value = raw[i + 1] ?? "";
    const lower = String(name).toLowerCase();
    if (
      lower === "x-forwarded-for" ||
      lower === "x-forwarded-host" ||
      lower === "x-forwarded-proto" ||
      lower === "x-real-ip" ||
      (!fwd.peerIsLoopback && lower === "forwarded")
    ) {
      continue;
    }
    lines.push(`${name}: ${value}`);
  }
  if (fwd.forwardedFor) lines.push(`X-Forwarded-For: ${fwd.forwardedFor}`);
  if (fwd.clientIp) lines.push(`X-Real-Ip: ${fwd.clientIp}`);
  if (fwd.forwardedHost) lines.push(`X-Forwarded-Host: ${fwd.forwardedHost}`);
  if (fwd.forwardedProto) lines.push(`X-Forwarded-Proto: ${fwd.forwardedProto}`);
  return lines.join("\r\n") + "\r\n\r\n";
}

export function resolveTlsOptions({ tlsCert = "", tlsKey = "" } = {}) {
  const certPath = String(tlsCert || "").trim();
  const keyPath = String(tlsKey || "").trim();
  if (!certPath && !keyPath) return null;
  if (!certPath || !keyPath) {
    throw new Error(
      "Both --tls-cert (FORWARDER_TLS_CERT) and --tls-key (FORWARDER_TLS_KEY) must be provided together",
    );
  }
  const resolvedCertPath = path.resolve(certPath);
  const resolvedKeyPath = path.resolve(keyPath);
  let cert;
  let key;
  try {
    cert = fs.readFileSync(resolvedCertPath);
  } catch (err) {
    throw new Error(`Failed to read TLS certificate (${resolvedCertPath}): ${err.message}`);
  }
  try {
    key = fs.readFileSync(resolvedKeyPath);
  } catch (err) {
    throw new Error(`Failed to read TLS private key (${resolvedKeyPath}): ${err.message}`);
  }
  return { cert, key };
}

export function createForwarderServer(options = {}) {
  const listenHost = String(options.listenHost || DEFAULT_LISTEN_HOST);
  const listenPort = Number.isInteger(Number(options.listenPort))
    ? Number(options.listenPort)
    : DEFAULT_LISTEN_PORT;
  const targetHost = String(options.targetHost || DEFAULT_TARGET_HOST);
  const targetPort = Number.isInteger(Number(options.targetPort))
    ? Number(options.targetPort)
    : DEFAULT_TARGET_PORT;
  const tlsOptions = resolveTlsOptions({
    tlsCert: options.tlsCert,
    tlsKey: options.tlsKey,
  });
  const protocol = tlsOptions ? "https" : "http";
  const logger = options.logger || console;
  const startedAtMs = Date.now();

  // Disable upstream keep-alive pooling on loopback so tunnel reconnects never hit stale idle sockets.
  const agent = new http.Agent({
    keepAlive: false,
    maxSockets: 128,
  });
  const activeSockets = new Set();

  const handleRequest = async (req, res) => {
    const rawUrl = req.url || "/";
    const qIdx = rawUrl.indexOf("?");
    const urlPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;

    // Local forwarder health check (probes upstream reverse-tunnel TCP reachability)
    if (urlPath === "/__forwarder_health" && (req.method === "GET" || req.method === "HEAD")) {
      const tunnelConnected = await probeTcpTarget(targetHost, targetPort, 1200);
      const addr = server.address();
      const actualListenPort =
        addr && typeof addr === "object" && Number.isInteger(addr.port) ? addr.port : listenPort;
      const body = JSON.stringify({
        ok: true,
        tunnelConnected,
        listenHost,
        listenPort: actualListenPort,
        targetHost,
        targetPort,
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
      });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(body),
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(body);
      }
      return;
    }

    // Zero-buffered streaming / SSE hygiene
    req.setTimeout(0);
    res.setTimeout(0);
    req.socket?.setNoDelay?.(true);
    req.socket?.setKeepAlive?.(true, 15000);

    const fwd = buildForwardHeaders(req);
    const outHeaders = { ...req.headers };
    delete outHeaders["proxy-connection"];
    delete outHeaders["keep-alive"];
    if (!fwd.peerIsLoopback) {
      delete outHeaders.forwarded;
    }
    if (fwd.forwardedFor) outHeaders["x-forwarded-for"] = fwd.forwardedFor;
    else delete outHeaders["x-forwarded-for"];
    if (fwd.clientIp) outHeaders["x-real-ip"] = fwd.clientIp;
    else delete outHeaders["x-real-ip"];
    if (fwd.forwardedHost) outHeaders["x-forwarded-host"] = fwd.forwardedHost;
    else delete outHeaders["x-forwarded-host"];
    outHeaders["x-forwarded-proto"] = fwd.forwardedProto;

    let finished = false;
    let proxyResRef = null;

    const proxyReq = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        path: rawUrl,
        method: req.method,
        headers: outHeaders,
        agent,
      },
      (proxyRes) => {
        proxyResRef = proxyRes;
        const respHeaders = { ...proxyRes.headers };
        const contentType = String(respHeaders["content-type"] || "").toLowerCase();
        const isSse = contentType.includes("text/event-stream");
        if (isSse) {
          respHeaders["x-accel-buffering"] = "no";
          respHeaders["cache-control"] = respHeaders["cache-control"] || "no-cache";
        }

        res.writeHead(proxyRes.statusCode || 502, proxyRes.statusMessage, respHeaders);
        if (typeof res.flushHeaders === "function") {
          res.flushHeaders();
        }

        proxyRes.on("error", () => {
          if (!res.writableEnded) {
            try {
              res.destroy();
            } catch {}
          }
        });

        proxyRes.on("end", () => {
          finished = true;
        });

        proxyRes.pipe(res);
      },
    );

    proxyReq.setTimeout(0);
    proxyReq.on("socket", (sock) => {
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 15000);
    });

    proxyReq.on("error", (err) => {
      if (finished) return;
      finished = true;
      sendOfflineResponse(req, res, {
        urlPath,
        targetHost,
        targetPort,
        errCode: err?.code || "UPSTREAM_ERROR",
      });
    });

    // Clean bidirectional abort/close propagation (crucial for SSE cleanup)
    const cleanupUpstream = () => {
      if (finished) return;
      finished = true;
      try {
        proxyReq.destroy();
      } catch {}
      try {
        proxyResRef?.destroy?.();
      } catch {}
    };

    res.on("close", () => {
      if (!res.writableEnded) {
        cleanupUpstream();
      }
    });
    req.on("aborted", cleanupUpstream);
    req.on("error", cleanupUpstream);

    req.pipe(proxyReq);
  };

  const server = tlsOptions
    ? https.createServer(tlsOptions, handleRequest)
    : http.createServer(handleRequest);

  // Disable server-level timeouts so long-lived SSE / WebSockets never drop
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 65000;
  server.on("connection", (sock) => {
    activeSockets.add(sock);
    sock.once("close", () => activeSockets.delete(sock));
  });

  // Raw TCP WebSocket / HTTP Upgrade tunneling (supports HMR via /api/preview-proxy/)
  server.on("upgrade", (req, clientSocket, head) => {
    clientSocket.setTimeout(0);
    clientSocket.setNoDelay(true);
    clientSocket.setKeepAlive(true, 15000);

    const fwd = buildForwardHeaders(req);
    const upstreamSocket = net.createConnection({ host: targetHost, port: targetPort });
    upstreamSocket.setTimeout(0);
    upstreamSocket.setNoDelay(true);
    upstreamSocket.setKeepAlive(true, 15000);

    let connected = false;

    const closeBoth = () => {
      try {
        clientSocket.destroy();
      } catch {}
      try {
        upstreamSocket.destroy();
      } catch {}
    };

    upstreamSocket.once("connect", () => {
      connected = true;
      const rawReq = buildRawUpgradeRequest(req, fwd);
      upstreamSocket.write(rawReq);
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.on("error", () => {
      if (!connected && clientSocket.writable) {
        try {
          clientSocket.end(
            "HTTP/1.1 503 Service Unavailable\r\n" +
              "Content-Type: text/plain; charset=utf-8\r\n" +
              "Connection: close\r\n\r\n" +
              `${OFFLINE_MESSAGE}\n`,
          );
        } catch {}
      }
      closeBoth();
    });

    clientSocket.on("error", closeBoth);
    clientSocket.on("close", () => {
      try {
        upstreamSocket.destroy();
      } catch {}
    });
    upstreamSocket.on("close", () => {
      try {
        clientSocket.destroy();
      } catch {}
    });
  });

  const start = async () => {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenPort, listenHost, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    const actualPort = addr && typeof addr === "object" ? addr.port : listenPort;
    logger.log(
      `[forwarder] listening on ${protocol}://${listenHost}:${actualPort} -> ${targetHost}:${targetPort} (stateless)`,
    );
    return { listenHost, listenPort: actualPort, targetHost, targetPort };
  };

  const stop = async () => {
    agent.destroy();
    const closePromise = new Promise((resolve) => server.close(resolve));
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    for (const sock of activeSockets) {
      try {
        sock.destroy();
      } catch {}
    }
    activeSockets.clear();
    await closePromise;
  };

  return { server, start, stop };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const argv = process.argv.slice(2);
  let listenHost = process.env.FORWARDER_LISTEN_HOST || DEFAULT_LISTEN_HOST;
  let listenPort = Number(process.env.FORWARDER_LISTEN_PORT || DEFAULT_LISTEN_PORT);
  let targetHost = process.env.FORWARDER_TARGET_HOST || DEFAULT_TARGET_HOST;
  let targetPort = Number(process.env.FORWARDER_TARGET_PORT || DEFAULT_TARGET_PORT);
  let pidFile = process.env.FORWARDER_PID_FILE || "";
  let tlsCert = process.env.FORWARDER_TLS_CERT || "";
  let tlsKey = process.env.FORWARDER_TLS_KEY || "";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      console.log(`agent-workbench stateless remote forwarder

Usage:
  node remote-forwarder.mjs [options]

Options:
  --listen-host <host>   Bind host (env: FORWARDER_LISTEN_HOST, default: ${DEFAULT_LISTEN_HOST})
  --listen-port <port>   Bind port (env: FORWARDER_LISTEN_PORT, default: ${DEFAULT_LISTEN_PORT})
  --target-host <host>   Upstream tunnel host (env: FORWARDER_TARGET_HOST, default: ${DEFAULT_TARGET_HOST})
  --target-port <port>   Upstream tunnel port (env: FORWARDER_TARGET_PORT, default: ${DEFAULT_TARGET_PORT})
  --tls-cert <path>      Optional TLS certificate PEM path (env: FORWARDER_TLS_CERT)
  --tls-key <path>       Optional TLS private key PEM path (env: FORWARDER_TLS_KEY)
  --pid-file <path>      Optional PID file path (env: FORWARDER_PID_FILE)
  -h, --help             Show this help
`);
      process.exit(0);
    } else if (arg === "--listen-host" && argv[i + 1]) {
      listenHost = argv[++i];
    } else if ((arg === "--listen-port" || arg === "-p") && argv[i + 1]) {
      listenPort = Number(argv[++i]);
    } else if (arg === "--target-host" && argv[i + 1]) {
      targetHost = argv[++i];
    } else if (arg === "--target-port" && argv[i + 1]) {
      targetPort = Number(argv[++i]);
    } else if (arg === "--tls-cert") {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
        console.error("[forwarder] Missing value for --tls-cert");
        process.exit(1);
      }
      tlsCert = argv[++i];
    } else if (arg === "--tls-key") {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
        console.error("[forwarder] Missing value for --tls-key");
        process.exit(1);
      }
      tlsKey = argv[++i];
    } else if (arg === "--pid-file" && argv[i + 1]) {
      pidFile = path.resolve(argv[++i]);
    }
  }

  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    console.error(`[forwarder] Invalid --listen-port: ${listenPort}`);
    process.exit(1);
  }
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    console.error(`[forwarder] Invalid --target-port: ${targetPort}`);
    process.exit(1);
  }

  let forwarder;
  try {
    forwarder = createForwarderServer({
      listenHost,
      listenPort,
      targetHost,
      targetPort,
      tlsCert,
      tlsKey,
    });
  } catch (err) {
    console.error(`[forwarder] ${err.message}`);
    process.exit(1);
  }

  const removeOwnPidFile = () => {
    if (!pidFile) return;
    try {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {}
  };

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[forwarder] received ${signal}, shutting down...`);
    try {
      await forwarder.stop();
    } finally {
      removeOwnPidFile();
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  forwarder
    .start()
    .then(() => {
      if (pidFile) {
        fs.mkdirSync(path.dirname(pidFile), { recursive: true });
        fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
      }
    })
    .catch((err) => {
      console.error(`[forwarder] fatal: ${err.message}`);
      process.exit(1);
    });
}
