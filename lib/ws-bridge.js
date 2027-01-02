/**
 * BridgeSessionManager: owns the outbound WebSocket connection from the user's Chrome extension,
 * registers DSH webserver/authorize (prepend) + upgrade/transfer routes, maintains per-tab
 * Console/Network ring buffers, and serializes concurrent commands per tab.
 */
import { EventEmitter } from 'node:events';
import {
  BridgeErrorCode,
  DEFAULT_EXTENSION_CAPABILITIES,
  DEFAULT_TRANSFER_PREFIX,
  DEFAULT_WS_PATH,
  TRANSFER_TOKEN_HEADER,
  WS_SUBPROTOCOL,
  createRpcError,
  createRpcNotification,
  createRpcRequest,
  createRpcResult,
  isAllowedBridgeOrigin,
  isExtensionOrigin,
  normalizeAuditEntry,
  normalizeCapabilities,
  parseBridgeSubprotocols,
  parseRpcFrame,
} from './protocol.js';
import { acceptWebSocketUpgrade } from './rfc6455.js';

const MAX_RING_ENTRIES = 200;
const MAX_AUDIT_ENTRIES = 100;
const PAUSED_ALLOWED_METHODS = new Set(['bridge/ping', 'tab/list', 'bridge/setPaused']);
const REDACTED_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'proxy-authorization', 'x-api-key']);

function redactHeaders(headers, allowSensitive = false) {
  if (!headers || typeof headers !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!allowSensitive && REDACTED_HEADERS.has(k.toLowerCase())) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = v;
    }
  }
  return out;
}

function readSingleHeader(headers, name) {
  if (!headers) return undefined;
  if (headers instanceof Headers) {
    const val = headers.get(name);
    return val === null ? undefined : val;
  }
  const val = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(val)) return val.join(', ');
  return typeof val === 'string' ? val : undefined;
}

export class BridgeSessionManager extends EventEmitter {
  constructor({
    tokenStore,
    fileTransfer,
    wsPath = DEFAULT_WS_PATH,
    transferPathPrefix = DEFAULT_TRANSFER_PREFIX,
    defaultTimeoutMs = 30_000,
    allowMissingOrigin = false,
  }) {
    super();
    this.tokenStore = tokenStore;
    this.fileTransfer = fileTransfer;
    this.wsPath = wsPath;
    this.transferPathPrefix = transferPathPrefix;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.allowMissingOrigin = allowMissingOrigin;

    this._ws = null;
    this._connected = false;
    this._paused = false;
    this._extensionVersion = null;
    this._browserInfo = null;
    this._profileLabel = null;
    this._capabilities = normalizeCapabilities(DEFAULT_EXTENSION_CAPABILITIES);
    this._tabs = [];
    this._pending = new Map();
    this._nextRpcId = 1;
    this._tabLocks = new Map();

    // Per-tab observability ring buffers & dialog trackers
    this._consoleLogs = new Map();
    this._networkRequests = new Map();
    this._pendingDialogs = new Map();
    this._lastNetworkActivityAt = new Map();
    this._auditLogs = [];
    this._disposers = [];
  }

  /**
   * Mount onto a DSH Cordis context (webServer + webserver/authorize prepend).
   */
  mountOnWebServer(ctx) {
    const webServer = typeof ctx?.get === 'function' ? (ctx.get('webServer') ?? ctx.webServer) : ctx?.webServer;
    if (!webServer) return;

    const unsubAuth = ctx.on(
      'webserver/authorize',
      (request) => this.authorizeWebRequest(request),
      { prepend: true },
    );

    const unsubUpgrade = webServer.registerUpgrade({
      path: this.wsPath,
      auth: 'anonymous',
      handler: (req, socket, head) => this.handleUpgrade(req, socket, head),
    });

    const transferRoutePath = this.transferPathPrefix.replace(/\/+$/, '') || '/';
    const unsubTransfer = webServer.register({
      kind: 'prefix',
      path: transferRoutePath,
      auth: 'anonymous',
      handler: (req, res) => this.fileTransfer.handleHttpRequest(req, res),
    });

    this._disposers.push(unsubAuth, unsubUpgrade, unsubTransfer);
  }

