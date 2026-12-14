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
