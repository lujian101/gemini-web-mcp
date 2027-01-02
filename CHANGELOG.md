# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.36.0] - 2027-01-02

### Added

- Approval popup walkthrough preview on **Security & Permissions**: open read, write/edit, command, and bridged MCP tool approval popups without a countdown or real side effects (`isTestPreview`), switch between all 4 scenarios directly inside the popup, and auto-size popup height to content. Live approval requests automatically dismiss previews and keep priority.
- Collapsible `58px` sidebar icon rail with manual toggle in wide windows (`>= 820px`), automatic collapse and overlay drawer expansion in narrow windows (`< 820px`), and a compact Gemini Web quota indicator button when collapsed.
- Persisted main window bounds, position, and maximized state in `window-state.json` (validated against active display work areas on startup) plus renderer workspace preferences (`sidebarCollapsed`, `lastTab`, `density`, `skillsFilter`) in `localStorage`.
- One-click **Copy opener** (MCP `load_project_context` prompt) directly on every project list card, and one-click **Copy name** (pure skill name) and **Copy trigger** buttons directly on every skill card.
- `Ctrl+K` / `/` search focus shortcuts in both Projects and Skills views, clearable project search input, and fixed right-side slide-over detail drawers in narrow windows (`< 860px`) preserving search/scroll state and toast visibility.

### Changed

- Lowered the main desktop window minimum size from `860×580` to `520×540` to support compact corner/edge docking.
- Sorted enabled skills ahead of disabled skills within each Skills Library group, converted filter buttons into wrapping chips to prevent narrow-width truncation, and slimmed top chrome in narrow windows.
- Added narrow-width responsive and overflow-safety CSS rules across Activity, Dashboard, Prompts, Context Preview, MCP Bridge, Authorization Center, Security, and Learning Guide views.

### Fixed

- Stop blocking non-window desktop tools (`Notification`, `Clipboard`) and explicitly named `App` launch/switch/named-resize operations solely because the Gemini chat page is foreground, while keeping strict foreground protection on keyboard/mouse injection, protected target parameters and hub-window coordinates for keyboard/mouse and explicit-target `App` calls, and approval-window freeze.
- Return non-retryable block payloads (`status: "blocked"`, `retryable: false`, specific `blockDetail`, and `guidance`) for desktop guard denials (excluding disabled tools, which keep `status: "disabled"`) instead of the misleading `status: "disabled"`, and display the protected-window safety notice on control approval prompts.
- Align flat bridged tool `annotations.readOnlyHint` with the hub's effective read-only classification (including `readOnlyTools` allowlist entries) so Gemini Web can offer read-only auto-approval for allowlisted tools.

## [0.35.0] - 2026-12-29

### Added

- Configure a managed Windows desktop bridge with mandatory tool exclusions, separate observation and time-limited control approvals, and revocation in Authorization.
- Protect hub windows during approval, stop active desktop calls from a countdown or global shortcut, and limit screenshot size.
- Hide disabled tools from both bridge catalogs and reject direct calls before forwarding.

## [0.32.3] - 2026-12-28

### Added

- Bilingual sanitized showcase screenshots for **Skill Library** (`docs/images/skills-{en,zh}.png`) and **MCP Bridge** (`docs/images/mcp-bridge-{en,zh}.png`) embedded prominently in `README.md` and `README.zh-CN.md`.

### Changed

- Sharpened the project tagline and repository description to immediately highlight turning Google Gemini Web into a local-first AI agent harness with local repo tools, Agent Skills, and MCP bridging.

### Fixed

- Fixed cross-platform CI test determinism on English (`en-US`) Windows and Linux runners by pinning `systemLocale: "zh-CN"` in Chinese-assertion integration suites, awaiting `probeRuntimeEnvironment()` in fallback probe tests, and respecting `RG_AVAILABLE` in dual-engine glob/grep assertions.

## [0.32.2] - 2026-12-28

### Added

- Clean public repository export script (`scripts/export-public-repo.mjs`, `pnpm export:public`) stripping private governance directories, backups, and runtime state files while generating a single-commit clean Git repository with placeholder author metadata and a release checklist.
- Upgraded bilingual `README.md` / `README.zh-CN.md` with typical use cases, security mental model, Windows SmartScreen/SHA-256 verification notes, roadmap & known limitations, and sanitized English/Chinese desktop screenshots under `docs/images/`.
- Full English peer user guides (`docs/architecture.en.md`, `docs/setup-guide.en.md`, `docs/skills-and-mcp-bridge-guide.en.md`) and automated documentation link/parity tests (`tests/docs-links.test.ts`, `tests/export-public-repo.test.ts`).

### Changed

- Updated `CONTRIBUTING.md` for external open-source contributors, removing private governance script prerequisites and documenting standard CI/verification commands.
- Cleaned private governance references from public docs and Architecture Decision Records (`docs/architecture.md`, `docs/skills-and-mcp-bridge-guide.md`, `docs/adr/`, `GLOSSARY.md`).

## [0.32.1] - 2026-12-28

### Changed

- Unified sidebar footer control styling (language selector, density toggle, minimize to tray) and refined bilingual activity/replay summary localization.
- GitHub Actions CI workflow running static OSS readiness checks, frozen dependency installation, typecheck, Vitest test suite, and full build on Windows and Linux.
- Tag-triggered (`v*`) Windows release workflow verifying version alignment, packaging NSIS installer and portable executable, generating `SHA256SUMS.txt`, and publishing to GitHub Releases with SmartScreen verification and build-from-source instructions.
- Open-source community templates (Bug Report, Feature Request, Issue config, Pull Request template), Dependabot configuration, Contributor Covenant Code of Conduct, and GitHub Private Security Advisories reporting guidance.

## [0.32.0] - 2026-12-27

### Added

- Full bilingual (`zh-CN` / `en-US`) desktop UI support across all 9 navigation views, Skills Library, MCP Bridge management and Import Center, Authorization Center and Grants Panel, Activity Details, Learning & Guide (5 simulation scenarios, Approval Lab, Call Replay, Network Setup), Communication Guide pure mapper, Read-Only Activity Replay pure mapper, and Agent auto-setup prompt generator.
- Automated parity tests verifying English mode has zero untranslated Chinese strings across dictionaries, pure mappers, prompts, and interactive lessons while keeping permission/replay semantics identical.

## [0.31.7] - 2026-12-27

### Highlights

- Local-first OAuth 2.1 (PKCE S256 + RFC 7591 DCR) MCP Desktop Hub with Electron approval popups and Tailscale Funnel discovery for Google Gemini Web.
- 9 built-in workspace tools (`load_project_context`, `list_directory`, `read_file`, `glob`, `grep_search`, `git_info`, `write_file`, `edit_file`, `run_command`), local skills library (`list_skills`, `read_skill`), and resident MCP bridge gateway (`list_bridged_tools`, `call_bridged_tool` plus flattened bridged tools).
- Per-project and directory grant controls, prompt module management with Markdown section import, version history and desktop-approved drafts, context preview with conflict diagnostics, interactive communication guide, read-only activity replay, and loopback-only local management API/MCP.
- Static OSS readiness check (`pnpm check:oss`) enforcing sanitization, dependency version pinning, example config alignment, and version source-of-truth consistency.
