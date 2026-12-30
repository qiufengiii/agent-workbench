import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import {
  resolveOwnerRouting,
  stripMentionsFromOwnerText,
  stripNonRoutableMarkdownForMentions,
} from "../src/collab/mention-routing.mjs";
import { CORE_JS_FILES } from "../src/transport/ui-asset-bundler.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

const sampleChat = {
  id: "chat_mention_test",
  members: [
    { id: "m_mod", role: "moderator", label: "主管理" },
    { id: "m_core", role: "dev", label: "dev-core" },
    { id: "m_art", role: "dev", label: "dev-art" },
    { id: "m_ui", role: "dev", label: "dev-ui" },
    { id: "m_cn", role: "dev", label: "研发" },
    { id: "m_cn1", role: "dev", label: "研发·1" },
    { id: "m_mr", role: "mr_review", label: "MR评审", mr: { mrId: "777" } },
  ],
};

function loadUiMentionRoutingHelper() {
  const src = fs.readFileSync(path.join(ROOT, "src/ui/modules/mention-routing-ui.js"), "utf8");
  const sandbox = { window: {}, globalThis: null };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: "src/ui/modules/mention-routing-ui.js" });
  return sandbox.window.WorkbenchMentionRouting;
}

test("Quoted summary with @dev-core/@dev-art/@dev-ui routes only to moderator", () => {
  const text = "> 「是的，三位研发（@dev-core、@dev-art、@dev-ui）现已全部完工...」\n评论：这是bug吗？ 是否需要修复";
  const res = resolveOwnerRouting(sampleChat, text, [], null);
  assert.deepEqual(res.mentions, []);
  assert.deepEqual(res.targets.map((t) => t.id), ["m_mod"]);
  assert.equal(stripMentionsFromOwnerText(text, res.mentions), text);
});

test("Multi-line quotes, nested quotes, fenced code (``` / ~~~ / unclosed), and inline code never misroute", () => {
  const cases = [
    "> 第一行 @dev-core\n> 第二行 @dev-ui\n正文无提及",
    "> > 嵌套引用 @dev-ui\n正文无提及",
    "```md\n@dev-core\n@dev-ui\n```\n正文无提及",
    "~~~\n@dev-art\n@!777\n~~~\n正文无提及",
    "```ts\n未闭合围栏 @dev-core\n@dev-ui\n@mr !777",
    "请看 `@dev-ui` 和 ``@dev-core`` 以及 ```` ```@dev-art``` ```` 的改动",
    "请忽略 `未闭合反引号\n@dev-core 在下一行吗",
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const res = resolveOwnerRouting(sampleChat, cases[i], [], null);
    if (i < 6) {
      assert.deepEqual(res.mentions, [], `case ${i} must not route`);
      assert.deepEqual(res.targets.map((t) => t.id), ["m_mod"], `case ${i} falls back to moderator`);
    } else {
      // Unclosed single backtick on line 1 must NOT swallow real @dev-core on line 2
      assert.deepEqual(res.mentions.map((m) => m.label), ["dev-core"]);
    }
  }

  // Same-line unclosed single backtick must not swallow a real mention after whitespace
  const sameLineInline = "这里有个 ``@dev-core`` 还有 ```@dev-art``` 然后 @dev-ui 核对下";
  const rSame = resolveOwnerRouting(sampleChat, sameLineInline, [], null);
  assert.deepEqual(rSame.mentions.map((m) => m.label), ["dev-ui"]);
});

test("Mixed blockquote and body comment routes only to body @dev-ui and preserves quote verbatim", () => {
  const text = "> 「@dev-core 和 @dev-ui 完工」\n评论：@dev-ui 核对下";
  const res = resolveOwnerRouting(sampleChat, text, [], null);
  assert.deepEqual(res.mentions.map((m) => m.label), ["dev-ui"]);
  assert.deepEqual(res.targets.map((t) => t.id), ["m_ui"]);

  const stripped = stripMentionsFromOwnerText(text, res.mentions);
  assert.ok(stripped.startsWith("> 「@dev-core 和 @dev-ui 完工」\n"), `quote line must stay verbatim, got: ${JSON.stringify(stripped)}`);
  assert.equal(stripped.split("\n")[1], "评论： 核对下");
});

