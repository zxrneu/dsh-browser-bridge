# DSH Browser Bridge (`dsh-browser-bridge`)

English | [中文](README.zh.md)

Bridge authorized tabs in your **real local Chrome browser** — keeping your existing logged-in sessions, cookies, and intranet access — to **DeepSeek Harness (DSH)** over an outbound WebSocket (`ws://` / `wss://`), with **zero runtime dependencies** and **zero build step**.

Works with both **local standalone `dsh --profile web` / Desktop** and **remote / cloud DSH instances** (including behind HTTPS reverse proxies or multi-tenant gateways).

## Highlights

- **Zero-Build, Zero-Dependency Bundle**: Pure Node ESM host plugin + classic Web client module + pre-packaged MV3 Chrome extension (`assets/dsh-browser-bridge-extension.zip`). Installs cleanly in DSH without running any build scripts.
- **Two Switchable Operating Modes**:
  - **Mode 1 (`native`, default)**: 16 native Cordis browser tools (`browser_tabs`, `browser_open_tab`, `browser_close_tab`, `browser_navigate`, `browser_snapshot` with `@eN` refs & password redaction, `browser_click`, `browser_type`, `browser_press_key`, `browser_hover`, `browser_scroll`, `browser_wait_for`, `browser_screenshot`, `browser_console_logs`, `browser_network_requests`, `browser_dom_inspect`, `browser_upload_file`, `browser_downloads`, plus guarded `browser_evaluate` and `browser_cookies`).
  - **Mode 2 (`cdp-relay`)**: Loopback virtual Browser-level CDP multiplexer (`127.0.0.1:<port>`) mounting `@playwright/mcp` or `chrome-devtools-mcp` on demand, with transparent cross-network `DOM.setFileInputFiles` bridging.
- **Dedicated Tab Group Isolation**: Only tabs explicitly placed in the blue **`DSH`** Chrome Tab Group are visible or controllable by the Agent. Dragging a tab out of the group immediately detaches the debugger.
- **Dual-Layer Security**:
  - **Extension hard toggles**: `allowEval`, `allowCookies`, and `allowFileTransfer` default to **OFF**, plus configurable `blockedOriginPatterns` (`chrome://`, `file://`, `javascript:`, `data:` are always blocked).
  - **DSH approval cards**: Sensitive interactions, file uploads, JS eval, and cookie access trigger `ctx.approval.request()` (fail-closed when unavailable).
- **Bidirectional File Transfer**:
  - Workspace → local webpage (`<input type="file">`, Dropzone, paste, or `chrome.downloads` fallback) with strict `realpath` workspace containment and credential file blocking (`.env`, `.ssh`, private keys).
  - Local webpage HTTP / `blob:` download capture → `<workspace>/downloads/` (WSS chunking ≤4 MiB, 60s single-use HTTPS streaming ticket 4–100 MiB).
- **Built-in DSH Web UI Panel**: Appears in the DSH **Plugins** page with one-click Chrome extension `.zip` download, 60-second one-click pairing, mode switcher, authorized tab list, and token rotation/revocation.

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
│   ├── native-tools.js           # 16 native Cordis browser tools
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
└── tests/                        # Unit, integration, QA adversarial & contract tests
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
