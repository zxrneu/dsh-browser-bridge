import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WS_SUBPROTOCOL,
  WS_AUTH_SUBPROTOCOL_PREFIX,
  EXTENSION_COMPAT_VERSION,
  BridgeErrorCode,
  DEFAULT_EXTENSION_CAPABILITIES,
  normalizeCapabilities,
  compareSemver,
  normalizeAuditEntry,
  isValidBridgeTokenFormat,
  isValidTicketId,
  parseBridgeSubprotocols,
  isAllowedBridgeOrigin,
  isAllowedTabUrl,
  isAllowedTransferUrl,
  isExtensionOrigin,
  checkCdpMethodAllowed,
  sanitizeDownloadFilename,
  encodePairingCode,
  decodePairingCode,
  createRpcRequest,
  createRpcResult,
  createRpcError,
  createRpcNotification,
  parseRpcFrame,
  deriveTransferBaseUrl,
} from '../lib/index.js';

const VALID_TOKEN = 'dshbb_v1_abcdefghijklmnopqrstuvwxyz0123456789AB';

test('token and ticket syntax validation', () => {
  assert.equal(isValidBridgeTokenFormat(VALID_TOKEN), true);
  assert.equal(isValidBridgeTokenFormat('dshbb_v1_short'), false);
  assert.equal(isValidBridgeTokenFormat('wrong_prefix_' + 'a'.repeat(40)), false);
  assert.equal(isValidBridgeTokenFormat('dshbb_v1_' + 'a'.repeat(35) + ' space'), false);
  assert.equal(isValidTicketId('ticket_0123456789abcdef'), true);
  assert.equal(isValidTicketId('../escape'), false);
});

test('parseBridgeSubprotocols extracts protocol and token while rejecting duplicates', () => {
  const ok = parseBridgeSubprotocols(`${WS_SUBPROTOCOL}, ${WS_AUTH_SUBPROTOCOL_PREFIX}${VALID_TOKEN}`);
  assert.equal(ok.hasVersionProtocol, true);
  assert.equal(ok.token, VALID_TOKEN);
  assert.equal(ok.duplicateAuth, false);

  const dup = parseBridgeSubprotocols(
    `${WS_SUBPROTOCOL}, ${WS_AUTH_SUBPROTOCOL_PREFIX}${VALID_TOKEN}, ${WS_AUTH_SUBPROTOCOL_PREFIX}${VALID_TOKEN}`,
  );
  assert.equal(dup.duplicateAuth, true);
  assert.equal(dup.token, null);

  const bad = parseBridgeSubprotocols(`${WS_SUBPROTOCOL}, ${WS_AUTH_SUBPROTOCOL_PREFIX}too-short`);
  assert.equal(bad.token, null);
});

test('isAllowedBridgeOrigin permits extension and same-origin only', () => {
  assert.equal(isAllowedBridgeOrigin('chrome-extension://abcdefghijklmnop', 'cloud.example.com'), true);
  assert.equal(isAllowedBridgeOrigin('moz-extension://12345678-1234-1234', 'cloud.example.com'), true);
  assert.equal(isAllowedBridgeOrigin('https://cloud.example.com', 'cloud.example.com'), true);
  assert.equal(isAllowedBridgeOrigin('https://evil.example.com', 'cloud.example.com'), false);
  assert.equal(isAllowedBridgeOrigin('http://evil.example.com', '127.0.0.1:3080'), false);
  assert.equal(isAllowedBridgeOrigin(undefined, '127.0.0.1:3080'), false);
  assert.equal(isAllowedBridgeOrigin(undefined, '127.0.0.1:3080', { allowMissingOrigin: true }), true);
});

test('isAllowedTabUrl blocks privileged schemes and configured blocked origins', () => {
  assert.equal(isAllowedTabUrl('https://github.com/deepseek-ai').allowed, true);
  assert.equal(isAllowedTabUrl('http://127.0.0.1:3000/app').allowed, true);
  assert.equal(isAllowedTabUrl('chrome://settings').allowed, false);
  assert.equal(isAllowedTabUrl('file:///etc/passwd').allowed, false);
  assert.equal(isAllowedTabUrl('javascript:alert(1)').allowed, false);
  assert.equal(isAllowedTabUrl('https://my.bank.com/transfer', ['*.bank.com']).allowed, false);
  assert.equal(isAllowedTabUrl('https://safe.example.com', ['*.bank.com']).allowed, true);
});

