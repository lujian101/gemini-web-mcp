# Gemini Web MCP Hub

**English** | [简体中文](README.zh-CN.md)

[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Electron](https://img.shields.io/badge/Electron-35-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-6366F1)](https://modelcontextprotocol.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Use Google Gemini Web like a local AI agent harness** — inspect and edit local repositories, reuse your existing **Agent Skills**, and bridge local **MCP servers** over HTTPS with real-time desktop approval.

An open-source, local-first remote **Model Context Protocol (MCP)** Desktop Hub for **Google Gemini Web** (`gemini.google.com`), backed by **OAuth 2.1**, **always-on-top desktop approval popups**, **bilingual (`en-US` / `zh-CN`) UI**, and **built-in Tailscale Funnel diagnostics**.

<p align="center">
  <img src="docs/images/dashboard-en.png" alt="Gemini Web MCP Hub — Connection Hub" width="880" />
</p>

## Signature Capabilities at a Glance

### 1. Local Skill Library (`~/.agents/skills` & Project `.agents/skills`)

Reuse the exact `SKILL.md` skills you already maintain for local coding agents — zero copy-pasting into chat. Every skill has two independent controls (**Enabled** and **Model-invocable** vs **Manual only**), stays disabled by default when discovered, and loads full instructions/attachments on demand via `read_skill`.

<p align="center">
  <img src="docs/images/skills-en.png" alt="Local Skill Library with global & project skills and SKILL.md preview" width="880" />
</p>

### 2. Resident MCP Bridge (Forward Existing Local MCP Servers to Gemini Web)

Already configured MCP servers (`stdio`, Streamable HTTP, or SSE) for Claude Code, Codex, Cursor, VS Code, or OpenCode? Import them read-only in one click via the **Import Center**, scope servers globally or per project, mask secrets automatically, optionally flatten global tools to top level, and gate write calls behind desktop approval.

<p align="center">
  <img src="docs/images/mcp-bridge-en.png" alt="Resident MCP Bridge managing stdio and HTTP servers with tool read-only controls" width="880" />
</p>

### 3. Real-Time Desktop Approval & Transparent Communication Flow

| Always-on-Top Desktop Approval Popup (Live Diff + Impact & Validity) | 8-Node Communication Flow & Live Status |
| :---: | :---: |
| <img src="docs/images/approval-popup-en.png" alt="Always-on-top desktop approval popup with diff preview" width="420" /> | <img src="docs/images/communication-guide-en.png" alt="8-node communication flow diagram and live status view" width="460" /> |

## Typical Use Cases

- **Inspect & edit local repositories directly from Gemini Web**: Ask Gemini to read source files, run `glob`/`grep_search`, check `git_info`, and propose targeted edits with a live desktop Diff approval popup before anything touches disk.
- **Reuse local Agent skills & existing MCP servers**: Expose your existing `~/.agents/skills` (or project `.agents/skills`) and MCP servers configured for Claude Code, Codex, Cursor, VS Code, or OpenCode to Gemini Web without duplicating configs.
- **Control what context Gemini actually receives**: Combine reusable prompt modules, controlled Markdown section references, repository guides, runtime interpreter facts, and toolchain versions — then inspect the exact assembled output in **Context Preview** before chatting.
- **Understand and audit every remote tool call**: Trace every call in **Activity**, replay any historical decision step-by-step in **Learning & Guide → Call Replay**, or practice authorization boundaries in **Approval Lab** without modifying any files.

## Security Mental Model

Exposing local tools to a cloud web app requires clear boundaries. Gemini Web MCP Hub separates **who decides what** into three non-interchangeable layers:

1. **Three distinct confirmation surfaces**:
   - **Local Pairing Page** (served by this hub): establishes the OAuth 2.1 connection identity via a single-use pairing code; never approves file reads, writes, or commands.
   - **Gemini Web Prompt** (managed by Google): cloud-side connector or tool confirmation; unobservable from your machine and never replaces local approval.
   - **Desktop Popup** (managed by this desktop app): always-on-top local gate unreachable from the internet; decides whether a specific call may read, write, execute a command, or call a bridged MCP server.
2. **Tiered permissions & non-bypassable redlines**:
   - **Read tools** (`load_project_context`, `list_directory`, `read_file`, `glob`, `grep_search`, `git_info`): approve once, for this pairing session, or set each project to **Auto-read**, **Ask every time**, or **Deny**. Non-project directory reads stay isolated as **Directory Grants** under **Security & Permissions** and never silently become projects.
   - **Write tools** (`write_file`, `edit_file`): **Ask (with diff preview)** — optionally cached for a timed window (default 30 min, anchored per pairing) — **Auto-write**, or **Deny**.
   - **Command execution** (`run_command`): always requires explicit single-use desktop approval showing the working directory and full command string (or **Deny** per project). Never supports silent/auto approval.
   - **Immutable redlines**: Drive roots, OS system directories, and sensitive credential paths (`.ssh`, `.aws`, `.gnupg`, `.env*`, `*.pem`, `*.key`, browser profiles) are always blocked before prompting.
3. **Observability boundaries**:
   - **Context Preview** separates **Preview**, **Last Actual Return**, and **Model Adoption (Unknown)** — this app can show what it returned to Gemini, never whether the cloud model followed it.
   - **Live Status** separates **Current** (timestamped snapshots/probes), **Schematic** (general flow), and **Unknown** (unprobed or Google-side internals).
   - **Call Replay** uses strictly the recorded evidence of a single past entry — it never reads current permissions, never re-runs tools, and never reads disk to backfill missing previews.

## Key Capabilities

- **Zero manual allowlist editing**: Mention any local path in Gemini Web; unapproved paths pause and open the desktop approval popup with impact and validity details.
- **Prompt modules & controlled Markdown references**: Manage reusable modules on **Prompt Modules** with ordering, enable/disable toggles, character caps, and scope (`global` or specific projects). Import standalone copies or controlled file references that reuse only selected Markdown heading sections — source changes require explicit diff review before applying.
- **Local Management API & Management MCP (opt-in, loopback-only)**: Enable an isolated `127.0.0.1`-only management server (REST `/management/v1` and stateless MCP `/management/v1/mcp`, never exposed publicly) with dedicated hashed tokens and scoped read + `drafts:propose` capabilities. Assistants can only submit isolated drafts; approving/publishing, rebasing baselines, and rolling back versions (restoring only module text, never permissions) are desktop-only actions.
- **Local Skill Library**: Scans `~/.agents/skills`, custom roots, and `.agents/skills` inside registered projects (Windows Junction & symlink safe). Independent **Enabled** and **Model invocation** controls keep newly discovered skills off by default.
- **Resident MCP Bridge**: Forwards `stdio`, Streamable HTTP, and SSE MCP servers with global and project scopes, read-only **Import Center** discovery across popular local agents, conservative read-auto/write-ask approval, serialized `stdio` queues, and optional top-level flattened tools for global servers.
- **Built-in Learning & Diagnostics**: Interactive **Learning & Guide** with **How It Works** (5 simulated scenarios), **Approval Lab**, **Live Status**, **Call Replay**, and **Network Setup**, plus live Tailscale diagnostics, Funnel `443` toggle, `/health` self-check, and **Pause public access** kill switch.
- **Bilingual Desktop UI**: Instant hot-switching between **English (`en-US`)** and **Simplified Chinese (`zh-CN`)** across all 9 views, system tray, prewarmed approval popup, and browser OAuth pairing page without restarting.

## Architecture & Request Flow

```mermaid
flowchart LR
  Gemini["Google Gemini Web (Cloud)"] -->|"OAuth 2.1 + POST /mcp (HTTPS 443)"| Tunnel["Tailscale Funnel 443 / Custom Reverse Proxy"]
  Tunnel -->|"Forward to loopback"| Express["Loopback Express 5 (127.0.0.1:48800)"]
  Express -->|"Bearer auth & kill switch"| MCP["Stateless Streamable HTTP MCP (13 core/skill/bridge tools + optional flattened tools)"]
  MCP -->|"Redlines & project policy"| Gate["Desktop Approval Popup (Electron)"]
  Gate -->|"Approved"| FS["Local Workspace"]
  MCP -->|"Read enabled skills"| Skills["Local Skill Library"]
  MCP -->|"Forward per approval policy"| Bridge["Other Local MCP Servers"]
```

## Network Requirements

Because `gemini.google.com` invokes custom MCP endpoints from **Google Cloud**, it cannot reach `http://127.0.0.1`, LAN IPs, or self-signed certificates. You need a trusted public HTTPS endpoint:

1. **Option A — Tailscale Funnel (Recommended, no VPS required)**:
   - Install and sign in to a free [Tailscale](https://tailscale.com/download) account.
   - Enable **MagicDNS** and **HTTPS Certificates** in Tailscale Admin Console → **DNS**, and grant `"funnel"` in **Access Controls**:
     ```json
     {
       "nodeAttrs": [
         { "target": ["autogroup:member"], "attr": ["funnel"] }
       ]
     }
     ```
   - If you run a system proxy, allow `*.ts.net` and Tailscale traffic to connect directly.
2. **Option B — Custom HTTPS Reverse Proxy**:
   - Point Cloudflare Tunnel (`cloudflared tunnel --url http://127.0.0.1:48800`), Caddy, or Nginx with a trusted TLS certificate to `http://127.0.0.1:48800`.
   - Switch **Domain source** to **Custom domain** in **Connection Hub**.
3. **Timeout Budget**: Gemini Web enforces roughly a ~20s tool-call timeout; default desktop approval timeout is **15s** (adjustable in **Security & Permissions**).

## Quick Start

### Option 1: One-Shot Auto-Setup via Local AI Agent (Recommended)

In **Connection Hub** or **Learning & Guide → Network Setup**, click **Copy agent setup prompt** and paste it into your local coding agent (Claude Code, Codex, Antigravity, Cursor, OpenCode, etc.), or expand the generic prompt below:

<details>
<summary>Expand generic prompt for local AI Agent auto-setup</summary>

```text
Act as my local network & deployment assistant to expose my local Gemini Web MCP service (http://127.0.0.1:48800) over a trusted public HTTPS URL and return the final MCP URL for Google Gemini Web.
Safety rules: (1) Never bind the server to non-loopback addresses; (2) Only use `tailscale funnel --bg --https=443 http://127.0.0.1:48800` and `tailscale funnel status` — NEVER run `tailscale funnel reset`; (3) Pause with direct console links and copyable snippets whenever browser sign-in or dashboard toggles are required.

Execute step by step:
1. Verify http://127.0.0.1:48800/health returns `"service": "gemini-web-mcp"`.
2. Prefer Tailscale Funnel: check CLI, online state, MagicDNS, HTTPS Certificates, and `"funnel"` ACL capability via `tailscale status --self --json`; guide me with direct links (https://tailscale.com/download, https://login.tailscale.com/admin/dns, https://login.tailscale.com/admin/acls) if anything is missing, then run `tailscale funnel --bg --https=443 http://127.0.0.1:48800`. If I prefer not to use Tailscale, configure Cloudflare Tunnel or Caddy/Nginx reverse proxy to http://127.0.0.1:48800 instead.
3. Probe https://<public-domain>/health until HTTP 200 (retry up to 3 times every 15-30s for first-time TLS issuance; help check proxy bypass for `*.ts.net` if DNS/TLS fails).
4. Deliver the final `https://<public-domain>/mcp` URL and remind me to enter the one-time pairing code in gemini.google.com.
```

</details>

### Option 2: Manual 3-Step Setup

1. Launch **Gemini Web MCP** (from the GitHub Releases Windows installer/portable binary, or run `pnpm start`).
2. Follow the **Quick start checklist** on **Connection Hub** or open **Learning & Guide → Network Setup**:
   - Confirm Tailscale diagnostics (`CLI installed`, `Node online`, `HTTPS + Funnel ready`) and click **Turn on Funnel (443)** (initial TLS certificate issuance may take 30–60s).
   - Click **Public connectivity self-check** (`/health`) until it reports **Public reachable**.
   - Click **Open pairing window** to generate an 8-character single-use pairing code (`XXXX-XXXX`).
3. In `gemini.google.com` → **Settings → Connected Apps → Custom apps → Add a custom app** (direct link: `https://gemini.google.com/customize/connectors`):
   - No plugin archive or browser extension is required — paste `https://<machine>.<tailnet>.ts.net/mcp` (or your custom `https://<domain>/mcp`).
   - Submit the one-time pairing code on the local OAuth authorization page.
   - Connector metadata (`serverInfo`, `/icon.png`, `/favicon.ico`, OAuth `logo_uri`, and `/.well-known/mcp/server-card.json`) is published automatically. *(Requires a personal Google Account with Gemini Apps Activity enabled; if upgrading from an older version without an icon, remove and re-add the custom app in Gemini Web to refresh Google's cached icon.)*

**Explore safely before connecting real projects**: Open **Learning & Guide** to walk through five simulated scenarios in **How It Works**, test allowing or denying a write in **Approval Lab** without touching disk, inspect **Live Status**, or trace past decisions in **Call Replay**.

## Downloads, Windows SmartScreen & SHA-256 Verification

Prebuilt Windows x64 binaries (NSIS Installer `Gemini Web MCP Setup <version>.exe`, Portable executable `Gemini Web MCP <version>.exe`, and `SHA256SUMS.txt`) are published on **GitHub Releases** automatically from tagged source via GitHub Actions.

Because releases are **not currently Authenticode code-signed**, Windows Defender SmartScreen may show an *"Unknown publisher"* warning on first launch. Verify the download against `SHA256SUMS.txt` in PowerShell before running:

```powershell
Get-FileHash -Algorithm SHA256 ".\Gemini Web MCP Setup <version>.exe"
Get-Content ".\SHA256SUMS.txt"
```

If you prefer not to run unsigned prebuilt binaries, you can build the exact same installers from source (see [Development & Packaging](#development--packaging)).

## MCP Tools (13)

Public `/mcp` registers 13 non-bridge tools: 9 built-in workspace tools, 2 skill tools, and 2 bridge gateway tools.

| Tool | Category | Default Gate | Safety Guardrails |
|---|---|---|---|
| `load_project_context` | Context / Read | Auto (global) / Ask (unapproved path) | Assembles prompt modules, repo guides, enabled skill index, bridge summary, runtime environment, and toolchain versions |
| `list_directory` | Read | Ask per dir / Project policy | Depth `1–4`, limit `<= 500`, filters sensitive files & redlines |
| `read_file` | Read | Ask per dir / Project policy | UTF-8 text (`<= 2 MiB`), paged at up to `400` lines / `32 KiB` with line numbers and raw-byte `sha256` |
| `glob` | Read | Ask per dir / Project policy | Finds files by glob (`*`, `**`, `?`, `{a,b}`), default `100` matches; filters `.git`, `node_modules`, `.env*`, and redlines |
| `grep_search` | Read | Ask per dir / Project policy | Searches file contents by text or regex, default `60` matches; consistent filtering with or without ripgrep |
| `git_info` | Read | Ask per dir / Project policy | Read-only `status`, `diff`, `log` |
| `write_file` | Write | Ask with Diff preview (optional 30m cache) | UTF-8 text (`<= 1 MiB`), whole-file create/overwrite, optional `expectedSha256`; creates parent dirs only after approval |
| `edit_file` | Write | Ask with Diff preview (optional 30m cache) | UTF-8 text (`<= 1 MiB`), exact unique `oldString` match (or `replaceAll`), optional `expectedSha256`; preserves BOM & line endings |
| `run_command` | Command | Mandatory single-use popup (never auto) | Always shows `cwd` + full command; kills entire process tree on timeout/disconnect; streams long logs to isolated temp storage readable via `read_file` |
| `list_skills` | Skills / Read | Enabled-skills whitelist | Lists skills that are both **Enabled** and **Model-invocable** |
| `read_skill` | Skills / Read | Enabled-skills whitelist | Relative paths inside the skill root only; blocks traversal, escaping symlinks, and redlines; max `400` lines/call |
| `list_bridged_tools` | Bridge / Read | Auto | Lists tools of enabled bridge servers with JSON Schema and read-only classification |
| `call_bridged_tool` | Bridge / Call | Per-server policy (default: read auto, write ask) | Forwards to local upstream MCP; serialized `stdio` queue; `18s` timeout cap |

Only global bridge servers can expose top-level `mcp__<server-id>__<tool>` tools. To access project-scoped bridge servers, call `load_project_context` for the registered project and pass the returned `projectContext` (valid 30 min, bound to the OAuth pairing) as a top-level argument to `list_bridged_tools` and `call_bridged_tool`.

## External State & Personal Data Isolation

All preferences, OAuth tokens, registered projects, and runtime state live **outside** the repository (Windows default: `%LOCALAPPDATA%\gemini-web-mcp\`, overridable via `GEMINI_MCP_STATE_DIR`, `GEMINI_MCP_CONFIG`, `PUBLIC_BASE_URL`):

- `config.json` — device & UI preferences (schema in [config.example.json](config.example.json))
- `auth-state.json` — OAuth clients and SHA-256 hashed tokens
- `hub-state.json` (`version: 3`) — formal projects, persistent directory grants, prompt modules, and custom redlines
- `activity-log.json` — rolling 100-entry audit log with decision evidence and optional masked previews
- `skills-state.json`, `mcp-bridges.json`, `gemini-web-cookie.json` (`0600`), `management-auth.json` (`0600`), `management-drafts.json` (`0600`), `prompt-versions.json` (`0600`)

## Tech Stack & Project Structure

| Layer | Technologies |
|---|---|
| Runtime & Language | Node.js (`>= 20`), TypeScript 5.9 (ESM) |
| Server & MCP Protocol | Express 5, `@modelcontextprotocol/sdk` (Stateless Streamable HTTP), Zod 3 |
| Auth & Security | OAuth 2.1 (PKCE S256 + RFC 7591 DCR + RFC 9728), SHA-256 token hashing |
| Desktop Shell & UI | Electron 35 (context-isolated preload + prewarmed popup), React 19, Vite 6, `lucide-react` |
| Testing & Packaging | Vitest 3, `tsx`, `electron-builder` 26 (Windows NSIS & Portable) |

```text
gemini-web-mcp/
├── src/                # Core hub, OAuth 2.1, approval redlines, 13 MCP tools, local management API/MCP, Electron shell
├── renderer/           # React 19 + Vite 6 desktop UI (9 views + approval popup + interactive learning studio)
├── scripts/            # Headless PowerShell approval fallback, OSS readiness check, clean public repo exporter
├── tests/              # Vitest unit/integration suites + offscreen Electron smoke test
├── docs/               # Bilingual architecture, setup, skills & MCP bridge guides, screenshots & ADRs
└── config.example.json # Sample v2 external configuration
```

## Development & Packaging

Requirements: Node.js `>= 20`, pnpm, Git.

```bash
pnpm install
pnpm check:oss   # Static sanitization & OSS contract check
pnpm typecheck
pnpm test
pnpm build
pnpm start       # Launch Electron Desktop Hub
pnpm probe       # Launch headless CLI mode without Electron UI
pnpm dist:win    # Build Windows NSIS installer & portable .exe into release/
```

## Roadmap & Known Limitations

- **Desktop packaging scope**: Prebuilt desktop installers currently target **Windows x64** (NSIS + Portable). The headless server and test suite run on Linux and Windows in CI; macOS and Linux desktop packaging are planned for future releases.
- **Unsigned Windows installers**: Binaries are built reproducibly via GitHub Actions and published with `SHA256SUMS.txt` without Authenticode code signing yet.
- **Gemini Web timeout ceiling**: Google Gemini Web enforces ~20 seconds per MCP tool call; long-running builds or tests should be split or monitored asynchronously.
- **Single-entry bridged gateway tools**: Bridged MCP tools that multiplex both read and write actions under one tool name cannot yet be auto-approved per argument — keep them out of the read-only allowlist.
- **Optional Gemini Web quota widget**: Because Google blocks sign-in inside embedded Electron webviews, quota tracking uses a pasted incognito browser `Cookie` / cURL header (stored locally with `mode: 0600`) and refreshes only while the hub window is in the foreground.

## FAQ

- **Public self-check times out or shows a TLS error right after enabling Funnel**: Initial Let's Encrypt issuance via Tailscale takes 30–60s. Wait briefly and click **Public connectivity self-check** again.
- **Gemini Web times out while waiting for approval**: Keep the approval countdown at `15–18s` and set trusted read-only repos to **Auto-read** on the **Projects** page.
- **Public probe fails with DNS errors**: Ensure your system proxy bypasses `*.ts.net` and Tailscale Desktop is online.
- **An enabled skill is not picked up by Gemini**: Confirm both **Enabled** and **Model-invocable** are on, and ask Gemini to call `load_project_context` or `list_skills`.
- **A bridged MCP server fails to connect**: Expand **stderr logs** in **MCP Bridge**, check the command path and `cwd`, and click **Save config** after editing.

## Further Reading

- [Architecture & Module Design](docs/architecture.en.md)
- [Network & Setup Guide](docs/setup-guide.en.md)
- [Skills & MCP Bridge Guide](docs/skills-and-mcp-bridge-guide.en.md)
- [Security Policy](SECURITY.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)
