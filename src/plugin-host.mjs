import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CODE_DIR = path.resolve(__dirname, "..");
const USER_PLUGINS_REL_DIR = path.join(".agent-workbench", "plugins");
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function safeLog(logger, level, pluginId, msg, meta) {
  try {
    const prefix = pluginId ? `[plugin:${pluginId}]` : "[plugin-host]";
    const text = `${prefix} ${String(msg ?? "")}`;
    const fn =
      (level === "error" && (logger?.error || logger?.log)) ||
      (level === "warn" && (logger?.warn || logger?.log)) ||
      (level === "debug" && (logger?.debug || logger?.log)) ||
      (logger?.info || logger?.log);
    if (typeof fn === "function") {
      if (meta !== undefined) {
        fn.call(logger, text, meta);
      } else {
        fn.call(logger, text);
      }
    }
  } catch {
    // Never let logger failure destabilize the host.
  }
}

function expandHomeDir(rawPath, homeDir) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  if (s === "~") return homeDir;
  if (s.startsWith("~/") || s.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, s.slice(2));
  }
  return s;
}

function parseEnvPluginDirs(rawValue) {
  const raw = String(rawValue || "").trim();
  if (!raw) return [];
  const parts = raw
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  const out = [];
  for (const part of parts) {
    if (part.includes(",") && !fs.existsSync(part)) {
      for (const sub of part.split(",")) {
        const clean = sub.trim();
        if (clean) out.push(clean);
      }
    } else {
      out.push(part);
    }
  }
  return out;
}

function isPathInsideDir(rootDir, targetPath, { allowEqual = false } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (allowEqual && resolvedTarget === resolvedRoot) return true;
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  return resolvedTarget.startsWith(prefix);
}

function sanitizeRelativeAssetPath(relPath) {
  if (typeof relPath !== "string") return null;
  const raw = relPath.trim();
  if (!raw || raw.includes("\0") || raw.includes("\\")) return null;
  if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) return null;
  if (decoded.startsWith("/") || /^[a-zA-Z]:/.test(decoded)) return null;

  const rawSegments = raw.split("/");
  const decodedSegments = decoded.split("/");
  for (const seg of [...rawSegments, ...decodedSegments]) {
    if (!seg || seg === "." || seg === "..") return null;
  }
  return decodedSegments.join("/");
}

function normalizeRoutePath(rawPath) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  const withSlash = s.startsWith("/") ? s : `/${s}`;
  if (withSlash.length > 1 && withSlash.endsWith("/")) {
    return withSlash.slice(0, -1);
  }
  return withSlash;
}

function normalizeRouteMethods(method) {
  if (!method) return ["*"];
  const rawList = Array.isArray(method) ? method : [method];
  const methods = rawList
    .map((m) => String(m || "").trim().toUpperCase())
    .filter(Boolean)
    .map((m) => (m === "ALL" ? "*" : m));
  return methods.length > 0 ? [...new Set(methods)] : ["*"];
}

function normalizeChannelCapabilities(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawKey, val] of Object.entries(raw)) {
    const key = String(rawKey || "").trim();
    if (!key || val === undefined || val === null) continue;
    if (typeof val === "boolean" || typeof val === "string" || typeof val === "number") {
      out[key] = val;
    } else {
      out[key] = Boolean(val);
    }
  }
  return out;
}

function normalizeChannelEndpoints(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = String(rawKey || "").trim();
    if (!key || typeof rawVal !== "string") continue;
    const trimmed = rawVal.trim();
    if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) continue;
    const qIdx = trimmed.indexOf("?");
    const pathPart = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
    const queryPart = qIdx >= 0 ? trimmed.slice(qIdx) : "";
    const normalizedPath = normalizeRoutePath(pathPart);
    if (!normalizedPath || normalizedPath.startsWith("//")) continue;
    out[key] = `${normalizedPath}${queryPart}`;
  }
  return out;
}

function isPluginEnabledByConfig(pluginId, defaultEnabled, pluginsCfg = {}) {
  const disabledRaw = pluginsCfg?.disabled;
  const enabledRaw = pluginsCfg?.enabled;

  if (Array.isArray(disabledRaw) && disabledRaw.includes(pluginId)) {
    return false;
  }
  if (disabledRaw && typeof disabledRaw === "object" && !Array.isArray(disabledRaw) && disabledRaw[pluginId] === true) {
    return false;
  }
  if (enabledRaw && typeof enabledRaw === "object" && !Array.isArray(enabledRaw)) {
    if (enabledRaw[pluginId] === false) return false;
    if (enabledRaw[pluginId] === true) return true;
  }
  if (Array.isArray(enabledRaw) && enabledRaw.includes(pluginId)) {
    return true;
  }
  return defaultEnabled !== false;
}

