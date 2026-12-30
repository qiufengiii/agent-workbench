/**
 * Incremental O(delta) streaming Markdown block engine
 * (ESM + window.WorkbenchModules.streamMarkdownEngine).
 * Tracks `committedEndOffset` + `committedPrefix` so normal append frames only scan
 * `fullText.slice(committedEndOffset)` and never reparse committed blocks or pollute `_mdLru`.
 */

const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const BLANK_LINE_RE = /^[ \t]*$/;

function measureIndent(ws) {
  let col = 0;
  for (let i = 0; i < ws.length; i += 1) col += ws[i] === "\t" ? 4 - (col % 4) : 1;
  return col;
}

function parseFenceOpen(line) {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const marker = m[2];
  const info = m[3] || "";
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0], length: marker.length, indent: measureIndent(m[1]) };
}

function isFenceClose(line, fence) {
  if (!fence) return false;
  let i = 0, col = 0, run = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) { col += line[i] === "\t" ? 4 - (col % 4) : 1; i += 1; }
  if (col > fence.indent + 3) return false;
  while (i < line.length && line[i] === fence.char) { run += 1; i += 1; }
  if (run < fence.length) return false;
  while (i < line.length) { if (line[i] !== " " && line[i] !== "\t") return false; i += 1; }
  return true;
}

/**
 * Scan normalized Markdown text from `baseOffset` without calling `split("\n")`.
 * Returns `{ blocks: [{ text, nextBlockStart, needsFence }], endFence }`.
 */
function scanMarkdownBlocksWithOffsets(slice, baseOffset = 0, initialFence = null) {
  const len = slice.length;
  const blocks = [];
  let activeFence = initialFence;
  let blockStart = -1;
  let blockEnd = -1;

  const flush = (nextBlockStart, needsFence = false) => {
    if (blockStart < 0) return;
    if (blockEnd > blockStart) {
      blocks.push({
        text: slice.slice(blockStart, blockEnd),
        nextBlockStart: baseOffset + nextBlockStart,
        needsFence,
      });
    }
    blockStart = -1;
    blockEnd = -1;
  };

  let pos = 0;
  while (pos < len) {
    const nl = slice.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const nextPos = nl === -1 ? len : nl + 1;
    const line = slice.slice(pos, lineEnd);

    if (activeFence) {
      if (blockStart < 0) blockStart = pos;
      blockEnd = lineEnd;
      if (isFenceClose(line, activeFence)) {
        const wasAttached = activeFence.attached;
        activeFence = null;
        if (!wasAttached) flush(nextPos, false);
      }
      pos = nextPos;
      continue;
    }

    if (BLANK_LINE_RE.test(line)) {
      if (blockStart >= 0) flush(nextPos, false);
      else if (blocks.length > 0 && !blocks[blocks.length - 1].needsFence) {
        blocks[blocks.length - 1].nextBlockStart = baseOffset + nextPos;
      }
      pos = nextPos;
      continue;
    }

    const fenceOpen = parseFenceOpen(line);
    if (fenceOpen) {
      const attached = blockStart >= 0 && fenceOpen.indent > 0;
      if (!attached) {
        if (blockStart >= 0) flush(pos, true);
        blockStart = pos;
      }
      activeFence = attached ? { ...fenceOpen, attached: true } : fenceOpen;
      blockEnd = lineEnd;
      pos = nextPos;
      continue;
    }

    if (blockStart < 0) blockStart = pos;
    blockEnd = lineEnd;
    pos = nextPos;
  }

  flush(len, false);
  return { blocks, endFence: activeFence };
}

/**
 * Split streaming Markdown text into `[...committedBlocks, activeTailBlock]`.
 * Blank lines separate blocks outside fences; backtick/tilde fences preserve internal
 * blank lines, and unclosed fences remain intact as the single tail block.
 */
export function splitMarkdownBlocks(text) {
  const raw = typeof text === "string" ? text : String(text ?? "");
  if (!raw) return [];
  const normalized = raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw;
  if (!normalized) return [];
  const { blocks } = scanMarkdownBlocksWithOffsets(normalized, 0, null);
  return blocks.map((b) => b.text);
}

function resolveDoc(container, explicitDoc) {
  if (explicitDoc?.createElement) return explicitDoc;
  if (container?.ownerDocument?.createElement) return container.ownerDocument;
  return typeof globalThis.document?.createElement === "function" ? globalThis.document : null;
}

