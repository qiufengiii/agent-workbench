# Plugin Architecture

Agent Workbench separates its open-source multi-agent collaboration core from external chat channels, code-review platforms, message triage heuristics, custom UI tabs, and model presets through a lightweight ESM plugin system powered by `PluginHost` (`src/plugin-host.mjs`).

## 1. Architecture Overview

The host process owns the generic workbench primitives—multi-role conversation orchestration, isolated git worktrees, local preview servers, built-in browser telemetry, memory retrieval, and provider CLI execution—while delegating platform-specific integrations to plugins.

```mermaid
flowchart LR
    Core["Workbench Core<br/>(Bridge / Collab / Admin HTTP / Web UI)"]
    Host["PluginHost<br/>(src/plugin-host.mjs)"]

    subgraph Discovery["Plugin Sources"]
        Builtin["plugins/ (built-in open-source)"]
        Local["local-plugins/ (gitignored private)"]
        Data["dataDir/plugins/ & ~/.agent-workbench/plugins/"]
        Custom["config.plugins.dirs & WORKBENCH_PLUGINS_DIRS"]
    end

    subgraph SPI["Extension Point SPIs"]
        CH["1. Messaging Channels<br/>registerChannel"]
        CR["2. Code Review & Triage<br/>registerCodeReview / registerTriageProvider"]
        CO["3. Collaboration Extensions<br/>registerCollabExtension"]
        UI["4. Routes, UI, Models & Config<br/>registerRoute / registerUiExtension<br/>registerModelPresets / registerConfigNormalizer"]
    end

    Discovery --> Host
    Host --> SPI
    SPI --> Core
```

### Design Principles

- **Zero Core Coupling**: Core modules never import private or platform-specific integrations directly; capabilities are discovered dynamically through `PluginHost`.
- **Transactional Fault Isolation**: Each plugin loads independently. If a plugin's `register(api)` throws an error, `PluginHost` rolls back all partial registrations from that plugin and continues booting the rest of the workbench.
- **Open-Source Safe by Default**: Built-in reference plugins live under `plugins/`. Private or organization-specific plugins live under `local-plugins/` (gitignored) or user-local directories and can be completely disabled with a single environment switch.

---

## 2. Plugin Package Structure & Lifecycle

Every plugin is a directory containing a `plugin.json` manifest and an ESM entry module (default `index.mjs`):

```text
my-plugin/
├── plugin.json
├── index.mjs
├── ui/                 # Optional static frontend assets (JS / CSS)
│   ├── panel.js
│   └── panel.css
└── test/               # Optional plugin-specific tests
```

### Manifest Schema (`plugin.json`)

```json
{
  "id": "my-custom-plugin",
  "name": "My Custom Plugin",
  "version": "1.0.0",
  "description": "Concise summary of what this plugin integrates.",
  "entry": "index.mjs",
  "capabilities": ["channel", "route", "ui-extension"],
  "defaultEnabled": true
}
```

| Field | Required | Description |
| :--- | :---: | :--- |
| `id` | Yes | Unique plugin identifier matching `/^[a-z0-9][a-z0-9._-]{0,63}$/i`. |
| `name` | No | Human-readable display name (defaults to `id`). |
| `version` | No | SemVer string (defaults to `"0.0.0"`). |
| `description` | No | Short description shown in plugin status listings. |
| `entry` | No | Relative path to the ESM entry file (defaults to `"index.mjs"`). Must remain inside the plugin directory. |
| `capabilities` | No | Informational list of capabilities provided (e.g., `channel`, `code-review`, `triage-provider`, `collab-extension`, `route`, `ui-extension`, `model-presets`, `config`). |
| `defaultEnabled` | No | Boolean indicating whether the plugin loads automatically unless disabled in config (defaults to `true`). |

### Entry Module Lifecycle (`index.mjs`)

`PluginHost` invokes the entry module via dynamic ESM `import()` and supports `export function register(api)` or `export default function register(api)` (sync or async).

Optionally return a cleanup function or `{ dispose() }` / `{ unload() }` object so resources (timers, sockets, polling loops) are released cleanly during `pluginHost.unloadAll()`:

```js
export default function register(api) {
  // Register channels, routes, review providers, UI extensions, etc.
  api.log("info", "Plugin initialized");

  return {
    async dispose() {
      // Release connections or background timers
    },
  };
}
```

The `api` object injected into `register(api)` exposes:

