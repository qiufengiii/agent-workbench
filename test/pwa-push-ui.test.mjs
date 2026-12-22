import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const pwaPushCode = fs.readFileSync(path.join(repoRoot, "src/ui/pwa-push.js"), "utf8");
const swCode = fs.readFileSync(path.join(repoRoot, "src/ui/sw.js"), "utf8");

async function flushAsync() {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makeClickEvent(selectorToMatch) {
  const matched = new Set(["[data-pp-section]", selectorToMatch]);
  return {
    target: {
      closest(sel) {
        return matched.has(sel) ? {} : null;
      },
    },
  };
}

function createPwaHarness({
  localEndpoint = "",
  storedSubId = "",
  registerImpl = async () => null,
  readyGetter = () => {
    throw new Error("navigator.serviceWorker.ready must NOT be accessed");
  },
  permission = "granted",
} = {}) {
  const store = new Map();
  if (storedSubId) store.set("workbench_web_push_sub_id", storedSubId);

  const mount = { innerHTML: "" };
  const toasts = [];
  let docClickHandler = null;
  let readyAccessed = false;

  const fakeWin = {
    isSecureContext: true,
    location: {
      protocol: "https:",
      hostname: "wb.example.com",
      pathname: "/",
      search: "",
      hash: "",
    },
    history: { state: null, replaceState() {} },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    matchMedia: () => ({ matches: true }),
    Notification: {
      permission,
      requestPermission: async () => permission,
    },
    PushManager: function PushManager() {},
  };

  const serviceWorker = {
    addEventListener() {},
    getRegistration: async () =>
      localEndpoint
        ? {
            pushManager: {
              getSubscription: async () => ({ endpoint: localEndpoint }),
            },
          }
        : null,
    register: registerImpl,
  };
  Object.defineProperty(serviceWorker, "ready", {
    configurable: true,
    get() {
      readyAccessed = true;
      return readyGetter();
    },
  });

  const fakeNav = {
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    maxTouchPoints: 5,
    standalone: true,
    serviceWorker,
  };

  const fakeDoc = {
    addEventListener(type, fn) {
      if (type === "click") docClickHandler = fn;
    },
    getElementById(id) {
      return id === "pwaPushSettingsMount" ? mount : null;
    },
  };

  const ctx = {
    window: fakeWin,
    navigator: fakeNav,
    document: fakeDoc,
    URL,
    URLSearchParams,
    Date,
    atob,
    Uint8Array,
    console,
    setTimeout,
    clearTimeout,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(pwaPushCode, ctx);

  return {
    mod: fakeWin.WorkbenchPwaPush,
    mount,
    toasts,
    store,
    wasReadyAccessed: () => readyAccessed,
    click: async (selector) => {
      assert.equal(typeof docClickHandler, "function", "click listener should be bound");
      docClickHandler(makeClickEvent(selector));
      await flushAsync();
    },
  };
}

function createSwHarness() {
  const listeners = {};
  const shown = [];
  const waits = [];
  let skipped = false;
  let claimed = false;

  const ctx = {
    URL,
    encodeURIComponent,
    console,
    self: {
      skipWaiting() {
        skipped = true;
      },
      addEventListener(type, fn) {
        (listeners[type] ||= []).push(fn);
      },
      registration: {
        showNotification: async (title, opts) => {
          shown.push({ title, opts });
        },
      },
      clients: {
        claim: async () => {
          claimed = true;
        },
        matchAll: async () => [],
        openWindow: async () => {},
      },
    },
  };
  vm.runInNewContext(swCode, ctx);

  return {
    ctx,
    listeners,
    shown,
    wasSkipped: () => skipped,
    wasClaimed: () => claimed,
    dispatch: async (type, event) => {
      const ev = { ...event, waitUntil: (p) => waits.push(p) };
      for (const fn of listeners[type] || []) {
        fn(ev);
      }
      await Promise.all(waits.splice(0));
    },
  };
}

test("subscribeCurrentDevice throws and resets button without touching serviceWorker.ready when SW registration fails", async () => {
  const harness = createPwaHarness({
    registerImpl: async () => {
      throw new Error("SSL certificate untrusted");
    },
  });

  harness.mod.init({
    mountEl: harness.mount,
    api: async (url) => {
      if (url === "/api/push/config") {
        return {
          supported: true,
          vapidPublicKey: "BTestPublicKey",
          subscriptionCount: 0,
          subscriptions: [],
        };
      }
      throw new Error(`unexpected request: ${url}`);
    },
    showToast: (msg, isError) => harness.toasts.push({ msg, isError }),
  });

  await harness.mod.refresh();
  await harness.click("[data-pp-subscribe]");

  assert.equal(harness.wasReadyAccessed(), false, "must never fall back to navigator.serviceWorker.ready");
  assert.match(harness.mount.innerHTML, /SSL certificate untrusted/);
  assert.match(harness.mount.innerHTML, />开启本机推送<\/button>/, "button must reset from 开启中... to 开启本机推送");
  assert.doesNotMatch(harness.mount.innerHTML, /开启中\.\.\./);
  assert.deepEqual(harness.toasts, [{ msg: "SSL certificate untrusted", isError: true }]);
});

test("subscribeCurrentDevice falls back to HTTPS guidance error message when registerServiceWorker returns null", async () => {
  const harness = createPwaHarness({
    registerImpl: async () => null,
  });

  harness.mod.init({
    mountEl: harness.mount,
    api: async () => ({
      supported: true,
      vapidPublicKey: "BTestPublicKey",
      subscriptionCount: 0,
      subscriptions: [],
    }),
  });

  await harness.mod.refresh();
  await harness.click("[data-pp-subscribe]");

  assert.equal(harness.wasReadyAccessed(), false);
  assert.match(harness.mount.innerHTML, /Service Worker 注册失败，请确认使用受信任的 HTTPS 连接/);
  assert.match(harness.mount.innerHTML, />开启本机推送<\/button>/);
});

test("sendTestPush sends {} when local currentEndpoint is not registered on server, and sends { endpoint } when registered", async () => {
  const unregisteredCalls = [];
  const unregistered = createPwaHarness({
    localEndpoint: "https://web.push.apple.com/local-unregistered",
    storedSubId: "",
  });

  unregistered.mod.init({
    mountEl: unregistered.mount,
    api: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      unregisteredCalls.push({ url, body });
      if (url === "/api/push/config") {
        return {
          supported: true,
          vapidPublicKey: "BTestPublicKey",
          subscriptionCount: 1,
          subscriptions: [
            {
              id: "sub_other",
              deviceLabel: "iPad · PWA",
              endpointHost: "web.push.apple.com",
              lastSentAt: null,
            },
          ],
        };
      }
      if (url === "/api/push/test") {
        return { ok: true, total: 1, sent: 1, failed: 0, removed: 0 };
      }
      throw new Error(`unexpected request: ${url}`);
    },
    showToast: (msg, isError) => unregistered.toasts.push({ msg, isError }),
  });

  await unregistered.mod.refresh();
  await unregistered.click("[data-pp-test]");

  const firstTestCall = unregisteredCalls.find((c) => c.url === "/api/push/test");
  assert.deepEqual(firstTestCall.body, {});
  assert.match(unregistered.mount.innerHTML, /已发送测试推送（1 台设备）/);

  const registeredCalls = [];
  const registered = createPwaHarness({
    localEndpoint: "https://web.push.apple.com/local-registered",
    storedSubId: "sub_self",
  });

  registered.mod.init({
    mountEl: registered.mount,
    api: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      registeredCalls.push({ url, body });
      if (url === "/api/push/config") {
        return {
          supported: true,
          vapidPublicKey: "BTestPublicKey",
          subscriptionCount: 1,
          subscriptions: [
            {
              id: "sub_self",
              deviceLabel: "iPhone · PWA",
              endpointHost: "web.push.apple.com",
              lastSentAt: null,
            },
          ],
        };
      }
      if (url === "/api/push/test") {
        return { ok: true, total: 1, sent: 1, failed: 0, removed: 0 };
      }
      throw new Error(`unexpected request: ${url}`);
    },
  });

  await registered.mod.refresh();
  await registered.click("[data-pp-test]");

  const secondTestCall = registeredCalls.find((c) => c.url === "/api/push/test");
  assert.deepEqual(secondTestCall.body, { endpoint: "https://web.push.apple.com/local-registered" });
});

