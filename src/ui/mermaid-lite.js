/* ==========================================================================
   Agent Workbench — Zero-Dependency Offline Mermaid SVG Renderer
   Exposed on window.WorkbenchMermaidLite = { renderToSvg(code), hydrateContainer(rootEl) }
   Supports: flowchart / graph (TD/TB/BT/LR/RL), sequenceDiagram, stateDiagram(-v2)
   Gracefully degrades unsupported syntax to tagged code cards; strictly XSS-safe.
   ========================================================================== */

(function () {
  "use strict";

  const MAX_LINES = 500;
  const MAX_NODES = 160;
  const MAX_EDGES = 360;
  let svgInstanceSeq = 1;

  function escXml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function cleanLabel(raw) {
    let s = String(raw ?? "").trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      s = s.slice(1, -1);
    }
    // Convert harmless markdown/mermaid line breaks to \n before XML escaping
    s = s.replace(/<br\s*\/?>/gi, "\n").replace(/\\n/g, "\n");
    // Strip any unsafe HTML tags completely rather than interpreting them
    s = s.replace(/<\/?[a-zA-Z][^>]*>/g, "");
    return s.trim();
  }

  function splitLabelLines(label, maxLineChars = 26) {
    const rawLines = String(label || "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l, idx, arr) => l.length > 0 || arr.length === 1);
    const out = [];
    for (const line of rawLines) {
      if (line.length <= maxLineChars) {
        out.push(line);
        continue;
      }
      let cur = "";
      for (const ch of line) {
        cur += ch;
        if (measureTextWidth(cur) >= maxLineChars * 7.5) {
          out.push(cur);
          cur = "";
        }
      }
      if (cur) out.push(cur);
    }
    return out.length ? out : [""];
  }

  function measureTextWidth(str) {
    let w = 0;
    for (const ch of String(str || "")) {
      const code = ch.charCodeAt(0);
      w += code > 0x2e7f ? 13 : 7.4;
    }
    return w;
  }

  function measureMultilineBox(label, { padX = 28, padY = 18, minW = 72, minH = 38, lineH = 17 } = {}) {
    const lines = splitLabelLines(label);
    let maxW = 0;
    for (const l of lines) {
      const w = measureTextWidth(l);
      if (w > maxW) maxW = w;
    }
    const width = Math.max(minW, Math.ceil(maxW + padX));
    const height = Math.max(minH, Math.ceil(lines.length * lineH + padY));
    return { lines, width, height, lineH };
  }

  function renderCenteredTextSvg(lines, cx, cy, lineH, extraClass = "mm-label") {
    const startY = cy - ((lines.length - 1) * lineH) / 2;
    if (lines.length === 1) {
      return `<text x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="central" class="${extraClass}">${escXml(lines[0])}</text>`;
    }
    const tspans = lines
      .map((line, i) => `<tspan x="${cx}" y="${(startY + i * lineH).toFixed(1)}">${escXml(line)}</tspan>`)
      .join("");
    return `<text text-anchor="middle" dominant-baseline="central" class="${extraClass}">${tspans}</text>`;
  }

  function preprocessLines(code) {
    return String(code ?? "")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.replace(/%%.*$/, "").trim())
      .filter((l) => l.length > 0);
  }

  function detectDiagramType(code) {
    const lines = preprocessLines(code);
    if (!lines.length) return { kind: "empty", label: "空图表" };
    const first = lines[0];
    if (/^(?:flowchart|graph)(?:\s+(?:TD|TB|BT|LR|RL))?\s*$/i.test(first)) {
      return { kind: "flowchart", label: "流程图" };
    }
    if (/^sequenceDiagram\b/i.test(first)) {
      return { kind: "sequence", label: "时序图" };
    }
    if (/^stateDiagram(?:-v2)?\b/i.test(first)) {
      return { kind: "state", label: "状态图" };
    }
    const headWord = (first.split(/\s+/)[0] || "unknown").replace(/[^a-zA-Z0-9_-]/g, "");
    return { kind: "unsupported", rawType: headWord, label: headWord || "未知图表" };
  }

  // ==================== 1. Flowchart / Graph Parser & Layout ====================

  function parseNodeToken(rawToken) {
    const token = String(rawToken || "").trim().replace(/;$/, "").trim();
    if (!token) return null;

    // Match id + optional shape brackets
    const shapes = [
      { re: /^([A-Za-z0-9_.-]+)\(\[([\s\S]+?)\]\)$/, shape: "stadium" },
      { re: /^([A-Za-z0-9_.-]+)\(\(([\s\S]+?)\)\)$/, shape: "circle" },
      { re: /^([A-Za-z0-9_.-]+)\[\(([\s\S]+?)\)\]$/, shape: "cylinder" },
      { re: /^([A-Za-z0-9_.-]+)\[\[([\s\S]+?)\]\]$/, shape: "subroutine" },
      { re: /^([A-Za-z0-9_.-]+)\{\{([\s\S]+?)\}\}$/, shape: "diamond" },
      { re: /^([A-Za-z0-9_.-]+)\{([\s\S]+?)\}$/, shape: "diamond" },
      { re: /^([A-Za-z0-9_.-]+)\(([\s\S]+?)\)$/, shape: "round" },
      { re: /^([A-Za-z0-9_.-]+)\[([\s\S]+?)\]$/, shape: "rect" },
      { re: /^([A-Za-z0-9_.-]+)>([\s\S]+?)\]$/, shape: "rect" },
      { re: /^([A-Za-z0-9_.-]+)$/, shape: "plain" },
    ];

    for (const s of shapes) {
      const m = token.match(s.re);
      if (m) {
        const id = m[1];
        const label = m[2] !== undefined ? cleanLabel(m[2]) : id;
        return { id, label: label || id, shape: s.shape, explicit: m[2] !== undefined };
      }
    }
    return null;
  }

  function splitFlowEdgeChain(line) {
    // Tokenizes chains like: A[Start] -->|Yes| B{Check} -.-> C((End))
    // Edge operator regex:
    //   1) `-->|label|` / `---|label|` / `-.->|label|` / `==>|label|` / `<-->|label|`
    //   2) `-- label -->` / `-- label ---` / `-. label .->` / `== label ==>`
    //   3) `-->` / `---` / `-.->` / `-.-` / `==>` / `===` / `<-->`
    const edgeRe =
      /(<-->|-->|---|-\.->|-\.-|==>|===)\s*\|([^|]*)\||--\s+([^->\n]+?)\s+(-->|---)|-\.\s*([^.\n]+?)\s*\.->|==\s+([^=\n]+?)\s+==>|(<-->|-->|---|-\.->|-\.-|==>|===)/g;

    const segments = [];
    const operators = [];
    let lastIdx = 0;
    let match;

    while ((match = edgeRe.exec(line)) !== null) {
      const left = line.slice(lastIdx, match.index).trim();
      segments.push(left);

      let op = "";
      let label = "";
      if (match[1]) {
        op = match[1];
        label = cleanLabel(match[2]);
      } else if (match[3] !== undefined) {
        op = match[4];
        label = cleanLabel(match[3]);
      } else if (match[5] !== undefined) {
        op = "-.->";
        label = cleanLabel(match[5]);
      } else if (match[6] !== undefined) {
        op = "==>";
        label = cleanLabel(match[6]);
      } else if (match[7]) {
        op = match[7];
      }

      const dashed = op.includes(".");
      const thick = op.includes("=");
      const arrow = op.includes(">");
      const bidir = op.startsWith("<");
      operators.push({ op, label, dashed, thick, arrow, bidir });
      lastIdx = edgeRe.lastIndex;
    }

    if (operators.length === 0) return null;
    segments.push(line.slice(lastIdx).trim());
    return { segments, operators };
  }

  function splitTopLevelAmpersand(segment) {
    const str = String(segment || "");
    const parts = [];
    let cur = "";
    let depthSq = 0;
    let depthPar = 0;
    let depthCur = 0;
    let quote = "";

    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (quote) {
        cur += ch;
        if (ch === "\\" && i + 1 < str.length) {
          cur += str[++i];
        } else if (ch === quote) {
          quote = "";
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
        continue;
      }
      if (ch === "[") depthSq++;
      else if (ch === "]" && depthSq > 0) depthSq--;
      else if (ch === "(") depthPar++;
      else if (ch === ")" && depthPar > 0) depthPar--;
      else if (ch === "{") depthCur++;
      else if (ch === "}" && depthCur > 0) depthCur--;
      else if (ch === "&" && depthSq === 0 && depthPar === 0 && depthCur === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = "";
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }

  function parseFlowchart(lines) {
    const headerMatch = lines[0].match(/^(?:flowchart|graph)(?:\s+(TD|TB|BT|LR|RL))?\s*$/i);
    if (!headerMatch) return null;
    const rawDir = (headerMatch[1] || "TD").toUpperCase();
    const direction = rawDir === "TB" ? "TD" : rawDir;

    const nodesMap = new Map();
    const edges = [];
    const subgraphs = [];
    const subgraphStack = [];

    const upsertNode = (parsed) => {
      if (!parsed || !parsed.id) return null;
      let existing = nodesMap.get(parsed.id);
      if (!existing) {
        if (nodesMap.size >= MAX_NODES) return null;
        existing = {
          id: parsed.id,
          label: parsed.label,
          shape: parsed.shape === "plain" ? "rect" : parsed.shape,
          subgraphId: subgraphStack.length ? subgraphStack[subgraphStack.length - 1].id : "",
        };
        nodesMap.set(parsed.id, existing);
      } else if (parsed.explicit) {
        existing.label = parsed.label;
        if (parsed.shape !== "plain") existing.shape = parsed.shape;
      }
      if (subgraphStack.length) {
        subgraphStack[subgraphStack.length - 1].nodeIds.add(existing.id);
      }
      return existing;
    };

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].replace(/;$/, "").trim();
      if (!line) continue;
      if (/^(?:style|classDef|class|click|linkStyle|direction)\b/i.test(line)) {
        continue;
      }

      const sgMatch = line.match(/^subgraph\s+(.+)$/i);
      if (sgMatch) {
        const rest = sgMatch[1].trim();
        const sgBracket = rest.match(/^([A-Za-z0-9_.-]+)\s*\[([\s\S]+)\]$/);
        const sgId = sgBracket ? sgBracket[1] : `sg_${subgraphs.length + 1}`;
        const sgTitle = sgBracket ? cleanLabel(sgBracket[2]) : cleanLabel(rest);
        const sg = { id: sgId, title: sgTitle || sgId, nodeIds: new Set() };
        subgraphs.push(sg);
        subgraphStack.push(sg);
        continue;
      }
      if (/^end$/i.test(line)) {
        if (subgraphStack.length) subgraphStack.pop();
        continue;
      }

      const chain = splitFlowEdgeChain(line);
      if (chain) {
        for (let s = 0; s < chain.operators.length; s++) {
          const fromGroup = splitTopLevelAmpersand(chain.segments[s]);
          const toGroup = splitTopLevelAmpersand(chain.segments[s + 1]);
          const op = chain.operators[s];
          const fromNodes = fromGroup.map((t) => upsertNode(parseNodeToken(t))).filter(Boolean);
          const toNodes = toGroup.map((t) => upsertNode(parseNodeToken(t))).filter(Boolean);
          for (const fn of fromNodes) {
            for (const tn of toNodes) {
              if (edges.length >= MAX_EDGES) break;
              edges.push({
                from: fn.id,
                to: tn.id,
                label: op.label,
                dashed: op.dashed,
                thick: op.thick,
                arrow: op.arrow,
                bidir: op.bidir,
              });
            }
          }
        }
        continue;
      }

      const single = parseNodeToken(line);
      if (single) {
        upsertNode(single);
      }
    }

    const nodes = [...nodesMap.values()];
    if (nodes.length === 0) return null;
    return { direction, nodes, edges, subgraphs };
  }

  function assignGraphLayers(nodes, edges) {
    const idSet = new Set(nodes.map((n) => n.id));
    const inDeg = new Map();
    const outMap = new Map();
    for (const n of nodes) {
      inDeg.set(n.id, 0);
      outMap.set(n.id, []);
    }
    for (const e of edges) {
      if (!idSet.has(e.from) || !idSet.has(e.to) || e.from === e.to) continue;
      outMap.get(e.from).push(e.to);
      inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1);
    }

    const layerOf = new Map();
    const visited = new Set();
    const queue = [];

    for (const n of nodes) {
      if ((inDeg.get(n.id) || 0) === 0) {
        layerOf.set(n.id, 0);
        queue.push(n.id);
      }
    }
    if (queue.length === 0 && nodes.length > 0) {
      layerOf.set(nodes[0].id, 0);
      queue.push(nodes[0].id);
    }

    // Longest-path layering bounded by node count to handle cycles safely
    const maxRank = nodes.length;
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++];
      visited.add(cur);
      const curLayer = layerOf.get(cur) || 0;
      for (const nxt of outMap.get(cur) || []) {
        const nextLayer = curLayer + 1;
        if (nextLayer < maxRank && (layerOf.get(nxt) === undefined || nextLayer > layerOf.get(nxt))) {
          // Guard against cycle oscillation
          if (!visited.has(nxt) || nextLayer <= (layerOf.get(nxt) || 0) + 1) {
            layerOf.set(nxt, nextLayer);
            queue.push(nxt);
          }
        }
      }
    }

    // Assign any disconnected/cycle nodes
    let maxAssigned = 0;
    for (const v of layerOf.values()) if (v > maxAssigned) maxAssigned = v;
    for (const n of nodes) {
      if (!layerOf.has(n.id)) {
        layerOf.set(n.id, 0);
      }
    }

    const layersMap = new Map();
    for (const n of nodes) {
      const r = layerOf.get(n.id) || 0;
      if (!layersMap.has(r)) layersMap.set(r, []);
      layersMap.get(r).push(n);
    }
    const ranks = [...layersMap.keys()].sort((a, b) => a - b);
    return ranks.map((r) => layersMap.get(r));
  }

  function renderLayeredGraphSvg(graph, { isState = false } = {}) {
    const seqId = svgInstanceSeq++;
    const arrowId = `mm-arr-${seqId}`;
    const arrowStartId = `mm-arr-s-${seqId}`;
    const isHorizontal = graph.direction === "LR" || graph.direction === "RL";
    const isReversed = graph.direction === "BT" || graph.direction === "RL";

    // Measure every node
    const nodeMeta = new Map();
    for (const n of graph.nodes) {
      if (n.shape === "start" || n.shape === "end") {
        nodeMeta.set(n.id, { node: n, lines: [], width: 26, height: 26, lineH: 16 });
      } else if (n.shape === "diamond") {
        const m = measureMultilineBox(n.label, { padX: 46, padY: 28, minW: 86, minH: 54 });
        nodeMeta.set(n.id, { node: n, ...m });
      } else if (n.shape === "circle") {
        const m = measureMultilineBox(n.label, { padX: 28, padY: 22, minW: 54, minH: 54 });
        const d = Math.max(m.width, m.height);
        nodeMeta.set(n.id, { node: n, lines: m.lines, width: d, height: d, lineH: m.lineH });
      } else {
        const m = measureMultilineBox(n.label, { padX: 30, padY: 18, minW: isState ? 84 : 76, minH: 38 });
        nodeMeta.set(n.id, { node: n, ...m });
      }
    }

    let layers = assignGraphLayers(graph.nodes, graph.edges);
    if (isReversed) layers = layers.slice().reverse();

    const GAP_PRIMARY = isHorizontal ? 68 : 54;
    const GAP_SECONDARY = isHorizontal ? 28 : 34;
    const MARGIN = 28;

    const layerPrimarySize = layers.map((layer) =>
      Math.max(...layer.map((n) => (isHorizontal ? nodeMeta.get(n.id).width : nodeMeta.get(n.id).height))),
    );
    const layerSecondaryTotal = layers.map((layer) => {
      const sum = layer.reduce(
        (acc, n) => acc + (isHorizontal ? nodeMeta.get(n.id).height : nodeMeta.get(n.id).width),
        0,
      );
      return sum + Math.max(0, layer.length - 1) * GAP_SECONDARY;
    });

    const maxSecondary = Math.max(...layerSecondaryTotal, 120);
    const totalPrimary =
      layerPrimarySize.reduce((a, b) => a + b, 0) + Math.max(0, layers.length - 1) * GAP_PRIMARY;

    let cursorPrimary = MARGIN;
    for (let li = 0; li < layers.length; li++) {
      const layer = layers[li];
      const pSize = layerPrimarySize[li];
      const secTotal = layerSecondaryTotal[li];
      let cursorSec = MARGIN + (maxSecondary - secTotal) / 2;

      for (const n of layer) {
        const m = nodeMeta.get(n.id);
        if (isHorizontal) {
          m.x = cursorPrimary + (pSize - m.width) / 2;
          m.y = cursorSec;
          cursorSec += m.height + GAP_SECONDARY;
        } else {
          m.x = cursorSec;
          m.y = cursorPrimary + (pSize - m.height) / 2;
          cursorSec += m.width + GAP_SECONDARY;
        }
        m.cx = m.x + m.width / 2;
        m.cy = m.y + m.height / 2;
        m.layerIdx = li;
      }
      cursorPrimary += pSize + GAP_PRIMARY;
    }

    const svgW = Math.ceil((isHorizontal ? totalPrimary : maxSecondary) + MARGIN * 2);
    const svgH = Math.ceil((isHorizontal ? maxSecondary : totalPrimary) + MARGIN * 2);

    // Subgraph frames
    const subgraphsSvg = (graph.subgraphs || [])
      .map((sg) => {
        const members = [...sg.nodeIds].map((id) => nodeMeta.get(id)).filter(Boolean);
        if (!members.length) return "";
        const minX = Math.min(...members.map((m) => m.x)) - 14;
        const minY = Math.min(...members.map((m) => m.y)) - 26;
        const maxX = Math.max(...members.map((m) => m.x + m.width)) + 14;
        const maxY = Math.max(...members.map((m) => m.y + m.height)) + 14;
        return `<g class="mm-subgraph">
          <rect x="${minX.toFixed(1)}" y="${minY.toFixed(1)}" width="${(maxX - minX).toFixed(1)}" height="${(maxY - minY).toFixed(1)}" rx="10" class="mm-subgraph-box" />
          <text x="${(minX + 10).toFixed(1)}" y="${(minY + 15).toFixed(1)}" class="mm-subgraph-title">${escXml(sg.title)}</text>
        </g>`;
      })
      .join("");

    // Edges
    const edgesSvg = graph.edges
      .map((e) => {
        const src = nodeMeta.get(e.from);
        const dst = nodeMeta.get(e.to);
        if (!src || !dst) return "";

        let pathD = "";
        let labelX = 0;
        let labelY = 0;

        if (e.from === e.to) {
          // Self-loop
          const x1 = src.x + src.width;
          const y1 = src.cy - 6;
          const x2 = src.x + src.width;
          const y2 = src.cy + 6;
          pathD = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + 36).toFixed(1)} ${(y1 - 24).toFixed(1)}, ${(x2 + 36).toFixed(1)} ${(y2 + 24).toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
          labelX = x1 + 30;
          labelY = src.cy;
        } else if (isHorizontal) {
          const forward = dst.cx >= src.cx;
          const x1 = forward ? src.x + src.width : src.x;
          const y1 = src.cy;
          const x2 = forward ? dst.x : dst.x + dst.width;
          const y2 = dst.cy;
          if (!forward) {
            const arcY = Math.min(src.y, dst.y) - 24;
            pathD = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${((x1 + x2) / 2).toFixed(1)} ${arcY.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
            labelX = (x1 + x2) / 2;
            labelY = arcY + 4;
          } else {
            const dx = Math.max(24, Math.abs(x2 - x1) * 0.45);
            pathD = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
            labelX = (x1 + x2) / 2;
            labelY = (y1 + y2) / 2;
          }
        } else {
          const forward = dst.cy >= src.cy;
          const x1 = src.cx;
          const y1 = forward ? src.y + src.height : src.y;
          const x2 = dst.cx;
          const y2 = forward ? dst.y : dst.y + dst.height;
          if (!forward) {
            const arcX = Math.max(src.x + src.width, dst.x + dst.width) + 28;
            pathD = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${arcX.toFixed(1)} ${((y1 + y2) / 2).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
            labelX = arcX - 4;
            labelY = (y1 + y2) / 2;
          } else {
            const dy = Math.max(20, Math.abs(y2 - y1) * 0.45);
            pathD = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${(y1 + dy).toFixed(1)}, ${x2.toFixed(1)} ${(y2 - dy).toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
            labelX = (x1 + x2) / 2;
            labelY = (y1 + y2) / 2;
          }
        }

        const cls = ["mm-edge", e.dashed ? "is-dashed" : "", e.thick ? "is-thick" : ""].filter(Boolean).join(" ");
        const markerEnd = e.arrow ? ` marker-end="url(#${arrowId})"` : "";
        const markerStart = e.bidir ? ` marker-start="url(#${arrowStartId})"` : "";

        let labelSvg = "";
        if (e.label) {
          const lw = Math.ceil(measureTextWidth(e.label) + 14);
          const lh = 20;
          labelSvg = `<g class="mm-edge-label">
            <rect x="${(labelX - lw / 2).toFixed(1)}" y="${(labelY - lh / 2).toFixed(1)}" width="${lw}" height="${lh}" rx="5" class="mm-edge-label-bg" />
            <text x="${labelX.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" dominant-baseline="central" class="mm-edge-label-text">${escXml(e.label)}</text>
          </g>`;
        }

        return `<g class="mm-edge-group"><path d="${pathD}" class="${cls}" fill="none"${markerStart}${markerEnd} />${labelSvg}</g>`;
      })
      .join("");

    // Nodes
    const nodesSvg = graph.nodes
      .map((n) => {
        const m = nodeMeta.get(n.id);
        if (!m) return "";
        let shapeSvg = "";
        if (n.shape === "start") {
          shapeSvg = `<circle cx="${m.cx.toFixed(1)}" cy="${m.cy.toFixed(1)}" r="9" class="mm-state-start" />`;
        } else if (n.shape === "end") {
          shapeSvg = `<circle cx="${m.cx.toFixed(1)}" cy="${m.cy.toFixed(1)}" r="11" class="mm-state-end-outer" />
                      <circle cx="${m.cx.toFixed(1)}" cy="${m.cy.toFixed(1)}" r="6" class="mm-state-end-inner" />`;
        } else if (n.shape === "diamond") {
          const pts = [
            `${m.cx.toFixed(1)},${m.y.toFixed(1)}`,
            `${(m.x + m.width).toFixed(1)},${m.cy.toFixed(1)}`,
            `${m.cx.toFixed(1)},${(m.y + m.height).toFixed(1)}`,
            `${m.x.toFixed(1)},${m.cy.toFixed(1)}`,
          ].join(" ");
          shapeSvg = `<polygon points="${pts}" class="mm-node-shape mm-node-diamond" />`;
        } else if (n.shape === "circle") {
          shapeSvg = `<circle cx="${m.cx.toFixed(1)}" cy="${m.cy.toFixed(1)}" r="${(m.width / 2).toFixed(1)}" class="mm-node-shape" />`;
        } else if (n.shape === "stadium") {
          shapeSvg = `<rect x="${m.x.toFixed(1)}" y="${m.y.toFixed(1)}" width="${m.width.toFixed(1)}" height="${m.height.toFixed(1)}" rx="${(m.height / 2).toFixed(1)}" class="mm-node-shape" />`;
        } else if (n.shape === "cylinder") {
          shapeSvg = `<rect x="${m.x.toFixed(1)}" y="${m.y.toFixed(1)}" width="${m.width.toFixed(1)}" height="${m.height.toFixed(1)}" rx="10" class="mm-node-shape mm-node-db" />
                      <ellipse cx="${m.cx.toFixed(1)}" cy="${(m.y + 6).toFixed(1)}" rx="${(m.width / 2).toFixed(1)}" ry="5" class="mm-node-shape" />`;
        } else if (n.shape === "subroutine") {
          shapeSvg = `<rect x="${m.x.toFixed(1)}" y="${m.y.toFixed(1)}" width="${m.width.toFixed(1)}" height="${m.height.toFixed(1)}" rx="6" class="mm-node-shape" />
                      <line x1="${(m.x + 7).toFixed(1)}" y1="${m.y.toFixed(1)}" x2="${(m.x + 7).toFixed(1)}" y2="${(m.y + m.height).toFixed(1)}" class="mm-node-inner-line" />
                      <line x1="${(m.x + m.width - 7).toFixed(1)}" y1="${m.y.toFixed(1)}" x2="${(m.x + m.width - 7).toFixed(1)}" y2="${(m.y + m.height).toFixed(1)}" class="mm-node-inner-line" />`;
        } else {
          const rx = n.shape === "round" || isState ? 12 : 7;
          shapeSvg = `<rect x="${m.x.toFixed(1)}" y="${m.y.toFixed(1)}" width="${m.width.toFixed(1)}" height="${m.height.toFixed(1)}" rx="${rx}" class="mm-node-shape" />`;
        }

        const textSvg = m.lines.length ? renderCenteredTextSvg(m.lines, m.cx.toFixed(1), m.cy.toFixed(1), m.lineH) : "";
        return `<g class="mm-node" data-node-id="${escXml(n.id)}">${shapeSvg}${textSvg}</g>`;
      })
      .join("");

    return `<svg xmlns="http://www.w3.org/2000/svg" class="mm-svg mm-kind-${isState ? "state" : "flowchart"}" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" role="img" aria-label="${isState ? "状态图" : "流程图"}">
  <defs>
    <marker id="${arrowId}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" class="mm-arrowhead" />
    </marker>
    <marker id="${arrowStartId}" viewBox="0 0 10 10" refX="1.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M 9 1.5 L 1 5 L 9 8.5 z" class="mm-arrowhead" />
    </marker>
  </defs>
  ${subgraphsSvg}
  ${edgesSvg}
  ${nodesSvg}
</svg>`;
  }

  // ==================== 2. Sequence Diagram Parser & Renderer ====================

  function parseSequenceDiagram(lines) {
    if (!/^sequenceDiagram\b/i.test(lines[0])) return null;
    const participants = [];
    const partMap = new Map();
    const events = [];
    let autonumber = false;
    let stepNum = 0;

    const ensureParticipant = (id, label, isActor = false) => {
      const cleanId = String(id || "").trim();
      if (!cleanId) return null;
      let p = partMap.get(cleanId);
      if (!p) {
        if (participants.length >= 24) return null;
        p = { id: cleanId, label: cleanLabel(label || cleanId) || cleanId, isActor };
        partMap.set(cleanId, p);
        participants.push(p);
      } else if (label && label !== cleanId) {
        p.label = cleanLabel(label);
      }
      return p;
    };

    const blockStack = [];
    const blocks = [];

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      if (/^autonumber$/i.test(line)) {
        autonumber = true;
        continue;
      }
      if (/^(?:activate|deactivate)\s+/i.test(line)) {
        continue;
      }

      const pMatch = line.match(/^(participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i);
      if (pMatch) {
        ensureParticipant(pMatch[2], pMatch[3] || pMatch[2], pMatch[1].toLowerCase() === "actor");
        continue;
      }

      const blockStart = line.match(/^(alt|opt|loop|par|rect|critical|break)\b(.*)$/i);
      if (blockStart) {
        const blk = {
          kind: blockStart[1].toLowerCase(),
          label: cleanLabel(blockStart[2]),
          startIdx: events.length,
          endIdx: events.length,
        };
        blockStack.push(blk);
        blocks.push(blk);
        continue;
      }
      if (/^(?:else|and)\b/i.test(line)) {
        events.push({ type: "divider", text: cleanLabel(line) });
        continue;
      }
      if (/^end$/i.test(line)) {
        const blk = blockStack.pop();
        if (blk) blk.endIdx = Math.max(blk.startIdx, events.length - 1);
        continue;
      }

      const noteMatch = line.match(/^Note\s+(left of|right of|over)\s+([A-Za-z0-9_.-]+)(?:\s*,\s*([A-Za-z0-9_.-]+))?\s*:\s*(.*)$/i);
      if (noteMatch) {
        const pos = noteMatch[1].toLowerCase();
        const p1 = ensureParticipant(noteMatch[2]);
        const p2 = noteMatch[3] ? ensureParticipant(noteMatch[3]) : p1;
        if (p1) {
          events.push({
            type: "note",
            pos,
            from: p1.id,
            to: p2 ? p2.id : p1.id,
            text: cleanLabel(noteMatch[4]),
          });
        }
        continue;
      }

      const msgMatch = line.match(/^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*[+-]?\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (msgMatch) {
        const from = ensureParticipant(msgMatch[1]);
        const op = msgMatch[2];
        const to = ensureParticipant(msgMatch[3]);
        const text = cleanLabel(msgMatch[4]);
        if (from && to && events.length < MAX_EDGES) {
          stepNum += 1;
          events.push({
            type: "message",
            from: from.id,
            to: to.id,
            dashed: op.startsWith("--"),
            cross: op.endsWith("x"),
            text: autonumber ? `${stepNum}. ${text}` : text,
          });
        }
      }
    }

    while (blockStack.length) {
      const blk = blockStack.pop();
      blk.endIdx = Math.max(blk.startIdx, events.length - 1);
    }

    if (!participants.length || !events.length) return null;
    return { participants, events, blocks };
  }

  function renderSequenceSvg(seq) {
    const seqId = svgInstanceSeq++;
    const arrowId = `mm-seq-arr-${seqId}`;
    const marginX = 28;
    const topY = 22;
    const boxH = 34;
    const colGap = 156;
    const rowStep = 44;

    const partPos = new Map();
    let curX = marginX;
    for (const p of seq.participants) {
      const w = Math.max(96, Math.ceil(measureTextWidth(p.label) + 28));
      const cx = curX + w / 2;
      partPos.set(p.id, { ...p, x: curX, w, cx });
      curX += Math.max(w + 36, colGap);
    }

    const totalW = Math.ceil(curX - 36 + marginX);
    const eventsStartY = topY + boxH + 28;
    const eventYs = [];
    let curY = eventsStartY;
    for (const ev of seq.events) {
      eventYs.push(curY);
      if (ev.type === "message" && ev.from === ev.to) curY += 54;
      else if (ev.type === "note") curY += 46;
      else if (ev.type === "divider") curY += 28;
      else curY += rowStep;
    }

    const bottomBoxY = curY + 14;
    const totalH = Math.ceil(bottomBoxY + boxH + 20);

    // Lifelines
    const lifelinesSvg = [...partPos.values()]
      .map(
        (p) =>
          `<line x1="${p.cx.toFixed(1)}" y1="${(topY + boxH).toFixed(1)}" x2="${p.cx.toFixed(1)}" y2="${bottomBoxY.toFixed(1)}" class="mm-seq-lifeline" />`,
      )
      .join("");

    // Blocks
    const blocksSvg = seq.blocks
      .map((blk) => {
        if (blk.startIdx >= eventYs.length) return "";
        const y1 = eventYs[blk.startIdx] - 20;
        const y2 = (eventYs[Math.min(blk.endIdx, eventYs.length - 1)] || y1) + 24;
        const x1 = marginX - 10;
        const w = totalW - (marginX - 10) * 2;
        const tagText = `${blk.kind}${blk.label ? `: ${blk.label}` : ""}`;
        const tagW = Math.min(w - 16, Math.ceil(measureTextWidth(tagText) + 18));
        return `<g class="mm-seq-block">
          <rect x="${x1}" y="${y1}" width="${w}" height="${Math.max(36, y2 - y1)}" rx="6" class="mm-subgraph-box" />
          <rect x="${x1}" y="${y1}" width="${tagW}" height="19" rx="4" class="mm-edge-label-bg" />
          <text x="${x1 + 8}" y="${y1 + 10}" dominant-baseline="central" class="mm-subgraph-title">${escXml(tagText)}</text>
        </g>`;
      })
      .join("");

    // Events
    const eventsSvg = seq.events
      .map((ev, idx) => {
        const y = eventYs[idx];
        if (ev.type === "divider") {
          return `<g class="mm-seq-divider">
            <line x1="${marginX}" y1="${y}" x2="${totalW - marginX}" y2="${y}" class="mm-edge is-dashed" />
            <text x="${marginX + 10}" y="${y - 6}" class="mm-edge-label-text">${escXml(ev.text)}</text>
          </g>`;
        }
        if (ev.type === "note") {
          const p1 = partPos.get(ev.from);
          const p2 = partPos.get(ev.to) || p1;
          if (!p1) return "";
          const m = measureMultilineBox(ev.text, { padX: 20, padY: 12, minW: 84, minH: 28, lineH: 15 });
          let cx = (p1.cx + p2.cx) / 2;
          if (ev.pos === "right of") cx = p1.cx + m.width / 2 + 16;
          else if (ev.pos === "left of") cx = Math.max(marginX + m.width / 2, p1.cx - m.width / 2 - 16);
          const nx = cx - m.width / 2;
          const ny = y - m.height / 2;
          return `<g class="mm-seq-note">
            <rect x="${nx.toFixed(1)}" y="${ny.toFixed(1)}" width="${m.width}" height="${m.height}" rx="6" class="mm-note-box" />
            ${renderCenteredTextSvg(m.lines, cx.toFixed(1), y.toFixed(1), m.lineH, "mm-edge-label-text")}
          </g>`;
        }
        if (ev.type === "message") {
          const p1 = partPos.get(ev.from);
          const p2 = partPos.get(ev.to);
          if (!p1 || !p2) return "";
          const cls = `mm-edge${ev.dashed ? " is-dashed" : ""}`;
          if (p1.id === p2.id) {
            const x = p1.cx;
            const pathD = `M ${x.toFixed(1)} ${y} L ${(x + 36).toFixed(1)} ${y} L ${(x + 36).toFixed(1)} ${y + 22} L ${(x + 4).toFixed(1)} ${y + 22}`;
            return `<g class="mm-seq-msg">
              <path d="${pathD}" fill="none" class="${cls}" marker-end="url(#${arrowId})" />
              <text x="${(x + 42).toFixed(1)}" y="${y + 11}" dominant-baseline="central" class="mm-edge-label-text">${escXml(ev.text)}</text>
            </g>`;
          }
          const dir = p2.cx > p1.cx ? 1 : -1;
          const x1 = p1.cx + dir * 2;
          const x2 = p2.cx - dir * 4;
          const midX = (x1 + x2) / 2;
          const marker = ev.cross ? "" : ` marker-end="url(#${arrowId})"`;
          const crossSvg = ev.cross
            ? `<path d="M ${(x2 - 4).toFixed(1)} ${y - 4} L ${(x2 + 4).toFixed(1)} ${y + 4} M ${(x2 + 4).toFixed(1)} ${y - 4} L ${(x2 - 4).toFixed(1)} ${y + 4}" class="mm-edge" />`
            : "";
          return `<g class="mm-seq-msg">
            <line x1="${x1.toFixed(1)}" y1="${y}" x2="${x2.toFixed(1)}" y2="${y}" class="${cls}"${marker} />
            ${crossSvg}
            <text x="${midX.toFixed(1)}" y="${y - 9}" text-anchor="middle" class="mm-edge-label-text">${escXml(ev.text)}</text>
          </g>`;
        }
        return "";
      })
      .join("");

    // Top & bottom participant boxes
    const renderPartRow = (y) =>
      [...partPos.values()]
        .map(
          (p) => `<g class="mm-node">
          <rect x="${p.x.toFixed(1)}" y="${y}" width="${p.w}" height="${boxH}" rx="${p.isActor ? 17 : 7}" class="mm-node-shape" />
          <text x="${p.cx.toFixed(1)}" y="${y + boxH / 2}" text-anchor="middle" dominant-baseline="central" class="mm-label">${escXml(p.label)}</text>
        </g>`,
        )
        .join("");

    return `<svg xmlns="http://www.w3.org/2000/svg" class="mm-svg mm-kind-sequence" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" role="img" aria-label="时序图">
  <defs>
    <marker id="${arrowId}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" class="mm-arrowhead" />
    </marker>
  </defs>
  ${blocksSvg}
  ${lifelinesSvg}
  ${renderPartRow(topY)}
  ${eventsSvg}
  ${renderPartRow(bottomBoxY)}
</svg>`;
  }

  // ==================== 3. State Diagram Parser ====================

  function parseStateDiagram(lines) {
    if (!/^stateDiagram(?:-v2)?\b/i.test(lines[0])) return null;
    let direction = "TD";
    const nodesMap = new Map();
    const edges = [];

    const ensureState = (rawId, label = null) => {
      const id = String(rawId || "").trim();
      if (!id) return null;
      let existing = nodesMap.get(id);
      if (!existing) {
        if (nodesMap.size >= MAX_NODES) return null;
        existing = { id, label: label || id, shape: "round" };
        nodesMap.set(id, existing);
      } else if (label) {
        existing.label = label;
      }
      return existing;
    };

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].replace(/;$/, "").trim();
      if (!line || line === "{" || line === "}") continue;

      const dirMatch = line.match(/^direction\s+(TD|TB|BT|LR|RL)$/i);
      if (dirMatch) {
        direction = dirMatch[1].toUpperCase() === "TB" ? "TD" : dirMatch[1].toUpperCase();
        continue;
      }

      const aliasMatch = line.match(/^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i);
      if (aliasMatch) {
        ensureState(aliasMatch[2], cleanLabel(aliasMatch[1]));
        continue;
      }

      const transMatch = line.match(/^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/);
      if (transMatch) {
        const rawFrom = transMatch[1];
        const rawTo = transMatch[2];
        const label = transMatch[3] ? cleanLabel(transMatch[3]) : "";

        let fromId = rawFrom;
        if (rawFrom === "[*]") {
          fromId = "__start__";
          if (!nodesMap.has(fromId)) {
            nodesMap.set(fromId, { id: fromId, label: "", shape: "start" });
          }
        } else {
          ensureState(fromId);
        }

        let toId = rawTo;
        if (rawTo === "[*]") {
          toId = "__end__";
          if (!nodesMap.has(toId)) {
            nodesMap.set(toId, { id: toId, label: "", shape: "end" });
          }
        } else {
          ensureState(toId);
        }

        if (edges.length < MAX_EDGES) {
          edges.push({ from: fromId, to: toId, label, dashed: false, thick: false, arrow: true, bidir: false });
        }
        continue;
      }

      const descMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/);
      if (descMatch) {
        const st = ensureState(descMatch[1]);
        if (st) {
          const desc = cleanLabel(descMatch[2]);
          st.label = st.label === st.id ? `${st.id}\n${desc}` : `${st.label}\n${desc}`;
        }
      }
    }

    const nodes = [...nodesMap.values()];
    if (!nodes.length) return null;
    return { direction, nodes, edges, subgraphs: [] };
  }

  // ==================== Public API ====================

  function renderToSvg(code) {
    const raw = String(code ?? "");
    const lines = preprocessLines(raw);
    if (!lines.length || lines.length > MAX_LINES) return "";

    const info = detectDiagramType(raw);
    try {
      if (info.kind === "flowchart") {
        const graph = parseFlowchart(lines);
        if (!graph) return "";
        return renderLayeredGraphSvg(graph, { isState: false });
      }
      if (info.kind === "sequence") {
        const seq = parseSequenceDiagram(lines);
        if (!seq) return "";
        return renderSequenceSvg(seq);
      }
      if (info.kind === "state") {
        const stGraph = parseStateDiagram(lines);
        if (!stGraph) return "";
        return renderLayeredGraphSvg(stGraph, { isState: true });
      }
    } catch {
      return "";
    }
    return "";
  }

  function renderCardHtml(code) {
    const raw = String(code ?? "").trim();
    const info = detectDiagramType(raw);
    const svg = renderToSvg(raw);

    if (svg) {
      return `<div class="wb-mermaid-card" data-mermaid-hydrated="1" data-mermaid-mode="diagram">
        <div class="wb-mermaid-head">
          <span class="wb-mermaid-badge">Mermaid · ${escXml(info.label)}</span>
          <div class="wb-mermaid-actions">
            <button type="button" class="wb-mermaid-btn" data-mm-toggle>源码</button>
            <button type="button" class="wb-mermaid-btn" data-mm-copy>复制</button>
          </div>
        </div>
        <div class="wb-mermaid-canvas" data-mm-canvas>${svg}</div>
        <pre class="wb-mermaid-source hidden" data-mm-source><code>${escXml(raw)}</code></pre>
      </div>`;
    }

    const reasonLabel = info.kind === "unsupported" && info.rawType
      ? `源码降级 · ${info.rawType}`
      : "源码降级";

    return `<div class="wb-mermaid-card is-fallback" data-mermaid-hydrated="1" data-mermaid-mode="source">
      <div class="wb-mermaid-head">
        <span class="wb-mermaid-badge">Mermaid · ${escXml(reasonLabel)}</span>
        <div class="wb-mermaid-actions">
          <button type="button" class="wb-mermaid-btn" data-mm-copy>复制</button>
        </div>
      </div>
      <pre class="wb-mermaid-source" data-mm-source><code>${escXml(raw)}</code></pre>
    </div>`;
  }

  function isMermaidPre(preEl) {
    if (!preEl || preEl.tagName?.toUpperCase() !== "PRE") return false;
    if (preEl.getAttribute?.("data-mermaid-hydrated") === "1") return false;
    if (preEl.closest?.(".wb-mermaid-card")) return false;
    const dataLang = String(preEl.getAttribute?.("data-lang") || "").trim().toLowerCase();
    if (dataLang === "mermaid") return true;
    const codeEl = preEl.querySelector?.("code");
    if (!codeEl) return false;
    const cls = String(codeEl.className || codeEl.getAttribute?.("class") || "").toLowerCase();
    return /\b(?:lang-mermaid|language-mermaid|mermaid)\b/.test(cls);
  }

  function bindCardInteractions(cardEl, rawCode) {
    if (!cardEl || cardEl.dataset?.mmBound) return;
    if (cardEl.dataset) cardEl.dataset.mmBound = "1";

    const toggleBtn = cardEl.querySelector?.("[data-mm-toggle]");
    const canvasEl = cardEl.querySelector?.("[data-mm-canvas]");
    const sourceEl = cardEl.querySelector?.("[data-mm-source]");
    if (toggleBtn && canvasEl && sourceEl) {
      toggleBtn.addEventListener("click", () => {
        const showingSource = !sourceEl.classList.contains("hidden");
        if (showingSource) {
          sourceEl.classList.add("hidden");
          canvasEl.classList.remove("hidden");
          toggleBtn.textContent = "源码";
          cardEl.setAttribute("data-mermaid-mode", "diagram");
        } else {
          canvasEl.classList.add("hidden");
          sourceEl.classList.remove("hidden");
          toggleBtn.textContent = "图表";
          cardEl.setAttribute("data-mermaid-mode", "source");
        }
      });
    }

    const copyBtn = cardEl.querySelector?.("[data-mm-copy]");
    if (copyBtn) {
      copyBtn.addEventListener("click", async () => {
        try {
          if (navigator?.clipboard?.writeText) {
            await navigator.clipboard.writeText(rawCode);
            const old = copyBtn.textContent;
            copyBtn.textContent = "已复制";
            setTimeout(() => {
              copyBtn.textContent = old || "复制";
            }, 1200);
          }
        } catch {}
      });
    }
  }

  function hydrateContainer(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== "function") return 0;
    const pres = [...rootEl.querySelectorAll("pre")].filter(isMermaidPre);
    let count = 0;

    for (const pre of pres) {
      const codeEl = pre.querySelector("code");
      const rawCode = String(codeEl ? codeEl.textContent : pre.textContent || "").trim();
      if (!rawCode) continue;

      const ownerDoc = pre.ownerDocument || (typeof document !== "undefined" ? document : null);
      if (!ownerDoc) continue;
      const wrapper = ownerDoc.createElement("div");
      wrapper.innerHTML = renderCardHtml(rawCode);
      const cardEl = wrapper.firstElementChild;
      if (cardEl && pre.parentNode) {
        if (typeof pre.replaceWith === "function") {
          pre.replaceWith(cardEl);
        } else if (typeof pre.parentNode.replaceChild === "function") {
          pre.parentNode.replaceChild(cardEl, pre);
        }
        bindCardInteractions(cardEl, rawCode);
        count += 1;
      }
    }
    return count;
  }

  window.WorkbenchMermaidLite = {
    renderToSvg,
    hydrateContainer,
    detectDiagramType,
    renderCardHtml,
  };
})();