function setNodeAttr(node, name, value) {
  if (!node || typeof node.setAttribute !== "function") return;
  if (value === null || value === undefined) node.removeAttribute?.(name);
  else node.setAttribute(name, String(value));
}

function removeNode(node) {
  if (!node) return;
  if (typeof node.remove === "function") node.remove();
  else node.parentNode?.removeChild?.(node);
}

function createBlockNode(doc, className) {
  if (!doc) return null;
  const el = doc.createElement("div");
  el.className = className;
  return el;
}

function firstLineStartsFence(text, startOffset) {
  const nl = text.indexOf("\n", startOffset);
  const firstLine = text.slice(startOffset, nl === -1 ? text.length : nl);
  return parseFenceOpen(firstLine) !== null;
}

export class IncrementalStreamMarkdownRenderer {
  constructor({ renderBlockHtml, container = null, document: explicitDoc = null } = {}) {
    if (typeof renderBlockHtml !== "function") {
      throw new TypeError("IncrementalStreamMarkdownRenderer requires a renderBlockHtml function");
    }
    this.renderBlockHtml = renderBlockHtml;
    this.container = container || null;
    this._doc = resolveDoc(this.container, explicitDoc);
    this._committedBlocks = [];
    this._committedNodes = [];
    this._committedHtml = [];
    this._committedEndOffset = 0;
    this._committedPrefix = "";
    this._boundaryNeedsFence = false;
    this._tailNode = null;
    this._tailText = "";
    this._tailHtml = "";
    this._hasTail = false;
    this._lastText = "";
    this._lastHasCr = false;
    this._finalized = false;
    this._reparsedBlocks = 0;
    this._fullRebuilds = 0;
  }

  _ensureContainerIntegrity() {
    if (!this.container) return;
    if (this._committedNodes.length > 0) {
      const first = this._committedNodes[0];
      if (first && first.parentNode !== this.container) {
        this._clearInternalState();
        this._fullRebuilds += 1;
      }
    }
    if (this._tailNode && this._tailNode.parentNode && this._tailNode.parentNode !== this.container) {
      this._tailNode = null;
      this._tailText = "";
      this._tailHtml = "";
      this._hasTail = false;
    }
  }

  _clearInternalState() {
    this._committedBlocks = [];
    this._committedNodes = [];
    this._committedHtml = [];
    this._committedEndOffset = 0;
    this._committedPrefix = "";
    this._boundaryNeedsFence = false;
    this._tailNode = null;
    this._tailText = "";
    this._tailHtml = "";
    this._hasTail = false;
    this._lastText = "";
    this._lastHasCr = false;
    this._finalized = false;
  }

  _dropTailNode() {
    if (this._tailNode) { removeNode(this._tailNode); this._tailNode = null; }
    this._tailText = "";
    this._tailHtml = "";
    this._hasTail = false;
  }

  _truncateCommittedFrom(startIndex) {
    for (let i = this._committedNodes.length - 1; i >= startIndex; i--) {
      removeNode(this._committedNodes[i]);
    }
    this._committedBlocks.length = startIndex;
    this._committedNodes.length = startIndex;
    this._committedHtml.length = startIndex;
  }

  _setCommittedCursor(normalizedText, endOffset, needsFence) {
    const safeOffset = Math.max(0, Math.min(normalizedText.length, endOffset));
    this._committedEndOffset = safeOffset;
    this._committedPrefix = safeOffset > 0 ? normalizedText.slice(0, safeOffset) : "";
    this._boundaryNeedsFence = Boolean(needsFence);
  }

  _mountCommittedNode(index, blockText) {
    const html = String(
      this.renderBlockHtml(blockText, { bypassCache: false, isTail: false, blockIndex: index }) ?? "",
    );
    this._reparsedBlocks += 1;
    let node = null;
    if (this.container) {
      const doc = (this._doc = this._doc || resolveDoc(this.container, null));
      node = createBlockNode(doc, "gc-md-block");
      if (node) {
        setNodeAttr(node, "data-md-block-index", index);
        node.innerHTML = html;
        if (this._tailNode && this._tailNode.parentNode === this.container && typeof this.container.insertBefore === "function") {
          this.container.insertBefore(node, this._tailNode);
        } else {
          this.container.appendChild?.(node);
        }
      }
    }
    this._committedBlocks[index] = blockText;
    this._committedNodes[index] = node;
    this._committedHtml[index] = html;
  }

