<div align="center">

# Agent Remote Dock

**Multi-kernel AI Agent remote dock** — securely extend local (**Windows PC**) or cloud (**Linux VPS**) sessions of **Claude Code**, **Antigravity CLI (`agy`)**, and **Muse Code (`muse`)** to **Mobile Web (PWA)**, **Feishu (Lark)**, and **Telegram**.

[![Release](https://img.shields.io/github/v/release/carroxaitech/agent-remote-dock?style=flat-square)](https://github.com/carroxaitech/agent-remote-dock/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux-lightgrey?style=flat-square)](#quick-start)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

> **Renamed in v3.0**: Formerly `carrox-dock`, now officially **Agent Remote Dock** (`carroxaitech/agent-remote-dock`). 100% backward compatible with 2.x binaries, configs, plugins, and auto-updates.

## Features

- **Multi-Kernel Adapter Architecture (v3.0)**: Unified `AgentAdapter` layer driving **Claude Code**, **Antigravity CLI (`agy`)**, and **Muse Code (`muse`)** concurrently on the same host. When running `agy` standalone in your terminal, the plugin stays completely silent via session-scoped environment gating.
- **End-to-End Encryption (E2EE)**: AES-256-GCM between mobile browsers and your host. The self-hosted Hub only relays ciphertext; the encryption key never leaves the pairing URL fragment.
- **Dual-End Real-Time Sync**: Operate from desktop/SSH terminal and mobile simultaneously. Permission approvals and interactive question cards (Claude Hook, `agy` & `muse` terminal-driven) work seamlessly across ends. *(Muse confirms via session logs; plan approval applies to kernels that support it.)*
- **Bidirectional File Transfer & Proactive `send_file`**: Mobile web supports 50 MiB chunked upload/download, multi-file ZIP export, and inline Markdown/code/image preview. Built-in `send_file` MCP tool automatically sends requested files back to the originating channel (Feishu / Telegram / Web).
- **Native Feishu (Lark) & Telegram Experience**: Direct connection from your host (long-connection / long-polling, no Hub required). Automatic noise reduction while working on desktop/web, last-2-Q&A history sync when switching sessions via `/list`, `/close` to end sessions directly, native Telegram command menu, and automatic 2×4 keypad cards for any interactive `/` terminal TUI.
- **Windows PC + Linux VPS**: Portable Windows packages (with optional bundled Windows Terminal Preview) and one-line Linux VPS installation with automatic non-root wrapper (`cdock`), `tmux` persistence (`tmux attach`), and `systemd` 24/7 daemon.

## Multi-Client Sync Preview

One Agent session synced in real time across Desktop CLI, Mobile PWA, Telegram, and Feishu — respond from any client and all others update instantly:

<p align="center">
  <strong>Desktop Terminal (CLI)</strong><br /><br />
  <img src="docs/screenshots/cli.png" alt="Desktop Terminal (CLI)" width="640" />
</p>

<table align="center">
  <tr>
    <th align="center">Mobile Browser (PWA)</th>
    <th align="center">Telegram</th>
    <th align="center">Feishu (Lark)</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/mobile-web.jpg" alt="Mobile Browser (PWA)" width="250" /></td>
    <td align="center"><img src="docs/screenshots/telegram.jpg" alt="Telegram" width="250" /></td>
    <td align="center"><img src="docs/screenshots/feishu.jpg" alt="Feishu (Lark)" width="250" /></td>
  </tr>
</table>

## Architecture

```text
Mobile Browser (PWA) ── E2EE WebSocket ──► Hub (Self-Hosted) ──► cdock Daemon
Feishu / Telegram    ────── Direct (WS / Long-Polling) ────────► cdock Daemon
                                                                      │
                                                               AgentAdapter
                                                  ┌───────────────────┼───────────────────┐
                                                  ▼                   ▼                   ▼
                                             Claude Code       Antigravity (agy)    Muse Code (muse)
```

Repository layout:

- `packages/shared`: Unified protocol (`AgentKind` / `AgentCapabilities` / blocks / decisions / files / terminal) and E2EE crypto
- `packages/hub`: Lightweight self-hosted relay (static PWA hosting, WebSocket relay, and authenticated allowlist update proxy)
- `packages/agent`: Cross-platform daemon, multi-agent adapters (`adapters/claude`, `adapters/agy`, `adapters/muse`), PTY session host, file service, IM channels, and dual-track updater
- `packages/web`: Mobile PWA (React + Vite)
- `deploy/`: `systemd` and Nginx deployment templates
- `tools/`: Packaging, verification, and product release scripts

## Quick Start

### Windows PC (x64)

Download from [Releases](https://github.com/carroxaitech/agent-remote-dock/releases/latest) (no GitHub login required):

- `agent-remote-dock-v*-win-x64.zip`: Standard package
- `agent-remote-dock-v*-win-x64-wt.zip`: Portable bundle with Windows Terminal Preview

1. Extract and double-click `start.bat` to initialize `config.json` (existing configs are never overwritten).
2. Use menu hotkeys: `h` to set Hub URL & device token, `a` to add workspaces, `q` to pair mobile browser via QR code, `m` to bind Feishu/Telegram, `u` to check for updates.
3. If multiple kernels are installed, select the kernel when opening a session in Mobile Web, or specify via CLI: `cdock open --cwd <dir> --agent muse`.

### Muse Code Notes

- Install Muse Code and sign in via the official CLI first. Managed sessions reuse your native login directory without copying credentials and clean up temporary hooks on exit. On Windows, the native binary is auto-detected from the official install directory (or override via `musePath`).
- Managed Muse sessions always pass `--yolo` (trusts workspace and disables approvals/sandbox) — use only on trusted directories and devices.
- Update your Hub Web static assets and refresh the PWA before enabling Muse. In Feishu/Telegram, use `/new muse` to start a Muse session, or reply to a session message with `/close` to end that specific session.
- Single-select, multi-select, and multi-question prompts can be answered via interactive cards (Web also supports notes and async custom input). Fall back to terminal or `/screen` if needed.

### Linux VPS (x64, 24/7 Headless / tmux)

Run the one-line installer on any Linux x64 VPS with Claude Code / Antigravity / Muse installed:

```bash
curl -fsSL https://raw.githubusercontent.com/carroxaitech/agent-remote-dock/main/install-linux.sh | bash
```

> The installer registers a global `/usr/local/bin/cdock` command:
> - When run as `root`, it creates/reuses a non-root user `cdock` (override with `CARROXDOCK_USER`) and installs a privilege-dropping wrapper to satisfy Linux Claude Code's non-root requirement.
> - When run as a regular user, it installs to `~/.local/bin/cdock` and configures symlinks or `PATH`.

## CLI Reference (Non-Interactive / Automation Ready)

All configuration and ops actions are exposed as standalone subcommands suitable for SSH, scripts, or MCP automation (tokens/secrets are never echoed to stdout):

| Category | Command Examples | Description |
| --- | --- | --- |
| Interactive Menu | `cdock` or `cdock menu` | Opens the interactive terminal menu |
| Workspaces | `cdock workdir list [--json]`<br>`cdock workdir add /path/to/dir [--create]`<br>`cdock workdir remove <path\|index>` | Manage favorite working directories (`--create` creates missing dirs) |
| Hub & Default Kernel | `cdock hub status [--json]`<br>`cdock hub set --url wss://your-hub/agent --token <DEVICE_TOKEN> --name MyHost`<br>`cdock hub set --default-agent agy`<br>`cdock hub set --launcher tmux --allow-any-dir false`<br>`cdock hub set --mirror https://ghfast.top/` (`--clear-mirror` to clear) | Configure Hub, default kernel (`claude` / `agy` / `muse`), launcher, and mirror; daemon hot-reloads within 3s |
| Feishu / Telegram | `cdock channel status [--json]`<br>`cdock channel set-feishu --app-id cli_xxx --app-secret <SECRET>`<br>`cdock channel set-telegram --token <BOT_TOKEN> [--proxy http://127.0.0.1:7890]`<br>`cdock channel bind-code [--json]`<br>`cdock channel disable <feishu\|telegram>`<br>`cdock channel unbind <feishu\|telegram>` | Save credentials and generate a one-time bind code (`/bind <code>`); use separate bots for multiple hosts |
| Mobile Pairing | `cdock pair` / `cdock pair --qr` / `cdock pair --rotate` | Print E2EE pairing link, render terminal QR code, or rotate keys |
| Session Control | `cdock open --cwd /path/to/dir [--agent claude\|agy\|muse] [--continue]`<br>`cdock sessions [--json]` | Launch/resume a session with a specific kernel; list active sessions (shows `tmux: cd-<shortId>` on Linux) |
| Daemon & Autostart | `cdock daemon` / `daemon stop` / `daemon restart`<br>`cdock autostart on\|off\|status` | Manage background daemon and Windows Startup / Linux `systemd` autostart |
| Updates & Diagnostics | `cdock update [--check] [--core] [--product] [--all] [--mirror <url>]`<br>`cdock doctor` / `cdock selftest` | Check/apply self-updates; diagnose kernels/Hub/channels; offline self-test |

## Self-Hosted Hub & Custom Products

- Self-hosted Hub deployment guide: [docs/DEPLOY_HUB.md](docs/DEPLOY_HUB.md)
- Building custom products on top of this core (e.g., `yy-claude` or standalone launchers): [docs/PRODUCT_GUIDE.md](docs/PRODUCT_GUIDE.md)

## Development & Build

```powershell
bun install
bun run typecheck
bun run build:web
bun tools/package/build-github-release.ts --repo carroxaitech/agent-remote-dock
```

## License

[MIT](LICENSE)