function cloneManifest(m) {
  return Object.freeze({
    id: m.id,
    name: m.name,
    version: m.version,
    description: m.description,
    entry: m.entry,
    capabilities: Object.freeze([...m.capabilities]),
    defaultEnabled: m.defaultEnabled,
  });
}

function sortByPriorityDesc(items) {
  return [...items].sort((a, b) => {
    const diff = (b.priority || 0) - (a.priority || 0);
    if (diff !== 0) return diff;
    return (a._order || 0) - (b._order || 0);
  });
}

export class PluginHost {
  constructor({
    codeDir = DEFAULT_CODE_DIR,
    dataDir = "",
    config = {},
    disableLocalPlugins = undefined,
    extraDirs = [],
    logger = console,
    env = process.env,
    homeDir = os.homedir(),
  } = {}) {
    this.codeDir = path.resolve(codeDir || DEFAULT_CODE_DIR);
    this.dataDir = path.resolve(dataDir || this.codeDir);
    this.config = config && typeof config === "object" ? config : {};
    this.env = env && typeof env === "object" ? env : process.env;
    this.homeDir = path.resolve(homeDir || os.homedir());
    this.extraDirs = Array.isArray(extraDirs) ? extraDirs.filter(Boolean).map(String) : [];
    this.logger = logger || console;

    const envDisabled = String(this.env?.WORKBENCH_DISABLE_LOCAL_PLUGINS || "").trim() === "1";
    this.disableLocalPlugins = disableLocalPlugins === true || envDisabled;

    this._importSeq = 0;
    this._regSeq = 0;
    this._loaded = false;
    this._resetRegistries();
  }

  _resetRegistries() {
    this._plugins = [];
    this._pluginById = new Map();
    this._channels = [];
    this._codeReviews = [];
    this._triageProviders = [];
    this._collabExtensions = [];
    this._routes = [];
    this._uiExtensions = [];
    this._modelPresets = [];
    this._configNormalizers = [];
    this._disposers = [];
  }

  _rollbackPluginContributions(pluginId) {
    this._channels = this._channels.filter((item) => item.pluginId !== pluginId);
    this._codeReviews = this._codeReviews.filter((item) => item.pluginId !== pluginId);
    this._triageProviders = this._triageProviders.filter((item) => item.pluginId !== pluginId);
    this._collabExtensions = this._collabExtensions.filter((item) => item.pluginId !== pluginId);
    this._routes = this._routes.filter((item) => item.pluginId !== pluginId);
    this._uiExtensions = this._uiExtensions.filter((item) => item.pluginId !== pluginId);
    this._modelPresets = this._modelPresets.filter((item) => item.pluginId !== pluginId);
    this._configNormalizers = this._configNormalizers.filter((item) => item.pluginId !== pluginId);
    this._disposers = this._disposers.filter((item) => item.pluginId !== pluginId);
  }

  _collectSearchDirs() {
    const candidates = [{ dir: path.join(this.codeDir, "plugins"), source: "builtin" }];

    if (!this.disableLocalPlugins) {
      candidates.push({ dir: path.join(this.codeDir, "local-plugins"), source: "local" });
      candidates.push({ dir: path.join(this.dataDir, "plugins"), source: "data" });
      candidates.push({ dir: path.join(this.homeDir, USER_PLUGINS_REL_DIR), source: "user" });

      const cfgDirs = Array.isArray(this.config?.plugins?.dirs) ? this.config.plugins.dirs : [];
      for (const rawDir of cfgDirs) {
        const expanded = expandHomeDir(rawDir, this.homeDir);
        if (expanded) {
          candidates.push({ dir: path.resolve(this.dataDir, expanded), source: "config" });
        }
      }

      const envDirs = parseEnvPluginDirs(this.env?.WORKBENCH_PLUGINS_DIRS);
      for (const rawDir of envDirs) {
        const expanded = expandHomeDir(rawDir, this.homeDir);
        if (expanded) {
          candidates.push({ dir: path.resolve(this.dataDir, expanded), source: "env" });
        }
      }

      for (const rawDir of this.extraDirs) {
        const expanded = expandHomeDir(rawDir, this.homeDir);
        if (expanded) {
          candidates.push({ dir: path.resolve(this.dataDir, expanded), source: "extra" });
        }
      }
    }

    const seen = new Set();
    const out = [];
    for (const item of candidates) {
      const resolved = path.resolve(item.dir);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      out.push({ dir: resolved, source: item.source });
    }
    return out;
  }

