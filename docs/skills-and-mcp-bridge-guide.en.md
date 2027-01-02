---
title: Skills & MCP Bridge Guide
created: 2026-12-28
updated: 2026-12-29
type: reference
tags: [skills, mcp-bridge, guide, operations, en]
tier: 2
status: active
sources: [internal]
confidence: high
module: meta
lifecycle: current
---

# Skills & MCP Bridge Guide

**English** | [简体中文](skills-and-mcp-bridge-guide.md)

This guide covers the **Skill Library** and **MCP Bridge** capabilities in `gemini-web-mcp`, including setup workflows, security boundaries, multi-session scoping, and troubleshooting (aligned with `0.32.x`). For public HTTPS setup and OAuth pairing, see [Network & Setup Guide](setup-guide.en.md); for internal implementation details, see [Architecture & Module Design](architecture.en.md).

| Feature | Problem Solved |
|---|---|
| **Skill Library** | Exposes local Agent skills (`SKILL.md` guides and supporting files) to Gemini Web on demand without manual copy-pasting |
| **MCP Bridge** | Forwards MCP servers already configured for other local agents (`stdio`, Streamable HTTP, or SSE) to Gemini Web with desktop approval controls |

## Skill Library

### Scan Roots & Discovery Rules

| Source | Location | Notes |
|---|---|---|
| Default global root | `~/.agents/skills` | Scanned automatically on startup; skipped if absent |
| Custom global roots | **Skill Library → Add scan directory** | Must be an existing absolute path that passes redline checks |
| Project-scoped roots | `.agents/skills` inside registered projects | Automatically discovered once a project is added on the **Projects** page |

- Each direct child directory containing a `SKILL.md` file (case-insensitive) is treated as a skill.
- Frontmatter fields `name`, `description`, and `disable-model-invocation` (also accepts `disable_model_invocation`) are parsed; missing `name` falls back to the directory name and missing `description` falls back to the first body paragraph.
- Compatible with Windows Directory Junctions and symlinks: links are resolved via realpath while skipping cycles, duplicates, `.git`, `node_modules`, `.hg`, `.svn`, sensitive names, and redlined targets (emitting structured scan warnings).
- Skill keys follow `global:<dirName>` (with a hash suffix on collisions across multiple global roots) and `project:<projectId>:<dirName>`.
- Disk changes are not watched continuously — click **Refresh scan** after adding or editing skills (project list updates trigger an automatic rescan).

### Two Independent Attributes

Every skill has two orthogonal attributes that are intentionally kept separate:

| Attribute | Meaning | Default | Persistence |
|---|---|---|---|
| **Enabled** | Hub-level switch. When disabled, the skill is excluded from all indexes and `read_skill` refuses access | Disabled | `enabledSkills` in `skills-state.json` |
| **Model invocation** | Whether the model may discover and invoke the skill autonomously | Derived from `SKILL.md` `disable-model-invocation` (absent = model-invocable, `true` = manual only) | Metadata default; desktop overrides stored in `modelInvocableOverrides` with **Restore default** |

| Combination | Model-invocable | Manual only |
|---|---|---|
| **Enabled** | Appears in skill indexes; Gemini can discover and read it via `read_skill` | Hidden from indexes; `read_skill` succeeds only when the user names the skill explicitly |
| **Disabled** | Invisible to Gemini; `read_skill` returns disabled; local desktop preview and copy still work | Same as left |

### How Skills Reach Gemini

Because MCP cannot rewrite Gemini Web's system prompt, enabled skills reach the model through three channels:

1. **Opening index**: `load_project_context` appends an index of enabled, model-invocable skills (name, scope, and one-line description only). Without a project parameter it returns global skills; with a project parameter it returns global plus project skills.
2. **Always-on tool description summary**: The descriptions of `list_skills` and `read_skill` carry a compact summary of up to 12 global enabled model-invocable skills (capped at 1,200 characters), so Gemini sees them even before calling `load_project_context`.
3. **On-demand reading**: Gemini calls `read_skill` (`name`, plus optional `project`, `relativePath`, `startLine`, `endLine`) to read `SKILL.md` or supporting files in pages of up to 400 lines without an approval popup (logged in **Activity**). When `project` is supplied, a matching enabled project skill takes precedence over a global skill with the same name.

### Desktop Workflows

- **Automatic discovery by Gemini**: Select the skill in **Skill Library**, toggle **Enabled** on, and ensure **Model invocation** is set to **Model-invocable**.
- **Manual-only invocation**: Declare `disable-model-invocation: true` in `SKILL.md` or switch **Model invocation** to **Manual only**. Use **Copy full text** even when disabled, or **Copy file path** and **Copy trigger instruction** when enabled.
- **Project quick toggles**: When a registered project contains `.agents/skills`, the **Projects** page surfaces quick enable/disable switches for that project's skills.

