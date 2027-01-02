# Chrome Web Store & Edge Add-ons Submission Guide

This document contains the compliance package for publishing the **DSH Browser Bridge** Manifest V3 extension (`extension/`) to the **Chrome Web Store** and **Microsoft Edge Add-ons**.

## 1. Building the Store Upload Archive

Unlike the local sideload archive (`assets/dsh-browser-bridge-extension.zip`, which wraps files in a `dsh-browser-bridge-extension/` folder for convenient local unzipping), Chrome Web Store and Edge Add-ons require `manifest.json` to reside at the **root** of the uploaded `.zip`:

```bash
npm run sync
npm run pack:store
```

This generates `assets/dsh-browser-bridge-store.zip` deterministically with zero external dependencies and excludes all `tests/` and `scripts/` directories.

---

## 2. Single-Purpose Description

> Bridge user-authorized tabs inside a dedicated blue **DSH** Chrome tab group to the user's own local or self-hosted DeepSeek Harness (DSH) AI workspace over an explicit, token-authenticated WebSocket connection.

---

## 3. Permission Justifications

Every permission declared in `extension/manifest.json` is strictly minimal and required for the core bridging workflow:

| Permission | Justification |
| --- | --- |
| `activeTab` | Allows one-click pairing from the currently active DSH Web tab and one-click/shortcut authorization of the active tab into the blue `DSH` tab group without requesting broad `<all_urls>` host permissions. |
| `alarms` | Runs a 1-minute MV3 watchdog alarm to restore the Offscreen WebSocket transport when Chrome suspends the Service Worker while the user has explicitly connected. |
| `contextMenus` | Provides right-click context menu items ("Join/Leave DSH tab group" and "Pause/Resume DSH Bridge") for quick tab authorization and emergency pause. |
| `debugger` | Attaches Chrome DevTools Protocol (`chrome.debugger`, CDP 1.3) **exclusively** to tabs explicitly placed in the user's blue `DSH` tab group for accessibility snapshots, trusted input, screenshots, PDF/HAR debugging exports, and console/network inspection. Immediately detaches if a tab leaves the group, visits a blocked origin, or the user clicks Pause. |
| `downloads` | Provides optional fallback local download saving (`Downloads/dsh-uploads/`) when a webpage does not expose a standard `<input type="file">` or dropzone during user-approved file transfer. |
| `offscreen` | Hosts the MV3 Offscreen Document (`offscreen/offscreen.html`) required to maintain a persistent outbound WebSocket connection and streaming HTTPS file transfers when the Service Worker goes idle. |
| `scripting` | Used strictly on user click ("One-click pair from active DSH tab") to read and immediately consume the 60-second ephemeral `data-dsh-browser-bridge-pair` attribute on the user's active DSH tab. Never injects persistent content scripts or executes arbitrary remote code. |
| `storage` | Persists user-configured DSH connection profiles (`wsUrl`, pairing token, per-profile security toggles, and domain blocklists) in `chrome.storage.local` and ephemeral connection/pause/audit state in `chrome.storage.session`. |
| `tabGroups` | Creates and queries the dedicated blue `DSH` tab group used as the hard isolation boundary so personal tabs outside the group are never visible or accessible. |
| `tabs` | Lists tabs inside the `DSH` group, opens/activates/closes authorized tabs on request, and watches `tabs.onUpdated` / `tabs.onRemoved` to immediately detach the debugger when a tab leaves the group or navigates to a blocked domain. |

No `<all_urls>` host permissions or remote code loading (`eval`, remote `<script>`) are used. All HTML/JS strictly complies with MV3 Content Security Policy.

---

## 4. Privacy Policy

**Effective Date:** 2026-01-01  
**Project:** DSH Browser Bridge (`dsh-browser-bridge`, MIT License)

1. **Zero Telemetry or Third-Party Collection**: DSH Browser Bridge does not collect, sell, share, or transmit analytics, crash reports, browsing history, or personal data to the extension author or any third-party servers.
2. **User-Controlled Direct Endpoint Only**: Network communication occurs **exclusively** between your browser and the DSH server WebSocket URL (`ws://` or `wss://`) that you explicitly pair with.
3. **Explicit Tab Isolation**: Only tabs you manually place into the blue **DSH** tab group (or ask your DSH agent to open inside that group) are visible to your paired DSH instance. Tabs outside the `DSH` group are completely invisible.
4. **Fail-Closed Sensitive Capabilities**: Arbitrary JavaScript execution (`allowEval`), cookie reading (`allowCookies`), and bidirectional file transfer (`allowFileTransfer`) are **disabled by default**. Password input values are redacted from accessibility snapshots and text extraction, and `Authorization` / `Cookie` / `Set-Cookie` headers are redacted from network inspection and HAR exports by default.
5. **Local Credential Storage**: Pairing tokens and per-profile settings are stored locally in Chrome's `chrome.storage.local`. You can rotate or revoke tokens at any time from the DSH Web panel or delete profiles from the extension popup.

---

## 5. Reviewer Verification Steps

1. Start a local DSH instance with `dsh-browser-bridge` installed (or run the included Node.js test harness `npm run check`).
2. Open the extension popup, click **Pair** using a pairing code (`dsh-bridge-pair:...`) or manual `ws://127.0.0.1:<port>/_browser_bridge/ws` + token.
3. Open `https://example.com` and press `Alt+Shift+D` (or click **Join current tab** in the popup / right-click context menu). Verify the tab enters the blue **DSH** tab group.
4. Verify tabs outside the `DSH` group do not appear in the managed tab list.
5. Click **Pause** in the popup header and verify the Chrome debugging banner detaches immediately and remote requests fail with `BRIDGE_PAUSED`.
