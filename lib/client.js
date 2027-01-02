/**
 * Browser-side DSH Web Client UI module (`dsh-browser-bridge/client`).
 * Loaded by DSH's client-modules combo script loader (`plugins/??dsh-browser-bridge/client.js`),
 * so it MUST be a classic script (no top-level ESM `export`/`import`) that registers itself via
 * `window.__ModuleLoader__.load({ id: 'dsh-browser-bridge', factory })`.
 *
 * v0.2.0 Provides:
 * - Status badge, hard-pause kill switch, and extension version mismatch warning banner
 * - One-click Chrome extension ZIP download & 4-step install guide
 * - Mode switcher (`native` vs `cdp-relay`) + full CDP Provider selector (`playwright-mcp`, `chrome-devtools-mcp`, `external`)
 * - Copyable local `cdpEndpoint` (`http://127.0.0.1:<port>`) when CDP Relay is active
 * - One-click connection diagnostics (WS RTT, versions, pause/capabilities/MCP status)
 * - One-click pairing (60s ephemeral attribute), copy pairing code, rotate/revoke token, detach tabs
 * - Collapsible real-time Agent audit log synced with the Chrome extension
 */
(function () {
  var MODULE_ID = 'dsh-browser-bridge';

  function apiBaseUrl() {
    // Respect <base href="./"> (works both on standalone `/` and harness-cloud `/u/<tenant>/`).
    return new URL('./_browser_bridge/admin/', document.baseURI).toString();
  }

  async function callAdmin(subpath, method, body) {
    var res = await fetch(apiBaseUrl() + subpath, {
      method: method || 'GET',
      credentials: 'same-origin',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function formatAuditTime(ts) {
    try {
      return new Date(ts).toTimeString().slice(0, 8);
    } catch (_e) {
      return '';
    }
  }

  /**
   * Create a self-contained DOM element for the DSH Browser Bridge control & pairing panel.
   * Includes a one-click Chrome extension ZIP download and 4-step guide for end users.
   */
  function createBrowserBridgePanelElement() {
    var root = document.createElement('section');
    root.className = 'dsh-browser-bridge-panel';
    root.style.cssText =
      'border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,rgba(148,163,184,0.35)));' +
      'border-radius:12px;padding:14px 16px;font-family:system-ui,sans-serif;max-width:720px;' +
      'background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1,transparent));' +
      'color:var(--dsw-alias-label-primary,inherit);';

    var pairExpireTimer = null;
    var installBoxInitialized = false;
    var refreshInFlight = false;
    var currentPaused = false;
    var currentCdpEndpoint = '';

    var header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px;flex-wrap:wrap;';
    var title = document.createElement('h3');
    title.style.cssText = 'margin:0;font-size:15px;color:var(--dsw-alias-label-primary,inherit);';
    title.textContent = 'Browser Bridge（本地真实浏览器桥接）';
    var badge = document.createElement('span');
    badge.style.cssText =
      'font-size:12px;padding:2px 8px;border-radius:999px;white-space:nowrap;' +
      'background:var(--dsw-alias-bg-layer-2,rgba(148,163,184,0.18));' +
      'color:var(--dsw-alias-label-secondary,inherit);';
    badge.textContent = '加载中…';
    header.append(title, badge);

    var versionWarn = document.createElement('div');
    versionWarn.hidden = true;
    versionWarn.style.cssText =
      'display:none;margin-bottom:10px;padding:8px 10px;border-radius:8px;font-size:12px;' +
      'background:rgba(217,119,6,0.12);border:1px solid rgba(217,119,6,0.4);' +
      'align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;';
    var versionWarnText = document.createElement('span');
    var versionWarnLink = document.createElement('a');
    versionWarnLink.href = apiBaseUrl() + 'extension.zip';
    versionWarnLink.download = 'dsh-browser-bridge-extension.zip';
    versionWarnLink.textContent = '下载新版扩展 (.zip)';
    versionWarnLink.style.cssText = 'font-weight:600;color:var(--dsw-alias-state-business-primary,#2563eb);text-decoration:none;white-space:nowrap;';
    versionWarn.append(versionWarnText, versionWarnLink);

    var msg = document.createElement('div');
    msg.style.cssText = 'font-size:12px;margin-bottom:10px;color:var(--dsw-alias-state-success-primary,#0f766e);';
    msg.hidden = true;

    var pairAnchor = document.createElement('div');
    pairAnchor.hidden = true;

    // Non-developer one-click download & install box
    var installBox = document.createElement('details');
    installBox.style.cssText =
      'margin-bottom:12px;padding:10px 12px;border-radius:10px;font-size:12px;' +
      'background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 8%,transparent);' +
      'border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 28%,transparent);' +
      'color:var(--dsw-alias-label-primary,inherit);';
    var installSummary = document.createElement('summary');
    installSummary.style.cssText = 'cursor:pointer;font-weight:600;color:var(--dsw-alias-label-primary,inherit);';
    installSummary.textContent = '首次使用？1 分钟安装 Chrome 扩展（免开发环境）';
    var installBody = document.createElement('div');
    installBody.style.cssText = 'margin-top:8px;display:flex;flex-direction:column;gap:8px;';

    var downloadLink = document.createElement('a');
    downloadLink.href = apiBaseUrl() + 'extension.zip';
    downloadLink.download = 'dsh-browser-bridge-extension.zip';
    downloadLink.textContent = '下载 Chrome 扩展压缩包 (.zip)';
    downloadLink.style.cssText =
      'display:inline-block;width:fit-content;padding:6px 12px;border-radius:8px;text-decoration:none;font-weight:600;font-size:12px;' +
      'background:var(--dsw-alias-button-primary-fill,#2563eb);' +
      'color:var(--dsw-alias-label-primary-foreground,#fff);';

    var stepsOl = document.createElement('ol');
    stepsOl.style.cssText = 'margin:0;padding-left:18px;line-height:1.6;color:var(--dsw-alias-label-secondary,inherit);';
    [
      '双击解压刚下载的 dsh-browser-bridge-extension.zip，得到 dsh-browser-bridge-extension 文件夹。',
      '在 Chrome 地址栏打开 chrome://extensions，打开右上角「开发者模式」。',
      '点击左上角「加载已解压的扩展程序」，选中刚解压出来的文件夹即可安装完成。',
      '回到本页面点击下方「开启一键配对 (60s)」，再点浏览器右上角蓝色扩展图标完成连接（支持右键菜单或 Alt+Shift+D 快捷授权标签页）。',
    ].forEach(function (stepText) {
      var li = document.createElement('li');
      li.textContent = stepText;
      stepsOl.appendChild(li);
    });
    installBody.append(downloadLink, stepsOl);
    installBox.append(installSummary, installBody);

    var controls = document.createElement('div');
    controls.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;';

    function showMessage(text, isErr) {
      msg.hidden = !text;
      msg.style.color = isErr
        ? 'var(--dsw-alias-state-error-primary,#dc2626)'
        : 'var(--dsw-alias-state-success-primary,#0f766e)';
      msg.textContent = text || '';
    }

    function mkBtn(label, onClick) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.style.cssText =
        'padding:6px 10px;border-radius:8px;cursor:pointer;font-size:12px;flex-shrink:0;white-space:nowrap;' +
        'border:1px solid var(--dsw-alias-border-l2,rgba(148,163,184,0.45));' +
        'background:var(--dsw-alias-bg-layer-1,transparent);' +
        'color:var(--dsw-alias-label-primary,inherit);';
      b.addEventListener('click', function () {
        onClick().catch(function (e) { showMessage(e.message, true); });
      });
      return b;
    }

    function mkSelect() {
      var s = document.createElement('select');
      s.style.cssText =
        'padding:5px 8px;border-radius:8px;font-size:12px;' +
        'border:1px solid var(--dsw-alias-border-l2,rgba(148,163,184,0.45));' +
        'background:var(--dsw-alias-bg-layer-1,transparent);' +
        'color:var(--dsw-alias-label-primary,inherit);';
      return s;
    }

    var btnOneClickPair = mkBtn('开启一键配对 (60s)', async function () {
      var bundle = await callAdmin('pairing', 'POST');
      var expires = Date.now() + 60000;
      pairAnchor.setAttribute('data-dsh-browser-bridge-pair', bundle.pairCode);
      pairAnchor.setAttribute('data-dsh-browser-bridge-expires', String(expires));
      if (pairExpireTimer) clearTimeout(pairExpireTimer);
      pairExpireTimer = setTimeout(function () {
        pairAnchor.removeAttribute('data-dsh-browser-bridge-pair');
        pairAnchor.removeAttribute('data-dsh-browser-bridge-expires');
      }, 60000);
      showMessage('已就绪（60 秒有效）：现在点击 Chrome 工具栏「DSH Browser Bridge」→「从当前 DSH 页面一键配对」。');
    });

    var btnCopyCode = mkBtn('复制配对码', async function () {
      var bundle = await callAdmin('pairing', 'POST');
      await navigator.clipboard.writeText(bundle.pairCode);
      showMessage('配对码已复制到剪贴板，请粘贴到 Chrome 扩展中。');
    });

    var btnPause = mkBtn('暂停托管', async function () {
      var nextPaused = !currentPaused;
      await callAdmin('pause', 'POST', { paused: nextPaused });
      showMessage(nextPaused ? '已暂停托管（急停生效，全部调试器已卸载）。' : '已恢复托管，Agent 可继续操作。');
      await refresh();
    });

    var modeSelect = mkSelect();
    [
      ['native', 'Native 原生工具模式（24 工具）'],
      ['cdp-relay', 'CDP Relay 模式'],
    ].forEach(function (pair) {
      var opt = document.createElement('option');
      opt.value = pair[0];
      opt.textContent = pair[1];
      modeSelect.appendChild(opt);
    });

    var providerSelect = mkSelect();
    providerSelect.hidden = true;
    [
      ['playwright-mcp', 'Playwright MCP'],
      ['chrome-devtools-mcp', 'Chrome DevTools MCP'],
      ['external', 'External（仅暴露本地 CDP 端点）'],
    ].forEach(function (pair) {
      var opt = document.createElement('option');
      opt.value = pair[0];
      opt.textContent = pair[1];
      providerSelect.appendChild(opt);
    });

    async function applyModeAndProvider() {
      await callAdmin('mode', 'POST', {
        mode: modeSelect.value,
        cdpProvider: providerSelect.value,
      });
      showMessage(
        modeSelect.value === 'cdp-relay'
          ? '已切换至 CDP Relay (' + providerSelect.value + ')'
          : '已切换至 Native 原生工具模式',
      );
      await refresh();
    }

    modeSelect.addEventListener('change', function () {
      applyModeAndProvider().catch(function (e) { showMessage(e.message, true); });
    });
    providerSelect.addEventListener('change', function () {
      applyModeAndProvider().catch(function (e) { showMessage(e.message, true); });
    });

    var diagBox = document.createElement('div');
    diagBox.hidden = true;
    diagBox.style.cssText =
      'margin-bottom:10px;padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.55;' +
      'background:var(--dsw-alias-bg-layer-2,rgba(148,163,184,0.12));' +
      'border:1px solid var(--dsw-alias-border-l3,rgba(148,163,184,0.28));';

    var btnDiagnostics = mkBtn('连接自检', async function () {
      var r = await callAdmin('diagnostics', 'POST');
      diagBox.hidden = false;
      var caps = r.capabilities || {};
      var enabledCaps = [];
      if (caps.allowInteraction) enabledCaps.push('交互');
      if (caps.allowDebugRead) enabledCaps.push('调试读取');
      if (caps.allowFileTransfer) enabledCaps.push('文件互通');
      if (caps.allowEval) enabledCaps.push('Eval');
      if (caps.allowCookies) enabledCaps.push('Cookie');
      var lines = [
        '连接状态：' + (r.connected ? (r.paused ? '已连接（已暂停）' : '已连接') : '未连接') +
          (r.pingOk ? (' · WS RTT ' + r.rttMs + ' ms') : (r.pingError ? (' · Ping 失败: ' + r.pingError) : '')),
        '版本信息：插件 v' + (r.pluginVersion || '?') + ' / 扩展 ' + (r.extensionVersion ? ('v' + r.extensionVersion) : '未知') +
          (r.extensionUpdateRecommended ? '（建议升级扩展）' : '（版本兼容）'),
        '运行模式：' + r.mode + (r.mode === 'cdp-relay' ? (' / ' + r.cdpProvider + (r.cdpEndpoint ? (' · ' + r.cdpEndpoint) : '')) : ''),
        '当前已开能力：' + (enabledCaps.length ? enabledCaps.join('、') : '全部关闭') + ' · 托管标签页：' + (r.tabCount || 0),
      ];
      diagBox.replaceChildren();
      lines.forEach(function (line) {
        var row = document.createElement('div');
        row.textContent = line;
        diagBox.appendChild(row);
      });
    });

    var btnRotate = mkBtn('轮换 Token', async function () {
      await callAdmin('token/rotate', 'POST');
      showMessage('Token 已轮换，旧连接已断开，请重新配对。');
      await refresh();
    });

    var btnRevoke = mkBtn('吊销 Token', async function () {
      await callAdmin('token/revoke', 'POST');
      showMessage('Token 已吊销，所有扩展连接已立即断开。');
      await refresh();
    });

    controls.append(btnOneClickPair, btnCopyCode, btnPause, modeSelect, providerSelect, btnDiagnostics, btnRotate, btnRevoke);

    var endpointRow = document.createElement('div');
    endpointRow.hidden = true;
    endpointRow.style.cssText =
      'display:none;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;padding:7px 10px;' +
      'border-radius:8px;font-size:12px;' +
      'background:var(--dsw-alias-bg-layer-2,rgba(148,163,184,0.12));' +
      'border:1px solid var(--dsw-alias-border-l3,rgba(148,163,184,0.28));';
    var endpointText = document.createElement('code');
    endpointText.style.cssText = 'font-family:ui-monospace,monospace;font-size:12px;overflow-wrap:anywhere;';
    var btnCopyEndpoint = mkBtn('复制 CDP 端点', async function () {
      if (!currentCdpEndpoint) return;
      await navigator.clipboard.writeText(currentCdpEndpoint);
      showMessage('本地 CDP 端点已复制：' + currentCdpEndpoint);
    });
    endpointRow.append(endpointText, btnCopyEndpoint);

    var tabsBox = document.createElement('div');
    tabsBox.style.cssText = 'font-size:12px;color:var(--dsw-alias-label-secondary,inherit);margin-bottom:10px;';

    var auditDetails = document.createElement('details');
    auditDetails.style.cssText =
      'padding:8px 10px;border-radius:8px;font-size:12px;' +
      'border:1px solid var(--dsw-alias-border-l3,rgba(148,163,184,0.25));';
    var auditSummary = document.createElement('summary');
    auditSummary.style.cssText = 'cursor:pointer;font-weight:600;color:var(--dsw-alias-label-primary,inherit);';
    auditSummary.textContent = '近期 Agent 操作审计 (0)';
    var auditList = document.createElement('ul');
    auditList.style.cssText = 'list-style:none;padding:0;margin:8px 0 0;display:flex;flex-direction:column;gap:4px;max-height:180px;overflow-y:auto;';
    auditDetails.append(auditSummary, auditList);

    function renderAuditLogs(logs) {
      var entries = Array.isArray(logs) ? logs : [];
      auditSummary.textContent = '近期 Agent 操作审计 (' + entries.length + ')';
      auditList.replaceChildren();
      if (entries.length === 0) {
        var empty = document.createElement('li');
        empty.style.cssText = 'color:var(--dsw-alias-label-secondary,inherit);';
        empty.textContent = '暂无操作记录。';
        auditList.appendChild(empty);
        return;
      }
      entries.slice(0, 25).forEach(function (item) {
        var li = document.createElement('li');
        li.style.cssText =
          'display:flex;justify-content:space-between;gap:8px;padding:4px 6px;border-radius:6px;' +
          'background:var(--dsw-alias-bg-layer-2,rgba(148,163,184,0.1));';
        var left = document.createElement('span');
        left.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
        left.textContent = (item.ok ? '✓ ' : '✕ ') + item.action + (item.summary ? (' · ' + item.summary) : '');
        left.title = left.textContent;
        left.style.color = item.ok
          ? 'var(--dsw-alias-label-primary,inherit)'
          : 'var(--dsw-alias-state-error-primary,#dc2626)';
        var right = document.createElement('span');
        right.style.cssText = 'white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit);font-size:11px;';
        right.textContent = formatAuditTime(item.ts) + (typeof item.durationMs === 'number' ? (' · ' + item.durationMs + 'ms') : '');
        li.append(left, right);
        auditList.appendChild(li);
      });
    }

    async function refresh() {
      if (refreshInFlight) return;
      refreshInFlight = true;
      try {
        var st = await callAdmin('status', 'GET');
        modeSelect.value = st.mode || 'native';
        providerSelect.value = st.cdpProvider || 'playwright-mcp';
        providerSelect.hidden = st.mode !== 'cdp-relay';
        currentPaused = Boolean(st.paused);
        btnPause.disabled = !st.connected;
        btnPause.style.opacity = st.connected ? '1' : '0.5';
        btnPause.style.cursor = st.connected ? 'pointer' : 'not-allowed';
        btnPause.textContent = currentPaused ? '恢复托管' : '暂停托管';
        btnPause.style.borderColor = currentPaused ? '#ea580c' : 'var(--dsw-alias-border-l2,rgba(148,163,184,0.45))';
        btnPause.style.color = currentPaused ? '#ea580c' : 'var(--dsw-alias-label-primary,inherit)';

        currentCdpEndpoint = st.cdpEndpoint || '';
        var showEndpoint = Boolean(st.mode === 'cdp-relay' && currentCdpEndpoint);
        endpointRow.hidden = !showEndpoint;
        endpointRow.style.display = showEndpoint ? 'flex' : 'none';
        if (currentCdpEndpoint) {
          endpointText.textContent = '本地 CDP 端点（仅 127.0.0.1）：' + currentCdpEndpoint;
        }

        if (st.extensionUpdateRecommended) {
          versionWarn.hidden = false;
          versionWarn.style.display = 'flex';
          versionWarnText.textContent =
            '检测到 Chrome 扩展版本 (v' + st.extensionVersion + ') 低于当前插件版本 (v' + st.pluginVersion + ')，建议更新以启用全部新特性。';
        } else {
          versionWarn.hidden = true;
          versionWarn.style.display = 'none';
        }

        installBox.hidden = st.extensionDownloadAvailable === false;
        if (!installBoxInitialized) {
          installBoxInitialized = true;
          installBox.open = !st.connected && st.extensionDownloadAvailable !== false;
        }
        var count = Array.isArray(st.tabs) ? st.tabs.length : 0;
        if (st.connected) {
          var modeTag = st.mode === 'cdp-relay'
            ? (st.cdpProvider === 'external'
              ? ' · External CDP'
              : (st.mcpMounted ? (' · ' + st.cdpProvider + ' 已挂载') : (st.mcpError ? ' · MCP 挂载失败' : ' · CDP Relay')))
            : '';
          var profileTag = st.profileLabel ? (' [' + st.profileLabel + ']') : '';
          if (currentPaused) {
            badge.textContent = '已暂停（急停中）' + profileTag + ' · ' + count + ' 个托管标签页';
            badge.style.background = 'rgba(234,88,12,0.16)';
            badge.style.color = '#c2410c';
          } else {
            badge.textContent = '已连接' + profileTag + ' · ' + count + ' 个托管标签页' + modeTag;
            badge.style.background = 'color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 16%,transparent)';
            badge.style.color = 'var(--dsw-alias-state-success-primary,#15803d)';
          }
        } else {
          badge.textContent = '未连接';
          badge.style.background = 'var(--dsw-alias-bg-layer-2,rgba(148,163,184,0.18))';
          badge.style.color = 'var(--dsw-alias-label-secondary,inherit)';
        }
        if (st.mode === 'cdp-relay' && st.mcpError) {
          showMessage('CDP Relay MCP 挂载失败：' + st.mcpError, true);
        }

        renderAuditLogs(st.auditLogs);

        tabsBox.replaceChildren();
        if (count === 0) {
          tabsBox.textContent = st.connected
            ? '已连接本地 Chrome，但 DSH 标签组内暂无标签页（可按 Alt+Shift+D 或右键网页快速加入）。'
            : '尚未连接 Chrome 扩展，请先下载安装扩展并完成配对。';
          return;
        }
        var ul = document.createElement('ul');
        ul.style.cssText = 'list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:6px;';
        st.tabs.forEach(function (tab) {
          var li = document.createElement('li');
          li.style.cssText =
            'display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 8px;border-radius:8px;' +
            'border:1px solid var(--dsw-alias-border-l3,rgba(148,163,184,0.25));';
          var label = document.createElement('span');
          label.style.cssText = 'min-width:0;flex:1;overflow-wrap:anywhere;word-break:break-word;color:var(--dsw-alias-label-primary,inherit);';
          var dialogTag = tab.pendingDialog ? (' [弹窗: ' + tab.pendingDialog.type + ']') : '';
          label.textContent = '[#' + tab.tabId + '] ' + (tab.title || '(无标题)') + dialogTag + ' — ' + tab.url;
          var detachBtn = mkBtn('移除', async function () {
            await callAdmin('tab/detach', 'POST', { tabId: tab.tabId });
            await refresh();
          });
          li.append(label, detachBtn);
          ul.appendChild(li);
        });
        tabsBox.appendChild(ul);
      } finally {
        refreshInFlight = false;
      }
    }

    root.append(header, versionWarn, msg, pairAnchor, installBox, controls, endpointRow, diagBox, tabsBox, auditDetails);
    refresh().catch(function (e) { showMessage(e.message, true); });
    var pollTimer = setInterval(function () { refresh().catch(function () {}); }, 8000);
    root.dispose = function () {
      clearInterval(pollTimer);
      if (pairExpireTimer) clearTimeout(pairExpireTimer);
    };
    return root;
  }

  function factory(require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var react = null;
    if (typeof require === 'function') {
      try {
        react = require('react');
      } catch (_err) {
        react = null;
      }
    }

    function BrowserBridgeCard(props) {
      if (props && props.view === 'summary') {
        return '将本地真实 Chrome 浏览器安全桥接到 DSH 工作区（保留登录态与内网访问，支持 24 个 Native 原生工具与 Playwright/DevTools/External CDP Relay 模式）。';
      }
      if (!react || typeof react.useRef !== 'function' || typeof react.useEffect !== 'function' || typeof react.createElement !== 'function') {
        return null;
      }
      var hostRef = react.useRef(null);
      react.useEffect(function () {
        var host = hostRef.current;
        if (!host) return;
        var panel = createBrowserBridgePanelElement();
        host.replaceChildren(panel);
        return function () {
          if (typeof panel.dispose === 'function') panel.dispose();
          host.replaceChildren();
        };
      }, []);
      return react.createElement('div', { ref: hostRef });
    }

    function apply(ctx) {
      var slots = ctx && typeof ctx.get === 'function' ? ctx.get('slots') : (ctx && ctx.slots);
      if (!slots || typeof slots.register !== 'function') return;

      var registerCard = function () {
        return slots.register(
          {
            name: 'plugins.bundle.config',
            key: MODULE_ID,
          },
          BrowserBridgeCard,
        );
      };

      var mount = function () {
        if (typeof slots.inject === 'function') {
          return slots.inject('plugins.bundle.config', registerCard);
        }
        return registerCard();
      };

      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(mount, 'dsh-browser-bridge: plugins.bundle.config');
        return;
      }
      return mount();
    }

    exports.name = 'client-ui-browser-bridge';
    exports.inject = ['slots'];
    exports.apply = apply;
    exports.createBrowserBridgePanelElement = createBrowserBridgePanelElement;
    return module.exports;
  }

  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({
      id: MODULE_ID,
      factory: factory,
    });
  }
})();