### Security Boundaries

- Only **Enabled** skills can be read through `read_skill`.
- `relativePath` must stay inside the skill directory; `../`, absolute paths, and UNC paths are rejected.
- Resolved realpaths must remain within the skill's real root; escaping symlinks and redlined files are blocked.
- Maximum file size is 2 MiB; files containing NUL bytes are rejected as binary.
- Supporting file listing is capped at depth 4 and 100 text files per skill.

### Troubleshooting Skills

| Symptom | Cause | Resolution |
|---|---|---|
| Newly added skill does not appear | Scan not refreshed, missing `SKILL.md`, or nested deeper than direct child | Click **Refresh scan** and verify `<scan-root>/<skill-name>/SKILL.md` |
| Broken link warning | Junction or symlink target is missing or inaccessible | Fix or remove the target symlink |
| Enabled skill is not used by Gemini | Set to **Manual only**, or global skill count exceeds the 12-skill description summary cap | Switch to **Model-invocable**, and ask Gemini to call `load_project_context` or `list_skills` |
| `read_skill` reports disabled | Skill toggle is off | Enable the skill in **Skill Library**, or use **Copy full text** |
| `read_skill` reports path traversal blocked | `relativePath` escapes the skill root | Use a relative path inside the skill directory |

## MCP Bridge

### Transports & Process Ownership

| Transport | Config Fields | Process Ownership | Default Concurrency |
|---|---|---|---|
| `stdio` | `command`, `args`, `cwd`, `env` | Spawned and kept alive by this hub while enabled; terminated on disable or app exit (up to 3s cleanup grace period) | Serialized queue |
| `streamable-http` | `url`, `headers` | Upstream server runs independently; hub connects as a client only | Parallel |
| `sse` | `url`, `headers` | Same as `streamable-http` | Parallel |

### Three Ways to Add Bridged Servers

1. **Manual form**: Click **New bridge server** on the **MCP Bridge** page and fill in the ID, display name, transport, command/args/cwd/env or URL/headers.
2. **Paste import**: Open the **Import Center**, choose paste mode, and review parsed entries. Supports standard `mcpServers`, ZCode `mcp.servers`, VS Code `servers`, OpenCode `mcp`, single server objects, unwrapped `"id": { ... }` JSON fragments, JSONC comments and trailing commas, and Codex `[mcp_servers.<id>]` TOML sections.
3. **Scan local apps (read-only)**: Open the **Import Center**, scan global configs of other installed agents, and optionally scan registered project directories.

Global scan locations:

| Tool | Config Path |
|---|---|
| Gemini | `~/.gemini/config/mcp_config.json` |
| Antigravity | `~/.gemini/antigravity/mcp_config.json` |
| Claude Code | `~/.claude.json` |
| Claude Desktop | `%APPDATA%/Claude/claude_desktop_config.json` |
| Codex | `~/.codex/config.toml` |
| ZCode | `~/.zcode/cli/config.json` |
| Cursor | `~/.cursor/mcp.json` |
| OpenCode | `~/.config/opencode/opencode.json` |

Project-level scan locations (relative to a registered project root):

| Tool | Config Path |
|---|---|
| Gemini Web MCP dedicated config | `.gemini-web-mcp/mcp.json` |
| Claude Code | `.mcp.json` |
| Codex | `.codex/config.toml` |
| ZCode | `.zcode/config.json` |
| Cursor | `.cursor/mcp.json` |
| Gemini | `.gemini/settings.json` |
| VS Code | `.vscode/mcp.json` (root `servers` key) |
| OpenCode | `opencode.json` |

Import rules:

- Scanning and importing are strictly **read-only** and never write back to external config files; imported servers are stored independently in `mcp-bridges.json`.
- All imported servers start **disabled** and default to **Ask every time** until reviewed and enabled.
- Entries marked `disabled: true` or `enabled: false` are skipped; loopback entries pointing back at this hub's own `/mcp` endpoint are rejected to prevent recursive bridging.
- Deduplication hashes effective `command`/`args`/`cwd`/`env` for `stdio` and transport/`url`/`headers` for HTTP/SSE within the target scope.
- Codex environment-variable references (`bearer_token_env_var`, `env_http_headers`, `env_vars`) must be supplied explicitly in the Import Center — system environment secrets are never read automatically.
- Project-scoped `stdio` entries default their `cwd` to the owning project root when left blank (an explicit `cwd` always wins).

### Global vs Project Scope

| Aspect | Global | Project-Scoped |
|---|---|---|
| Grouping | Shared across all conversations | Grouped under a registered project root |
| Activation | Per-server toggle | Per-server toggle and group-level enable |
| Access requirement | Available immediately once enabled | Requires calling `load_project_context` for that project and passing the returned `projectContext` |
| Empty `cwd` fallback | Inherits hub working directory | Defaults to the owning project root |

