---
title: Architecture & Module Design
created: 2026-12-28
updated: 2026-12-29
type: reference
tags: [architecture, mcp, oauth, electron, skills, mcp-bridge, en]
tier: 2
status: active
sources: [internal]
confidence: high
module: meta
lifecycle: current
---

# Architecture & Module Design

**English** | [简体中文](architecture.md)

`gemini-web-mcp` uses a three-tier separation architecture — **loopback HTTP service + Electron desktop hub + public HTTPS tunnel** — so local filesystem, skill, and MCP bridge operations are exposed to Google Gemini Web only under explicit grants and real-time human approval.

## Request & Control Flow

```text
Google Gemini Web (Cloud)
   │  1. OAuth 2.1 (PKCE S256 + RFC 7591 DCR)
   │  2. Stateless Streamable HTTP POST /mcp (Bearer Token)
   ▼
Public HTTPS Entry (443)
   ├── Option A: Tailscale Funnel (--https=443 -> http://127.0.0.1:48800)
   └── Option B: Custom Reverse Proxy (Cloudflare Tunnel / Caddy / Nginx)
   ▼
Loopback HTTP Server (127.0.0.1:48800, Express 5)
   ├── /health                        Public reachability & status probe
   ├── /.well-known/* & /oauth/*      RFC 9728 / OAuth 2.1 authorization & token rotation
   ├── /mcp                           Stateless MCP endpoint (returns 503 immediately when paused)
   └── /admin/*                       Loopback + adminToken control endpoints
   ▼
HubService & Security Gates
   ├── Built-in & Custom Redlines     Non-bypassable drive root, OS dir & credential path blocks
   ├── ProjectStore                   Dual-entity Projects & Directory Grants, Prompt Modules, Activity Log
   ├── SkillStore                     Multi-root skill scanner, orthogonal enabled/model-invocable attributes
   ├── McpBridgeManager               Resident upstream MCP client pool, tool cache, queues & timeouts
   └── ApprovalPrompter               Pauses unapproved calls and displays the always-on-top approval popup

Optional Local Management Server (127.0.0.1:48730, disabled by default, never forwarded publicly)
   ├── /management/v1/*               Scoped read-only REST queries & isolated prompt draft endpoints
   └── /management/v1/mcp             Stateless local Management MCP (10 fixed query/draft tools)
```

## Technology Stack

| Layer | Technologies | Responsibilities |
|---|---|---|
| Runtime & Language | Node.js >= 20, TypeScript 5.9 (ESM) | Main process, core services, and headless server compiled with `tsc` |
| HTTP & MCP Protocol | Express 5, `@modelcontextprotocol/sdk`, Zod 3 | `/oauth/*`, `/health`, public stateless `/mcp`, and optional loopback `/management/v1` |
| Desktop Container | Electron 35 (`contextIsolation: true`) | System tray, main management window, prewarmed frameless approval popup, IPC bridge |
| Renderer UI | React 19, Vite 6, `lucide-react` | Main desktop hub (`index.html`) and standalone approval window (`approval.html`) |
| Testing & Packaging | Vitest 3, `tsx`, `electron-builder` 26 | Unit/integration tests, headless CLI runner, Windows NSIS & portable builds |

## Directory Layout

