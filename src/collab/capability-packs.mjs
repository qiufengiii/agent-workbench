/**
 * L1 on-demand capability pack definitions, deterministic trigger regexes,
 * and pack renderers for the collaborative agent prompt compiler.
 */

export const CAPABILITY_PACKS = Object.freeze({
  BROWSER: "browser",
  LOCKED_USE: "locked_use",
  MR_REVIEW: "mr_review",
  AUTOMATION: "automation",
  EXTERNAL_REPLY: "external_reply",
  PREVIEW: "preview",
  MEMORY_TOOLS: "memory_tools",
  WORKTREE_MR: "worktree_mr",
});

export const CAPABILITY_PACK_ORDER = Object.freeze([
  CAPABILITY_PACKS.PREVIEW,
  CAPABILITY_PACKS.BROWSER,
  CAPABILITY_PACKS.LOCKED_USE,
  CAPABILITY_PACKS.MR_REVIEW,
  CAPABILITY_PACKS.WORKTREE_MR,
  CAPABILITY_PACKS.AUTOMATION,
  CAPABILITY_PACKS.EXTERNAL_REPLY,
  CAPABILITY_PACKS.MEMORY_TOOLS,
]);

export const VALID_PACK_SET = new Set(CAPABILITY_PACK_ORDER);

export const CAPABILITY_INDEX_LINE =
  "【按需能力】browser/locked_use/preview/mr_review/worktree_mr/automation/external_reply/memory_tools 触发时自动补注详规。";

// Deterministic capability trigger regexes (zero LLM cost).
export const BROWSER_TRIGGER_RE =
  /(?:WORKBENCH_BROWSER_CTL|browser[-_]?ctl|browser_open|browser_watch|右侧浏览器|内置浏览器|浏览器人工操作|浏览器状态监测|打开(?:页面|网页|链接|浏览器)|截屏|截图|screenshot|console\s*(?:报错|错误|日志|error)|network\s*(?:报错|失败|请求|failed)|扫码|二维码|登录态|验证码|captcha|人脸核身|页面交互|点击(?:按钮|元素)|表单填写|playwright|e2e|端到端|实屏验收|网页验收|界面走查|视觉走查|ui\s*走查|浅色.{0,6}深色|深色.{0,6}浅色|https?:\/\/[^\s]*\.localhost\b)/i;

export const QA_UI_BROWSER_TRIGGER_RE =
  /(?:ui|页面|前端|样式|视觉|界面|渲染|浏览器|preview|预览|截图|截屏)/i;

export const LOCKED_USE_TRIGGER_RE =
  /(?:cua[-_]?driver|\bscreen_locked\b|\bCGSSessionScreenIsLocked\b|\bWORKBENCH_LOCKED_USE_CTL\b|\bworkbench_locked_use_[a-z_]*|\blocked[-_]?use\b|\b(?:launch_app|bring_to_front)\b|锁屏|隐私屏|防窥屏|防窥遮罩|(?<!(?:指纹|面容|人脸|声纹|手势).{0,2})(?<!(?:分布式|互斥|读写|自旋|乐观|悲观|死|表|行|文件|加|被)锁.{0,12})(?:受控|自动|手动|临时|远程)解锁(?!\s*(?:该|此|当前)?(?:新|更多|全部|隐藏)?(?:用户|账号|账户|订单|表单|编辑|按钮|输入框|控件|字段|文档|文件|手机|技能|成就|关卡|皮肤|道具|角色|剧情|章节|特性|并发|潜力|会员|高级版))|(?:屏幕|桌面|电脑|mac(?:os)?|本机).{0,6}解锁|解锁\s*(?:当前\s*)?(?:屏幕|桌面|电脑|mac(?:os)?|本机|会话|隐私屏|防窥)|外部\s*(?:浏览器|chrome|edge|brave|safari)|桌面(?:操控|控制|操作|自动化|gui)|\bgui\s*(?:自动化|操作|操控|解锁|任务)|自动化\s*gui)/i;

export const PREVIEW_TRIGGER_RE =
  /(?:预览(?:域名|服务|链接|地址|环境|页面)?|preview(?:\s+server|\s+domain|\s+url)?|bind_preview_port|start_preview_server|起(?:一个|个)?(?:本地)?(?:服务|dev|前端)|启动(?:本地)?(?:服务|前端|开发服|预览)|pnpm\s+(?:run\s+)?dev|yarn\s+dev|npm\s+run\s+dev|dev\s*server|本地服务端口|绑定端口|https?:\/\/[^\s]*\.localhost\b)/i;

