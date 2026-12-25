/**
 * On-demand lazy loader for Agent Workbench UI panel bundles.
 *
 * Mounts `window.WorkbenchLazyLoader` and supports both bundled mode
 * (`window.__WORKBENCH_LAZY_MANIFEST__`) and direct unbundled fallback mode
 * (resolves immediately when the group's globals are already present).
 */
(function initWorkbenchLazyLoader(root) {
  "use strict";

  const DEFAULT_PREFETCH_GROUPS = ["inbox", "search", "mermaid"];

  const GROUP_READY_CHECKS = {
    terminal: (w) => Boolean(w.WorkbenchTerminalTab && w.Terminal),
    mermaid: (w) => Boolean(w.WorkbenchMermaidLite),
    usage: (w) => Boolean(w.WorkbenchUsageCharts && w.WorkbenchUsagePanel),
    memory: (w) => Boolean(w.WorkbenchMemoryPanel),
    automations: (w) => Boolean(w.WorkbenchAutomationsPanel),
    extensions: (w) => Boolean(w.WorkbenchExtensionsPanel),
    hooks: (w) => Boolean(w.WorkbenchHooksPanel),
    inbox: (w) => Boolean(w.WorkbenchInboxPanel),
    search: (w) => Boolean(w.WorkbenchGlobalSearch && w.WorkbenchChatRefPicker),
    browser: (w) => Boolean(w.WorkbenchBrowserWatchUI && w.RemoteBrowserStage && w.WorkbenchLockedUse),
    voice: (w) => Boolean(w.WorkbenchVoiceInput),
    pwa: (w) => Boolean(w.WorkbenchPwaPush),
  };

  let manifest =
    root && root.__WORKBENCH_LAZY_MANIFEST__ && typeof root.__WORKBENCH_LAZY_MANIFEST__ === "object"
      ? root.__WORKBENCH_LAZY_MANIFEST__
      : {};
  const loadedGroups = new Set();
  const inflightGroups = new Map();
  const prefetchedUrls = new Set();
  const loadedUrls = new Set();

  function getDoc() {
    return root && root.document ? root.document : typeof document !== "undefined" ? document : null;
  }

  function isGroupPresentGlobally(groupName) {
    const checker = GROUP_READY_CHECKS[groupName];
    if (typeof checker !== "function") return false;
    try {
      return Boolean(checker(root));
    } catch {
      return false;
    }
  }

  function getGroupSpec(groupName) {
    if (!manifest || typeof manifest !== "object") return null;
    const spec = manifest[groupName];
    return spec && typeof spec === "object" ? spec : null;
  }

  function hasExistingTag(doc, tagName, attr, url, requiredRel = "") {
    if (!doc || typeof doc.querySelectorAll !== "function") return false;
    const els = doc.querySelectorAll(tagName);
    const wantRel = String(requiredRel || "").trim().toLowerCase();
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (wantRel) {
        const relVal = typeof el.getAttribute === "function" ? el.getAttribute("rel") : el.rel;
        const tokens = String(relVal || el.rel || "").toLowerCase().split(/\s+/).filter(Boolean);
        if (!tokens.includes(wantRel)) continue;
      }
      const val = typeof el.getAttribute === "function" ? el.getAttribute(attr) : el[attr];
      if (val === url) return true;
    }
    return false;
  }

  function removeNode(el) {
    if (!el) return;
    try {
      if (typeof el.remove === "function") el.remove();
      else if (el.parentNode && typeof el.parentNode.removeChild === "function") el.parentNode.removeChild(el);
    } catch {
      // Ignore detach failure in minimal DOM environments
    }
  }

  function loadStylesheet(url, groupName) {
    if (!url || loadedUrls.has(url)) return Promise.resolve({ type: "css", url, cached: true });
    const doc = getDoc();
    if (!doc || !doc.head || typeof doc.createElement !== "function") {
      return Promise.reject(new Error(`Document unavailable for CSS bundle: ${url}`));
    }
    if (hasExistingTag(doc, "link", "href", url, "stylesheet")) {
      loadedUrls.add(url);
      return Promise.resolve({ type: "css", url, cached: true });
    }
    return new Promise((resolve, reject) => {
      const link = doc.createElement("link");
      link.rel = "stylesheet";
      link.href = url;
      if (typeof link.setAttribute === "function") {
        link.setAttribute("data-wb-lazy-group", groupName);
      }
      const cleanup = () => {
        link.onload = null;
        link.onerror = null;
      };
      link.onload = () => {
        cleanup();
        loadedUrls.add(url);
        resolve({ type: "css", url, cached: false });
      };
      link.onerror = () => {
        cleanup();
        loadedUrls.delete(url);
        removeNode(link);
        reject(new Error(`Failed to load CSS bundle: ${url}`));
      };
      doc.head.appendChild(link);
    });
  }

  function loadScript(url, groupName) {
    if (!url || loadedUrls.has(url)) return Promise.resolve({ type: "js", url, cached: true });
    const doc = getDoc();
    if (!doc || (!doc.head && !doc.body) || typeof doc.createElement !== "function") {
      return Promise.reject(new Error(`Document unavailable for JS bundle: ${url}`));
    }
    if (hasExistingTag(doc, "script", "src", url)) {
      loadedUrls.add(url);
      return Promise.resolve({ type: "js", url, cached: true });
    }
    return new Promise((resolve, reject) => {
      const script = doc.createElement("script");
      script.src = url;
      script.async = false;
      if (typeof script.setAttribute === "function") {
        script.setAttribute("data-wb-lazy-group", groupName);
      }
      const cleanup = () => {
        script.onload = null;
        script.onerror = null;
      };
      script.onload = () => {
        cleanup();
        loadedUrls.add(url);
        resolve({ type: "js", url, cached: false });
      };
      script.onerror = () => {
        cleanup();
        loadedUrls.delete(url);
        removeNode(script);
        reject(new Error(`Failed to load JS bundle: ${url}`));
      };
      (doc.head || doc.body).appendChild(script);
    });
  }

  function appendPrefetchLink(url, asType, groupName) {
    if (!url || loadedUrls.has(url) || prefetchedUrls.has(url)) return false;
    const doc = getDoc();
    if (!doc || !doc.head || typeof doc.createElement !== "function") return false;
    prefetchedUrls.add(url);
    const link = doc.createElement("link");
    link.rel = "prefetch";
    link.as = asType;
    link.href = url;
    if (typeof link.setAttribute === "function") {
      link.setAttribute("data-wb-lazy-prefetch", groupName);
    }
    doc.head.appendChild(link);
    return true;
  }

  function ensure(groupName) {
    const name = String(groupName || "").trim();
    if (!name) return Promise.reject(new Error("WorkbenchLazyLoader.ensure requires a group name"));

    if (loadedGroups.has(name) || isGroupPresentGlobally(name)) {
      loadedGroups.add(name);
      return Promise.resolve({ group: name, loaded: true, cached: true, alreadyPresent: true });
    }

    const existing = inflightGroups.get(name);
    if (existing) return existing;

    const spec = getGroupSpec(name);
    if (!spec || (!spec.css && !spec.js)) {
      return Promise.reject(new Error(`Unknown lazy bundle group: ${name}`));
    }

    const tasks = [];
    if (spec.css) tasks.push(loadStylesheet(spec.css, name));
    if (spec.js) tasks.push(loadScript(spec.js, name));

    const promise = Promise.all(tasks)
      .then((results) => {
        loadedGroups.add(name);
        inflightGroups.delete(name);
        return { group: name, loaded: true, cached: false, results };
      })
      .catch((err) => {
        inflightGroups.delete(name);
        throw err;
      });

    inflightGroups.set(name, promise);
    return promise;
  }

  function prefetchIdle(groups = DEFAULT_PREFETCH_GROUPS, opts = {}) {
    const list = Array.isArray(groups) && groups.length > 0 ? groups : DEFAULT_PREFETCH_GROUPS;
    const nav = root && root.navigator ? root.navigator : null;
    if (nav && nav.connection && nav.connection.saveData) {
      return { scheduled: false, reason: "save_data", groups: [] };
    }
    const pending = [];
    for (let i = 0; i < list.length; i++) {
      const name = String(list[i] || "").trim();
      if (!name || loadedGroups.has(name) || inflightGroups.has(name) || isGroupPresentGlobally(name)) continue;
      if (getGroupSpec(name)) pending.push(name);
    }
    if (pending.length === 0) {
      return { scheduled: false, reason: "nothing_pending", groups: [] };
    }

    const run = () => {
      for (let i = 0; i < pending.length; i++) {
        const name = pending[i];
        if (loadedGroups.has(name) || inflightGroups.has(name) || isGroupPresentGlobally(name)) continue;
        if (opts && opts.mode === "ensure") {
          ensure(name).catch(() => {});
          continue;
        }
        const spec = getGroupSpec(name);
        if (!spec) continue;
        if (spec.css) appendPrefetchLink(spec.css, "style", name);
        if (spec.js) appendPrefetchLink(spec.js, "script", name);
      }
    };

    if (root && typeof root.requestIdleCallback === "function") {
      root.requestIdleCallback(run, { timeout: 2500 });
    } else if (typeof setTimeout === "function") {
      const timer = setTimeout(run, opts && Number.isFinite(opts.delayMs) ? opts.delayMs : 1200);
      if (timer && typeof timer.unref === "function") timer.unref();
    } else {
      run();
    }

    return { scheduled: true, groups: pending };
  }

  function isLoaded(groupName) {
    const name = String(groupName || "").trim();
    return Boolean(name && (loadedGroups.has(name) || isGroupPresentGlobally(name)));
  }

  function configure(nextManifest) {
    if (nextManifest && typeof nextManifest === "object") {
      manifest = nextManifest;
      root.__WORKBENCH_LAZY_MANIFEST__ = nextManifest;
    }
    return manifest;
  }

  function reset() {
    loadedGroups.clear();
    inflightGroups.clear();
    prefetchedUrls.clear();
    loadedUrls.clear();
    manifest =
      root && root.__WORKBENCH_LAZY_MANIFEST__ && typeof root.__WORKBENCH_LAZY_MANIFEST__ === "object"
        ? root.__WORKBENCH_LAZY_MANIFEST__
        : {};
  }

  const api = {
    DEFAULT_PREFETCH_GROUPS: DEFAULT_PREFETCH_GROUPS.slice(),
    ensure,
    prefetchIdle,
    isLoaded,
    configure,
    getManifest: () => manifest,
    reset,
  };

  if (root && typeof root === "object") {
    root.WorkbenchLazyLoader = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
