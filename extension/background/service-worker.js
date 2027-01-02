/**
 * Manifest V3 Service Worker entrypoint for DSH Browser Bridge (v0.2.0).
 * - Registers all chrome.* listeners synchronously at top level.
 * - Persists all state to chrome.storage.local / chrome.storage.session.
 * - Supports multi-profile DSH connections, hard-pause kill switch, real-time audit sync,
 *   context menu + global shortcut tab authorization, and fixed trusted page helpers.
 */
import {
  BridgeErrorCode,
  createRpcError,
  createRpcNotification,
  createRpcRequest,
  createRpcResult,
  decodePairingCode,
  isAllowedTabUrl,
  isValidBridgeTokenFormat,
  parseRpcFrame,
} from '../shared/protocol.js';
import {
  appendRecentAudit,
  deleteProfile,
  getLocalConfig,
  getSessionState,
  patchLocalConfig,
  patchSessionState,
  renameProfile,
  switchProfile,
  upsertProfile,
} from './storage.js';
import { createTabGroupManager } from './tab-group-manager.js';
import { createDebuggerDriver } from './debugger-driver.js';
import { createExtensionFileTransfer } from './file-transfer.js';
import { createPageHelpers } from './page-helpers.js';

const OFFSCREEN_URL = 'offscreen/offscreen.html';
const WATCHDOG_ALARM = 'dsh-bridge-watchdog';
const CONTEXT_MENU_TOGGLE_TAB = 'dsh-toggle-authorize-tab';
const CONTEXT_MENU_TOGGLE_PAUSE = 'dsh-toggle-pause-bridge';

const PAUSED_ALLOWED_RPC_METHODS = new Set(['bridge/ping', 'tab/list', 'bridge/setPaused']);

const tabManager = createTabGroupManager(chrome);
const debuggerDriver = createDebuggerDriver(chrome, tabManager);
const pageHelpers = createPageHelpers({ tabManager, debuggerDriver });

// Pending RPC requests initiated by the extension toward remote DSH (e.g. file/requestUploadTicket).
const pendingRemoteCalls = new Map();
let nextClientRpcId = 1;

// In-memory single-flight guard so concurrent callers await offscreen creation instead of racing
// or getting permanently stuck if Chrome terminates the Service Worker mid-creation.
let offscreenCreatePromise = null;

async function hasOffscreenDocument() {
  if (typeof chrome.runtime.getContexts !== 'function') return false;
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return Array.isArray(existing) && existing.length > 0;
}

async function ensureOffscreenDocument() {
  if (offscreenCreatePromise) {
    return offscreenCreatePromise;
  }

  if (await hasOffscreenDocument()) {
    await patchSessionState({ offscreenState: 'ready' });
    return;
  }

  offscreenCreatePromise = (async () => {
    await patchSessionState({ offscreenState: 'creating' });
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: ['WORKERS'],
        justification: 'Maintain persistent WebSocket connection and streaming file transfers with DSH server.',
      });
      await patchSessionState({ offscreenState: 'ready' });
    } catch (err) {
      const msg = err?.message || String(err);
      if (msg.includes('Only a single offscreen document')) {
        await patchSessionState({ offscreenState: 'ready' });
      } else {
        await patchSessionState({ offscreenState: 'idle' });
        throw err;
      }
    }
  })();

  try {
    await offscreenCreatePromise;
  } finally {
    offscreenCreatePromise = null;
  }
}

async function sendToOffscreen(message) {
  await ensureOffscreenDocument();
  return chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
}

async function sendWsFrame(frame) {
  await sendToOffscreen({ type: 'OFFSCREEN_WS_SEND', text: JSON.stringify(frame) });
}

async function notifyRemote(method, params) {
  await sendWsFrame(createRpcNotification(method, params));
}

async function requestRemote(method, params, timeoutMs = 20_000) {
  const id = `ext_${Date.now()}_${nextClientRpcId++}`;
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRemoteCalls.delete(id);
      reject(new Error(`remote RPC "${method}" timed out`));
    }, timeoutMs);
    pendingRemoteCalls.set(id, {
      resolve: (val) => { clearTimeout(timer); resolve(val); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });
  });
  await sendWsFrame(createRpcRequest(id, method, params));
  return promise;
}