  _updateTailNode(tailText) {
    if (this._hasTail && this._tailText === tailText) return;
    const html = String(
      this.renderBlockHtml(tailText, {
        bypassCache: true,
        isTail: true,
        blockIndex: this._committedBlocks.length,
      }) ?? "",
    );
    this._reparsedBlocks += 1;
    this._tailText = tailText;
    this._tailHtml = html;
    this._hasTail = true;
    if (!this.container) return;
    if (!this._tailNode) {
      const doc = (this._doc = this._doc || resolveDoc(this.container, null));
      const node = createBlockNode(doc, "gc-md-block gc-md-block-tail");
      if (node) {
        setNodeAttr(node, "data-md-block-tail", "1");
        this.container.appendChild?.(node);
      }
      this._tailNode = node;
    }
    if (this._tailNode) this._tailNode.innerHTML = html;
  }

  _reconcileCommitted(nextCommittedTexts, { forceRollbackOnShrink = false } = {}) {
    const prevLen = this._committedBlocks.length;
    const nextLen = nextCommittedTexts.length;
    const commonMax = Math.min(prevLen, nextLen);
    let firstDiff = 0;
    while (firstDiff < commonMax && this._committedBlocks[firstDiff] === nextCommittedTexts[firstDiff]) {
      firstDiff += 1;
    }
    if (firstDiff < prevLen || forceRollbackOnShrink) {
      this._truncateCommittedFrom(firstDiff);
      this._fullRebuilds += 1;
    }
    for (let i = firstDiff; i < nextLen; i++) this._mountCommittedNode(i, nextCommittedTexts[i]);
  }

  _clearContent(markFinalized = false) {
    const hadContent = this._committedBlocks.length > 0 || this._hasTail;
    this._truncateCommittedFrom(0);
    this._dropTailNode();
    this._committedEndOffset = 0;
    this._committedPrefix = "";
    this._boundaryNeedsFence = false;
    this._lastText = "";
    this._lastHasCr = false;
    this._finalized = markFinalized;
    if (hadContent) this._fullRebuilds += 1;
  }

  update(fullText) {
    const rawText = typeof fullText === "string" ? fullText : String(fullText ?? "");
    this._ensureContainerIntegrity();
    if (!rawText) {
      this._clearContent(false);
      return this.getStats();
    }
    if (!this._finalized && rawText === this._lastText) return this.getStats();

    // O(delta) fast path: when rawText appends past the validated committed prefix without CR
    // normalization drift, scan only `rawText.slice(committedEndOffset)`.
    const canDelta =
      !this._finalized &&
      !this._lastHasCr &&
      this._committedEndOffset > 0 &&
      rawText.length >= this._committedEndOffset &&
      rawText.startsWith(this._committedPrefix) &&
      rawText.indexOf("\r", this._committedEndOffset) === -1 &&
      (!this._boundaryNeedsFence || firstLineStartsFence(rawText, this._committedEndOffset));

    if (canDelta) {
      const deltaSlice = rawText.slice(this._committedEndOffset);
      const { blocks } = scanMarkdownBlocksWithOffsets(deltaSlice, this._committedEndOffset, null);
      this._lastText = rawText;
      this._finalized = false;
      if (blocks.length === 0) {
        this._dropTailNode();
        return this.getStats();
      }
      const newCommittedCount = blocks.length - 1;
      for (let i = 0; i < newCommittedCount; i++) {
        this._mountCommittedNode(this._committedBlocks.length, blocks[i].text);
      }
      if (newCommittedCount > 0) {
        const lastNew = blocks[newCommittedCount - 1];
        this._setCommittedCursor(rawText, lastNew.nextBlockStart, lastNew.needsFence);
      }
      this._updateTailNode(blocks[newCommittedCount].text);
      return this.getStats();
    }

    // Fallback full sync on first frame, after finalize, CRLF input, shrink, or prefix mutation.
    const hasCr = rawText.includes("\r");
    const normalized = hasCr ? rawText.replace(/\r\n?/g, "\n") : rawText;
    const shrunk = Boolean(this._lastText) && rawText.length < this._lastText.length;
    const { blocks } = scanMarkdownBlocksWithOffsets(normalized, 0, null);
    this._lastText = rawText;
    this._lastHasCr = hasCr;
    this._finalized = false;

    if (blocks.length === 0) {
      this._clearContent(false);
      return this.getStats();
    }

    const committedCount = blocks.length - 1;
    this._reconcileCommitted(blocks.slice(0, committedCount).map((b) => b.text), {
      forceRollbackOnShrink: shrunk && committedCount < this._committedBlocks.length,
    });
    if (committedCount > 0) {
      const lastCommitted = blocks[committedCount - 1];
      this._setCommittedCursor(normalized, lastCommitted.nextBlockStart, lastCommitted.needsFence);
    } else {
      this._setCommittedCursor(normalized, 0, false);
    }
    this._updateTailNode(blocks[committedCount].text);
    return this.getStats();
  }