- Metadata: `api.pluginId`, `api.pluginDir`, `api.manifest`, `api.codeDir`, `api.dataDir`
- Logging: `api.log(level, message, meta?)` (`"debug" | "info" | "warn" | "error"`)
- Registration SPIs: `registerChannel`, `registerCodeReview`, `registerTriageProvider`, `registerCollabExtension`, `registerRoute`, `registerUiExtension`, `registerModelPresets`, `registerConfigNormalizer`

---

## 3. Extension Point SPIs

The plugin API is organized into four core extension domains plus supporting configuration and model hooks.

### 3.1 Messaging Channels (`api.registerChannel`)

Integrates external IM platforms, webhooks, or polling bots into the workbench message pipeline.

```js
api.registerChannel({
  id: "my-chat",
  name: "My Chat Platform",
  configKey: "myChat",
  isEnabled(fullConfig) {
    return Boolean(fullConfig?.myChat?.enabled);
  },
  normalizeConfig(rawSlice, fullConfig) {
    return { enabled: Boolean(rawSlice?.enabled), endpoint: String(rawSlice?.endpoint || "") };
  },
  createAdapter(ctx) {
    return {
      async start() { /* connect or begin polling */ },
      async stop() { /* disconnect cleanly */ },
      async sendMessage(payload) { /* send outbound reply */ },
      getStatus() { return { connected: true }; },
    };
  },
});
```

- `id` *(required)*: Unique channel identifier.
- `createAdapter(ctx)` *(required)*: Factory that returns a channel adapter instance.
- `configKey` *(optional)*: Top-level key in `config.json` owned by this channel. If `normalizeConfig` is provided, `PluginHost.normalizePluginConfigs()` invokes it automatically.

### 3.2 Code Review & Message Triage (`api.registerCodeReview`, `api.registerTriageProvider`)

#### Code Review Providers (`api.registerCodeReview`)

Adds support for Pull Request / Merge Request platforms (URL detection, canonical URL generation, review protocol prompts, and optional bidirectional review gateways).

```js
api.registerCodeReview({
  id: "github-gitlab",
  name: "GitHub PR / GitLab MR",
  priority: 10, // Higher priority wins when matching URLs
  matchUrl(text) { /* return match object/string or null */ },
  parseInput(input) { /* normalize URL, shorthand, or object */ },
  buildCanonicalUrl(meta) { /* build canonical PR/MR URL */ },
  createGateway(ctx) { /* optional bidirectional gateway factory */ },
  getPeerReviewRulesPrompt(opts) { /* optional peer review prompt */ },
  getBotReviewRulesPrompt(opts) { /* optional compact bot review rules */ },
  getCollabRolePrompt(ctx) { /* optional review role system prompt */ },
});
```

Required methods: `id`, `matchUrl(text)`, `parseInput(input)`, `buildCanonicalUrl(meta)`.

`PluginHost.matchCodeReviewUrl(text)` iterates registered providers in descending `priority` order and returns the first matching provider together with parsed metadata and canonical URL.

#### Message Triage Providers (`api.registerTriageProvider`)

Supplies domain-specific fast-skip filters, LLM triage prompt builders, and deterministic message classifiers for noisy group chats or dispatcher bots.

```js
api.registerTriageProvider({
  id: "ci-noise-triage",
  priority: 50,
  shouldFastSkip(msg, ctx) {
    return false; // return true to skip irrelevant automated notices
  },
  buildTriagePrompt(msg, ctx) {
    return "..."; // optional structured LLM triage prompt
  },
  classifyDispatcherMessage(msg, ctx) {
    return null; // optional deterministic classification result
  },
});
```

### 3.3 Collaboration Extensions (`api.registerCollabExtension`)

Extends multi-agent collaboration rooms with custom roles, custom `group-actions` handlers, role-specific prompt hints, and lifecycle event hooks.

```js
api.registerCollabExtension({
  id: "release-collab",
  roles: [
    { role: "release_ops", label: "Release Ops", description: "Coordinates release checklists." },
  ],
  groupActions: [
    {
      type: "post_status_update",
      description: "Send a plain-text status update to an external channel.",
      async execute(action, ctx) {
        return { ok: true, label: "Status posted", summary: action.text };
      },
    },
  ],
  buildPromptHints({ role, member, chat, workspace, config, previewPolicyLine }) {
    return role === "moderator" ? "You may emit post_status_update actions." : "";
  },
  buildRoleRules({ role, member, chat, workspace, config, previewPolicyLine }) {
    return ""; // optional role-specific engineering/review rules injected near core role discipline
  },
  repoRoleRules: [
    // optional declarative external Skill / rule pointers matched by repository & role
    // { id: "my-repo-rules", repos: ["my-repo"], skillDir: "~/.codex/skills/my-rules", roles: { dev: { entry: "SKILL.md", refs: [] } } }
  ],
  getRepoRoleRules(ctx) {
    return []; // optional dynamic declarative rule pointers
  },
  onChatEvent(event, ctx) {
    // Optional observer for collaboration chat events
  },
});
```