test("sendTestPush surfaces accurate messages for total === 0 and removed > 0 even after refresh", async () => {
  const zeroTotal = createPwaHarness();
  zeroTotal.mod.init({
    mountEl: zeroTotal.mount,
    api: async (url) => {
      if (url === "/api/push/config") {
        return {
          supported: true,
          vapidPublicKey: "BTestPublicKey",
          subscriptionCount: 1,
          subscriptions: [{ id: "sub_1", deviceLabel: "iPhone · PWA", endpointHost: "web.push.apple.com" }],
        };
      }
      return { ok: true, total: 0, sent: 0, failed: 0, removed: 0 };
    },
    showToast: (msg, isError) => zeroTotal.toasts.push({ msg, isError }),
  });

  await zeroTotal.mod.refresh();
  await zeroTotal.click("[data-pp-test]");
  assert.match(zeroTotal.mount.innerHTML, /未匹配到已订阅设备，请先开启本机推送/);
  assert.deepEqual(zeroTotal.toasts, [{ msg: "未匹配到已订阅设备，请先开启本机推送", isError: true }]);

  const cleaned = createPwaHarness();
  cleaned.mod.init({
    mountEl: cleaned.mount,
    api: async (url) => {
      if (url === "/api/push/config") {
        return {
          supported: true,
          vapidPublicKey: "BTestPublicKey",
          subscriptionCount: 2,
          subscriptions: [{ id: "sub_1", deviceLabel: "iPhone · PWA", endpointHost: "web.push.apple.com" }],
        };
      }
      return { ok: true, total: 2, sent: 0, failed: 0, removed: 2 };
    },
    showToast: (msg, isError) => cleaned.toasts.push({ msg, isError }),
  });

  await cleaned.mod.refresh();
  await cleaned.click("[data-pp-test]");
  assert.match(cleaned.mount.innerHTML, /已自动清理 2 个失效订阅，请重新开启本机推送/);
  assert.deepEqual(cleaned.toasts, [{ msg: "已自动清理 2 个失效订阅，请重新开启本机推送", isError: true }]);
});