  finalize(finalText) {
    const rawText =
      finalText === undefined ? this._lastText : typeof finalText === "string" ? finalText : String(finalText ?? "");
    this._ensureContainerIntegrity();
    if (!rawText) {
      this._clearContent(true);
      return this.getStats();
    }

    const hasCr = rawText.includes("\r");
    const normalized = hasCr ? rawText.replace(/\r\n?/g, "\n") : rawText;
    const canDelta =
      !this._lastHasCr &&
      !hasCr &&
      this._committedEndOffset > 0 &&
      normalized.length >= this._committedEndOffset &&
      normalized.startsWith(this._committedPrefix) &&
      (!this._boundaryNeedsFence || firstLineStartsFence(normalized, this._committedEndOffset));

    let blocks;
    let baseIdx = 0;
    if (canDelta) {
      blocks = scanMarkdownBlocksWithOffsets(normalized.slice(this._committedEndOffset), this._committedEndOffset, null).blocks;
      baseIdx = this._committedBlocks.length;
    } else {
      blocks = scanMarkdownBlocksWithOffsets(normalized, 0, null).blocks;
    }

    this._lastText = rawText;
    this._lastHasCr = hasCr;
    this._finalized = true;

    if (blocks.length === 0) {
      if (!canDelta) { this._truncateCommittedFrom(0); this._setCommittedCursor(normalized, 0, false); }
      this._dropTailNode();
      return this.getStats();
    }

    if (!canDelta) {
      this._reconcileCommitted(blocks.slice(0, blocks.length - 1).map((b) => b.text));
      baseIdx = blocks.length - 1;
    } else {
      for (let i = 0; i < blocks.length - 1; i++) {
        this._mountCommittedNode(baseIdx + i, blocks[i].text);
      }
      baseIdx += blocks.length - 1;
    }

    const tailText = blocks[blocks.length - 1].text;
    const finalHtml = String(
      this.renderBlockHtml(tailText, { bypassCache: false, isTail: false, blockIndex: baseIdx }) ?? "",
    );
    this._reparsedBlocks += 1;

    let promotedNode = null;
    if (this.container) {
      if (this._tailNode) {
        promotedNode = this._tailNode;
        this._tailNode = null;
        promotedNode.className = "gc-md-block";
        setNodeAttr(promotedNode, "data-md-block-tail", null);
        setNodeAttr(promotedNode, "data-md-block-index", baseIdx);
        if (promotedNode.innerHTML !== finalHtml) promotedNode.innerHTML = finalHtml;
      } else {
        const doc = (this._doc = this._doc || resolveDoc(this.container, null));
        promotedNode = createBlockNode(doc, "gc-md-block");
        if (promotedNode) {
          setNodeAttr(promotedNode, "data-md-block-index", baseIdx);
          promotedNode.innerHTML = finalHtml;
          this.container.appendChild?.(promotedNode);
        }
      }
    }

    this._committedBlocks[baseIdx] = tailText;
    this._committedNodes[baseIdx] = promotedNode;
    this._committedHtml[baseIdx] = finalHtml;
    this._tailText = "";
    this._tailHtml = "";
    this._hasTail = false;
    this._setCommittedCursor(normalized, normalized.length, false);
    return this.getStats();
  }

  reset() {
    this._truncateCommittedFrom(0);
    this._dropTailNode();
    this._clearInternalState();
    this._reparsedBlocks = 0;
    this._fullRebuilds = 0;
  }

  getCommittedBlocks() {
    return this._committedBlocks.slice();
  }

  getStats() {
    return {
      committedBlocks: this._committedBlocks.length,
      reparsedBlocks: this._reparsedBlocks,
      fullRebuilds: this._fullRebuilds,
    };
  }
}

if (typeof window !== "undefined") {
  const ns = (window.WorkbenchModules = window.WorkbenchModules || {});
  const exportsObj = { splitMarkdownBlocks, IncrementalStreamMarkdownRenderer };
  Object.assign(ns, exportsObj);
  ns.streamMarkdownEngine = exportsObj;
}
