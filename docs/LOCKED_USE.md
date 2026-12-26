# macOS 锁屏自动解锁（Locked Use）

本文档说明 Agent Workbench macOS 锁屏自动解锁（方案 1）的 `AuthorizationPlugin` 模块架构、安全模型、防变砖机制、系统边界与运维/应急恢复手册。

> [!IMPORTANT]
> 本模块采用**默认关闭、显式安装、失败即回退原生锁屏**设计。构建脚本（`build-plugin.sh`）、只读预检（`preflight.sh`）与离线测试（`run-isolated-tests.sh`）均不会修改 `/Library`、`authorizationdb` 或正在运行的正式版应用。

## 1. 架构与跨模块契约

```mermaid
flowchart LR
  subgraph SystemAuth["macOS 认证进程（root / authorizationhost）"]
    AuthDB["authorizationdb: system.login.screensaver (k-of-n=1)"]
    Plugin["AgentWorkbenchLockedUse.bundle (纯 C)"]
    Fallback["use-login-window-ui（原生锁屏）"]
    AuthDB -->|"优先评估"| Plugin
    AuthDB -.->|"Deny / 超时 / 异常回退"| Fallback
  end

  Policy["policy.plist (root:wheel 0644)"] -->|"lstat + fstat 校验"| Plugin
  Plugin -->|"AF_UNIX 非阻塞 + LOCAL_PEERTOKEN 验签"| Guardian["AgentWorkbench.app LockScreenGuardian"]
  Guardian -->|"单次消费票据"| Ticket["一次性 Unlock Ticket"]
```

### 冻结契约清单

| 项目 | 约定值 |
| --- | --- |
| Bundle 名称 | `AgentWorkbenchLockedUse.bundle` |
| Bundle ID | `local.agent.workbench.locked-use.plugin` |
| 构建产物 | `dist/locked-use/AgentWorkbenchLockedUse.bundle`（Universal: `arm64` + `x86_64`） |
| 安装路径 | `/Library/Security/SecurityAgentPlugins/AgentWorkbenchLockedUse.bundle` |
| 自定义子权限 | `local.agent.workbench.locked-use.unlock`（`class=evaluate-mechanisms`, `tries=1`, `shared=true`, `version=1`） |
| 默认机制名 | `AgentWorkbenchLockedUse:unlock,privileged`（插件 `MechanismCreate` 同时兼容 `unlock` 与 `unlock,privileged`） |
| 父规则合并 | `system.login.screensaver`（`class=rule`, `k-of-n=1`）：保留全部已有第三方规则项，插入自定义权限并确保 `use-login-window-ui` 始终在末尾 |
| 策略文件 | `/Library/Application Support/AgentWorkbench/locked-use/policy.plist`（`root:wheel 0644`） |
| 运行时目录 | `/Library/Application Support/AgentWorkbench/locked-use/run/`（目标控制台用户属主、`0700`） |
| AF_UNIX Socket | `/Library/Application Support/AgentWorkbench/locked-use/run/broker.sock` |

### `policy.plist` 键值

- `socketPath`（string）：AF_UNIX socket 绝对路径（长度须小于 macOS `sun_path` 上限 104 字节，不含 `..`）。
- `expectedUid`（integer）：允许解锁的目标控制台用户 UID（须 `> 0`，拒绝 `root` 与布尔值）。
- `clientRequirement`（string）：`AgentWorkbench.app` 的 Designated Requirement，例如 `identifier "local.agent.workbench.admin" and certificate leaf = H"<CERT_SHA1>"`。

### AF_UNIX 协议（换行分隔 UTF-8 JSON，单帧上限 1024 字节）

插件 -> Guardian（请求）：

```json
{"v":1,"action":"consume_unlock_ticket","nonce":"<32hex>","mechanism":"unlock","sessionUid":501}
```

Guardian -> 插件（响应）：

```json
{"v":1,"allow":true,"ticketId":"...","nonce":"<echoed>","expiresAtMs":1766211000000,"reason":"ok"}
```

插件侧使用严格扁平 JSON 解析器（零 Swift / Objective-C 运行时依赖），拒绝重复键、嵌套对象/数组、控制字符、尾随脏字节、超长响应、协议版本不符、常量时间比对（`timingsafe_bcmp`）不一致的 `nonce`、`allow != true`、空 `ticketId` 以及已过期的 `expiresAtMs`。

## 2. macOS 26.4.1 本机只读实测结论

在 macOS 26.4.1（Build `25E253`，`arm64`，SIP enabled）上的只读实测结论如下：

