/**
 * Zero-build native ESM O(N) keyed DOM reconciler and minimal-write helpers.
 *
 * Designed for sidebar conversation lists, member bars, and timeline items so
 * existing nodes only update changed text/class/dataset properties without
 * tearing down DOM trees, losing focus, or causing GC churn.
 */

const NODE_KEY_MAP = new WeakMap();

function isElementLike(node) {
  if (!node || typeof node !== "object") return false;
  if (typeof node.nodeType === "number") return node.nodeType === 1;
  return typeof node.getAttribute === "function" || typeof node.setAttribute === "function";
}

function readNodeKey(node, keyAttr) {
  if (!node) return null;
  if (typeof node.getAttribute === "function") {
    const attrVal = node.getAttribute(keyAttr);
    if (attrVal !== null && attrVal !== undefined && attrVal !== "") {
      return String(attrVal);
    }
  }
  if (NODE_KEY_MAP.has(node)) {
    return NODE_KEY_MAP.get(node);
  }
  return null;
}

function writeNodeKey(node, key, keyAttr) {
  NODE_KEY_MAP.set(node, key);
  if (typeof node.setAttribute === "function") {
    const cur = typeof node.getAttribute === "function" ? node.getAttribute(keyAttr) : null;
    if (cur !== key) {
      node.setAttribute(keyAttr, key);
    }
  }
}

/**
 * Longest Increasing Subsequence over non-negative entries in `oldPositions`.
 * Returns a Set of indices in `oldPositions` whose DOM nodes can stay stationary.
 */
function computeStableIndices(oldPositions) {
  const n = oldPositions.length;
  const tailIndices = [];
  const prevIndex = new Int32Array(n).fill(-1);

  for (let i = 0; i < n; i++) {
    const val = oldPositions[i];
    if (val < 0) continue;

    let lo = 0;
    let hi = tailIndices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (oldPositions[tailIndices[mid]] < val) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    if (lo > 0) {
      prevIndex[i] = tailIndices[lo - 1];
    }
    tailIndices[lo] = i;
  }

  const stable = new Set();
  if (tailIndices.length === 0) return stable;
  let k = tailIndices[tailIndices.length - 1];
  while (k !== -1) {
    stable.add(k);
    k = prevIndex[k];
  }
  return stable;
}

/**
 * Minimal-write DOM helpers (no-op when property already matches).
 */
export function setTextIfChanged(node, text) {
  if (!node) return false;
  const next = text === undefined || text === null ? "" : String(text);
  if (node.textContent === next) return false;
  node.textContent = next;
  return true;
}

export function setAttrIfChanged(node, name, value) {
  if (!node || typeof node.setAttribute !== "function") return false;
  if (value === undefined || value === null || value === false) {
    const hasAttr =
      typeof node.hasAttribute === "function"
        ? node.hasAttribute(name)
        : typeof node.getAttribute === "function" && node.getAttribute(name) !== null;
    if (!hasAttr) return false;
    if (typeof node.removeAttribute === "function") {
      node.removeAttribute(name);
      return true;
    }
    return false;
  }
  const next = value === true ? "" : String(value);
  const prev = typeof node.getAttribute === "function" ? node.getAttribute(name) : null;
  if (prev === next) return false;
  node.setAttribute(name, next);
  return true;
}

export function setClassIfChanged(node, className) {
  if (!node) return false;
  const next = String(className || "");
  if (node.className === next) return false;
  node.className = next;
  return true;
}

export function toggleClassIfChanged(node, className, force) {
  if (!node || !className) return false;
  const want = Boolean(force);
  if (node.classList && typeof node.classList.contains === "function") {
    const has = node.classList.contains(className);
    if (has === want) return false;
    if (want) node.classList.add(className);
    else node.classList.remove(className);
    return true;
  }
  const current = String(node.className || "").split(/\s+/).filter(Boolean);
  const idx = current.indexOf(className);
  if (want && idx >= 0) return false;
  if (!want && idx < 0) return false;
  if (want) current.push(className);
  else current.splice(idx, 1);
  node.className = current.join(" ");
  return true;
}