const fileTransfer = createExtensionFileTransfer({
  chromeApi: chrome,
  tabManager,
  debuggerDriver,
  sendToOffscreen,
});

async function updateBadge(state, tabCount = 0, paused = false) {
  if (paused && state === 'connected') {
    await chrome.action.setBadgeText({ text: 'PAUSE' });
    await chrome.action.setBadgeBackgroundColor({ color: '#EA580C' });
    return;
  }
  const map = {
    connected: { text: tabCount > 0 ? String(tabCount) : 'ON', color: '#16A34A' },
    connecting: { text: '...', color: '#2563EB' },
    sleeping: { text: 'ZZZ', color: '#D97706' },
    auth_error: { text: 'ERR', color: '#DC2626' },
    disconnected: { text: '', color: '#64748B' },
  };
  const cfg = map[state] || map.disconnected;
  await chrome.action.setBadgeText({ text: cfg.text });
  await chrome.action.setBadgeBackgroundColor({ color: cfg.color });
}

function setupContextMenus() {
  if (!chrome.contextMenus || typeof chrome.contextMenus.create !== 'function') return;
  const ignoreLastError = () => {
    void chrome.runtime?.lastError;
  };
  try {
    chrome.contextMenus.removeAll?.(() => {
      ignoreLastError();
      try {
        chrome.contextMenus.create(
          {
            id: CONTEXT_MENU_TOGGLE_TAB,
            title: '加入 / 移出 DSH 托管标签组',
            contexts: ['page', 'frame', 'selection', 'link'],
          },
          ignoreLastError,
        );
        chrome.contextMenus.create(
          {
            id: CONTEXT_MENU_TOGGLE_PAUSE,
            title: '暂停 / 恢复 DSH 浏览器托管',
            contexts: ['page', 'action'],
          },
          ignoreLastError,
        );
      } catch {
        // Ignore duplicate menu registration errors.
      }
    });
  } catch {
    // Ignore environments without contextMenus.
  }
}

async function broadcastHello() {
  const [config, session, tabs] = await Promise.all([
    getLocalConfig(),
    getSessionState(),
    tabManager.listAuthorizedTabs(),
  ]);
  await patchLocalConfig({ lastConnectedAt: Date.now() }).catch(() => {});
  await notifyRemote('bridge/hello', {
    extensionVersion: chrome.runtime.getManifest().version,
    browserInfo: navigator.userAgent,
    capabilities: config.capabilities,
    paused: Boolean(session.paused),
    profileLabel: config.label,
    tabs,
  });
  await updateBadge('connected', tabs.length, Boolean(session.paused));
}

async function setPaused(paused, source = 'extension') {
  const nextPaused = Boolean(paused);
  if (nextPaused) {
    // Hard kill switch: immediately detach all debuggers so Chrome's debugging infobar disappears right away,
    // while preserving the WebSocket pairing and the blue DSH tab group.
    await debuggerDriver.detachAll();
  }
  const session = await patchSessionState({ paused: nextPaused });
  const tabs = await tabManager.listAuthorizedTabs();
  await updateBadge(session.connectionState, tabs.length, nextPaused);
  if (session.connectionState === 'connected') {
    await notifyRemote('bridge/pauseChanged', { paused: nextPaused }).catch(() => {});
    await notifyRemote('tab/updated', { tabs }).catch(() => {});
  }
  await appendRecentAudit({
    source,
    action: nextPaused ? 'bridge_pause' : 'bridge_resume',
    target: 'extension',
    ok: true,
    summary: nextPaused ? '已暂停托管并卸载全部调试器' : '已恢复托管',
  });
  return { ok: true, paused: nextPaused, tabs };
}