test("Boundaries block emails, preserve Chinese adjacency, MR shorthands, and explicitMentions", () => {
  assert.deepEqual(resolveOwnerRouting(sampleChat, "联系 foo@dev-ui 或 dev@dev-ui.com", [], null).mentions, []);
  assert.deepEqual(resolveOwnerRouting(sampleChat, "评论：@dev-ui」", [], null).mentions.map((m) => m.label), ["dev-ui"]);
  assert.deepEqual(resolveOwnerRouting(sampleChat, "请@dev-ui核对下", [], null).mentions.map((m) => m.label), ["dev-ui"]);
  assert.deepEqual(resolveOwnerRouting(sampleChat, "请 @研发·1 核对", [], null).mentions.map((m) => m.label), ["研发·1"]);
  assert.deepEqual(resolveOwnerRouting(sampleChat, "联系 @研发工程师 处理", [], null).mentions, []);
  assert.deepEqual(resolveOwnerRouting(sampleChat, "看看 @!777 进度", [], null).mentions.map((m) => m.label), ["MR评审"]);
  assert.deepEqual(resolveOwnerRouting(sampleChat, "看看 `@!777` 进度", [], null).mentions, []);

  // Explicit structured mentions stay effective
  const explicit = resolveOwnerRouting(
    sampleChat,
    "> 仅引用\n正文无文本at",
    [{ memberId: "m_ui", role: "dev", label: "dev-ui" }],
    null,
  );
  assert.deepEqual(explicit.mentions.map((m) => m.label), ["dev-ui"]);
  assert.deepEqual(explicit.targets.map((t) => t.id), ["m_ui"]);
});

test("Frontend mention-routing-ui.js stays isomorphic with backend and wired into bundle/index/app", () => {
  const ui = loadUiMentionRoutingHelper();
  assert.ok(ui, "window.WorkbenchMentionRouting must load");

  const samples = [
    "> 「@dev-core、@dev-art、@dev-ui」\n评论：@dev-ui 核对下",
    "```js\nconst s = '@dev-core';\n```\n请@dev-ui看下",
    "inline `@dev-core` 与 ``@dev-art`` 及 @研发·1",
  ];
  for (const s of samples) {
    assert.equal(
      ui.stripNonRoutableMarkdownForMentions(s),
      stripNonRoutableMarkdownForMentions(s),
      "UI and backend masking must match byte-for-byte",
    );
  }

  // selectedMap must NOT leak mentions hidden inside blockquote or inline code
  const selectedMap = new Map([
    ["dev-core", { memberId: "m_core", role: "dev", label: "dev-core" }],
    ["dev-ui", { memberId: "m_ui", role: "dev", label: "dev-ui" }],
  ]);
  const uiMentions = ui.collectChatMentionsFromInput(
    sampleChat,
    "> 「@dev-core 完工」\n` @dev-ui `\n评论：这是bug吗？",
    selectedMap,
  );
  assert.deepEqual([...uiMentions], []);

  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = ui.renderOwnerGroupText("> 「@dev-core」\n评论：@dev-ui 核对下", [{ label: "dev-ui" }], sampleChat.members, esc);
  assert.ok(html.includes("&gt; 「@dev-core」"), "quoted @dev-core must not be wrapped in chip");
  assert.ok(html.includes('<span class="gc-mention-chip">@dev-ui</span>'), "body @dev-ui must be wrapped in chip");
  assert.equal((html.match(/gc-mention-chip/g) || []).length, 1);

  const indexHtml = fs.readFileSync(path.join(ROOT, "src/ui/index.html"), "utf8");
  const modPos = indexHtml.indexOf('src="/modules/mention-routing-ui.js"');
  const appPos = indexHtml.indexOf('src="/app.js"');
  assert.ok(modPos >= 0 && modPos < appPos, "index.html must load mention-routing-ui.js before app.js");
  assert.ok(CORE_JS_FILES.indexOf("modules/mention-routing-ui.js") >= 0);
  assert.ok(CORE_JS_FILES.indexOf("modules/mention-routing-ui.js") < CORE_JS_FILES.indexOf("app.js"));

  const appSrc = fs.readFileSync(path.join(ROOT, "src/ui/app.js"), "utf8");
  assert.match(appSrc, /window\.WorkbenchMentionRouting\?\.collectChatMentionsFromInput/);
  assert.match(appSrc, /window\.WorkbenchMentionRouting\?\.renderOwnerGroupText/);

  const adminServerSrc = fs.readFileSync(path.join(ROOT, "src/admin-server.mjs"), "utf8");
  assert.match(adminServerSrc, /name:\s*"modules\/mention-routing-ui\.js"/);
  assert.ok(adminServerSrc.indexOf('"modules/mention-routing-ui.js"') > adminServerSrc.indexOf('"image-lightbox.js"'));
});

