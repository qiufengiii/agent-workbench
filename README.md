# Agent Workbench

A zero-dependency (pure Node.js 22+) **multi-agent collaborative desktop workbench** with an extensible ESM plugin architecture, isolated Git worktree automation, built-in browser telemetry, integrated terminal, long-term memory, and optional native macOS app packaging.

---

## Core Features

### 1. Multi-Agent Collaborative Rooms (`src/collab-chat-manager.mjs`)
- **Per-Room Coordinator & Specialized Roles**: Each collaboration room includes a lightweight **Moderator** that handles quick questions and task decomposition directly, and dynamically invites specialized **Developer (`dev`)**, **QA (`qa`)**, **Code Review**, or **Custom (`custom`)** roles when needed.
- **Parallel Batch Execution & Loop Guardrails**: Roles collaborate via `@mentions` and structured ```` ```group-actions ```` blocks with parallel file-ownership slices, configurable auto-handoff caps, single-click abort controls, interactive message queues, and split-screen room comparison.
- **Crash & Restart Recovery**: Active turns, member progress, and pending queues are checkpointed atomically so interrupted runs can resume safely after a restart.

### 2. Automated Git Worktree Isolation (`src/worktree-manager.mjs`)
- Supports room-level default workspaces and per-role directory overrides.
- Automatically detects dirty checkouts or concurrent room contention and provisions isolated linked/detached Git worktrees under `state/worktrees/`, cleaning them up after completion or archival without touching your primary working tree.

### 3. Built-in Browser Telemetry & Integrated Terminal (`src/browser-bridge.mjs`, `src/terminal-manager.mjs`)
- **Embedded Preview & Diagnostics**: Bind isolated local preview ports per conversation and inspect live page state, DOM, Console errors, and failed Network requests directly from the workbench or via the `src/browser-ctl.mjs` CLI helper.
- **Visual Evidence & Workspace Explorer**: Capture annotated screenshots as session resources, preview repository files, and run commands inside an integrated PTY terminal.

### 4. Long-Term Experience Memory (`src/memory-store.mjs`, `src/memory-distiller.mjs`)
- Automatically distills reusable workflows, repository conventions, pitfalls, and user preferences from completed collaboration sessions.
- Retrieves and injects high-confidence memories by relevance, with built-in review, approval, export, and outdated-memory flagging.

### 5. Secure Remote Access & Tunneling (`src/remote-auth.mjs`, `scripts/remote-tunnel.sh`)
- Keeps loopback desktop access seamless while protecting remote connections with password authentication, configurable session TTLs, optional TLS, and reverse-tunnel forwarding.
- `scripts/remote-tunnel.sh` supports automatic safe reclamation of stale half-open remote `sshd` listeners on `remote port forwarding failed` (only after `/auth/status` probe fails/times out, never touching `sshd` master daemons, current SSH session ancestors, or non-`sshd` services; disable with `--no-reclaim-stale` or `WORKBENCH_RECLAIM_STALE=0`).
- macOS auto-start via LaunchAgent (isolated per `--name <profile>` and `--dev`, running `_supervise` in the foreground with `RunAtLoad=true` and `KeepAlive=true`):

  ```bash
  ./scripts/remote-tunnel.sh -t my-jump-host install-autostart [--name <profile>] [--dev]
  ./scripts/remote-tunnel.sh autostart-status [--name <profile>] [--dev]
  ./scripts/remote-tunnel.sh uninstall-autostart [--name <profile>] [--dev]
  ```

- On relay hosts, configure `/etc/ssh/sshd_config.d/99-workbench-keepalive.conf` with `ClientAliveInterval 15`, `ClientAliveCountMax 3`, and `TCPKeepAlive yes` (validate with `sshd -t` before reloading `sshd`) so dropped connections release reverse-forward ports promptly.

### 6. Multi-Provider CLI Runtime & Warm Session Pool (`src/provider-adapter.mjs`, `src/agy-pool.mjs`)
- Supports multiple local coding agent CLIs out of the box—including **Antigravity (`agy`)**, **Claude Code (`claude`)**, and **Codex CLI (`codex`)**.
- Maintains an LRU warm `stream-json` process pool with standby pre-warming and three-tier conversation routing (deterministic rules, local heuristics, and semantic routing) for low-latency turns.

### 7. Extensible Plugin Architecture (`src/plugin-host.mjs`)
- Separates the open-source core from external chat channels, code-review platforms, message triage providers, custom collaboration roles/actions, HTTP routes, UI panels, model presets, and config normalizers.
- Ships with two built-in open-source reference plugins under `plugins/`:
  - **`plugins/channel-webhook/`** — Generic authenticated HTTP Webhook channel (`POST /api/plugins/channel-webhook/inbound` with Bearer, `X-Webhook-Secret`, and `X-Hub-Signature-256` verification + signed outbound callbacks).
  - **`plugins/review-github/`** — GitHub Pull Request and GitLab Merge Request URL/shorthand parser and independent read-only review protocol.
- Private or organization-specific plugins can be placed in `local-plugins/` (gitignored) or `~/.agent-workbench/plugins/` without modifying core code.
- See [**docs/PLUGIN_ARCHITECTURE.md**](./docs/PLUGIN_ARCHITECTURE.md) for the complete SPI specification, discovery precedence, security boundaries, and plugin quickstart.

---

## Quick Start

### Prerequisites
- **Node.js `>= 22.0.0`** (zero third-party `npm` dependencies required for the core runtime)
- **Git** (for automated worktree isolation and Git hooks)
- At least one supported coding agent CLI on your `PATH` (`agy`, `claude`, or `codex`)
- *(Optional, macOS only)* Xcode Command Line Tools (`swiftc`) if you want to build the native macOS `.app` wrapper

### 1. Clone and Initialize Configuration

```bash
git clone <your-repo-url> agent-workbench
cd agent-workbench
cp config.example.json config.json
```

Edit `config.json` to customize your default agent provider/model, workspace path (`agent.cwd`), plugin toggles (`plugins`), or optional webhook/remote access settings.

### 2. Enable the Pre-Commit Safety Hook (Recommended)

```bash
npm run prepare:hooks
```

This sets `core.hooksPath` to `.githooks`, enabling `.githooks/pre-commit` to run the public-release safety scanner automatically before every commit.

### 3. Start in Development Mode

```bash
# Start the isolated development web workbench at http://127.0.0.1:18766
npm run dev