  /**
   * Prepend bail listener for `webserver/authorize`: admits authenticated extension WS & transfer
   * routes BEFORE `@deepseek-ai/dsh-client-connection` rejects `chrome-extension://` Origin.
   * Returns undefined for all unrelated routes so normal DSH auth runs untouched.
   */
  authorizeWebRequest(request) {
    const pathname = request?.url?.pathname || '';
    const isWsRoute = request?.transport === 'upgrade' && pathname === this.wsPath;
    const isTransferRoute = request?.transport === 'http' && pathname.startsWith(this.transferPathPrefix);
    if (!isWsRoute && !isTransferRoute) {
      return undefined;
    }

    const host = readSingleHeader(request.headers, 'host');
    const origin = readSingleHeader(request.headers, 'origin');
    const extOrigin = isExtensionOrigin(origin);

    const secFetchSite = readSingleHeader(request.headers, 'sec-fetch-site');
    // Chrome sends `Sec-Fetch-Site: cross-site` for extension-to-remote-origin requests when
    // host_permissions are not declared. Only block cross-site requests from non-extension origins.
    if (!extOrigin && secFetchSite && secFetchSite.trim().toLowerCase() === 'cross-site') {
      return { kind: 'deny', status: 403 };
    }

    const allowMissing = isTransferRoute ? true : this.allowMissingOrigin;
    if (!isAllowedBridgeOrigin(origin, host, { allowMissingOrigin: allowMissing })) {
      return { kind: 'deny', status: 403 };
    }

    if (isWsRoute) {
      const subprotoHeader = readSingleHeader(request.headers, 'sec-websocket-protocol');
      const parsed = parseBridgeSubprotocols(subprotoHeader);
      if (!parsed.hasVersionProtocol || !parsed.token || !this.tokenStore.verify(parsed.token)) {
        return { kind: 'deny', status: 401 };
      }
      return { kind: 'allow' };
    }

    // Permit CORS preflight (OPTIONS) for verified extension/same-origin transfer requests;
    // FileTransferManager.handleHttpRequest responds with 204 and strict CORS headers.
    if (String(request.method || '').toUpperCase() === 'OPTIONS') {
      if (!origin || !isAllowedBridgeOrigin(origin, host)) {
        return { kind: 'deny', status: 403 };
      }
      return { kind: 'allow' };
    }

    const token = readSingleHeader(request.headers, TRANSFER_TOKEN_HEADER);
    if (!this.tokenStore.verify(token)) {
      return { kind: 'deny', status: 401 };
    }
    return { kind: 'allow' };
  }

