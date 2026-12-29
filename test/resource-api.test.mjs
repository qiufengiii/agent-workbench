import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "wb-resource-api-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  git(repoDir, ["config", "user.name", "Test User"]);

  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify(
      {
        name: "demo-preview-app",
        scripts: {
          dev: "node server.mjs",
          test: "node --test demo.test.mjs",
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "index.html"),
    "<!doctype html><html><head><title>Demo</title></head><body><main><button id=\"cta\">Click</button></main></body></html>\n",
    "utf8",
  );
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".env.local"), "SECRET=1\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "demo.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'test("math works", () => { assert.equal(2 + 2, 4); });',
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "server.mjs"),
    [
      'import http from "node:http";',
      "const port = Number(process.env.PORT || 0);",
      "const srv = http.createServer((req, res) => {",
      '  if (req.url === "/api/ping") {',
      '    res.writeHead(200, { "Content-Type": "application/json" });',
      '    res.end(JSON.stringify({ pong: true, method: req.method }));',
      "    return;",
      "  }",
      '  if (req.url === "/go") {',
      '    res.writeHead(302, { Location: "/page" });',
      "    res.end();",
      "    return;",
      "  }",
      "  res.writeHead(200, {",
      '    "Content-Type": "text/html; charset=utf-8",',
      '    "X-Frame-Options": "DENY",',
      '    "Content-Security-Policy": "default-src \'self\'; frame-ancestors \'none\'; style-src \'unsafe-inline\'",',
      "  });",
      '  res.end("<!doctype html><html><body><h1 class=\\"hero\\">Preview OK</h1></body></html>");',
      "});",
      'srv.listen(port, "127.0.0.1", () => {',
      '  console.log(`Server listening at http://127.0.0.1:${srv.address().port}`);',
      "});",
      "",
    ].join("\n"),
    "utf8",
  );

  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial commit"]);

  // Create feature branch with a committed change + uncommitted changes + untracked file
  git(repoDir, ["checkout", "-b", "feat/workbench"]);
  fs.writeFileSync(path.join(repoDir, "branch-only.txt"), "committed on feature branch\n", "utf8");
  git(repoDir, ["add", "branch-only.txt"]);
  git(repoDir, ["commit", "-m", "add branch-only file"]);

  fs.writeFileSync(path.join(repoDir, "app.js"), "export const version = 2;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "notes.md"), "# Architecture Notes\n\nHello workbench.\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "sample.mp4"), Buffer.from("0123456789abcdefghij"));
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for condition");
}