# Or auto-restart when editing files under src/
npm run dev:watch
```

Open `http://127.0.0.1:18766` in your browser (or launch the native macOS Dev wrapper with `npm run dev:app`).

### 4. Headless CLI & Dry-Run Mode

```bash
# Run the message bridge in headless CLI mode
npm start

# Inspect inbound events and routing without dispatching replies
npm run dry-run
```

---

## Release vs. Development Environment Isolation

Agent Workbench strictly separates your daily **Release** installation from active **Development** debugging so both environments can run side by side without interfering with each other:

| Dimension | Release (Daily Use) | Development (Local Debugging) |
| :--- | :--- | :--- |
| **macOS App Path** | `~/Applications/AgentWorkbench.app` | `dist/dev/AgentWorkbenchDev.app` |
| **Bundle ID** | `local.agent.workbench.admin` | `local.agent.workbench.dev` |
| **Code Source** | Bundled snapshot inside `Contents/Resources/app/` | Live workspace `src/` |
| **HTTP Port** | `127.0.0.1:18765` | `127.0.0.1:18766` |
| **Data & Config** | Repository root `config.json` & `state/` | Isolated `.dev-runtime/` directory |
| **Channel Safety** | Auto-starts enabled channel plugins from `config.json` | Defaults to safe mode (`dryRun: true`, `startPaused: true`) with isolated runtime keys |

### Common Commands

