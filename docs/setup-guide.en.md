---
title: Network & Setup Guide
created: 2026-12-28
updated: 2026-12-28
type: reference
tags: [setup, network, tailscale, onboarding, en]
tier: 2
status: active
sources: [internal]
confidence: high
module: meta
lifecycle: current
---

# Network & Setup Guide

**English** | [简体中文](setup-guide.md)

## Why Public HTTPS Is Required

Google Gemini Web (`gemini.google.com`) parses and invokes Custom App MCP tools from **Google Cloud**, rather than directly from your local browser:

1. **Loopback and LAN addresses are unreachable**: `http://127.0.0.1:48800/mcp` or private LAN IPs cannot be reached by Google Cloud servers.
2. **A trusted TLS certificate is required**: Self-signed certificates are rejected. Use a publicly trusted certificate issued by Tailscale Funnel (Let's Encrypt), Cloudflare Tunnel, Caddy, or Nginx.
3. **Per-call timeout budget**: Gemini Web enforces roughly a **20-second** client timeout per MCP tool call. The default desktop approval popup countdown is therefore set to **15 seconds** (configurable in **Security & Permissions**).

## Option 1: One-Shot Auto-Setup via Local AI Agent (Recommended)

Both **Connection Hub** and **Learning & Guide → Network Setup** include a dynamic prompt generator populated with your current loopback port and Tailscale diagnostics. Click **Copy agent setup prompt** and paste it into any local coding agent (Claude Code, Codex, Antigravity, Cursor, OpenCode, etc.) to diagnose prerequisites, guide you through Tailscale dashboard switches, enable Funnel/Tunnel, and run an end-to-end `/health` check.

In a headless environment, copy the generic template below (assuming default loopback port `48800`):

```text
Act as my local network & deployment assistant to expose my local Gemini Web MCP service (http://127.0.0.1:48800) over a trusted public HTTPS URL and return the final MCP URL for Google Gemini Web.
Safety rules:
1. Never bind the server to non-loopback addresses.
2. Only use `tailscale funnel --bg --https=443 http://127.0.0.1:48800` and `tailscale funnel status` — NEVER run `tailscale funnel reset`.
3. Pause with direct console links and copyable snippets whenever browser sign-in or dashboard toggles are required.

Steps:
1. Verify http://127.0.0.1:48800/health returns `"service": "gemini-web-mcp"`.
2. Check `tailscale status --self --json` (CLI installed, node online, MagicDNS, HTTPS Certificates, ACL `nodeAttrs` includes `"funnel"`). Give me direct Tailscale Admin Console links and the ACL JSON snippet if anything is missing; once ready, turn on Funnel 443 (or configure Cloudflare Tunnel / Caddy to http://127.0.0.1:48800 if I prefer not to use Tailscale).
3. Poll https://<public-domain>/health until HTTP 200 (retry up to 3 times every 15-30s for initial certificate issuance), then deliver the final `https://<public-domain>/mcp` URL.
```

## Comparing Public Entry Options

| Option | Requirements | Best For | Advantages |
|---|---|---|---|
| **Option A: Tailscale Funnel (Recommended)** | Outbound internet access and a free Tailscale account | Personal desktops and laptops without a public IP or VPS | Automatic `*.ts.net` domain and TLS certificate, built-in desktop diagnostics and one-click toggle |
| **Option B: Custom HTTPS Reverse Proxy** | Your own domain, Cloudflare Tunnel, or reverse proxy server | Existing proxy infrastructure or networks that restrict Tailscale | Full control over domain and TLS; switch **Domain source** to **Custom domain** in **Connection Hub** |

## Option A: Complete Tailscale Funnel Setup

1. **Install and sign in to Tailscale**: Download from `https://tailscale.com/download`, install the client, and sign in so the tray icon shows connected.
2. **Enable MagicDNS and HTTPS Certificates**: Open **DNS** in the Tailscale Admin Console (`https://login.tailscale.com/admin/dns`) and enable both **MagicDNS** and **HTTPS Certificates**.
3. **Allow Funnel in Access Controls**: Open **Access Controls** (`https://login.tailscale.com/admin/acls`) and include the `funnel` attribute under `nodeAttrs` (merge with existing `nodeAttrs` if present):

```json
{
  "nodeAttrs": [
    {
      "target": ["autogroup:member"],
      "attr": ["funnel"]
    }
  ]
}
```

4. **Enable Funnel 443 and self-check**: Open **Connection Hub** or **Learning & Guide → Network Setup**, then click **Re-detect domain** → **Turn on Funnel (443)** → **Public connectivity self-check** until it reports **Public reachable**.

> Safety note: The desktop hub only invokes `tailscale funnel --bg --https=443 http://127.0.0.1:<port>` and `tailscale funnel --https=443 off`. It never runs `tailscale funnel reset`, leaving any other port mappings on your machine untouched.

## Option B: Cloudflare Tunnel / Caddy Examples

If you do not use Tailscale, forward any trusted public HTTPS endpoint to `http://127.0.0.1:48800` (match `port` in `config.json` if customized):

### Cloudflare Tunnel (Quick Test)

```bash
cloudflared tunnel --url http://127.0.0.1:48800
```

For daily use, configure a fixed-domain Named Tunnel and enter `https://your-domain.example.com` under **Connection Hub → Network diagnostics & domain source → Custom domain**.

### Caddy (Own Server or Direct Port 443 Host)

```caddyfile
your-domain.example.com {
  reverse_proxy 127.0.0.1:48800
}
```

## Completing OAuth 2.1 Pairing in Gemini Web

Gemini Web connects to custom apps over a remote MCP URL — **no plugin archive upload or browser extension is needed**:

1. Confirm **Connection Hub** displays a public `https://.../mcp` URL (not `127.0.0.1`), and sign in with a personal Google Account that has **Gemini Apps Activity** enabled.
2. In `gemini.google.com`, open **Settings → Connected Apps → Custom apps → Add a custom app** (direct link: `https://gemini.google.com/customize/connectors`) and paste the public MCP URL.
3. In the desktop hub, click **Open pairing window** to generate an 8-character single-use pairing code (valid for 2 minutes by default; adjustable in **Security & Permissions**).
4. Submit the pairing code on the local OAuth authorization page in your browser to finish OAuth 2.1 (PKCE S256) binding. Access tokens renew automatically afterwards; you do not need to re-pair for normal usage.

> **Three distinct confirmation surfaces**:
> - **Local Pairing Page** (served by this hub): establishes the OAuth connection identity only; never approves file or command access.
> - **Gemini Web Prompt** (managed by Google): cloud-side connector or tool confirmation; unobservable by this desktop app and does not replace local approval.
> - **Desktop Popup** (managed by this desktop app): decides whether a single tool call may read, write, run a command, or call a bridged MCP tool on your machine.

### Automatic Connector Icon & Metadata Discovery

The server exposes standard connector metadata without authentication so Gemini Web displays the app icon and description automatically:

- **MCP `initialize` metadata**: `serverInfo` includes `title`, `description`, and an `icons` array pointing to `https://<public-domain>/icon.png`.
- **Public icon endpoints**: `GET /icon.png` (512×512 PNG), `GET /apple-touch-icon.png`, and `GET /favicon.ico` (16/32/48 multi-size ICO); the OAuth page also declares `<link rel="icon">`.
- **Discovery metadata**: `/.well-known/oauth-authorization-server` publishes `logo_uri`, alongside `/.well-known/mcp/server-card.json`.

> If you paired an older version before icon metadata was added and Gemini Web shows a fallback or broken icon, remove and re-add the custom app in Gemini Web to refresh Google's cached connector metadata.

## Troubleshooting Network & Setup Issues

| Symptom | Common Cause | Resolution |
|---|---|---|
| Self-check reports a timeout or TLS error right after enabling Funnel | Initial Let's Encrypt certificate provisioning via Tailscale | Wait 30–60 seconds and click **Public connectivity self-check** again |
| Self-check reports DNS failure or hangs | A system-wide proxy intercepts `*.ts.net` traffic | Add `*.ts.net` and Tailscale traffic to your proxy bypass / direct rules |
| Diagnostics show **HTTPS/Funnel pending** | HTTPS Certificates disabled in Tailscale DNS or `funnel` missing from ACL | Enable both in Tailscale Admin Console → **DNS** and **Access Controls** |
| Gemini Web frequently times out on tool calls | Desktop approval popup waited past ~20 seconds, or frequent read prompts | Respond promptly to popups; set trusted read-only repos to **Auto-read** on the **Projects** page |
| Public endpoint returns `service_paused` (`503`) | **Pause public access** kill switch is enabled | Click **Resume public access** in **Connection Hub** or the system tray menu |

## Related Documentation

- [README](../README.md)
- [Architecture & Module Design](architecture.en.md)
- [Skills & MCP Bridge Guide](skills-and-mcp-bridge-guide.en.md)
- [Security Policy](../SECURITY.md)
