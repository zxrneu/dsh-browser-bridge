import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

import vm from 'node:vm';
import {
  deleteProfile,
  getLocalConfig,
  renameProfile,
  switchProfile,
  upsertProfile,
} from '../background/storage.js';
import {
  EXTRACT_TEXT_FN,
  PIERCE_QUERY_FN,
  SELECT_OPTION_FN,
  createPageHelpers,
} from '../background/page-helpers.js';
import { BridgeErrorCode } from '../shared/protocol.js';
import { buildZipBuffer, collectExtensionFiles } from '../../scripts/pack-extension.mjs';

const repoBridgeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const zipPath = resolve(repoBridgeRoot, 'assets/dsh-browser-bridge-extension.zip');

function makeMemStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    async get(key) {
      return typeof key === 'string' ? { [key]: map.get(key) } : Object.fromEntries(map);
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) map.set(k, structuredClone(v));
    },
  };
}

test('v0.2.0 Multi-profile storage: v0.1.0 migration, independent per-profile capabilities & blocklists, switch/rename/delete', async () => {
  const tokA = 'dshbb_v1_' + 'a'.repeat(40);
  const tokB = 'dshbb_v1_' + 'b'.repeat(40);

  // 1. Migrate legacy v0.1.0 flat config seamlessly
  const store = makeMemStorage({
    dshBridgeConfig: {
      wsUrl: 'ws://127.0.0.1:3080/_browser_bridge/ws',
      token: tokA,
      label: 'Local Dev',
      capabilities: { allowEval: true, blockedOriginPatterns: ['local.secret'] },
    },
  });
  const migrated = await getLocalConfig(store);
  assert.equal(migrated.profiles.length, 1);
  assert.equal(migrated.wsUrl, 'ws://127.0.0.1:3080/_browser_bridge/ws');
  assert.equal(migrated.capabilities.allowEval, true);
  assert.deepEqual(migrated.capabilities.blockedOriginPatterns, ['local.secret']);

  // 2. Pair second cloud DSH instance -> creates independent profile with strict fail-closed defaults
  const afterCloud = await upsertProfile(
    {
      wsUrl: 'wss://cloud.example.com/u/alice/_browser_bridge/ws',
      token: tokB,
      label: 'Cloud Prod',
    },
    store,
  );
  assert.equal(afterCloud.profiles.length, 2);
  assert.equal(afterCloud.label, 'Cloud Prod');
  assert.equal(afterCloud.capabilities.allowEval, false, 'new cloud profile must default allowEval=false');
  assert.deepEqual(afterCloud.capabilities.blockedOriginPatterns, []);

  // 3. Switch back to local profile -> restores local allowEval=true & blocklist
  const localId = afterCloud.profiles[0].id;
  const cloudId = afterCloud.profiles[1].id;
  const backToLocal = await switchProfile(localId, store);
  assert.equal(backToLocal.wsUrl, 'ws://127.0.0.1:3080/_browser_bridge/ws');
  assert.equal(backToLocal.capabilities.allowEval, true);
  assert.deepEqual(backToLocal.capabilities.blockedOriginPatterns, ['local.secret']);

  // 4. Rename and delete cloud profile
  const renamed = await renameProfile(cloudId, 'Cloud Staging', store);
  assert.equal(renamed.profiles.find((p) => p.id === cloudId).label, 'Cloud Staging');

  const afterDelete = await deleteProfile(cloudId, store);
  assert.equal(afterDelete.profiles.length, 1);
  assert.equal(afterDelete.activeProfileId, localId);
});