test('checkCdpMethodAllowed enforces fail-closed capabilities', () => {
  const caps = normalizeCapabilities({});
  assert.deepEqual(caps, { ...DEFAULT_EXTENSION_CAPABILITIES, blockedOriginPatterns: [] });

  assert.equal(checkCdpMethodAllowed('Runtime.evaluate', caps).code, BridgeErrorCode.CAPABILITY_DISABLED);
  assert.equal(checkCdpMethodAllowed('Network.getCookies', caps).code, BridgeErrorCode.CAPABILITY_DISABLED);
  assert.equal(checkCdpMethodAllowed('DOM.setFileInputFiles', caps).code, BridgeErrorCode.CAPABILITY_DISABLED);
  assert.equal(checkCdpMethodAllowed('Browser.close', caps).code, BridgeErrorCode.FORBIDDEN);
  assert.equal(checkCdpMethodAllowed('Page.navigate', caps, { params: { url: 'chrome://extensions' } }).code, BridgeErrorCode.FORBIDDEN);
  assert.equal(checkCdpMethodAllowed('Page.navigate', caps, { params: { url: 'https://example.com' } }).allowed, true);

  const enabled = normalizeCapabilities({ allowEval: true, allowCookies: true, allowFileTransfer: true });
  assert.equal(checkCdpMethodAllowed('Runtime.evaluate', enabled).allowed, true);
  assert.equal(checkCdpMethodAllowed('Network.getCookies', enabled).allowed, true);
  assert.equal(checkCdpMethodAllowed('DOM.setFileInputFiles', enabled).allowed, true);
  assert.equal(checkCdpMethodAllowed('Browser.close', enabled).code, BridgeErrorCode.FORBIDDEN);
});

test('pairing code roundtrip and validation', () => {
  const code = encodePairingCode({
    wsUrl: 'wss://cloud.example.com/u/alice/_browser_bridge/ws',
    token: VALID_TOKEN,
    label: 'Alice Cloud',
  });
  const decoded = decodePairingCode(code);
  assert.equal(decoded.wsUrl, 'wss://cloud.example.com/u/alice/_browser_bridge/ws');
  assert.equal(decoded.token, VALID_TOKEN);
  assert.equal(decoded.label, 'Alice Cloud');

  assert.throws(() => decodePairingCode('not-a-code'));
  assert.throws(() => encodePairingCode({ wsUrl: 'https://example.com/ws', token: VALID_TOKEN }));
});

test('sanitizeDownloadFilename removes traversal and dangerous characters', () => {
  assert.equal(sanitizeDownloadFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeDownloadFilename('..hidden'), 'hidden');
  assert.equal(sanitizeDownloadFilename('report:2026?.pdf'), 'report_2026_.pdf');
  assert.equal(sanitizeDownloadFilename(''), 'download.bin');
});

test('RPC frame serialization and parsing', () => {
  assert.deepEqual(
    parseRpcFrame(JSON.stringify(createRpcRequest('1', 'tab/list', { a: 1 }))),
    { kind: 'request', id: '1', method: 'tab/list', params: { a: 1 } },
  );
  assert.deepEqual(
    parseRpcFrame(JSON.stringify(createRpcResult('1', { ok: true }))),
    { kind: 'result', id: '1', result: { ok: true } },
  );
  assert.deepEqual(
    parseRpcFrame(JSON.stringify(createRpcError('1', BridgeErrorCode.UNAUTHORIZED, 'bad token'))),
    { kind: 'error', id: '1', error: { code: 'UNAUTHORIZED', message: 'bad token', data: undefined } },
  );
  assert.deepEqual(
    parseRpcFrame(JSON.stringify(createRpcNotification('bridge/ping', { ts: 123 }))),
    { kind: 'notification', method: 'bridge/ping', params: { ts: 123 } },
  );
  assert.equal(parseRpcFrame('not json'), null);
});

test('deriveTransferBaseUrl maps ws endpoint to transfer prefix', () => {
  assert.equal(
    deriveTransferBaseUrl('wss://cloud.example.com/u/alice/_browser_bridge/ws'),
    'https://cloud.example.com/u/alice/_browser_bridge/transfer/',
  );
  assert.equal(
    deriveTransferBaseUrl('ws://127.0.0.1:3080/_browser_bridge/ws'),
    'http://127.0.0.1:3080/_browser_bridge/transfer/',
  );
});

test('Regression: isOriginBlocked normalizes trailing slashes, default ports, and path prefixes', () => {
  assert.equal(isAllowedTabUrl('https://bank.example.com/pay', ['https://bank.example.com/']).allowed, false);
  assert.equal(isAllowedTabUrl('https://bank.example.com/pay', ['https://bank.example.com:443']).allowed, false);
  assert.equal(isAllowedTabUrl('https://bank.example.com/admin', ['https://bank.example.com/admin']).allowed, false);
  assert.equal(isAllowedTabUrl('https://bank.example.com/admin/users', ['https://bank.example.com/admin/']).allowed, false);
  assert.equal(isAllowedTabUrl('https://bank.example.com/public', ['https://bank.example.com/admin']).allowed, true);
  assert.equal(isAllowedTabUrl('https://bank.example.com/administrator', ['https://bank.example.com/admin']).allowed, true);
});

