import test from "node:test";
import assert from "node:assert/strict";

import { exportChatToHtml, exportChatToMarkdown } from "../src/chat-exporter.mjs";

function makeSampleChat() {
  return {
    id: "chat_export_001",
    title: "自动化引擎与扩展中心架构评审",
    status: "active",
    createdAt: new Date(2026, 11, 14, 10, 0, 0).getTime(),
    updatedAt: new Date(2026, 11, 14, 11, 30, 0).getTime(),
    workspaceId: "ws_agent_workbench",
    workspaceName: "Agent Workbench",
    defaultCwd: "/Users/dev/agent-workbench",
    workspaceFolders: ["/Users/dev/agent-workbench"],
    previewUrl: "https://workbench-demo.example.com",
    members: [
      {
        id: "mem_1",
        label: "主管理",
        role: "moderator",
        specialty: "任务拆解与总装",
        model: "gemini-2.5-pro",
        status: "idle",
        cwd: "/Users/dev/agent-workbench",
      },
      {
        id: "mem_2",
        label: "研发·自动化与扩展",
        role: "dev",
        specialty: "定时任务与扩展中心",
        model: "gemini-2.5-pro",
        status: "idle",
        cwd: "/Users/dev/agent-workbench",
      },
    ],
    timeline: [
      {
        id: "msg_1",
        ts: new Date(2026, 11, 14, 10, 5, 0).getTime(),
        kind: "owner",
        sender: { label: "主人", role: "owner" },
        text: "请完成自动化引擎与复盘导出器开发，并确保零外部依赖。",
      },
      {
        id: "msg_2",
        ts: new Date(2026, 11, 14, 10, 45, 0).getTime(),
        kind: "member",
        sender: { memberId: "mem_2", label: "研发·自动化与扩展", role: "dev" },
        text: "已完成全部模块交付。\n\n- 定时任务支持标准 5 字段 Cron\n- 导出器支持 `foo_69 && bar` 行内代码与防 XSS\n\n参考链接：[仓库文档](https://example.com/docs?a=1&b=2)",
        actions: [
          {
            type: "register_resource",
            ok: true,
            label: "登记自动化单测报告",
          },
        ],
        workLog: [
          {
            id: "w_think_1",
            kind: "thinking",
            text: "INTERNAL_THINKING_STEP: 校验 Cron 边界条件与闰年处理。",
          },
          {
            id: "w_tool_1",
            kind: "tool",
            toolName: "run_command",
            state: "done",
            detail: "TOOL_DETAIL_TOKEN: node --test test/automation.test.mjs",
            durationMs: 1240,
            exitCode: 0,
          },
        ],
        meta: {
          elapsedMs: 4200,
          model: "gemini-2.5-pro",
          diffStats: {
            added: 120,
            removed: 5,
            files: [{ path: "src/workspace-store.mjs", status: "M", added: 120, removed: 5 }],
          },
        },
      },
    ],
    resources: [
      {
        id: "res_1",
        kind: "test",
        title: "自动化与扩展定向单测",
        status: "passed",
        summary: "全部 4 个测试文件通过",
        path: "test/automation.test.mjs",
        testStats: { passed: 12, failed: 0 },
      },
      {
        id: "res_2",
        kind: "doc",
        title: "架构设计说明",
        status: "info",
        url: "https://example.com/design",
        summary: "核心契约与安全边界",
      },
    ],
    gitDiff: {
      files: [
        { path: "src/automation-store.mjs", status: "A", added: 420, removed: 0 },
        { path: "src/workspace-store.mjs", status: "M", added: 120, removed: 5 },
      ],
    },
  };
}