export function setDatasetIfChanged(node, key, value) {
  if (!node || !key) return false;
  if (node.dataset && typeof node.dataset === "object") {
    if (value === undefined || value === null) {
      if (!(key in node.dataset)) return false;
      delete node.dataset[key];
      return true;
    }
    const next = String(value);
    if (node.dataset[key] === next) return false;
    node.dataset[key] = next;
    return true;
  }
  const attrName = `data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
  return setAttrIfChanged(node, attrName, value);
}

export function setStyleIfChanged(node, prop, value) {
  if (!node || !node.style || !prop) return false;
  const next = value === undefined || value === null ? "" : String(value);
  if (node.style[prop] === next) return false;
  node.style[prop] = next;
  return true;
}

/**
 * O(N) keyed DOM list reconciler (fast-path O(N) when relative order is preserved,
 * LIS minimal-move fallback on arbitrary reorder so unchanged items never lose focus).
 *
 * @template T
 * @param {HTMLElement} container
 * @param {Array<T>} items
 * @param {{
 *   getKey: (item: T, index: number) => string|number,
 *   createNode: (item: T, index: number) => HTMLElement,
 *   updateNode?: (node: HTMLElement, item: T, index: number) => boolean|void,
 *   removeNode?: (node: HTMLElement, key: string) => void,
 *   keyAttr?: string,
 * }} options
 * @returns {{ created: number, updated: number, moved: number, removed: number }}
 */
export function patchKeyedList(container, items, options = {}) {
  const stats = { created: 0, updated: 0, moved: 0, removed: 0 };
  if (!container) return stats;

  const {
    getKey,
    createNode,
    updateNode = null,
    removeNode = null,
    keyAttr = "data-patch-key",
  } = options;

  if (typeof getKey !== "function" || typeof createNode !== "function") {
    throw new Error("patchKeyedList requires getKey and createNode functions");
  }

  const list = Array.isArray(items) ? items : [];

  // 1. Deduplicate incoming items by key (preserving first occurrence)
  const uniqueItems = [];
  const uniqueKeys = [];
  const nextKeySet = new Set();
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const key = String(getKey(item, i));
    if (nextKeySet.has(key)) continue;
    nextKeySet.add(key);
    uniqueItems.push(item);
    uniqueKeys.push(key);
  }

  // 2. Snapshot existing keyed children in DOM order
  const rawChildren = Array.from(container.children || container.childNodes || []);
  /** @type {Map<string, HTMLElement>} */
  const existingMap = new Map();
  /** @type {Array<{ key: string, node: HTMLElement }>} */
  const existingEntries = [];
  for (let i = 0; i < rawChildren.length; i++) {
    const child = rawChildren[i];
    if (!isElementLike(child)) continue;
    const key = readNodeKey(child, keyAttr);
    if (key === null) continue;
    if (existingMap.has(key)) {
      // Clean up duplicate stale keyed DOM node if present
      if (typeof removeNode === "function") removeNode(child, key);
      if (child.parentNode === container && typeof container.removeChild === "function") {
        container.removeChild(child);
      } else if (typeof child.remove === "function") {
        child.remove();
      }
      stats.removed++;
      continue;
    }
    existingMap.set(key, child);
    existingEntries.push({ key, node: child });
  }

  // 3. Remove keyed nodes that no longer exist in `items`
  /** @type {Map<string, number>} */
  const keptOldPos = new Map();
  let keptCounter = 0;
  for (let i = 0; i < existingEntries.length; i++) {
    const { key, node } = existingEntries[i];
    if (!nextKeySet.has(key)) {
      if (typeof removeNode === "function") removeNode(node, key);
      if (node.parentNode === container && typeof container.removeChild === "function") {
        container.removeChild(node);
      } else if (typeof node.remove === "function") {
        node.remove();
      }
      existingMap.delete(key);
      stats.removed++;
    } else {
      keptOldPos.set(key, keptCounter++);
    }
  }

  const nextLen = uniqueItems.length;
  if (nextLen === 0) {
    return stats;
  }

  // 4. Create new nodes & update existing nodes in place; detect whether relative order changed
  const desiredNodes = new Array(nextLen);
  const oldPositions = new Int32Array(nextLen);
  let maxOldPos = -1;
  let needsReorder = false;

  for (let i = 0; i < nextLen; i++) {
    const key = uniqueKeys[i];
    const item = uniqueItems[i];
    const existing = existingMap.get(key);
    if (existing) {
      const oldPos = keptOldPos.get(key);
      oldPositions[i] = oldPos;
      if (oldPos < maxOldPos) {
        needsReorder = true;
      } else {
        maxOldPos = oldPos;
      }
      if (typeof updateNode === "function") {
        const res = updateNode(existing, item, i);
        if (res !== false) stats.updated++;
      }
      desiredNodes[i] = existing;
    } else {
      const created = createNode(item, i);
      writeNodeKey(created, key, keyAttr);
      oldPositions[i] = -1;
      stats.created++;
      desiredNodes[i] = created;
    }
  }

  // 5. Minimal-move DOM placement walking backwards with anchor pointer
  const stableIndices = needsReorder ? computeStableIndices(oldPositions) : null;
  let anchor = null;

  for (let i = nextLen - 1; i >= 0; i--) {
    const node = desiredNodes[i];
    const isNew = oldPositions[i] === -1;

    if (isNew) {
      container.insertBefore(node, anchor);
    } else if (needsReorder && !stableIndices.has(i)) {
      container.insertBefore(node, anchor);
      stats.moved++;
    }

    anchor = node;
  }

  return stats;
}

if (typeof window !== "undefined") {
  const ns = (window.WorkbenchModules = window.WorkbenchModules || {});
  const exportsObj = {
    patchKeyedList,
    setTextIfChanged,
    setAttrIfChanged,
    setClassIfChanged,
    toggleClassIfChanged,
    setDatasetIfChanged,
    setStyleIfChanged,
  };
  Object.assign(ns, exportsObj);
  ns.domPatcher = exportsObj;
}