async function toggleAuthorizeTabById(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const managedGroupId = await tabManager.findManagedGroupId();
  const inGroup = managedGroupId !== null && tab.groupId === managedGroupId;
  let action;
  if (inGroup) {
    await debuggerDriver.detachTab(tabId);
    await tabManager.unauthorizeTab(tabId);
    action = 'unauthorize';
  } else {
    await tabManager.authorizeTab(tabId);
    action = 'authorize';
  }
  const [tabs, session] = await Promise.all([tabManager.listAuthorizedTabs(), getSessionState()]);
  if (session.connectionState === 'connected') {
    await updateBadge('connected', tabs.length, Boolean(session.paused));
    await notifyRemote('tab/updated', { tabs }).catch(() => {});
  }
  await appendRecentAudit({
    source: 'extension',
    action: action === 'authorize' ? 'tab_authorize' : 'tab_unauthorize',
    target: tab.url || `tab#${tabId}`,
    tabId,
    ok: true,
    summary: action === 'authorize' ? `已加入 DSH 组：${tab.title || tab.url}` : `已移出 DSH 组：${tab.title || tab.url}`,
  });
  return { ok: true, action, tabId, tabs };
}

async function connectBridge() {
  const config = await getLocalConfig();
  if (!config.wsUrl || !isValidBridgeTokenFormat(config.token)) {
    await patchSessionState({ connectionState: 'disconnected', lastError: 'Missing valid wsUrl or token' });
    await updateBadge('disconnected');
    return { ok: false, error: 'Missing valid wsUrl or token' };
  }
  await patchLocalConfig({ desiredConnected: true });
  await patchSessionState({ connectionState: 'connecting', lastError: '' });
  await updateBadge('connecting');
  await sendToOffscreen({
    type: 'OFFSCREEN_WS_CONNECT',
    wsUrl: config.wsUrl,
    token: config.token,
    autoReconnect: config.autoReconnect,
  });
  return { ok: true };
}

async function disconnectBridge() {
  await patchLocalConfig({ desiredConnected: false });
  await debuggerDriver.detachAll();
  try {
    await sendToOffscreen({ type: 'OFFSCREEN_WS_DISCONNECT' });
  } catch {
    // Offscreen may not exist.
  }
  await patchSessionState({ connectionState: 'disconnected', lastError: '' });
  await updateBadge('disconnected');
  return { ok: true };
}

