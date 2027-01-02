# DSH Browser Bridge (`dsh-browser-bridge`)

[![CI](https://github.com/zxrneu/dsh-browser-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/zxrneu/dsh-browser-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](./package.json)
[![Chrome MV3](https://img.shields.io/badge/Chrome%20Extension-MV3%20(116%2B)-4285F4.svg)](./extension/manifest.json)

[English](README.md) | 中文

将你**本机真实 Chrome 浏览器**中已授权的标签页（完整保留现有登录态、Cookie、企业 SSO 与公司内网访问权限）通过出站 WebSocket（`ws://` / `wss://`）安全桥接到**本地或远端/云容器部署的 DeepSeek Harness (DSH)**。**零运行时依赖、零构建步骤**，开箱即用。

---

## 为什么选择 DSH Browser Bridge？

绝大多数浏览器 MCP 桥接方案只支持 `localhost` 本机直连，或者新启一个空白无头浏览器（丢失登录态、过不了验证码、进不去内网）。`dsh-browser-bridge` 从设计之初就面向**本地单机 + 远端/云端容器**双场景，并提供细粒度安全隔离：

| 核心能力 | `dsh-browser-bridge` | Playwright MCP (`--extension`) | Browser MCP | `mcp-chrome` | Chrome DevTools MCP |
| --- | :---: | :---: | :---: | :---: | :---: |
| 复用本机真实 Chrome 登录态与公司内网 | ✅ | ✅ | ✅ | ✅ | 部分（需调试端口） |
| **远端 / 云容器部署（出站 `wss://` 穿透反代）** | ✅ | ❌（仅本机） | ❌（仅本机） | ❌（Native Messaging） | ❌（仅本机） |
| **专属标签组强隔离 + 拖出/黑名单秒断** | ✅（蓝色 `DSH` 组） | ✅ | 部分 | ❌ | ❌ |
| **双层护栏（扩展端硬开关 + 宿主审批 fail-closed）** | ✅ | ❌ | ❌ | ❌ | ❌ |
| **跨网络工作区 ↔ 网页双向文件互通** | ✅（最高 100 MiB） | ❌ | ❌ | ❌ | ❌ |
| **零外部依赖 & 零构建步骤** | ✅ | ❌ | ❌ | ❌ | ❌ |
| 原生工具 + Playwright / DevTools CDP 热切换 | ✅ | 仅 Playwright | 仅原生 | 仅原生 | 仅 DevTools |

---

## 架构总览

```mermaid
flowchart LR
  subgraph Local["本机真实 Chrome（MV3 扩展）"]
    Tabs["已授权标签页<br/>（仅蓝色 DSH 标签组内）"]
    GuardExt["扩展端硬拦截<br/>• eval / cookies / 文件传输默认关闭<br/>• 拖出标签组或命中黑名单立即 detach"]
    Offscreen["Offscreen Document<br/>出站 WS 保活 + HTTPS 文件传输"]
    Tabs <-->|chrome.debugger CDP| GuardExt <--> Offscreen
  end

  subgraph Host["DeepSeek Harness（本地单机或远端云容器）"]
    WS["零依赖 RFC 6455 WS 服务<br/>Token 鉴权 + Origin / CORS 校验"]
    GuardHost["宿主双层护栏引擎<br/>高危操作 fail-closed 审批卡片"]
    Native["Mode 1：原生工具（默认）<br/>24 个内置 Cordis 浏览器工具"]
    Relay["Mode 2：虚拟 CDP Relay<br/>127.0.0.1 → Playwright / DevTools / External"]
    FT["双向文件传输与 PDF/HAR 导出<br/>realpath 沙箱 + 60s 一次性票据"]
    WS <--> GuardHost
    GuardHost <--> Native
    GuardHost <--> Relay
    WS <--> FT
  end

  Offscreen <==>|"出站 ws:// / wss://<br/>（兼容 HTTPS 反代与多租户子路径）"| WS
```

---

## 核心特性

- **零构建、零外部依赖**：纯 Node 20+ ESM Host 插件（内置标准 RFC 6455 WebSocket 服务端）+ 经典 Web 客户端模块 + 确定性预打包的 Chrome MV3 扩展（`assets/dsh-browser-bridge-extension.zip`；另提供 `npm run pack:store` 生成 Chrome Web Store 上架包，合规指南见 [docs/chrome-web-store.md](./docs/chrome-web-store.md)）。
- **双模式热切换**：
  - **Mode 1（`native`，默认）**：**24 个原生 Cordis 浏览器工具**，覆盖标签页管理（`browser_tabs`、`browser_open_tab`、`browser_activate_tab`、`browser_close_tab`、`browser_navigate`）、页面感知与安全提取（支持仅交互过滤/子树/iframe 合并与密码脱敏的 `browser_snapshot`、无需 `allowEval` 的 `browser_extract_text`）、真实可信交互（支持 Shadow DOM `>>>` 穿透的 `browser_click`、`browser_type(clear)`、`browser_select_option`、`browser_press_key(modifiers)`、`browser_handle_dialog`、`browser_hover`、`browser_scroll`、支持条件等待的 `browser_wait_for`）、调试与归档（`browser_screenshot`、`browser_console_logs`、可过滤 `browser_network_requests`、`browser_dom_inspect`、PDF/HAR 导出 `browser_export`）、文件互通（`browser_upload_file`、`browser_downloads`）及受控高危能力（`browser_evaluate`、`browser_cookies`）。
  - **Mode 2（`cdp-relay`）**：本地回环虚拟 Browser 级 CDP 服务（`127.0.0.1:<port>`），支持在 Web UI 自由切换 `@playwright/mcp`、`chrome-devtools-mcp` 或 `external`（暴露本地端点供外部脚本/Agent 复用），并透明桥接跨网络的 `DOM.setFileInputFiles` 文件上传。
- **蓝色 `DSH` 标签组强隔离 + 零摩擦授权**：支持右键菜单「加入 / 移出 DSH 托管标签组」与全局快捷键 **`Alt+Shift+D`** 一键切换；将标签页拖出该组或跳转到黑名单域名会立即断开 debugger。
- **人机协作、硬急停与实时审计**：扩展 Popup 与 DSH 面板同步展示**近期 Agent 操作审计流**，并提供**一键暂停（Kill Switch）**——立即卸载全部标签页调试器（Chrome 黄色调试横幅秒消失）并冻结新调用（返回 `BRIDGE_PAUSED`），同时保留配对与标签组，恢复后无缝续接。
- **多 DSH 实例 Profile 独立隔离**：Chrome 扩展支持保存多个本地/云端 DSH 连接 Profile，每个 Profile 拥有独立的连接地址、Token、安全开关与域名黑名单；切换时自动断开旧连接并卸载调试器。
- **双层安全护栏**：
  - **扩展端硬开关**：`allowEval`、`allowCookies`、`allowFileTransfer` 默认全部关闭，支持按 Profile 配置 `blockedOriginPatterns` 黑名单，且永久禁止访问 `chrome://`、`file://`、`javascript:`、`data:` 等特权协议。
  - **DSH 审批卡片**：敏感操作、文件上传、JS 执行、Cookie 读取及含敏感请求头的 HAR 导出均触发 `ctx.approval.request()`（`native` 与 `cdp-relay` 双模式下审批通道不可用时均严格 fail-closed 拒绝）。
- **双向安全文件传输与 PDF/HAR 导出**：
  - 工作区 → 本地网页（支持 `<input type="file">`、拖拽 Dropzone、粘贴与 `chrome.downloads` 兜底），严格校验 `realpath` 工作区边界并屏蔽 `.env*` / `.ssh` / `.aws` / `*.pem` / `*.key` 等敏感凭证文件。
  - 本地网页 HTTP / `blob:` 下载捕获及 PDF/HAR 调试导出 → `<workspace>/downloads/`（≤4 MiB 走 WSS 分片，4–100 MiB 走 60 秒一次性 HTTPS 流式传输票据）。
- **内置 DSH Web 控制面板**：直接集成在 DSH **插件（Plugins）** 页面中，支持一键下载扩展、60 秒一键配对、硬急停暂停、完整模式/CDP Provider 切换与本地端点复制、扩展版本升级检测、一键连接自检、操作审计流以及 Token 轮换/吊销。

---

## 安装指南（DSH 社区通用）

### 方式一：通过 DSH Web / Desktop 界面安装（推荐）

1. 打开 DeepSeek Harness（`dsh --profile web` 或桌面端）。
2. 进入左侧 **Plugins（插件）** → 点击 **Add plugin（添加插件）**。
3. 粘贴本仓库地址：
   ```
   https://github.com/zxrneu/dsh-browser-bridge
   ```
4. 确认安装即可自动启用（免构建、免审批构建脚本）。

### 方式二：通过 DSH CLI 安装

```bash
# 直接从 GitHub 安装到 web profile
dsh plugin --profile web add https://github.com/zxrneu/dsh-browser-bridge

# 启动 DSH Web
dsh --profile web
```

也可以使用 GitHub 简写：

```bash
dsh plugin --profile web add github:zxrneu/dsh-browser-bridge
```

### 方式三：本地克隆安装

```bash
git clone https://github.com/zxrneu/dsh-browser-bridge.git
dsh plugin --profile web add /你的绝对路径/dsh-browser-bridge
```

---

## 1 分钟快速上手

1. **安装 Chrome 扩展（需 Chrome 116+）**：
   - 打开 DSH Web 界面 → **Plugins（插件）** → 找到 **Browser Bridge** 面板。
   - 点击 **「1. 点击下载 Chrome 扩展压缩包 (.zip)」**（或从 [GitHub Releases](https://github.com/zxrneu/dsh-browser-bridge/releases) 下载 `dsh-browser-bridge-extension.zip`）。
   - 双击解压得到 `dsh-browser-bridge-extension` 文件夹。
   - 在 Chrome 地址栏打开 `chrome://extensions`，打开右上角 **开发者模式**，点击 **加载已解压的扩展程序**，选中刚解压出来的文件夹即可。
   - *（已克隆源码的开发者也可以直接加载仓库内的 `extension/` 目录。）*

2. **与 DSH 配对连接**：
   - 在 DSH 的 **Browser Bridge** 面板点击 **开启一键配对 (60s)**（或点击 **复制配对码**）。
   - 点击 Chrome 右上角 **DSH Browser Bridge** 图标 → 点击 **从当前 DSH 页面一键配对**（或粘贴配对码）。

3. **授权标签页给 Agent**：
   - 打开你需要 Agent 协助的网页，点击扩展图标 → **加入当前页**，将该标签页加入蓝色 **`DSH`** 标签组。
   - 回到 DSH 对话框，直接让 Agent 帮你查看页面、点击操作、截图或排查 Console / Network 报错！

---

## 可选：使用 `cdp-relay` 模式（Playwright MCP / Chrome DevTools MCP）

默认 `native` 模式无需安装任何额外依赖。如果你想切换到 `cdp-relay` 模式，请在运行 DSH 的环境中安装对应的 MCP 包：

```bash
# Playwright MCP（默认 cdpProvider）
npm install -g @playwright/mcp

# 或 Chrome DevTools MCP
npm install -g chrome-devtools-mcp
```

---

## 配置项

默认配置见 [`cordis.patch.yml`](./cordis.patch.yml)：

```yaml
- insert:
    - id: browser-bridge
      name: dsh-browser-bridge
      config:
        mode: native
```

常用配置字段：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `mode` | `'native' \| 'cdp-relay'` | `'native'` | 浏览器控制模式（也可在 Web UI 面板中热切换）。 |
| `cdpProvider` | `'playwright-mcp' \| 'chrome-devtools-mcp' \| 'external'` | `'playwright-mcp'` | `cdp-relay` 模式下自动挂载的 MCP 实现。 |
| `approvalPolicy` | `'ask' \| 'strict' \| 'off'` | `'ask'` | 中高风险操作的审批策略。 |
| `maxFileBytes` | `number` | `52428800` (50 MiB) | 单文件传输上限（硬上限 100 MiB）。 |
| `toolTimeoutMs` | `number` | `30000` | 单次 RPC 超时（毫秒）。 |
| `stateDir` | `string` | `$DSH_HOME/browser-bridge` | 配对 Token 持久化路径（`auth.json`，权限 `0600`）。 |
| `workspaceRoot` | `string` | 当前 DSH 工作目录 | 文件上传安全边界与 `downloads/` 保存目录。 |

**反向代理 / 公网访问**：自动识别 `x-forwarded-proto` 和 `x-forwarded-host` 请求头以生成 `wss://` 配对地址；也可以通过环境变量 `DSH_BROWSER_BRIDGE_PUBLIC_URL=https://dsh.example.com/` 显式指定公网根地址。

---

## 开发与测试

需 Node.js 20+：

```bash
# 同步 protocol 源码到 lib/ 和 extension/shared/
npm run sync

# 修改 extension/ 后重新打包内置扩展压缩包
npm run pack:extension

# 运行全量检查（协议一致性 + ZIP 一致性 + 全部单测与安全回归测试）
npm run check
```

## 开源协议

[MIT](./LICENSE)