  _discoverPluginDirs() {
    const searchDirs = this._collectSearchDirs();
    const discovered = [];
    const seenPluginDirs = new Set();

    const addPluginDir = (dirPath, source) => {
      const resolved = path.resolve(dirPath);
      if (seenPluginDirs.has(resolved)) return;
      seenPluginDirs.add(resolved);
      discovered.push({ pluginDir: resolved, source });
    };

    for (const { dir, source } of searchDirs) {
      let stat;
      try {
        stat = fs.statSync(dir);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;

      const directManifest = path.join(dir, "plugin.json");
      try {
        if (fs.statSync(directManifest).isFile()) {
          addPluginDir(dir, source);
          continue;
        }
      } catch {
        // Container directory; inspect immediate child directories.
      }

      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        safeLog(this.logger, "warn", "", `Failed to read plugin directory ${dir}: ${err?.message || err}`);
        continue;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const childPath = path.join(dir, entry.name);
        let childStat;
        try {
          childStat = fs.statSync(childPath);
        } catch {
          continue;
        }
        if (!childStat.isDirectory()) continue;
        const manifestPath = path.join(childPath, "plugin.json");
        try {
          if (fs.statSync(manifestPath).isFile()) {
            addPluginDir(childPath, source);
          }
        } catch {
          // Ignore directories without plugin.json
        }
      }
    }

    return discovered;
  }

  _readManifest(pluginDir) {
    const manifestPath = path.join(pluginDir, "plugin.json");
    const rawText = fs.readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("plugin.json must contain a JSON object");
    }

    const id = String(parsed.id || "").trim();
    if (!id || !PLUGIN_ID_RE.test(id)) {
      throw new Error(`Invalid or missing plugin id "${id}" in ${manifestPath}`);
    }

    const entry = String(parsed.entry || "index.mjs").trim() || "index.mjs";
    const resolvedEntry = path.resolve(pluginDir, entry);
    if (!isPathInsideDir(pluginDir, resolvedEntry)) {
      throw new Error(`Plugin "${id}" entry "${entry}" escapes plugin directory`);
    }
    if (!fs.existsSync(resolvedEntry) || !fs.statSync(resolvedEntry).isFile()) {
      throw new Error(`Plugin "${id}" entry file not found: ${entry}`);
    }
    const realPluginDir = fs.realpathSync(pluginDir);
    const realEntry = fs.realpathSync(resolvedEntry);
    if (!isPathInsideDir(realPluginDir, realEntry)) {
      throw new Error(`Plugin "${id}" entry symlink escapes plugin directory`);
    }

    const manifest = cloneManifest({
      id,
      name: String(parsed.name || id).trim() || id,
      version: String(parsed.version || "0.0.0").trim() || "0.0.0",
      description: String(parsed.description || "").trim(),
      entry,
      capabilities: Array.isArray(parsed.capabilities)
        ? parsed.capabilities.map((c) => String(c || "").trim()).filter(Boolean)
        : [],
      defaultEnabled: parsed.defaultEnabled !== false,
    });

