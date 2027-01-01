import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { ResourceManager, classifyResourceTier, isNoisyAutoResource } from "../src/resource-manager.mjs";
import { extractExplicitFileLinkResources } from "../src/resource-file-link-extractor.mjs";

function makeTempDir(prefix = "wb-file-link-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function toFileUrl(absPath, fragment = "", query = "") {
  return `${pathToFileURL(absPath).href}${query}${fragment}`;
}

test("extractExplicitFileLinkResources captures chat_1798514710460_1007 deliverables end-to-end, filters noise, survives resync, and respects dismiss", () => {
  const rootDir = makeTempDir();
  const ws = path.join(rootDir, "ws");
  const fakeBrain = path.join(rootDir, ".gemini", "antigravity-cli", "brain");
  const convId = "conv_1798514710460";
  const marketDir = path.join(fakeBrain, convId, "scratch", "market");
  const assetsDir = path.join(ws, "public-mvp", "assets");
  const rawGlbsDir = path.join(ws, "raw_glbs");
  const srcUiDir = path.join(ws, "src", "ui");
  const nmDir = path.join(ws, "node_modules", "pkg");
  const geminiCfgDir = path.join(rootDir, ".gemini", "config");
  const cnSpaceDir = path.join(ws, "qa reports", "中文 目录");
  const plainDir = path.join(ws, "random_code_dir");

  for (const d of [marketDir, assetsDir, rawGlbsDir, srcUiDir, nmDir, geminiCfgDir, cnSpaceDir, plainDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Expected CAPTURED files & dirs
  const battlePng = path.join(marketDir, "01_desktop_battle.png");
  const contactSheetPng = path.join(marketDir, "qa_contact_sheet.png");
  const manifestJson = path.join(assetsDir, "assets-manifest.json");
  const reportMd = path.join(marketDir, "report.md");
  const cnVideo = path.join(cnSpaceDir, "战斗 演示.mp4");
  const heroGlb = path.join(rawGlbsDir, "hero.glb");
  const bundleZip = path.join(ws, "dist", "mvp-bundle.zip");
  const metricsCsv = path.join(ws, "out", "qa-metrics.csv");
  const ownerNoteMd = path.join(ws, "acceptance-criteria.md");
  const qaSummaryJson = path.join(ws, "qa_summary.json");
  const customArtifactDir = path.join(ws, "market_captures_custom");
  fs.mkdirSync(path.join(ws, "dist"), { recursive: true });
  fs.mkdirSync(path.join(ws, "out"), { recursive: true });
  fs.mkdirSync(customArtifactDir, { recursive: true });

  fs.writeFileSync(battlePng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(contactSheetPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(manifestJson, JSON.stringify({ assets: ["hero.glb"] }), "utf8");
  fs.writeFileSync(reportMd, "# Market QA Final Report\nAll checks passed.\n", "utf8");
  fs.writeFileSync(cnVideo, Buffer.from([0x00, 0x00, 0x00, 0x18]));
  fs.writeFileSync(heroGlb, Buffer.from([0x67, 0x6c, 0x54, 0x46]));
  fs.writeFileSync(bundleZip, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  fs.writeFileSync(metricsCsv, "metric,value\nfps,60\n", "utf8");
  fs.writeFileSync(ownerNoteMd, "# 验收标准\n", "utf8");
  fs.writeFileSync(qaSummaryJson, JSON.stringify({ ok: true }), "utf8");
  fs.writeFileSync(path.join(customArtifactDir, "frame_01.webp"), Buffer.from([0x52, 0x49, 0x46, 0x46]));

  // Expected FILTERED files & dirs
  const gameSimJs = path.join(ws, "src", "game-sim.js");
  const metaStoreJs = path.join(ws, "src", "meta-store.js");
  const colabPy = path.join(ws, "colab_ri_mvp.py");
  const agentsMd = path.join(ws, "AGENTS.md");
  const taskMd = path.join(marketDir, "task.md");
  const pkgJson = path.join(ws, "package.json");
  const tsconfigJson = path.join(ws, "tsconfig.build.json");
  const configJson = path.join(ws, "config.prod.json");
  const metaJson = path.join(marketDir, "report.md.metadata.json");
  const allowJson = path.join(ws, "file-size-allowances.json");
  const dotTmpPng = path.join(marketDir, "._01_desktop_battle.png");
  const nmPng = path.join(nmDir, "logo.png");
  const sysDocMd = path.join(geminiCfgDir, "system-policy.md");
  const sysPng = path.join(ws, "system_only.png");
  const missingPng = path.join(marketDir, "does_not_exist.png");

  fs.writeFileSync(gameSimJs, "export const tick = () => {};\n", "utf8");
  fs.writeFileSync(metaStoreJs, "export const store = {};\n", "utf8");
  fs.writeFileSync(colabPy, "print('hi')\n", "utf8");
  fs.writeFileSync(agentsMd, "# Agents\n", "utf8");
  fs.writeFileSync(taskMd, "# Tasks\n", "utf8");
  fs.writeFileSync(pkgJson, "{}", "utf8");
  fs.writeFileSync(tsconfigJson, "{}", "utf8");
  fs.writeFileSync(configJson, "{}", "utf8");
  fs.writeFileSync(metaJson, "{}", "utf8");
  fs.writeFileSync(allowJson, "{}", "utf8");
  fs.writeFileSync(dotTmpPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(nmPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(sysDocMd, "# Internal Policy\n", "utf8");
  fs.writeFileSync(sysPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(srcUiDir, "app.js"), "console.log(1);\n", "utf8");
  fs.writeFileSync(path.join(plainDir, "helper.js"), "export const x = 1;\n", "utf8");

  const rm = new ResourceManager({
    rootDir,
    brainDirs: [fakeBrain],
    portlessEnabled: false,
    logger: { log() {}, warn() {}, error() {} },
  });

  const chat = {
    id: "chat_1798514710460_1007",
    defaultCwd: ws,
    updatedAt: 10000,
    members: [{ id: "m_dev", role: "dev", label: "研发", cwd: ws, conversationId: convId }],
    timeline: [
      {
        id: "msg_dev_links",
        ts: 5000,
        kind: "member",
        sender: { memberId: "m_dev", role: "dev", label: "研发" },
        text: [
          `[桌面战斗截图](${toFileUrl(battlePng)})，以及裸链 ${toFileUrl(contactSheetPng)}。`,
          `资产清单：[assets-manifest.json](${toFileUrl(manifestJson, "", "?v=1")}) 和 ${toFileUrl(qaSummaryJson)}`,
          `报告：[终版 QA 报告](${toFileUrl(reportMd, "#summary")})`,
          `目录：[MVP 资源目录](${toFileUrl(assetsDir)}/)、${toFileUrl(rawGlbsDir)}、${toFileUrl(customArtifactDir)}`,
          `更多交付：${toFileUrl(heroGlb)}、${toFileUrl(bundleZip)}、${toFileUrl(metricsCsv)}`,
          `中文空格路径：[实机录像](${toFileUrl(cnVideo)})`,
          `重复裸链：${toFileUrl(battlePng)}`,
          `括号外干扰 [非链接] [战斗图重复](${toFileUrl(contactSheetPng)})`,
          // Should all be filtered:
          `代码引用：[game-sim.js](${toFileUrl(gameSimJs, "#L1810-L1813")}) ${toFileUrl(metaStoreJs)} ${toFileUrl(colabPy)}`,
          `行号报告引用：${toFileUrl(reportMd, "#L1-L2")}`,
          `噪音文档/配置：${toFileUrl(agentsMd)} ${toFileUrl(taskMd)} ${toFileUrl(pkgJson)} ${toFileUrl(tsconfigJson)} ${toFileUrl(configJson)} ${toFileUrl(metaJson)} ${toFileUrl(allowJson)}`,
          `系统/临时路径：${toFileUrl(dotTmpPng)} ${toFileUrl(nmPng)} ${toFileUrl(sysDocMd)}`,
          `排除目录：${toFileUrl(ws)} ${toFileUrl(srcUiDir)} ${toFileUrl(plainDir)} ${toFileUrl(nmDir)}`,
          `不存在路径：${toFileUrl(missingPng)}`,
        ].join("\n"),
        workLog: [],
        attachments: [],
      },
      {
        id: "msg_owner_link",
        ts: 6000,
        kind: "owner",
        sender: { memberId: "owner", role: "owner", label: "我" },
        text: `请按 [验收基准](${toFileUrl(ownerNoteMd)}) 执行。`,
        workLog: [],
        attachments: [],
      },
      {
        id: "msg_sys_link",
        ts: 7000,
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统" },
        text: `系统消息不应提取 ${toFileUrl(sysPng)}`,
        workLog: [],
        attachments: [],
      },
    ],
    resources: [],
  };

  try {
    rm.syncChatResources(chat);
    const byPath = new Map();
    for (const r of chat.resources) { if (r.path) byPath.set(r.path, r); if (r.meta?.originalPath) byPath.set(r.meta.originalPath, r); }

    const expectedPaths = [
      [battlePng, "evidence", "image"],
      [contactSheetPng, "evidence", "image"],
      [manifestJson, "artifact", "file"],
      [qaSummaryJson, "artifact", "file"],
      [reportMd, "doc", "markdown"],
      [assetsDir, "artifact", "dir"],
      [rawGlbsDir, "artifact", "dir"],
      [customArtifactDir, "artifact", "dir"],
      [heroGlb, "artifact", "file"],
      [bundleZip, "artifact", "file"],
      [metricsCsv, "artifact", "file"],
      [cnVideo, "evidence", "video"],
      [ownerNoteMd, "doc", "markdown"],
    ];

    for (const [rawP, kind, subtype] of expectedPaths) {
      const real = fs.realpathSync(rawP);
      const rec = byPath.get(real);
      assert.ok(rec, `Expected resource to be captured: ${rawP}`);
      assert.equal(rec.kind, kind, `kind mismatch for ${rawP}`);
      assert.equal(rec.subtype, subtype, `subtype mismatch for ${rawP}`);
      assert.equal(rec.source, "auto", `source mismatch for ${rawP}`);
      assert.equal(rec.tier, "primary", `tier must be primary for ${rawP}`);
      assert.equal(classifyResourceTier(rec), "primary");
      assert.equal(rec.meta?.explicitFileLink, true, `meta.explicitFileLink missing for ${rawP}`);
      assert.equal(isNoisyAutoResource(rec, { primaryCwd: fs.realpathSync(ws) }), false, `should not be pruned: ${rawP}`);
    }

    // Specific metadata/title/dedupe checks
    const battleRec = byPath.get(fs.realpathSync(battlePng));
    assert.equal(battleRec.meta?.linkText, "桌面战斗截图");
    assert.equal(chat.resources.filter((r) => (r.meta?.originalPath || r.path) === fs.realpathSync(battlePng)).length, 1);

    const manifestRec = byPath.get(fs.realpathSync(manifestJson));
    assert.equal(manifestRec.meta?.linkText, undefined, "basename linkText should be omitted");

    const contactRec = byPath.get(fs.realpathSync(contactSheetPng));
    assert.equal(contactRec.meta?.linkText, "战斗图重复");

    const reportRec = byPath.get(fs.realpathSync(reportMd));
    assert.equal(reportRec.title, "Market QA Final Report", "_dynamicMdTitle should load H1 title");
    assert.equal(reportRec.meta?.linkText, "终版 QA 报告");

    const assetsRec = byPath.get(fs.realpathSync(assetsDir));
    assert.equal(assetsRec.mimeType, "inode/directory");
    assert.equal(assetsRec.rawUrl, "");
    assert.equal(assetsRec.url, "");
    assert.equal(assetsRec.meta?.linkText, "MVP 资源目录");

    // Summary counts include all explicitFileLink primary resources (incl. dirs)
    const summary = rm.computeResourceSummary(chat);
    assert.equal(summary.total, expectedPaths.length);
    assert.equal(summary.primaryTotal, expectedPaths.length);

    // Filtered items must be completely absent
    const filteredPaths = [
      gameSimJs,
      metaStoreJs,
      colabPy,
      agentsMd,
      taskMd,
      pkgJson,
      tsconfigJson,
      configJson,
      metaJson,
      allowJson,
      dotTmpPng,
      nmPng,
      sysDocMd,
      sysPng,
      ws,
      srcUiDir,
      plainDir,
      nmDir,
      missingPng,
    ];
    for (const p of filteredPaths) {
      const target = fs.existsSync(p) ? fs.realpathSync(p) : p;
      assert.equal(byPath.has(target), false, `Expected path to be filtered: ${p}`);
    }

    // Secondary syncChatResources (via fresh ResourceManager simulating restart) must NOT prune anything
    const rm2 = new ResourceManager({
      rootDir,
      brainDirs: [fakeBrain],
      portlessEnabled: false,
      logger: { log() {}, warn() {}, error() {} },
    });
    const beforeCount = chat.resources.length;
    rm2.syncChatResources(chat);
    assert.equal(chat.resources.length, beforeCount, "Secondary sync must retain all explicitFileLink resources");

    // Dismissing an explicitFileLink resource prevents resurrection on next sync
    const removed = rm2.removeChatResource(chat, battleRec.id);
    assert.equal(removed, true);
    rm2.syncChatResources(chat);
    assert.equal(
      chat.resources.some((r) => (r.meta?.originalPath || r.path) === fs.realpathSync(battlePng)),
      false,
      "Dismissed explicitFileLink resource must not resurrect",
    );
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("extractExplicitFileLinkResources deduplicates with write_file and ignores #L code references", () => {
  const rootDir = makeTempDir("wb-file-link-dedupe-");
  const ws = path.join(rootDir, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const reportPath = path.join(ws, "audit-report.md");
  fs.writeFileSync(reportPath, "# Audit Report\n", "utf8");
  const imgPath = path.join(ws, "space shot (1).png");
  fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  try {
    const out = extractExplicitFileLinkResources({
      msg: {
        kind: "member",
        text: [
          `[Audit](<file://${reportPath}>)`,
          `[带空格括号图](file://${imgPath})`,
          `[LineRef](${toFileUrl(reportPath, "#L10-L20")})`,
        ].join("\n"),
      },
      memberCwd: ws,
      primaryCwd: ws,
      memberId: "m1",
      memberLabel: "研发",
      msgTs: 123,
      memoCanonical: (p) => fs.realpathSync(p),
      makeRawFileUrl: (p) => `/raw?p=${encodeURIComponent(p)}`,
    });
    assert.equal(out.length, 2);
    assert.equal(out[0]._dynamicMdTitle, true);
    assert.equal(out[1].candidate.path, fs.realpathSync(imgPath));
    assert.equal(out[1].candidate.meta.linkText, "带空格括号图");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("QA regressions: blocks src/render, project root dirs, and .codex/.claude/.agents system files (incl. resync pruning)", () => {
  const rootDir = makeTempDir("wb-file-link-qa-");
  const ws = path.join(rootDir, "ws");
  const subProj = path.join(rootDir, "yoola-games", "rainbow-island");
  const srcRenderDir = path.join(subProj, "src", "render");
  const srcAssetsJsOnlyDir = path.join(subProj, "src", "assets");
  const srcAssetsRealDir = path.join(subProj, "src", "assets-real");
  const subAssetsDir = path.join(subProj, "public-mvp", "assets");
  const topRendersDir = path.join(subProj, "renders");
  const pyProjDir = path.join(rootDir, "py-svc");
  const codexSkillDir = path.join(rootDir, ".codex", "skills", "demo");
  const claudeRuleDir = path.join(rootDir, ".claude", "rules");
  const agentsSkillDir = path.join(rootDir, ".agents", "skills", "demo");

  for (const d of [
    ws, subProj, srcRenderDir, srcAssetsJsOnlyDir, srcAssetsRealDir,
    subAssetsDir, topRendersDir, pyProjDir, codexSkillDir, claudeRuleDir, agentsSkillDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  fs.writeFileSync(path.join(subProj, "package.json"), "{}", "utf8");
  fs.writeFileSync(path.join(subProj, "FINAL-REPORT.md"), "# Root Report\n", "utf8");
  fs.writeFileSync(path.join(srcRenderDir, "renderer.js"), "export function draw() {}\n", "utf8");
  fs.writeFileSync(path.join(srcAssetsJsOnlyDir, "index.js"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(srcAssetsRealDir, "sprite.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(subAssetsDir, "assets-manifest.json"), "{}", "utf8");
  fs.writeFileSync(path.join(pyProjDir, "pyproject.toml"), "[project]\nname='x'\n", "utf8");
  fs.writeFileSync(path.join(pyProjDir, "OVERVIEW.md"), "# Overview\n", "utf8");
  const codexDoc = path.join(codexSkillDir, "core-constraints.md");
  const claudeDoc = path.join(claudeRuleDir, "guide.md");
  const agentsDoc = path.join(agentsSkillDir, "spec.md");
  fs.writeFileSync(codexDoc, "# Core Constraints\n", "utf8");
  fs.writeFileSync(claudeDoc, "# Guide\n", "utf8");
  fs.writeFileSync(agentsDoc, "# Spec\n", "utf8");

  const rm = new ResourceManager({
    rootDir,
    brainDirs: [],
    portlessEnabled: false,
    logger: { log() {}, warn() {}, error() {} },
  });

  const chat = {
    id: "chat_qa_regressions",
    defaultCwd: ws,
    members: [{ id: "m_dev", role: "dev", label: "dev-core", cwd: ws }],
    timeline: [
      {
        id: "msg_qa_links",
        ts: 1000,
        kind: "member",
        sender: { memberId: "m_dev", role: "dev", label: "dev-core" },
        text: [
          `源码渲染目录：${toFileUrl(srcRenderDir)}`,
          `空资产源码目录：${toFileUrl(srcAssetsJsOnlyDir)}`,
          `含真实图片的源码子目录：${toFileUrl(srcAssetsRealDir)}`,
          `子项目根目录：${toFileUrl(subProj)}`,
          `Python项目根目录：${toFileUrl(pyProjDir)}`,
          `交付资源目录：${toFileUrl(subAssetsDir)} ${toFileUrl(topRendersDir)}`,
          `系统技能文档：${toFileUrl(codexDoc)} ${toFileUrl(claudeDoc)} ${toFileUrl(agentsDoc)}`,
        ].join("\n"),
        workLog: [],
        attachments: [],
      },
    ],
    // Simulate previously persisted noisy explicitFileLink items to verify resync pruning
    resources: [
      {
        id: "res_legacy_src_render",
        dedupeKey: `artifact:path:${fs.realpathSync(srcRenderDir)}`,
        kind: "artifact",
        subtype: "dir",
        title: "render",
        path: fs.realpathSync(srcRenderDir),
        mimeType: "inode/directory",
        source: "auto",
        meta: { explicitFileLink: true },
      },
      {
        id: "res_legacy_proj_root",
        dedupeKey: `artifact:path:${fs.realpathSync(subProj)}`,
        kind: "artifact",
        subtype: "dir",
        title: "rainbow-island",
        path: fs.realpathSync(subProj),
        mimeType: "inode/directory",
        source: "auto",
        meta: { explicitFileLink: true },
      },
      {
        id: "res_legacy_codex_doc",
        dedupeKey: `doc:path:${fs.realpathSync(codexDoc)}`,
        kind: "doc",
        subtype: "markdown",
        title: "core-constraints.md",
        path: fs.realpathSync(codexDoc),
        source: "auto",
        meta: { explicitFileLink: true },
      },
    ],
  };

  try {
    rm.syncChatResources(chat);
    const paths = new Set(chat.resources.map((r) => r.path));

    // Must be filtered and pruned
    for (const blocked of [srcRenderDir, srcAssetsJsOnlyDir, subProj, pyProjDir, codexDoc, claudeDoc, agentsDoc]) {
      const real = fs.realpathSync(blocked);
      assert.equal(paths.has(real), false, `Expected blocked path to be absent: ${blocked}`);
    }
    assert.equal(
      isNoisyAutoResource({ kind: "artifact", subtype: "dir", path: fs.realpathSync(srcRenderDir), source: "auto", meta: { explicitFileLink: true } }, { primaryCwd: fs.realpathSync(ws) }),
      true,
    );
    assert.equal(
      isNoisyAutoResource({ kind: "artifact", subtype: "dir", path: fs.realpathSync(subProj), source: "auto", meta: { explicitFileLink: true } }, { primaryCwd: fs.realpathSync(ws) }),
      true,
    );
    assert.equal(
      isNoisyAutoResource({ kind: "doc", subtype: "markdown", path: fs.realpathSync(codexDoc), source: "auto", meta: { explicitFileLink: true } }, { primaryCwd: fs.realpathSync(ws) }),
      true,
    );

    // Must still be captured
    for (const allowed of [subAssetsDir, topRendersDir, srcAssetsRealDir]) {
      const real = fs.realpathSync(allowed);
      assert.equal(paths.has(real), true, `Expected allowed path to be captured: ${allowed}`);
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