### 3.4 HTTP Routes, UI Extensions, Model Presets & Config Normalizers

#### Admin HTTP Routes (`api.registerRoute`)

Exposes REST endpoints through `PluginHost.handleHttpRequest(req, res, ctx)`. Supports exact `path` matching or `prefix` matching. Returning `false` without writing headers lets matching fall through to subsequent routes.

```js
api.registerRoute({
  id: "my-plugin-status",
  method: "GET", // string, string[], or "*"
  path: "/api/plugins/my-plugin/status",
  async handler(req, res, ctx) {
    ctx.sendJson(res, 200, { ok: true, plugin: ctx.pluginId });
  },
});

api.registerRoute({
  id: "my-plugin-items",
  method: ["GET", "POST"],
  prefix: "/api/plugins/my-plugin/items",
  async handler(req, res, ctx) {
    // Parse subpaths from ctx.pathname; return false if unhandled
    if (!ctx.pathname.endsWith("/trigger")) return false;
    ctx.sendJson(res, 200, { ok: true });
  },
});
```

#### UI Extensions (`api.registerUiExtension`)

Registers navigation entries, settings sections, and plugin-owned static assets served through `/api/plugins/<pluginId>/assets/<relativePath>`:

```js
api.registerUiExtension({
  id: "my-plugin-ui",
  uiDir: "ui", // Relative to pluginDir; verified to stay inside pluginDir
  navItems: [
    { id: "my-panel", label: "Integrations", title: "Manage custom integrations", order: 40 },
  ],
  scripts: [{ path: "panel.js" }],
  styles: [{ path: "panel.css" }],
  settingsSections: [],
});
```

`PluginHost.getUiManifest()` returns sanitized asset URLs, and `PluginHost.resolveUiAsset(pluginId, relPath)` resolves the file on disk with strict path-traversal and symlink-escape checks.

#### Model Preset Extensions (`api.registerModelPresets`)

Appends, prepends, or overrides model presets for an agent CLI provider without modifying core provider files:

```js
api.registerModelPresets({
  providerId: "claude",
  defaultModel: "sonnet",
  prepend: false,
  replace: false,
  models: [
    { id: "custom-model-v1", label: "Custom Model v1", baseId: "custom-model", effort: "high", provider: "Custom", contextWindowMax: 200_000 },
  ],
});
```

#### Configuration Normalizers (`api.registerConfigNormalizer`)

Registers a pure normalizer function for a top-level configuration key:

```js
api.registerConfigNormalizer("myPlugin", (rawSlice, fullConfig) => ({
  enabled: Boolean(rawSlice?.enabled),
  timeoutMs: Math.max(1000, Number(rawSlice?.timeoutMs || 15000)),
}));
```

---

## 4. Directory Discovery Order & Precedence

`PluginHost` scans candidate directories in a deterministic priority order. Each candidate directory can either be a container holding `<plugin-dir>/plugin.json` subdirectories or a single plugin directory containing `plugin.json` directly.

| Priority | Directory / Source | `source` Tag | Loaded When Local Plugins Disabled? |
| :---: | :--- | :--- | :---: |
| 1 | `<codeDir>/plugins/` | `builtin` | Yes |
| 2 | `<codeDir>/local-plugins/` | `local` | No |
| 3 | `<dataDir>/plugins/` | `data` | No |
| 4 | `~/.agent-workbench/plugins/` | `user` | No |
| 5 | `config.plugins.dirs[]` | `config` | No |
| 6 | `WORKBENCH_PLUGINS_DIRS` env var (`:` or `,` delimited) | `env` | No |
| 7 | `PluginHost({ extraDirs })` constructor option | `extra` | No |

### Deduplication & Enablement Rules

1. **First-Discovered Wins**: If two directories define a plugin with the same `manifest.id`, the earlier directory in the precedence table is loaded and subsequent duplicates are skipped with a warning.
2. **Configuration Toggling**: Users can override `manifest.defaultEnabled` in `config.json`:

