import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodePngBuffer } from "../src/qr-detector.mjs";
import { enrichRecordQrMeta, extractMessageImageResources } from "../src/image-resource-extractor.mjs";
import { classifyExplicitDeliverableFile, extractExplicitFileLinkResources } from "../src/resource-file-link-extractor.mjs";
import { ResourceManager } from "../src/resource-manager.mjs";

function makeQrMatrix(version = 2, seed = 42) {
  const n = 17 + version * 4;
  const m = Array.from({ length: n }, () => new Uint8Array(n));
  const reserved = Array.from({ length: n }, () => new Uint8Array(n));
  const drawFinder = (ox, oy) => {
    for (let dy = -1; dy <= 7; dy++) for (let dx = -1; dx <= 7; dx++) {
      const x = ox + dx, y = oy + dy;
      if (x < 0 || x >= n || y < 0 || y >= n) continue;
      const inBox = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
      m[y][x] = inBox && (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4)) ? 1 : 0;
      reserved[y][x] = 1;
    }
  };
  drawFinder(0, 0); drawFinder(n - 7, 0); drawFinder(0, n - 7);
  for (let i = 8; i < n - 8; i++) {
    m[6][i] = i % 2 === 0 ? 1 : 0; reserved[6][i] = 1;
    m[i][6] = i % 2 === 0 ? 1 : 0; reserved[i][6] = 1;
  }
  if (version >= 2) {
    const ax = n - 7, ay = n - 7;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      m[ay + dy][ax + dx] = Math.abs(dx) === 2 || Math.abs(dy) === 2 || (dx === 0 && dy === 0) ? 1 : 0;
      reserved[ay + dy][ax + dx] = 1;
    }
  }
  let s = seed >>> 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (reserved[y][x]) continue;
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    m[y][x] = (s >>> 31) & 1;
  }
  return m;
}

function makeQrPngBuffer(scale = 6, quiet = 4) {
  const mat = makeQrMatrix(2, 31);
  const size = (mat.length + quiet * 2) * scale;
  const px = new Uint8Array(size * size * 3).fill(255);
  for (let y = 0; y < mat.length; y++) for (let x = 0; x < mat.length; x++) {
    if (!mat[y][x]) continue;
    for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) {
      const o = (((y + quiet) * scale + sy) * size + (x + quiet) * scale + sx) * 3;
      px[o] = 0; px[o + 1] = 0; px[o + 2] = 0;
    }
  }
  return encodePngBuffer(size, size, px, 3);
}

test("classifyExplicitDeliverableFile supports all 8 image extensions", () => {
  for (const ext of [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".avif"]) {
    const res = classifyExplicitDeliverableFile(`/tmp/shot${ext}`);
    assert.deepEqual({ kind: res?.kind, subtype: res?.subtype }, { kind: "evidence", subtype: "image" }, `ext=${ext}`);
  }
});