```bash
# === Development (isolated on :18766 + .dev-runtime/) ===
npm run dev              # Start development server
npm run dev:watch        # Start development server with live reload on src/
npm run dev:app          # Build (if needed) and launch AgentWorkbenchDev.app
npm run dev:stop         # Stop development app and :18766 server

# === Release Packaging & Lifecycle (:18765) ===
npm run setup:codesign   # (macOS, one-time) Create & trust local code signing certificate
npm run build:release    # Build snapshot into ~/Applications/AgentWorkbench.app
npm run release          # Verify build and smoothly restart the release app
npm run release:open     # Launch ~/Applications/AgentWorkbench.app
npm run release:restart  # Restart release app and :18765 server
npm run release:stop     # Stop release app and :18765 server

# === Status Check ===
npm run status           # Show status of both Release and Dev instances
```

### Persistent Local Code Signing (macOS)

By default, ad-hoc signing (`codesign --sign -`) generates a per-build `cdhash` Designated Requirement, which causes macOS TCC permissions (such as **App Management**, **Local Network**, **Microphone**, or **Speech Recognition**) to re-prompt after every `npm run release`.

To keep permissions stable across rebuilds, create a persistent local self-signed Code Signing certificate once:

```bash
# 1. Create and trust "AgentWorkbench Local CodeSign" in ~/Library/Keychains/login.keychain-db
npm run setup:codesign

# Optional: read-only status check (or --force to recreate, --no-trust for headless tests)
npm run setup:codesign -- --check

# 2. Rebuild and restart the Release app with the persistent certificate
npm run release
```

After the first certificate-signed `npm run release`, toggle **Agent Workbench** off and back on once in **System Settings → Privacy & Security → App Management** (or approve the prompt once). Subsequent builds automatically detect `AgentWorkbench Local CodeSign`, emit a stable certificate-pinned Designated Requirement (`identifier "..." and certificate leaf = H"..."`), and fall back to ad-hoc signing when no local certificate is installed.

Environment overrides supported by `macos/build.sh` and `scripts/app-ctl.mjs`:
- `WORKBENCH_CODESIGN_IDENTITY`: Custom certificate Common Name or SHA-1 fingerprint, or `-` to force ad-hoc signing.
- `WORKBENCH_CODESIGN_KEYCHAIN`: Optional macOS keychain path to search and pass to `codesign --keychain`.

---

## Testing & Public-Release Safety Gate

### Pure Open-Source Test Suite

Run the complete test suite with all local/private plugin directories disabled so behavior is verified strictly against open-source code and built-in plugins:

```bash
npm run test:oss
# Equivalent to:
# WORKBENCH_DISABLE_LOCAL_PLUGINS=1 node --test test/*.test.mjs
```

To run tests with your local plugin environment enabled:

```bash
npm test
```

### Pre-Publish Safety Check

Before committing or pushing to a public repository, run the built-in safety scanner:

```bash
npm run check:public
# Equivalent to:
# node scripts/check-public-safety.mjs
```

`scripts/check-public-safety.mjs` inspects all non-gitignored files and exits with code `1` if any restricted internal identifiers, personal paths (`/Users/<real-name>`), unreleased model codenames, private keys, or API tokens are detected. When `npm run prepare:hooks` is enabled, `.githooks/pre-commit` executes this gate automatically on every `git commit`.

---

## Project Layout

```text
agent-workbench/
├── src/                      # Core workbench server, multi-agent runtime, CLI, and Web UI
│   └── ui/                   # Calm Monochrome desktop Web UI assets
├── plugins/                  # Built-in open-source plugins (channel-webhook, review-github)
├── local-plugins/            # Gitignored directory for private/organization-specific plugins
├── docs/                     # Architecture & contributor documentation
│   └── PLUGIN_ARCHITECTURE.md
├── scripts/                  # App lifecycle controller, safety scanner, tunnel & PTY helpers
├── macos/                    # Native macOS WebView wrapper & app bundle build script
├── .githooks/                # Shared Git hooks (pre-commit public-safety gate)
├── test/                     # Node.js built-in test runner suites
├── config.example.json       # Clean open-source configuration template
├── AGENTS.md                 # Engineering, isolation & UI design guidelines
└── LICENSE                   # MIT License
```

---

## License

Licensed under the [MIT License](./LICENSE).