test('v0.2.0 Extension pageHelpers: extractText, selectOption, and pierceQuery enforce capability gates without allowEval', async () => {
  const calls = [];
  let caps = { allowDebugRead: true, allowInteraction: true, allowEval: false };
  const tabManager = {
    async assertTabAuthorized() {
      return { tab: { id: 7, url: 'https://app.example.com' }, capabilities: caps };
    },
  };
  const debuggerDriver = {
    async sendCommand(tabId, method, params, opts) {
      calls.push({ tabId, method, params, opts });
      if (method === 'Runtime.evaluate' && params.returnByValue) {
        return {
          result: {
            value: {
              ok: true,
              title: 'Portal',
              url: 'https://app.example.com',
              format: 'markdown',
              charCount: 42,
              truncated: false,
              content: '# Portal\n\nPassword: [REDACTED_PASSWORD]',
            },
          },
        };
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'obj-select-1' } };
      }
      if (method === 'Runtime.callFunctionOn') {
        return {
          result: {
            value: { ok: true, selectedValues: ['pro'], selectedLabels: ['Pro Plan'] },
          },
        };
      }
      if (method === 'Runtime.evaluate' && !params.returnByValue) {
        return { result: { objectId: 'obj-shadow-1' } };
      }
      if (method === 'DOM.describeNode') {
        return { node: { backendNodeId: 777, nodeName: 'BUTTON' } };
      }
      return {};
    },
  };

  const helpers = createPageHelpers({ tabManager, debuggerDriver });

  // Works even when allowEval is false!
  const textRes = await helpers.extractText({ tabId: 7, format: 'markdown', maxChars: 5000 });
  assert.equal(textRes.ok, true);
  assert.ok(textRes.content.includes('[REDACTED_PASSWORD]'));
  assert.equal(calls[0].opts.internalTrustedHelper, true);

  const selRes = await helpers.selectOption({ tabId: 7, backendNodeId: 50, value: 'pro' });
  assert.deepEqual(selRes.selectedValues, ['pro']);

  const pierceRes = await helpers.pierceQuery({ tabId: 7, selector: 'my-widget >>> button.save' });
  assert.equal(pierceRes.found, true);
  assert.equal(pierceRes.backendNodeId, 777);

  // Blocked when allowDebugRead is disabled
  caps = { allowDebugRead: false, allowInteraction: false, allowEval: false };
  await assert.rejects(() => helpers.extractText({ tabId: 7 }), (err) => err.code === BridgeErrorCode.CAPABILITY_DISABLED);
  await assert.rejects(() => helpers.selectOption({ tabId: 7, backendNodeId: 50, value: 'pro' }), (err) => err.code === BridgeErrorCode.CAPABILITY_DISABLED);
});