test('Regression: checkCdpMethodAllowed blocks DOM/script-injection eval bypasses, DOMStorage, debug reads, nav history, and direct extension DOM.setFileInputFiles', () => {
  const defaultCaps = normalizeCapabilities({});
  for (const m of ['Page.setDocumentContent', 'DOM.setOuterHTML', 'DOM.setAttributeValue', 'DOM.setAttributesAsText', 'Debugger.evaluateOnCallFrame', 'Fetch.fulfillRequest']) {
    assert.equal(checkCdpMethodAllowed(m, defaultCaps).code, BridgeErrorCode.CAPABILITY_DISABLED, `${m} must require allowEval`);
  }
  for (const m of ['DOMStorage.getDOMStorageItems', 'DOMStorage.setDOMStorageItem', 'Network.setExtraHTTPHeaders']) {
    assert.equal(checkCdpMethodAllowed(m, defaultCaps).code, BridgeErrorCode.CAPABILITY_DISABLED, `${m} must require allowCookies`);
  }

  const noDebugCaps = normalizeCapabilities({ allowDebugRead: false });
  for (const m of ['Page.captureScreenshot', 'DOM.getOuterHTML', 'Accessibility.getFullAXTree', 'Network.getResponseBody']) {
    assert.equal(checkCdpMethodAllowed(m, noDebugCaps).code, BridgeErrorCode.CAPABILITY_DISABLED, `${m} must require allowDebugRead`);
  }

  const noNavCaps = normalizeCapabilities({ allowNavigation: false });
  assert.equal(checkCdpMethodAllowed('Page.navigateToHistoryEntry', noNavCaps).code, BridgeErrorCode.CAPABILITY_DISABLED);
  assert.equal(checkCdpMethodAllowed('Page.reload', noNavCaps).code, BridgeErrorCode.CAPABILITY_DISABLED);

  const allOn = normalizeCapabilities({ allowEval: true, allowCookies: true, allowFileTransfer: true, allowDebugRead: true, allowNavigation: true });
  assert.equal(checkCdpMethodAllowed('DOM.setFileInputFiles', allOn).allowed, true);
  assert.equal(checkCdpMethodAllowed('DOM.setFileInputFiles', allOn, { directExtensionCdp: true }).code, BridgeErrorCode.FORBIDDEN);
});

test('Regression: isAllowedTransferUrl and isExtensionOrigin enforce strict origin & path isolation', () => {
  const wsUrl = 'wss://cloud.example.com/u/alice/_browser_bridge/ws';
  assert.equal(isAllowedTransferUrl('https://cloud.example.com/u/alice/_browser_bridge/transfer/dl_123', wsUrl), true);
  assert.equal(isAllowedTransferUrl('https://evil.example.com/u/alice/_browser_bridge/transfer/dl_123', wsUrl), false);
  assert.equal(isAllowedTransferUrl('http://cloud.example.com/u/alice/_browser_bridge/transfer/dl_123', wsUrl), false);
  assert.equal(isAllowedTransferUrl('https://cloud.example.com/u/bob/_browser_bridge/transfer/dl_123', wsUrl), false);
  assert.equal(isAllowedTransferUrl('https://cloud.example.com/api/admin', wsUrl), false);
  assert.equal(isAllowedTransferUrl('https://user:pass@cloud.example.com/u/alice/_browser_bridge/transfer/dl_123', wsUrl), false);

  assert.equal(isExtensionOrigin('chrome-extension://abcdefghijklmnop'), true);
  assert.equal(isExtensionOrigin('moz-extension://12345678-1234-1234'), true);
  assert.equal(isExtensionOrigin('https://evil.example.com'), false);
});

test('v0.2.0 protocol: BRIDGE_PAUSED/DIALOG_OPEN, compareSemver, normalizeAuditEntry, and Page.printToPDF / Page.handleJavaScriptDialog gates', () => {
  assert.equal(BridgeErrorCode.BRIDGE_PAUSED, 'BRIDGE_PAUSED');
  assert.equal(BridgeErrorCode.DIALOG_OPEN, 'DIALOG_OPEN');
  assert.equal(EXTENSION_COMPAT_VERSION, '0.2.0');

  assert.equal(compareSemver('0.1.0', '0.2.0'), -1);
  assert.equal(compareSemver('0.2.0', '0.2.0'), 0);
  assert.equal(compareSemver('1.0.0', '0.2.0'), 1);
  assert.equal(compareSemver(null, '0.2.0'), -1);

  const audit = normalizeAuditEntry({
    source: 'invalid-source',
    action: 'browser_click',
    summary: 'x'.repeat(500),
    ok: false,
    errorCode: BridgeErrorCode.BRIDGE_PAUSED,
  });
  assert.equal(audit.source, 'native');
  assert.equal(audit.ok, false);
  assert.equal(audit.summary.length, 220);
  assert.equal(audit.errorCode, 'BRIDGE_PAUSED');

  const noDebug = normalizeCapabilities({ allowDebugRead: false });
  assert.equal(checkCdpMethodAllowed('Page.printToPDF', noDebug).code, BridgeErrorCode.CAPABILITY_DISABLED);
  const noInteract = normalizeCapabilities({ allowInteraction: false });
  assert.equal(checkCdpMethodAllowed('Page.handleJavaScriptDialog', noInteract).code, BridgeErrorCode.CAPABILITY_DISABLED);
});

