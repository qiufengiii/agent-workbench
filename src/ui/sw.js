/* ==========================================================================
   Agent Workbench — Minimal Service Worker (Web Push Only)
   Intentionally does NOT intercept fetch requests for offline caching so
   hot UI updates never serve stale assets.
   ========================================================================== */

"use strict";

function toTrimmedText(value) {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

function normalizeTargetUrl(rawUrl, chatId) {
  const candidate = toTrimmedText(rawUrl);
  if (
    candidate &&
    candidate.startsWith("/") &&
    !candidate.startsWith("//") &&
    !candidate.startsWith("/\\")
  ) {
    return candidate;
  }
  return chatId ? `/?chatId=${encodeURIComponent(chatId)}` : "/";
}

function parsePushPayload(event) {
  if (!event || !event.data) return {};
  let rawText = "";
  try {
    rawText = typeof event.data.text === "function" ? event.data.text() : "";
  } catch {
    rawText = "";
  }
  const trimmed = toTrimmedText(rawText);
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    return parsed === null || parsed === undefined ? {} : { body: String(parsed) };
  } catch {
    return { body: trimmed };
  }
}

self.addEventListener("install", () => {
  if (typeof self.skipWaiting === "function") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  if (self.clients && typeof self.clients.claim === "function") {
    event.waitUntil(self.clients.claim());
  }
});

self.addEventListener("push", (event) => {
  const payload = parsePushPayload(event);
  const nested = payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
    ? payload.data
    : {};
  const title = toTrimmedText(payload.title) || "Agent Workbench";
  const body = toTrimmedText(payload.body);
  const chatId = toTrimmedText(payload.chatId || nested.chatId);
  const itemId = toTrimmedText(payload.itemId || nested.itemId);
  const id = toTrimmedText(payload.id || nested.id);
  const url = normalizeTargetUrl(payload.url || nested.url, chatId);
  const tag = itemId || id || "workbench";

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { chatId, itemId, url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data =
    event.notification && event.notification.data && typeof event.notification.data === "object"
      ? event.notification.data
      : {};
  const chatId = toTrimmedText(data.chatId);
  const itemId = toTrimmedText(data.itemId);
  const fallbackUrl = chatId ? `/?chatId=${encodeURIComponent(chatId)}` : "/";

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const target =
        clientList.find((client) => client && client.focused) ||
        clientList.find((client) => client && client.visibilityState === "visible") ||
        clientList[0] ||
        null;

      if (target) {
        if (typeof target.focus === "function") {
          try {
            await target.focus();
          } catch {}
        }
        if (typeof target.postMessage === "function") {
          target.postMessage({
            type: "workbench_push_navigate",
            chatId,
            itemId,
          });
        }
        return;
      }

      if (self.clients && typeof self.clients.openWindow === "function") {
        await self.clients.openWindow(fallbackUrl);
      }
    })(),
  );
});
