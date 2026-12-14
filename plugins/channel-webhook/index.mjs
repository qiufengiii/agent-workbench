import crypto from "node:crypto";

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export const WEBHOOK_INBOUND_PATH = "/api/plugins/channel-webhook/inbound";

function clampInt(raw, fallback, min, max) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function normalizeHeadersMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    const k = String(key || "").trim();
    if (!k || val === undefined || val === null) continue;
    out[k] = String(val);
  }
  return out;
}

export function normalizeWebhookChannelConfig(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: Boolean(src.enabled),
    secret: String(src.secret || "").trim(),
    outboundUrl: String(src.outboundUrl || "").trim(),
    outboundHeaders: normalizeHeadersMap(src.outboundHeaders),
    timeoutMs: clampInt(src.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    maxBodyBytes: clampInt(src.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, 1024, 10 * 1024 * 1024),
  };
}

function timingSafeCompare(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyWebhookSecret(req, rawBody, secret) {
  if (!secret) return true;
  const headers = req?.headers || {};

  const authHeader = String(headers.authorization || headers.Authorization || "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (timingSafeCompare(token, secret)) return true;
  }

  const directHeader = String(headers["x-webhook-secret"] || headers["X-Webhook-Secret"] || "").trim();
  if (directHeader && timingSafeCompare(directHeader, secret)) return true;

  const sigHeader = String(headers["x-hub-signature-256"] || headers["X-Hub-Signature-256"] || "").trim();
  if (sigHeader.startsWith("sha256=")) {
    const expected = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
    if (timingSafeCompare(sigHeader, expected)) return true;
  }

  return false;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readRequestBody(req, maxBytes) {
  if (typeof req?.rawBody === "string") {
    if (Buffer.byteLength(req.rawBody, "utf8") > maxBytes) {
      const err = new Error("Payload too large");
      err.statusCode = 413;
      throw err;
    }
    return req.rawBody;
  }
  if (req?.body && typeof req.body === "object") {
    const serialized = JSON.stringify(req.body);
    if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
      const err = new Error("Payload too large");
      err.statusCode = 413;
      throw err;
    }
    return serialized;
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        const err = new Error("Payload too large");
        err.statusCode = 413;
        fail(err);
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => fail(err));
  });
}

function normalizeInboundPayload(payload = {}) {
  const src = payload && typeof payload === "object" ? payload : {};
  const text = String(src.text ?? src.message ?? src.content ?? "").trim();
  const sessionId = String(src.sessionId || src.channelId || src.threadId || "webhook:default").trim();
  const senderId = String(src.senderId || src.userId || "webhook-user").trim();
  const senderName = String(src.senderName || src.userName || senderId).trim();
  const messageId = String(src.messageId || src.id || `wh_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`).trim();
  const timestamp = Number.isFinite(Number(src.timestamp)) ? Number(src.timestamp) : Date.now();
  const metadata = src.metadata && typeof src.metadata === "object" ? { ...src.metadata } : {};

  return {
    channel: "webhook",
    sessionId,
    senderId,
    senderName,
    messageId,
    text,
    timestamp,
    metadata,
    raw: src,
  };
}

