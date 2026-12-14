#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentBridge } from "./bridge.mjs";
import { createPluginHost } from "./plugin-host.mjs";
import { applyPluginModelPresets } from "./provider-adapter.mjs";
import { resolveRuntimeProfile } from "./runtime-profile.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function printHelp() {
  console.log(`agent-workbench — 插件化消息通道桥接 + 本地 AI Agent 动态对话服务

用法:
  node src/cli.mjs [options]

常用选项:
  -c, --config <file>        配置文件路径（默认尝试 <dataDir>/config.json）
  --dev                      使用开发版隔离配置与状态目录（.dev-runtime/）
  --mode <release|dev>       指定运行模式（默认 release）
  --data-dir <dir>           运行时数据目录（存放 config.json 与 state/）
  --disable-local-plugins    严格跳过本地/用户私有插件，仅加载内置开源 plugins/
  --allow <sessionId>        白名单会话 ID，可重复传入（如 0_123456、4_987654）
  --allow-all                允许所有会话（慎用；群聊仍默认需要 @我）
  --allow-self-chat          允许自己给自己单聊 (0_<myUserId>) 触发回复（仍拦截 Agent 自身回声）
  --dry-run                  仅监听过滤并打印完整原始 JSON，不调 Agent 也不回复
  --dry-run-agent            运行动态路由 + Agent，但只打印回复不发回外部通道
  --dump-raw [file]          将所有原始入站 JSON 追加写入 NDJSON（默认 state/raw-messages.jsonl）
  --routing <mode>           对话路由模式: auto | always-reuse | always-new（默认 auto）
  --model <model>            主 Agent 模型（不传使用默认模型）
  --router-model <model>     动态路由兜底模型（默认 gemini-2.5-flash）
  --no-warm-pool             禁用常驻预热 stream-json 进程池（每次冷启动 provider）
  --verbose                  打印被过滤跳过的消息原因
  -h, --help                 显示帮助

示例:
  # 1. 先用 dry-run 联调，观察真实原始消息 JSON 与过滤效果
  node src/cli.mjs --allow 4_123456 --dry-run --verbose

  # 2. 使用 config.json 启动自动监听与回复
  node src/cli.mjs --config ./config.json
`);
}

function parseCliArgs(argv) {
  const opts = { allowedSessions: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-c":
      case "--config":
        opts.configPath = next();
        break;
      case "--dev":
        opts.dev = true;
        break;
      case "--mode":
        opts.mode = next();
        break;
      case "--data-dir":
        opts.dataDir = next();
        break;
      case "--disable-local-plugins":
        opts.disableLocalPlugins = true;
        break;
      case "--allow":
        opts.allowedSessions.push(next());
        break;
      case "--allow-all":
        opts.allowAllSessions = true;
        break;
      case "--allow-self-chat":
        opts.allowSelfChat = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--dry-run-agent":
        opts.dryRun = true;
        opts.dryRunInvokeAgent = true;
        break;
      case "--dump-raw":
        if (argv[i + 1] && !argv[i + 1].startsWith("-")) {
          opts.dumpRawPath = next();
        } else {
          opts.dumpRawDefault = true;
        }
        break;
      case "--routing":
        opts.routingMode = next();
        break;
      case "--model":
        opts.model = next();
        break;
      case "--router-model":
        opts.routerModel = next();
        break;
      case "--no-warm-pool":
        opts.useWarmPool = false;
        break;
      case "--verbose":
        opts.verbose = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function loadConfigFile(explicitPath, defaultConfigPath) {
  const target = explicitPath
    ? path.resolve(explicitPath)
    : fs.existsSync(defaultConfigPath)
      ? defaultConfigPath
      : null;
  if (!target) return { config: {}, loadedPath: null };
  const raw = fs.readFileSync(target, "utf8");
  return { config: JSON.parse(raw), loadedPath: target };
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printHelp();
    process.exit(0);
  }

  const profile = resolveRuntimeProfile({
    mode: cli.mode,
    dev: cli.dev,
    codeDir: ROOT_DIR,
    dataDir: cli.dataDir,
    configPath: cli.configPath,
    disableLocalPlugins: cli.disableLocalPlugins,
  });

  const { config: fileCfg, loadedPath } = loadConfigFile(cli.configPath, profile.configPath);
  const dumpRawPath = cli.dumpRawPath || (cli.dumpRawDefault ? path.join(profile.stateDir, "raw-messages.jsonl") : "");

  const allowedSessions = [
    ...(Array.isArray(fileCfg.allowedSessions) ? fileCfg.allowedSessions : []),
    ...cli.allowedSessions,
  ];

  const mergedConfig = {
    ...fileCfg,
    allowedSessions: [...new Set(allowedSessions)],
    allowAllSessions: cli.allowAllSessions ?? fileCfg.allowAllSessions ?? false,
    allowSelfChat: cli.allowSelfChat ?? fileCfg.allowSelfChat ?? false,
    dryRun: cli.dryRun ?? fileCfg.dryRun ?? false,
    dryRunInvokeAgent: cli.dryRunInvokeAgent ?? fileCfg.dryRunInvokeAgent ?? false,
    verbose: cli.verbose ?? fileCfg.verbose ?? false,
    dumpRawPath: dumpRawPath || fileCfg.dumpRawPath || "",
    stateFile: path.resolve(profile.dataDir, fileCfg.stateFile || "state/sessions.json"),
    agent: {
      ...(fileCfg.agent || {}),
      model: cli.model ?? fileCfg.agent?.model ?? "",
      ...(cli.useWarmPool !== undefined ? { useWarmPool: cli.useWarmPool } : {}),
    },
    conversationRouting: {
      mode: "auto",
      routerModel: "gemini-2.5-flash",
      ...(fileCfg.conversationRouting || {}),
      ...(cli.routingMode ? { mode: cli.routingMode } : {}),
      ...(cli.routerModel ? { routerModel: cli.routerModel } : {}),
    },
  };

  const pluginHost = createPluginHost({
    codeDir: profile.codeDir,
    dataDir: profile.dataDir,
    config: mergedConfig,
    disableLocalPlugins: profile.disableLocalPlugins,
  });
  await pluginHost.loadAll();
  applyPluginModelPresets(pluginHost);
  const normalizedConfig = pluginHost.normalizePluginConfigs(mergedConfig);

  if (!normalizedConfig.allowAllSessions && normalizedConfig.allowedSessions.length === 0) {
    console.warn(
      "[bridge] 警告: 未配置任何白名单会话 (allowedSessions 为空)，默认不会触发任何回复。" +
        "\n        请通过 config.json 或 --allow <sessionId> 指定允许触发自动回复的会话 ID。",
    );
  }

  console.log(
    `[bridge] mode=${profile.mode} | config=${loadedPath || "(defaults + CLI)"} | dataDir=${profile.dataDir} | plugins=${pluginHost.getPluginList().filter((p) => p.status === "loaded").length} | routing=${normalizedConfig.conversationRouting.mode}` +
      ` | allowAll=${normalizedConfig.allowAllSessions} | whitelist=[${normalizedConfig.allowedSessions.join(", ")}]`,
  );

  const bridge = new AgentBridge(normalizedConfig, { pluginHost, profile });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[bridge] received ${signal}, shutting down...`);
    try {
      await bridge.stop();
      await pluginHost.unloadAll();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await bridge.start();
}

main().catch((err) => {
  console.error(`[bridge] fatal: ${err.message}`);
  process.exit(1);
});