export const MR_REVIEW_TRIGGER_RE =
  /(?:\b(?:pr|mr|cr)\b|pull[\s_-]?request|merge[\s_-]?request|code[\s_-]?review|mr_review|mr_control|mr_merged|评审(?:群|人|意见|结论|阻塞|通过|核准)|提\s*(?:pr|mr)|合(?:并|入)\s*(?:pr|mr|代码|分支)|核准|lgtm|reviewMode|peer_review|author_gateway|github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|merge_requests\/\d+|mrId=\d+)/i;

export const WORKTREE_MR_TRIGGER_RE =
  /(?:prepare_mr_worktree|peer_review|隔离\s*worktree|他人\s*(?:pr|mr)|别人的?\s*(?:pr|mr)|检出\s*(?:pr|mr)\s*分支|拉取\s*(?:pr|mr)\s*分支|worktree.{0,16}(?:mr|pr)|(?:mr|pr).{0,16}worktree)/i;

export const AUTOMATION_TRIGGER_RE =
  /(?:create_automation|定时任务|定时器|提醒我|闹钟|每天|每周|每月|每隔\s*\d+|每\s*\d+\s*(?:分钟|小时|天)|工作日\s*\d|cron(?:Expr)?|scheduleType|runAt|intervalMinutes|(?:明|后|今)天\s*(?:上午|下午|晚上|早[上晨]|\d{1,2}\s*[点时:])|\d{1,2}\s*[点时:]\s*\d{0,2}\s*(?:分)?\s*(?:提醒|执行|运行|发|检查|跑)|\d+\s*(?:分钟|小时|秒)(?:后|之后)\s*(?:提醒|执行|运行|检查|发)|schedule\s+(?:a\s+)?(?:task|job|reminder)|remind\s+me\s+(?:in|at|every)|every\s+(?:day|week|hour|\d+\s*(?:min|minutes|hours)))/i;

export const EXTERNAL_REPLY_TRIGGER_RE =
  /(?:send_external_reply|回发(?:外部|群|消息|结果|结论)|同步到外部(?:会话|群)|关联外部会话|外部会话)/i;

export const MEMORY_TRIGGER_RE =
  /(?:search_memory|read_memory|save_memory|flag_memory|lookup_chat|记住(?:这个|这条|以后|规范|流程|教训)?|沉淀(?:经验|规范|记忆|sop)|长期记忆|经验记忆|工作流目录|记忆过时|纠偏记忆|跨对话|历史对话|之前(?:那个|的)?对话|已归档(?:对话)?|查(?:一下|阅)(?:之前|历史)对话)/i;

/**
 * Build canonical preview isolation policy line for a chat/workspace pair.
 *
 * @param {object} chat
 * @param {object|null} workspace
 * @returns {string}
 */
export function buildPreviewPolicyLine(chat = {}, workspace = null) {
  const previewDomain = String(chat?.previewDomain || "").trim();
  const previewUrl = previewDomain ? `https://${previewDomain}` : "";
  const defaultPreviewCmd = String(workspace?.defaultPreviewCommand || "").trim();
  const cmdHint = defaultPreviewCmd ? `（默认命令参考：\`${defaultPreviewCmd}\`）` : "";
  if (previewUrl) {
    return `专属预览域名：${previewUrl}${cmdHint}。禁跑默认 \`pnpm run dev\`/\`yarn dev\`；须监听独立空闲端口绑定本对话域名，禁覆盖全局路由。`;
  }
  return `禁跑默认 \`pnpm run dev\`/\`yarn dev\`${cmdHint}；启动预览须监听独立空闲端口绑定专属域名。`;
}

/**
 * Render an individual L1 capability pack block.
 *
 * @param {string} packId
 * @param {object} ctx
 * @returns {string}
 */