1. **特权 vs 非特权机制（`unlock,privileged` 选型）**：
   - `SecurityAgent.bundle`（`com.apple.SecurityAgent`, `uid=92`, `NSUIElement=1`, `NSPrincipalClass=SFAgentApp`）与 `authorizationhost.bundle`（`com.apple.authorizationhost`, `uid=0`, `LSBackgroundOnly=1`）均持有 `com.apple.private.security.clear-library-validation = true`，且 `/System/Library/Sandbox/Profiles/` 下均无对应 `.sb` 沙箱配置。
   - **强制使用 `AgentWorkbenchLockedUse:unlock,privileged`**：
     - 运行在无界面的 `authorizationhost`（`LSBackgroundOnly=1`, `uid=0`），避免拉起 `SecurityAgent` UI 造成的弹窗闪烁；
     - **权限强绑定**：`run/` 目录以控制台用户 `0700` 保护、`broker.sock` 为 `0600`（防止同机其他非特权账户探测或伪造票据服务端），因此非特权 `_securityagent`（`uid=92`）无法穿越或连接该 socket；`install.sh` 已明确拒绝 `--unprivileged` 参数以避免误配置导致解锁必然失败，固定写入 `AgentWorkbenchLockedUse:unlock,privileged`，由 `root` 身份的 `authorizationhost` 体系在完成严格 `lstat`、非软链、属主与对端代码签名校验后连接 `broker.sock`；
     - **XPC Helper 实际托管进程（macOS 26.4.1 实测）**：`authd` 调度 `AgentWorkbenchLockedUse:unlock,privileged` 时，实际加载插件并连接 `broker.sock` 的进程为 `/System/Library/Frameworks/Security.framework/Versions/A/MachServices/authorizationhost.bundle/Contents/XPCServices/authorizationhosthelper.arm64.xpc`（`codesign -d -r-` 为 `identifier "com.apple.authorizationhosthelper.arm64" and anchor apple`）。因此 `LockedUseTicketBroker.applePeerRequirementString` 在保持 `anchor apple and (...)` 约束下，除 `com.apple.SecurityAgent`、`com.apple.authorizationhost`、`com.apple.authd` 外，同时放行 `com.apple.authorizationhosthelper.arm64`、`com.apple.authorizationhosthelper.x86_64`、`com.apple.SecurityAgentHelper.arm64` 与 `com.apple.SecurityAgentHelper.x86_64`，并在验签失败日志中补充对端 `pid` 与只读 `kSecCodeInfoIdentifier`（不记录敏感票据）；
     - **无交互认证调用**：`LockScreenGuardian.invokeSystemScreensaverAuthorization` 调用 `AuthorizationCopyRights("system.login.screensaver", ...)` 时仅传 `[.extendRights, .preAuthorize]`（不传 `.interactionAllowed`），避免插件 Deny 时弹出多余的 `SecurityAgent` 密码框，同时记录返回 `OSStatus` 及 `authCopyRights=0 but session still locked after 500ms` 诊断日志；
     - 插件 `MechanismCreate` 仍同时兼容 `unlock` 与 `unlock,privileged`（`authd` 通常会在传入前剥离 `,privileged` 后缀），并在协议 JSON 中统一上报 `"mechanism":"unlock"`。
2. **本地自签证书未设为 `trustRoot`（`CSSMERR_TP_NOT_TRUSTED`）时的动态验签**：
   - 使用 `AgentWorkbench Local CodeSign`（无系统 `trustRoot`、`security find-identity` 标记 `CSSMERR_TP_NOT_TRUSTED`）签名的独立可执行文件，通过 `LOCAL_PEERTOKEN` 获取 `audit_token_t` 后调用：
     - `SecCodeCopyGuestWithAttributes(NULL, { kSecGuestAttributeAudit: token }, kSecCSDefaultFlags, &guest)` -> `0`（成功）
     - `SecCodeCheckValidityWithErrors(guest, kSecCSDefaultFlags, req, &err)` -> `0`（成功）
     - `SecCodeCheckValidityWithErrors(guest, kSecCSStrictValidate, req, &err)` -> `0`（成功）
   - 若将 `req` 改为错误 identifier/证书哈希，或对端为 ad-hoc 签名，则返回 `-67050`（`errSecCSReqFailed`），被插件拒绝。
   - 因此，插件固定使用 `kSecCSStrictValidate` 配合证书叶指纹（`certificate leaf = H"..."`）校验，不要求用户额外将自签证书加入 `System.keychain` 信任根。

## 3. 安全模型与防变砖机制