test("Longest-first overlap masking prevents short ASCII prefix from misrouting inside longer CJK label", () => {
  const overlapChat = {
    id: "chat_overlap",
    members: [
      { id: "m_mod", role: "moderator", label: "主管理" },
      { id: "m_dev", role: "dev", label: "dev" },
      { id: "m_dev_cn", role: "dev", label: "dev测试" },
    ],
  };

  // Backend resolveOwnerRouting
  const r1 = resolveOwnerRouting(overlapChat, "@dev测试 看下", [], null);
  assert.deepEqual(r1.mentions.map((m) => m.label), ["dev测试"]);
  const r2 = resolveOwnerRouting(overlapChat, "@dev测试 和 @dev 看下", [], null);
  assert.deepEqual(r2.mentions.map((m) => m.label), ["dev测试", "dev"]);

  // Frontend collectChatMentionsFromInput (including selectedMap holding the short prefix)
  const ui = loadUiMentionRoutingHelper();
  const selectedMap = new Map([["dev", { memberId: "m_dev", role: "dev", label: "dev" }]]);
  const ui1 = ui.collectChatMentionsFromInput(overlapChat, "@dev测试 看下", selectedMap);
  assert.deepEqual([...ui1.map((m) => m.label)], ["dev测试"]);
  const ui2 = ui.collectChatMentionsFromInput(overlapChat, "@dev测试 和 @dev 看下", selectedMap);
  assert.deepEqual([...ui2.map((m) => m.label)], ["dev测试", "dev"]);
});

test("Indented fenced code blocks (4/5/8 spaces and tabs) mask mentions identically in backend and UI", () => {
  const ui = loadUiMentionRoutingHelper();
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const cases = [
    "2. 示例\n   - 说明：\n     ```js\n     // @dev-core @dev-ui @!777\n     ```\n   - 请 @dev-ui 核对",
    "- 4sp\n    ```ts\n    @dev-core\n    ```\n正文 @dev-art",
    "- 8sp\n        ~~~\n        @dev-core @dev-ui\n        ~~~\n正文 @dev-art",
    "- tab\n\t```md\n\t@dev-core\n\t```\n\t@dev-ui",
    "- unclosed\n    ```js\n    @dev-core\n    @dev-ui",
    "    ````md\n    ```\n    @dev-core\n    ```\n    @dev-art\n    ````\n@dev-ui",
    "    ```@dev-core```\n@dev-ui",
    // Defect #1 regressions: deeper-indented inner fences must not prematurely close outer fences
    "```markdown\n- 示例\n    ```js\n    // code\n    ```\n    @dev-core\n```\n@dev-ui",
    "    ```markdown\n        ```js\n        // code\n        ```\n        @dev-core\n    ```\n@dev-ui",
    "```markdown\n\t```\n  \t```\n@dev-core\n```\n@dev-ui",
    // Tolerance: indent=4 fence closed by indent=0 line
    "    ```js\n    @dev-core\n```\n@dev-ui",
  ];
  const expectedLabels = [
    ["dev-ui"],
    ["dev-art"],
    ["dev-art"],
    ["dev-ui"],
    [],
    ["dev-ui"],
    ["dev-ui"],
    ["dev-ui"],
    ["dev-ui"],
    ["dev-ui"],
    ["dev-ui"],
  ];

  const selectedMap = new Map([
    ["dev-core", { memberId: "m_core", role: "dev", label: "dev-core" }],
    ["dev-ui", { memberId: "m_ui", role: "dev", label: "dev-ui" }],
    ["dev-art", { memberId: "m_art", role: "dev", label: "dev-art" }],
  ]);

  for (let i = 0; i < cases.length; i += 1) {
    const sample = cases[i];
    assert.equal(
      ui.stripNonRoutableMarkdownForMentions(sample),
      stripNonRoutableMarkdownForMentions(sample),
      `case ${i}: UI and backend masking must match byte-for-byte`,
    );
    const routed = resolveOwnerRouting(sampleChat, sample, [], null);
    assert.deepEqual(
      routed.mentions.map((m) => m.label),
      expectedLabels[i],
      `case ${i}: backend routing mismatch`,
    );
    const uiRouted = ui.collectChatMentionsFromInput(sampleChat, sample, selectedMap);
    assert.deepEqual(
      [...uiRouted.map((m) => m.label)],
      expectedLabels[i],
      `case ${i}: UI routing mismatch`,
    );
    const html = ui.renderOwnerGroupText(sample, routed.mentions, sampleChat.members, esc);
    assert.equal(
      (html.match(/gc-mention-chip/g) || []).length,
      expectedLabels[i].length,
      `case ${i}: chip count mismatch in ${html}`,
    );
  }
});