test("extractMessageImageResources covers md image, md link, inline code, bare path, workLog, and skips fences & blocked dirs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "img-extract-test-"));
  try {
    const imgMd = path.join(dir, "md_pic.png");
    const imgLink = path.join(dir, "link_pic.webp");
    const imgInline = path.join(dir, "inline_pic.svg");
    const imgBare = path.join(dir, "bare_pic.avif");
    const imgTool = path.join(dir, "tool_shot.bmp");
    const imgFenced = path.join(dir, "fenced.png");
    const nmDir = path.join(dir, "node_modules");
    const cacheDir = path.join(dir, ".cache");
    const devDir = path.join(dir, ".dev-runtime");
    fs.mkdirSync(nmDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(devDir, { recursive: true });
    const imgNm = path.join(nmDir, "bad.png");
    const imgCache = path.join(cacheDir, "bad.png");
    const imgDev = path.join(devDir, "bad.png");

    for (const f of [imgMd, imgLink, imgInline, imgBare, imgTool, imgFenced, imgNm, imgCache, imgDev]) {
      fs.writeFileSync(f, f.endsWith(".png") ? makeQrPngBuffer(4, 3) : Buffer.from("img"));
    }

    const msg = {
      id: "msg_123",
      ts: 1700000000000,
      sender: { memberId: "m1", label: "研发" },
      text: [
        `![主图](${imgMd})`,
        `[查看链接](file://${imgLink})`,
        `行内文件 \`inline_pic.svg\` 和 ${imgBare}`,
        `还有禁区 ${imgNm} ${imgCache} ${imgDev} 以及不存在的 /tmp/definitely_missing_9999.png`,
        "```md",
        `![代码块忽略](${imgFenced})`,
        "```",
      ].join("\n"),
      workLog: [
        {
          kind: "tool",
          toolName: "run_command",
          fullOutput: `Saved capture via --screenshot=${imgTool}`,
        },
      ],
    };

    const entries = extractMessageImageResources({
      msg,
      chatId: "chat_1",
      memberCwd: dir,
      primaryCwd: dir,
      memberId: "m1",
      memberLabel: "研发",
      msgTs: msg.ts,
      memoCanonical: (p) => (fs.existsSync(p) ? fs.realpathSync(p) : p),
      makeRawFileUrl: (p) => `/api/chats/chat_1/files/raw?path=${encodeURIComponent(p)}`,
    });

    const baseNames = new Set(entries.map((e) => path.basename(e.candidate.path)));
    assert.deepEqual(baseNames, new Set(["md_pic.png", "link_pic.webp", "inline_pic.svg", "bare_pic.avif", "tool_shot.bmp"]));
    for (const e of entries) {
      assert.equal(e.candidate.kind, "evidence");
      assert.equal(e.candidate.subtype, "image");
      assert.equal(e.candidate.tier, "primary");
      assert.equal(e.candidate.meta.explicitFileLink, true);
      assert.equal(e.candidate.meta.messageId, "msg_123");
    }
    const mdEntry = entries.find((e) => e.candidate.title === "md_pic.png");
    assert.equal(mdEntry.candidate.meta.hasQrCode, true);
    assert.equal(mdEntry.candidate.meta.isQrCode, true);
    assert.ok(mdEntry.candidate.meta.qrBox);

    // workLog-only message (empty msg.text) through extractExplicitFileLinkResources
    const wlOnly = extractExplicitFileLinkResources({
      msg: { id: "msg_wl", ts: 1700000001000, text: "", sender: { label: "QA" }, workLog: [{ kind: "tool", paramsPreview: JSON.stringify({ path: imgTool }) }] },
      chatId: "chat_1",
      memberCwd: dir,
      primaryCwd: dir,
      memoCanonical: (p) => (fs.existsSync(p) ? fs.realpathSync(p) : p),
      makeRawFileUrl: (p) => `/api/chats/chat_1/files/raw?path=${encodeURIComponent(p)}`,
    });
    assert.equal(wlOnly.length, 1);
    assert.equal(wlOnly[0].candidate.meta.messageId, "msg_wl");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ResourceManager saveEvidenceFile & syncChatResources auto-enrich QR metadata", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "img-rm-test-"));
  try {
    const rm = new ResourceManager({ rootDir: dir });
    const chat = { id: "chat_qr", defaultCwd: dir, members: [], timeline: [], resources: [] };

    const qrBuf = makeQrPngBuffer(6, 4);
    const savedQr = rm.saveEvidenceFile(chat, { name: "capture.png", buffer: qrBuf, mimeType: "image/png", title: "页面截图" });
    assert.equal(savedQr.meta.hasQrCode, true);
    assert.equal(savedQr.meta.isQrCode, true);
    assert.ok(savedQr.meta.qrBox);
    assert.equal(savedQr.meta.qrCropUrl, `/api/chats/chat_qr/resources/${savedQr.id}/qr-image`);

    const solidBuf = encodePngBuffer(120, 120, new Uint8Array(120 * 120 * 3).fill(240));
    const savedPlain = rm.saveEvidenceFile(chat, { name: "ui_plain.png", buffer: solidBuf, mimeType: "image/png", title: "普通UI截图" });
    assert.equal(savedPlain.meta.hasQrCode, false);
    assert.equal(savedPlain.meta.isQrCode, false);
    assert.equal(savedPlain.meta.qrCropUrl, undefined);

    // Non-PNG QR hint file
    const hintPath = path.join(dir, "wxlogin_qr.jpg");
    fs.writeFileSync(hintPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    chat.timeline.push({ id: "m_hint", ts: Date.now(), sender: { label: "研发" }, text: `请扫码 \`${hintPath}\`` });
    rm.syncChatResources(chat, { fallbackCwd: dir });
    const hintRes = chat.resources.find((r) => path.basename(r.meta?.originalPath || r.path || "") === "wxlogin_qr.jpg");
    assert.ok(hintRes);
    assert.equal(hintRes.meta.hasQrCode, true);
    assert.equal(hintRes.meta.isQrCode, true);
    assert.equal(hintRes.meta.qrCropUrl, `/api/chats/chat_qr/resources/${hintRes.id}/qr-image`);

    // Browser QR metadata must be preserved across enrichment
    const browserRec = { id: "res_bqr", kind: "evidence", subtype: "qrcode", path: savedPlain.path, meta: { qrSource: "browser", active: true, watchId: "w1", hasQrCode: true, isQrCode: true } };
    enrichRecordQrMeta(browserRec, "chat_qr");
    assert.equal(browserRec.meta.hasQrCode, true);
    assert.equal(browserRec.meta.isQrCode, true);
    assert.equal(browserRec.meta.qrCropUrl, "/api/chats/chat_qr/resources/res_bqr/qr-image");
    assert.equal(browserRec.meta.watchId, "w1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractMessageImageResources blocks ._* temp files and system/config dirs while preserving link order", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "img-noise-reg-"));
  try {
    const blockedDirs = [".claude", ".codex", ".cursor", ".github", ".vscode", ".agents", ".system_generated", "__pycache__", ".pytest_cache", path.join(".gemini", "config")];
    const blockedFiles = [path.join(dir, "._01_desktop_battle.png"), path.join(dir, ".#draft.png")];
    for (const rel of blockedDirs) {
      const full = path.join(dir, rel);
      fs.mkdirSync(full, { recursive: true });
      blockedFiles.push(path.join(full, "ignored.png"));
    }
    for (const f of blockedFiles) fs.writeFileSync(f, Buffer.from("img"));
    const reportMd = path.join(dir, "report.md");
    const goodPng = path.join(dir, "good.png");
    fs.writeFileSync(reportMd, "# Final Report\n", "utf8");
    fs.writeFileSync(goodPng, makeQrPngBuffer(4, 3));

    const out = extractExplicitFileLinkResources({
      msg: {
        id: "m_noise",
        ts: 1700000002000,
        sender: { label: "QA" },
        text: [`[Report](file://${reportMd})`, `[Good](file://${goodPng})`, ...blockedFiles.map((f) => `\`${f}\``)].join("\n"),
      },
      chatId: "chat_n",
      memberCwd: dir,
      primaryCwd: dir,
      memoCanonical: (p) => (fs.existsSync(p) ? fs.realpathSync(p) : p),
      makeRawFileUrl: (p) => `/raw?p=${encodeURIComponent(p)}`,
    });
    assert.equal(out.length, 2);
    assert.equal(out[0]._dynamicMdTitle, true);
    assert.equal(out[0].candidate.path, fs.realpathSync(reportMd));
    assert.equal(out[1].candidate.path, fs.realpathSync(goodPng));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