export function renderCapabilityPack(packId, { chat = {}, workspace = null, previewPolicyLine = "" } = {}) {
  const previewDomain = String(chat?.previewDomain || "").trim();
  const previewUrl = previewDomain ? `https://${previewDomain}` : "https://<本对话域名>";
  const effectivePreviewPolicy = String(previewPolicyLine || "").trim() || buildPreviewPolicyLine(chat, workspace);

  switch (packId) {
    case CAPABILITY_PACKS.BROWSER:
      return [
        "【L1 能力包 · 浏览器操控与实时监测】",
        `- CLI(\`$WORKBENCH_BROWSER_CTL\`，已注\`WORKBENCH_BRIDGE_URL/CHAT_ID/MEMBER_ID/PREVIEW_DOMAIN\`)：\`navigate "${previewUrl}" [--new-tab|--same-tab|--tab <id>]\`、` +
          "`state --live`、`dom --mode interactive`、`tabs|new-tab|switch-tab|close-tab`、`click|type|select|scroll|press|wait|eval`、" +
          "`console --level error|warn|all`、`network --failed|--status 5xx|--filter <kw>`、`screenshot --title \"...\"`、`watch|watches|unwatch`。",
        '- 动作：`{"type":"browser_open","url":"https://...","foreground":false,"newTab":false,"tabId":"","reuseTab":false}`；' +
          '`{"type":"browser_watch","target":"background|foreground","tabId":"","bringToFront":true,"reason":"","until":{"urlChanged":true,"urlContains":[],"urlNotContains":[],"selector":[],"selectorGone":[],"text":[],"textGone":[],"js":""},"matchMode":"any|all","resumePrompt":"","pollIntervalMs":1200,"timeoutMs":600000}`；' +
          '`{"type":"browser_watch_cancel","watchId":"","reason":""}`。',
        "- 取证：验收须以真实 `console`/`network`/`screenshot` 实查结果为准，禁凭空描述页面或报错。",
        "- 人工操作卡点实时监测纪律：遇扫码/登录/验证码/上传/人脸核身/人工确认禁让用户“好了告诉我”或sleep/轮询；立即结束本轮并提交`browser_watch`(`bringToFront:true`+`until`+`resumePrompt`)。",
        "- 媒体与二维码呈现：对话中引用的本地图片与侧边浏览器检测到的二维码会自动直接展示在对话流中（二维码附纯白静区裁切预览）。",
      ].join("\n");

    case CAPABILITY_PACKS.LOCKED_USE:
      return [
        "【L1 能力包 · 锁屏受控解锁与隐私屏】",
        '- CLI(`$WORKBENCH_LOCKED_USE_CTL`，与`WORKBENCH_BRIDGE_URL/CHAT_ID/MEMBER_ID`同注)：`node "$WORKBENCH_LOCKED_USE_CTL" status`、`acquire --reason "..." [--ttl <min>]`、`release [--reason "..."]`。',
        "- Local MCP：`workbench_locked_use_status`、`workbench_locked_use_acquire`、`workbench_locked_use_release`。",
        "- 适用时机：外部浏览器/`cua-driver` 遇 `screen_locked` 或执行桌面操作前先 `status`，确认 `screenLocked=true && enabled=true && autoUnlockForAgentGui=true && ready=true` 后再 `acquire`（系统自动解锁并开启对截屏/点击透明的防窥隐私屏）。",
        "- 安全红线：遇 `409`（`HUMAN_TAKEOVER_COOLDOWN`/`AUTO_UNLOCK_SUPPRESSED`，人工接管冷却期或手动锁屏抑制）或 `403`（`LOCKED_USE_DISABLED`/`AGENT_GUI_UNLOCK_DISABLED`/`READONLY_FORBIDDEN`，未启用或只读禁解）立即停止桌面操作并如实回报主人，严禁绕过锁屏或探测系统认证；知晓 `login.keychain-db` 保持锁定边界。",
        "- 收尾纪律：操作结束立即 `release`（系统亦在回合结束/中止/移出时自动释放回锁；若返回 `alreadyUnlockedByUser:true` 说明主人正在使用桌面，不建租约不回锁）。",
      ].join("\n");

    case CAPABILITY_PACKS.PREVIEW:
      return [
        "【L1 能力包 · 隔离预览服务】",
        `- ${effectivePreviewPolicy}汇报可用前须实查端口监听与响应，禁猜测已就绪。`,
        '- 动作：`{"type":"bind_preview_port","port":4321,"label":"服务名"}`；' +
          '`{"type":"start_preview_server","cwd":"可选","command":"命令({{domain}}/{{port}})","mode":"command|static|bind-port","port":4321,"label":"服务名"}`。',
      ].join("\n");

    case CAPABILITY_PACKS.MR_REVIEW:
      return [
        "【L1 能力包 · PR/MR 评审与流转】",
        '- 角色分派：评审他人 PR/MR 拉入 `invite_role{role:"mr_review",reviewMode:"peer_review",mrUrl,initialMessage}`；跟踪本人 PR/MR 用 `reviewMode:"author_gateway"`。',
        "- 证据红线：评论、CI 检查项、合并卡点与核准状态严格以平台实查回执为准，严禁猜测或编造；研发修评审时先查平台真实评论与卡点，极窄边界可说明理由请「MR评审」确认；真实缺陷按推前门禁（全调用方核对+复现反例/定向单测+增量检查+自审 diff）修复推送、解决评论并 `handoff` 复审；核准全绿后遵守合并前汇报确认门禁（仅本 MR 显式授权免确认直合且自动合并开启时，确认无未推提交后直接合并并通知收尾）。",
        '- 动作：`{"type":"mr_control","target":"MR评审或memberId","action":"send_group|bind_reviewer|reassign|nudge|pause|resume","text":"纯文本禁Markdown","preferredReviewer":"","mentionReviewer":true,"mentionTarget":"","mentions":[],"silent":false}`；' +
          '`{"type":"mr_merged","target":"MR评审或memberId","summary":"合入摘要"}`。',
      ].join("\n");

    case CAPABILITY_PACKS.WORKTREE_MR:
      return [
        "【L1 能力包 · 他人 PR/MR 隔离 Worktree】",
        '- 动作：`{"type":"prepare_mr_worktree","mrUrl":"可选","repoName":"可选","sourceBranch":"可选","waitForDeps":true}`（强制隔离不改主工作区，自动预装离线依赖）。',
        "- 红线：仅在隔离 Worktree 中只读排查、跑定向单测或预览 E2E（结论注明 worktree 路径与实跑输出，禁把静态阅读冒充实跑验证）；严禁污染主工作区或代为提交/推送/合并/关闭他人 PR/MR。",
      ].join("\n");

    case CAPABILITY_PACKS.AUTOMATION:
      return [
        "【L1 能力包 · 定时任务创建协议】",
        '- 仅主人明确要求创建时提交：`{"type":"create_automation","name":"","prompt":"","scheduleType":"once|cron|interval","runAt":"ISO/ms","cronExpr":"5字段","intervalMinutes":30,"enabled":true,"isolateWorktree":false,"notifyMacOs":true}`(可选workspaceId/cwd/permissionMode/model/effort)。',
        "- 约束：多日期分别建`once`；时间不明先问；布尔项须为布尔；只读/规划/讨论/排查/执行已有禁建；禁计时器/sleep代替；以App落盘回执为准。",
      ].join("\n");

    case CAPABILITY_PACKS.EXTERNAL_REPLY:
      return [
        "【L1 能力包 · 关联外部会话回发】",
        '- 仅主管理或他人 PR/MR 评审员可用：主人明确要求回发或 `autoReplyOnComplete=true` 且彻底收口时提交 `{"type":"send_external_reply","text":"干净正文","sessionId":"可选默认关联会话","refMsgId":"auto或原消息ID","mentionSender":true,"mentions":[{"uid":"","name":""}]}`（正文仅陈述已核实事实与缺口，禁虚报未执行操作）。',
      ].join("\n");

    case CAPABILITY_PACKS.MEMORY_TOOLS:
      return [
        "【L1 能力包 · 跨对话检索与长期经验记忆】",
        '- 跨对话：`{"type":"lookup_chat","query":"关键词","includeArchived":true}` 或 `{"type":"lookup_chat","chatId":"<id>","query":"可选"}`（提及历史/归档对话禁猜测，先查阅）。',
        '- 记忆：`{"type":"search_memory","query":"...","kind":"workflow|pitfall|preference|repo_knowledge","scope":"global|repo"}` / `{"type":"read_memory","memoryId":"<mem_xxx>"}`；' +
          '沉淀用 `{"type":"save_memory","kind":"...","scope":"global|repo","repoKey":"","roles":["all"],"title":"","summary":"","trigger":"","content":"","antiPatterns":[],"tags":[]}`；' +
          '过时/冲突用 `{"type":"flag_memory","memoryId":"<mem_xxx>","reason":"原因及新事实"}`（记忆与现行代码实查冲突时，以当前代码事实为准并立即提交 `flag_memory`，禁盲从）。',
      ].join("\n");

    default:
      return "";
  }
}