function createFakeChatSessionFactory(handler) {
  let seq = 0;
  return (opts) => {
    const id = `fake-conv-${++seq}`;
    return {
      alive: true,
      conversationId: opts.resumeConversationId || id,
      async sendTurn(prompt) {
        const res = await handler({ ...opts, prompt, conversationId: opts.resumeConversationId || id });
        return typeof res === "string"
          ? { conversation_id: opts.resumeConversationId || id, response: res, workLog: [] }
          : { conversation_id: opts.resumeConversationId || id, workLog: [], ...res };
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    };
  };
}

test("End-to-end Resource Workbench API: workspaces, diff, unrestricted files/raw+content+Range, resources CRUD+rerun, preview proxy injection, element attachments & lifecycle cleanup", async () => {
  const rootDir = makeTempDir("wb-res-root-");
  const repoDir = path.join(rootDir, "repo");
  const extraWorkspaceDir = path.join(rootDir, "extra-ws");
  const outsideTmpDir = makeTempDir("wb-outside-dir-");
  const outsideFile = path.join(outsideTmpDir, "outside-note.txt");
  const outsidePng = path.join(outsideTmpDir, "scratch-shot.png");
  const outsideScratchDir = path.join(
    outsideTmpDir,
    ".gemini",
    "antigravity-cli",
    "brain",
    "9a125f92-6e6c-4fd2-adcb-08237939321e",
    "scratch",
  );
  const outsideScratchPng = path.join(outsideScratchDir, "final-01-settings-quota-daily.png");
  const outsideSvg = path.join(outsideScratchDir, "diagram.svg");
  const outsideWebp = path.join(outsideScratchDir, "shot.webp");
  const outsideMd = path.join(outsideScratchDir, "report.markdown");
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  fs.mkdirSync(extraWorkspaceDir, { recursive: true });
  fs.mkdirSync(outsideScratchDir, { recursive: true });
  fs.writeFileSync(outsideFile, "top-secret-outside", "utf8");
  fs.writeFileSync(outsidePng, pngBytes);
  fs.writeFileSync(outsideScratchPng, pngBytes);
  fs.writeFileSync(outsideSvg, '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>', "utf8");
  fs.writeFileSync(outsideWebp, Buffer.from("RIFF\x00\x00\x00\x00WEBP"));
  fs.writeFileSync(outsideMd, "# Scratch Report\nCross-workspace markdown preview.\n", "utf8");
  initTempGitRepo(repoDir);

  const seenPrompts = [];
  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: {
      allowAllSessions: true,
      agent: { cwd: repoDir },
    },
    chatSessionFactory: createFakeChatSessionFactory(async ({ prompt }) => {
      seenPrompts.push(prompt);
      if (prompt.includes("登记资源并启服务")) {
        return {
          response:
            '已产出设计文档并拉起预览。\n```group-actions\n[{"type":"register_resource","kind":"doc","title":"设计方案","path":"' +
            path.join(repoDir, "notes.md").replace(/\\/g, "\\\\") +
            '","summary":"核心架构说明"},{"type":"start_preview_server","mode":"static","label":"Agent Static"}]\n```',
          workLog: [
            {
              kind: "tool",
              toolName: "run_command",
              verb: "Ran",
              target: "node --test demo.test.mjs",
              rawCommand: "node --test demo.test.mjs",
              state: "done",
              exitCode: 0,
              durationMs: 120,
              fullOutput: "✔ math works (1.2ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\n",
            },
          ],
        };
      }
      return "收到元素反馈，已定位样式问题。";
    }),
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    // 1. Create collaboration chat with multiple workspaces + bound MR targetBranch
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Resource Workbench E2E",
          defaultCwd: repoDir,
          initialRoles: [
            { role: "dev", cwd: repoDir },
            { role: "qa", cwd: extraWorkspaceDir },
          ],
        }),
      })
    ).json();
    assert.equal(createRes.ok, true);
    const chatId = createRes.chat.id;

    // Bind an mr_review member with targetBranch="main" to verify auto targetBranch forwarding
    admin.collabChats.getRawChat(chatId).members.push({
      id: "mem_mr_e2e",
      role: "mr_review",
      label: "MR评审",
      roleTag: "MR 评审",
      engine: "mr_gateway",
      status: "reviewing",
      mr: {
        repoId: "42",
        mrId: "101",
        repoName: "demo-preview-app",
        title: "feat: workbench",
        mrUrl: "https://git.example.com/org/demo-preview-app/-/merge_requests/101",
        sourceBranch: "feat/workbench",
        targetBranch: "main",
      },
    });

    // 2. GET /api/chats/:id/workspaces
    const wsRes = await (await fetch(`${base}/api/chats/${chatId}/workspaces`)).json();
    assert.equal(wsRes.ok, true);
    assert.equal(wsRes.workspaces.length, 2);
    assert.ok(wsRes.workspaces.some((w) => w.path === fs.realpathSync(repoDir)));
    assert.ok(wsRes.workspaces.some((w) => w.path === fs.realpathSync(extraWorkspaceDir)));
    assert.ok(wsRes.primaryCwd);

    // 3. GET /api/chats/:id/diff (working + branch)
    const diffWorking = await (
      await fetch(`${base}/api/chats/${chatId}/diff?cwd=${encodeURIComponent(repoDir)}&mode=working`)
    ).json();
    assert.equal(diffWorking.ok, true);
    assert.equal(diffWorking.diff.isGitRepo, true);
    assert.equal(diffWorking.diff.mode, "working");
    assert.ok(diffWorking.diff.files.some((f) => f.path === "app.js" && f.status === "M"));
    assert.ok(diffWorking.diff.files.some((f) => f.path === "notes.md" && f.status === "?"));
    assert.ok(!diffWorking.diff.files.some((f) => f.path === "branch-only.txt"));

    const diffBranch = await (
      await fetch(`${base}/api/chats/${chatId}/diff?cwd=${encodeURIComponent(repoDir)}&mode=branch`)
    ).json();
    assert.equal(diffBranch.ok, true);
    assert.equal(diffBranch.diff.mode, "branch");
    assert.equal(diffBranch.diff.targetBranch, "main");
    assert.ok(diffBranch.diff.files.some((f) => f.path === "branch-only.txt"));
    assert.ok(diffBranch.diff.files.some((f) => f.path === "app.js"));
    assert.ok(diffBranch.diff.files.some((f) => f.path === "notes.md"));

    // 4. Files tree / search / content / raw Range 206 + 416 + 403 traversal guard
    const treeDefault = await (
      await fetch(`${base}/api/chats/${chatId}/files/tree?cwd=${encodeURIComponent(repoDir)}`)
    ).json();
    assert.equal(treeDefault.ok, true);
    assert.ok(treeDefault.tree.entries.some((e) => e.name === "app.js"));
    assert.ok(!treeDefault.tree.entries.some((e) => e.name === ".env.local"));

    const treeHidden = await (
      await fetch(`${base}/api/chats/${chatId}/files/tree?cwd=${encodeURIComponent(repoDir)}&showHidden=1`)
    ).json();
    assert.equal(treeHidden.ok, true);
    assert.ok(treeHidden.tree.entries.some((e) => e.name === ".env.local"));

    const searchRes = await (
      await fetch(`${base}/api/chats/${chatId}/files/search?cwd=${encodeURIComponent(repoDir)}&q=notes`)
    ).json();
    assert.equal(searchRes.ok, true);
    assert.ok(searchRes.results.files.some((f) => f.name === "notes.md"));

    const contentRes = await (
      await fetch(`${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(path.join(repoDir, "notes.md"))}`)
    ).json();
    assert.equal(contentRes.ok, true);
    assert.equal(contentRes.file.kind, "markdown");
    assert.match(contentRes.file.content, /Architecture Notes/);

    // Outside-workspace absolute paths (/tmp, ~/.gemini/.../scratch style) are allowed for preview
    const outsideRawTxt = await fetch(`${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(outsideFile)}`);
    assert.equal(outsideRawTxt.status, 200);
    assert.equal(outsideRawTxt.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(outsideRawTxt.headers.get("cache-control"), "private, max-age=60");
    assert.equal(outsideRawTxt.headers.get("accept-ranges"), "bytes");
    assert.equal(await outsideRawTxt.text(), "top-secret-outside");

    const outsideRawPng = await fetch(
      `${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(outsideScratchPng)}`,
    );
    assert.equal(outsideRawPng.status, 200);
    assert.equal(outsideRawPng.headers.get("content-type"), "image/png");
    assert.equal(outsideRawPng.headers.get("cache-control"), "private, max-age=60");
    assert.deepEqual(Buffer.from(await outsideRawPng.arrayBuffer()), pngBytes);

    const outsideHeadPng = await fetch(
      `${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(outsidePng)}`,
      { method: "HEAD" },
    );
    assert.equal(outsideHeadPng.status, 200);
    assert.equal(outsideHeadPng.headers.get("content-type"), "image/png");
    assert.equal(outsideHeadPng.headers.get("content-length"), String(pngBytes.length));

    const outsideRawWebp = await fetch(`${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(outsideWebp)}`);
    assert.equal(outsideRawWebp.status, 200);
    assert.equal(outsideRawWebp.headers.get("content-type"), "image/webp");

    const outsideRawSvg = await fetch(`${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(outsideSvg)}`);
    assert.equal(outsideRawSvg.status, 200);
    assert.equal(outsideRawSvg.headers.get("content-type"), "image/svg+xml");

    const outsideContentPng = await (
      await fetch(`${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(outsideScratchPng)}`)
    ).json();
    assert.equal(outsideContentPng.ok, true);
    assert.equal(outsideContentPng.file.kind, "image");
    assert.equal(outsideContentPng.file.mimeType, "image/png");

    const outsideContentMd = await (
      await fetch(`${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(outsideMd)}`)
    ).json();
    assert.equal(outsideContentMd.ok, true);
    assert.equal(outsideContentMd.file.kind, "markdown");
    assert.equal(outsideContentMd.file.mimeType, "text/markdown; charset=utf-8");
    assert.match(outsideContentMd.file.content, /Cross-workspace markdown preview/);

    // Outside-workspace tree & search work; relPath escape from cwd still blocked with 403
    const outsideTreeRes = await (
      await fetch(`${base}/api/chats/${chatId}/files/tree?cwd=${encodeURIComponent(outsideScratchDir)}`)
    ).json();
    assert.equal(outsideTreeRes.ok, true);
    assert.ok(outsideTreeRes.tree.entries.some((e) => e.name === "final-01-settings-quota-daily.png"));

    const outsideSearchRes = await (
      await fetch(`${base}/api/chats/${chatId}/files/search?cwd=${encodeURIComponent(outsideScratchDir)}&q=quota`)
    ).json();
    assert.equal(outsideSearchRes.ok, true);
    assert.ok(outsideSearchRes.results.files.some((f) => f.name === "final-01-settings-quota-daily.png"));

    const treeEscapeRes = await fetch(
      `${base}/api/chats/${chatId}/files/tree?cwd=${encodeURIComponent(repoDir)}&path=${encodeURIComponent("../../etc")}`,
    );
    assert.equal(treeEscapeRes.status, 403);

    // Home (~) expansion works without workspace restriction (resolves to homedir directory -> 400 on raw, 200 on tree)
    const homeRawDir = await fetch(`${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent("~")}`);
    assert.equal(homeRawDir.status, 400);
    const homeMissingRes = await fetch(
      `${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent("~/.gemini/antigravity-cli/brain/nonexistent-check-999999/missing.png")}`,
    );
    assert.equal(homeMissingRes.status, 404);

    // Basic input validation: empty/whitespace -> 400, NUL byte -> 403, missing -> 404, directory -> 400
    assert.equal((await fetch(`${base}/api/chats/${chatId}/files/raw?path=`)).status, 400);
    assert.equal((await fetch(`${base}/api/chats/${chatId}/files/raw?path=%20%20`)).status, 400);
    assert.equal((await fetch(`${base}/api/chats/${chatId}/files/content?path=%20%20`)).status, 400);
    assert.equal(
      (await fetch(`${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(`${outsideFile}\0.png`)}`)).status,
      403,
    );
    assert.equal(
      (await fetch(`${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(`${outsideFile}\0.txt`)}`)).status,
      403,
    );
    assert.equal(
      (await fetch(`${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(path.join(outsideTmpDir, "missing.png"))}`)).status,
      404,
    );
    assert.equal(
      (await fetch(`${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(path.join(outsideTmpDir, "missing.txt"))}`)).status,
      404,
    );
    assert.equal(
      (await fetch(`${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(outsideScratchDir)}`)).status,
      400,
    );
    const scratchDirContentResp = await fetch(
      `${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(outsideScratchDir)}`,
    );
    assert.equal(scratchDirContentResp.status, 200);
    const scratchDirBody = await scratchDirContentResp.json();
    assert.equal(scratchDirBody.ok, true);
    assert.equal(scratchDirBody.file.kind, "directory");
    assert.equal(scratchDirBody.file.mimeType, "inode/directory");
    assert.equal(scratchDirBody.file.rawUrl, "");
    assert.ok(Array.isArray(scratchDirBody.file.entries));

    // Raw video Range 206 + 416
    const videoPath = path.join(repoDir, "sample.mp4");
    const rawRange = await fetch(`${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(videoPath)}`, {
      headers: { Range: "bytes=0-9" },
    });
    assert.equal(rawRange.status, 206);
    assert.equal(rawRange.headers.get("content-type"), "video/mp4");
    assert.equal(rawRange.headers.get("content-range"), "bytes 0-9/20");
    assert.equal(await rawRange.text(), "0123456789");

    const rawBadRange = await fetch(`${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(videoPath)}`, {
      headers: { Range: "bytes=50-60" },
    });
    assert.equal(rawBadRange.status, 416);

    // 5. Agent turn (@研发): auto-sync test workLog + register_resource + start_preview_server actions
    const agentTurn = await (
      await fetch(`${base}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "@研发 请登记资源并启服务" }),
      })
    ).json();
    assert.equal(agentTurn.ok, true);

    const listRes1 = await (await fetch(`${base}/api/chats/${chatId}/resources`)).json();
    assert.equal(listRes1.ok, true);
    assert.ok(listRes1.resources.some((r) => r.kind === "doc" && r.title === "设计方案"));
    const testResource = listRes1.resources.find((r) => r.kind === "test");
    assert.ok(testResource, "workLog test command should be auto-extracted into chat.resources");
    // Verify static preview server directory traversal boundary is still enforced (403)
    const agentStaticSrv = listRes1.previewServers.find((s) => s.label === "Agent Static" && s.status === "running");
    assert.ok(agentStaticSrv?.localUrl, "expected running Agent Static preview server localUrl");
    const staticTraversalResp = await fetch(`${agentStaticSrv.localUrl.replace(/\/$/, "")}/..%2F..%2Fetc%2Fpasswd`);
    assert.equal(staticTraversalResp.status, 403);

    // 6. Resources POST (manual + base64 evidence), GET /api/resource-files Range 206, PATCH, rerun, DELETE
    const manualAdd = await (
      await fetch(`${base}/api/chats/${chatId}/resources`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "doc",
          title: "RFC Link",
          url: "https://example.com/docs/rfc-123",
          summary: "External spec",
        }),
      })
    ).json();
    assert.equal(manualAdd.ok, true);
    assert.equal(manualAdd.resource.title, "RFC Link");

    const evidenceBytes = Buffer.from("VIDEO_EVIDENCE_BYTES_0123456789");
    const base64Add = await (
      await fetch(`${base}/api/chats/${chatId}/resources`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "evidence",
          name: "proof.mp4",
          mimeType: "video/mp4",
          title: "回归录屏",
          dataBase64: evidenceBytes.toString("base64"),
          linkedTestId: testResource.id,
        }),
      })
    ).json();
    assert.equal(base64Add.ok, true);
    assert.match(base64Add.resource.url, /^\/api\/resource-files\//);

    // Serve uploaded evidence via /api/resource-files/:chatId/:fileName with Range 206
    const evRange = await fetch(`${base}${base64Add.resource.url}`, {
      headers: { Range: "bytes=0-13" },
    });
    assert.equal(evRange.status, 206);
    assert.equal(evRange.headers.get("content-type"), "video/mp4");
    assert.equal(await evRange.text(), "VIDEO_EVIDENCE");

    // PATCH resource
    const patched = await (
      await fetch(`${base}/api/chats/${chatId}/resources/${encodeURIComponent(manualAdd.resource.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: true, summary: "Updated summary" }),
      })
    ).json();
    assert.equal(patched.ok, true);
    assert.equal(patched.resource.pinned, true);
    assert.equal(patched.resource.summary, "Updated summary");

    // POST rerun test resource (actually executes `node --test demo.test.mjs` in repoDir!)
    const rerunRes = await (
      await fetch(`${base}/api/chats/${chatId}/resources/${encodeURIComponent(testResource.id)}/rerun`, {
        method: "POST",
      })
    ).json();
    assert.equal(rerunRes.ok, true);
    assert.equal(rerunRes.resource.status, "passed");
    assert.equal(rerunRes.resource.exitCode, 0);
    assert.equal(rerunRes.resource.testStats?.passed, 1);

    // DELETE resource
    const delRes = await (
      await fetch(`${base}/api/chats/${chatId}/resources/${encodeURIComponent(manualAdd.resource.id)}`, {
        method: "DELETE",
      })
    ).json();
    assert.equal(delRes.ok, true);
    assert.equal(delRes.removed, true);
    assert.ok(!delRes.resources.some((r) => r.id === manualAdd.resource.id));

    // 7. Preview server detect / start (command) / logs / proxy HTML injection & header stripping / restart / stop
    const detectRes = await (
      await fetch(`${base}/api/chats/${chatId}/preview-servers?cwd=${encodeURIComponent(repoDir)}`)
    ).json();
    assert.equal(detectRes.ok, true);
    assert.equal(detectRes.detected.hasStaticIndex, true);
    assert.ok(detectRes.detected.scripts.some((s) => s.name === "dev"));

    const startedCmd = await (
      await fetch(`${base}/api/chats/${chatId}/preview-servers/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: repoDir,
          mode: "command",
          command: "node server.mjs",
          label: "Demo HTTP Server",
        }),
      })
    ).json();
    assert.equal(startedCmd.ok, true);
    const sid = startedCmd.server.id;
    assert.equal(startedCmd.server.status, "running");
    assert.match(startedCmd.server.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const logsRes = await (
      await fetch(`${base}/api/chats/${chatId}/preview-servers/${encodeURIComponent(sid)}/logs`)
    ).json();
    assert.equal(logsRes.ok, true);
    assert.equal(logsRes.serverId, sid);
    assert.equal(logsRes.status, "running");
    assert.ok(Array.isArray(logsRes.logs) && logsRes.logs.length > 0);

    // Proxy without trailing slash -> 302 redirect to trailing slash
    const proxyNoSlash = await fetch(`${base}/api/preview-proxy/${encodeURIComponent(sid)}`, {
      redirect: "manual",
    });
    assert.equal(proxyNoSlash.status, 302);
    assert.equal(proxyNoSlash.headers.get("location"), `/api/preview-proxy/${encodeURIComponent(sid)}/`);

    // Proxy HTML -> strips X-Frame-Options & frame-ancestors, injects Shadow DOM inspector
    const proxyHtmlResp = await fetch(`${base}/api/preview-proxy/${encodeURIComponent(sid)}/`);
    assert.equal(proxyHtmlResp.status, 200);
    assert.equal(proxyHtmlResp.headers.get("x-frame-options"), null);
    const csp = proxyHtmlResp.headers.get("content-security-policy") || "";
    assert.ok(!/frame-ancestors/i.test(csp), `frame-ancestors should be stripped, got: ${csp}`);
    assert.match(csp, /default-src 'self'/);
    const proxyHtml = await proxyHtmlResp.text();
    assert.match(proxyHtml, /Preview OK/);
    assert.match(proxyHtml, /data-[a-z]+-inspector="1"/);
    assert.match(proxyHtml, /[a-z]+-inspect-mode/);
    assert.match(proxyHtml, /[a-z]+-element-picked/);
    assert.match(proxyHtml, /补充修改意见（可选）\.\.\./);
    assert.match(proxyHtml, /加入对话框/);

    // Proxy redirect rewriting & JSON POST passthrough
    const proxyRedir = await fetch(`${base}/api/preview-proxy/${encodeURIComponent(sid)}/go`, {
      redirect: "manual",
    });
    assert.equal(proxyRedir.status, 302);
    assert.equal(proxyRedir.headers.get("location"), `/api/preview-proxy/${encodeURIComponent(sid)}/page`);

    const proxyJson = await (
      await fetch(`${base}/api/preview-proxy/${encodeURIComponent(sid)}/api/ping`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      })
    ).json();
    assert.equal(proxyJson.pong, true);
    assert.equal(proxyJson.method, "POST");

    // Restart & Stop preview server
    const restarted = await (
      await fetch(`${base}/api/chats/${chatId}/preview-servers/${encodeURIComponent(sid)}/restart`, {
        method: "POST",
      })
    ).json();
    assert.equal(restarted.ok, true);
    assert.equal(restarted.server.id, sid);
    assert.equal(restarted.server.status, "running");

    const stopped = await (
      await fetch(`${base}/api/chats/${chatId}/preview-servers/${encodeURIComponent(sid)}/stop`, {
        method: "POST",
      })
    ).json();
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);

    // Stopped preview server must NOT be proxied (prevents forwarding to rebound port)
    const stoppedProxyResp = await fetch(`${base}/api/preview-proxy/${encodeURIComponent(sid)}/`);
    assert.equal(stoppedProxyResp.status, 503);
    const stoppedProxyJson = await stoppedProxyResp.json();
    assert.equal(stoppedProxyJson.ok, false);
    assert.match(stoppedProxyJson.error, /not active/i);

    // 8. kind: "element" attachment persistence & Agent prompt formatting
    const shotRes = await (
      await fetch(`${base}/api/attachments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "element-crop.png",
          mimeType: "image/png",
          dataBase64: Buffer.from("fake-png-bytes").toString("base64"),
        }),
      })
    ).json();
    assert.equal(shotRes.ok, true);

    const elMsgRes = await (
      await fetch(`${base}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "",
          attachments: [
            {
              id: "el_pick_1",
              kind: "element",
              name: "h1.hero",
              pageUrl: "http://127.0.0.1:5173/",
              pageTitle: "Demo",
              selector: "h1.hero",
              domPath: "body > h1.hero",
              tagName: "H1",
              textSnippet: "Preview OK",
              outerHTMLSnippet: '<h1 class="hero">Preview OK</h1>',
              rect: { x: 24, y: 32, width: 240, height: 48 },
              computedStyles: { color: "rgb(255, 255, 255)", fontSize: "32px" },
              userNote: "把主标题字体调小到 24px",
              screenshotPath: shotRes.attachment.path,
              screenshotUrl: shotRes.attachment.url,
            },
          ],
        }),
      })
    ).json();
    assert.equal(elMsgRes.ok, true);
    assert.equal(elMsgRes.ownerEntry.attachments.length, 1);
    assert.equal(elMsgRes.ownerEntry.attachments[0].kind, "element");
    assert.equal(elMsgRes.ownerEntry.attachments[0].selector, "h1.hero");
    assert.equal(elMsgRes.ownerEntry.attachments[0].screenshotPath, shotRes.attachment.path);

    const lastPrompt = seenPrompts[seenPrompts.length - 1];
    assert.match(lastPrompt, /h1\.hero/);
    assert.match(lastPrompt, /240×48/);
    assert.match(lastPrompt, /把主标题字体调小到 24px/);
    assert.ok(lastPrompt.includes(shotRes.attachment.path));

    // 9. Auto-cleanup of preview servers on chat archive AND chat delete
    // 9a. Archive chat -> reaps running "Agent Static" preview server
    const runningBeforeArchive = admin.resourceManager
      .listPreviewServers(chatId)
      .find((s) => s.status === "running");
    assert.ok(runningBeforeArchive, "expected a running preview server before archive");
    const archivedServerUrl = runningBeforeArchive.url;

    const archRes = await (
      await fetch(`${base}/api/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "archived" }),
      })
    ).json();
    assert.equal(archRes.ok, true);

    await waitFor(() => admin.resourceManager.listPreviewServers(chatId).length === 0);
    await assert.rejects(() => fetch(archivedServerUrl));

    // 9b. Second chat -> start command server -> delete chat -> reaps server cleanly
    const chat2Res = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Delete Cleanup Chat", defaultCwd: repoDir }),
      })
    ).json();
    const chat2Id = chat2Res.chat.id;
    const srv2 = await (
      await fetch(`${base}/api/chats/${chat2Id}/preview-servers/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: repoDir, mode: "command", command: "node server.mjs", label: "Temp Srv" }),
      })
    ).json();
    assert.equal(srv2.ok, true);
    assert.equal(srv2.server.status, "running");
    const srv2Url = srv2.server.url;
    assert.equal((await fetch(srv2Url)).status, 200);

    const delChatRes = await (
      await fetch(`${base}/api/chats/${chat2Id}`, { method: "DELETE" })
    ).json();
    assert.equal(delChatRes.ok, true);
    assert.equal(delChatRes.deleted, true);
    assert.equal(admin.resourceManager.listPreviewServers(chat2Id).length, 0);
    await assert.rejects(() => fetch(srv2Url));
  } finally {
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(outsideTmpDir, { recursive: true, force: true });
  }
});

test("Per-chat previewDomain binding, unsafe pnpm run dev rejection, bind-port + preview-proxy, and bind_preview_port action", async () => {
  const rootDir = makeTempDir("wb-domain-api-test-");
  const unsafeRepoDir = path.join(rootDir, "monorepo-web");
  fs.mkdirSync(unsafeRepoDir, { recursive: true });
  fs.writeFileSync(
    path.join(unsafeRepoDir, "package.json"),
    JSON.stringify(
      {
        name: "demo-monorepo",
        workspaces: ["apps/*"],
        scripts: {
          dev: 'concurrently "portless dev.demo.example.test pnpm --filter web dev --open" "pnpm --filter api dev"',
          "preview:web": "node preview.mjs",
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(unsafeRepoDir, "index.html"),
    "<!doctype html><html><body><p>Static fallback</p></body></html>\n",
    "utf8",
  );

  // Spin up an independent local HTTP app (simulating an app already started by @研发 on a free port)
  const externalApp = http.createServer((req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "X-Frame-Options": "SAMEORIGIN",
    });
    res.end("<!doctype html><html><body><div id=\"bound-app\">Bound Port OK</div></body></html>");
  });
  await new Promise((r) => externalApp.listen(0, "127.0.0.1", r));
  const externalPort = externalApp.address().port;

  const portlessCalls = [];
  const seenPrompts = [];
  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: true,
    portlessRunner: async (args, env) => {
      portlessCalls.push({ args: [...args], env: { ...env } });
      return { code: 0, stdout: "ok", stderr: "" };
    },
    initialConfig: {
      allowAllSessions: true,
      agent: { cwd: unsafeRepoDir },
      preview: {
        domainSuffix: "dev.example.test",
        usePortless: true,
        repoCommands: {},
      },
    },
    chatSessionFactory: createFakeChatSessionFactory(async ({ prompt }) => {
      seenPrompts.push(prompt);
      if (prompt.includes("绑定端口动作测试")) {
        return (
          '已将服务端口绑定到本对话域名。\n```group-actions\n[{"type":"bind_preview_port","port":' +
          externalPort +
          ',"label":"Agent Bound App"}]\n```'
        );
      }
      return "收到";
    }),
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    // 1. Auto-assigned unique previewDomain on chat creation
    const c1 = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "MR !504 Demo Preview", defaultCwd: unsafeRepoDir }),
      })
    ).json();
    assert.equal(c1.ok, true);
    assert.match(c1.chat.previewDomain, /^[a-z0-9-]+\.dev\.example\.test$/);
    assert.equal(c1.chat.previewUrl, `https://${c1.chat.previewDomain}`);

    const c2 = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "MR !504 Demo Preview", defaultCwd: unsafeRepoDir }),
      })
    ).json();
    assert.equal(c2.ok, true);
    assert.notEqual(c2.chat.previewDomain, c1.chat.previewDomain, "active chats must get unique default domains");

    // 2. PATCH /api/chats/:id updates, validates (400), and prevents collisions (409)
    const badPatch = await fetch(`${base}/api/chats/${c1.chat.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ previewDomain: "bad domain/with spaces" }),
    });
    assert.equal(badPatch.status, 400);

    const collidePatch = await fetch(`${base}/api/chats/${c2.chat.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ previewDomain: c1.chat.previewDomain }),
    });
    assert.equal(collidePatch.status, 409);

    const okPatch = await (
      await fetch(`${base}/api/chats/${c1.chat.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ previewDomain: "https://my-demo-fix.dev.example.test/" }),
      })
    ).json();
    assert.equal(okPatch.ok, true);
    assert.equal(okPatch.chat.previewDomain, "my-demo-fix.dev.example.test");
    assert.equal(okPatch.chat.previewUrl, "https://my-demo-fix.dev.example.test");

    // 3. GET /api/chats/:id/preview-servers blocks unsafe default `dev` script & exposes previewDomain
    const detectedRes = await (
      await fetch(`${base}/api/chats/${c1.chat.id}/preview-servers?cwd=${encodeURIComponent(unsafeRepoDir)}`)
    ).json();
    assert.equal(detectedRes.ok, true);
    assert.equal(detectedRes.previewDomain, "my-demo-fix.dev.example.test");
    assert.ok(!detectedRes.detected.scripts.some((s) => s.name === "dev"), "unsafe dev script must not be in safe scripts");
    assert.ok(detectedRes.detected.blockedScripts.some((s) => s.name === "dev"), "unsafe dev script must be in blockedScripts");

    // 4. POST /api/chats/:id/preview-servers/start rejects naive `pnpm run dev` with 400
    const blockedStart = await fetch(`${base}/api/chats/${c1.chat.id}/preview-servers/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: unsafeRepoDir, mode: "command", command: "pnpm run dev" }),
    });
    assert.equal(blockedStart.status, 400);
    const blockedBody = await blockedStart.json();
    assert.equal(blockedBody.ok, false);

    // 5. mode: "bind-port" binds existing local port to chat previewDomain & works through /api/preview-proxy/:sid/
    const bindRes = await (
      await fetch(`${base}/api/chats/${c1.chat.id}/preview-servers/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "bind-port",
          port: externalPort,
          label: "Manual Bound Port",
        }),
      })
    ).json();
    assert.equal(bindRes.ok, true);
    assert.equal(bindRes.server.mode, "bind-port");
    assert.equal(bindRes.server.port, externalPort);
    assert.equal(bindRes.server.domain, "my-demo-fix.dev.example.test");
    assert.equal(bindRes.server.localUrl, `http://127.0.0.1:${externalPort}`);

    // Proxy must connect to 127.0.0.1:externalPort even when srv.url is https://<previewDomain> (no port in url!)
    const proxResp = await fetch(`${base}/api/preview-proxy/${encodeURIComponent(bindRes.server.id)}/`);
    assert.equal(proxResp.status, 200);
    assert.equal(proxResp.headers.get("x-frame-options"), null);
    const proxHtml = await proxResp.text();
    assert.match(proxHtml, /Bound Port OK/);
    assert.match(proxHtml, /data-[a-z]+-inspector="1"/);

    // Stop unbinds cleanly
    const stopBind = await (
      await fetch(`${base}/api/chats/${c1.chat.id}/preview-servers/${encodeURIComponent(bindRes.server.id)}/stop`, {
        method: "POST",
      })
    ).json();
    assert.equal(stopBind.ok, true);
    assert.equal(stopBind.stopped, true);

    // 6. Agent `bind_preview_port` group-action + role prompt includes dedicated preview domain & prohibition on pnpm run dev
    const msgRes = await (
      await fetch(`${base}/api/chats/${c1.chat.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "请执行绑定端口动作测试" }),
      })
    ).json();
    assert.equal(msgRes.ok, true);
    assert.ok(seenPrompts.some((p) => p.includes("https://my-demo-fix.dev.example.test") && p.includes("pnpm run dev")));

    const afterActionServers = admin.resourceManager.listPreviewServers(c1.chat.id);
    const boundByAgent = afterActionServers.find((s) => s.label === "Agent Bound App" && s.status === "running");
    assert.ok(boundByAgent, "bind_preview_port action should create an active bind-port preview server");
    assert.equal(boundByAgent.port, externalPort);
    assert.equal(boundByAgent.domain, "my-demo-fix.dev.example.test");
  } finally {
    await admin.stop();
    await new Promise((r) => externalApp.close(r));
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Agent Browser Control & Live Telemetry API: telemetry ingest, console/network filters, SSE browser_cmd roundtrip, screenshot persistence, proxy script injection & env vars", async () => {
  const rootDir = makeTempDir("wb-browser-api-test-");
  const appDir = path.join(rootDir, "app");
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(
    path.join(appDir, "index.html"),
    "<!doctype html><html><head><title>App</title></head><body><button id=\"go\">Go</button></body></html>",
    "utf8",
  );

  const capturedSessionEnvs = [];
  const capturedPrompts = [];
  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: { allowAllSessions: true, agent: { cwd: appDir } },
    chatSessionFactory: createFakeChatSessionFactory(async (opts) => {
      capturedSessionEnvs.push(opts.env);
      capturedPrompts.push(opts.prompt);
      if (opts.prompt.includes("打开页面动作")) {
        return '已在浏览器中打开。\n```group-actions\n[{"type":"browser_open","url":"http://127.0.0.1:41234/demo"}]\n```';
      }
      return "收到";
    }),
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  // Helper to open a real SSE stream and collect named events
  let sseReq = null;
  const sseEvents = [];
  const openSse = () =>
    new Promise((resolve, reject) => {
      sseReq = http.get(`${base}/api/events`, (res) => {
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let sep;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const rawBlock = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            let eventName = "message";
            const dataLines = [];
            for (const line of rawBlock.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length) {
              try {
                sseEvents.push({ event: eventName, data: JSON.parse(dataLines.join("\n")) });
              } catch {}
            }
          }
        });
        resolve(res);
      });
      sseReq.on("error", reject);
    });

  try {
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Browser Control E2E", defaultCwd: appDir }),
      })
    ).json();
    assert.equal(createRes.ok, true);
    const chatId = createRes.chat.id;
    assert.ok(createRes.chat.browserSummary);

    // 1. No connected UI -> /browser/command returns 503
    const noUiResp = await fetch(`${base}/api/chats/${chatId}/browser/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "click", params: { selector: "#go" } }),
    });
    assert.equal(noUiResp.status, 503);

    // 2. Connect SSE client & ingest telemetry (console + network + navState)
    await openSse();
    await waitFor(() => sseEvents.some((e) => e.event === "status"));

    const telRes = await (
      await fetch(`${base}/api/chats/${chatId}/browser/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          navState: { url: "https://demo.dev.example.test/app", title: "Demo App", loading: false },
          events: [
            { category: "console", level: "log", text: "App mounted", ts: Date.now() - 200 },
            { category: "console", level: "error", text: "TypeError: Cannot read properties of undefined", ts: Date.now() - 100 },
            {
              category: "network",
              kind: "fetch",
              method: "GET",
              url: "https://demo.dev.example.test/api/ok",
              status: 200,
              ok: true,
              failed: false,
              durationMs: 12,
              ts: Date.now() - 90,
            },
            {
              category: "network",
              kind: "fetch",
              method: "POST",
              url: "https://demo.dev.example.test/api/submit",
              status: 502,
              ok: false,
              failed: true,
              durationMs: 45,
              responseBodyPreview: '{"error":"upstream timeout"}',
              ts: Date.now() - 50,
            },
          ],
        }),
      })
    ).json();
    assert.equal(telRes.ok, true);
    assert.equal(telRes.summary.errorCount, 1);
    assert.equal(telRes.summary.failedNetworkCount, 1);

    await waitFor(() => sseEvents.some((e) => e.event === "browser_telemetry" && e.data.chatId === chatId));

    // 3. GET console & network with filters + state summary
    const errLogs = await (
      await fetch(`${base}/api/chats/${chatId}/browser/console?level=error&q=TypeError`)
    ).json();
    assert.equal(errLogs.ok, true);
    assert.equal(errLogs.entries.length, 1);
    assert.match(errLogs.entries[0].text, /TypeError/);

    const failedNet = await (
      await fetch(`${base}/api/chats/${chatId}/browser/network?failed=1&status=5xx`)
    ).json();
    assert.equal(failedNet.ok, true);
    assert.equal(failedNet.entries.length, 1);
    assert.equal(failedNet.entries[0].status, 502);

    const stateCached = await (await fetch(`${base}/api/chats/${chatId}/browser/state`)).json();
    assert.equal(stateCached.ok, true);
    assert.equal(stateCached.summary.url, "https://demo.dev.example.test/app");

    // 4. Interactive /browser/command -> SSE browser_cmd -> /browser/command-result roundtrip (including screenshot PNG persistence!)
    const fakePngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64");
    const shotCmdPromise = fetch(`${base}/api/chats/${chatId}/browser/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "screenshot", params: { title: "首页异常截图" } }),
    }).then((r) => r.json());

    await waitFor(() => sseEvents.some((e) => e.event === "browser_cmd" && e.data.action === "screenshot"));
    const shotEvt = sseEvents.find((e) => e.event === "browser_cmd" && e.data.action === "screenshot");
    assert.equal(shotEvt.data.chatId, chatId);

    const resAck = await (
      await fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cmdId: shotEvt.data.cmdId,
          ok: true,
          result: {
            dataBase64: fakePngBase64,
            url: "https://demo.dev.example.test/app",
            title: "Demo App",
          },
        }),
      })
    ).json();
    assert.equal(resAck.ok, true);
    assert.equal(resAck.matched, true);

    const shotCmdRes = await shotCmdPromise;
    assert.equal(shotCmdRes.ok, true);
    assert.ok(shotCmdRes.result.path && fs.existsSync(shotCmdRes.result.path));
    assert.match(shotCmdRes.result.url, /^\/api\/resource-files\//);
    assert.ok(shotCmdRes.result.resourceId);

    // Verify saved screenshot is readable via /api/resource-files/
    const savedImgResp = await fetch(`${base}${shotCmdRes.result.url}`);
    assert.equal(savedImgResp.status, 200);
    assert.equal(savedImgResp.headers.get("content-type"), "image/png");

    // 5. GET /browser/state?live=1 dispatches live "state" command over SSE
    const liveStatePromise = fetch(`${base}/api/chats/${chatId}/browser/state?live=1`).then((r) => r.json());
    await waitFor(() => sseEvents.some((e) => e.event === "browser_cmd" && e.data.action === "state"));
    const stateEvt = sseEvents.find((e) => e.event === "browser_cmd" && e.data.action === "state");
    await fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cmdId: stateEvt.data.cmdId,
        ok: true,
        result: { url: "https://demo.dev.example.test/app", title: "Demo App", interactiveCount: 5 },
      }),
    });
    const liveState = await liveStatePromise;
    assert.equal(liveState.ok, true);
    assert.equal(liveState.interactiveCount, 5);

    // 6. DELETE console & network logs
    const delCon = await (await fetch(`${base}/api/chats/${chatId}/browser/console`, { method: "DELETE" })).json();
    assert.equal(delCon.ok, true);
    assert.equal(delCon.summary.consoleTotal, 0);

    const delNet = await (await fetch(`${base}/api/chats/${chatId}/browser/network`, { method: "DELETE" })).json();
    assert.equal(delNet.ok, true);
    assert.equal(delNet.summary.networkTotal, 0);

    // 7. Proxied HTML injects BOTH telemetry+cmd script AND inspector script
    const staticSrv = await (
      await fetch(`${base}/api/chats/${chatId}/preview-servers/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: appDir, mode: "static", label: "Telemetry Static" }),
      })
    ).json();
    assert.equal(staticSrv.ok, true);
    const proxHtml = await (await fetch(`${base}/api/preview-proxy/${encodeURIComponent(staticSrv.server.id)}/`)).text();
    assert.match(proxHtml, /data-[a-z]+-telemetry="1"/);
    assert.match(proxHtml, /[a-z]+-browser-telemetry/);
    assert.match(proxHtml, /[a-z]+-browser-cmd/);
    assert.match(proxHtml, /[a-z]+-browser-cmd-result/);
    assert.match(proxHtml, /data-[a-z]+-inspector="1"/);
    assert.match(proxHtml, /ev\.origin !== window\.location\.origin/);
    assert.ok(!/postMessage\([^)]*,\s*"\*"\)/.test(proxHtml), "proxied scripts must not use wildcard postMessage targetOrigin");
    assert.match(proxHtml, /event-stream/);
    assert.match(proxHtml, /argsPreview:\s*text/);
    assert.match(proxHtml, /__[a-z]+AgentCursor/);
    assert.match(proxHtml, /__[a-z]+_agent_cursor_host__/);
    assert.match(proxHtml, /hideImmediate/);
    // Verify injected telemetry+cmd and inspector JS blocks parse cleanly as valid JavaScript
    const injectedScripts = [...proxHtml.matchAll(/<script data-[a-z]+-(?:telemetry|inspector)="1">([\s\S]*?)<\/script>/g)];
    assert.equal(injectedScripts.length, 2);
    for (const m of injectedScripts) {
      assert.doesNotThrow(() => new Function(m[1]));
    }

    // 8. Agent session env injection (WORKBENCH_BRIDGE_URL, WORKBENCH_CHAT_ID, WORKBENCH_PREVIEW_DOMAIN, WORKBENCH_BROWSER_CTL) + browser_open action
    const navCmdCheck = waitFor(() => sseEvents.some((e) => e.event === "browser_cmd" && e.data.action === "navigate"));
    const turnPromise = fetch(`${base}/api/chats/${chatId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "测试打开页面动作" }),
    }).then((r) => r.json());

    await navCmdCheck;
    const navEvt = sseEvents.find((e) => e.event === "browser_cmd" && e.data.action === "navigate");
    await fetch(`${base}/api/chats/${chatId}/browser/command-result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cmdId: navEvt.data.cmdId, ok: true, result: { url: navEvt.data.params.url, title: "Demo" } }),
    });
    const turnRes = await turnPromise;
    assert.equal(turnRes.ok, true);

    assert.ok(capturedSessionEnvs.length >= 1);
    const env = capturedSessionEnvs[0];
    const getEnvBySuffix = (obj, preferred, suffix) => {
      if (obj && preferred in obj) return obj[preferred];
      const key = Object.keys(obj || {}).find((k) => k.endsWith(suffix));
      return key ? obj[key] : undefined;
    };
    const bridgeUrlEnv = getEnvBySuffix(env, "WORKBENCH_BRIDGE_URL", "_BRIDGE_URL");
    const chatIdEnv = getEnvBySuffix(env, "WORKBENCH_CHAT_ID", "_CHAT_ID");
    const previewDomainEnv = getEnvBySuffix(env, "WORKBENCH_PREVIEW_DOMAIN", "_PREVIEW_DOMAIN");
    const browserCtlEnv = getEnvBySuffix(env, "WORKBENCH_BROWSER_CTL", "_BROWSER_CTL");
    assert.equal(bridgeUrlEnv, base);
    assert.equal(chatIdEnv, chatId);
    assert.equal(previewDomainEnv, createRes.chat.previewDomain);
    assert.ok(browserCtlEnv && browserCtlEnv.endsWith(path.join("src", "browser-ctl.mjs")));
    assert.ok(fs.existsSync(browserCtlEnv), "BROWSER_CTL must point to an existing executable script");
    assert.match(capturedPrompts[0], /_BROWSER_CTL/);
    assert.match(capturedPrompts[0], /console --level error/);
    assert.match(capturedPrompts[0], /network --failed/);

    // Live CLI smoke test using the exact injected env vars!
    const cleanParentEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => !/_(BRIDGE_URL|CHAT_ID|PREVIEW_DOMAIN|BROWSER_CTL)$/i.test(k),
      ),
    );
    const { stdout: cliOut } = await execFileAsync(process.execPath, [browserCtlEnv, "state"], {
      env: { ...cleanParentEnv, ...env },
      encoding: "utf8",
    });
    const cliJson = JSON.parse(cliOut);
    assert.equal(cliJson.ok, true);

    // 9. Deleting chat clears browser telemetry
    await fetch(`${base}/api/chats/${chatId}`, { method: "DELETE" });
    assert.equal(admin.browserBridge.getSummary(chatId).consoleTotal, 0);
  } finally {
    try { sseReq?.destroy(); } catch {}
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Resource API noise filtering: filters noisy workLog/URLs while keeping explicit register_resource, manual entries, preview domains, and normalized tests", async () => {
  const rootDir = makeTempDir("wb-res-noise-api-");
  const repoDir = path.join(rootDir, "repo");
  initTempGitRepo(repoDir);
  const agentsPath = path.join(repoDir, "AGENTS.md");
  const readmePath = path.join(repoDir, "README.md");
  const designPath = path.join(repoDir, "DESIGN.md");
  fs.writeFileSync(agentsPath, "# AGENTS\n", "utf8");
  fs.writeFileSync(readmePath, "# README\n", "utf8");
  fs.writeFileSync(designPath, "# 正式方案\n", "utf8");

  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: {
      allowAllSessions: true,
      agent: { cwd: repoDir },
    },
    chatSessionFactory: createFakeChatSessionFactory(async () => ({
      response:
        '已完成排查，预览地址 https://calm-demo.localhost ，接口调试 curl http://127.0.0.1:18766/api/chats 和 http://localhost:3000/health 。\n' +
        '```group-actions\n[{"type":"register_resource","kind":"doc","title":"显式说明文档","path":"' +
        readmePath.replace(/\\/g, "\\\\") +
        '","summary":"手动登记的 README"}]\n```',
      workLog: [
        { kind: "tool", toolName: "edit_file", rawPath: agentsPath, verb: "Edited" },
        { kind: "tool", toolName: "write_file", rawPath: designPath, verb: "Wrote" },
        { kind: "tool", toolName: "run_command", rawCommand: `rg -n "vitest" src/`, exitCode: 0, fullOutput: "match\n" },
        { kind: "tool", toolName: "run_command", rawCommand: `node -e "console.log('ok')"`, exitCode: 0, fullOutput: "http://127.0.0.1:18765/\n" },
        {
          kind: "tool",
          toolName: "run_command",
          rawCommand: "cd /tmp/app && node --test demo.test.mjs",
          exitCode: 0,
          fullOutput: "ℹ tests 1\nℹ pass 1\nℹ fail 0\n",
        },
      ],
    })),
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Noise Filter API Test", defaultCwd: repoDir, initialRoles: [{ role: "dev", cwd: repoDir }] }),
      })
    ).json();
    assert.equal(createRes.ok, true);
    const chatId = createRes.chat.id;

    const msgRes = await (
      await fetch(`${base}/api/chats/${chatId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "@研发 请执行排查并输出方案" }),
      })
    ).json();
    assert.equal(msgRes.ok, true);

    const listRes = await (await fetch(`${base}/api/chats/${chatId}/resources`)).json();
    assert.equal(listRes.ok, true);
    const items = listRes.resources;

    assert.ok(!items.some((r) => r.path && r.path.endsWith("AGENTS.md")), "AGENTS.md edit must not be auto-collected");
    assert.ok(!items.some((r) => r.url && /18765|18766|\/health|\/api\//.test(r.url)), "Noisy debug/health/admin URLs must be filtered");
    assert.ok(!items.some((r) => r.kind === "test" && /rg\b|node\s+-e/.test(r.command || "")), "Diagnostic commands must not be captured");

    const explicitDoc = items.find((r) => r.title === "显式说明文档");
    assert.ok(explicitDoc && explicitDoc.source === "agent" && explicitDoc.tier === "primary");
    const designDoc = items.find((r) => r.title === "正式方案");
    assert.ok(designDoc && designDoc.tier === "primary");
    const previewUrl = items.find((r) => r.url === "https://calm-demo.localhost/");
    assert.ok(previewUrl && previewUrl.tier === "primary");
    const testItem = items.find((r) => r.kind === "test");
    assert.ok(testItem && testItem.title === "单测 · demo.test.mjs" && testItem.tier === "secondary");
  } finally {
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Resource API directory preview: normalizes new & legacy dir resources, returns 200 directory payload on /files/content, keeps /files/raw 400 and /files/tree 403", async () => {
  const rootDir = makeTempDir("wb-dir-api-");
  const repoDir = path.join(rootDir, "repo");
  const outsideDir = path.join(rootDir, "outside-artifacts");
  const outsideSub = path.join(outsideDir, "nested");
  const symlinkDir = path.join(rootDir, "outside-link");
  const pngLikeDir = path.join(outsideDir, "gallery.png");
  initTempGitRepo(repoDir);
  fs.mkdirSync(outsideSub, { recursive: true });
  fs.mkdirSync(pngLikeDir, { recursive: true });
  fs.writeFileSync(path.join(outsideSub, "report.md"), "# Nested Report\n", "utf8");
  fs.writeFileSync(path.join(outsideDir, ".env.local"), "A=1\n", "utf8");
  fs.symlinkSync(outsideDir, symlinkDir);

  const admin = createAdminServer({
    rootDir,
    configPath: path.join(rootDir, "config.json"),
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    portlessEnabled: false,
    initialConfig: {
      allowAllSessions: true,
      agent: { cwd: repoDir },
    },
    chatSessionFactory: createFakeChatSessionFactory(async () => "ok"),
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    const createRes = await (
      await fetch(`${base}/api/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Dir Preview API Test", defaultCwd: repoDir, initialRoles: [{ role: "dev", cwd: repoDir }] }),
      })
    ).json();
    assert.equal(createRes.ok, true);
    const chatId = createRes.chat.id;

    // 1. POST directory resource (even with kind=doc, trailing slash, symlink)
    const addRes = await (
      await fetch(`${base}/api/chats/${chatId}/resources`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "doc", path: `${symlinkDir}/` }),
      })
    ).json();
    assert.equal(addRes.ok, true);
    assert.equal(addRes.resource.subtype, "dir");
    assert.equal(addRes.resource.mimeType, "inode/directory");
    assert.equal(addRes.resource.rawUrl, "");
    assert.equal(addRes.resource.url, "");
    assert.equal(addRes.resource.path, fs.realpathSync(outsideDir));

    // 2. Inject legacy persisted directory resource and confirm GET /resources normalizes it
    admin.collabChats.getRawChat(chatId).resources.push({
      id: "res_legacy_dir_api",
      dedupeKey: `evidence:path:${pngLikeDir}`,
      kind: "evidence",
      subtype: "image",
      title: "Legacy Gallery Dir",
      path: pngLikeDir,
      url: `/api/chats/${chatId}/files/raw?path=${encodeURIComponent(pngLikeDir)}`,
      rawUrl: `/api/chats/${chatId}/files/raw?path=${encodeURIComponent(pngLikeDir)}`,
      mimeType: "image/png",
      source: "manual",
    });
    const listRes = await (await fetch(`${base}/api/chats/${chatId}/resources`)).json();
    assert.equal(listRes.ok, true);
    const normLegacy = listRes.resources.find((r) => r.id === "res_legacy_dir_api");
    assert.ok(normLegacy);
    assert.equal(normLegacy.subtype, "dir");
    assert.equal(normLegacy.mimeType, "inode/directory");
    assert.equal(normLegacy.rawUrl, "");
    assert.equal(normLegacy.url, "");

    // 3. /files/content returns 200 structured directory payload with showHidden passthrough
    const contentResp = await fetch(`${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(outsideDir)}`);
    assert.equal(contentResp.status, 200);
    const contentBody = await contentResp.json();
    assert.equal(contentBody.ok, true);
    assert.equal(contentBody.file.kind, "directory");
    assert.equal(contentBody.file.mimeType, "inode/directory");
    assert.equal(contentBody.file.rawUrl, "");
    assert.equal(contentBody.file.showHidden, false);
    assert.equal(contentBody.file.truncated, false);
    assert.equal(contentBody.file.totalEntries, 2);
    assert.equal(contentBody.file.dirCount, 2);
    assert.equal(contentBody.file.fileCount, 0);
    assert.deepEqual(contentBody.file.entries.map((e) => e.name), ["gallery.png", "nested"]);

    const contentHiddenResp = await fetch(
      `${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(outsideDir)}&showHidden=1`,
    );
    assert.equal(contentHiddenResp.status, 200);
    const contentHiddenBody = await contentHiddenResp.json();
    assert.equal(contentHiddenBody.file.showHidden, true);
    assert.ok(contentHiddenBody.file.entries.some((e) => e.name === ".env.local"));
    assert.equal(contentHiddenBody.file.totalEntries, 3);
    assert.equal(contentHiddenBody.file.fileCount, 1);

    // 4. /files/raw on directory STILL returns 400 (EISDIR); missing returns 404; NUL returns 403
    const rawResp = await fetch(`${base}/api/chats/${chatId}/files/raw?path=${encodeURIComponent(outsideDir)}`);
    assert.equal(rawResp.status, 400);
    const rawBody = await rawResp.json();
    assert.equal(rawBody.ok, false);
    assert.equal(rawBody.code, "EISDIR");
    assert.equal(rawBody.isDirectory, true);

    const missingResp = await fetch(`${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(path.join(outsideDir, "nope"))}`);
    assert.equal(missingResp.status, 404);

    const nulResp = await fetch(`${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(`${outsideDir}\0bad`)}`);
    assert.equal(nulResp.status, 403);

    // 5. /files/tree and /files/search work against outside directory root + escape guard 403 + nested preview
    const treeRes = await (await fetch(`${base}/api/chats/${chatId}/files/tree?cwd=${encodeURIComponent(outsideDir)}`)).json();
    assert.equal(treeRes.ok, true);
    assert.deepEqual(treeRes.tree.entries.map((e) => e.name), ["gallery.png", "nested"]);

    const subTreeRes = await (
      await fetch(`${base}/api/chats/${chatId}/files/tree?cwd=${encodeURIComponent(outsideDir)}&path=nested`)
    ).json();
    assert.equal(subTreeRes.ok, true);
    assert.equal(subTreeRes.tree.entries[0].name, "report.md");

    const escResp = await fetch(`${base}/api/chats/${chatId}/files/tree?cwd=${encodeURIComponent(outsideDir)}&path=../../etc`);
    assert.equal(escResp.status, 403);

    const searchRes = await (
      await fetch(`${base}/api/chats/${chatId}/files/search?cwd=${encodeURIComponent(outsideDir)}&q=report`)
    ).json();
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.results.files.length, 1);
    assert.equal(searchRes.results.files[0].relPath, "nested/report.md");

    const nestedPreview = await (
      await fetch(`${base}/api/chats/${chatId}/files/content?path=${encodeURIComponent(path.join(outsideSub, "report.md"))}`)
    ).json();
    assert.equal(nestedPreview.ok, true);
    assert.equal(nestedPreview.file.kind, "markdown");
    assert.match(nestedPreview.file.content, /Nested Report/);
  } finally {
    await admin.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
