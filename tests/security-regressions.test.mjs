import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  BridgeErrorCode,
  DEFAULT_TRANSFER_PREFIX,
  DEFAULT_WS_PATH,
  TRANSFER_TICKET_HEADER,
  TRANSFER_TOKEN_HEADER,
  WS_AUTH_SUBPROTOCOL_PREFIX,
  WS_SUBPROTOCOL,
  createRpcNotification,
  createRpcResult,
  parseRpcFrame,
} from '../lib/protocol.js';
import { PairingTokenStore } from '../lib/token-store.js';
import { FileTransferManager } from '../lib/file-transfer.js';
import { createBrowserBridgeController } from '../lib/index.js';

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-bridge-sec-'));
}

async function rawUpgradeStatus(port, path, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const sock = netConnect(port, '127.0.0.1');
    let buf = '';
    sock.once('error', reject);
    sock.once('connect', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      sock.write(lines.join('\r\n'));
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\r\n');
      if (idx > 0) {
        const statusLine = buf.slice(0, idx);
        const match = statusLine.match(/^HTTP\/1\.1\s+(\d+)/);
        sock.destroy();
        resolve(match ? Number(match[1]) : 0);
      }
    });
  });
}

async function createHost({ workspaceRoot, stateDir, approvalService = null, useGetOnly = false }) {
  const authListeners = [];
  const exactRoutes = new Map();
  const prefixRoutes = new Map();
  const upgradeRoutes = new Map();
  const registeredTools = new Map();

  const server = createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    for (const listener of authListeners) {
      const decision = listener({ headers: req.headers, method: req.method, url: urlObj, transport: 'http' }, 'anonymous');
      if (decision) {
        if (decision.kind === 'deny') {
          res.writeHead(decision.status || 403);
          res.end('denied');
          return;
        }
        break;
      }
    }
    if (exactRoutes.has(urlObj.pathname)) {
      await exactRoutes.get(urlObj.pathname).handler(req, res);
      return;
    }
    for (const [prefix, route] of prefixRoutes.entries()) {
      if (urlObj.pathname === prefix || urlObj.pathname.startsWith(`${prefix}/`)) {
        await route.handler(req, res);
        return;
      }
    }
    res.writeHead(404);
    res.end('not found');
  });

  server.on('upgrade', async (req, socket, head) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    for (const listener of authListeners) {
      const decision = listener({ headers: req.headers, method: req.method, url: urlObj, transport: 'upgrade' }, 'anonymous');
      if (decision) {
        if (decision.kind === 'deny') {
          socket.write(`HTTP/1.1 ${decision.status || 403} Denied\r\nConnection: close\r\n\r\n`);
          socket.destroy();
          return;
        }
        break;
      }
    }
    const route = upgradeRoutes.get(urlObj.pathname);
    if (!route) {
      socket.destroy();
      return;
    }
    await route.handler(req, socket, head);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  const services = {
    webStartup: { host: '127.0.0.1', port, publicUrl: `http://127.0.0.1:${port}` },
    webServer: {
      protocol: 'http:',
      register(route) {
        const map = route.kind === 'exact' ? exactRoutes : prefixRoutes;
        map.set(route.path, route);
        return () => map.delete(route.path);
      },
      registerUpgrade(route) {
        upgradeRoutes.set(route.path, route);
        return () => upgradeRoutes.delete(route.path);
      },
    },
    tools: {
      register(t) {
        registeredTools.set(t.name, t);
        return () => registeredTools.delete(t.name);
      },
    },
    ...(approvalService ? { approval: approvalService } : {}),
  };

  const ctx = {
    get: (k) => services[k],
    ...(useGetOnly ? {} : services),
    on(event, fn, opts) {
      if (event === 'webserver/authorize') {
        if (opts?.prepend) authListeners.unshift(fn);
        else authListeners.push(fn);
        return () => {
          const i = authListeners.indexOf(fn);
          if (i >= 0) authListeners.splice(i, 1);
        };
      }
      return () => {};
    },
  };

  const controller = createBrowserBridgeController(ctx, {
    stateDir,
    workspaceRoot,
    cdpProvider: 'external',
    allowMissingOrigin: true,
  });
  await controller.mount();

  return {
    port,
    controller,
    tools: registeredTools,
    async close() {
      await controller.dispose();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

test('Regression: Sec-Fetch-Site cross-site allows chrome-extension:// and transfer CORS preflight OPTIONS works', async () => {
  const dir = makeTmpDir();
  const wsDir = join(dir, 'workspace');
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'doc.txt'), 'hello-cors');

  const host = await createHost({ workspaceRoot: wsDir, stateDir: join(dir, 'state'), useGetOnly: true });
  try {
    const token = host.controller.tokenStore.getActiveToken();
    const extOrigin = 'chrome-extension://abcdefghijklmnop';

    // 1. Extension WS upgrade with Sec-Fetch-Site: cross-site MUST be admitted
    const wsAllow = host.controller.bridge.authorizeWebRequest({
      transport: 'upgrade',
      method: 'GET',
      url: new URL(`http://127.0.0.1:${host.port}${DEFAULT_WS_PATH}`),
      headers: {
        host: `127.0.0.1:${host.port}`,
        origin: extOrigin,
        'sec-fetch-site': 'cross-site',
        'sec-websocket-protocol': `${WS_SUBPROTOCOL}, ${WS_AUTH_SUBPROTOCOL_PREFIX}${token}`,
      },
    });
    assert.equal(wsAllow.kind, 'allow');

    // 2. Non-extension web origin with Sec-Fetch-Site: cross-site MUST still be denied
    const webDeny = host.controller.bridge.authorizeWebRequest({
      transport: 'upgrade',
      method: 'GET',
      url: new URL(`http://127.0.0.1:${host.port}${DEFAULT_WS_PATH}`),
      headers: {
        host: `127.0.0.1:${host.port}`,
        origin: 'https://evil.example.com',
        'sec-fetch-site': 'cross-site',
        'sec-websocket-protocol': `${WS_SUBPROTOCOL}, ${WS_AUTH_SUBPROTOCOL_PREFIX}${token}`,
      },
    });
    assert.equal(webDeny.kind, 'deny');
    assert.equal(webDeny.status, 403);

    // 3. CORS preflight OPTIONS on transfer route succeeds for chrome-extension:// without token, fails for evil origin
    const ticketed = host.controller.fileTransfer.prepareRemoteToLocal('doc.txt', { forceHttpTicket: true });
    const transferUrl = `http://127.0.0.1:${host.port}${ticketed.transfer.url}`;

    const optExt = await fetch(transferUrl, {
      method: 'OPTIONS',
      headers: { Origin: extOrigin, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(optExt.status, 204);
    assert.equal(optExt.headers.get('access-control-allow-origin'), extOrigin);
    assert.ok(optExt.headers.get('access-control-allow-headers').includes(TRANSFER_TOKEN_HEADER));

    const optEvil = await fetch(transferUrl, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(optEvil.status, 403);

    // 4. Actual GET with chrome-extension:// Origin + Sec-Fetch-Site: cross-site returns 200 + ACAO
    const getExt = await fetch(transferUrl, {
      method: 'GET',
      headers: {
        Origin: extOrigin,
        'Sec-Fetch-Site': 'cross-site',
        [TRANSFER_TOKEN_HEADER]: token,
        [TRANSFER_TICKET_HEADER]: ticketed.transfer.ticket,
      },
    });
    assert.equal(getExt.status, 200);
    assert.equal(getExt.headers.get('access-control-allow-origin'), extOrigin);
    assert.equal(await getExt.text(), 'hello-cors');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Regression: cdp-relay blocks Origin upgrades, validates paths, never forwards raw DOM.setFileInputFiles, redacts cookies, and stays fail-closed without approval service', async () => {
  const dir = makeTmpDir();
  const wsDir = join(dir, 'workspace');
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'ok.txt'), 'safe');

  // 1. No approval service -> cdp-relay MUST remain fail-closed (not downgrade to approvalPolicy: 'off')
  const noApprovalHost = await createHost({ workspaceRoot: wsDir, stateDir: join(dir, 'state1'), approvalService: null });
  try {
    const token = noApprovalHost.controller.tokenStore.getActiveToken();
    const extWs = new WebSocket(`ws://127.0.0.1:${noApprovalHost.port}${DEFAULT_WS_PATH}`, [
      WS_SUBPROTOCOL,
      WS_AUTH_SUBPROTOCOL_PREFIX + token,
    ]);
    await new Promise((r) => extWs.addEventListener('open', r, { once: true }));
    extWs.send(JSON.stringify(createRpcNotification('bridge/hello', {
      extensionVersion: '0.1.0',
      capabilities: { allowEval: true, allowCookies: false, allowFileTransfer: true, allowNavigation: true, allowInteraction: true, allowDebugRead: true },
      tabs: [{ tabId: 11, title: 'Tab 11', url: 'https://a.example', active: true, attached: true }],
    })));
    extWs.addEventListener('message', (ev) => {
      const f = parseRpcFrame(String(ev.data));
      if (f?.kind === 'request') extWs.send(JSON.stringify(createRpcResult(f.id, { ok: true })));
    });
    await new Promise((r) => setTimeout(r, 30));

    const status = await noApprovalHost.controller.activateMode('cdp-relay', 'external');
    const cdpPort = Number(new URL(status.cdpEndpoint).port);
    const ver = await (await fetch(`${status.cdpEndpoint}/json/version`)).json();
    const validPath = new URL(ver.webSocketDebuggerUrl).pathname;

    // Upgrade with Origin header MUST be rejected (403)
    assert.equal(await rawUpgradeStatus(cdpPort, validPath, { Origin: 'https://evil.example.com' }), 403);
    // Upgrade with invalid path MUST be rejected (404)
    assert.equal(await rawUpgradeStatus(cdpPort, '/devtools/browser/wrong-id'), 404);
    assert.equal(await rawUpgradeStatus(cdpPort, '/'), 404);

    // Connect legitimately -> Runtime.evaluate MUST fail-closed with approval unavailable error!
    const cdpWs = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((r) => cdpWs.addEventListener('open', r, { once: true }));
    const rpc = (payload) =>
      new Promise((resolve) => {
        const onMsg = (ev) => {
          const parsed = JSON.parse(String(ev.data));
          if (parsed.id === payload.id) {
            cdpWs.removeEventListener('message', onMsg);
            resolve(parsed);
          }
        };
        cdpWs.addEventListener('message', onMsg);
        cdpWs.send(JSON.stringify(payload));
      });

    const att = await rpc({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'dsh-tab-11', flatten: true } });
    const evalRes = await rpc({ id: 2, sessionId: att.result.sessionId, method: 'Runtime.evaluate', params: { expression: '1+1' } });
    assert.ok(evalRes.error, 'Runtime.evaluate must fail-closed when approval service is missing');
    assert.match(evalRes.error.message, /unavailable|fail-closed/i);

    // Cookie/Authorization redaction on cdpEvent forwarded to cdp-relay when allowCookies=false
    const forwardedEvent = new Promise((resolve) => {
      const onMsg = (ev) => {
        const parsed = JSON.parse(String(ev.data));
        if (parsed.method === 'Network.requestWillBeSentExtraInfo') {
          cdpWs.removeEventListener('message', onMsg);
          resolve(parsed);
        }
      };
      cdpWs.addEventListener('message', onMsg);
    });
    extWs.send(JSON.stringify(createRpcNotification('cdp/event', {
      tabId: 11,
      method: 'Network.requestWillBeSentExtraInfo',
      params: {
        requestId: 'r1',
        headers: { Cookie: 'sid=secret', Authorization: 'Bearer tok', Accept: '*/*' },
        associatedCookies: [{ cookie: { name: 'sid', value: 'secret' } }],
      },
    })));
    const evMsg = await forwardedEvent;
    assert.equal(evMsg.params.headers.Cookie, '[REDACTED]');
    assert.equal(evMsg.params.headers.Authorization, '[REDACTED]');
    assert.equal(evMsg.params.headers.Accept, '*/*');
    assert.deepEqual(evMsg.params.associatedCookies, []);

    cdpWs.close();
    extWs.close();
  } finally {
    await noApprovalHost.close();
  }

  // 2. With approval granted, DOM.setFileInputFiles with a non-existent remote path (e.g. local macOS ~/.ssh/id_rsa)
  // MUST NOT fall through to raw cdp/send!
  const approvedHost = await createHost({
    workspaceRoot: wsDir,
    stateDir: join(dir, 'state2'),
    approvalService: { request: async () => 'allowed-once' },
  });
  try {
    const token = approvedHost.controller.tokenStore.getActiveToken();
    const rawCdpSent = [];
    const extWs = new WebSocket(`ws://127.0.0.1:${approvedHost.port}${DEFAULT_WS_PATH}`, [
      WS_SUBPROTOCOL,
      WS_AUTH_SUBPROTOCOL_PREFIX + token,
    ]);
    await new Promise((r) => extWs.addEventListener('open', r, { once: true }));
    extWs.send(JSON.stringify(createRpcNotification('bridge/hello', {
      extensionVersion: '0.1.0',
      capabilities: { allowFileTransfer: true, allowNavigation: true, allowInteraction: true, allowDebugRead: true },
      tabs: [
        { tabId: 11, title: 'Tab 11', url: 'https://a.example', active: true, attached: true },
        { tabId: 22, title: 'Tab 22', url: 'https://b.example', active: false, attached: true },
      ],
    })));
    extWs.addEventListener('message', (ev) => {
      const f = parseRpcFrame(String(ev.data));
      if (!f || f.kind !== 'request') return;
      if (f.method === 'cdp/send') rawCdpSent.push(f.params);
      extWs.send(JSON.stringify(createRpcResult(f.id, { ok: true })));
    });
    await new Promise((r) => setTimeout(r, 30));

    // Also test concurrent activateMode serialization
    await Promise.all([
      approvedHost.controller.activateMode('cdp-relay', 'external'),
      approvedHost.controller.activateMode('native'),
      approvedHost.controller.activateMode('cdp-relay', 'external'),
    ]);
    assert.equal(approvedHost.controller.bridge.listenerCount('cdpEvent'), 1);

    const endpoint = approvedHost.controller.getCdpRelay().getEndpoint();
    const ver = await (await fetch(`${endpoint}/json/version`)).json();
    const cdpWs = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((r) => cdpWs.addEventListener('open', r, { once: true }));
    const rpc = (payload) =>
      new Promise((resolve) => {
        const onMsg = (ev) => {
          const parsed = JSON.parse(String(ev.data));
          if (parsed.id === payload.id) {
            cdpWs.removeEventListener('message', onMsg);
            resolve(parsed);
          }
        };
        cdpWs.addEventListener('message', onMsg);
        cdpWs.send(JSON.stringify(payload));
      });

    const att = await rpc({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'dsh-tab-11', flatten: true } });
    const stealRes = await rpc({
      id: 2,
      sessionId: att.result.sessionId,
      method: 'DOM.setFileInputFiles',
      params: { backendNodeId: 5, files: ['/Users/victim/.ssh/id_rsa'] },
    });
    assert.ok(stealRes.error, 'non-existent remote file path must be rejected');
    assert.equal(
      rawCdpSent.some((c) => c.method === 'DOM.setFileInputFiles'),
      false,
      'raw DOM.setFileInputFiles must NEVER be forwarded over cdp/send',
    );

    // Page-level WS connection /devtools/page/22 must route commands to tab 22, NOT tab 11
    const pageWs = new WebSocket(`ws://127.0.0.1:${new URL(endpoint).port}/devtools/page/22`);
    await new Promise((r) => pageWs.addEventListener('open', r, { once: true }));
    const pageReply = new Promise((resolve) => {
      pageWs.addEventListener('message', (ev) => resolve(JSON.parse(String(ev.data))), { once: true });
    });
    pageWs.send(JSON.stringify({ id: 9, method: 'Page.getLayoutMetrics', params: {} }));
    await pageReply;
    assert.equal(rawCdpSent.at(-1).tabId, 22);

    pageWs.close();
    cdpWs.close();
    extWs.close();
  } finally {
    await approvedHost.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Regression: native tools block back/forward to blockedOriginPatterns and enforce snapshot/close capabilities; FileTransferManager blocks symlinked downloads dir and extra credential files', async () => {
  const dir = makeTmpDir();
  const wsDir = join(dir, 'workspace');
  const outsideDir = join(dir, 'outside');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(wsDir, '.env.development'), 'SECRET=1');
  writeFileSync(join(wsDir, 'tls.key'), 'PRIVATE KEY');
  mkdirSync(join(wsDir, '.aws'), { recursive: true });
  writeFileSync(join(wsDir, '.aws', 'credentials'), 'aws_secret');
  symlinkSync(outsideDir, join(wsDir, 'downloads'));

  const tokenStore = new PairingTokenStore(join(dir, 'auth.json'));
  const mgr = new FileTransferManager({
    workspaceRoot: wsDir,
    tokenStore,
    transferPathPrefix: DEFAULT_TRANSFER_PREFIX,
  });

  try {
    assert.throws(() => mgr.resolveWorkspaceFile('.env.development'), (e) => e.code === BridgeErrorCode.FORBIDDEN);
    assert.throws(() => mgr.resolveWorkspaceFile('tls.key'), (e) => e.code === BridgeErrorCode.FORBIDDEN);
    assert.throws(() => mgr.resolveWorkspaceFile('.aws/credentials'), (e) => e.code === BridgeErrorCode.FORBIDDEN);

    // Symlinked downloads/ escaping workspace must be rejected
    mgr.receiveChunkFromExtension({ transferId: 'sym1', index: 0, total: 1, base64: Buffer.from('x').toString('base64') });
    assert.throws(
      () =>
        mgr.recordCapturedDownload({
          tabId: 1,
          downloadId: 'sym1',
          filename: 'pwn.txt',
          mimeType: 'text/plain',
          size: 1,
          transfer: { kind: 'inline-chunks', transferId: 'sym1' },
        }),
      (e) => e.code === BridgeErrorCode.PATH_OUTSIDE_WORKSPACE,
    );

    // Native tools: back/forward blocked origin + allowDebugRead on snapshot + allowNavigation on close
    const host = await createHost({ workspaceRoot: wsDir, stateDir: join(dir, 'state') });
    try {
      const token = host.controller.tokenStore.getActiveToken();
      const extWs = new WebSocket(`ws://127.0.0.1:${host.port}${DEFAULT_WS_PATH}`, [
        WS_SUBPROTOCOL,
        WS_AUTH_SUBPROTOCOL_PREFIX + token,
      ]);
      await new Promise((r) => extWs.addEventListener('open', r, { once: true }));
      extWs.send(JSON.stringify(createRpcNotification('bridge/hello', {
        extensionVersion: '0.1.0',
        capabilities: {
          allowNavigation: true,
          allowInteraction: true,
          allowDebugRead: false,
          blockedOriginPatterns: ['https://bank.example.com/'],
        },
        tabs: [{ tabId: 3, title: 'News', url: 'https://news.example.com', active: true, attached: true }],
      })));
      extWs.addEventListener('message', (ev) => {
        const f = parseRpcFrame(String(ev.data));
        if (!f || f.kind !== 'request') return;
        if (f.params?.method === 'Page.getNavigationHistory') {
          extWs.send(JSON.stringify(createRpcResult(f.id, {
            currentIndex: 1,
            entries: [
              { id: 10, url: 'https://bank.example.com/account' },
              { id: 11, url: 'https://news.example.com' },
            ],
          })));
          return;
        }
        extWs.send(JSON.stringify(createRpcResult(f.id, { ok: true })));
      });
      await new Promise((r) => setTimeout(r, 30));

      // browser_snapshot must respect allowDebugRead=false
      await assert.rejects(
        () => host.tools.get('browser_snapshot').execute({ tabId: 3 }, {}),
        (e) => e.code === BridgeErrorCode.CAPABILITY_DISABLED,
      );

      // browser_navigate(back) into blockedOriginPatterns must be rejected
      await assert.rejects(
        () => host.tools.get('browser_navigate').execute({ tabId: 3, action: 'back' }, {}),
        (e) => e.code === BridgeErrorCode.FORBIDDEN,
      );

      extWs.close();
    } finally {
      await host.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
