import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS_PATH = path.resolve(__dirname, "..", "src", "ui", "app.js");

function loadMarkdownRenderer() {
  const src = fs.readFileSync(APP_JS_PATH, "utf8");
  const escStart = src.indexOf("function esc(");
  const escEnd = src.indexOf("function fmtTime(", escStart);
  assert.ok(escStart >= 0 && escEnd > escStart, "esc helper not found in src/ui/app.js");

  const mdStart = src.indexOf("// ==================== Safe Markdown Renderer ====================");
  const mdEnd = src.indexOf("function extractPlainSummaryText(", mdStart);
  assert.ok(mdStart >= 0 && mdEnd > mdStart, "Safe Markdown Renderer block not found in src/ui/app.js");

  const sandbox = { RegExp, Object, Array, String, Number, Boolean, Math };
  vm.runInNewContext(`${src.slice(escStart, escEnd)}\n${src.slice(mdStart, mdEnd)}`, sandbox, {
    filename: "safe-markdown-harness.js",
  });
  return sandbox;
}

function assertNoNestedAnchors(html, label = "") {
  const tokens = html.match(/<\/?a\b[^>]*>/gi) || [];
  let depth = 0;
  for (const tok of tokens) {
    if (tok.startsWith("</")) {
      depth--;
      assert.ok(depth >= 0, `${label}: unmatched </a> in ${html}`);
    } else {
      depth++;
      assert.ok(depth <= 1, `${label}: nested <a> detected in ${html}`);
    }
  }
  assert.equal(depth, 0, `${label}: unclosed <a> in ${html}`);
}

const md = loadMarkdownRenderer();