```text
gemini-web-mcp/
├── src/
│   ├── version.ts                 # Single source of truth HUB_VERSION (shared by package.json, McpServer, management API)
│   ├── config.ts                  # State dir resolution, Tailscale CLI diagnostics, Funnel 443 toggle & /health probe
│   ├── index.ts                   # Headless CLI server entry (pnpm probe)
│   ├── auth/                      # OAuth 2.1 router (oauth.ts) & hashed token / pairing store (store.ts)
│   ├── approval/                  # Path canonicalization & redlines (store.ts), headless WinForms fallback (popup.ts)
│   ├── core/
│   │   ├── user-config.ts         # External config.json v2 schema, locale preference, runtime/toolchain/preview settings
│   │   ├── i18n.ts                # Strictly typed zh-CN / en-US dictionary & interpolation shared across main, renderer, OAuth
│   │   ├── projects.ts            # Projects & Directory Grants dual-entity store, session/timed grants, rolling activity log
│   │   ├── prompt-modules.ts      # Prompt module schema, scope filtering, ordering & Unicode code-point truncation
│   │   ├── prompt-source-files.ts # Controlled local Markdown import & snapshot-bound file references (512 KiB / NUL / realpath)
│   │   ├── markdown-sections.ts   # ATX/Setext heading tree parser & ancestor-chain section selectors (overlap/ambiguity checks)
│   │   ├── text-diff.ts           # Bounded line diff shared by source review, section changes, drafts & versions
│   │   ├── context-assembly.ts    # Shared context assembler for load_project_context and desktop Context Preview
│   │   ├── context-conflicts.ts   # Deterministic version mismatch & conflicting-directive detector
│   │   ├── context-preview.ts     # Read-only context preview with truncation, duplicate, conflict & token estimates
│   │   ├── runtime-environment.ts # Actual shell interpreter probe (OS, arch, interpreter, encoding, limits)
│   │   ├── toolchain.ts           # Fixed-whitelist tool version probe (Git, Python, Node.js, pnpm, uv) & manual hints
│   │   ├── approval-explanation.ts # Shared approval option sets, impact/validity descriptions & prompt snapshots
│   │   ├── activity-preview.ts    # 4 KB response preview, base64 folding, key metrics & credential redaction
│   │   ├── communication-guide.ts # Zero-runtime-dependency pure mapper for 8-node flow diagram & 3-state observations
│   │   ├── activity-replay.ts     # Zero-runtime-dependency pure function for 7-step read-only historical call replay
│   │   ├── gemini-quota.ts        # Gemini Web quota parser & polling state machine
│   │   ├── skills.ts              # Multi-root skill scanner (Junction/symlink safe) & read guardrails
│   │   ├── mcp-bridge.ts          # Resident upstream MCP client pool, scopes, queues, secret masking & session grants
│   │   ├── bridge-import.ts       # Multi-agent config discovery preview, review & resilient per-row import
│   │   ├── tools.ts               # Hardened read_file, glob, grep_search, write_file, edit_file, git_info
│   │   ├── command-output.ts      # Streaming command runner, UTF-8 PowerShell encoding, log tail & process-tree kill
│   │   ├── file-write-queue.ts    # Per-file write/edit serialization across stateless HTTP calls
│   │   ├── local-management-auth.ts # Hashed management token store (SHA-256, mode 0600) & real-time capability checks
│   │   ├── management-query.ts    # Scoped read-only query service shared by Management REST and Management MCP
│   │   ├── prompt-drafts.ts       # Isolated prompt drafts, baseline/scope fingerprinting & desktop rebase/publish checks
│   │   ├── prompt-versions.ts     # Append-only prompt version history (200-entry cap, monotonic sequence, SHA-256 check)
│   │   ├── management-server.ts   # Loopback-only Express app serving /management/v1 REST and /management/v1/mcp
│   │   ├── management-mcp.ts      # Stateless Management MCP registering 10 fixed query/draft tools
│   │   ├── mcp-server.ts          # Public /mcp server registering 13 core/skill/bridge tools + optional flattened tools
│   │   └── hub-service.ts         # Orchestrates HTTP, OAuth, MCP, stores, probes, quota & desktop state snapshots
│   └── electron/                  # Electron main process, pure tray-content builder, prewarmed popup, quota adapter, preload
├── renderer/                      # React 19 + Vite 6 desktop UI (9 views + approval popup + interactive learning studio)
├── scripts/                       # Headless PowerShell approval fallback, OSS readiness check, clean public export script
├── tests/                         # Vitest unit/integration suites and offscreen Electron smoke test
├── docs/                          # Bilingual documentation, screenshots & architecture decision records (docs/adr/)
└── config.example.json            # Sample external v2 configuration schema
```

## Core Subsystems

