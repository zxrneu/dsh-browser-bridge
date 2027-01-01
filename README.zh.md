# DSH Browser Bridge (`dsh-browser-bridge`)

[English](README.md) | 中文

将你**本机真实 Chrome 浏览器**中已授权的标签页（完整保留现有登录态、Cookie 与公司内网访问权限）通过出站 WebSocket（`ws://` / `wss://`）安全桥接到 **DeepSeek Harness (DSH)**。**零运行时依赖、零构建步骤**，开箱即用。

同时支持 **本地单机 `dsh --profile web` / Desktop** 以及 **远端 / 云端 DSH 部署**（包括 HTTPS 反向代理与多租户子路径网关）。

## 核心特性

- **零构建、零外部依赖**：纯 Node ESM Host 插件 + 经典 Web 客户端模块 + 预打包好的 Chrome MV3 扩展（`assets/dsh-browser-bridge-extension.zip`），安装时无需执行任何 build 脚本。
- **双模式热切换**：
  - **Mode 1（`native`，默认）**：16 个原生 Cordis 浏览器工具（`browser_tabs`、`browser_open_tab`、`browser_close_tab`、`browser_navigate`、带 `@eN` 编号与密码脱敏的 `browser_snapshot`、`browser_click`、`browser_type`、`browser_press_key`、`browser_hover`、`browser_scroll`、`browser_wait_for`、`browser_screenshot`、`browser_console_logs`、`browser_network_requests`、`browser_dom_inspect`、`browser_upload_file`、`browser_downloads`，以及受控的 `browser_evaluate` / `browser_cookies`）。
  - **Mode 2（`cdp-relay`）**：本地回环虚拟 Browser 级 CDP 服务（`127.0.0.1:<port>`），可挂载 `@playwright/mcp` 或 `chrome-devtools-mcp`，并自动透明桥接跨网络的 `DOM.setFileInputFiles` 文件上传。
- **蓝色 `DSH` 标签组强隔离**：Agent 仅能看到和操作你手动加入蓝色 **`DSH`** 标签组的页面；将标签页拖出该组会立即断开 debugger。
- **双层安全护栏**：
  - **扩展端硬开关**：`allowEval`、`allowCookies`、`allowFileTransfer` 默认全部关闭，支持配置 `blockedOriginPatterns` 黑名单，且永久禁止访问 `chrome://`、`file://`、`javascript:`、`data:` 等特权协议。
  - **DSH 审批卡片**：敏感操作、文件上传、JS 执行、Cookie 读取均触发 `ctx.approval.request()`（审批通道不可用时默认 fail-closed 拒绝）。
- **双向安全文件传输**：
  - 工作区 → 本地网页（支持 `<input type="file">`、拖拽 Dropzone、粘贴与 `chrome.downloads` 兜底），严格校验 `realpath` 工作区边界并屏蔽 `.env` / `.ssh` 等敏感凭证文件。
  - 本地网页 HTTP / `blob:` 下载捕获 → `<workspace>/downloads/`（≤4 MiB 走 WSS 分片，4–100 MiB 走 60 秒一次性 HTTPS 流式传输票据）。
- **内置 DSH Web 控制面板**：直接集成在 DSH **插件（Plugins）** 页面中，支持一键下载 Chrome 扩展压缩包、60 秒一键配对、模式切换、查看/移除托管标签页以及 Token 轮换/吊销。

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

# 运行全量检查（协议一致性 + ZIP 一致性 + 全部单测与对抗测试）
npm run check
```

## 开源协议

[MIT](./LICENSE)