test("exportChatToMarkdown renders all report sections and honors includeTools / includeThinking flags", () => {
  const chat = makeSampleChat();

  const mdMinimal = exportChatToMarkdown(chat, { includeTools: false, includeThinking: false });
  assert.match(mdMinimal, /^# 自动化引擎与扩展中心架构评审/m);
  assert.match(mdMinimal, /Agent Workbench/);
  assert.match(mdMinimal, /\/Users\/dev\/agent-workbench/);
  assert.match(mdMinimal, /## 成员列表/);
  assert.match(mdMinimal, /研发·自动化与扩展/);
  assert.match(mdMinimal, /## 关键结论与动作摘要/);
  assert.match(mdMinimal, /## 资源与测试清单/);
  assert.match(mdMinimal, /自动化与扩展定向单测/);
  assert.match(mdMinimal, /## Git Diff 摘要/);
  assert.match(mdMinimal, /\+540.*-5/);
  assert.match(mdMinimal, /src\/automation-store\.mjs/);
  assert.equal(mdMinimal.includes("INTERNAL_THINKING_STEP"), false);
  assert.equal(mdMinimal.includes("TOOL_DETAIL_TOKEN"), false);

  const mdFull = exportChatToMarkdown(chat, { includeTools: true, includeThinking: true });
  assert.equal(mdFull.includes("INTERNAL_THINKING_STEP"), true);
  assert.equal(mdFull.includes("TOOL_DETAIL_TOKEN"), true);
  assert.match(mdFull, /exit=0/);
});

test("exportChatToHtml produces self-contained HTML with inline code, toggles, and strict XSS protection", () => {
  const chat = makeSampleChat();
  const htmlMinimal = exportChatToHtml(chat, { includeTools: false, includeThinking: false });
  assert.match(htmlMinimal, /^<!DOCTYPE html>/);
  assert.match(htmlMinimal, /<style>[\s\S]+<\/style>/);
  assert.match(htmlMinimal, /自动化引擎与扩展中心架构评审/);
  assert.match(htmlMinimal, /<code class="inline-code">foo_69 &amp;&amp; bar<\/code>/);
  assert.match(htmlMinimal, /href="https:\/\/example\.com\/docs\?a=1&amp;b=2"/);
  assert.equal(htmlMinimal.includes("INTERNAL_THINKING_STEP"), false);
  assert.equal(htmlMinimal.includes("TOOL_DETAIL_TOKEN"), false);

  const htmlFull = exportChatToHtml(chat, { includeTools: true, includeThinking: true });
  assert.equal(htmlFull.includes("INTERNAL_THINKING_STEP"), true);
  assert.equal(htmlFull.includes("TOOL_DETAIL_TOKEN"), true);

  // Adversarial XSS payload across every user/agent-controlled field
  const xssChat = {
    id: 'chat_<script>alert("id")</script>',
    title: '"><script>alert(1)</script><img src=x onerror=alert(2)>',
    workspaceName: "<svg onload=alert(3)>",
    defaultCwd: '"/tmp" onmouseover="alert(4)"',
    previewUrl: "javascript:alert(5)",
    members: [
      {
        label: "<img src=x onerror=alert(6)>",
        role: "dev",
        specialty: "<script>evil()</script>",
        status: 'idle" onclick="alert(7)',
      },
    ],
    timeline: [
      {
        kind: "member",
        ts: Date.now(),
        sender: { label: "<b>attacker</b>", role: "dev" },
        text: [
          'Hello <script>alert("body")</script>',
          '<img src="x" onerror="alert(8)">',
          "[bad link](javascript:alert(9))",
          "[data link](data:text/html,<script>alert(10)</script>)",
          "```html\n<script>alert(11)</script>\n```",
        ].join("\n"),
        workLog: [
          { kind: "thinking", text: "</details><script>alert(12)</script>" },
          { kind: "tool", toolName: "<svg/onload=alert(13)>", detail: '<iframe src="evil">' },
        ],
      },
    ],
    resources: [
      {
        kind: "doc",
        title: "<script>alert(14)</script>",
        status: "passed",
        url: "javascript:alert(15)",
        summary: '<img src=x onerror="alert(16)">',
      },
    ],
    gitDiff: {
      files: [{ path: 'src/<script>alert(17)</script>.js', status: "M", added: 1, removed: 0 }],
    },
  };

  const safeHtml = exportChatToHtml(xssChat, { includeTools: true, includeThinking: true });
  const htmlWithoutStyle = safeHtml.replace(/<style>[\s\S]*?<\/style>/, "");
  assert.equal(safeHtml.includes("<script>"), false, "Unescaped <script> found in HTML");
  assert.equal(safeHtml.includes("<img "), false, "Unescaped <img> found in HTML");
  assert.equal(safeHtml.includes("<svg"), false, "Unescaped <svg> found in HTML");
  assert.equal(safeHtml.includes("<iframe"), false, "Unescaped <iframe> found in HTML");
  assert.equal(/href\s*=\s*"\s*javascript:/i.test(htmlWithoutStyle), false, "javascript: href survived sanitization");
  assert.equal(/href\s*=\s*"\s*data:/i.test(htmlWithoutStyle), false, "data: href survived sanitization");
  assert.equal(/<[^>]*\bon[a-z]+\s*=/i.test(htmlWithoutStyle), false, "Raw event handler attribute survived inside HTML tag");
  assert.match(safeHtml, /&lt;script&gt;/);
  assert.match(safeHtml, /&quot; onmouseover=&quot;/);
});