test('v0.2.0 Service Worker: hard-pause detaches debuggers & blocks RPCs, context menu & Alt+Shift+D shortcut toggle tab authorization', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-ext-v020-sw-'));
  const prevChrome = globalThis.chrome;
  try {
    execFileSync('python3', [
      '-c',
      'import zipfile, sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])',
      zipPath,
      tmp,
    ]);
    const extRoot = join(tmp, 'dsh-browser-bridge-extension');

    const storageBacking = { local: new Map(), session: new Map() };
    const mkStorage = (map) => ({
      async get(key) { return typeof key === 'string' ? { [key]: map.get(key) } : Object.fromEntries(map); },
      async set(obj) { for (const [k, v] of Object.entries(obj)) map.set(k, structuredClone(v)); },
    });

    const listeners = {
      onInstalled: [],
      onStartup: [],
      onAlarm: [],
      onMessage: [],
      contextMenuClicked: [],
      onCommand: [],
    };
    const detachedTabs = [];
    const sentFrames = [];
    const badges = [];
    const groups = new Map([[10, { id: 10, title: 'DSH', color: 'blue', windowId: 1 }]]);
    const tabs = new Map([[88, { id: 88, windowId: 1, url: 'https://internal.example.com/app', title: 'Internal App', active: true, groupId: -1 }]]);

    globalThis.chrome = {
      storage: { local: mkStorage(storageBacking.local), session: mkStorage(storageBacking.session) },
      alarms: { async create() {}, onAlarm: { addListener: (fn) => listeners.onAlarm.push(fn) } },
      action: {
        async setBadgeText(p) { badges.push(p.text); },
        async setBadgeBackgroundColor() {},
      },
      contextMenus: {
        removeAll: (cb) => cb?.(),
        create: () => {},
        onClicked: { addListener: (fn) => listeners.contextMenuClicked.push(fn) },
      },
      commands: {
        onCommand: { addListener: (fn) => listeners.onCommand.push(fn) },
      },
      offscreen: { async createDocument() {} },
      runtime: {
        getManifest: () => ({ version: '0.2.0' }),
        getURL: (p) => `chrome-extension://testext/${p}`,
        getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
        sendMessage: async (msg) => {
          if (msg.type === 'OFFSCREEN_WS_SEND') sentFrames.push(JSON.parse(msg.text));
          return { ok: true };
        },
        onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
        onStartup: { addListener: (fn) => listeners.onStartup.push(fn) },
        onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
      },
      debugger: {
        async attach() {},
        async detach({ tabId }) { detachedTabs.push(tabId); },
        async sendCommand() { return {}; },
        onEvent: { addListener: () => {} },
        onDetach: { addListener: () => {} },
      },
      tabs: {
        async get(id) { return { ...tabs.get(id) }; },
        async query(f = {}) {
          return [...tabs.values()].filter((t) => (f.groupId === undefined || t.groupId === f.groupId) && (!f.active || t.active));
        },
        async group({ tabIds, groupId }) {
          const gid = groupId ?? 10;
          for (const id of tabIds) tabs.get(id).groupId = gid;
          return gid;
        },
        async ungroup(id) { tabs.get(id).groupId = -1; },
        async remove(id) { tabs.delete(id); },
        async update(id, p) { Object.assign(tabs.get(id), p); },
        onUpdated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
      },
      tabGroups: {
        async get(id) { return { ...groups.get(id) }; },
        async query() { return [...groups.values()]; },
        async update(id, p) { Object.assign(groups.get(id), p); },
      },
      scripting: { async executeScript() { return [{ result: null }]; } },
      downloads: { async download() { return 1; } },
    };

    await import(pathToFileURL(join(extRoot, 'background/service-worker.js')).href);
    assert.equal(listeners.contextMenuClicked.length, 1);
    assert.equal(listeners.onCommand.length, 1);

    const sendPopupMsg = (msg) =>
      new Promise((resolve) => {
        listeners.onMessage[0](msg, {}, resolve);
      });

    // 1. Keyboard shortcut `toggle-authorize-tab` adds tab 88 to DSH group
    await listeners.onCommand[0]('toggle-authorize-tab');
    assert.equal(tabs.get(88).groupId, 10);

    // 2. Hard-pause immediately detaches all attached tabs and rejects incoming cdp/send with BRIDGE_PAUSED
    storageBacking.session.set('dshBridgeSession', {
      connectionState: 'connected',
      paused: false,
      managedGroupId: 10,
      attachedTabIds: [88],
      offscreenState: 'ready',
      recentTransfers: [],
      recentAudit: [],
    });
    const pauseRes = await sendPopupMsg({ type: 'POPUP_TOGGLE_PAUSE', paused: true });
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.paused, true);
    assert.deepEqual(detachedTabs, [88]);
    assert.ok(badges.includes('PAUSE'));

    sentFrames.length = 0;
    await sendPopupMsg({
      type: 'OFFSCREEN_WS_MESSAGE',
      text: JSON.stringify({ jsonrpc: '2.0', id: 'req_1', method: 'cdp/send', params: { tabId: 88, method: 'Page.reload' } }),
    });
    const errFrame = sentFrames.find((f) => f.id === 'req_1');
    assert.equal(errFrame?.error?.code, BridgeErrorCode.BRIDGE_PAUSED);

    // bridge/ping is still allowed while paused
    await sendPopupMsg({
      type: 'OFFSCREEN_WS_MESSAGE',
      text: JSON.stringify({ jsonrpc: '2.0', id: 'req_2', method: 'bridge/ping', params: {} }),
    });
    const pingFrame = sentFrames.find((f) => f.id === 'req_2');
    assert.equal(pingFrame?.result?.paused, true);

    // 3. Verify POPUP_GET_STATE omits plaintext token while returning safe profile metadata
    storageBacking.local.set('dshBridgeConfig', {
      activeProfileId: 'default',
      profiles: [{
        id: 'default',
        label: 'Test DSH',
        wsUrl: 'wss://cloud.example.com/_browser_bridge/ws',
        token: 'dshbb_v1_' + 'z'.repeat(40),
        capabilities: {},
        lastConnectedAt: 0,
      }],
    });
    const popupState = await sendPopupMsg({ type: 'POPUP_GET_STATE' });
    assert.equal(popupState.ok, true);
    assert.equal(popupState.config.token, undefined, 'POPUP_GET_STATE must never expose raw plaintext token');
    assert.equal(popupState.config.hasToken, true);
    assert.equal(popupState.config.profiles[0].token, undefined);

    // 4. Context menu click toggles tab 88 back OUT of DSH group
    await listeners.contextMenuClicked[0]({ menuItemId: 'dsh-toggle-authorize-tab' }, tabs.get(88));
    assert.equal(tabs.get(88).groupId, -1);
  } finally {
    globalThis.chrome = prevChrome;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v0.2.0 Chrome Web Store ZIP builder places manifest.json at archive root', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-store-zip-'));
  try {
    const files = collectExtensionFiles();
    const storeBuf = buildZipBuffer(files, { rootPrefix: '' });
    const storeZipPath = join(tmp, 'store.zip');
    writeFileSync(storeZipPath, storeBuf);
    const outDir = join(tmp, 'out');
    execFileSync('python3', [
      '-c',
      'import zipfile, sys; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; z.extractall(sys.argv[2])',
      storeZipPath,
      outDir,
    ]);
    assert.ok(existsSync(join(outDir, 'manifest.json')), 'store zip must place manifest.json at root');
    const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, '0.2.0');
    assert.ok(manifest.permissions.includes('contextMenus'));
    assert.ok(manifest.commands?.['toggle-authorize-tab']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v0.2.0 Page Helpers real JS compilation & DOM execution: Markdown, table/OTP/Shadow password redaction, select single/multi, and >>> piercing', () => {
  // Minimal realistic DOM node factory for vm execution
  function mkText(val) {
    return { nodeType: 3, nodeValue: val };
  }
  function mkEl(tagName, attrs = {}, children = [], extra = {}) {
    const el = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      attrs,
      childNodes: children,
      get children() {
        return this.childNodes.filter((c) => c.nodeType === 1);
      },
      hidden: Boolean(attrs.hidden),
      value: attrs.value ?? '',
      type: attrs.type ?? '',
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
      },
      get textContent() {
        return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
      },
      get innerText() {
        return this.textContent;
      },
      querySelector(sel) {
        return extra.queryMap?.[sel] ?? null;
      },
      querySelectorAll(sel) {
        return extra.queryAllMap?.[sel] ?? [];
      },
      ...extra,
    };
    return el;
  }

  const shadowBtn = mkEl('button', {}, [mkText('Shadow Save')]);
  const innerIframeDoc = {
    body: mkEl('body', {}, [mkEl('p', {}, [mkText('Inside same-origin iframe')])]),
    querySelector(sel) {
      return sel === 'button.ok' ? shadowBtn : null;
    },
  };
  const innerIframe = mkEl('iframe', { src: 'https://app.example.com/sub' }, [], { contentDocument: innerIframeDoc });
  const crossOriginIframe = mkEl('iframe', { src: 'https://thirdparty.example/embed' }, []);
  Object.defineProperty(crossOriginIframe, 'contentDocument', {
    get() {
      throw new Error('Blocked a frame with origin');
    },
  });
  const shadowHost = mkEl('div', {}, [], {
    shadowRoot: {
      childNodes: [
        mkEl('p', {}, [mkText('Shadow content')]),
        mkEl('input', { type: 'password', value: 'SHADOW_PW_123' }),
      ],
      querySelector(sel) {
        return sel === 'iframe.inner' ? innerIframe : null;
      },
    },
  });

  const trHead = mkEl('tr', {}, [mkEl('th', {}, [mkText('Field')]), mkEl('th', {}, [mkText('Value')])]);
  const trNormal = mkEl('tr', {}, [mkEl('td', {}, [mkText('Region')]), mkEl('td', {}, [mkText('us-east | prod')])]);
  const trOtp = mkEl('tr', {}, [
    mkEl('td', {}, [mkText('MFA Code')]),
    mkEl('td', {}, [mkEl('input', { type: 'text', autocomplete: 'one-time-code', value: '999888' })]),
  ]);
  const table = mkEl('table', {}, [trHead, trNormal, trOtp], {
    queryAllMap: { ':scope > thead > tr, :scope > tbody > tr, :scope > tr': [trHead, trNormal, trOtp] },
  });

  const hiddenSecret = mkEl('div', { 'aria-hidden': 'true' }, [mkText('SHOULD_NOT_APPEAR')]);
  const cssHidden = mkEl('div', { id: 'css-hidden' }, [mkText('CSS_HIDDEN_SECRET')]);
  const pwInput = mkEl('input', { type: 'password', value: 'TOP_SECRET_PW' });

  const body = mkEl('body', {}, [
    mkEl('h1', {}, [mkText('Release Portal')]),
    mkEl('a', { href: 'https://docs.example.com' }, [mkText('Docs')]),
    mkEl('ul', {}, [mkEl('li', {}, [mkText('Step 1')])]),
    mkEl('pre', {}, [mkText('npm run check')]),
    table,
    pwInput,
    hiddenSecret,
    cssHidden,
    shadowHost,
    innerIframe,
    crossOriginIframe,
  ]);

  const sandbox = {
    document: {
      title: 'Release Portal',
      body,
      documentElement: body,
      querySelector(sel) {
        return sel === 'my-host' ? shadowHost : null;
      },
    },
    location: { href: 'https://app.example.com/release' },
    window: {
      getComputedStyle(el) {
        return el === cssHidden ? { display: 'none', visibility: 'visible' } : { display: 'block', visibility: 'visible' };
      },
    },
    Event: class MockEvent {
      constructor(type, opts) {
        this.type = type;
        this.bubbles = Boolean(opts?.bubbles);
      }
    },
  };

  // 1. Compile and execute EXTRACT_TEXT_FN
  const extractResult = vm.runInNewContext(`(${EXTRACT_TEXT_FN})({ format: 'markdown', maxChars: 10000 })`, sandbox);
  assert.equal(extractResult.ok, true);
  assert.ok(extractResult.content.includes('# Release Portal'));
  assert.ok(extractResult.content.includes('[Docs](https://docs.example.com)'));
  assert.ok(extractResult.content.includes('| Region | us-east \\| prod |'));
  assert.ok(extractResult.content.includes('| MFA Code | [REDACTED_PASSWORD] |'));
  assert.ok(extractResult.content.includes('Shadow content'));
  assert.ok(extractResult.content.includes('Inside same-origin iframe'));
  assert.ok(extractResult.content.includes('[cross-origin iframe: https://thirdparty.example/embed]'));
  assert.ok(extractResult.content.includes('```'));
  assert.ok(!extractResult.content.includes('TOP_SECRET_PW'), 'must redact password input');
  assert.ok(!extractResult.content.includes('SHADOW_PW_123'), 'must redact shadow DOM password input');
  assert.ok(!extractResult.content.includes('999888'), 'must redact one-time-code in table');
  assert.ok(!extractResult.content.includes('SHOULD_NOT_APPEAR'), 'must skip aria-hidden');
  assert.ok(!extractResult.content.includes('CSS_HIDDEN_SECRET'), 'must skip display:none');

  // 2. Compile and execute PIERCE_QUERY_FN across shadowRoot + same-origin iframe
  const pierced = vm.runInNewContext(`(${PIERCE_QUERY_FN})('my-host >>> iframe.inner >>> button.ok')`, sandbox);
  assert.equal(pierced, shadowBtn);

  // 3. Compile and execute SELECT_OPTION_FN for single & multiple <select>
  const firedEvents = [];
  const makeOption = (value, text) => ({ value, text, label: text, textContent: text, selected: false });
  const optsSingle = [makeOption('dev', 'Development'), makeOption('prod', 'Production')];
  const selectSingle = {
    tagName: 'SELECT',
    multiple: false,
    value: 'dev',
    options: optsSingle,
    get selectedOptions() { return this.options.filter((o) => o.selected); },
    dispatchEvent(ev) { firedEvents.push(ev.type); },
  };
  sandbox.__selSingle = selectSingle;
  const singleRes = vm.runInNewContext(`(${SELECT_OPTION_FN}).call(__selSingle, { label: 'Production' })`, sandbox);
  assert.equal(singleRes.ok, true);
  assert.deepEqual([...singleRes.selectedValues], ['prod']);
  assert.deepEqual(firedEvents, ['input', 'change']);

  // Invalid option returns availableOptions cleanly
  const badRes = vm.runInNewContext(`(${SELECT_OPTION_FN}).call(__selSingle, { value: 'nonexistent' })`, sandbox);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.availableOptions.length, 2);

  // Multiple <select>
  const optsMulti = [makeOption('a', 'Alpha'), makeOption('b', 'Beta'), makeOption('c', 'Gamma')];
  const selectMulti = {
    tagName: 'SELECT',
    multiple: true,
    options: optsMulti,
    get selectedOptions() { return this.options.filter((o) => o.selected); },
    dispatchEvent() {},
  };
  sandbox.__selMulti = selectMulti;
  const multiRes = vm.runInNewContext(`(${SELECT_OPTION_FN}).call(__selMulti, { values: ['a', 'Gamma'] })`, sandbox);
  assert.equal(multiRes.ok, true);
  assert.deepEqual([...multiRes.selectedValues], ['a', 'c']);
});

test('v0.2.0 Popup security & UX audit: no window.prompt/alert/confirm in popup.js and POPUP_GET_STATE never leaks plaintext token', async () => {
  const popupSrc = readFileSync(resolve(repoBridgeRoot, 'extension/popup/popup.js'), 'utf8');
  assert.equal(/\bwindow\.(prompt|alert|confirm)\s*\(/.test(popupSrc), false, 'popup.js must not call blocking native dialogs that close Chrome popups');

  // Verify POPUP_GET_STATE omits plaintext token from returned config
  const swSrc = readFileSync(resolve(repoBridgeRoot, 'extension/background/service-worker.js'), 'utf8');
  assert.match(swSrc, /const \{ token: rawToken, \.\.\.safeConfig \} = config;/);
});