    return { manifest, entryPath: realEntry };
  }

  _createPluginApi(manifest, pluginDir) {
    const host = this;
    const pluginId = manifest.id;

    return Object.freeze({
      pluginId,
      pluginDir,
      manifest,
      codeDir: host.codeDir,
      dataDir: host.dataDir,

      log(level, msg, meta) {
        safeLog(host.logger, level, pluginId, msg, meta);
      },

      registerChannel(channelDef) {
        if (!channelDef || typeof channelDef !== "object") {
          throw new Error(`Plugin "${pluginId}": registerChannel requires an object`);
        }
        const id = String(channelDef.id || "").trim();
        if (!id) throw new Error(`Plugin "${pluginId}": channel.id is required`);
        if (typeof channelDef.createAdapter !== "function") {
          throw new Error(`Plugin "${pluginId}": channel "${id}" must implement createAdapter(ctx)`);
        }
        const configKey = channelDef.configKey ? String(channelDef.configKey).trim() : "";
        const entry = {
          pluginId,
          id,
          name: String(channelDef.name || id).trim() || id,
          configKey,
          isEnabled: typeof channelDef.isEnabled === "function" ? channelDef.isEnabled : () => true,
          normalizeConfig: typeof channelDef.normalizeConfig === "function" ? channelDef.normalizeConfig : null,
          capabilities: normalizeChannelCapabilities(channelDef.capabilities),
          endpoints: normalizeChannelEndpoints(channelDef.endpoints),
          createAdapter: channelDef.createAdapter,
          _order: ++host._regSeq,
        };
        host._channels.push(entry);
        return entry;
      },

      registerCodeReview(providerDef) {
        if (!providerDef || typeof providerDef !== "object") {
          throw new Error(`Plugin "${pluginId}": registerCodeReview requires an object`);
        }
        const id = String(providerDef.id || "").trim();
        if (!id) throw new Error(`Plugin "${pluginId}": codeReview.id is required`);
        if (typeof providerDef.matchUrl !== "function") {
          throw new Error(`Plugin "${pluginId}": codeReview "${id}" must implement matchUrl(text)`);
        }
        if (typeof providerDef.parseInput !== "function") {
          throw new Error(`Plugin "${pluginId}": codeReview "${id}" must implement parseInput(input)`);
        }
        if (typeof providerDef.buildCanonicalUrl !== "function") {
          throw new Error(`Plugin "${pluginId}": codeReview "${id}" must implement buildCanonicalUrl(meta)`);
        }
        const priority = Number.isFinite(Number(providerDef.priority)) ? Number(providerDef.priority) : 0;
        const entry = {
          pluginId,
          id,
          name: String(providerDef.name || id).trim() || id,
          priority,
          matchUrl: providerDef.matchUrl,
          parseInput: providerDef.parseInput,
          buildCanonicalUrl: providerDef.buildCanonicalUrl,
          createGateway: typeof providerDef.createGateway === "function" ? providerDef.createGateway : null,
          getPeerReviewRulesPrompt:
            typeof providerDef.getPeerReviewRulesPrompt === "function" ? providerDef.getPeerReviewRulesPrompt : null,
          getBotReviewRulesPrompt:
            typeof providerDef.getBotReviewRulesPrompt === "function" ? providerDef.getBotReviewRulesPrompt : null,
          getCollabRolePrompt:
            typeof providerDef.getCollabRolePrompt === "function" ? providerDef.getCollabRolePrompt : null,
          _order: ++host._regSeq,
        };
        host._codeReviews.push(entry);
        return entry;
      },

      registerTriageProvider(triageDef) {
        if (!triageDef || typeof triageDef !== "object") {
          throw new Error(`Plugin "${pluginId}": registerTriageProvider requires an object`);
        }
        const id = String(triageDef.id || "").trim();
        if (!id) throw new Error(`Plugin "${pluginId}": triageProvider.id is required`);
        const priority = Number.isFinite(Number(triageDef.priority)) ? Number(triageDef.priority) : 0;
        const entry = {
          pluginId,
          id,
          priority,
          shouldFastSkip: typeof triageDef.shouldFastSkip === "function" ? triageDef.shouldFastSkip : null,
          buildTriagePrompt: typeof triageDef.buildTriagePrompt === "function" ? triageDef.buildTriagePrompt : null,
          classifyDispatcherMessage:
            typeof triageDef.classifyDispatcherMessage === "function" ? triageDef.classifyDispatcherMessage : null,
          _order: ++host._regSeq,
        };
        host._triageProviders.push(entry);
        return entry;
      },

      registerCollabExtension(extDef) {
        if (!extDef || typeof extDef !== "object") {
          throw new Error(`Plugin "${pluginId}": registerCollabExtension requires an object`);
        }
        const id = String(extDef.id || "").trim();
        if (!id) throw new Error(`Plugin "${pluginId}": collabExtension.id is required`);
        const entry = {
          pluginId,
          id,
          roles: extDef.roles ?? [],
          groupActions: extDef.groupActions ?? [],
          buildPromptHints: typeof extDef.buildPromptHints === "function" ? extDef.buildPromptHints : null,
          buildRoleRules: typeof extDef.buildRoleRules === "function" ? extDef.buildRoleRules : null,
          getRepoRoleRules: typeof extDef.getRepoRoleRules === "function" ? extDef.getRepoRoleRules : null,
          repoRoleRules: Array.isArray(extDef.repoRoleRules) ? extDef.repoRoleRules.filter((r) => r && typeof r === "object").map((r) => ({ ...r })) : [],
          permissionPolicy: extDef.permissionPolicy && typeof extDef.permissionPolicy === "object" ? extDef.permissionPolicy : null,
          onChatEvent: typeof extDef.onChatEvent === "function" ? extDef.onChatEvent : null,
          _order: ++host._regSeq,
        };
        host._collabExtensions.push(entry);
        return entry;
      },

      registerRoute(routeDef) {
        if (!routeDef || typeof routeDef !== "object") {
          throw new Error(`Plugin "${pluginId}": registerRoute requires an object`);
        }
        if (typeof routeDef.handler !== "function") {
          throw new Error(`Plugin "${pluginId}": route must implement handler(req, res, ctx)`);
        }
        const routePath = routeDef.path ? normalizeRoutePath(routeDef.path) : "";
        const routePrefix = routeDef.prefix ? normalizeRoutePath(routeDef.prefix) : "";
        if (!routePath && !routePrefix) {
          throw new Error(`Plugin "${pluginId}": route requires path or prefix`);
        }
        const methods = normalizeRouteMethods(routeDef.method);
        const entry = {
          pluginId,
          id: String(routeDef.id || `${pluginId}:route:${host._regSeq + 1}`).trim(),
          method: methods.length === 1 ? methods[0] : methods,
          methods,
          path: routePath,
          prefix: routePrefix,
          handler: routeDef.handler,
          _order: ++host._regSeq,
        };
        host._routes.push(entry);
        return entry;
      },

      registerUiExtension(uiDef) {
        if (!uiDef || typeof uiDef !== "object") {
          throw new Error(`Plugin "${pluginId}": registerUiExtension requires an object`);
        }
        let resolvedUiDir = "";
        if (uiDef.uiDir) {
          const candidate = path.resolve(pluginDir, String(uiDef.uiDir));
          if (!isPathInsideDir(pluginDir, candidate, { allowEqual: true })) {
            throw new Error(`Plugin "${pluginId}": uiDir escapes plugin directory`);
          }
          resolvedUiDir = candidate;
        }
        const entry = {
          pluginId,
          id: String(uiDef.id || `${pluginId}:ui`).trim(),
          uiDir: resolvedUiDir,
          navItems: Array.isArray(uiDef.navItems) ? uiDef.navItems.map((it) => ({ ...it })) : [],
          scripts: Array.isArray(uiDef.scripts) ? [...uiDef.scripts] : [],
          styles: Array.isArray(uiDef.styles) ? [...uiDef.styles] : [],
          settingsSections: Array.isArray(uiDef.settingsSections)
            ? uiDef.settingsSections.map((it) => ({ ...it }))
            : [],
          endpoints: normalizeChannelEndpoints(uiDef.endpoints),
          _order: ++host._regSeq,
        };
        host._uiExtensions.push(entry);
        return entry;
      },

      registerModelPresets(presetDef) {
        if (!presetDef || typeof presetDef !== "object") {
          throw new Error(`Plugin "${pluginId}": registerModelPresets requires an object`);
        }
        const providerId = String(presetDef.providerId || "").trim().toLowerCase();
        if (!providerId) {
          throw new Error(`Plugin "${pluginId}": registerModelPresets requires providerId`);
        }
        if (!Array.isArray(presetDef.models)) {
          throw new Error(`Plugin "${pluginId}": registerModelPresets requires models array`);
        }
        const models = presetDef.models
          .filter((m) => m && typeof m === "object" && String(m.id || "").trim())
          .map((m) => ({ ...m, id: String(m.id).trim() }));
        const entry = {
          pluginId,
          providerId,
          models,
          ...(presetDef.defaultModel ? { defaultModel: String(presetDef.defaultModel).trim() } : {}),
          ...(presetDef.prepend !== undefined ? { prepend: Boolean(presetDef.prepend) } : {}),
          ...(presetDef.replace !== undefined ? { replace: Boolean(presetDef.replace) } : {}),
          _order: ++host._regSeq,
        };
        host._modelPresets.push(entry);
        return entry;
      },

      registerConfigNormalizer(configKey, fn) {
        const key = String(configKey || "").trim();
        if (!key) throw new Error(`Plugin "${pluginId}": registerConfigNormalizer requires configKey`);
        if (typeof fn !== "function") {
          throw new Error(`Plugin "${pluginId}": registerConfigNormalizer requires a function`);
        }
        const entry = {
          pluginId,
          configKey: key,
          fn,
          _order: ++host._regSeq,
        };
        host._configNormalizers.push(entry);
        return entry;
      },
    });
  }

  async _invokePluginModule(mod, api) {
    let result = null;
    if (typeof mod?.register === "function") {
      result = await mod.register(api);
    } else if (typeof mod?.createPlugin === "function") {
      result = await mod.createPlugin(api);
      if (result && typeof result.register === "function") {
        const regResult = await result.register(api);
        if (regResult !== undefined) result = regResult;
      }
    } else if (typeof mod?.default === "function") {
      result = await mod.default(api);
      if (result && typeof result.register === "function") {
        const regResult = await result.register(api);
        if (regResult !== undefined) result = regResult;
      }
    } else if (mod?.default && typeof mod.default === "object" && typeof mod.default.register === "function") {
      result = await mod.default.register(api);
    } else {
      throw new Error(`Plugin "${api.pluginId}" must export register, createPlugin, or default`);
    }

    const disposer =
      (typeof result === "function" && result) ||
      (typeof result?.dispose === "function" && (() => result.dispose())) ||
      (typeof result?.unload === "function" && (() => result.unload())) ||
      (typeof mod?.dispose === "function" && (() => mod.dispose(api))) ||
      (typeof mod?.unload === "function" && (() => mod.unload(api))) ||
      (typeof mod?.default?.dispose === "function" && (() => mod.default.dispose(api))) ||
      (typeof mod?.default?.unload === "function" && (() => mod.default.unload(api))) ||
      null;

    if (disposer) {
      this._disposers.push({ pluginId: api.pluginId, dispose: disposer });
    }
  }

  async loadAll() {
    if (this._loaded) {
      await this.unloadAll();
    }

    const discovered = this._discoverPluginDirs();
    const pluginsCfg = this.config?.plugins || {};

    for (const { pluginDir, source } of discovered) {
      let manifest = null;
      let entryPath = "";
      try {
        const parsed = this._readManifest(pluginDir);
        manifest = parsed.manifest;
        entryPath = parsed.entryPath;
      } catch (err) {
        const fallbackId = path.basename(pluginDir);
        const errorMsg = err?.message || String(err);
        safeLog(this.logger, "error", fallbackId, `Failed to read plugin manifest: ${errorMsg}`);
        this._plugins.push({
          id: fallbackId,
          name: fallbackId,
          version: "0.0.0",
          description: "",
          entry: "",
          capabilities: [],
          defaultEnabled: true,
          enabled: false,
          status: "error",
          source,
          pluginDir,
          error: errorMsg,
        });
        continue;
      }

      if (this._pluginById.has(manifest.id)) {
        safeLog(
          this.logger,
          "warn",
          manifest.id,
          `Skipping duplicate plugin "${manifest.id}" at ${pluginDir} (already discovered)`,
        );
        continue;
      }

      const enabled = isPluginEnabledByConfig(manifest.id, manifest.defaultEnabled, pluginsCfg);
      const record = {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        entry: manifest.entry,
        capabilities: [...manifest.capabilities],
        defaultEnabled: manifest.defaultEnabled,
        enabled,
        status: enabled ? "loading" : "disabled",
        source,
        pluginDir,
        error: "",
      };
      this._plugins.push(record);
      this._pluginById.set(manifest.id, record);

      if (!enabled) {
        continue;
      }

      const api = this._createPluginApi(manifest, pluginDir);
      try {
        const moduleUrl = `${pathToFileURL(entryPath).href}?load=${++this._importSeq}`;
        const mod = await import(moduleUrl);
        await this._invokePluginModule(mod, api);
        record.status = "loaded";
      } catch (err) {
        this._rollbackPluginContributions(manifest.id);
        record.status = "error";
        record.error = err?.message || String(err);
        safeLog(this.logger, "error", manifest.id, `Failed to load plugin: ${record.error}`);
      }
    }

    this._loaded = true;
    return this.getPluginList();
  }

  async unloadAll() {
    const disposers = [...this._disposers].reverse();
    for (const item of disposers) {
      try {
        await item.dispose();
      } catch (err) {
        safeLog(this.logger, "warn", item.pluginId, `Error during plugin unload: ${err?.message || err}`);
      }
    }
    this._resetRegistries();
    this._loaded = false;
  }

  getPluginList() {
    return this._plugins.map((p) => ({
      ...p,
      capabilities: [...p.capabilities],
    }));
  }

  getChannels() {
    return this._channels.map((c) => ({
      ...c,
      capabilities: { ...(c.capabilities || {}) },
      endpoints: { ...(c.endpoints || {}) },
    }));
  }

  _isChannelEnabled(ch, config = this.config) {
    if (!ch) return false;
    if (typeof ch.isEnabled !== "function") return true;
    try {
      return Boolean(ch.isEnabled(config ?? this.config ?? {}));
    } catch (err) {
      safeLog(this.logger, "warn", ch.pluginId, `channel "${ch.id}" isEnabled check failed: ${err?.message || err}`);
      return false;
    }
  }

  getChannelCapabilities(config = this.config) {
    const caps = {};
    for (const ch of this._channels) {
      if (!this._isChannelEnabled(ch, config)) continue;
      for (const [key, val] of Object.entries(ch.capabilities || {})) {
        if (typeof val === "boolean") {
          if (val) caps[key] = true;
          else if (!(key in caps)) caps[key] = false;
        } else if (val !== undefined && val !== null) {
          if (!(key in caps)) caps[key] = val;
        }
      }
    }
    return caps;
  }

  getChannelEndpoints(config = this.config) {
    const endpoints = {};
    for (const ch of this._channels) {
      if (!this._isChannelEnabled(ch, config)) continue;
      for (const [key, val] of Object.entries(ch.endpoints || {})) {
        if (val && !(key in endpoints)) {
          endpoints[key] = val;
        }
      }
    }
    return endpoints;
  }

  getCodeReviewProviders() {
    return sortByPriorityDesc(this._codeReviews).map((p) => ({ ...p }));
  }

  getPrimaryCodeReview() {
    const sorted = this.getCodeReviewProviders();
    return sorted.length > 0 ? sorted[0] : null;
  }

  matchCodeReviewUrl(text) {
    const input = String(text || "");
    if (!input.trim()) return null;
    const providers = sortByPriorityDesc(this._codeReviews);
    for (const provider of providers) {
      let matched = null;
      try {
        matched = provider.matchUrl(input);
      } catch (err) {
        safeLog(this.logger, "warn", provider.pluginId, `codeReview.matchUrl failed: ${err?.message || err}`);
        continue;
      }
      if (!matched) continue;

      let parsed = null;
      try {
        const parseTarget = typeof matched === "string" ? matched : matched?.url || input;
        parsed = provider.parseInput(parseTarget);
      } catch (err) {
        safeLog(this.logger, "warn", provider.pluginId, `codeReview.parseInput failed: ${err?.message || err}`);
      }

      const canonicalUrl =
        parsed?.url ||
        (parsed
          ? (() => {
              try {
                return provider.buildCanonicalUrl(parsed) || "";
              } catch {
                return "";
              }
            })()
          : "") ||
        (typeof matched === "string" ? matched : matched?.url || "");

      return {
        provider: { ...provider },
        pluginId: provider.pluginId,
        providerId: provider.id,
        match: matched,
        parsed,
        url: canonicalUrl,
      };
    }
    return null;
  }

  getTriageProviders() {
    return sortByPriorityDesc(this._triageProviders).map((t) => ({ ...t }));
  }

  getCollabExtensions() {
    return this._collabExtensions.map((ext) => ({
      ...ext,
      repoRoleRules: Array.isArray(ext.repoRoleRules) ? ext.repoRoleRules.map((r) => ({ ...r })) : [],
    }));
  }

  getRepoRoleRules(ctx = {}) {
    const out = [];
    for (const ext of this._collabExtensions) {
      if (Array.isArray(ext.repoRoleRules)) {
        for (const r of ext.repoRoleRules) {
          if (r && typeof r === "object") out.push({ ...r, pluginId: ext.pluginId });
        }
      }
      if (typeof ext.getRepoRoleRules === "function") {
        try {
          const dynamicRules = ext.getRepoRoleRules(ctx);
          if (Array.isArray(dynamicRules)) {
            for (const r of dynamicRules) {
              if (r && typeof r === "object") out.push({ ...r, pluginId: ext.pluginId });
            }
          }
        } catch (err) {
          safeLog(
            this.logger,
            "warn",
            ext.pluginId,
            `collabExtension "${ext.id}" getRepoRoleRules failed: ${err?.message || err}`,
          );
        }
      }
    }
    return out;
  }

  getRoutes() {
    return this._routes.map((r) => ({ ...r, methods: [...r.methods] }));
  }

  async handleHttpRequest(req, res, ctx = {}) {
    if (!this._routes.length) return false;
    const reqMethod = String(req?.method || "GET").trim().toUpperCase();
    let parsedUrl;
    try {
      parsedUrl = new URL(String(req?.url || "/"), "http://localhost");
    } catch {
      return false;
    }
    const pathname = normalizeRoutePath(parsedUrl.pathname);

    for (const route of this._routes) {
      if (!route.methods.includes("*") && !route.methods.includes(reqMethod)) {
        continue;
      }

      let matched = false;
      if (route.path && pathname === route.path) {
        matched = true;
      } else if (route.prefix) {
        if (route.prefix === "/") {
          matched = true;
        } else if (pathname === route.prefix || pathname.startsWith(`${route.prefix}/`)) {
          matched = true;
        }
      }
      if (!matched) continue;

      const routeCtx = {
        ...ctx,
        pluginHost: this,
        pluginId: route.pluginId,
        routeId: route.id,
        pathname,
        searchParams: parsedUrl.searchParams,
        url: parsedUrl,
      };

      try {
        const result = await route.handler(req, res, routeCtx);
        if (result === false && !res?.writableEnded && !res?.headersSent) {
          continue;
        }
        return true;
      } catch (err) {
        safeLog(this.logger, "error", route.pluginId, `Route "${route.id}" error: ${err?.message || err}`);
        if (res && !res.headersSent && !res.writableEnded) {
          try {
            res.writeHead?.(500, { "Content-Type": "application/json; charset=utf-8" });
            res.end?.(JSON.stringify({ ok: false, error: "Internal plugin route error" }));
          } catch {
            // Ignore response write error
          }
        }
        return true;
      }
    }

    return false;
  }

  getUiManifest(config = this.config) {
    const plugins = [];
    const navItems = [];
    const scripts = [];
    const styles = [];
    const settingsSections = [];
    const endpoints = this.getChannelEndpoints(config);

    const encodeAssetUrl = (pluginId, relPath) => {
      const encodedRel = relPath
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      return `/api/plugins/${encodeURIComponent(pluginId)}/assets/${encodedRel}`;
    };

    for (const ext of this._uiExtensions) {
      const pluginScripts = [];
      const pluginStyles = [];

      for (const rawItem of ext.scripts) {
        const rawPath = typeof rawItem === "string" ? rawItem : rawItem?.path || "";
        const cleanRel = sanitizeRelativeAssetPath(rawPath);
        if (!cleanRel) continue;
        const descriptor = {
          ...(typeof rawItem === "object" && rawItem ? rawItem : {}),
          pluginId: ext.pluginId,
          path: cleanRel,
          url: encodeAssetUrl(ext.pluginId, cleanRel),
        };
        pluginScripts.push(descriptor);
        scripts.push(descriptor);
      }

      for (const rawItem of ext.styles) {
        const rawPath = typeof rawItem === "string" ? rawItem : rawItem?.path || "";
        const cleanRel = sanitizeRelativeAssetPath(rawPath);
        if (!cleanRel) continue;
        const descriptor = {
          ...(typeof rawItem === "object" && rawItem ? rawItem : {}),
          pluginId: ext.pluginId,
          path: cleanRel,
          url: encodeAssetUrl(ext.pluginId, cleanRel),
        };
        pluginStyles.push(descriptor);
        styles.push(descriptor);
      }

      const pluginNav = ext.navItems.map((it) => ({ ...it, pluginId: ext.pluginId }));
      const pluginSettings = ext.settingsSections.map((it) => ({ ...it, pluginId: ext.pluginId }));
      navItems.push(...pluginNav);
      settingsSections.push(...pluginSettings);
      for (const [key, val] of Object.entries(ext.endpoints || {})) {
        if (val && !(key in endpoints)) {
          endpoints[key] = val;
        }
      }

      plugins.push({
        pluginId: ext.pluginId,
        id: ext.id,
        hasUiDir: Boolean(ext.uiDir),
        navItems: pluginNav,
        scripts: pluginScripts,
        styles: pluginStyles,
        settingsSections: pluginSettings,
      });
    }

    return {
      plugins,
      navItems,
      scripts,
      styles,
      settingsSections,
      endpoints,
    };
  }

  resolveUiAsset(pluginId, relPath) {
    const cleanPluginId = String(pluginId || "").trim();
    if (!cleanPluginId || !PLUGIN_ID_RE.test(cleanPluginId)) return null;
    const cleanRel = sanitizeRelativeAssetPath(relPath);
    if (!cleanRel) return null;

    const matchingExts = this._uiExtensions.filter((ext) => ext.pluginId === cleanPluginId && ext.uiDir);
    for (const ext of matchingExts) {
      const rootDir = path.resolve(ext.uiDir);
      let realRoot;
      try {
        const rootStat = fs.statSync(rootDir);
        if (!rootStat.isDirectory()) continue;
        realRoot = fs.realpathSync(rootDir);
      } catch {
        continue;
      }

      const candidate = path.resolve(rootDir, cleanRel);
      if (!isPathInsideDir(rootDir, candidate)) {
        return null;
      }

      try {
        const realCandidate = fs.realpathSync(candidate);
        if (!isPathInsideDir(realRoot, realCandidate)) {
          return null;
        }
        const stat = fs.statSync(realCandidate);
        if (!stat.isFile()) continue;
        return realCandidate;
      } catch {
        continue;
      }
    }

    return null;
  }

  normalizePluginConfigs(rawCfg = {}) {
    const out = rawCfg && typeof rawCfg === "object" ? { ...rawCfg } : {};
    const appliedByKey = new Map();

    const applyNormalizer = (pluginId, configKey, fn) => {
      if (!configKey || typeof fn !== "function") return;
      let fnSet = appliedByKey.get(configKey);
      if (!fnSet) {
        fnSet = new Set();
        appliedByKey.set(configKey, fnSet);
      }
      if (fnSet.has(fn)) return;
      fnSet.add(fn);
      try {
        out[configKey] = fn(out[configKey], out);
      } catch (err) {
        safeLog(this.logger, "warn", pluginId, `Config normalizer for "${configKey}" failed: ${err?.message || err}`);
      }
    };

    for (const norm of this._configNormalizers) {
      applyNormalizer(norm.pluginId, norm.configKey, norm.fn);
    }

    for (const ch of this._channels) {
      if (ch.configKey && ch.normalizeConfig) {
        applyNormalizer(ch.pluginId, ch.configKey, ch.normalizeConfig);
      }
    }

    return out;
  }

  getModelPresetExtensions() {
    return this._modelPresets.map((entry) => ({
      pluginId: entry.pluginId,
      providerId: entry.providerId,
      models: entry.models.map((m) => ({ ...m })),
      ...(entry.defaultModel ? { defaultModel: entry.defaultModel } : {}),
      ...(entry.prepend !== undefined ? { prepend: entry.prepend } : {}),
      ...(entry.replace !== undefined ? { replace: entry.replace } : {}),
    }));
  }
}

export function createPluginHost(options = {}) {
  return new PluginHost(options);
}