- **纯 C 实现，零外部运行时依赖**：仅链接 `CoreFoundation.framework` 与 `Security.framework`，编译后由 `build-plugin.sh` 通过 `otool -L` 校验不含 Swift / Objective-C / AppKit 依赖。
- **零环境变量读取**：生产代码不读取任何环境变量。为使离线测试可通过 `dlopen` 直接验证构建出的 Universal bundle，源码包含受控测试入口 `AgentWorkbenchLockedUse_ConfigureForTest`：
  - `uid == 0` 或 `euid == 0` 时直接返回 `EPERM`；
  - 宿主进程名或主 Bundle ID 命中 `SecurityAgent`、`authorizationhost` 或 `authd` 时直接返回 `EPERM`；
  - 若需彻底移除该符号，构建时可传入 `--disable-test-hook`（`-DLOCKED_USE_DISABLE_TEST_HOOK=1`）。
- **防篡改与抗 TOCTOU 校验**：
  - 对 `policy.plist` 及其父目录（生产环境下连同 `AgentWorkbench` 目录）执行 `lstat()`，拒绝符号链接、非普通文件、非 `root` 属主及组/其他用户可写权限；随后用 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC` 打开并复核 `fstat()` 的 `st_dev`/`st_ino`/属主/权限。
  - 对 `socketPath` 的父目录与 socket 文件执行 `lstat()`，拒绝符号链接、非 `S_ISSOCK` 类型、组/其他用户可写目录与异常属主。
  - 连接后校验 `getpeereid()` 等于 `expectedUid`，并通过 `LOCAL_PEERTOKEN` + `SecCodeCheckValidityWithErrors(..., kSecCSStrictValidate, ...)` 验证对端代码签名。
  - 若引擎上下文提供 `uid` 或 `username`，必须与 `expectedUid` 一致；生产模式下额外校验 `/dev/console` 属主（非 `root` 时须等于 `expectedUid`），防止快速用户切换串会话解锁。
- **硬超时与单次 `SetResult` 熔断**：
  - 全链路使用 `O_NONBLOCK` + `poll()` + `SO_NOSIGPIPE`，总预算 `250ms`（基于 `CLOCK_MONOTONIC`）。
  - 独立 `280ms` watchdog 线程使用 `pthread_cond_timedwait_relative_np`（不受 NTP / 休眠唤醒系统时钟跳变影响）。
  - `cancel_pipe` + 互斥锁状态机保证 `SetResult` 严格至多调用一次；`MechanismDeactivate` 立即唤醒阻塞 `poll()`、屏蔽后续迟到 `SetResult` 并只回调一次 `DidDeactivate`；`MechanismDestroy` 通过引用计数与 `active_callback_count` 等待安全退出，避免悬空指针与崩溃。
  - 任意错误、无票据、签名不符、超时或取消均立即返回 `kAuthorizationResultDeny`，由 `k-of-n=1` 自动回退至 `use-login-window-ui`。
- **日志脱敏**：仅通过 `os_log`（subsystem `local.agent.workbench.locked-use`, category `authplugin`）记录 `decision`、`reason` 与 `elapsed_ms`，不记录 `ticketId`、`nonce` 或用户信息。

## 4. 边界与已知限制

### `login.keychain-db` 锁定态边界

- 通过 `AuthorizationPlugin` 解锁屏幕会话**不会**携带用户明文登录密码，因此无法在用户密码解锁路径外自动解密处于锁定状态的 `login.keychain-db`。
- 应对建议：
  - 运行前通过 `bash macos/locked-use-plugin/preflight.sh --json` 查看 `environment.keychainLocked`；
  - 若用户开启了“休眠/锁屏后自动锁定钥匙串”，GUI 应用访问钥匙串时仍可能弹出钥匙串密码框，建议改为不依赖锁屏后自动锁定登录钥匙串，或仅在需要时手动解锁；
  - `AgentWorkbench Local CodeSign` 使用独立本地钥匙串并在构建期解锁，运行时验签只读取对端签名与 leaf 指纹，不依赖 `login.keychain-db` 解锁状态。

### 合盖（Clamshell）与虚拟显示器边界

- 笔记本合盖且未连接外接显示器时，macOS 可能进入睡眠或暂停 WindowServer 合成，`preflight.sh` 会通过 `AppleClamshellState` 检测并输出 `environment.clamshellClosed`。
- 若需合盖持续远程使用，需连接外接显示器（电源接入 Clamshell 模式）或配置受信任的虚拟显示器，并结合电源防休眠策略使用。
- 虚拟显示器回退开关 `lockedUse.virtualDisplayFallback` 当前通过 `config.json` 配置（默认 `false`，详见 `config.example.json`），不在未授权时自动创建虚拟显示器。

### 多用户与快速用户切换边界

- `policy.plist` 仅绑定单个 `expectedUid`（安装时的目标控制台用户）。若当前锁屏会话属主与 `expectedUid` 不符（含切换至其他账号），插件会直接 Deny 并回退原生密码界面。

### SIP 与代码签名边界

- 安装目标位于 `/Library/Security/SecurityAgentPlugins/`（不受 SIP 阻止，但需要 `root` 权限）；若用户应用仍是 ad-hoc 签名（`cdhash` 随每次构建变化），`install.sh` 默认拒绝写入，避免每次重编后解锁失效。请先执行 `npm run setup:codesign && npm run release`。

## 5. 标准操作流程

### 1) 构建 Universal 插件（无需 root）

```bash
bash macos/locked-use-plugin/build-plugin.sh
```

可选：`--disable-test-hook` 可从产物中完全剔除离线测试入口符号（注意：运行 `run-isolated-tests.sh` 时需保留默认构建）。

### 2) 运行离线隔离测试（无需 root / 零系统改动）

```bash
bash macos/locked-use-plugin/tests/run-isolated-tests.sh
```

通过 `dlopen` 直接加载刚构建的 `dist/locked-use/AgentWorkbenchLockedUse.bundle`，覆盖：无 socket（`<50ms` Deny）、挂死 2s 服务端（`<=300ms` 熔断 Deny）、签名不匹配（Deny）、合法签名 + 单次票据（首次 Allow、重放 Deny，同时覆盖 `unlock` 与 `unlock,privileged`）、执行中 `MechanismDeactivate`（安全退出不崩溃且无迟到 `SetResult`），以及软链/可写策略文件、错误 nonce、过期票据、超长响应、UID 不匹配与离线 `authorizationdb` 合并/回滚幂等校验。

### 3) 只读预检（无需 root）

```bash
bash macos/locked-use-plugin/preflight.sh --json
```

输出结构包含 `ok`、`platform`、`osVersion`、`arch`、`builtBundle`、`installedBundle`、`policy`、`authorizationDb`、`environment`、`warnings`、`installCommand`、`rollbackCommand`。

### 4) 显式系统安装（需 root + 二次确认参数）

```bash
sudo bash macos/locked-use-plugin/install.sh --confirm-system-install
```

安装脚本执行前会先跑只读预检，将当前 `system.login.screensaver`（及旧的自定义权限/bundle/策略）备份至 `/Library/Application Support/AgentWorkbench/locked-use/backups/<UTC时间戳>/`，无损合并规则并做安装后核验；任一步骤失败会自动回滚。

### 5) 一键回滚 / 卸载

默认精准回滚（保留其他第三方插件规则，确保 `use-login-window-ui` 完好）：

```bash
sudo bash macos/locked-use-plugin/uninstall.sh
```

强制恢复苹果纯默认 `system.login.screensaver`（`k-of-n=1`, `rule=["use-login-window-ui"]`）：

```bash
sudo bash macos/locked-use-plugin/uninstall.sh --restore-apple-default
```

如需同时删除历史备份目录，可附加 `--purge-backups`。

## 6. Recovery Mode（恢复模式）应急手动恢复手册

正常情况下插件的 `250ms/280ms` 熔断与 `k-of-n=1` 原生回退机制不会阻断手动输入密码解锁。若因外部异常（例如手工误改 `authorizationdb` 或系统升级冲突）导致无法通过锁屏或登录窗口进入系统，请按以下步骤恢复：

1. 重启 Mac 并进入 macOS 恢复模式：
   - Apple Silicon：长按电源键直到出现“正在载入启动选项”，选择“选项” -> “继续”。
   - Intel：开机时按住 `Command + R`。
2. 在顶部菜单栏打开“实用工具” -> “终端”。
3. 确认系统数据卷挂载路径（常见为 `/Volumes/Data` 或 `/Volumes/Macintosh HD - Data`），以下以 `<DATA_VOL>` 代指：
   ```bash
   ls -la /Volumes
   ```
4. 移除插件 bundle、策略与运行时 socket 文件（无需关闭 SIP）：
   ```bash
   rm -rf "<DATA_VOL>/Library/Security/SecurityAgentPlugins/AgentWorkbenchLockedUse.bundle"
   rm -f "<DATA_VOL>/Library/Application Support/AgentWorkbench/locked-use/policy.plist"
   rm -rf "<DATA_VOL>/Library/Application Support/AgentWorkbench/locked-use/run"
   ```
5. 若仍需重置 `authorizationdb`，在 `<DATA_VOL>/private/var/db/auth.db` 存在异常时可优先备份后重启（移除 bundle 后，锁屏仍会通过 `use-login-window-ui` 正常回退）；正常进入系统后立即执行：
   ```bash
   sudo bash macos/locked-use-plugin/uninstall.sh --restore-apple-default
   ```
   确认 `security authorizationdb read system.login.screensaver` 仅包含 `use-login-window-ui` 且 `k-of-n` 为 `1`。

## 7. Agent 受控解锁与隐私屏调用

当用户显式开启 `lockedUse.enabled` 后，Agent 可通过独立开关 `lockedUse.autoUnlockForAgentGui`（boolean，默认 `true`；总开关 `enabled` 仍严格默认 `false`）在锁屏状态下受控申请解锁并启用防窥隐私屏（对截屏与点击透明）。设置面板「触发策略与时长」提供对应的「Agent 桌面任务自动解锁」开关。

### 按需能力包注入（L1 `locked_use`）

Prompt 引擎已将 L1 能力包抽离至 `src/collab/capability-packs.mjs`，新增 `CAPABILITY_PACKS.LOCKED_USE = "locked_use"`。为避免普通问答或纯后端开发任务膨胀上下文，仅在以下任一条件成立时按需注入 `【L1 能力包 · 锁屏受控解锁与隐私屏】`（同一会话内自动去重）：

1. 任务文本命中锁屏/解锁/隐私屏/防窥遮罩、外部浏览器/Chrome、`cua-driver`、`screen_locked`、`CGSSessionScreenIsLocked`、`WORKBENCH_LOCKED_USE_CTL`、`locked_use`/`lockedUse`、桌面操控/GUI 自动化或 `launch_app`/`bring_to_front` 等触发词；
2. `pluginHints` 包含 `WORKBENCH_LOCKED_USE_CTL` 或 `workbench_locked_use_`；
3. 当前状态满足 `lockedUseStatus.enabled === true && lockedUseStatus.screenLocked === true` 且已命中 `browser` 能力包。

### CLI 与 Local MCP 契约

主管理与所有子角色运行时均自动注入 `WORKBENCH_LOCKED_USE_CTL`（与 `WORKBENCH_BRIDGE_URL`、`WORKBENCH_CHAT_ID`、`WORKBENCH_MEMBER_ID` 同注），同时暴露对应 Local MCP 工具：

| 操作 | CLI 用法 | Local MCP 工具 |
| --- | --- | --- |
| 查询状态 | `node "$WORKBENCH_LOCKED_USE_CTL" status` | `workbench_locked_use_status` |
| 申请解锁与隐私屏 | `node "$WORKBENCH_LOCKED_USE_CTL" acquire --reason "..." [--ttl <min>]` | `workbench_locked_use_acquire` |
| 释放租约并回锁 | `node "$WORKBENCH_LOCKED_USE_CTL" release [--reason "..."]` | `workbench_locked_use_release` |

### 权限、冷却期与返回码边界

- **推荐流程**：外部浏览器或 `cua-driver` 遇到 `screen_locked` 或执行桌面操作前，先调用 `status`，确认 `screenLocked=true && enabled=true && autoUnlockForAgentGui=true && ready=true` 后再调用 `acquire`。
- **`403` 拒绝语义**：`LOCKED_USE_DISABLED`（总开关未启用）、`AGENT_GUI_UNLOCK_DISABLED`（Agent 桌面任务自动解锁已关闭）、`READONLY_FORBIDDEN`（只读成员禁止申请解锁）。
- **`409` 抑制语义**：`HUMAN_TAKEOVER_COOLDOWN`（处于人工接管冷却期内）、`AUTO_UNLOCK_SUPPRESSED`（手动锁屏抑制自动解锁）。
- **`alreadyUnlockedByUser: true`**：表示主人当前正在使用桌面，系统不建立 Agent 租约且后续不触发自动回锁。
- **安全红线与钥匙串边界**：遇 `403` 或 `409` 必须立即停止桌面操作并如实回报主人，严禁绕过锁屏或探测系统认证；受控解锁期间 `login.keychain-db` 仍保持锁定状态边界。

### 任务结束自动回锁兜底

Agent 完成桌面操作后应立即调用 `release` 主动释放租约。除主动释放外，系统还在回合结束、任务中止或成员移出等生命周期节点自动清理残留租约并按策略触发回锁，避免长时间停留在未锁屏状态。