async function dispatchRemoteRequest(id, method, params) {
  const startedAt = Date.now();
  try {
    const session = await getSessionState();
    if (session.paused && !PAUSED_ALLOWED_RPC_METHODS.has(method)) {
      const err = new Error('DSH Browser Bridge is currently paused by the user. Resume it in the Chrome extension or DSH panel.');
      err.code = BridgeErrorCode.BRIDGE_PAUSED;
      throw err;
    }

    let result;
    switch (method) {
      case 'bridge/ping':
        result = { ts: Date.now(), paused: Boolean(session.paused), extensionVersion: chrome.runtime.getManifest().version };
        break;
      case 'bridge/setPaused':
        result = await setPaused(Boolean(params?.paused), 'admin');
        break;
      case 'tab/list':
        result = { tabs: await tabManager.listAuthorizedTabs(), paused: Boolean(session.paused) };
        break;
      case 'tab/create':
        result = await tabManager.createAuthorizedTab(params?.url, params?.active ?? true);
        break;
      case 'tab/close':
        result = await tabManager.closeAuthorizedTab(params?.tabId);
        break;
      case 'tab/activate':
        result = await tabManager.activateAuthorizedTab(params?.tabId);
        break;
      case 'tab/detach':
        await debuggerDriver.detachTab(params?.tabId);
        await tabManager.unauthorizeTab(params?.tabId);
        result = { detached: true, tabId: params?.tabId };
        break;
      case 'cdp/attach':
        result = await debuggerDriver.attachTab(params?.tabId);
        break;
      case 'cdp/detach':
        result = await debuggerDriver.detachTab(params?.tabId);
        break;
      case 'cdp/send':
        result = await debuggerDriver.sendCommand(
          params?.tabId,
          params?.method,
          params?.params ?? {},
          { cdpSessionId: params?.cdpSessionId },
        );
        break;
      case 'page/extractText':
        result = await pageHelpers.extractText(params ?? {});
        break;
      case 'page/selectOption':
        result = await pageHelpers.selectOption(params ?? {});
        break;
      case 'page/pierceQuery':
        result = await pageHelpers.pierceQuery(params ?? {});
        break;
      case 'file/chunk':
        result = fileTransfer.receiveChunk(params ?? {});
        break;
      case 'file/uploadToElement':
        result = await fileTransfer.uploadToElement(params ?? {});
        break;
      case 'file/downloadFallback':
        result = await fileTransfer.downloadFallback(params ?? {});
        break;
      case 'file/enableDownloadCapture':
        result = await fileTransfer.enableDownloadCapture(params?.tabId);
        break;
      case 'file/disableDownloadCapture':
        result = await fileTransfer.disableDownloadCapture(params?.tabId);
        break;
      default: {
        const err = new Error(`Unsupported RPC method "${method}"`);
        err.code = BridgeErrorCode.INVALID_PARAMS;
        throw err;
      }
    }

    if (session.remoteMode === 'cdp-relay' && method === 'cdp/send' && typeof params?.method === 'string') {
      const m = params.method;
      if (
        m.startsWith('Page.navigate') ||
        m.startsWith('Input.') ||
        m === 'Runtime.evaluate' ||
        m === 'Page.printToPDF' ||
        m === 'Page.captureScreenshot' ||
        m === 'Network.getCookies'
      ) {
        await appendRecentAudit({
          source: 'cdp-relay',
          action: m,
          target: `tab#${params?.tabId ?? '?'}`,
          tabId: typeof params?.tabId === 'number' ? params.tabId : undefined,
          ok: true,
          durationMs: Date.now() - startedAt,
          summary: `CDP ${m}`,
        });
      }
    }

    await sendWsFrame(createRpcResult(id, result));
  } catch (err) {
    const code = err?.code || BridgeErrorCode.INTERNAL_ERROR;
    const message = err?.message || String(err);
    if (code === BridgeErrorCode.BRIDGE_PAUSED || code === BridgeErrorCode.CAPABILITY_DISABLED || code === BridgeErrorCode.FORBIDDEN) {
      await appendRecentAudit({
        source: 'extension',
        action: method === 'cdp/send' && params?.method ? `cdp:${params.method}` : method,
        target: typeof params?.tabId === 'number' ? `tab#${params.tabId}` : 'bridge',
        tabId: typeof params?.tabId === 'number' ? params.tabId : undefined,
        ok: false,
        durationMs: Date.now() - startedAt,
        summary: message.slice(0, 180),
        errorCode: code,
      }).catch(() => {});
    }
    await sendWsFrame(createRpcError(id, code, message, err?.data));
  }
}

async function handleIncomingWsText(text) {
  const frame = parseRpcFrame(text);
  if (!frame) return;

  if (frame.kind === 'request') {
    await dispatchRemoteRequest(frame.id, frame.method, frame.params);
    return;
  }
  if (frame.kind === 'notification') {
    if (frame.method === 'bridge/ping') {
      await notifyRemote('bridge/pong', { ts: Date.now() });
    } else if (frame.method === 'bridge/modeChanged' && typeof frame.params?.mode === 'string') {
      await patchSessionState({ remoteMode: frame.params.mode });
    } else if (frame.method === 'bridge/audit' && frame.params) {
      await appendRecentAudit(frame.params);
    } else if (frame.method === 'file/chunk') {
      fileTransfer.receiveChunk(frame.params ?? {});
    }
    return;
  }
  if (frame.kind === 'result' || frame.kind === 'error') {
    const pending = pendingRemoteCalls.get(frame.id);
    if (!pending) return;
    pendingRemoteCalls.delete(frame.id);
    if (frame.kind === 'result') pending.resolve(frame.result);
    else pending.reject(new Error(`${frame.error.code}: ${frame.error.message}`));
  }
}

