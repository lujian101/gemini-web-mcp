# Security Policy

## Architecture & Threat Model

Exposing a local tool endpoint over a public HTTPS tunnel introduces two distinct risks: unauthorized internet callers and prompt-injection attacks after authorization. `gemini-web-mcp` enforces defense-in-depth across both layers:

1. **Loopback-only binding**: The local HTTP server binds strictly to `127.0.0.1` (or `::1` / `localhost`) and rejects non-loopback host configurations.
2. **OAuth 2.1 + closed-by-default pairing**:
   - All `/mcp` calls require a valid Bearer token; unauthenticated requests fail with `401` and RFC 9728 protected-resource metadata.
   - Tokens are stored as SHA-256 hashes; refresh tokens rotate on use.
   - New OAuth pairing requires an active, time-limited, single-use pairing code explicitly opened from the desktop UI or local loopback admin API.
3. **Human-in-the-loop desktop approval & per-project policy**:
   - Unapproved directory reads, writes outside an active write grant, and **every** `run_command` invocation pause the MCP request and require clicking an explicit approval button in the local desktop window (which is unreachable from the public network).
   - Each project card exposes explicit **Read** (`auto` / `ask` / `deny`), **Write** (`ask` / `auto` / `deny`), and **Command** (`ask` / `deny`) modes. `deny` blocks calls immediately without prompting; persistent `auto` write skips the diff popup for convenience and can be revoked at any time; command execution never supports silent/auto approval.
   - Timeouts fail closed (`timeout` / `deny`).
4. **Built-in immutable redlines**:
   - Drive/filesystem roots (`C:\`, `D:\`, `/`) cannot be accessed or saved as project roots.
   - OS system directories (`Windows`, `Program Files`, `ProgramData`, `/etc`, `/usr`, etc.) are always blocked.
   - Sensitive credential directories and files (`.ssh`, `.gnupg`, `.aws`, `.kube`, `.azure`, `.env*`, `*.pem`, `*.key`, browser profile dirs) are blocked before prompting.
5. **Kill switch**: The desktop hub provides a one-click **Pause Public Access** toggle that returns `503` on `/mcp` and `/oauth/authorize` immediately.
6. **Local skills & bridged MCP servers (opt-in, per-item gate)**:
   - New skills and every imported or created bridge server start **disabled** and must be enabled explicitly from the desktop UI. Discovery of other agents' MCP configuration is read-only and never writes back to those files.
   - Each bridge server has its own approval policy. The default (`read_auto_write_ask`) auto-approves only tools that declare `readOnlyHint: true` without `destructiveHint: true`, or that are explicitly whitelisted; tools without annotations are treated as writes and require the desktop approval popup. Temporary read, timed write and bridge grants are scoped to an OAuth pairing. Calls with a project context additionally scope bridge grants by project. Calls using the same pairing and project share those grants. Changing a bridge target, credentials or approval policy invalidates its grants and pending approvals. Disabling or removing a bridge clears its grants. All temporary grants expire on exit. Upstream service state remains shared across pairings.
   - Project bridge access requires a short-lived opaque `projectContext` issued for an authorized, registered project. It is valid for up to 30 minutes within the same pairing. Recheck takes place before dispatch, including after waiting in the queue. Project tools are excluded from top-level discovery. A client with access to both projects can request either context. Stateless HTTP does not identify individual Gemini chats. Treat context values as private and never include them in upstream arguments.
   - Scope limits discovery and routing in the bridge. It does not sandbox third-party programs, partition shared upstream data or replace the permission policies for file, command and skill tools. Removing access cannot undo an operation already sent upstream.
   - `stdio` servers are spawned by the hub only while enabled and terminated on disable or exit; `streamable-http` and `sse` servers are connected as a client only, leaving the original process untouched.
   - Entries pointing back at the hub's own `/mcp` endpoint are rejected to prevent recursive bridging.
   - Secrets in `env` / `headers` are masked in the UI, approval previews and audit log. Plaintext is written to the clipboard only by the main process after explicit confirmation. `mcp-bridges.json` lives in the per-user state directory outside the repository and must never be committed.
   - `read_skill` serves only skills enabled in the desktop UI, and only by relative path inside the skill's real directory; absolute paths, `..` traversal, symlinks escaping the skill directory and redlined paths are rejected.

## Reporting a Vulnerability

Please **do not** open public GitHub issues or pull requests with exploitable security details.

Report security vulnerabilities privately through **GitHub Private Security Advisories**:

1. Open the repository on GitHub and navigate to the **Security** tab.
2. Select **Advisories** and click **Report a vulnerability**.
3. Include affected versions, reproduction steps, impact assessment, and any suggested mitigation.

Maintainers will acknowledge private advisories and coordinate a fix and disclosure timeline before any public announcement.