### 1. Stateless Public `/mcp` Endpoint

`createMcpHttpHandler` constructs a lightweight `McpServer` and `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` per `POST /mcp` request and closes both when the response completes. Public `/mcp` always registers 13 non-bridge tools (9 built-in workspace tools, 2 skill tools, 2 bridge gateway tools) plus optional flattened tools from global bridge servers. Management tools are never mounted on the public router.

### 2. Prewarmed Approval Popup & Normalized Decisions

`ElectronPopupPrompter` prewarms a hidden always-on-top `approval.html` window on startup and serializes concurrent approval requests in a single queue. Every request uses `src/core/approval-explanation.ts` to compute exact option sets, impact/validity descriptions, and the three-channel boundary notice (Local Popup vs Local Pairing Page vs Gemini Web Prompt). Decisions outside the offered option set or fallback script failures are normalized to `prompt_error` (fail-closed, never executed, no grant issued, never misreported as an explicit user denial).

### 3. External State Isolation

All runtime data is stored outside the repository (Windows default: `%LOCALAPPDATA%\gemini-web-mcp\`, overridable via `GEMINI_MCP_STATE_DIR` or `GEMINI_MCP_CONFIG`):

- `config.json`: loopback host/port, domain mode, timeouts, `locale`, payload preview toggle, runtime environment fields, toolchain selections/hints, and local management port/toggle.
- `auth-state.json`: registered OAuth clients and SHA-256 hashed access/refresh tokens.
- `hub-state.json` (`version: 3`): formal projects, persistent non-project directory grants (`directoryGrants`), prompt modules (`promptModules`), legacy prompt mirrors, and custom redlines.
- `activity-log.json`: rolling 100-entry audit log with `approvalSource`, `decision` (including `decision.prompt` snapshots), `execution`, masked arguments, and up to 4 KB response previews.
- `skills-state.json` (`version: 3`), `mcp-bridges.json`, `gemini-web-cookie.json` (`0600`), `management-auth.json` (`0600`), `management-drafts.json` (`0600`), `prompt-versions.json` (`0600`).

### 4. Projects vs Directory Grants (Dual-Entity Separation)

**Projects** and **Directory Grants** are mutually exclusive tables in `ProjectStore` (see [ADR 0004](adr/0004-separate-projects-and-directory-grants.md)):

- **Projects** own per-project read/write/command policies, project prompt modules, repository guide toggles (`AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `README.md`), `.agents/skills` scanning, project MCP bridge scopes, and `projectContext` issuance.
- **Directory Grants** are lightweight read allowances (session-scoped in memory per OAuth pairing, or long-term remembered on disk) that never pollute the project list or receive project-scoped prompts/skills/bridges.
- Read decisions resolve by **deepest matching path across both tables**, ensuring a child project's `deny` or `ask` policy cannot be bypassed by a remembered parent directory.

### 5. Hardened Local Tools, Runtime Environment & Toolchain

- **Write & Edit**: `write_file` (whole-file create/overwrite) and `edit_file` (exact unique replacement or explicit `replaceAll`, preserving BOM and line endings) share a per-file serialization queue, create missing parent directories only after approval, validate `expectedSha256`, and write atomically via temp file + rename. Timed write grants are anchored once before the popup opens and issued only after a successful write.
- **Glob & Grep**: Stream via `rg` when available with a zero-dependency Node fallback producing identical filtering (`.git`, `node_modules`, `.env*`, redlines) and truncation.
- **Read**: UTF-8 text (`<= 2 MiB`), paged at up to 400 lines / 32 KiB with `nextPage` continuation and raw-byte `sha256`.
- **Commands**: Always require single-use approval. Windows invocations use PowerShell `-EncodedCommand` with UTF-8 setup; stdout/stderr keep the last 32 KiB inline and persist full logs (up to 8 MiB per stream) to an isolated temp directory readable via `read_file`; timeouts/aborts terminate the full process tree.
- **Runtime Environment & Toolchain**: `runtime-environment.ts` probes the exact interpreter used by `run_command` (OS, arch, version, encoding, limits); `toolchain.ts` probes a fixed whitelist (`git`, `python`, `node`, `pnpm`, `uv`) with per-tool timeouts and optional desktop manual suggestions that stay clearly separated from probed facts.