test("智能运维助手: linked SVG image, nested tab list, and channel mention render cleanly without nested <a>", () => {
  const sample = [
    "[![](https://cdn.example.com/static/2026/monitor_83524/problem_chart.svg)](https://cdn.example.com/static/2026/monitor_83524/problem_chart.svg) ",
    "",
    "**异常对象**:",
    "- 服务名: order-distribute-service",
    "- [API网关错误码](https://docs.example.com/d/home/api-errors#section=h.codes)",
    "- 异常曲线:",
    "\t- 1034,gateway.distribute.platform.public.message.list,PROD: 2",
    "",
    " [@Alice](app://mention?userId=10001)",
  ].join("\n");

  const html = md.renderSafeMarkdown(sample);
  assertNoNestedAnchors(html, "智能运维助手");
  assert.match(
    html,
    /<a class="md-img-link" href="https:\/\/cdn\.example\.com\/static\/2026\/monitor_83524\/problem_chart\.svg"[^>]*><img class="md-img" src="https:\/\/cdn\.example\.com\/static\/2026\/monitor_83524\/problem_chart\.svg" alt="图片" loading="lazy" \/><\/a>/,
  );
  assert.match(html, /<strong>异常对象<\/strong>:/);
  assert.match(html, /<li>异常曲线:<ul><li>1034,gateway\.distribute\.platform\.public\.message\.list,PROD: 2<\/li><\/ul><\/li>/);
  assert.match(html, /<span class="md-channel-mention" title="成员提及">@Alice<\/span>/);
  assert.doesNotMatch(html, /app:\/\//, "must never leak raw app:// URI");
  assert.doesNotMatch(html, /\[!\[\]/, "must not leave raw image link markdown");
});

test("智能答疑助手: non-mention app:// links render as clean inline badge without leaking URI", () => {
  const sample =
    '让我再想想...  [查看](app://webapp/open?id=app_demo123&path=/replay&openType=11&query=%7B%22chatId%22%3A%2206965458%22%7D)';
  const html = md.renderSafeMarkdown(sample);
  assertNoNestedAnchors(html, "channel webapp link");
  assert.match(html, /<span class="md-channel-action" title="应用内链接">查看<\/span>/);
  assert.doesNotMatch(html, /app:\/\//);
});

test("研发平台通知: horizontal rule, bold labels inside links, and multiple links on one line", () => {
  const sample = [
    "提测流程通知",
    "---",
    "**有提测任务还未准入验证，请您及时处理**",
    "**任务名称**：[个性化欢迎文案功能](https://ci.example.com/web/workbench/measureProcessDetail?id=441055&sourceId=7425981&type=1)",
    "[**点击查看**](https://ci.example.com/web/workbench/measureProcessDetail?id=441055&sourceId=7425981&type=1)  ｜  [**不再提醒该任务**](https://ci.example.com/api/outer/cron/notification/remove?relationId=441055&relationType=ACCESS_CHECK)",
  ].join("\n");

  const html = md.renderSafeMarkdown(sample);
  assertNoNestedAnchors(html, "研发平台通知");
  assert.match(html, /<hr class="md-hr" \/>/);
  assert.match(html, /<a href="https:\/\/ci\.example\.com\/web\/workbench\/measureProcessDetail\?id=441055&amp;sourceId=7425981&amp;type=1"[^>]*><strong>点击查看<\/strong><\/a>/);
  assert.match(html, /<a href="https:\/\/ci\.example\.com\/api\/outer\/cron\/notification\/remove\?relationId=441055&amp;relationType=ACCESS_CHECK"[^>]*><strong>不再提醒该任务<\/strong><\/a>/);
});

test("CLI工单助手: bullet •, Chinese colon adjacent bare URL, and backslash-escaped URL characters", () => {
  const sample = [
    "✅ 工单创建成功",
    "• **工单链接**: [查看工单](https://tickets.example.com/ticket/658823)",
    "• **标题**: 请教下云主机的 CLI 安装了插件读取的 skill：https://hub\\.example\\.com/skillhub/cli?platform\\=abtest   但是",
  ].join("\n");

  const html = md.renderSafeMarkdown(sample);
  assertNoNestedAnchors(html, "CLI工单助手");
  assert.match(html, /<ul><li><strong>工单链接<\/strong>: <a href="https:\/\/tickets\.example\.com\/ticket\/658823"[^>]*>查看工单<\/a><\/li>/);
  assert.match(
    html,
    /skill：<a href="https:\/\/hub\.example\.com\/skillhub\/cli\?platform=abtest"[^>]*>https:\/\/hub\.example\.com\/skillhub\/cli\?platform=abtest<\/a>/,
  );
  assert.doesNotMatch(html, /\\\.|\\=/);
});

test("API错误日志告警助手: leading-space headings, + nested lists, lone wildcard *, and complex query URL", () => {
  const sample = [
    "###### 分销中心-H5-选品-接口：*.shop.example.com/distribute/wireless/selection/item/save",
    " ##### API接口错误超过阈值报警（10min）：",
    " + 错误信息： 抢购场面太火爆，请稍候再试。",
    " + 业务Code码：400010",
    " + 错误数量： 10min内量:  24 个 ",
    "     + 用户 10001 在当前页报错  37 次 ",
    "     + 用户 10002 在当前页报错  12 次 ",
    " + 错误日志：[日志平台](https://logs.example.com/log/search-analysis/common?topicId=0&sqlStr=%22抢购场面太火爆%22)",
  ].join("\n");

  const html = md.renderSafeMarkdown(sample);
  assertNoNestedAnchors(html, "API错误日志告警助手");
  assert.match(html, /<h4 class="md-h md-h4">分销中心-H5-选品-接口：\*\.shop\.example\.com\/distribute\/wireless\/selection\/item\/save<\/h4>/);
  assert.match(html, /<h4 class="md-h md-h4">API接口错误超过阈值报警（10min）：<\/h4>/);
  assert.match(html, /<ul><li>错误信息： 抢购场面太火爆，请稍候再试。<\/li><li>业务Code码：400010<\/li><li>错误数量： 10min内量:  24 个 <ul><li>用户 10001 在当前页报错  37 次 <\/li><li>用户 10002 在当前页报错  12 次 <\/li><\/ul><\/li><li>错误日志：<a href="https:\/\/logs\.example\.com\/log\/search-analysis\/common\?topicId=0&amp;sqlStr=%22抢购场面太火爆%22"[^>]*>日志平台<\/a><\/li><\/ul>/);
});

test("部署通知清单 & snake_case protection: underscores in identifiers are never turned into italics", () => {
  const sample = [
    "**[部署完成] PRT_前后端同时部署**",
    "",
    "- 流水线：[PRT_前后端同时部署 #26058534](https://deploy.example.com/pipeline/builddetail/1007699/112133535)",
    "- 分支 / 提交：`release_1210`（`0cff4ff1`）",
    "- 标识：feature_browser_worker_prod_bundle、shop_distribute_data_service、分销_选品_页、__init__",
    "- 斜体测试：这是 _安全斜体_ 以及 *星号斜体* 和 ~~删除线~~",
  ].join("\n");

  const html = md.renderSafeMarkdown(sample);
  assertNoNestedAnchors(html, "部署通知清单");
  assert.match(html, /<strong>\[部署完成\] PRT_前后端同时部署<\/strong>/);
  assert.match(html, /feature_browser_worker_prod_bundle/);
  assert.match(html, /shop_distribute_data_service/);
  assert.match(html, /分销_选品_页/);
  assert.match(html, /__init__/);
  assert.doesNotMatch(html, /<em>browser<\/em>|<em>distribute<\/em>|<em>选品<\/em>/);
  assert.match(html, /这是 <em>安全斜体<\/em> 以及 <em>星号斜体<\/em> 和 <del>删除线<\/del>/);
});

test("Bare URLs & balanced parentheses never swallow punctuation or produce nested anchors", () => {
  const sample = [
    "括号内：(https://example.com/path?a=1) 与中文括号（https://example.com/wiki/Func_(math)）。",
    "灰度版本：https://cdn.example.net/test...",
    "自链：[https://example.com/self](https://example.com/self)",
    "带括号链接：[Wiki](https://en.wikipedia.org/wiki/Function_(mathematics))",
    "带代码链接：[`foo_bar`](https://example.com/code)",
  ].join("\n");

  const html = md.renderSafeMarkdown(sample);
  assertNoNestedAnchors(html, "bare URL edge cases");
  assert.match(html, /\(<a href="https:\/\/example\.com\/path\?a=1"[^>]*>https:\/\/example\.com\/path\?a=1<\/a>\)/);
  assert.match(html, /（<a href="https:\/\/example\.com\/wiki\/Func_\(math\)"[^>]*>https:\/\/example\.com\/wiki\/Func_\(math\)<\/a>）。/);
  assert.match(html, /灰度版本：<a href="https:\/\/cdn\.example\.net\/test"[^>]*>https:\/\/cdn\.example\.net\/test<\/a>\.\.\./);
  assert.match(html, /<a href="https:\/\/en\.wikipedia\.org\/wiki\/Function_\(mathematics\)"[^>]*>Wiki<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.com\/code"[^>]*><code>foo_bar<\/code><\/a>/);
});

test("Collab Markdown: 3/4-backtick fences, unclosed fence fallback, multi-backtick inline code, GFM tables, file:// links, quotes", () => {
  const sample = [
    "````markdown",
    "```js",
    "const x = '<script>1</script>';",
    "```",
    "````",
    "",
    "行内多反引号：``code with `tick` inside`` 和文件 [app.js](file:///Users/test/app.js#L10-L20)",
    "",
    "| 模块 | 说明 | 示例 |",
    "| :--- | :---: | ---: |",
    "| **解析器** | 支持 `a | b` 与<br>换行 | [文档](https://example.com/doc) |",
    "",
    "> 引用标题",
    "> - 引用列表项 **加粗**",
    "",
    "```bash",
    "echo unclosed fence still safe",
  ].join("\n");

  const html = md.renderSafeMarkdown(sample);
  assertNoNestedAnchors(html, "collab rich markdown");
  assert.match(html, /<pre data-lang="markdown"><code class="lang-markdown">```js\nconst x = '&lt;script&gt;1&lt;\/script&gt;';\n```<\/code><\/pre>/);
  assert.match(html, /<code>code with `tick` inside<\/code>/);
  assert.match(html, /<code class="md-file-ref is-clickable" data-wb-open-file="file:\/\/\/Users\/test\/app\.js#L10-L20"[^>]*>app\.js<\/code>/);
  assert.match(html, /<div class="md-table-wrap"><table><thead><tr><th class="md-align-left">模块<\/th><th class="md-align-center">说明<\/th><th class="md-align-right">示例<\/th><\/tr><\/thead><tbody><tr><td class="md-align-left"><strong>解析器<\/strong><\/td><td class="md-align-center">支持 <code>a \| b<\/code> 与<br \/>换行<\/td><td class="md-align-right"><a href="https:\/\/example\.com\/doc"[^>]*>文档<\/a><\/td><\/tr><\/tbody><\/table><\/div>/);
  assert.match(html, /<blockquote class="md-quote"><p>引用标题<\/p><ul><li>引用列表项 <strong>加粗<\/strong><\/li><\/ul><\/blockquote>/);
  assert.match(html, /<pre data-lang="bash"><code class="lang-bash">echo unclosed fence still safe<\/code><\/pre>/);
});

test("Channel safe <font color> & <u> whitelist works while strictly blocking XSS and unsafe URIs", () => {
  const safeSample =
    '<font color="red">**严重告警**</font> <font color="info">`OK`</font> <font color="#ff4d4f">红字</font> <u>下划线提示</u>';
  const safeHtml = md.renderSafeMarkdown(safeSample);
  assert.match(safeHtml, /<span class="md-font-color" style="color:var\(--red-fg\)"><strong>严重告警<\/strong><\/span>/);
  assert.match(safeHtml, /<span class="md-font-color" style="color:var\(--green\)"><code>OK<\/code><\/span>/);
  assert.match(safeHtml, /<span class="md-font-color" style="color:#ff4d4f">红字<\/span>/);
  assert.match(safeHtml, /<u>下划线提示<\/u>/);

  const xssSample = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<svg onload=alert(1)>',
    '[点我](javascript:alert(1))',
    '![xss](javascript:alert(1))',
    '<font color="red;background:url(javascript:alert(1))">evil</font>',
    '<font color="red"><script>alert(2)</script></font>',
    '\u0000T0\u0000 伪造占位符',
  ].join("\n");
  const xssHtml = md.renderSafeMarkdown(xssSample);
  assertNoNestedAnchors(xssHtml, "xss sample");
  assert.doesNotMatch(xssHtml, /<script\b/i);
  assert.doesNotMatch(xssHtml, /<img\b/i);
  assert.doesNotMatch(xssHtml, /<svg\b/i);
  assert.doesNotMatch(xssHtml, /<[^>]*\bon(?:error|load)\s*=/i);
  assert.doesNotMatch(xssHtml, /href="javascript:/i);
  assert.doesNotMatch(xssHtml, /style="[^"]*url\(/i);
  assert.match(xssHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(xssHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(xssHtml, /<span class="md-font-color" style="color:var\(--red-fg\)">&lt;script&gt;alert\(2\)&lt;\/script&gt;<\/span>/);
});

test("renderSafeMarkdown LRU cache returns exact HTML without Map dependency and stays bounded under eviction", () => {
  // Ensure sandbox has no Map yet still caches & evicts cleanly
  assert.equal(typeof md.Map, "undefined", "markdown sandbox must remain Map-free");

  const doc = "## 标题\n\n- **缓存测试** `foo_bar` [链接](https://example.com/a)\n- 第二项";
  const first = md.renderSafeMarkdown(doc);
  const second = md.renderSafeMarkdown(doc);
  assert.equal(second, first);
  assert.match(second, /<h3 class="md-h md-h2">标题<\/h3>/);

  // Fill past _MD_CACHE_MAX_ENTRIES (500) to verify O(1) LRU eviction stays bounded and accurate
  for (let i = 0; i < 600; i++) {
    const out = md.renderSafeMarkdown(`**msg_${i}** \`code_${i}\``);
    assert.equal(out, `<p><strong>msg_${i}</strong> <code>code_${i}</code></p>`);
  }
  const stats = md.getMarkdownCacheStats();
  assert.ok(stats.count > 0 && stats.count <= 500, `LRU cache count should stay in (0, 500], got ${stats.count}`);
  assert.equal(md.renderSafeMarkdown(doc), first, "re-rendering evicted entry produces identical HTML");

  // Inputs over 64KB bypass cache without error
  const huge = `**head**\n${"a".repeat(70000)}`;
  const hugeHtml = md.renderSafeMarkdown(huge);
  assert.match(hugeHtml, /^<p><strong>head<\/strong><br \/>a+/);
});

test("Local Markdown images: absolute, file://, ~/, relative (with/without baseDir), same-origin /api/, and all 9 extensions", () => {
  const cid = "chat_demo/1";
  const encCid = encodeURIComponent(cid);

  // Absolute path
  const absHtml = md.renderSafeMarkdown("![截图](/Users/alice/shots/demo_v1.png)", { chatId: cid });
  const absExpected = `/api/chats/${encCid}/files/raw?path=${encodeURIComponent("/Users/alice/shots/demo_v1.png")}`;
  assert.equal(
    absHtml,
    `<p><img class="md-img" src="${absExpected}" alt="截图" loading="lazy" data-preview-img="${absExpected}" data-preview-name="截图" data-md-img-path="/Users/alice/shots/demo_v1.png" /></p>`,
  );
  assert.doesNotMatch(absHtml, /\bon(?:error|load)\s*=/i);

  // file:/// and file://localhost/ with Chinese, space (%20), ?query, #hash
  const fileUrlHtml = md.renderSafeMarkdown(
    "![](file:///Users/alice/%E6%88%91%E7%9A%84%20%E5%9B%BE/a.JPG?v=1#top) ![](file://localhost/tmp/pic%202.webp#sec)",
    { chatId: "c1" },
  );
  assert.match(fileUrlHtml, new RegExp(`src="/api/chats/c1/files/raw\\?path=${encodeURIComponent("/Users/alice/我的 图/a.JPG").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.match(fileUrlHtml, /alt="a\.JPG"/);
  assert.match(fileUrlHtml, /data-md-img-path="\/Users\/alice\/我的 图\/a\.JPG"/);
  assert.match(fileUrlHtml, new RegExp(`src="/api/chats/c1/files/raw\\?path=${encodeURIComponent("/tmp/pic 2.webp").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.match(fileUrlHtml, /data-md-img-path="\/tmp\/pic 2\.webp"/);

  // ~/ home-relative path
  const homeHtml = md.renderSafeMarkdown("![桌面](~/Pictures/shot.png)", { chatId: "c1" });
  assert.match(homeHtml, new RegExp(`src="/api/chats/c1/files/raw\\?path=${encodeURIComponent("~/Pictures/shot.png").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.match(homeHtml, /data-md-img-path="~\/Pictures\/shot\.png"/);

  // Percent-encoded relative, absolute, and ~/ paths decode once (no %2520 double encoding)
  const encRelHtml = md.renderSafeMarkdown("![空格中文图](./带空格%20图.png)", { chatId: "c1", baseDir: "/ws/docs" });
  assert.match(encRelHtml, new RegExp(`src="/api/chats/c1/files/raw\\?path=${encodeURIComponent("/ws/docs/带空格 图.png").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.doesNotMatch(encRelHtml, /%2520/);
  assert.match(encRelHtml, /data-md-img-path="\/ws\/docs\/带空格 图\.png"/);

  const encAbsHtml = md.renderSafeMarkdown("![绝对](/tmp/%E5%B8%A6%E7%A9%BA%E6%A0%BC%20%E5%9B%BE.png)", { chatId: "c1" });
  assert.match(encAbsHtml, new RegExp(`src="/api/chats/c1/files/raw\\?path=${encodeURIComponent("/tmp/带空格 图.png").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.doesNotMatch(encAbsHtml, /%2520/);
  assert.match(encAbsHtml, /data-md-img-path="\/tmp\/带空格 图\.png"/);

  const encHomeHtml = md.renderSafeMarkdown("![Home](~/my%20pic.png)", { chatId: "c1" });
  assert.match(encHomeHtml, new RegExp(`src="/api/chats/c1/files/raw\\?path=${encodeURIComponent("~/my pic.png").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.doesNotMatch(encHomeHtml, /%2520/);
  assert.match(encHomeHtml, /data-md-img-path="~\/my pic\.png"/);

  // Single-pass decode: %2e%2e normalizes via baseDir, %2520 stays literal %20, malformed % stays intact
  const encDotDot = md.renderSafeMarkdown("![norm](./%2e%2e/assets/a%20b.png) ![lit](./literal%2520name.png) ![pct](./100%.png)", { chatId: "c1", baseDir: "/ws/docs" });
  assert.match(encDotDot, /data-md-img-path="\/ws\/assets\/a b\.png"/);
  assert.match(encDotDot, /data-md-img-path="\/ws\/docs\/literal%20name\.png"/);
  assert.match(encDotDot, /data-md-img-path="\/ws\/docs\/100%\.png"/);

  // Relative paths with & without baseDir (POSIX normalization)
  const relWithBase = md.renderSafeMarkdown("![图1](./img/a.png) ![图2](../assets/b.webp?x=1#y)", {
    chatId: "c1",
    baseDir: "/Users/alice/repo/docs",
  });
  assert.match(relWithBase, new RegExp(`path=${encodeURIComponent("/Users/alice/repo/docs/img/a.png").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(relWithBase, new RegExp(`path=${encodeURIComponent("/Users/alice/repo/assets/b.webp").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(relWithBase, /data-md-img-path="\/Users\/alice\/repo\/assets\/b\.webp"/);

  const relNoBase = md.renderSafeMarkdown("![相对](./a.png) ![子目录](images/sub/c.avif)", { chatId: "c1" });
  assert.match(relNoBase, new RegExp(`path=${encodeURIComponent("./a.png").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(relNoBase, new RegExp(`path=${encodeURIComponent("images/sub/c.avif").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  // Same-origin /api/ paths work with or without chatId
  const apiHtml = md.renderSafeMarkdown(
    "![附件](/api/attachments/att_1.png) ![原始](/api/chats/c1/files/raw?path=%2Ftmp%2Fx.gif)",
  );
  assert.match(apiHtml, /src="\/api\/attachments\/att_1\.png"[^>]*data-preview-img="\/api\/attachments\/att_1\.png"/);
  assert.match(apiHtml, /src="\/api\/chats\/c1\/files\/raw\?path=%2Ftmp%2Fx\.gif"/);
  assert.doesNotMatch(apiHtml, /data-md-img-path=/);

  // All 9 extensions supported (including uppercase)
  for (const ext of ["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "ico", "avif"]) {
    const out = md.renderSafeMarkdown(`![e](/tmp/file.${ext.toUpperCase()})`, { chatId: "c1" });
    assert.match(out, /<img class="md-img"/, `extension .${ext} must render as <img>`);
  }

  // Context propagates into tables, lists, blockquotes, and <font>/<u>
  const nested = [
    "- ![list](./l.png)",
    "> ![quote](./q.png)",
    "| col |",
    "| --- |",
    "| ![cell](./t.png) |",
    '<font color="red">![font](./f.png)</font> <u>![u](./u.png)</u>',
  ].join("\n");
  const nestedHtml = md.renderSafeMarkdown(nested, { chatId: "c9", baseDir: "/repo/doc" });
  for (const name of ["l.png", "q.png", "t.png", "f.png", "u.png"]) {
    assert.match(nestedHtml, new RegExp(`data-md-img-path="/repo/doc/${name.replace(".", "\\.")}"`));
  }
});

test("Local Markdown images: security boundaries, linked images, non-image extensions, and missing chatId", () => {
  // Missing chatId never produces bare local <img src="/Users/...">
  const noChatHtml = md.renderSafeMarkdown("![本地](/Users/alice/a.png) ![rel](./b.png) ![f](file:///tmp/c.png)", null);
  assert.doesNotMatch(noChatHtml, /<img\b/i);
  assert.match(noChatHtml, /!\[本地\]\(\/Users\/alice\/a\.png\)/);

  // Non-image extensions are NOT turned into <img>
  const nonImg = md.renderSafeMarkdown(
    "![doc](/Users/alice/readme.md) ![txt](./note.txt) ![pdf](/tmp/r.pdf) ![js](src/a.js) ![noext](/tmp/image) ![trick](/tmp/a.png.txt)",
    { chatId: "c1" },
  );
  assert.doesNotMatch(nonImg, /<img\b/i);

  // Reject unsafe /api/ paths, protocol-relative //, unknown schemes, and decoded control chars
  const rejected = md.renderSafeMarkdown(
    [
      "![bad1](//evil.example.com/a.png)",
      "![bad2](/api/attachments/a b.png)",
      '![bad3](/api/attachments/a"b.png)',
      "![bad4](/api/attachments/../secret.png)",
      "![bad4b](/api/attachments/%2e%2e/secret.png)",
      "![bad4c](/api/attachments/%2E%2E%2Fsecret.png)",
      "![bad4d](/api/attachments/%2e%2e%5csecret.png)",
      "![bad4e](/api/attachments/a%00b.png)",
      "![bad5](/api/other/foo.png)",
      "![bad6](/api/chats/c1/files/raw)",
      "![bad7](file://evil.example.com/a.png)",
      "![bad8](file:///tmp/a%00b.png)",
      "![bad9](file:///tmp/a%0Ab.png)",
      "![bad9b](./a%00b.png)",
      "![bad9c](/tmp/a%00b.png)",
      "![bad9d](~/a%0Ab.png)",
      "![bad10](data:image/png;base64,iVBORw0KGgo=)",
      "![bad11](javascript:alert('x'))",
      "![bad12](vbscript:msgbox(1))",
    ].join("\n"),
    { chatId: "c1" },
  );
  assert.doesNotMatch(rejected, /<img\b/i);
  assert.doesNotMatch(rejected, /javascript:|vbscript:|data:image/i);

  // Linked local image with external HTTP href keeps <a> + proxied <img> + data-md-img-path
  const linkedExt = md.renderSafeMarkdown("[![预览](./shot.png)](https://example.com/full)", {
    chatId: "c1",
    baseDir: "/ws",
  });
  assertNoNestedAnchors(linkedExt, "linked local image external href");
  assert.match(linkedExt, /^<p><a class="md-img-link" href="https:\/\/example\.com\/full"[^>]*><img class="md-img" src="\/api\/chats\/c1\/files\/raw\?path=%2Fws%2Fshot\.png" alt="预览" loading="lazy" data-md-img-path="\/ws\/shot\.png" \/><\/a><\/p>$/);

  // Linked local image pointing to local image renders standalone clickable lightbox <img> cleanly
  const linkedLocal = md.renderSafeMarkdown("[![预览](./thumb.png)](./full.png)", {
    chatId: "c1",
    baseDir: "/ws",
  });
  assert.match(linkedLocal, /^<p><img class="md-img" src="\/api\/chats\/c1\/files\/raw\?path=%2Fws%2Fthumb\.png" alt="预览" loading="lazy" data-preview-img="\/api\/chats\/c1\/files\/raw\?path=%2Fws%2Ffull\.png" data-preview-name="预览" data-md-img-path="\/ws\/thumb\.png" \/><\/p>$/);

  // Linked image with javascript: imgUrl or javascript: linkUrl stays strictly safe
  const xssLinked = md.renderSafeMarkdown(
    "[![evil](javascript:alert(1))](https://example.com) [![ok](./ok.png)](javascript:alert(1))",
    { chatId: "c1", baseDir: "/ws" },
  );
  assert.doesNotMatch(xssLinked, /javascript:/i);
  assert.doesNotMatch(xssLinked, /\bon(?:error|load)\s*=/i);
  assert.match(xssLinked, /src="\/api\/chats\/c1\/files\/raw\?path=%2Fws%2Fok\.png"/);
});

test("renderSafeMarkdown LRU cache isolates chatId and baseDir", () => {
  const snippet = "![图](./same.png)";
  const noCtx = md.renderSafeMarkdown(snippet);
  const c1DirA = md.renderSafeMarkdown(snippet, { chatId: "chat_a", baseDir: "/dir/a" });
  const c1DirB = md.renderSafeMarkdown(snippet, { chatId: "chat_a", baseDir: "/dir/b" });
  const c2DirA = md.renderSafeMarkdown(snippet, { chatId: "chat_b", baseDir: "/dir/a" });

  assert.doesNotMatch(noCtx, /<img\b/i);
  assert.match(c1DirA, /\/api\/chats\/chat_a\/files\/raw\?path=%2Fdir%2Fa%2Fsame\.png/);
  assert.match(c1DirB, /\/api\/chats\/chat_a\/files\/raw\?path=%2Fdir%2Fb%2Fsame\.png/);
  assert.match(c2DirA, /\/api\/chats\/chat_b\/files\/raw\?path=%2Fdir%2Fa%2Fsame\.png/);
  // Re-reading returns exact isolated cached outputs
  assert.equal(md.renderSafeMarkdown(snippet), noCtx);
  assert.equal(md.renderSafeMarkdown(snippet, { chatId: "chat_a", baseDir: "/dir/a" }), c1DirA);
  assert.equal(md.renderSafeMarkdown(snippet, { chatId: "chat_a", baseDir: "/dir/b" }), c1DirB);
  assert.equal(md.renderSafeMarkdown(snippet, { chatId: "chat_b", baseDir: "/dir/a" }), c2DirA);
});

test("bindImagePreviewClicks opens lightbox and degrades broken md-img to Calm Monochrome fallback", () => {
  const src = fs.readFileSync(APP_JS_PATH, "utf8");
  const start = src.indexOf("function bindImagePreviewClicks(");
  const end = src.indexOf("function normalizeClientChatRef(", start);
  assert.ok(start >= 0 && end > start, "bindImagePreviewClicks not found");

  const openedLightbox = [];
  const openedFiles = [];
  const makeEl = (tag, attrs = {}, extra = {}) => {
    const listeners = {};
    const el = {
      tagName: tag.toUpperCase(),
      dataset: {},
      className: "",
      title: "",
      textContent: "",
      type: "",
      parentNode: null,
      complete: Boolean(extra.complete),
      naturalWidth: extra.naturalWidth ?? 0,
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      closest: () => extra.closestAnchor || null,
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
      dispatch: (ev) => listeners[ev]?.({ stopPropagation() {}, preventDefault() {} }),
      replaceWith: (next) => { el.replacedWith = next; },
    };
    return el;
  };

  const okImg = makeEl("img", {
    src: "/api/chats/c1/files/raw?path=%2Fws%2Fok.png",
    alt: "ok",
    "data-preview-img": "/api/chats/c1/files/raw?path=%2Fws%2Fok.png",
    "data-preview-name": "ok.png",
    "data-md-img-path": "/ws/ok.png",
  });
  const brokenCached = makeEl(
    "img",
    {
      src: "/api/chats/c1/files/raw?path=%2Fws%2Fgone.png",
      alt: "gone.png",
      "data-md-img-path": "/ws/gone.png",
    },
    { complete: true, naturalWidth: 0 },
  );
  const brokenSvgInLink = makeEl(
    "img",
    {
      src: "/api/chats/c1/files/raw?path=%2Fws%2Fchart.svg",
      alt: "chart.svg",
      "data-md-img-path": "/ws/chart.svg",
    },
    { complete: true, naturalWidth: 0, closestAnchor: {} },
  );

  const root = {
    querySelectorAll: (sel) => {
      if (sel === "[data-preview-img]") return [okImg];
      if (sel === "img.md-img") return [okImg, brokenCached, brokenSvgInLink];
      return [];
    },
  };
  const sandbox = {
    document: { createElement: (tag) => makeEl(tag) },
    window: { AgentWorkbench: { openFile: (cid, p) => openedFiles.push([cid, p]) } },
    openImageLightbox: (u, n) => openedLightbox.push([u, n]),
    decodeURIComponent,
  };
  vm.runInNewContext(src.slice(start, end), sandbox, { filename: "bind-img-harness.js" });

  sandbox.bindImagePreviewClicks(root);
  okImg.dispatch("click");
  assert.deepEqual(openedLightbox, [["/api/chats/c1/files/raw?path=%2Fws%2Fok.png", "ok.png"]]);

  // Already-broken non-SVG degrades immediately
  assert.equal(brokenCached.replacedWith?.tagName, "BUTTON");
  assert.equal(brokenCached.replacedWith?.className, "md-img-fallback is-clickable");
  brokenCached.replacedWith.dispatch("click");
  assert.deepEqual(openedFiles, [["c1", "/ws/gone.png"]]);

  // SVG with naturalWidth=0 does NOT false-positive before error event, but degrades on real error
  assert.equal(brokenSvgInLink.replacedWith, undefined);
  brokenSvgInLink.dispatch("error");
  assert.equal(brokenSvgInLink.replacedWith?.tagName, "SPAN");
  assert.equal(brokenSvgInLink.replacedWith?.className, "md-img-fallback");
});

test("Indented fenced code blocks: real nested list repro keeps <pre><code> inside <li>, strips common indent, and preserves list continuity", () => {
  const repro = [
    "2. **触发跳转的精确逻辑**",
    "   - `chunk-content.js` 调用 `sso.getLoginStatus()`：",
    "     ```js",
    "     const { status, loginUrl } = await sso.getLoginStatus();",
    "     if (!status) {",
    "       // 上报「首个子应用加载后刷新登录态失败」并直接跳走",
    "       location.href = loginUrl;",
    "     }",
    "     ```",
    "   - `chunk-micro-runtime.js` 中继续...",
  ].join("\n");

  const html = md.renderSafeMarkdown(repro);
  const expectedCode = [
    "const { status, loginUrl } = await sso.getLoginStatus();",
    "if (!status) {",
    "  // 上报「首个子应用加载后刷新登录态失败」并直接跳走",
    "  location.href = loginUrl;",
    "}",
  ].join("\n");

  assert.equal(
    html,
    `<ol><li><strong>触发跳转的精确逻辑</strong><ul><li><code>chunk-content.js</code> 调用 <code>sso.getLoginStatus()</code>：<pre data-lang="js"><code class="lang-js">${expectedCode}</code></pre></li><li><code>chunk-micro-runtime.js</code> 中继续...</li></ul></li></ol>`,
  );
  // LRU cache returns exact same HTML on second render
  assert.equal(md.renderSafeMarkdown(repro), html);
});

test("Indented fenced code blocks: 4/5/8 spaces, tabs, mixed space+tab stops, partial tab strip, and under-indented lines", () => {
  // 4-space fence with blank line inside
  const sp4 = ["- a", "    ```py", "    def f():", "", "        return 1", "    ```", "- b"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(sp4),
    '<ul><li>a<pre data-lang="py"><code class="lang-py">def f():\n\n    return 1</code></pre></li><li>b</li></ul>',
  );

  // 8-space fence nested inside deep list
  const sp8 = ["1. L1", "   - L2", "     - L3", "        ```ts", "        if (ok) {", "          go();", "        }", "        ```", "     - L3b"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(sp8),
    '<ol><li>L1<ul><li>L2<ul><li>L3<pre data-lang="ts"><code class="lang-ts">if (ok) {\n  go();\n}</code></pre></li><li>L3b</li></ul></li></ul></li></ol>',
  );

  // Tab-indented fence keeps inner tab and strips only 1 tab (4 cols)
  const tabFence = ["- tab", "\t```sh", "\techo 1", "\t\techo 2", "\t```"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(tabFence),
    '<ul><li>tab<pre data-lang="sh"><code class="lang-sh">echo 1\n\techo 2</code></pre></li></ul>',
  );

  // Mixed space + tab uses modulo-4 tab stop (2 spaces + \t == col 4, not col 6)
  const mixedTab = ["- mix", "  \t```js", "    const x = 1;", "      const y = 2;", "  \t```"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(mixedTab),
    '<ul><li>mix<pre data-lang="js"><code class="lang-js">const x = 1;\n  const y = 2;</code></pre></li></ul>',
  );

  // Partial tab expansion (indent 2 vs leading \t) + under-indented line kept intact
  const partialTab = ["- pt", "  ```js", "\tindented();", " short();", "  ```"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(partialTab),
    '<ul><li>pt<pre data-lang="js"><code class="lang-js">  indented();\nshort();</code></pre></li></ul>',
  );
});

test("Indented fenced code blocks: list closure boundaries, nesting, unclosed fallback, tilde, blockquote, table cut, and XSS safety", () => {
  // Top-level fence (indent 0 <= listStack[0].indent) closes list
  const topFence = ["- a", "```js", "const x = 1;", "```"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(topFence),
    '<ul><li>a</li></ul><pre data-lang="js"><code class="lang-js">const x = 1;</code></pre>',
  );

  // Indented top-level list followed by same-indent fence closes list
  const sameIndent = ["  - a", "  ```js", "  const x = 1;", "  ```"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(sameIndent),
    '<ul><li>a</li></ul><pre data-lang="js"><code class="lang-js">const x = 1;</code></pre>',
  );

  // Fence at outer list content indent (3) pops inner ul(3) and stays inside ol(0)
  const outerLevel = ["1. outer", "   - inner", "   ```js", "   const x = 1;", "   ```", "2. next"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(outerLevel),
    '<ol><li>outer<ul><li>inner</li></ul><pre data-lang="js"><code class="lang-js">const x = 1;</code></pre></li><li>next</li></ol>',
  );

  // 4-backtick indented fence wrapping 3-backtick fence + unclosed indented fence + tilde fence + XSS
  const fourTick = ["- doc", "    ````markdown", "    ```js", "    const a = '<script>1</script>';", "    ```", "    ````"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(fourTick),
    '<ul><li>doc<pre data-lang="markdown"><code class="lang-markdown">```js\nconst a = \'&lt;script&gt;1&lt;/script&gt;\';\n```</code></pre></li></ul>',
  );

  const tilde = ["- t", "    ~~~yaml", "    a:", "      b: <img src=x onerror=alert(1)>", "    ~~~", "- t2"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(tilde),
    '<ul><li>t<pre data-lang="yaml"><code class="lang-yaml">a:\n  b: &lt;img src=x onerror=alert(1)&gt;</code></pre></li><li>t2</li></ul>',
  );

  const unclosed = ["- u", "    ```js", "    if (x) {", "      '<script>bad</script>';"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(unclosed),
    '<ul><li>u<pre data-lang="js"><code class="lang-js">if (x) {\n  \'&lt;script&gt;bad&lt;/script&gt;\';</code></pre></li></ul>',
  );

  // Info string containing backtick is NOT treated as a fence
  const badInfo = ["- x", "    ```foo`bar", "    plain"].join("\n");
  assert.doesNotMatch(md.renderSafeMarkdown(badInfo), /<pre\b/);

  // Blockquote wrapping nested list with indented fence
  const quoteListFence = ["> - q1", ">     ```js", ">     const q = 1;", ">       return q;", ">     ```", "> - q2"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(quoteListFence),
    '<blockquote class="md-quote"><ul><li>q1<pre data-lang="js"><code class="lang-js">const q = 1;\n  return q;</code></pre></li><li>q2</li></ul></blockquote>',
  );

  // GFM table terminated cleanly by indented fence
  const tableCut = ["| A | B |", "| --- | --- |", "| 1 | 2 |", "    ```js", "    const t = 1;", "    ```"].join("\n");
  const tableHtml = md.renderSafeMarkdown(tableCut);
  assert.match(tableHtml, /<\/table><\/div><pre data-lang="js"><code class="lang-js">const t = 1;<\/code><\/pre>/);
});

test("Outer fences are never prematurely closed by deeper-indented inner fences (Defect #1 regression)", () => {
  // Top-level ```markdown wrapping 4-space inner ```js ... ```
  const nested4 = [
    "```markdown",
    "- 示例",
    "    ```js",
    "    const x = 1;",
    "    ```",
    "    // 仍在示例内",
    "```",
  ].join("\n");
  assert.equal(
    md.renderSafeMarkdown(nested4),
    '<pre data-lang="markdown"><code class="lang-markdown">- 示例\n    ```js\n    const x = 1;\n    ```\n    // 仍在示例内</code></pre>',
  );

  // 4-space outer fence wrapping 8-space inner fence
  const nested48 = [
    "- outer",
    "    ```markdown",
    "    - inner",
    "        ```js",
    "        const x = 1;",
    "        ```",
    "        // 仍在内层示例",
    "    ```",
  ].join("\n");
  assert.equal(
    md.renderSafeMarkdown(nested48),
    '<ul><li>outer<pre data-lang="markdown"><code class="lang-markdown">- inner\n    ```js\n    const x = 1;\n    ```\n    // 仍在内层示例</code></pre></li></ul>',
  );

  // Tab and mixed space+tab closing lines (col 4 > 0 + 3) must not close indent-0 fence
  const nestedTab = ["```markdown", "\t```", "  \t```", "still inside", "```"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(nestedTab),
    '<pre data-lang="markdown"><code class="lang-markdown">\t```\n  \t```\nstill inside</code></pre>',
  );

  // indent=4 fence still tolerates indent=0 and indent=7 closing lines
  const tol0 = ["- a", "    ```js", "    const a = 1;", "```", "- b"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(tol0),
    '<ul><li>a<pre data-lang="js"><code class="lang-js">const a = 1;</code></pre></li><li>b</li></ul>',
  );
  const tol7 = ["- a", "    ```js", "    const a = 1;", "       ```", "- b"].join("\n");
  assert.equal(
    md.renderSafeMarkdown(tol7),
    '<ul><li>a<pre data-lang="js"><code class="lang-js">const a = 1;</code></pre></li><li>b</li></ul>',
  );
});

test("Chat inline media integration: bare filename via resource index, qr-image API path, QR preview flag, ASCII QR class, and mediaSig cache isolation", async () => {
  await import("../src/ui/modules/chat-inline-media.js");
  const cim = globalThis.WorkbenchChatInlineMedia;
  const chatV1 = {
    id: "chat_md_qr",
    defaultCwd: "/ws",
    resources: [
      { id: "r1", kind: "evidence", path: "/ws/growth_ledger_maxh_1440_scrolled.png", rawUrl: "/api/chats/chat_md_qr/files/raw?path=%2Fws%2Fgrowth_ledger_maxh_1440_scrolled.png", mimeType: "image/png" },
      { id: "r2", kind: "evidence", subtype: "qrcode", path: "/ws/login_qr.png", rawUrl: "/api/chats/chat_md_qr/files/raw?path=%2Fws%2Flogin_qr.png", meta: { isQrCode: true, qrCropUrl: "/api/chats/chat_md_qr/resources/r2/qr-image" } },
    ],
  };
  const src = fs.readFileSync(APP_JS_PATH, "utf8");
  const escStart = src.indexOf("function esc(");
  const escEnd = src.indexOf("function fmtTime(", escStart);
  const mdStart = src.indexOf("// ==================== Safe Markdown Renderer ====================");
  const mdEnd = src.indexOf("function extractPlainSummaryText(", mdStart);
  const sandbox = { RegExp, Object, Array, String, Number, Boolean, Math, globalThis: { WorkbenchChatInlineMedia: cim } };
  vm.runInNewContext(`${src.slice(escStart, escEnd)}\n${src.slice(mdStart, mdEnd)}`, sandbox);

  const bareHtml = sandbox.renderSafeMarkdown("![账本](growth_ledger_maxh_1440_scrolled.png)", { chatId: "chat_md_qr", chat: chatV1 });
  assert.match(bareHtml, /src="\/api\/chats\/chat_md_qr\/files\/raw\?path=%2Fws%2Fgrowth_ledger_maxh_1440_scrolled\.png"/);
  assert.match(bareHtml, /data-md-img-path="\/ws\/growth_ledger_maxh_1440_scrolled\.png"/);

  const qrResHtml = sandbox.renderSafeMarkdown("![扫码](login_qr.png)", { chatId: "chat_md_qr", chat: chatV1 });
  assert.match(qrResHtml, /src="\/api\/chats\/chat_md_qr\/resources\/r2\/qr-image"/);
  assert.match(qrResHtml, /data-preview-qr="1"/);

  const qrApiHtml = sandbox.renderSafeMarkdown("![直链](/api/chats/chat_md_qr/resources/r2/qr-image?v=1)", { chatId: "chat_md_qr" });
  assert.match(qrApiHtml, /<img class="md-img" src="\/api\/chats\/chat_md_qr\/resources\/r2\/qr-image\?v=1"/);

  const chatV2 = { ...chatV1, resources: [{ ...chatV1.resources[0], rawUrl: "/api/chats/chat_md_qr/files/raw?path=%2Fws%2Fv2.png", updatedAt: 99 }] };
  const bareV2 = sandbox.renderSafeMarkdown("![账本](growth_ledger_maxh_1440_scrolled.png)", { chatId: "chat_md_qr", chat: chatV2 });
  assert.match(bareV2, /v2\.png/, "mediaSig must invalidate LRU cache when resources update");

  const asciiQr = [
    "```",
    "█▀▀▀▀▀█ ▄ █▀▀▀▀▀█",
    "█ ███ █ █ █ ███ █",
    "█ ▀▀▀ █ ▄ █ ▀▀▀ █",
    "▀▀▀▀▀▀▀ █ ▀▀▀▀▀▀▀",
    "█▄▄█▄▀█▀▄ █▄▀▄█▄█",
    "█▀▀▀▀▀█ ▀▄█ █ ▄ █",
    "```",
  ].join("\n");
  assert.match(sandbox.renderSafeMarkdown(asciiQr), /<pre class="md-qr-ascii" data-qr-ascii="1"><code>/);
});