```json
{
  "plugins": {
    "enabled": ["my-optional-plugin"],
    "disabled": ["channel-webhook"],
    "dirs": ["~/my-org-plugins"]
  }
}
```

Both array format (`["id-a"]`) and boolean map format (`{ "id-a": true }`) are supported for `enabled` and `disabled`, with `disabled` taking precedence over `enabled`.

---

## 5. Security & Isolation Model

### Open-Source Safe Isolation Mode

To run strictly with built-in open-source plugins (for CI, reproducible benchmarks, or public distribution verification), disable all local and external plugin directories:

```bash
WORKBENCH_DISABLE_LOCAL_PLUGINS=1 node src/admin-server.mjs --dev
```

Or programmatically:

```js
const host = new PluginHost({ codeDir, dataDir, disableLocalPlugins: true });
```

When enabled, `PluginHost` scans **only** `<codeDir>/plugins/` and completely ignores `local-plugins/`, `<dataDir>/plugins/`, `~/.agent-workbench/plugins/`, `config.plugins.dirs`, `WORKBENCH_PLUGINS_DIRS`, and `extraDirs`.

### Boundary Enforcement

- **Git Isolation**: `local-plugins/` and `plugins-private/` are listed in `.gitignore` so organization-specific adapters, internal URLs, and private credentials never enter source control.
- **Filesystem Containment**: `PluginHost` verifies `manifest.entry`, `uiDir`, and every requested UI asset path with `fs.realpathSync` and directory-prefix containment checks, rejecting `..`, backslashes, NUL bytes, absolute paths, and symlink escapes.
- **Transactional Rollback**: Exceptions thrown during `register(api)` roll back all registries touched by that plugin and record `status: "error"` on the plugin entry without crashing the host.
- **Pre-Publish Safety Gate**: Run the repository safety scanner before committing or pushing to any public remote:

```bash
node scripts/check-public-safety.mjs
```

The scanner walks all non-gitignored files and exits with code `1` if any restricted domain, personal identifier, hardcoded local home directory path, unreleased model codename, or credential/private key is detected.

---

## 6. Built-in Reference Plugins

The open-source repository ships with two reference plugins under `plugins/`:

| Plugin | Path | Capabilities | Purpose |
| :--- | :--- | :--- | :--- |
| Generic Webhook Channel | `plugins/channel-webhook/` | `channel`, `route`, `config` | Receives authenticated inbound JSON webhooks (`POST /api/plugins/channel-webhook/inbound`, supporting Bearer token, `X-Webhook-Secret`, and `X-Hub-Signature-256` HMAC-SHA256) and sends signed outbound POST replies. |
| GitHub PR & GitLab MR Review | `plugins/review-github/` | `code-review` | Parses GitHub Pull Request and GitLab Merge Request URLs and shorthands (`owner/repo#123`, `group/repo!45`), builds canonical URLs, and supplies an independent read-only code review protocol prompt. |

---

## 7. Writing a Custom Plugin (Quickstart)

1. Create a plugin directory inside `local-plugins/hello-notifier/` (or `~/.agent-workbench/plugins/hello-notifier/`):

```bash
mkdir -p local-plugins/hello-notifier
```

2. Add `local-plugins/hello-notifier/plugin.json`:

```json
{
  "id": "hello-notifier",
  "name": "Hello Notifier",
  "version": "1.0.0",
  "description": "Minimal custom plugin exposing a health route and collab prompt hint.",
  "entry": "index.mjs",
  "capabilities": ["route", "collab-extension"],
  "defaultEnabled": true
}
```

3. Implement `local-plugins/hello-notifier/index.mjs`:

```js
export default function register(api) {
  api.registerRoute({
    id: "hello-ping",
    method: "GET",
    path: "/api/plugins/hello-notifier/ping",
    handler(_req, res, ctx) {
      ctx.sendJson(res, 200, { ok: true, plugin: api.pluginId, ts: Date.now() });
    },
  });

  api.registerCollabExtension({
    id: "hello-collab-hint",
    buildPromptHints({ role }) {
      return role === "moderator" ? "Hello Notifier plugin is active." : "";
    },
  });

  api.log("info", "Hello Notifier registered");
}
```

4. Verify your plugin loads cleanly via `PluginHost`:

```bash
node -e '
import { PluginHost } from "./src/plugin-host.mjs";
const host = new PluginHost({ codeDir: process.cwd() });
const list = await host.loadAll();
console.log(list.map((p) => `${p.id} [${p.source}] => ${p.status}${p.error ? ": " + p.error : ""}`));
await host.unloadAll();
'
```