export function createWebhookChannelAdapter(ctx = {}) {
  let config = normalizeWebhookChannelConfig(ctx?.config?.webhookChannel || ctx?.channelConfig || {});
  let running = false;
  let inboundCount = 0;
  let outboundCount = 0;
  let lastInboundAt = 0;
  let lastOutboundAt = 0;

  const fetchImpl = typeof ctx?.fetch === "function" ? ctx.fetch : globalThis.fetch;

  return {
    id: "webhook",
    name: "Generic Webhook",

    isRunning() {
      return running;
    },

    updateConfig(nextRaw) {
      config = normalizeWebhookChannelConfig(nextRaw);
    },

    async start() {
      running = true;
      return this.getStatus();
    },

    async stop() {
      running = false;
      return this.getStatus();
    },

    getStatus() {
      return {
        id: "webhook",
        running,
        enabled: config.enabled,
        hasSecret: Boolean(config.secret),
        hasOutboundUrl: Boolean(config.outboundUrl),
        inboundCount,
        outboundCount,
        lastInboundAt,
        lastOutboundAt,
      };
    },

    async ingestMessage(payload) {
      const normalized = normalizeInboundPayload(payload);
      if (!normalized.text) {
        throw new Error("Inbound webhook message requires non-empty text");
      }
      inboundCount += 1;
      lastInboundAt = Date.now();
      if (typeof ctx?.onMessage === "function") {
        await ctx.onMessage(normalized);
      }
      return normalized;
    },

    async sendMessage({ sessionId = "webhook:default", text = "", replyToMessageId = "", metadata = {} } = {}) {
      const cleanText = String(text || "").trim();
      if (!cleanText) {
        return { ok: false, error: "Message text is required" };
      }
      if (!config.outboundUrl) {
        return { ok: false, error: "Webhook outboundUrl is not configured" };
      }
      if (typeof fetchImpl !== "function") {
        return { ok: false, error: "Fetch API is not available in current runtime" };
      }

      const payload = {
        channel: "webhook",
        sessionId: String(sessionId || "webhook:default"),
        text: cleanText,
        ...(replyToMessageId ? { replyToMessageId: String(replyToMessageId) } : {}),
        metadata: metadata && typeof metadata === "object" ? metadata : {},
        timestamp: Date.now(),
      };
      const bodyStr = JSON.stringify(payload);
      const headers = {
        "Content-Type": "application/json; charset=utf-8",
        ...config.outboundHeaders,
      };
      if (config.secret) {
        headers["X-Hub-Signature-256"] = `sha256=${crypto.createHmac("sha256", config.secret).update(bodyStr).digest("hex")}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs);
      timer.unref?.();

      try {
        const resp = await fetchImpl(config.outboundUrl, {
          method: "POST",
          headers,
          body: bodyStr,
          signal: controller.signal,
        });
        outboundCount += 1;
        lastOutboundAt = Date.now();
        const respText = typeof resp.text === "function" ? await resp.text() : "";
        return {
          ok: Boolean(resp.ok),
          status: resp.status,
          body: respText.slice(0, 1000),
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || String(err),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function register(api) {
  let activeAdapter = null;

  api.registerConfigNormalizer("webhookChannel", (raw) => normalizeWebhookChannelConfig(raw));

  api.registerChannel({
    id: "webhook",
    name: "Generic Webhook",
    configKey: "webhookChannel",
    isEnabled(config) {
      return Boolean(config?.webhookChannel?.enabled);
    },
    normalizeConfig(raw) {
      return normalizeWebhookChannelConfig(raw);
    },
    createAdapter(ctx) {
      activeAdapter = createWebhookChannelAdapter(ctx);
      return activeAdapter;
    },
  });

  api.registerRoute({
    id: "channel-webhook-inbound",
    method: "POST",
    path: WEBHOOK_INBOUND_PATH,
    async handler(req, res, ctx) {
      const rootConfig = typeof ctx?.getConfig === "function" ? ctx.getConfig() : ctx?.config || {};
      const channelCfg = normalizeWebhookChannelConfig(rootConfig?.webhookChannel || {});

      if (!channelCfg.enabled) {
        sendJson(res, 403, { ok: false, error: "Webhook channel is disabled" });
        return true;
      }

      let rawBody = "";
      try {
        rawBody = await readRequestBody(req, channelCfg.maxBodyBytes);
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Failed to read request body" });
        return true;
      }

      if (!verifyWebhookSecret(req, rawBody, channelCfg.secret)) {
        sendJson(res, 401, { ok: false, error: "Invalid webhook secret or signature" });
        return true;
      }

      let parsedBody;
      try {
        parsedBody = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        sendJson(res, 400, { ok: false, error: "Request body must be valid JSON" });
        return true;
      }

      const normalized = normalizeInboundPayload(parsedBody);
      if (!normalized.text) {
        sendJson(res, 400, { ok: false, error: "Field 'text' (or 'message'/'content') is required" });
        return true;
      }

      try {
        if (typeof ctx?.onInboundMessage === "function") {
          await ctx.onInboundMessage(normalized);
        } else if (activeAdapter) {
          await activeAdapter.ingestMessage(parsedBody);
        }
      } catch (err) {
        api.log("error", `Failed to dispatch inbound webhook message: ${err?.message || err}`);
        sendJson(res, 500, { ok: false, error: "Failed to process inbound webhook message" });
        return true;
      }

      sendJson(res, 200, {
        ok: true,
        accepted: true,
        channel: "webhook",
        messageId: normalized.messageId,
        sessionId: normalized.sessionId,
      });
      return true;
    },
  });

  return {
    async dispose() {
      if (activeAdapter && typeof activeAdapter.stop === "function") {
        await activeAdapter.stop();
      }
      activeAdapter = null;
    },
  };
}