### 6. Prompt Modules, Controlled Sources, Context Assembly & Preview

- `context-assembly.ts` is the single source of truth shared by `load_project_context` and the desktop **Context Preview** view, combining enabled prompt modules by `(order, listIndex)` with fixed anchors (target identity 200, repo guides 400, skills 500, bridge summary 600, runtime environment 700, toolchain 800).
- Local Markdown files can be imported as standalone copies or **controlled file references** (`prompt-source-files.ts`, `markdown-sections.ts`): redlines, 512 KiB/NUL checks, and realpath identity checks run before reading; only selected heading sections (identified by `(level, title)` ancestor chains) are extracted; `assembleContext` never reads source files from disk at runtime — source changes require explicit desktop diff review and hash-bound confirmation.
- **Context Preview** (`context-preview.ts`, `context-conflicts.ts`) displays section nature (`human_rule` / `system_fact` / `context_target`), truncation positions, duplicates, deterministic version/polarity conflicts, and non-exact token estimates, clearly separating **Preview**, **Last Actual Return**, and **Model Adoption (Unknown)**.

### 7. Local Management API, Management MCP, Drafts & Desktop Publishing

- `management-server.ts` mounts an isolated Express app strictly on `127.0.0.1` (`managementEnabled: false` by default), blocking non-loopback sockets and proxy forwarding headers (`404`), browser `Origin` headers (`403`), and disabled state (`503`).
- `LocalManagementAuthStore` stores SHA-256 hashes of `gwm_local_*` tokens with four independent read capabilities (`environment:read`, `modules:read`, `context:read`, `activities:read`), the independent `drafts:propose` capability, and optional project allowlists (`allowedProjectIds`). Tokens are never interchangeable with OAuth or desktop admin tokens (see [ADR 0005](adr/0005-local-management-api-boundary.md)).
- `/management/v1/mcp` (`management-mcp.ts`) exposes 10 fixed query and draft tools sharing the exact same `ManagementQueryService` and `PromptDraftService` instances as REST. Assistants can only submit, list, inspect, or withdraw their own isolated drafts (`management-drafts.json`).
- **Approving/publishing**, **rebasing a stale draft baseline**, and **rolling back a version** exist exclusively on the desktop IPC surface (see [ADR 0006](adr/0006-desktop-publish-and-non-authorizing-rollback.md)). Publishing executes in a synchronous critical section with three-file snapshot compensation (`hub-state.json`, `prompt-versions.json`, `management-drafts.json`). Rollback restores only module `content` text — never permissions, directory grants, or disabled module state.

### 8. Communication Guide, Learning Studio & Read-Only Activity Replay

- `communication-guide.ts` (zero Node/Electron runtime dependencies, zero `Date.now()` calls) maps hub snapshots and in-memory `lastPublicProbe` observations onto 8 clickable nodes with explicit **Current / Schematic / Unknown** badges, Tunnel vs Reverse Proxy comparison, and three-channel ownership.
- **Learning & Guide** separates interactive teaching (**How It Works** and **Approval Lab** using pure simulated scenarios without invoking real tools), **Live Status** (current snapshot + explicit public probe), **Call Replay**, and **Network Setup**.
- `activity-replay.ts` (`buildActivityReplay(entry)` taking strictly a single `ActivityEntry`, zero I/O, zero current-permission lookups; see [ADR 0007](adr/0007-read-only-activity-replay-historical-evidence.md)) reconstructs a 7-step historical decision timeline (`passed`, `skipped`, `rejected`, `failed`, `unknown`) with secondary credential redaction (`redactReplayText`), leaving Google web internals permanently `unknown` and refusing to infer missing legacy fields.

### 9. Shared Bilingual Dictionary & Live Language Switching

