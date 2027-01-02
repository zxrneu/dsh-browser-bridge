import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  BridgeErrorCode,
  WS_AUTH_SUBPROTOCOL_PREFIX,
  WS_SUBPROTOCOL,
  createBrowserBridgeController,
  createRpcNotification,
  createRpcResult,
  parseRpcFrame,
} from '../lib/index.js';

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-bridge-v020-'));
}

async function createTestHost({ workspaceRoot, stateDir, approvalDecision = 'allowed-once' }) {
  const httpRoutes = [];
  const upgradeRoutes = [];
  const authHooks = [];
  const tools = new Map();
  const approvals = [];

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    for (const hook of authHooks) {
      const verdict = hook({ transport: 'http', method: req.method, url: urlObj, headers: req.headers });
      if (verdict?.kind === 'deny') {
        res.writeHead(verdict.status || 403);
        res.end('denied');
        return;
      }
      if (verdict?.kind === 'allow') break;
    }
    for (const route of httpRoutes) {
      if (urlObj.pathname.startsWith(route.path)) {
        await route.handler(req, res);
        return;
      }
    }
    res.writeHead(404);
    res.end('not found');
  });

  server.on('upgrade', (req, socket, head) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    for (const hook of authHooks) {
      const verdict = hook({ transport: 'upgrade', method: req.method, url: urlObj, headers: req.headers });
      if (verdict?.kind === 'deny') {
        socket.write(`HTTP/1.1 ${verdict.status || 403} Denied\r\n\r\n`);
        socket.destroy();
        return;
      }
      if (verdict?.kind === 'allow') break;
    }
    for (const route of upgradeRoutes) {
      if (urlObj.pathname === route.path) {
        route.handler(req, socket, head);
        return;
      }
    }
    socket.destroy();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const ctx = {
    on(event, fn, opts) {
      if (event === 'webserver/authorize') {
        if (opts?.prepend) authHooks.unshift(fn);
        else authHooks.push(fn);
        return () => {};
      }
      return () => {};
    },
    get(key) {
      if (key === 'webServer') {
        return {
          protocol: 'http:',
          register(spec) { httpRoutes.push(spec); return () => {}; },
          registerUpgrade(spec) { upgradeRoutes.push(spec); return () => {}; },
        };
      }
      if (key === 'webStartup') return { host: '127.0.0.1', port };
      if (key === 'tools') {
        return {
          register(tool) {
            tools.set(tool.name, tool);
            return () => tools.delete(tool.name);
          },
        };
      }
      if (key === 'approval') {
        return {
          async request(req) {
            approvals.push(req);
            return typeof approvalDecision === 'function' ? approvalDecision(req) : approvalDecision;
          },
        };
      }
      return undefined;
    },
  };

  const controller = createBrowserBridgeController(ctx, {
    workspaceRoot,
    stateDir,
    allowMissingOrigin: true,
  });
  await controller.mount();

  return {
    port,
    tools,
    approvals,
    controller,
    async close() {
      await controller.dispose();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('v0.2.0 Host E2E: new & upgraded native tools, iframe/interactive snapshot, dialog guard, PDF/HAR export, pause, audit, diagnostics & version warning', async () => {
  const dir = makeTmpDir();
  const wsDir = join(dir, 'workspace');
  mkdirSync(wsDir, { recursive: true });

  let approvalDecision = 'allowed-once';
  const host = await createTestHost({
    workspaceRoot: wsDir,
    stateDir: join(dir, 'state'),
    approvalDecision: () => approvalDecision,
  });

  try {
    // Expect 24 native tools in v0.2.0
    assert.equal(host.tools.size, 24);

    const { wsUrl, token } = host.controller.getPairingBundle();
    const dispatched = [];
    let waitPollCount = 0;

    const extWs = new WebSocket(wsUrl, [WS_SUBPROTOCOL, WS_AUTH_SUBPROTOCOL_PREFIX + token]);
    await new Promise((resolve, reject) => {
      extWs.addEventListener('open', resolve, { once: true });
      extWs.addEventListener('error', reject, { once: true });
    });

    extWs.addEventListener('message', (ev) => {
      const frame = parseRpcFrame(String(ev.data));
      if (!frame || frame.kind !== 'request') return;
      dispatched.push({ method: frame.method, params: frame.params });

      if (frame.method === 'bridge/ping') {
        extWs.send(JSON.stringify(createRpcResult(frame.id, { ts: Date.now(), paused: false })));
      } else if (frame.method === 'bridge/setPaused') {
        extWs.send(JSON.stringify(createRpcResult(frame.id, { ok: true, paused: Boolean(frame.params?.paused) })));
      } else if (frame.method === 'tab/list') {
        extWs.send(JSON.stringify(createRpcResult(frame.id, {
          tabs: [{ tabId: 201, title: 'Portal', url: 'https://app.example.com/dashboard', active: true, attached: true }],
        })));
      } else if (frame.method === 'tab/activate') {
        extWs.send(JSON.stringify(createRpcResult(frame.id, { activated: true, tabId: frame.params.tabId })));
      } else if (frame.method === 'page/extractText') {
        extWs.send(JSON.stringify(createRpcResult(frame.id, {
          ok: true,
          title: 'Portal',
          url: 'https://app.example.com/dashboard',
          format: frame.params.format || 'markdown',
          charCount: 36,
          truncated: false,
          content: '# Dashboard\n\nDeployment Ready',
        })));
      } else if (frame.method === 'page/selectOption') {
        extWs.send(JSON.stringify(createRpcResult(frame.id, {
          ok: true,
          selectedValues: [frame.params.value || 'staging'],
          selectedLabels: ['Staging'],
        })));
      } else if (frame.method === 'page/pierceQuery') {
        waitPollCount += 1;
        extWs.send(JSON.stringify(createRpcResult(frame.id, {
          found: waitPollCount >= 1,
          backendNodeId: 901,
          nodeName: 'BUTTON',
        })));
      } else if (frame.method === 'cdp/send') {
        const m = frame.params.method;
        if (m === 'Accessibility.getFullAXTree' && !frame.params.params?.frameId) {
          extWs.send(JSON.stringify(createRpcResult(frame.id, {
            nodes: [
              { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Portal' }, childIds: ['2', '3', '4'] },
              { nodeId: '2', parentId: '1', role: { value: 'StaticText' }, name: { value: 'Welcome text' } },
              { nodeId: '3', parentId: '1', role: { value: 'textbox' }, name: { value: 'Search' }, backendDOMNodeId: 301 },
              { nodeId: '4', parentId: '1', role: { value: 'combobox' }, name: { value: 'Env' }, backendDOMNodeId: 302 },
            ],
          })));
        } else if (m === 'Accessibility.getFullAXTree' && frame.params.params?.frameId === 'frame-child-1') {
          extWs.send(JSON.stringify(createRpcResult(frame.id, {
            nodes: [
              { nodeId: 'f1', role: { value: 'RootWebArea' }, name: { value: 'Widget' }, childIds: ['f2'] },
              { nodeId: 'f2', parentId: 'f1', role: { value: 'button' }, name: { value: 'Run Job' }, backendDOMNodeId: 401 },
            ],
          })));
        } else if (m === 'Page.getFrameTree') {
          extWs.send(JSON.stringify(createRpcResult(frame.id, {
            frameTree: {
              frame: { id: 'frame-root', url: 'https://app.example.com/dashboard' },
              childFrames: [{ frame: { id: 'frame-child-1', name: 'ci-widget', url: 'https://app.example.com/widget' } }],
            },
          })));
        } else if (m === 'DOM.getBoxModel') {
          extWs.send(JSON.stringify(createRpcResult(frame.id, { model: { content: [10, 10, 90, 10, 90, 40, 10, 40] } })));
        } else if (m === 'Page.printToPDF') {
          extWs.send(JSON.stringify(createRpcResult(frame.id, { data: Buffer.from('%PDF-1.4 fake pdf').toString('base64') })));
        } else if (m === 'Page.handleJavaScriptDialog') {
          extWs.send(JSON.stringify(createRpcResult(frame.id, {})));
        } else {
          extWs.send(JSON.stringify(createRpcResult(frame.id, {})));
        }
      }
    });

    // Send hello with OLD extensionVersion (0.1.0) to verify extensionUpdateRecommended!
    extWs.send(JSON.stringify(createRpcNotification('bridge/hello', {
      extensionVersion: '0.1.0',
      profileLabel: 'Local Dev',
      browserInfo: 'Chrome/132',
      paused: false,
      capabilities: {
        allowNavigation: true,
        allowInteraction: true,
        allowDebugRead: true,
        allowEval: false,
        allowCookies: false,
        allowFileTransfer: false,
        blockedOriginPatterns: [],
      },
      tabs: [{ tabId: 201, title: 'Portal', url: 'https://app.example.com/dashboard', active: true, attached: true }],
    })));
    await new Promise((r) => setTimeout(r, 30));

    // Verify extension version mismatch detection
    const st = host.controller.getFullStatus();
    assert.equal(st.extensionUpdateRecommended, true);
    assert.equal(st.pluginVersion, '0.2.0');
    assert.equal(st.profileLabel, 'Local Dev');

    // 1. browser_activate_tab
    const act = await host.tools.get('browser_activate_tab').execute({ tabId: 201 }, {});
    assert.equal(act.activated, true);

    // 2. browser_snapshot with interactiveOnly + iframe merging
    const snap = await host.tools.get('browser_snapshot').execute({ tabId: 201, interactiveOnly: true, includeIframes: true }, {});
    assert.equal(snap.iframeCount, 1);
    assert.equal(snap.refCount, 3); // @e1 Search, @e2 Env, @e3 Run Job (inside iframe)
    assert.ok(!snap.snapshot.includes('Welcome text'), 'interactiveOnly must omit StaticText');
    assert.ok(snap.snapshot.includes('Run Job'), 'child iframe AX tree must be merged');

    // 3. browser_extract_text (works with allowEval=false)
    const extracted = await host.tools.get('browser_extract_text').execute({ tabId: 201, format: 'markdown' }, {});
    assert.ok(extracted.content.includes('Deployment Ready'));

    // 4. browser_type with clear: true and secret text -> audit must NEVER contain the typed text!
    await host.tools.get('browser_type').execute({ tabId: 201, ref: '@e1', text: 'SUPER_SECRET_VALUE', clear: true }, {});
    const typeKeyEvents = dispatched.filter((d) => d.method === 'cdp/send' && d.params.method === 'Input.dispatchKeyEvent');
    assert.ok(typeKeyEvents.some((e) => e.params.params.key === 'Backspace'), 'clear=true must dispatch Backspace');
    assert.ok(
      typeKeyEvents.some((e) => Array.isArray(e.params.params.commands) && e.params.params.commands.includes('selectAll')),
      'clear=true must pass CDP commands:["selectAll"] for macOS Blink compatibility',
    );
    const auditsAfterType = host.controller.bridge.getAuditLogs();
    assert.ok(auditsAfterType.every((a) => !a.summary.includes('SUPER_SECRET_VALUE')), 'audit log must never leak typed text');

    // 5. browser_select_option
    const sel = await host.tools.get('browser_select_option').execute({ tabId: 201, ref: '@e2', value: 'staging' }, {});
    assert.deepEqual(sel.selectedValues, ['staging']);

    // 6. browser_press_key with modifiers
    await host.tools.get('browser_press_key').execute({ tabId: 201, key: 'k', modifiers: ['Control', 'Shift'] }, {});
    const chord = dispatched.find((d) => d.method === 'cdp/send' && d.params.method === 'Input.dispatchKeyEvent' && d.params.params.key === 'k');
    assert.equal(chord.params.params.modifiers, 10); // Control(2) | Shift(8)
    assert.equal(chord.params.params.code, 'KeyK');

    // 7. browser_wait_for conditional wait (selector + text + urlPattern)
    const waited = await host.tools.get('browser_wait_for').execute({
      tabId: 201,
      selector: 'my-widget >>> button.save',
      text: 'Deployment Ready',
      urlPattern: '/dashboard',
      timeoutMs: 2000,
    }, {});
    assert.equal(waited.matched, true);

    // 8. Network request filtering & HAR + PDF export
    extWs.send(JSON.stringify(createRpcNotification('cdp/event', {
      tabId: 201,
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-ok',
        request: { url: 'https://app.example.com/api/items', method: 'GET', headers: { Authorization: 'Bearer secret123', Cookie: 'sid=abc' } },
      },
    })));
    extWs.send(JSON.stringify(createRpcNotification('cdp/event', {
      tabId: 201,
      method: 'Network.responseReceived',
      params: { requestId: 'r-ok', response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: { 'Set-Cookie': 'sid=xyz' } } },
    })));
    extWs.send(JSON.stringify(createRpcNotification('cdp/event', {
      tabId: 201,
      method: 'Network.requestWillBeSent',
      params: { requestId: 'r-fail', request: { url: 'https://app.example.com/api/deploy', method: 'POST', headers: {} } },
    })));
    extWs.send(JSON.stringify(createRpcNotification('cdp/event', {
      tabId: 201,
      method: 'Network.responseReceived',
      params: { requestId: 'r-fail', response: { status: 502, statusText: 'Bad Gateway', mimeType: 'text/plain', headers: {} } },
    })));
    await new Promise((r) => setTimeout(r, 25));

    const failedOnly = await host.tools.get('browser_network_requests').execute({ tabId: 201, failedOnly: true }, {});
    assert.equal(failedOnly.requests.length, 1);
    assert.equal(failedOnly.requests[0].requestId, 'r-fail');

    const urlFiltered = await host.tools.get('browser_network_requests').execute({ tabId: 201, urlFilter: '/api/items' }, {});
    assert.equal(urlFiltered.requests.length, 1);

    // Export PDF to <workspace>/downloads/ (and verify path traversal filenames are safely sanitized inside downloads/)
    const pdfRes = await host.tools.get('browser_export').execute({ tabId: 201, format: 'pdf', filename: '../../dashboard' }, {});
    assert.equal(pdfRes.ok, true);
    assert.equal(pdfRes.filename, 'dashboard.pdf');
    assert.ok(pdfRes.workspacePath.startsWith(join(wsDir, 'downloads')));
    assert.ok(existsSync(pdfRes.workspacePath));
    assert.ok(readFileSync(pdfRes.workspacePath).toString('utf8').startsWith('%PDF-1.4'));

    // Export HAR -> must redact Authorization/Cookie/Set-Cookie by default!
    const harRes = await host.tools.get('browser_export').execute({ tabId: 201, format: 'har', filename: 'trace.har' }, {});
    assert.equal(harRes.ok, true);
    assert.equal(harRes.redactedSensitiveHeaders, true);
    const harContent = readFileSync(harRes.workspacePath, 'utf8');
    assert.ok(!harContent.includes('secret123'), 'HAR must redact Authorization by default');
    assert.ok(!harContent.includes('sid=abc'), 'HAR must redact Cookie by default');
    assert.ok(!harContent.includes('sid=xyz'), 'HAR must redact Set-Cookie by default');

    // HAR with includeSensitiveHeaders=true MUST fail closed when allowCookies is false!
    await assert.rejects(
      () => host.tools.get('browser_export').execute({ tabId: 201, format: 'har', includeSensitiveHeaders: true }, {}),
      (err) => err.code === BridgeErrorCode.CAPABILITY_DISABLED,
    );

    // Enable allowCookies -> still MUST fail closed when approval denies, and succeed only when approval grants!
    extWs.send(JSON.stringify(createRpcNotification('bridge/capabilitiesChanged', {
      capabilities: {
        allowNavigation: true,
        allowInteraction: true,
        allowDebugRead: true,
        allowEval: false,
        allowCookies: true,
        allowFileTransfer: false,
        blockedOriginPatterns: [],
      },
    })));
    await new Promise((r) => setTimeout(r, 20));
    approvalDecision = 'denied';
    await assert.rejects(
      () => host.tools.get('browser_export').execute({ tabId: 201, format: 'har', includeSensitiveHeaders: true }, {}),
      (err) => err.code === BridgeErrorCode.APPROVAL_DENIED,
    );
    approvalDecision = 'allowed-once';
    const harSensRes = await host.tools.get('browser_export').execute({ tabId: 201, format: 'har', filename: 'trace-sens.har', includeSensitiveHeaders: true }, {});
    assert.equal(harSensRes.redactedSensitiveHeaders, false);
    const harSensContent = readFileSync(harSensRes.workspacePath, 'utf8');
    assert.ok(harSensContent.includes('secret123'), 'explicitly approved HAR with allowCookies may include headers');

    // 9. Native JS dialog detection & handling
    extWs.send(JSON.stringify(createRpcNotification('cdp/event', {
      tabId: 201,
      method: 'Page.javascriptDialogOpening',
      params: { type: 'confirm', message: 'Proceed with release?' },
    })));
    await new Promise((r) => setTimeout(r, 25));

    const tabsWithDialog = await host.tools.get('browser_tabs').execute({}, {});
    assert.equal(tabsWithDialog.tabs[0].pendingDialog?.type, 'confirm');

    await assert.rejects(
      () => host.tools.get('browser_click').execute({ tabId: 201, ref: '@e1' }, {}),
      (err) => err.code === BridgeErrorCode.DIALOG_OPEN,
    );

    const handled = await host.tools.get('browser_handle_dialog').execute({ tabId: 201, action: 'accept' }, {});
    assert.equal(handled.ok, true);
    assert.equal(host.controller.bridge.getPendingDialog(201), null);

    // 10. Admin API: POST /diagnostics, POST /pause, GET /audit, POST /mode (external CDP)
    const diagResp = await fetch(`http://127.0.0.1:${host.port}/_browser_bridge/admin/diagnostics`, { method: 'POST' });
    const diagJson = await diagResp.json();
    assert.equal(diagJson.connected, true);
    assert.equal(diagJson.pingOk, true);
    assert.equal(typeof diagJson.rttMs, 'number');
    assert.equal(diagJson.extensionUpdateRecommended, true);

    const pauseResp = await fetch(`http://127.0.0.1:${host.port}/_browser_bridge/admin/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    });
    const pauseJson = await pauseResp.json();
    assert.equal(pauseJson.paused, true);

    // While paused, native tools AND browser_wait_for MUST fail immediately with BRIDGE_PAUSED (not wait out timeoutMs!)
    await assert.rejects(
      () => host.tools.get('browser_extract_text').execute({ tabId: 201 }, {}),
      (err) => err.code === BridgeErrorCode.BRIDGE_PAUSED,
    );
    const waitStarted = Date.now();
    await assert.rejects(
      () => host.tools.get('browser_wait_for').execute({ tabId: 201, selector: '.never-exists', timeoutMs: 5000 }, {}),
      (err) => err.code === BridgeErrorCode.BRIDGE_PAUSED,
    );
    assert.ok(Date.now() - waitStarted < 500, 'browser_wait_for must abort immediately on BRIDGE_PAUSED');

    // Switch to cdp-relay external mode and verify cdpEndpoint is exposed and paused blocks CDP commands!
    const modeResp = await fetch(`http://127.0.0.1:${host.port}/_browser_bridge/admin/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'cdp-relay', cdpProvider: 'external' }),
    });
    const modeJson = await modeResp.json();
    assert.equal(modeJson.mode, 'cdp-relay');
    assert.equal(modeJson.cdpProvider, 'external');
    assert.match(modeJson.cdpEndpoint, /^http:\/\/127\.0\.0\.1:\d+$/);

    // Connect external CDP client and verify BRIDGE_PAUSED enforcement on cdp-relay too
    const versionRes = await fetch(`${modeJson.cdpEndpoint}/json/version`);
    const versionJson = await versionRes.json();
    const cdpWs = new WebSocket(versionJson.webSocketDebuggerUrl);
    await new Promise((resolve) => cdpWs.addEventListener('open', resolve, { once: true }));
    const cdpErr = await new Promise((resolve) => {
      cdpWs.addEventListener('message', (e) => resolve(JSON.parse(String(e.data))), { once: true });
      cdpWs.send(JSON.stringify({ id: 1, method: 'Page.reload', params: {} }));
    });
    assert.match(cdpErr.error?.message || '', /BRIDGE_PAUSED/);
    cdpWs.close();

    // Audit endpoint returns structured audit logs
    const auditResp = await fetch(`http://127.0.0.1:${host.port}/_browser_bridge/admin/audit?limit=20`);
    const auditJson = await auditResp.json();
    assert.ok(Array.isArray(auditJson.auditLogs) && auditJson.auditLogs.length >= 5);

    extWs.close();
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
