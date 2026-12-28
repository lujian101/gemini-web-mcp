# Contributing

Thank you for your interest in contributing to **Gemini Web MCP Hub** (`gemini-web-mcp`).

## Prerequisites

- **Node.js** `>= 20`
- **pnpm** `11` (or compatible pnpm v10/v11)
- **Git**

## Development Setup

1. Fork and clone the repository:
   ```bash
   git clone https://github.com/lujian101/gemini-web-mcp.git
   cd gemini-web-mcp
   ```
2. Install dependencies:
   ```bash
   pnpm install
   ```
3. Run the desktop hub locally or start the headless CLI server:
   ```bash
   pnpm build
   pnpm start   # Launch Electron Desktop Hub
   pnpm probe   # Launch headless CLI mode without Electron UI
   ```

## Verification Checklist Before Opening a Pull Request

Run the standard checks locally — these mirror the GitHub Actions CI matrix (Linux + Windows):

```bash
pnpm check:oss
pnpm typecheck
pnpm test
pnpm build
```

If your changes touch desktop UI views, preload IPC bindings, bilingual dictionaries, or the MCP Bridge Import Center, also run the offscreen Electron smoke test in a desktop environment:

```bash
pnpm test:desktop
```

## Coding & Review Guidelines

- **Zero personal data in commits**: Never commit real usernames, personal paths, machine hostnames, non-example `*.ts.net` domains, personal emails, tokens, cookies, or runtime state files (`config.json`, `auth-state.json`, `hub-state.json`, `mcp-bridges.json`, etc.). Run `pnpm check:oss` to verify before pushing.
- **Preserve security invariants**:
  - The HTTP server and optional local management server must bind strictly to loopback addresses (`127.0.0.1` / `::1` / `localhost`).
  - Built-in redlines must remain non-bypassable, and `run_command` must never support silent/auto approval.
  - Tailscale Funnel automation is restricted to `--https=443` and must never invoke `tailscale funnel reset`.
  - Keep version numbers synchronized between `package.json` (`version`) and `src/version.ts` (`HUB_VERSION`).
- **Keep bilingual parity**: When adding or editing user-facing UI strings, update both `zhCN` and `enUS` in `src/core/i18n.ts` and ensure `tests/i18n.test.ts` passes.
- **Test coverage**: Add or update Vitest tests under `tests/` for new MCP tools, approval rules, configuration fields, or bug fixes.
- **Documentation**: Keep README and `docs/` files objective, self-contained, and free of broken relative links.

## Pull Request Process

1. Create a focused branch from `main`.
2. Make your changes and run the verification checklist above.
3. Fill out the Pull Request template clearly, describing what changed, why, and how you verified it.
4. For security vulnerabilities, **do not** open a public issue or PR — follow [SECURITY.md](SECURITY.md) to report privately via GitHub Private Security Advisories.
