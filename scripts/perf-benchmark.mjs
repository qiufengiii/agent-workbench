#!/usr/bin/env node
/**
 * Isolated, repeatable performance benchmark harness for Agent Workbench.
 * Uses only os.tmpdir() and random port 0; never touches :18765, config.json, or root state/.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { ChatStore } from "../src/chat-store.mjs";
import { CheckpointManager } from "../src/checkpoint-manager.mjs";
import { searchConversations } from "../src/conversation-search.mjs";
import { InboxAggregator } from "../src/inbox-aggregator.mjs";
import { invalidateMemoryBackupCache, listMemoryBackups } from "../src/memory-hygiene.mjs";
import { SseDeltaBus } from "../src/transport/sse-delta-bus.mjs";
import { createUsageLedger } from "../src/usage/usage-ledger.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const roundMs = (n) => Math.round(Number(n) * 100) / 100;
const ratio = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b > 0 ? Math.round((a / b) * 100) / 100 : null);
const escHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const parseArgs = (argv) => ({ json: argv.includes("--json"), quick: argv.includes("--quick"), skipHttp: argv.includes("--no-http") });
const WORDS = ["alpha", "render", "delta", "stream", "cache", "window", "bundle", "index", "socket", "trace", "query", "route", "batch", "commit", "patch", "frame"];
const BR4 = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };

async function importOptional(relPath) {
  const abs = path.join(ROOT_DIR, relPath);
  if (!fs.existsSync(abs)) return null;
  try { return await import(pathToFileURL(abs).href); } catch (err) { return { __loadError: err.message }; }
}

function httpGetRaw(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, raw: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
  });
}

function decodeBody(raw, encoding) {
  const enc = String(encoding || "").toLowerCase();
  if (enc === "br") return zlib.brotliDecompressSync(raw);
  if (enc === "gzip") return zlib.gunzipSync(raw);
  return raw;
}

function makeVariedText(seed, bytes) {
  let x = (seed * 2654435761 + 1013904223) >>> 0;
  let out = "";
  while (out.length < bytes) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out += `${WORDS[x & 15]}_${WORDS[(x >>> 4) & 15]}:${(x >>> 8) & 4095}=${(x >>> 16).toString(36)} `;
  }
  return out.slice(0, bytes);
}

function buildHeavyChat(chatId, msgs = 300, totalLogs = 2850) {
  const now = Date.now();
  const assistantCount = Math.floor(msgs / 2);
  const basePerMsg = Math.floor(totalLogs / assistantCount);
  let rem = totalLogs - basePerMsg * assistantCount;
  const timeline = [];
  let logSeq = 0;
  let sampleWorkLogMsgId = "";
  for (let i = 0; i < msgs; i++) {
    const isOwner = i % 2 === 0;
    const id = `msg_${i}`;
    const ts = now - (msgs - i) * 15_000;
    const msg = {
      id, ts, role: isOwner ? "user" : "assistant", type: isOwner ? "owner_message" : "member_message",
      sender: isOwner ? "owner" : "dev-1", memberId: isOwner ? "owner" : "mem_dev_1",
      text: makeVariedText(i + 1, isOwner ? 180 : 1200),
    };
    if (!isOwner) {
      const cnt = basePerMsg + (rem-- > 0 ? 1 : 0);
      msg.workLog = Array.from({ length: cnt }, (_, j) => {
        const s = ++logSeq;
        return {
          id: `wl_${s}`, ts: ts - (cnt - j) * 400, kind: j % 4 === 0 ? "thinking" : "tool",
          toolName: j % 2 === 0 ? "read_file" : "run_command", verb: j % 2 === 0 ? "read" : "exec",
          target: `src/pkg-${s % 12}/module_${s % 40}.mjs`, paramsPreview: makeVariedText(s * 3 + 7, 220),
          rawCommand: `node --test test/suite_${s % 24}.test.mjs --grep "${makeVariedText(s * 5, 110).trim()}"`,
          outputPreview: makeVariedText(s * 11 + 3, 980),
        };
      });
      if (!sampleWorkLogMsgId) sampleWorkLogMsgId = id;
    }
    timeline.push(msg);
  }
  const resources = Array.from({ length: 240 }, (_, i) => ({
    id: `res_${i}`, kind: i % 3 === 0 ? "diff" : i % 3 === 1 ? "file" : "report",
    title: `Module ${i % 24} Performance Summary`, path: `src/transport/modules/service_${i % 24}/handler_${i}.mjs`,
    status: i % 4 === 0 ? "modified" : "verified", pinned: i < 3, updatedAt: now - i * 3_000,
    preview: `@@ -${i * 10},8 +${i * 10},12 @@ export async function handleRequest_${i % 24}(ctx) { return ctx.cache.get("service_${i % 24}"); }`.repeat(6).slice(0, 620),
  }));
  return {
    chat: {
      id: chatId, title: "Heavy Benchmark Chat", projectId: "proj_bench", cwd: "/tmp/bench-repo",
      createdAt: now - 259_200_000, updatedAt: now, archived: false,
      members: [{ id: "mem_mod", label: "Moderator", role: "moderator", status: "idle" }, { id: "mem_dev_1", label: "Dev-1", role: "dev", status: "idle" }],
      timeline, resources, pendingQuestions: [], pendingApprovals: [],
    },
    workLogCount: logSeq, sampleWorkLogMsgId,
    resourceBytes: Buffer.byteLength(JSON.stringify(resources), "utf8"),
  };
}

function buildNormalChat(idx, targetBytes) {
  const now = Date.now() - idx * 60_000;
  const msgBytes = Math.max(220, Math.floor((targetBytes * 0.45) / 12));
  const logBytes = Math.max(220, Math.floor((targetBytes * 0.45) / 10));
  const timeline = Array.from({ length: 12 }, (_, i) => ({
    id: `tl_${idx}_${i}`, ts: now - (12 - i) * 5_000,
    type: i % 2 === 0 ? "owner_message" : "member_message", memberId: i % 2 === 0 ? "owner" : `mem_${idx % 4}`,
    text: makeVariedText(idx * 50 + i, msgBytes),
    ...(i % 2 === 1 ? { workLog: [{ id: `l_${idx}_${i}`, kind: "tool", toolName: "read_file", outputPreview: makeVariedText(idx * 90 + i, logBytes) }] } : {}),
  }));
  return {
    id: `chat_bench_${String(idx).padStart(3, "0")}`,
    title: idx === 1 ? "Benchmark Optimization Target" : `Synthetic Collab Chat #${idx}`,
    projectId: `proj_${idx % 5}`, cwd: "/tmp/bench-repo", createdAt: now - 86_400_000, updatedAt: now, archived: idx % 9 === 0,
    members: [{ id: "mem_mod", label: "Moderator", role: "moderator", status: "idle" }, { id: `mem_${idx % 4}`, label: `Dev-${idx % 4}`, role: "dev", status: "idle" }],
    timeline, resources: [], pendingQuestions: idx % 10 === 0 ? [{ id: `q_${idx}`, status: "pending", title: `Decision ${idx}`, createdAt: now }] : [], pendingApprovals: [],
  };
}

function buildUsageSeed(targetBytes) {
  const now = Date.now();
  const lines = [];
  for (let i = 0, bytes = 0; bytes < targetBytes; i++) {
    const line = JSON.stringify({
      eventKey: `seed_${i}`, ts: now - ((i * 60_000) % 604_800_000), chatId: `chat_bench_${String(i % 20).padStart(3, "0")}`,
      chatTitle: `Chat #${i % 20}`, projectId: `proj_${i % 5}`, memberId: `mem_${i % 4}`, memberLabel: `Dev-${i % 4}`, role: "dev",
      provider: "openai", model: "gpt-4o", turnId: `t_${i}`, inputTokens: 1200 + (i % 500), outputTokens: 300 + (i % 200),
      reasoningTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 800, contextTokens: 3200, contextWindowMax: 128000, durationMs: 900,
    });
    lines.push(line); bytes += line.length + 1;
  }
  const content = `${lines.join("\n")}\n`;
  return { content, bytes: Buffer.byteLength(content, "utf8") };
}

function buildTempGitRepo(repoDir, fileCount) {
  fs.mkdirSync(repoDir, { recursive: true });
  for (let i = 0; i < fileCount; i++) {
    const dir = path.join(repoDir, `pkg-${i % 10}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `mod_${i}.js`), `export const v_${i} = ${i};\n// ${makeVariedText(i, 220)}\n`, "utf8");
  }
  const env = { ...process.env, GIT_AUTHOR_NAME: "Bench", GIT_AUTHOR_EMAIL: "bench@local.invalid", GIT_COMMITTER_NAME: "Bench", GIT_COMMITTER_EMAIL: "bench@local.invalid" };
  execFileSync("git", ["init", "-q"], { cwd: repoDir, env });
  execFileSync("git", ["add", "-A"], { cwd: repoDir, env });
  execFileSync("git", ["commit", "-q", "-m", "baseline"], { cwd: repoDir, env });
  for (let i = 0; i < Math.min(5, fileCount); i++) fs.appendFileSync(path.join(repoDir, `pkg-${i % 10}`, `mod_${i}.js`), `export const p_${i} = true;\n`, "utf8");
}

function collectHtmlBaseline() {
  const uiDir = path.join(ROOT_DIR, "src/ui");
  const htmlPath = path.join(uiDir, "index.html");
  if (!fs.existsSync(htmlPath)) return null;
  const html = fs.readFileSync(htmlPath, "utf8");
  const queue = Array.from(new Set([...html.matchAll(/(?:href|src)="(\/[^"#?]+)"/g)].map((m) => m[1])));
  const seen = new Set();
  let rawBytes = Buffer.byteLength(html, "utf8");
  let brotliBytes = zlib.brotliCompressSync(Buffer.from(html, "utf8"), BR4).length;
  let statCount = 1;
  while (queue.length) {
    const rel = queue.shift();
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const full = path.join(uiDir, rel.slice(1));
    statCount++;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    const buf = fs.readFileSync(full);
    rawBytes += buf.length;
    brotliBytes += zlib.brotliCompressSync(buf, BR4).length;
    if (rel.endsWith(".js") && rel.startsWith("/modules/")) {
      for (const m of buf.toString("utf8").matchAll(/from\s+["'](\.[^"']+\.js)["']/g)) {
        const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
        if (!seen.has(next)) queue.push(next);
      }
    }
  }
  return { html, requests: 1 + seen.size, rawBytes, brotliBytes, statCount };
}

function makeMarkdownDoc(targetBytes) {
  const sections = [];
  for (let i = 1, len = 0; len < targetBytes; i++) {
    const block = [
      `## Section ${i}: Streaming Pipeline`,
      `> Note ${i}: **incremental parsing**, _cache locality_, ~~legacy scans~~, [docs](https://example.com/${i}), \`renderBlock_${i}()\`.`,
      `- Bullet ${i}.1 with **bold** and \`code_${i}\``,
      `1. Ordered ${i}.1 with _emphasis_ and [ref](https://example.com/r/${i})`,
      "---", "```js", `export function fastPath_${i}(input) { return input.slice(0, ${i * 12}); }`, "```",
      "| Metric | Before | After |", "| --- | --- | --- |", `| Latency_${i} | ${i * 11}ms | ${(i * 0.2).toFixed(1)}ms |`, "",
    ].join("\n");
    sections.push(block); len += block.length + 1;
  }
  return sections.join("\n").slice(0, targetBytes);
}

const renderInlineComplex = (text) => escHtml(text)
  .replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
  .replace(/~~([^~]+)~~/g, "<del>$1</del>").replace(/_([^_]+)_/g, "<em>$1</em>")
  .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');

function realisticRenderMdBlock(text) {
  const lines = String(text).split("\n");
  const out = [];
  let para = [];
  let listTag = "";
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map(renderInlineComplex).join("<br />")}</p>`); para = []; } };
  const closeList = () => { if (listTag) { out.push(`</${listTag}>`); listTag = ""; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})([^\n]*)$/);
    if (fence) {
      flushPara(); closeList();
      const closeRe = new RegExp(`^\\s{0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      const code = [];
      for (i++; i < lines.length && !closeRe.test(lines[i]); i++) code.push(lines[i]);
      out.push(`<pre><code>${escHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { flushPara(); closeList(); continue; }
    if (/^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) { flushPara(); closeList(); out.push("<hr />"); continue; }
    if (i + 1 < lines.length && line.includes("|") && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      flushPara(); closeList();
      const rows = [line.split("|").map((c) => c.trim()).filter(Boolean)];
      for (i += 2; i < lines.length && lines[i].includes("|"); i++) rows.push(lines[i].split("|").map((c) => c.trim()).filter(Boolean));
      i -= 1;
      out.push(`<table><thead><tr>${rows[0].map((c) => `<th>${renderInlineComplex(c)}</th>`).join("")}</tr></thead><tbody>${rows.slice(1).map((r) => `<tr>${r.map((c) => `<td>${renderInlineComplex(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    const h = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (h) { flushPara(); closeList(); out.push(`<h${h[1].length}>${renderInlineComplex(h[2])}</h${h[1].length}>`); continue; }
    const q = line.match(/^\s*>\s?(.*)$/);
    if (q) { flushPara(); closeList(); out.push(`<blockquote>${renderInlineComplex(q[1])}</blockquote>`); continue; }
    const li = line.match(/^[ \t]*([-*+]|\d+\.)\s+(.+)$/);
    if (li) { flushPara(); const tag = /\d/.test(li[1]) ? "ol" : "ul"; if (listTag !== tag) { closeList(); out.push(`<${tag}>`); listTag = tag; } out.push(`<li>${renderInlineComplex(li[2])}</li>`); continue; }
    closeList(); para.push(line);
  }
  flushPara(); closeList();
  return out.join("");
}

async function benchChatStore(stateDir, chatsDir) {
  const h1 = process.memoryUsage().heapUsed;
  const t1 = performance.now();
  const loaded = new ChatStore({ statePath: path.join(stateDir, "chats.json"), chatsDir }).loadAll();
  const loadAllMs = roundMs(performance.now() - t1);
  const loadAllHeapMb = roundMs((process.memoryUsage().heapUsed - h1) / 1048576);
  const s2 = new ChatStore({ statePath: path.join(stateDir, "chats.json"), chatsDir });
  if (typeof s2.loadMetadataIndex !== "function") return { status: "partial", reason: "ChatStore.loadMetadataIndex missing", chatCount: loaded.chats.length, loadAllMs, loadAllHeapMb };
  const h2 = process.memoryUsage().heapUsed;
  const t2 = performance.now();
  const meta = s2.loadMetadataIndex();
  const loadMetadataIndexMs = roundMs(performance.now() - t2);
  return {
    status: "ok", chatCount: loaded.chats.length, loadAllMs, loadAllHeapMb, loadMetadataIndexMs,
    loadMetadataIndexHeapMb: roundMs((process.memoryUsage().heapUsed - h2) / 1048576),
    metaEntries: Array.isArray(meta?.entries) ? meta.entries.length : Array.isArray(meta?.chats) ? meta.chats.length : null,
    speedup: ratio(loadAllMs, loadMetadataIndexMs),
  };
}

async function benchProjection(heavyFixture) {
  const heavyChat = heavyFixture.chat;
  const fullStr = JSON.stringify(heavyChat);
  const fullRaw = Buffer.from(fullStr, "utf8");
  const tGz = performance.now();
  const fullGzipBytes = zlib.gzipSync(fullRaw, { level: 6 }).length;
  const fullGzipMs = roundMs(performance.now() - tGz);
  const tBr = performance.now();
  const fullBrotliBytes = zlib.brotliCompressSync(fullRaw, BR4).length;
  const fullBrotliMs = roundMs(performance.now() - tBr);
  const mod = await importOptional("src/transport/chat-payload-projector.mjs");
  if (!mod || mod.__loadError || typeof mod.projectChatTailWindow !== "function") {
    return { status: "partial", reason: mod?.__loadError || "projectChatTailWindow missing", fullBytes: fullRaw.length, fullGzipBytes, fullBrotliBytes, fullGzipMs, fullBrotliMs };
  }
  const tP = performance.now();
  const projRaw = Buffer.from(JSON.stringify(mod.projectChatTailWindow(heavyChat, { tailLimit: 50, includeWorkLog: false })), "utf8");
  const projectedGzipBytes = zlib.gzipSync(projRaw, { level: 6 }).length;
  const projectedGzipMs = roundMs(performance.now() - tP);
  const tPB = performance.now();
  const projectedBrotliBytes = zlib.brotliCompressSync(projRaw, BR4).length;
  const projectedBrotliMs = roundMs(performance.now() - tPB);
  const gzipRatio = ratio(fullGzipBytes, projectedGzipBytes);
  const brotliRatio = ratio(fullBrotliBytes, projectedBrotliBytes);
  return {
    status: "ok", messageCount: heavyChat.timeline.length, workLogEntryCount: heavyFixture.workLogCount, resourceBytes: heavyFixture.resourceBytes,
    fullBytes: fullRaw.length, fullGzipBytes, fullBrotliBytes, fullGzipMs, fullBrotliMs,
    projectedBytes: projRaw.length, projectedGzipBytes, projectedBrotliBytes, projectedGzipMs, projectedBrotliMs,
    rawBytesRatio: ratio(fullRaw.length, projRaw.length), gzipRatio, brotliRatio,
    byteReductionRatio: brotliRatio, speedup: ratio(fullBrotliMs, projectedBrotliMs),
  };
}

async function benchBundler() {
  const base = collectHtmlBaseline();
  const baseline = base ? { requests: base.requests, rawBytes: base.rawBytes, brotliBytes: base.brotliBytes, statCount: base.statCount } : null;
  const mod = await importOptional("src/transport/ui-asset-bundler.mjs");
  if (!mod || mod.__loadError || typeof mod.createUiAssetBundler !== "function") return { status: "skipped", reason: mod?.__loadError || "ui-asset-bundler not yet present", baseline };
  const bundler = mod.createUiAssetBundler({ uiDir: path.join(ROOT_DIR, "src/ui"), mode: "release", ttlMs: 5000 });
  const manifest = await bundler.getManifest();
  const bundledHtml = base && typeof mod.rewriteIndexHtmlForBundles === "function" ? mod.rewriteIndexHtmlForBundles(base.html, manifest) : "";
  const requests = bundledHtml ? new Set([...bundledHtml.matchAll(/(?:href|src)="(\/[^"#?]+)"/g)].map((m) => m[1])).size + 1 : null;
  let rawBytes = bundledHtml ? Buffer.byteLength(bundledHtml, "utf8") : 0;
  let brotliBytes = bundledHtml ? zlib.brotliCompressSync(Buffer.from(bundledHtml, "utf8"), BR4).length : 0;
  for (const fn of [() => bundler.getBundle("/bundle/core.css"), () => bundler.getBundle("/bundle/core.js"), () => bundler.getBootstrapJs(), () => bundler.getRewrittenModuleJs("modules/lazy-loader.js")]) {
    const entry = await fn();
    if (!entry) continue;
    rawBytes += entry.raw.length;
    const br = await entry.getCompressed("br");
    brotliBytes += br ? br.length : entry.raw.length;
  }
  const s0 = bundler.getStats();
  await bundler.getManifest(); await bundler.getBundle("/bundle/core.css");
  const s1 = bundler.getStats();
  return { status: "ok", baseline, bundled: { requests, rawBytes, brotliBytes, coldStatCalls: s0.statCalls, warmRefreshStatCalls: s1.statCalls - s0.statCalls, cacheHits: s1.cacheHits, byteReductionRatio: baseline ? ratio(baseline.brotliBytes, brotliBytes) : null } };
}

async function benchMarkdown(frames, docBytes) {
  const mod = await importOptional("src/ui/modules/stream-markdown-engine.js");
  if (!mod || mod.__loadError || typeof mod.IncrementalStreamMarkdownRenderer !== "function") return { status: "skipped", reason: mod?.__loadError || "stream-markdown-engine not yet present" };
  const doc = makeMarkdownDoc(docBytes);
  const step = Math.max(1, Math.floor(doc.length / frames));
  const tFull = performance.now();
  for (let i = 1; i <= frames; i++) realisticRenderMdBlock(doc.slice(0, Math.min(doc.length, i * step)));
  const fullParseMs = roundMs(performance.now() - tFull);
  const renderer = new mod.IncrementalStreamMarkdownRenderer({ renderBlockHtml: realisticRenderMdBlock });
  const tInc = performance.now();
  for (let i = 1; i <= frames; i++) renderer.update(doc.slice(0, Math.min(doc.length, i * step)));
  const stats = renderer.finalize(doc);
  const incrementalMs = roundMs(performance.now() - tInc);
  return { status: "ok", frames, docBytes: doc.length, fullParseMs, incrementalMs, speedup: ratio(fullParseMs, incrementalMs), committedBlocks: stats?.committedBlocks ?? null, reparsedBlocks: stats?.reparsedBlocks ?? null, fullRebuilds: stats?.fullRebuilds ?? null };
}

function benchMemoryHygiene(backupDir) {
  const fakeStore = { filePath: path.join(path.dirname(backupDir), "memories.json") };
  invalidateMemoryBackupCache(backupDir);
  const t0 = performance.now();
  const cold = listMemoryBackups(fakeStore, { backupDir });
  const coldMs = roundMs(performance.now() - t0);
  const t1 = performance.now();
  const warm = listMemoryBackups(fakeStore, { backupDir });
  const warmMs = roundMs(performance.now() - t1);
  return { status: "ok", backupCount: cold.length, warmCount: warm.length, coldMs, warmMs, speedup: ratio(coldMs, warmMs) };
}

async function benchHttpEndToEnd({ tmpRoot, heavyFixture, loops }) {
  const mod = await importOptional("src/admin-server.mjs");
  if (!mod || mod.__loadError || typeof mod.createAdminServer !== "function") return { status: "skipped", reason: mod?.__loadError || "createAdminServer unavailable" };
  const e2eRoot = path.join(tmpRoot, "http-e2e");
  const e2eChatsDir = path.join(e2eRoot, "state", "chats");
  fs.mkdirSync(e2eChatsDir, { recursive: true });
  new ChatStore({ statePath: path.join(e2eRoot, "state", "chats.json"), chatsDir: e2eChatsDir }).saveAll([heavyFixture.chat], { compact: true });
  const origLog = console.log; const origInfo = console.info;
  console.log = () => {}; console.info = () => {};
  let srv = null; let started = null;
  try {
    srv = mod.createAdminServer({ rootDir: e2eRoot, port: 0, autoStartBridge: false, autoStartMrPolling: false, takeOverStandalone: false, notifyMacOs: false, disableAutomationAutoStart: true, disableMcpSocket: true });
    started = await srv.start();
    const base = `http://127.0.0.1:${started.port}`;
    const hdr = { "X-Requested-With": "fetch", "Accept-Encoding": "br, gzip" };
    const tRoot = performance.now();
    const rRoot = await httpGetRaw(`${base}/`, { "Accept-Encoding": "br, gzip" });
    const rootMs = roundMs(performance.now() - tRoot);
    const rootHtml = decodeBody(rRoot.raw, rRoot.headers["content-encoding"]).toString("utf8");
    const bundled = rootHtml.includes("/bundle/core.js") || rootHtml.includes("/bundle/core.css");
    const rUnb = await httpGetRaw(`${base}/?unbundled=1`, { "Accept-Encoding": "br, gzip" });
    const tChat = performance.now();
    const rChat = await httpGetRaw(`${base}/api/chats/${heavyFixture.chat.id}?tail=50&includeWorkLog=0`, hdr);
    const chatFirstMs = roundMs(performance.now() - tChat);
    const etag = String(rChat.headers.etag || "");
    let etag304Status = null; let etag304Ms = null;
    if (rChat.status === 200 && etag) {
      const t304 = performance.now();
      const r304 = await httpGetRaw(`${base}/api/chats/${heavyFixture.chat.id}?tail=50&includeWorkLog=0`, { ...hdr, "If-None-Match": etag });
      etag304Status = r304.status; etag304Ms = roundMs(performance.now() - t304);
    }
    const tWl = performance.now();
    const rWl = await httpGetRaw(`${base}/api/chats/${heavyFixture.chat.id}/messages/${heavyFixture.sampleWorkLogMsgId}/worklog`, hdr);
    const wlMs = roundMs(performance.now() - tWl);
    const measureLoop = async (p) => {
      const t0 = performance.now(); let status = 0;
      for (let i = 0; i < loops; i++) { const r = await httpGetRaw(`${base}${p}`, hdr); status = r.status; }
      const totalMs = roundMs(performance.now() - t0);
      return { status, calls: loops, totalMs, avgMs: roundMs(totalMs / loops), reqPerSec: roundMs((loops / Math.max(0.001, totalMs)) * 1000) };
    };
    return {
      status: bundled && rChat.status === 200 && rWl.status === 200 ? "ok" : "partial",
      root: { status: rRoot.status, bundled, contentEncoding: rRoot.headers["content-encoding"] || "identity", wireBytes: rRoot.raw.length, decodedBytes: Buffer.byteLength(rootHtml, "utf8"), unbundledStatus: rUnb.status, unbundledWireBytes: rUnb.raw.length, ms: rootMs },
      chatWindow: { status: rChat.status, contentEncoding: rChat.headers["content-encoding"] || "identity", wireBytes: rChat.raw.length, ms: chatFirstMs, etagPresent: Boolean(etag), etag304Status, etag304Ms },
      workLogOnDemand: { status: rWl.status, wireBytes: rWl.raw.length, ms: wlMs },
      statusThroughput: await measureLoop("/api/status"), inboxThroughput: await measureLoop("/api/inbox"),
    };
  } catch (err) { return { status: "skipped", reason: err?.message || String(err) }; }
  finally {
    if (started && typeof srv?.stop === "function") { try { await srv.stop(); } catch {} }
    console.log = origLog; console.info = origInfo;
  }
}

async function runBenchmarks(opts) {
  const startedAt = performance.now();
  const cfg = opts.quick
    ? { normalChats: 10, normalBytes: 120_000, usageBytes: 80_000, usageWrites: 25, backupBytes: 60_000, gitFiles: 50, inboxCalls: 10, mdFrames: 200, mdBytes: 24_000, httpLoops: 10 }
    : { normalChats: 89, normalBytes: 850_000, usageBytes: 500_000, usageWrites: 100, backupBytes: 540_000, gitFiles: 300, inboxCalls: 20, mdFrames: 200, mdBytes: 24_000, httpLoops: 30 };
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wb-perf-bench-"));
  const stateDir = path.join(tmpRoot, "state");
  const chatsDir = path.join(stateDir, "chats");
  const backupDir = path.join(stateDir, "memory", "backups");
  const repoDir = path.join(tmpRoot, "repo");
  const metrics = {};
  try {
    fs.mkdirSync(chatsDir, { recursive: true }); fs.mkdirSync(backupDir, { recursive: true });
    const heavyFixture = buildHeavyChat("chat_bench_heavy", 300, 2_850);
    const heavyChat = heavyFixture.chat;
    const heavyBytes = Buffer.byteLength(JSON.stringify(heavyChat), "utf8");
    const allChats = [heavyChat];
    let totalChatBytes = heavyBytes;
    for (let i = 0; i < cfg.normalChats; i++) { const c = buildNormalChat(i, cfg.normalBytes); allChats.push(c); totalChatBytes += Buffer.byteLength(JSON.stringify(c), "utf8"); }
    new ChatStore({ statePath: path.join(stateDir, "chats.json"), chatsDir }).saveAll(allChats, { compact: true });
    const usageSeed = buildUsageSeed(cfg.usageBytes);
    const usageLedgerFile = path.join(stateDir, "usage-ledger.jsonl");
    fs.writeFileSync(usageLedgerFile, usageSeed.content, "utf8");
    const backupRaw = JSON.stringify({ createdAt: Date.now(), items: [{ id: "mem_bench_1", text: makeVariedText(42, cfg.backupBytes) }] });
    fs.writeFileSync(path.join(backupDir, "backup-1.json"), backupRaw, "utf8");
    buildTempGitRepo(repoDir, cfg.gitFiles);

    metrics.chatStoreColdLoad = await benchChatStore(stateDir, chatsDir);
    metrics.chatPayloadProjection = await benchProjection(heavyFixture);
    const bus = new SseDeltaBus();
    const tSse = performance.now();
    metrics.sseDeltaBusSizeEstimate = { status: "ok", estimatedBytes: bus.setChatFullSizeEstimate("chat_bench_heavy", heavyChat), elapsedMs: roundMs(performance.now() - tSse) };
    const inbox = new InboxAggregator({ getChats: () => allChats, storagePath: path.join(stateDir, "inbox.json") });
    const tInbox = performance.now();
    let lastItems = 0;
    for (let i = 0; i < cfg.inboxCalls; i++) lastItems = inbox.buildSnapshot()?.items?.length ?? 0;
    const inboxMs = roundMs(performance.now() - tInbox);
    const cs = inbox.getCacheStats?.() || null;
    const hitRate = cs && (cs.hits + cs.misses) > 0 ? Math.round((cs.hits / (cs.hits + cs.misses)) * 10000) / 10000 : null;
    metrics.inboxAggregatorThroughput = { status: "ok", calls: cfg.inboxCalls, totalMs: inboxMs, avgMs: roundMs(inboxMs / cfg.inboxCalls), callsPerSec: roundMs((cfg.inboxCalls / Math.max(0.001, inboxMs)) * 1000), itemsReturned: lastItems, cacheHitRate: hitRate, hits: cs?.hits ?? null, misses: cs?.misses ?? null, builds: cs?.builds ?? null };
    metrics.memoryHygieneBackupCache = benchMemoryHygiene(backupDir);
    const ledger = createUsageLedger({ dataDir: tmpRoot, ledgerFile: usageLedgerFile });
    const tUsage = performance.now();
    for (let i = 0; i < cfg.usageWrites; i++) ledger.recordTurnUsage({ eventKey: `bw_${i}`, ts: Date.now() + i, chatId: "chat_bench_heavy", memberId: "mem_dev_1", role: "dev", model: "gpt-4o", turnId: `bw_${i}`, inputTokens: 1500, outputTokens: 400 });
    const usageMs = roundMs(performance.now() - tUsage);
    metrics.usageLedgerWrites = { status: "ok", writes: cfg.usageWrites, seedBytes: usageSeed.bytes, totalMs: usageMs, avgMsPerWrite: roundMs(usageMs / cfg.usageWrites) };
    const tCp = performance.now();
    const cp = await new CheckpointManager({ stateDir }).captureSnapshot({ chatId: "chat_bench_heavy", cwd: repoDir, summary: "benchmark" });
    metrics.checkpointCaptureSnapshot = { status: "ok", gitFiles: cfg.gitFiles, elapsedMs: roundMs(performance.now() - tCp), changedFiles: Array.isArray(cp?.changedFiles) ? cp.changedFiles.length : 0, hasTreeHash: Boolean(cp?.treeHash) };
    const tS0 = performance.now(); const emptyRes = searchConversations({ collabChats: allChats, query: "" }); const emptyColdMs = roundMs(performance.now() - tS0);
    const tS1 = performance.now(); searchConversations({ collabChats: allChats, query: "" }); const emptyWarmMs = roundMs(performance.now() - tS1);
    const tS2 = performance.now(); const kwRes = searchConversations({ collabChats: allChats, query: "benchmark optimization" }); const keywordColdMs = roundMs(performance.now() - tS2);
    const tS3 = performance.now(); searchConversations({ collabChats: allChats, query: "benchmark optimization" }); const keywordWarmMs = roundMs(performance.now() - tS3);
    metrics.conversationSearch = { status: "ok", emptyColdMs, emptyWarmMs, emptyHits: emptyRes?.items?.length ?? emptyRes?.results?.length ?? null, keywordColdMs, keywordWarmMs, keywordSpeedup: ratio(keywordColdMs, keywordWarmMs), keywordHits: kwRes?.items?.length ?? kwRes?.results?.length ?? null };
    metrics.uiAssetBundler = await benchBundler();
    metrics.streamMarkdownEngine = await benchMarkdown(cfg.mdFrames, cfg.mdBytes);
    metrics.httpEndToEnd = opts.skipHttp ? { status: "skipped", reason: "--no-http specified" } : await benchHttpEndToEnd({ tmpRoot, heavyFixture, loops: cfg.httpLoops });
    return { schemaVersion: 1, mode: opts.quick ? "quick" : "full", generatedAt: new Date().toISOString(), durationMs: roundMs(performance.now() - startedAt), dataset: { chatCount: allChats.length, totalChatBytes, heavyChatBytes: heavyBytes, usageLedgerBytes: usageSeed.bytes, memoryBackupBytes: Buffer.byteLength(backupRaw, "utf8"), gitFileCount: cfg.gitFiles }, metrics };
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
}

const fmtRow = (l, b, a, r) => `${l.padEnd(28)} ${String(b).padEnd(18)} -> ${String(a).padEnd(18)} | ${r}`;
function printTable(report) {
  const m = report.metrics;
  console.log(`\n=== Agent Workbench Perf Benchmark (${report.mode}) ===\nDataset: ${report.dataset.chatCount} chats (${(report.dataset.totalChatBytes / 1048576).toFixed(2)} MiB), heavy=${(report.dataset.heavyChatBytes / 1048576).toFixed(2)} MiB, gitFiles=${report.dataset.gitFileCount}, total=${report.durationMs}ms\n${"─".repeat(92)}\n${fmtRow("Metric", "Before", "After", "Ratio")}\n${"─".repeat(92)}`);
  if (m.chatStoreColdLoad?.status === "ok") console.log(fmtRow("chatStoreColdLoad", `${m.chatStoreColdLoad.loadAllMs}ms`, `${m.chatStoreColdLoad.loadMetadataIndexMs}ms`, `${m.chatStoreColdLoad.speedup}x`));
  if (m.chatPayloadProjection?.status === "ok") console.log(fmtRow("chatPayloadProjection(br4)", `${(m.chatPayloadProjection.fullBrotliBytes / 1024).toFixed(1)}KB br`, `${(m.chatPayloadProjection.projectedBrotliBytes / 1024).toFixed(1)}KB br`, `${m.chatPayloadProjection.brotliRatio}x (gz ${m.chatPayloadProjection.gzipRatio}x)`));
  if (m.memoryHygieneBackupCache?.status === "ok") console.log(fmtRow("memoryHygieneBackupCache", `${m.memoryHygieneBackupCache.coldMs}ms`, `${m.memoryHygieneBackupCache.warmMs}ms`, `${m.memoryHygieneBackupCache.speedup}x`));
  if (m.uiAssetBundler?.status === "ok") console.log(fmtRow("uiAssetBundler", `${m.uiAssetBundler.baseline?.requests}req/${(m.uiAssetBundler.baseline?.brotliBytes / 1024).toFixed(0)}KB`, `${m.uiAssetBundler.bundled?.requests}req/${(m.uiAssetBundler.bundled?.brotliBytes / 1024).toFixed(0)}KB`, `${m.uiAssetBundler.bundled?.byteReductionRatio}x`));
  if (m.streamMarkdownEngine?.status === "ok") console.log(fmtRow("streamMarkdownEngine", `${m.streamMarkdownEngine.fullParseMs}ms`, `${m.streamMarkdownEngine.incrementalMs}ms`, `${m.streamMarkdownEngine.speedup}x`));
  if (m.conversationSearch?.status === "ok") console.log(fmtRow("conversationSearch(kw)", `${m.conversationSearch.keywordColdMs}ms cold`, `${m.conversationSearch.keywordWarmMs}ms warm`, `${m.conversationSearch.keywordSpeedup}x`));
  if (m.httpEndToEnd?.status === "ok" || m.httpEndToEnd?.status === "partial") {
    const h = m.httpEndToEnd;
    console.log(fmtRow("httpEndToEnd(chat/304)", `${(h.chatWindow.wireBytes / 1024).toFixed(1)}KB/${h.chatWindow.ms}ms`, `${h.chatWindow.etag304Status}/${h.chatWindow.etag304Ms}ms`, h.status));
    console.log(fmtRow("httpEndToEnd(status/inbox)", `${h.statusThroughput.reqPerSec} rps`, `${h.inboxThroughput.reqPerSec} rps`, `wl=${h.workLogOnDemand.status}/${h.workLogOnDemand.ms}ms`));
  }
  console.log("─".repeat(92));
  for (const [k, v] of Object.entries(m)) { const s = JSON.stringify(v); console.log(`${k.padEnd(28)} [${String(v.status).padEnd(7)}] ${s.length > 140 ? `${s.slice(0, 140)}...` : s}`); }
  console.log("─".repeat(92));
}

const args = parseArgs(process.argv.slice(2));
const report = await runBenchmarks(args);
if (args.json) console.log(JSON.stringify(report, null, 2));
else printTable(report);