// ── Top-level MV3 Event Registrations ────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
  setupContextMenus();
  const config = await getLocalConfig();
  if (config.desiredConnected && config.wsUrl && config.token) {
    await connectBridge().catch(() => {});
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
  setupContextMenus();
  const config = await getLocalConfig();
  if (config.desiredConnected && config.autoReconnect && config.wsUrl && config.token) {
    await connectBridge().catch(() => {});
  }
});

if (chrome.contextMenus?.onClicked?.addListener) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId === CONTEXT_MENU_TOGGLE_TAB && typeof tab?.id === 'number') {
      await toggleAuthorizeTabById(tab.id).catch(() => {});
    } else if (info.menuItemId === CONTEXT_MENU_TOGGLE_PAUSE) {
      const session = await getSessionState();
      await setPaused(!session.paused, 'extension').catch(() => {});
    }
  });
}

if (chrome.commands?.onCommand?.addListener) {
  chrome.commands.onCommand.addListener(async (command) => {
    if (command === 'toggle-authorize-tab') {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (typeof active?.id === 'number') {
        await toggleAuthorizeTabById(active.id).catch(() => {});
      }
    } else if (command === 'toggle-pause-bridge') {
      const session = await getSessionState();
      await setPaused(!session.paused, 'extension').catch(() => {});
    }
  });
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== WATCHDOG_ALARM) return;
  const [config, session, offscreenAlive] = await Promise.all([
    getLocalConfig(),
    getSessionState(),
    hasOffscreenDocument().catch(() => false),
  ]);
  if (!config.desiredConnected || !config.autoReconnect) return;
  if (session.connectionState === 'auth_error') return;
  if (session.connectionState === 'disconnected' || !offscreenAlive) {
    await connectBridge().catch(() => {});
  }
});

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  const tabId = source?.tabId;
  if (typeof tabId !== 'number') return;

  const session = await getSessionState();
  if (!session.attachedTabIds.includes(tabId)) return;

  if (method === 'Fetch.requestPaused') {
    await fileTransfer.handleFetchPaused(tabId, params, notifyRemote, requestRemote).catch(() => {});
    return;
  }
  if (method === 'Page.downloadWillBegin' && typeof params?.url === 'string' && params.url.startsWith('blob:')) {
    await fileTransfer
      .captureBlobDownload(tabId, params.url, params.suggestedFilename, notifyRemote, requestRemote)
      .catch(() => {});
  }

  if (session.connectionState !== 'connected') return;
  await notifyRemote('cdp/event', {
    tabId,
    cdpSessionId: source.sessionId,
    method,
    params,
  }).catch(() => {});
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  const tabId = source?.tabId;
  if (typeof tabId !== 'number') return;
  await debuggerDriver.markAttached(tabId, false);
  const session = await getSessionState();
  if (session.connectionState === 'connected') {
    await notifyRemote('cdp/detached', { tabId, reason }).catch(() => {});
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const [session, config, managedGroupId] = await Promise.all([
    getSessionState(),
    getLocalConfig(),
    tabManager.findManagedGroupId(),
  ]);
  const tabUrl = (typeof tab?.url === 'string' && tab.url.trim()) || (typeof tab?.pendingUrl === 'string' && tab.pendingUrl.trim()) || '';
  const urlAllowed = !tabUrl || isAllowedTabUrl(tabUrl, config.capabilities.blockedOriginPatterns).allowed;
  // Immediately detach debugger if tab was dragged out of DSH group OR navigated to a disallowed/blocked URL!
  if (session.attachedTabIds.includes(tabId) && (managedGroupId === null || tab.groupId !== managedGroupId || !urlAllowed)) {
    await debuggerDriver.detachTab(tabId);
  }
  if (session.connectionState === 'connected' && (changeInfo.url || changeInfo.title || changeInfo.groupId !== undefined)) {
    const tabs = await tabManager.listAuthorizedTabs();
    await updateBadge('connected', tabs.length, Boolean(session.paused));
    await notifyRemote('tab/updated', { tabs }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const session = await getSessionState();
  if (session.attachedTabIds.includes(tabId)) {
    await debuggerDriver.markAttached(tabId, false);
  }
  if (session.connectionState === 'connected') {
    const tabs = await tabManager.listAuthorizedTabs();
    await updateBadge('connected', tabs.length, Boolean(session.paused));
    await notifyRemote('tab/removed', { tabId, tabs }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return false;

  (async () => {
    switch (message.type) {
      case 'OFFSCREEN_WS_OPEN': {
        await patchSessionState({ connectionState: 'connected', lastError: '' });
        await broadcastHello();
        sendResponse({ ok: true });
        return;
      }
      case 'OFFSCREEN_WS_MESSAGE': {
        await handleIncomingWsText(message.text);
        sendResponse({ ok: true });
        return;
      }
      case 'OFFSCREEN_WS_STATUS': {
        const nextState = message.state || 'disconnected';
        const session = await patchSessionState({ connectionState: nextState, lastError: message.error || '' });
        const tabs = nextState === 'connected' ? await tabManager.listAuthorizedTabs() : [];
        await updateBadge(nextState, tabs.length, Boolean(session.paused));
        sendResponse({ ok: true });
        return;
      }
      case 'POPUP_GET_STATE': {
        const [config, session, tabs, activeTabs] = await Promise.all([
          getLocalConfig(),
          getSessionState(),
          tabManager.listAuthorizedTabs(),
          chrome.tabs.query({ active: true, currentWindow: true }),
        ]);
        const safeProfiles = config.profiles.map((p) => ({
          id: p.id,
          label: p.label,
          wsUrl: p.wsUrl,
          hasToken: Boolean(p.token),
          lastConnectedAt: p.lastConnectedAt,
        }));
        const { token: rawToken, ...safeConfig } = config;
        sendResponse({
          ok: true,
          extensionVersion: chrome.runtime.getManifest().version,
          config: {
            ...safeConfig,
            profiles: safeProfiles,
            hasToken: Boolean(rawToken),
            tokenPreview: rawToken ? rawToken.slice(0, 14) + '…' : '',
          },
          session,
          tabs,
          activeTab: activeTabs[0]
            ? { tabId: activeTabs[0].id, title: activeTabs[0].title || '', url: activeTabs[0].url || '', groupId: activeTabs[0].groupId }
            : null,
        });
        return;
      }
      case 'POPUP_SAVE_PAIRING': {
        let wsUrl = message.wsUrl;
        let token = message.token;
        let label = message.label || '';
        if (typeof message.pairCode === 'string' && message.pairCode.trim()) {
          const decoded = decodePairingCode(message.pairCode.trim());
          wsUrl = decoded.wsUrl;
          token = decoded.token;
          label = label || decoded.label || '';
        }
        if (!wsUrl || !isValidBridgeTokenFormat(token)) {
          sendResponse({ ok: false, error: 'Invalid WebSocket URL or Pairing Token format' });
          return;
        }
        await debuggerDriver.detachAll();
        await upsertProfile({
          id: message.profileId,
          wsUrl: wsUrl.trim(),
          token: token.trim(),
          label,
          createNew: Boolean(message.createNew),
        });
        const res = await connectBridge();
        sendResponse(res);
        return;
      }
      case 'POPUP_SWITCH_PROFILE': {
        await disconnectBridge();
        const nextConfig = await switchProfile(message.profileId);
        if (nextConfig.wsUrl && isValidBridgeTokenFormat(nextConfig.token)) {
          const res = await connectBridge();
          sendResponse(res);
        } else {
          sendResponse({ ok: true });
        }
        return;
      }
      case 'POPUP_RENAME_PROFILE': {
        await renameProfile(message.profileId, message.label);
        sendResponse({ ok: true });
        return;
      }
      case 'POPUP_DELETE_PROFILE': {
        const current = await getLocalConfig();
        const deletingActive = current.activeProfileId === message.profileId;
        if (deletingActive) {
          await disconnectBridge();
        }
        const nextConfig = await deleteProfile(message.profileId);
        if (deletingActive && nextConfig.wsUrl && isValidBridgeTokenFormat(nextConfig.token)) {
          await connectBridge().catch(() => {});
        }
        sendResponse({ ok: true });
        return;
      }
      case 'POPUP_TOGGLE_PAUSE': {
        const session = await getSessionState();
        const targetPaused = typeof message.paused === 'boolean' ? message.paused : !session.paused;
        sendResponse(await setPaused(targetPaused, 'extension'));
        return;
      }
      case 'POPUP_CLEAR_AUDIT': {
        await patchSessionState({ recentAudit: [] });
        sendResponse({ ok: true });
        return;
      }
      case 'POPUP_CONNECT':
        sendResponse(await connectBridge());
        return;
      case 'POPUP_DISCONNECT':
        sendResponse(await disconnectBridge());
        return;
      case 'POPUP_AUTHORIZE_ACTIVE_TAB': {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!active?.id) {
          sendResponse({ ok: false, error: 'No active tab found' });
          return;
        }
        const added = await tabManager.authorizeTab(active.id);
        const [tabs, session] = await Promise.all([tabManager.listAuthorizedTabs(), getSessionState()]);
        if (session.connectionState === 'connected') {
          await updateBadge('connected', tabs.length, Boolean(session.paused));
          await notifyRemote('tab/updated', { tabs }).catch(() => {});
        }
        await appendRecentAudit({
          source: 'extension',
          action: 'tab_authorize',
          target: added.url || `tab#${added.tabId}`,
          tabId: added.tabId,
          ok: true,
          summary: `已加入 DSH 组：${added.title || added.url}`,
        });
        sendResponse({ ok: true, tab: added, tabs });
        return;
      }
      case 'POPUP_UNAUTHORIZE_TAB': {
        await debuggerDriver.detachTab(message.tabId);
        await tabManager.unauthorizeTab(message.tabId);
        const [tabs, session] = await Promise.all([tabManager.listAuthorizedTabs(), getSessionState()]);
        if (session.connectionState === 'connected') {
          await updateBadge('connected', tabs.length, Boolean(session.paused));
          await notifyRemote('tab/updated', { tabs }).catch(() => {});
        }
        sendResponse({ ok: true, tabs });
        return;
      }
      case 'POPUP_UPDATE_CAPABILITIES': {
        const next = await patchLocalConfig({ capabilities: message.capabilities });
        const session = await getSessionState();
        if (session.connectionState === 'connected') {
          await notifyRemote('bridge/capabilitiesChanged', { capabilities: next.capabilities }).catch(() => {});
        }
        sendResponse({ ok: true, capabilities: next.capabilities });
        return;
      }
      case 'POPUP_PAIR_FROM_ACTIVE_TAB': {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!active?.id) {
          sendResponse({ ok: false, error: 'No active DSH tab found' });
          return;
        }
        const results = await chrome.scripting.executeScript({
          target: { tabId: active.id },
          func: () => {
            const el = document.querySelector('[data-dsh-browser-bridge-pair]');
            if (!el) return null;
            const val = el.getAttribute('data-dsh-browser-bridge-pair');
            const expires = Number(el.getAttribute('data-dsh-browser-bridge-expires') || '0');
            el.removeAttribute('data-dsh-browser-bridge-pair');
            el.removeAttribute('data-dsh-browser-bridge-expires');
            if (expires && Date.now() > expires) return { expired: true };
            return { pairCode: val };
          },
        });
        const payload = results?.[0]?.result;
        if (!payload) {
          sendResponse({ ok: false, error: '未在当前页面检测到 DSH 配对面板，请先在 DSH 插件页点击「开启一键配对」或直接粘贴配对码。' });
          return;
        }
        if (payload.expired) {
          sendResponse({ ok: false, error: '页面配对码已过期，请在 DSH 面板重新点击「一键配对」。' });
          return;
        }
        const decoded = decodePairingCode(payload.pairCode);
        await debuggerDriver.detachAll();
        await upsertProfile({
          wsUrl: decoded.wsUrl,
          token: decoded.token,
          label: decoded.label || '',
        });
        const res = await connectBridge();
        sendResponse(res);
        return;
      }
      default:
        sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true;
});
