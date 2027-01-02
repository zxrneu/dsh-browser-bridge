# DSH Browser Bridge (`dsh-browser-bridge`)

[![CI](https://github.com/zxrneu/dsh-browser-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/zxrneu/dsh-browser-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](./package.json)
[![Chrome MV3](https://img.shields.io/badge/Chrome%20Extension-MV3%20(116%2B)-4285F4.svg)](./extension/manifest.json)

English | [中文](README.zh.md)

Bridge authorized tabs in your **real local Chrome browser** — keeping your existing logged-in sessions, cookies, SSO, and corporate intranet access — to **local or remote/containerized DeepSeek Harness (DSH)** instances over an outbound WebSocket (`ws://` / `wss://`), with **zero runtime dependencies** and **zero build step**.

---

## Why DSH Browser Bridge?

Most browser MCP bridges assume your agent runs on `localhost` or launches a blank headless browser without your logins, 2FA sessions, or internal network access. `dsh-browser-bridge` is designed from day one for **both local standalone and remote/cloud agent deployments** with strict security boundaries:

| Capability | `dsh-browser-bridge` | Playwright MCP (`--extension`) | Browser MCP | `mcp-chrome` | Chrome DevTools MCP |
| --- | :---: | :---: | :---: | :---: | :---: |
| Uses your real local Chrome sessions & intranet | ✅ | ✅ | ✅ | ✅ | Partial (debug port) |
| **Remote / cloud container support (outbound `wss://`)** | ✅ | ❌ (`localhost`) | ❌ (`localhost`) | ❌ (Native Messaging) | ❌ (`localhost`) |
| **Dedicated Tab Group isolation + auto-detach** | ✅ (Blue `DSH` group) | ✅ | Partial | ❌ | ❌ |
| **Dual-layer guardrails (ext toggles + fail-closed approval)** | ✅ | ❌ | ❌ | ❌ | ❌ |
| **Cross-network `/workspace` ↔ webpage file transfer** | ✅ (≤100 MiB) | ❌ | ❌ | ❌ | ❌ |
| **Zero runtime dependencies & zero build step** | ✅ | ❌ | ❌ | ❌ | ❌ |
| Switchable Native tools + Playwright/DevTools CDP relay | ✅ | Playwright only | Native only | Native only | DevTools only |

---

## Architecture

```mermaid
flowchart LR
  subgraph Local["User's Local Chrome (MV3 Extension)"]
    Tabs["Authorized Tabs<br/>(Blue 'DSH' Tab Group only)"]
    GuardExt["Extension Guard<br/>• Hard toggles (eval/cookies/files OFF)<br/>• Blocked origins auto-detach"]
    Offscreen["Offscreen Document<br/>Outbound WS + HTTPS Transfer"]
    Tabs <-->|chrome.debugger CDP| GuardExt <--> Offscreen
  end

  subgraph Host["DeepSeek Harness (Local or Remote / Cloud Container)"]
    WS["Zero-Dep RFC 6455 WS Bridge<br/>Token Auth + Origin/CORS Guard"]
    GuardHost["Host Guardrail Engine<br/>Fail-closed ctx.approval.request()"]
    Native["Mode 1: Native Tools (default)<br/>24 Cordis Browser Tools"]
    Relay["Mode 2: Virtual CDP Relay<br/>127.0.0.1 → Playwright / DevTools / External"]
    FT["File Transfer & PDF/HAR Exports<br/>realpath sandbox + 60s single-use tickets"]
    WS <--> GuardHost
    GuardHost <--> Native
    GuardHost <--> Relay
    WS <--> FT
  end

  Offscreen <==>|"Outbound ws:// / wss://<br/>(works behind HTTPS proxies)"| WS
```

---

## Highlights

- **Zero-Build, Zero-Dependency Bundle**: Pure Node 20+ ESM host plugin (including a built-in RFC 6455 WebSocket server) + classic Web client module + deterministic pre-packaged MV3 Chrome extension (`assets/dsh-browser-bridge-extension.zip`, plus `npm run pack:store` for Chrome Web Store / Edge Add-ons submission; see [docs/chrome-web-store.md](./docs/chrome-web-store.md)).
- **Two Hot-Switchable Operating Modes**:
  - **Mode 1 (`native`, default)**: **24 native Cordis browser tools** covering tab management (`browser_tabs`, `browser_open_tab`, `browser_activate_tab`, `browser_close_tab`, `browser_navigate`), page understanding (`browser_snapshot` with `interactiveOnly`, CSS/Shadow-DOM subtree scoping, multi-frame iframe merging & password redaction; `browser_extract_text` Markdown/text extraction without `allowEval`), trusted interaction (Shadow DOM `>>>` piercing `browser_click`, `browser_type(clear)`, `browser_select_option`, `browser_press_key(modifiers)`, `browser_handle_dialog`, `browser_hover`, `browser_scroll`, conditional `browser_wait_for`), debugging & exports (`browser_screenshot`, `browser_console_logs`, filtered `browser_network_requests`, `browser_dom_inspect`, `browser_export` for PDF/HAR), file transfer (`browser_upload_file`, `browser_downloads`), and guarded high-risk tools (`browser_evaluate`, `browser_cookies`).
  - **Mode 2 (`cdp-relay`)**: Loopback virtual Browser-level CDP multiplexer (`127.0.0.1:<port>`) supporting `@playwright/mcp`, `chrome-devtools-mcp`, or `external` (exposes the loopback CDP endpoint in the UI for external scripts/agents), with transparent cross-network `DOM.setFileInputFiles` bridging.
- **Dedicated Tab Group Isolation + Zero-Friction Authorization**: Authorize/unauthorize tabs via right-click context menu or **`Alt+Shift+D`** shortcut. Dragging a tab out of the blue **`DSH`** group or navigating to a blocked origin immediately detaches the debugger.
- **Human-in-the-Loop Audit & Hard-Pause Kill Switch**: Real-time Agent action audit log synced between Chrome popup and DSH panel, plus one-click **Pause** that immediately detaches all debuggers (clearing Chrome's debugging banner) while preserving pairing & tab group and rejecting new calls with `BRIDGE_PAUSED`.
- **Multi-Profile DSH Connections**: Save and switch across multiple local/cloud DSH instances in the extension, each with its own independent `wsUrl`, token, security toggles, and domain blocklist.
- **Dual-Layer Security**:
  - **Extension hard toggles**: `allowEval`, `allowCookies`, and `allowFileTransfer` default to **OFF** per profile, plus configurable `blockedOriginPatterns` (`chrome://`, `file://`, `javascript:`, `data:` are always blocked).
  - **DSH approval cards**: Sensitive interactions, file uploads, JS eval, cookie reads, and unredacted HAR exports trigger `ctx.approval.request()` (**fail-closed** when unavailable, in both `native` and `cdp-relay` modes).
- **Bidirectional File Transfer & PDF/HAR Export**:
  - Workspace → local webpage (`<input type="file">`, Dropzone, paste, or `chrome.downloads` fallback) with strict `realpath` workspace containment and credential file blocking.
  - Local webpage HTTP / `blob:` download capture and PDF/HAR debug exports → `<workspace>/downloads/` (WSS chunking ≤4 MiB, 60s single-use HTTPS streaming ticket 4–100 MiB).
- **Built-in DSH Web UI Panel**: Integrated into the DSH **Plugins** page with one-click extension `.zip` download, 60s pairing, hard-pause toggle, full CDP provider switcher & copyable loopback endpoint, extension version mismatch warning, one-click connection diagnostics, live audit log, and token rotation/revocation.

---

## Installation (For DSH Community)

### Option 1: Install from DSH Web / Desktop UI (Recommended)

1. Open DeepSeek Harness (`dsh --profile web` or Desktop App).
2. Go to **Plugins** → **Add plugin**.
3. Paste the repository URL:
   ```
   https://github.com/zxrneu/dsh-browser-bridge
   ```
4. Confirm installation — the plugin enables automatically with no build step required.

### Option 2: Install via DSH CLI

```bash
# Install directly from GitHub into your web profile
dsh plugin --profile web add https://github.com/zxrneu/dsh-browser-bridge

# Start DSH Web
dsh --profile web
```

Or using GitHub shorthand:

```bash
dsh plugin --profile web add github:zxrneu/dsh-browser-bridge
```

### Option 3: Install from a Local Clone

```bash
git clone https://github.com/zxrneu/dsh-browser-bridge.git
dsh plugin --profile web add /absolute/path/to/dsh-browser-bridge
```

---

## Quick Start (1-Minute Setup)

1. **Install the Chrome Extension (Chrome 116+)**:
   - Open your DSH Web UI → **Plugins** → **Browser Bridge** panel.
   - Click **「1. 点击下载 Chrome 扩展压缩包 (.zip)」** (served from `/_browser_bridge/admin/extension.zip`), or download `dsh-browser-bridge-extension.zip` from [GitHub Releases](https://github.com/zxrneu/dsh-browser-bridge/releases).
   - Unzip `dsh-browser-bridge-extension.zip`.
   - Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the unzipped `dsh-browser-bridge-extension/` folder.
   - *(Developers with this repo cloned can load `extension/` directly.)*

2. **Pair with DSH**:
   - In the DSH **Browser Bridge** panel, click **开启一键配对 (60s)** (or **复制配对码**).
   - Click the **DSH Browser Bridge** icon in Chrome's toolbar → **从当前 DSH 页面一键配对** (or paste the pairing code).

3. **Authorize Tabs**:
   - Navigate to any website you want the Agent to assist with, click the extension icon, and click **加入当前页** to place it in the blue **`DSH`** tab group.
   - Ask your DSH Agent to inspect, click, debug console/network logs, take screenshots, or interact with that tab!

---

## Optional: Using `cdp-relay` Mode (Playwright MCP / Chrome DevTools MCP)

`native` mode works out of the box with zero extra packages. If you switch to `cdp-relay` mode in the UI or `cordis.patch.yml`, make sure the corresponding MCP package is installed in your Node/DSH environment:

```bash
# For Playwright MCP (default cdpProvider)
npm install -g @playwright/mcp

# Or for Chrome DevTools MCP
npm install -g chrome-devtools-mcp
```

---

## Configuration

Default plugin configuration in [`cordis.patch.yml`](./cordis.patch.yml):

```yaml
- insert:
    - id: browser-bridge
      name: dsh-browser-bridge
      config:
        mode: native
```

Supported `config` fields:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | `'native' \| 'cdp-relay'` | `'native'` | Active browser tool mode (also hot-switchable from Web UI). |
| `cdpProvider` | `'playwright-mcp' \| 'chrome-devtools-mcp' \| 'external'` | `'playwright-mcp'` | Upstream MCP server mounted when `mode: 'cdp-relay'`. |
| `approvalPolicy` | `'ask' \| 'strict' \| 'off'` | `'ask'` | Approval guardrail policy for medium/high-risk browser operations. |
| `maxFileBytes` | `number` | `52428800` (50 MiB) | Maximum file transfer size (hard cap 100 MiB). |
| `toolTimeoutMs` | `number` | `30000` | Default per-RPC timeout in milliseconds. |
| `stateDir` | `string` | `$DSH_HOME/browser-bridge` | Directory for persistent `auth.json` token storage (mode `0600`). |
| `workspaceRoot` | `string` | Active DSH working directory | Root directory for workspace file upload containment and `downloads/`. |
| `wsPath` | `string` | `'/_browser_bridge/ws'` | Outbound WebSocket upgrade path on DSH WebServer. |
| `transferPathPrefix` | `string` | `'/_browser_bridge/transfer/'` | Single-use HTTPS streaming transfer route prefix. |

**Reverse Proxy / Remote URL**: If you host DSH behind a custom public URL or reverse proxy, `x-forwarded-proto` / `x-forwarded-host` headers are respected automatically, or you can explicitly set `DSH_BROWSER_BRIDGE_PUBLIC_URL=https://dsh.example.com/`.

---

## Repository Structure

```text
dsh-browser-bridge/
├── package.json                  # DSH bundle manifest (dsh.bundle + dsh.client)
├── cordis.patch.yml              # Cordis plugin composition entry
├── icon.svg                      # Plugin icon for DSH Plugins UI
├── locale/                       # Localized plugin metadata (en.json, zh.json)
├── lib/                          # Zero-dependency Host plugin & Web client UI
│   ├── index.js                  # Cordis Host entrypoint & admin routes
│   ├── client.js                 # DSH Web UI panel (plugins.item slot)
│   ├── ws-bridge.js              # Outbound WS manager & Console/Network buffers
│   ├── native-tools.js           # 19 native Cordis browser tools
│   ├── cdp-relay.js              # Virtual Browser-level CDP server (Mode 2)
│   ├── ax-snapshot.js            # Accessibility tree snapshot + @eN refs + redaction
│   ├── file-transfer.js          # Bidirectional chunked & HTTPS ticket transfer
│   ├── guard.js                  # Dual-layer security guardrail engine
│   ├── token-store.js            # Persistent revocable pairing tokens (0600)
│   ├── rfc6455.js                # Zero-dependency RFC 6455 WebSocket server
│   └── protocol.js               # Synced shared protocol module
├── assets/
│   └── dsh-browser-bridge-extension.zip  # Deterministic ZIP for 1-click UI download
├── extension/                    # Manifest V3 Chrome extension source (zero-build)
├── packages/protocol/            # Canonical shared wire protocol & security classifiers
├── scripts/
│   ├── sync-shared.mjs           # Syncs protocol into lib/ & extension/shared/
│   └── pack-extension.mjs        # Deterministic zero-dependency ZIP packer
└── tests/                        # Unit, integration, security regression & QA tests
```

## Development & Testing

Requires Node.js 20+:

```bash
# Sync canonical protocol to lib/ and extension/shared/
npm run sync

# Repack assets/dsh-browser-bridge-extension.zip after editing extension/
npm run pack:extension

# Run all checks (protocol parity + ZIP parity + full test suite)
npm run check
```

## License

[MIT](./LICENSE)
