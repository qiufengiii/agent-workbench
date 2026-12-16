# Agent Workbench 研发与发布规范（构建版 vs 开发版隔离）

本项目已将**日常使用（构建版 Release）**与**开发调试（开发版 Dev）**彻底分离。所有开发者与 Coding Agent 必须遵守以下规则，确保改代码、联调与重启绝不影响正在使用的正式版。

## 环境对照表

| 维度 | 构建版本（Release / 日常使用） | 开发版本（Dev / 研发调试） |
| :--- | :--- | :--- |
| **App 位置** | `~/Applications/AgentWorkbench.app` | `dist/dev/AgentWorkbenchDev.app` |
| **Bundle ID** | `local.agent.workbench.admin` | `local.agent.workbench.dev` |
| **运行代码** | `.app/Contents/Resources/app/`（构建时打包的独立快照） | 当前仓库 `src/`（实时源码） |
| **服务端口** | `18765` | `18766` |
| **数据与配置目录** | 仓库根目录 `config.json` 与 `state/` | 隔离目录 `.dev-runtime/`（独立 `config.json` 与 `state/`） |
| **通道与插件默认行为** | 按 `config.json` 自动加载并启用已配置的通道与插件 | 默认**不自动启动外部通道桥接**；首次启动自动生成安全配置（`dryRun: true`、`startPaused: true`），并使用独立运行时隔离键（`__workbenchBridgeDisp_dev`）避免顶掉正式版监听 |

## 强制研发规则

1. **开发调试一律走开发版（`:18766` + `.dev-runtime/`）**：
   - Web / 后端联调：`npm run dev` 或 `npm run dev:watch`（修改 `src/*.mjs` 自动重启开发版）
   - 原生 macOS 客户端联调：`npm run dev:app`（自动按需重编 `dist/dev/AgentWorkbenchDev.app` 并启动）
   - 停止开发版：`npm run dev:stop`
2. **禁止在开发过程中干扰正在运行的正式版**：
   - 不要运行 `npm run admin` 抢占 `18765` 端口，不要在调试阶段 kill `18765` 端口或 `AgentWorkbench.app`。
   - 不要在调试中直接修改根目录 `config.json` 或 `state/`。
3. **验证通过后再显式发布构建版**：
   - 仅重新打包安装到 `~/Applications/AgentWorkbench.app`（不中断当前运行）：`npm run build:release`
   - 打包并平滑重启正式版切换到最新构建：`npm run release`
   - 查看双环境状态：`npm run status`
   - 固化 macOS 本地代码签名证书（一次性，避免每次 `npm run release` 因 ad-hoc 签名 `cdhash` 变更导致 macOS TCC / App 管理反复弹窗）：`npm run setup:codesign`（只读状态检查用 `npm run setup:codesign -- --check`）；`macos/build.sh` 自动优先使用 `AgentWorkbench Local CodeSign`（支持 `WORKBENCH_CODESIGN_IDENTITY` 覆盖或设 `-` 回退 ad-hoc、`WORKBENCH_CODESIGN_KEYCHAIN` 指定隔离钥匙串）。
4. **开源安全门禁与插件边界**：
   - 私有或组织专属集成一律放在 gitignored 的 `local-plugins/` 目录，严禁硬编码到核心 `src/` 或开源文档中。
   - 初次克隆仓库后建议运行 `npm run prepare:hooks` 启用 `.githooks/pre-commit` 防泄漏钩子；提交或推送前可运行 `npm run check:public` 与 `npm run test:oss` 验证开源安全性与纯开源模式兼容性。

---

## UI 视觉与审美红线（禁止 AI 模板风）

在 Agent Workbench 中设计、新增或重构任何页面、面板、浮层、卡片、列表、侧边栏、徽章或按钮时，所有开发者与 Coding Agent **必须严格遵守以下视觉红线**，彻底杜绝典型「AI 生成 SaaS Dashboard 模板风」：

### 绝对禁区

1. **禁止左侧彩色粗竖条与彩色外框**：
   - 严禁给列表项或卡片加左侧彩色强调竖条（如 `border-left: 3px solid ...`、`.card-rail` 等蓝/橙/红竖条一律禁止）。
   - 严禁给卡片、提示框或弹窗加红/黄/蓝等彩色外边框（如 `.risk-critical` / `.risk-high` 彩框）。
   - 严禁使用虚线大空态框（`border: 1px dashed ...`）包装空状态或占位内容。
2. **禁止重边框厚卡片与底部刺眼大按钮**：
   - 严禁把简单列表项强行撑成带重边框、大圆角、多层内嵌盒子的厚卡片。
   - 严禁在列表行左下角堆放刺眼的纯白/鲜红大按钮，以及在按钮文案中堆砌冗余装饰符号（如 `→`、`✓`、多余前缀图标）。
3. **禁止花哨彩色药丸、刺眼红球与滥用动效**：
   - 严禁在每行顶部或标题旁堆砌多个彩色底色药丸、带图标类型 Tag 或「待阅」等低信噪比废标签。
   - 严禁使用刺眼的鲜红实心数字圆球计数（侧边栏与页签计数一律保持克制中性灰）。
   - 严禁使用脉冲发光动画（pulse/glow）和随处可见的旋转 loading 圈（spinner）。

### 必须坚持的设计原则（Calm Monochrome）

1. **极简克制单色桌面质感**：参考 Linear、Antigravity、ChatGPT、T3 Code 以及本仓库标杆样式 [`src/ui/ask-user-question.css`](./src/ui/ask-user-question.css)（Flat、单层微框极简浮层）与 [`src/ui/styles.css`](./src/ui/styles.css)（无边框柔和表面色阶与双主题设计令牌）。
2. **靠表面色阶与排版建立层级**：尽最大可能减少 `border` 与分割线，优先通过表面色阶（`--canvas` / `--surface` / `--surface-subtle` / hover 微亮）、精准字重与字号层级、对齐留白、以及克制的 hover 轻反馈（如次要行内操作悬停显现）营造高级桌面应用质感；列表优先采用紧凑 Flat List + 整行点击交互。
3. **克制语义色与双主题实屏验收**：去噪不等于机械删除样式导致界面简陋失衡；语义色仅用于极少数真正需要区分的轻量元素（如待回答/待审批的 6px 柔和圆点、错误提示条的 `--red-soft` / `--red-fg`），且深色模式中性灰规则不得覆盖错误/告警态语义色。任何 UI 改动都必须在**浅色与深色（`html.dark`）双主题**下核对可读性与层次平衡。