test("config load failure shows error bar without misleading '服务端尚未启用 Web Push' guidance", async () => {
  const harness = createPwaHarness();
  let shouldFail = true;

  harness.mod.init({
    mountEl: harness.mount,
    api: async () => {
      if (shouldFail) throw new Error("HTTP 502 Bad Gateway");
      return { supported: true, vapidPublicKey: "", subscriptions: [] };
    },
  });

  await harness.mod.refresh();
  assert.match(harness.mount.innerHTML, /HTTP 502 Bad Gateway/);
  assert.doesNotMatch(harness.mount.innerHTML, /服务端尚未启用 Web Push/);
  assert.doesNotMatch(harness.mount.innerHTML, /服务端未启用/);
  assert.match(harness.mount.innerHTML, /读取失败/);

  shouldFail = false;
  await harness.mod.refresh();
  assert.match(harness.mount.innerHTML, /服务端尚未启用 Web Push/);
});

test("sw.js normalizeTargetUrl rejects '//' and '/\\' URLs and never registers a fetch handler", async () => {
  const sw = createSwHarness();
  assert.equal(sw.listeners.fetch, undefined, "sw.js must not intercept fetch");

  sw.listeners.install[0]({});
  assert.equal(sw.wasSkipped(), true);
  await sw.dispatch("activate", {});
  assert.equal(sw.wasClaimed(), true);

  assert.equal(sw.ctx.normalizeTargetUrl("//evil.example/phish", "chat_1"), "/?chatId=chat_1");
  assert.equal(sw.ctx.normalizeTargetUrl("/\\evil.example/phish", "chat_2"), "/?chatId=chat_2");
  assert.equal(sw.ctx.normalizeTargetUrl("/\\evil.example/phish", ""), "/");
  assert.equal(sw.ctx.normalizeTargetUrl("/?chatId=safe&view=inbox", "chat_3"), "/?chatId=safe&view=inbox");

  await sw.dispatch("push", {
    data: {
      text: () =>
        JSON.stringify({
          title: "测试通知",
          body: "安全路径校验",
          chatId: "chat_9",
          itemId: "item_9",
          url: "/\\evil.example/redirect",
        }),
    },
  });
  await sw.dispatch("push", {
    data: {
      text: () =>
        JSON.stringify({
          title: "测试通知2",
          body: "双斜杠校验",
          chatId: "",
          itemId: "item_10",
          url: "//evil.example/redirect",
        }),
    },
  });

  assert.equal(sw.shown.length, 2);
  assert.equal(sw.shown[0].opts.data.url, "/?chatId=chat_9");
  assert.equal(sw.shown[1].opts.data.url, "/");
});