- Register the project on **Projects** and allow persistent read access for the current pairing. Calling `load_project_context` returns an opaque `projectContext` token (valid 30 minutes, bound to the OAuth pairing and project ID, max 2,048 entries in memory).
- Pass `projectContext` as a top-level argument to `list_bridged_tools` and `call_bridged_tool` — never place it inside upstream tool `arguments`.
- Without `projectContext`, only global bridge servers are accessible. Revoking read access, removing the project, or restarting invalidates issued `projectContext` tokens.

Example calls:
- List project tools: `{"projectContext":"<token>"}`
- Call a project tool: `{"projectContext":"<token>","server":"notes","tool":"search","arguments":{"query":"design"}}`

### Exposure Modes

| Mode | Tool Name(s) | Characteristics |
|---|---|---|
| **Gateway (Default)** | `list_bridged_tools`, `call_bridged_tool` | Always registered; toggling upstream servers takes effect immediately without reconnecting Gemini Web; `load_project_context` attaches a summary of enabled bridges |
| **Flattened Top-Level** | `mcp__<server-id>__<tool>` (max 64 chars) | Preserves original JSON Schema with one fewer tool hop; optional per global server (**Expose top-level tools**); adding/removing flattened tools may require refreshing the Gemini Web connection |

Only global servers can be flattened; project servers are always accessed through the gateway.

### Approval Policies & Read-Only Classification

| Policy | Behavior |
|---|---|
| **Read auto, write ask (Default)** | Read-only tools run without a popup; all other tools show the desktop approval popup |
| **Ask every time** | Every tool invocation requires desktop approval |
| **Fully automatic** | All tool calls run without a popup |

- A tool is classified as read-only only when it declares `annotations.readOnlyHint: true` without `destructiveHint: true`, or is explicitly added to that server's **Read-only allowlist**. Tools without annotations are treated as writes. Flattened tools expose this effective read-only verdict in `annotations.readOnlyHint` (including allowlist entries), so clients like Gemini Web can apply read-only auto-approval to them. The gateway tool `call_bridged_tool` itself always declares `readOnlyHint: false` and is therefore treated as a write by Gemini Web (whose "Always allow" does not reliably persist for writes); expose read-only tools flat if you want read-only web auto-approval.
- The approval popup offers **Deny**, **Allow once**, and **Allow this tool for this session**. Session grants are scoped in memory by OAuth pairing, server, tool, and (when present) project context, and can be inspected and individually revoked on the **Authorization** page.
- Single-entry gateway tools (where one tool name handles both reads and writes via an `action` parameter) cannot be classified per argument — keep them out of the read-only allowlist.

The managed desktop-control service always uses per-call approval and serialized execution. Generic bridge settings such as **Fully automatic** or the read-only allowlist do not override the desktop-control permission layers.

### Desktop Control Preset

The preset targets Windows desktops and browsers and requires local `uvx` and `windows-mcp`. Open the Desktop Control preset from **MCP Bridge**, run the environment check, then create or inspect the service. Its default command is `uvx windows-mcp serve`. Review the command, scope, and discovered tools before saving and enabling the service.