- `src/core/i18n.ts` exports `zhCN` as the key source and types `enUS` as `Record<TranslationKey, string>`, ensuring compile-time symmetry and automated placeholder/zero-Chinese parity checks (`tests/i18n.test.ts`).
- `UserConfig.locale` (`system` / `zh-CN` / `en-US`, defaulting to `system`) persists in `config.json`. Switching languages in the sidebar footer immediately refreshes the main window, system tray menus/tooltips (`tray-content.ts`), prewarmed approval popup (`hub:locale`), and browser OAuth pairing page without restarting. Protocol identifiers, tool names, API contracts, and user-authored content remain untranslated.

### 10. Managed MCP Bridge Desktop Control

Desktop Control is exposed through a managed `Windows-MCP` bridge preset launched with `uvx windows-mcp serve`. The public `/mcp` contract keeps its 13 non-bridge tools. The preset disables `PowerShell`, `FileSystem`, `Registry`, and `Process`. Disabled tools are hidden from gateway and flattened listings, then rejected again at the call boundary. `Snapshot`, `Screenshot`, `DisplayInventory`, `Wait`, `WaitFor`, and `Scrape` are classified as observation tools. Other tools, including newly discovered names, require active-control approval. Desktop bridge calls always use approval and a single serialized queue.

Observation prompts for each call by default. A session observation setting can be enabled for a specific bridge and OAuth pairing. Active control allows a one-time approval or a timed desktop control grant. The default is 10 minutes, configurable from 1 to 30 minutes. A grant is bound to one bridge and pairing, only one can be active on the machine, and its state remains in process memory. Expiry, revocation, bridge changes or disablement, and pairing invalidation end the grant. The grant also covers observation within the same scope and can be revoked from Authorization.

While an approval popup is visible, desktop calls are frozen before queue admission and forwarding. Active-control guard checks depend on how each tool uses window focus. Keyboard/mouse injection tools (including `App` `resize` without a window `name` and unknown tools) check target arguments (Hub windows, `gemini.google.com`, OAuth authorization paths, or Gemini titles), visible Hub window rectangles, and the foreground process and title; they are blocked when the foreground is a Gemini Web conversation or a Hub window, fail closed when inspection is unavailable, and manual approval cannot override them. Explicit-target `App` modes (`launch`, `launch_executable`, `switch`, and `resize` with a window `name`) skip the foreground restriction but still check argument targets and coordinates. `Notification` and `Clipboard` do not target windows and skip foreground and argument window-target matching. Non-disabled guard denials return `status: "blocked"`, `retryable: false`, and specific guidance (`status: "disabled"` is kept for disabled tools). A non-focus-stealing status capsule appears while a grant is active. Its stop button and the global `Ctrl+Alt+Shift+F12` shortcut revoke the grant and cancel in-flight calls. If that shortcut is unavailable, the app tries `Ctrl+Alt+Shift+F11`. Actions already completed by the upstream process cannot be rolled back.

Image blocks are limited to PNG/JPEG input. One response accepts at most 20 MiB of encoded image data strings and emits at most 1 MiB of compressed images. Decoding is capped at 64 million pixels, with maximum edge targets of 1600, 1200, then 800 pixels. Images that cannot be decoded or fit the output budget are omitted with a text notice. Compression does not establish that the current Gemini Web client can consume MCP image blocks. The preset requires Windows and local `uvx`, while foreground-window identification depends on operating-system process and title data. Gemini image consumption and real keyboard or mouse operation remain untested.

See [ADR 0008](adr/0008-managed-bridge-desktop-control-boundary.md) and the [Skills & MCP Bridge Guide](skills-and-mcp-bridge-guide.en.md) for the decision and setup workflow.

## Further Reading

- [README](../README.md)
- [Network & Setup Guide](setup-guide.en.md)
- [Skills & MCP Bridge Guide](skills-and-mcp-bridge-guide.en.md)
- [Architecture Decision Records (ADRs)](adr/)
- [Security Policy](../SECURITY.md)