  /**
   * Handle an admitted HTTP Upgrade on `/_browser_bridge/ws`.
   */
  handleUpgrade(req, socket, head) {
    const host = readSingleHeader(req.headers, 'host');
    const origin = readSingleHeader(req.headers, 'origin');
    if (!isAllowedBridgeOrigin(origin, host, { allowMissingOrigin: this.allowMissingOrigin })) {
      socket.write('HTTP/1.1 403 Forbidden\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const parsed = parseBridgeSubprotocols(readSingleHeader(req.headers, 'sec-websocket-protocol'));
    if (!parsed.hasVersionProtocol || !parsed.token || !this.tokenStore.verify(parsed.token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // Echo ONLY the protocol version string, NEVER echo the auth token subprotocol.
    const ws = acceptWebSocketUpgrade(req, socket, head, { selectedProtocol: WS_SUBPROTOCOL });
    if (!ws) return;

    if (this._ws && this._ws !== ws) {
      this._ws.close(4001, 'replaced by newer connection');
    }
    this._ws = ws;
    this._connected = true;

    ws.on('message', (data) => {
      if (typeof data === 'string') {
        this._handleIncomingText(ws, data).catch(() => {});
      }
    });
    ws.on('close', () => {
      if (this._ws === ws) {
        this._ws = null;
        this._connected = false;
        this._tabs = [];
        this._pendingDialogs.clear();
        this._rejectAllPending(BridgeErrorCode.EXTENSION_DISCONNECTED, 'Chrome extension disconnected');
        this.emit('status', this.getStatus());
      }
    });
    ws.on('error', () => {
      ws.close(1011, 'socket error');
    });

    this.emit('status', this.getStatus());
  }

  disconnectClient(code = 4003, reason = 'token rotated or revoked') {
    if (this._ws) {
      this._ws.close(code, reason);
      this._ws = null;
    }
    this._connected = false;
    this._tabs = [];
    this._pendingDialogs.clear();
    this._rejectAllPending(BridgeErrorCode.EXTENSION_DISCONNECTED, reason);
    this.emit('status', this.getStatus());
  }

  isConnected() {
    return this._connected && Boolean(this._ws) && this._ws.readyState === 1;
  }

  isPaused() {
    return Boolean(this._paused);
  }

  async setPaused(paused) {
    const nextPaused = Boolean(paused);
    if (this.isConnected()) {
      await this.request('bridge/setPaused', { paused: nextPaused });
    }
    this._paused = nextPaused;
    this.recordAudit({
      source: 'admin',
      action: nextPaused ? 'bridge_pause' : 'bridge_resume',
      target: 'bridge',
      ok: true,
      summary: nextPaused ? '已通过 DSH 面板暂停托管' : '已通过 DSH 面板恢复托管',
    });
    this.emit('status', this.getStatus());
    return { paused: this._paused };
  }

  getCapabilities() {
    return { ...this._capabilities, blockedOriginPatterns: [...this._capabilities.blockedOriginPatterns] };
  }

  getTabs() {
    return this._tabs.map((t) => {
      const pendingDialog = this._pendingDialogs.get(t.tabId) || null;
      return {
        ...t,
        ...(pendingDialog ? { pendingDialog: { ...pendingDialog } } : {}),
      };
    });
  }

  getPendingDialog(tabId) {
    const d = this._pendingDialogs.get(Number(tabId));
    return d ? { ...d } : null;
  }

  clearPendingDialog(tabId) {
    this._pendingDialogs.delete(Number(tabId));
  }

  getLastNetworkActivityAt(tabId) {
    return this._lastNetworkActivityAt.get(Number(tabId)) || 0;
  }

  recordAudit(entry, { pushToExtension = true } = {}) {
    const normalized = normalizeAuditEntry(entry);
    this._auditLogs.unshift(normalized);
    if (this._auditLogs.length > MAX_AUDIT_ENTRIES) {
      this._auditLogs.length = MAX_AUDIT_ENTRIES;
    }
    if (pushToExtension && this.isConnected()) {
      this.notify('bridge/audit', normalized);
    }
    this.emit('audit', normalized);
    return normalized;
  }

  getAuditLogs({ limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 50, MAX_AUDIT_ENTRIES));
    return this._auditLogs.slice(0, cap).map((e) => ({ ...e }));
  }

  async runDiagnostics() {
    const connected = this.isConnected();
    let pingOk = false;
    let rttMs = null;
    let pingError = null;
    if (connected) {
      const started = Date.now();
      try {
        await this.request('bridge/ping', {}, { timeoutMs: 5000 });
        pingOk = true;
        rttMs = Date.now() - started;
      } catch (err) {
        pingError = err?.message || String(err);
      }
    }
    return {
      ts: Date.now(),
      connected,
      paused: this._paused,
      pingOk,
      rttMs,
      pingError,
      extensionVersion: this._extensionVersion,
      profileLabel: this._profileLabel,
      browserInfo: this._browserInfo,
      tabCount: this._tabs.length,
      openDialogTabs: [...this._pendingDialogs.keys()],
      capabilities: this.getCapabilities(),
    };
  }

  getStatus() {
    return {
      connected: this.isConnected(),
      paused: this._paused,
      extensionVersion: this._extensionVersion,
      profileLabel: this._profileLabel,
      browserInfo: this._browserInfo,
      capabilities: this.getCapabilities(),
      tabs: this.getTabs(),
      token: this.tokenStore.getMetadata(),
    };
  }

  /**
   * Serialize execution per tab so concurrent multi-Session tool calls never interleave CDP state.
   */
  async withTabLock(tabId, fn) {
    const key = Number(tabId);
    const prev = this._tabLocks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((r) => { release = r; });
    const tail = prev.then(() => next);
    this._tabLocks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._tabLocks.get(key) === tail) {
        this._tabLocks.delete(key);
      }
    }
  }

  notify(method, params) {
    if (!this.isConnected()) return false;
    return this._ws.sendText(JSON.stringify(createRpcNotification(method, params)));
  }

  async request(method, params, opts = {}) {
    if (!this.isConnected()) {
      const err = new Error('Chrome extension is not connected. Pair and connect DSH Browser Bridge first.');
      err.code = BridgeErrorCode.EXTENSION_DISCONNECTED;
      throw err;
    }
    if (this._paused && !PAUSED_ALLOWED_METHODS.has(method)) {
      const err = new Error('DSH Browser Bridge is currently paused by the user. Resume it in the Chrome extension or DSH panel.');
      err.code = BridgeErrorCode.BRIDGE_PAUSED;
      throw err;
    }
    const id = `srv_${Date.now()}_${this._nextRpcId++}`;
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        this._pending.delete(id);
      };
      const onAbort = () => {
        cleanup();
        const err = new Error(`RPC "${method}" aborted`);
        err.code = BridgeErrorCode.TIMEOUT;
        reject(err);
      };
      const timer = setTimeout(() => {
        cleanup();
        const err = new Error(`RPC "${method}" timed out after ${timeoutMs}ms`);
        err.code = BridgeErrorCode.TIMEOUT;
        reject(err);
      }, timeoutMs);
      if (opts.signal) {
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      this._pending.set(id, {
        resolve: (val) => {
          cleanup();
          if (method === 'tab/create' && typeof val?.tabId === 'number') {
            if (!this._tabs.some((t) => t.tabId === val.tabId)) {
              this._tabs = [...this._tabs, val];
            }
          } else if (method === 'tab/close' && typeof val?.tabId === 'number') {
            this._tabs = this._tabs.filter((t) => t.tabId !== val.tabId);
            this._pendingDialogs.delete(val.tabId);
          } else if (method === 'tab/list' && Array.isArray(val?.tabs)) {
            this._tabs = val.tabs;
          }
          resolve(val);
        },
        reject: (err) => { cleanup(); reject(err); },
      });

      const sent = this._ws.sendText(JSON.stringify(createRpcRequest(id, method, params)));
      if (!sent) {
        cleanup();
        const err = new Error('Failed to send RPC frame: socket closed');
        err.code = BridgeErrorCode.EXTENSION_DISCONNECTED;
        reject(err);
      }
    });
  }

  getConsoleLogs(tabId, { level, limit = 100, clear = false } = {}) {
    const entries = this._consoleLogs.get(tabId) || [];
    const filtered = level ? entries.filter((e) => e.level === level) : entries;
    const result = filtered.slice(-Math.max(1, Math.min(limit, MAX_RING_ENTRIES)));
    if (clear) this._consoleLogs.set(tabId, []);
    return result;
  }

  getNetworkRequests(
    tabId,
    { limit = 100, clear = false, includeSensitiveHeaders = false, urlFilter, statusMin, statusMax, failedOnly = false } = {},
  ) {
    const entries = this._networkRequests.get(tabId) || [];
    let filtered = entries;
    if (typeof urlFilter === 'string' && urlFilter.trim()) {
      const needle = urlFilter.trim().toLowerCase();
      filtered = filtered.filter((e) => String(e.url || '').toLowerCase().includes(needle));
    }
    if (typeof statusMin === 'number' && Number.isFinite(statusMin)) {
      filtered = filtered.filter((e) => typeof e.status === 'number' && e.status >= statusMin);
    }
    if (typeof statusMax === 'number' && Number.isFinite(statusMax)) {
      filtered = filtered.filter((e) => typeof e.status === 'number' && e.status <= statusMax);
    }
    if (failedOnly) {
      filtered = filtered.filter((e) => e.failed || (typeof e.status === 'number' && e.status >= 400));
    }
    const slice = filtered.slice(-Math.max(1, Math.min(limit, MAX_RING_ENTRIES))).map((e) => ({
      ...e,
      requestHeaders: redactHeaders(e.requestHeaders, includeSensitiveHeaders),
      responseHeaders: redactHeaders(e.responseHeaders, includeSensitiveHeaders),
    }));
    if (clear) this._networkRequests.set(tabId, []);
    return slice;
  }

  async _handleIncomingText(ws, text) {
    const frame = parseRpcFrame(text);
    if (!frame) return;

    if (frame.kind === 'result' || frame.kind === 'error') {
      const pending = this._pending.get(frame.id);
      if (!pending) return;
      if (frame.kind === 'result') {
        pending.resolve(frame.result);
      } else {
        const err = new Error(frame.error.message || 'remote extension error');
        err.code = frame.error.code || BridgeErrorCode.INTERNAL_ERROR;
        err.data = frame.error.data;
        pending.reject(err);
      }
      return;
    }

    if (frame.kind === 'request') {
      await this._handleExtensionRequest(ws, frame.id, frame.method, frame.params);
      return;
    }

    if (frame.kind === 'notification') {
      this._handleExtensionNotification(frame.method, frame.params);
    }
  }

  async _handleExtensionRequest(ws, id, method, params) {
    try {
      if (method === 'file/requestUploadTicket') {
        const { transferId, ticket } = this.fileTransfer.createUploadTicket(params ?? {});
        ws.sendText(JSON.stringify(createRpcResult(id, { transferId, ticket })));
        return;
      }
      ws.sendText(JSON.stringify(createRpcError(id, BridgeErrorCode.INVALID_PARAMS, `Unknown server method "${method}"`)));
    } catch (err) {
      ws.sendText(JSON.stringify(createRpcError(id, err?.code || BridgeErrorCode.INTERNAL_ERROR, err?.message || String(err))));
    }
  }

  _handleExtensionNotification(method, params) {
    switch (method) {
      case 'bridge/ping':
        this.notify('bridge/pong', { ts: Date.now() });
        return;
      case 'bridge/hello':
        this._extensionVersion = params?.extensionVersion ?? null;
        this._browserInfo = params?.browserInfo ?? null;
        this._profileLabel = typeof params?.profileLabel === 'string' ? params.profileLabel : null;
        this._paused = Boolean(params?.paused);
        this._capabilities = normalizeCapabilities(params?.capabilities);
        this._tabs = Array.isArray(params?.tabs) ? params.tabs : [];
        this.emit('status', this.getStatus());
        return;
      case 'bridge/capabilitiesChanged':
        this._capabilities = normalizeCapabilities(params?.capabilities);
        this.emit('status', this.getStatus());
        return;
      case 'bridge/pauseChanged':
        this._paused = Boolean(params?.paused);
        this.recordAudit(
          {
            source: 'extension',
            action: this._paused ? 'bridge_pause' : 'bridge_resume',
            target: 'extension',
            ok: true,
            summary: this._paused ? '扩展端已暂停托管（调试器已卸载）' : '扩展端已恢复托管',
          },
          { pushToExtension: false },
        );
        this.emit('status', this.getStatus());
        return;
      case 'tab/updated':
      case 'tab/removed':
        if (Array.isArray(params?.tabs)) {
          this._tabs = params.tabs;
        }
        if (method === 'tab/removed' && typeof params?.tabId === 'number') {
          this._consoleLogs.delete(params.tabId);
          this._networkRequests.delete(params.tabId);
          this._pendingDialogs.delete(params.tabId);
          this._lastNetworkActivityAt.delete(params.tabId);
        }
        this.emit('tabsChanged', this.getTabs());
        this.emit('status', this.getStatus());
        return;
      case 'file/chunk':
        try {
          this.fileTransfer.receiveChunkFromExtension(params ?? {});
        } catch {
          // Recorded on finalize mismatch.
        }
        return;
      case 'file/capturedDownload':
        try {
          const entry = this.fileTransfer.recordCapturedDownload(params ?? {});
          this.emit('capturedDownload', entry);
        } catch {
          // Ignore malformed capture.
        }
        return;
      case 'cdp/event':
        this._recordCdpObservability(params);
        this.emit('cdpEvent', this._sanitizeCdpEventForRelay(params));
        return;
      case 'cdp/detached':
        if (typeof params?.tabId === 'number') {
          this._pendingDialogs.delete(params.tabId);
        }
        this.emit('cdpDetached', params);
        return;
      default:
        return;
    }
  }

  _sanitizeCdpEventForRelay(ev) {
    if (!ev || typeof ev !== 'object' || this._capabilities.allowCookies) return ev;
    const method = ev.method;
    const params = ev.params;
    if (!params || typeof params !== 'object') return ev;

    if (method === 'Network.requestWillBeSent' && params.request?.headers) {
      return {
        ...ev,
        params: {
          ...params,
          request: {
            ...params.request,
            headers: redactHeaders(params.request.headers, false),
          },
        },
      };
    }
    if (method === 'Network.responseReceived' && params.response?.headers) {
      return {
        ...ev,
        params: {
          ...params,
          response: {
            ...params.response,
            headers: redactHeaders(params.response.headers, false),
          },
        },
      };
    }
    if (
      (method === 'Network.requestWillBeSentExtraInfo' || method === 'Network.responseReceivedExtraInfo') &&
      params.headers
    ) {
      return {
        ...ev,
        params: {
          ...params,
          headers: redactHeaders(params.headers, false),
          ...(Array.isArray(params.associatedCookies) ? { associatedCookies: [] } : {}),
          ...(typeof params.headersText === 'string' ? { headersText: '[REDACTED]' } : {}),
        },
      };
    }
    return ev;
  }

  _recordCdpObservability(ev) {
    const tabId = ev?.tabId;
    const method = ev?.method;
    const params = ev?.params;
    if (typeof tabId !== 'number' || typeof method !== 'string') return;

    if (method === 'Page.javascriptDialogOpening') {
      this._pendingDialogs.set(tabId, {
        type: params?.type || 'alert',
        message: String(params?.message || '').slice(0, 1000),
        defaultPrompt: typeof params?.defaultPrompt === 'string' ? params.defaultPrompt.slice(0, 500) : '',
        url: typeof params?.url === 'string' ? params.url : '',
        hasBrowserHandler: Boolean(params?.hasBrowserHandler),
        openedAt: Date.now(),
      });
      this.emit('status', this.getStatus());
      return;
    }

    if (method === 'Page.javascriptDialogClosed') {
      this._pendingDialogs.delete(tabId);
      this.emit('status', this.getStatus());
      return;
    }

    if (method === 'Runtime.consoleAPICalled') {
      const list = this._consoleLogs.get(tabId) || [];
      const text = Array.isArray(params?.args)
        ? params.args.map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type)).join(' ')
        : '';
      list.push({
        level: params?.type || 'log',
        text: text.slice(0, 2000),
        timestamp: params?.timestamp || Date.now(),
      });
      if (list.length > MAX_RING_ENTRIES) list.shift();
      this._consoleLogs.set(tabId, list);
      return;
    }

    if (method === 'Log.entryAdded' && params?.entry) {
      const list = this._consoleLogs.get(tabId) || [];
      list.push({
        level: params.entry.level || 'info',
        text: String(params.entry.text || '').slice(0, 2000),
        source: params.entry.source,
        url: params.entry.url,
        timestamp: params.entry.timestamp || Date.now(),
      });
      if (list.length > MAX_RING_ENTRIES) list.shift();
      this._consoleLogs.set(tabId, list);
      return;
    }

    if (method === 'Network.requestWillBeSent' && params?.requestId) {
      const now = Date.now();
      this._lastNetworkActivityAt.set(tabId, now);
      const list = this._networkRequests.get(tabId) || [];
      list.push({
        requestId: params.requestId,
        url: params.request?.url || '',
        method: params.request?.method || 'GET',
        type: params.type || 'Other',
        status: null,
        statusText: '',
        mimeType: null,
        requestHeaders: params.request?.headers || {},
        responseHeaders: {},
        failed: false,
        errorText: null,
        encodedDataLength: 0,
        startedAt: now,
        finishedAt: null,
        durationMs: null,
        timestamp: params.wallTime || now / 1000,
      });
      if (list.length > MAX_RING_ENTRIES) list.shift();
      this._networkRequests.set(tabId, list);
      return;
    }

    if (method === 'Network.responseReceived' && params?.requestId) {
      const now = Date.now();
      this._lastNetworkActivityAt.set(tabId, now);
      const list = this._networkRequests.get(tabId) || [];
      const item = list.find((r) => r.requestId === params.requestId);
      if (item) {
        item.status = params.response?.status ?? null;
        item.statusText = params.response?.statusText || '';
        item.mimeType = params.response?.mimeType ?? null;
        item.responseHeaders = params.response?.headers || {};
      }
      return;
    }

    if (method === 'Network.loadingFinished' && params?.requestId) {
      const now = Date.now();
      this._lastNetworkActivityAt.set(tabId, now);
      const list = this._networkRequests.get(tabId) || [];
      const item = list.find((r) => r.requestId === params.requestId);
      if (item) {
        item.finishedAt = now;
        item.durationMs = item.startedAt ? Math.max(0, now - item.startedAt) : null;
        if (typeof params.encodedDataLength === 'number') {
          item.encodedDataLength = params.encodedDataLength;
        }
      }
      return;
    }

    if (method === 'Network.loadingFailed' && params?.requestId) {
      const now = Date.now();
      this._lastNetworkActivityAt.set(tabId, now);
      const list = this._networkRequests.get(tabId) || [];
      const item = list.find((r) => r.requestId === params.requestId);
      if (item) {
        item.failed = true;
        item.errorText = params.errorText || 'failed';
        item.finishedAt = now;
        item.durationMs = item.startedAt ? Math.max(0, now - item.startedAt) : null;
      }
    }
  }

  _rejectAllPending(code, message) {
    for (const pending of this._pending.values()) {
      const err = new Error(message);
      err.code = code;
      pending.reject(err);
    }
    this._pending.clear();
  }

  dispose() {
    this.disconnectClient(1001, 'plugin shutting down');
    for (const dispose of this._disposers.splice(0)) {
      try { dispose(); } catch { /* ignore */ }
    }
  }
}