- **Keep system tools disabled.** The preset disables `PowerShell`, `FileSystem`, `Registry`, and `Process`. These tools are hidden from Gemini and direct calls are rejected. Verify permissions before trusting a renamed or newly exposed upstream tool. Unknown desktop tools are classified as active control and require approval.
- **Set observation permission.** `Snapshot`, `Screenshot`, `DisplayInventory`, `Wait`, `WaitFor`, and `Scrape` are read-only observation tools. Each call prompts by default. In **MCP Bridge**, select the desktop service and OAuth pairing to enable observation for that session scope. An active timed desktop control grant also permits observation for the same service and pairing.
- **Approve active control.** Actions such as clicking, typing, using shortcuts, or switching windows offer **Allow once** or a timed desktop control grant. The default grant lasts 10 minutes and can be configured from 1 to 30 minutes. It is scoped to one service and pairing, with at most one active grant on the machine. It exists only in process memory and expires on restart, revocation, timeout, bridge changes or disablement, or pairing invalidation. The Authorization page shows the remaining time and can revoke it.
- **Use the emergency stop.** An active grant displays a non-focus-stealing status capsule. Use its **Stop now** button or the global shortcut shown there. The preferred shortcut is `Ctrl+Alt+Shift+F12`, with `Ctrl+Alt+Shift+F11` as a fallback. Stopping revokes the grant and cancels in-flight calls. Completed upstream actions cannot be undone.
- **Understand the window guard.** All desktop forwarding is frozen while an approval popup is visible. Guard checks depend on how a tool uses window focus: keyboard/mouse injection tools (`Click`, `Type`, `Scroll`, `Move`, `Shortcut`, `MultiSelect`, `MultiEdit`, `App` `resize` without a window `name`, and unknown tools) are blocked before approval or before forwarding when target fields point to a Hub window, a detected OAuth pairing page, or a Gemini Web conversation, when coordinates fall inside a visible Hub window, or when the foreground window is a Gemini Web conversation or a Hub window — manual approval cannot override these checks. Keyboard/mouse injection also fails closed when foreground inspection data is unavailable. Explicit-target `App` modes (`launch`, `launch_executable`, `switch`, and `resize` with a window `name`) plus `Notification` and `Clipboard` are not blocked merely because Gemini is in the foreground (so the model can use `App` `switch` to focus a non-protected target window first). Explicit-target `App` calls still reject protected target names/coordinates in arguments; `Notification` and `Clipboard` only handle toast text and clipboard content without targeting windows, so free-text fields (such as a notification `title`) are not matched as window names. All three still require an active timed grant or single-call approval. Guard denials return `status: "blocked"`, `retryable: false`, and a specific reason so the model does not blindly retry. Title detection can vary across browser and system environments, so this is not a desktop sandbox or a complete application allowlist.
- **Understand image handling.** PNG/JPEG image blocks are compressed. Each response accepts up to 20 MiB of encoded image data strings and emits up to 1 MiB of compressed images, with a 64-million-pixel decode ceiling and maximum edge targets of 1600, 1200, then 800 pixels. Images that fail decoding or cannot fit the budget are omitted with a text notice. Gemini Web's actual handling of MCP image blocks has not been tested.

The preset governs tool discovery, approval, window checks, and forwarding. The upstream server can still operate the local desktop through approved active-control tools, and the timed grant is not restricted to one application. Gemini image compatibility and real keyboard or mouse operation remain unverified.

### Concurrency, Timeouts & Secret Masking

- **Serialized queue**: Default for `stdio` servers. Queue wait is capped at `min(5s, timeout / 2)`; exceeding it fails fast with a busy error rather than colliding with Gemini Web's ~20s limit.
- **Timeout**: Configurable from 2s to 18s (default 15s).
- **Diagnostics**: `stdio` servers keep the last 30 lines of `stderr` (up to 2,000 chars per line) viewable in the **MCP Bridge** detail panel.
- **Secret masking**: Any `env` or `headers` key containing `token`, `secret`, `key`, `pass`, `auth`, `cookie`, or `credential` (case-insensitive) is masked in the UI, approval popups, and activity logs. Leaving a masked value unchanged preserves the original secret; copying plaintext configs writes directly to the clipboard from the main process after explicit confirmation.
- **Unsaved changes**: Click **Save config** after editing; active servers reconnect automatically when connection parameters change.

### Multi-Session Scoping & Limitations

- Because `/mcp` is stateless HTTP, multiple Gemini Web chats can invoke tools concurrently; desktop approval popups are serialized cleanly in a single queue.
- Temporary read grants, timed write grants, and bridge tool session grants are isolated per OAuth pairing (and per project for project-scoped bridges). Upstream server processes remain shared across chats, so pass explicit resource identifiers to stateful upstream tools.
- Concurrent `write_file` / `edit_file` calls targeting the same file are serialized by an in-process per-file queue and can use `expectedSha256` optimistic locking to prevent silent overwrites.

### Troubleshooting Bridged Servers

| Symptom | Cause | Resolution |
|---|---|---|
| Connection error or `error` status | Invalid command/path, missing runtime, wrong `cwd`, or slow startup | Expand **stderr logs** in **MCP Bridge**, check `cwd`, and adjust timeout (up to 18s) |
| Config edits do not take effect | Changes were not saved | Click **Save config** so the bridge reconnects |
| Calls return busy | Serialized queue wait limit exceeded | Retry shortly, or switch to **Parallel** if the upstream server supports concurrency |
| Every call shows a popup | Upstream tool omits `readOnlyHint` | Verify safety and add the tool to the server's **Read-only allowlist**, or adjust approval policy |
| Project server not visible to Gemini | `load_project_context` was not called, `projectContext` expired, or project only had a one-time read | Load the registered project and pass the returned `projectContext` to `list_bridged_tools` and `call_bridged_tool` |

## Related Documentation

- [README](../README.md)
- [Architecture & Module Design](architecture.en.md)
- [Network & Setup Guide](setup-guide.en.md)
- [Security Policy](../SECURITY.md)
- [Managed MCP bridge, disabled tools, and timed desktop control](adr/0008-managed-bridge-desktop-control-boundary.md)
