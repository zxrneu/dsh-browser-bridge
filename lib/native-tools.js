/**
 * Mode 1 (`native`, default): registers 24 native DSH Cordis browser tools directly on `ctx.tools`.
 * Features (v0.2.0):
 * - Accessibility snapshot with @eN refs, interactiveOnly & subtree filtering, multi-frame iframe merging, and password redaction
 * - Real trusted input events via CDP (click, type with clear, press_key with modifiers, select_option, hover, scroll)
 * - Shadow DOM (`>>>`) piercing & iframe element targeting
 * - Conditional waiting (selector, text, urlPattern, networkIdleMs, or fixed ms delay)
 * - Native JS dialog tracking & handling (alert/confirm/prompt/beforeunload)
 * - Safe text/Markdown page extraction without requiring allowEval
 * - Multimodal screenshots via ToolDefinition.projectContent
 * - Frontend debugging (Console logs, filtered Network requests, DOM inspect, PDF/HAR export)
 * - Bidirectional file transfer (browser_upload_file & browser_downloads)
 * - Dual-layer guardrails + hard-pause awareness + unified audit logging
 */
import { BridgeErrorCode, isAllowedTabUrl } from './protocol.js';
import { buildAccessibilitySnapshot } from './ax-snapshot.js';
import { buildHarArchive } from './har-builder.js';

function getOptionalService(ctx, key) {
  if (!ctx) return undefined;
  if (typeof ctx.get === 'function') {
    const val = ctx.get(key);
    if (val !== undefined) return val;
  }
  return ctx[key];
}

function textOutput(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

const MODIFIER_BITS = Object.freeze({
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
});

const KEY_DEFS = Object.freeze({
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
});

function resolveKeyDescriptor(rawKey) {
  const key = String(rawKey || '');
  if (KEY_DEFS[key]) return KEY_DEFS[key];
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const codePoint = upper.charCodeAt(0);
    if (codePoint >= 65 && codePoint <= 90) {
      return { key, code: `Key${upper}`, windowsVirtualKeyCode: codePoint };
    }
    if (codePoint >= 48 && codePoint <= 57) {
      return { key, code: `Digit${upper}`, windowsVirtualKeyCode: codePoint };
    }
    return { key, text: key };
  }
  return { key };
}

function computeModifierMask(modifiers) {
  if (!Array.isArray(modifiers)) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    if (MODIFIER_BITS[mod]) mask |= MODIFIER_BITS[mod];
  }
  return mask;
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function collectChildFrameIds(frameTreeNode, rootFrameId, out = []) {
  if (!frameTreeNode || typeof frameTreeNode !== 'object') return out;
  const f = frameTreeNode.frame;
  if (f?.id && f.id !== rootFrameId) {
    out.push({ id: f.id, url: f.url || '', name: f.name || '' });
  }
  if (Array.isArray(frameTreeNode.childFrames)) {
    for (const child of frameTreeNode.childFrames) {
      collectChildFrameIds(child, rootFrameId, out);
    }
  }
  return out;
}

export function mountNativeBrowserTools({
  ctx,
  bridge,
  guard,
  fileTransfer,
  getPublicTransferBaseUrl = () => '',
}) {
  // Per-tab latest snapshot ref map: tabId -> Map<'@e1', { backendDOMNodeId, role, name, frameId }>
  const refMaps = new Map();
  // Track tabs opened by each sessionId so multi-Session UIs know ownership.
  const sessionTabs = new Map();

  function getSessionKey(exec) {
    return exec?.agent?.session?.id || exec?.agent?.id || 'default';
  }

  function resolveTabMeta(tabId) {
    return bridge.getTabs().find((t) => t.tabId === tabId) || null;
  }

  function assertNoPendingDialog(tabId) {
    if (typeof bridge.getPendingDialog !== 'function') return;
    const dialog = bridge.getPendingDialog(tabId);
    if (dialog) {
      const err = new Error(
        `Tab ${tabId} has an open JavaScript ${dialog.type} dialog ("${dialog.message.slice(0, 120)}"). Call browser_handle_dialog first to accept or dismiss it.`,
      );
      err.code = BridgeErrorCode.DIALOG_OPEN;
      err.data = { dialog };
      throw err;
    }
  }

  function auditSummaryFor(toolName, args) {
    const tabPart = typeof args?.tabId === 'number' ? `tab#${args.tabId}` : '';
    switch (toolName) {
      case 'browser_open_tab':
      case 'browser_navigate':
        return `${args?.action || 'goto'} ${args?.url || tabPart}`.trim();
      case 'browser_click':
        return `click ${args?.ref || args?.selector || tabPart}`;
      case 'browser_type':
        // Never log typed text content in audit entries to prevent secret leakage.
        return `type (${String(args?.text || '').length} chars${args?.clear ? ', clear' : ''}) into ${args?.ref || args?.selector || tabPart}`;
      case 'browser_select_option':
        return `select on ${args?.ref || args?.selector || tabPart}`;
      case 'browser_press_key':
        return `key ${Array.isArray(args?.modifiers) && args.modifiers.length ? `${args.modifiers.join('+')}+` : ''}${args?.key || ''}`;
      case 'browser_handle_dialog':
        return `dialog ${args?.action || 'accept'} on ${tabPart}`;
      case 'browser_export':
        return `export ${args?.format || 'pdf'} from ${tabPart}`;
      case 'browser_upload_file':
        return `upload ${args?.workspacePath || ''} -> ${tabPart}`;
      default:
        return tabPart || toolName;
    }
  }

  function makeTool(spec) {
    return {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: textOutput(value) }],
      },
      ...(spec.projectContent ? { projectContent: spec.projectContent } : {}),
      async execute(args, exec) {
        const startedAt = Date.now();
        try {
          const result = await spec.execute(args, exec);
          if (typeof bridge.recordAudit === 'function' && spec.name !== 'browser_tabs') {
            const tab = typeof args?.tabId === 'number' ? resolveTabMeta(args.tabId) : null;
            bridge.recordAudit({
              source: 'native',
              action: spec.name,
              target: tab?.url || (typeof args?.tabId === 'number' ? `tab#${args.tabId}` : 'bridge'),
              tabId: typeof args?.tabId === 'number' ? args.tabId : undefined,
              ok: true,
              durationMs: Date.now() - startedAt,
              summary: auditSummaryFor(spec.name, args),
            });
          }
          return result;
        } catch (err) {
          if (typeof bridge.recordAudit === 'function') {
            const tab = typeof args?.tabId === 'number' ? resolveTabMeta(args.tabId) : null;
            bridge.recordAudit({
              source: 'native',
              action: spec.name,
              target: tab?.url || (typeof args?.tabId === 'number' ? `tab#${args.tabId}` : 'bridge'),
              tabId: typeof args?.tabId === 'number' ? args.tabId : undefined,
              ok: false,
              durationMs: Date.now() - startedAt,
              summary: err?.message || String(err),
              errorCode: err?.code || BridgeErrorCode.INTERNAL_ERROR,
            });
          }
          throw err;
        }
      },
    };
  }

  async function resolveSelectorBackendNodeId(tabId, selector, signal) {
    const clean = String(selector || '').trim();
    if (!clean) return null;

    if (clean.includes('>>>')) {
      const pierced = await bridge.request('page/pierceQuery', { tabId, selector: clean }, { signal });
      if (typeof pierced?.backendNodeId === 'number') {
        return pierced.backendNodeId;
      }
      const err = new Error(`Shadow/iframe selector "${clean}" did not match any element on tab ${tabId}`);
      err.code = BridgeErrorCode.INVALID_PARAMS;
      throw err;
    }

    const doc = await bridge.request('cdp/send', { tabId, method: 'DOM.getDocument', params: { depth: 1 } }, { signal });
    const found = await bridge.request(
      'cdp/send',
      { tabId, method: 'DOM.querySelector', params: { nodeId: doc.root.nodeId, selector: clean } },
      { signal },
    );
    if (!found?.nodeId) {
      const err = new Error(`Selector "${clean}" did not match any element on tab ${tabId}`);
      err.code = BridgeErrorCode.INVALID_PARAMS;
      throw err;
    }
    const desc = await bridge.request('cdp/send', { tabId, method: 'DOM.describeNode', params: { nodeId: found.nodeId } }, { signal });
    return desc?.node?.backendNodeId ?? null;
  }

  async function resolveElementCenter(tabId, { ref, selector }, signal) {
    let backendNodeId = null;
    let label = selector || ref || '';
    if (ref) {
      const refEntry = refMaps.get(tabId)?.get(ref);
      if (!refEntry) {
        const err = new Error(`Unknown element ref "${ref}" on tab ${tabId}. Run browser_snapshot first.`);
        err.code = BridgeErrorCode.INVALID_PARAMS;
        throw err;
      }
      backendNodeId = refEntry.backendDOMNodeId;
      label = refEntry.name || refEntry.role || ref;
    } else if (selector) {
      backendNodeId = await resolveSelectorBackendNodeId(tabId, selector, signal);
    } else {
      const err = new Error('Either "ref" (from browser_snapshot) or "selector" is required');
      err.code = BridgeErrorCode.INVALID_PARAMS;
      throw err;
    }

    await bridge
      .request('cdp/send', { tabId, method: 'DOM.scrollIntoViewIfNeeded', params: { backendNodeId } }, { signal })
      .catch(() => {});
    const box = await bridge.request('cdp/send', { tabId, method: 'DOM.getBoxModel', params: { backendNodeId } }, { signal });
    const quad = box?.model?.content || box?.model?.border;
    if (!Array.isArray(quad) || quad.length < 8) {
      const err = new Error(`Could not compute clickable coordinates for "${label}"`);
      err.code = BridgeErrorCode.CDP_ERROR;
      throw err;
    }
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    return { x, y, backendNodeId, label };
  }

  const tools = [
    makeTool({
      name: 'browser_tabs',
      description: 'List connection status, pause state, pending JS dialogs, and all authorized browser tabs inside the user\'s DSH Chrome tab group.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute(_args, exec) {
        if (!bridge.isConnected()) {
          return { connected: false, paused: false, tabs: [], message: 'Chrome extension not connected.' };
        }
        const res = await bridge.request('tab/list', {}, { signal: exec?.signal });
        const owned = sessionTabs.get(getSessionKey(exec)) || new Set();
        const tabs = (res?.tabs || []).map((t) => {
          const pendingDialog = typeof bridge.getPendingDialog === 'function' ? bridge.getPendingDialog(t.tabId) : null;
          return {
            ...t,
            ownedByCurrentSession: owned.has(t.tabId),
            ...(pendingDialog ? { pendingDialog } : {}),
          };
        });
        return {
          connected: true,
          paused: typeof bridge.isPaused === 'function' ? bridge.isPaused() : Boolean(res?.paused),
          capabilities: bridge.getCapabilities(),
          tabs,
        };
      },
    }),

    makeTool({
      name: 'browser_open_tab',
      description: 'Open a new HTTP(S) tab inside the user\'s DSH tab group.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'HTTP or HTTPS URL to open.' },
          active: { type: 'boolean', description: 'Focus the new tab (default true).' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowNavigation',
          toolName: 'browser_open_tab',
          reason: `Open new tab at ${args.url}`,
          exec,
        });
        const check = isAllowedTabUrl(args.url, bridge.getCapabilities().blockedOriginPatterns);
        if (!check.allowed) {
          const err = new Error(`URL blocked: ${check.reason}`);
          err.code = BridgeErrorCode.FORBIDDEN;
          throw err;
        }
        const created = await bridge.request('tab/create', { url: check.url.toString(), active: args.active ?? true }, { signal: exec?.signal });
        const key = getSessionKey(exec);
        if (!sessionTabs.has(key)) sessionTabs.set(key, new Set());
        sessionTabs.get(key).add(created.tabId);
        return created;
      },
    }),

    makeTool({
      name: 'browser_activate_tab',
      description: 'Switch focus to an authorized tab inside the DSH tab group and bring its Chrome window to the front.',
      parameters: {
        type: 'object',
        properties: { tabId: { type: 'integer' } },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowNavigation',
          toolName: 'browser_activate_tab',
          reason: `Activate tab ${args.tabId}`,
          exec,
        });
        return bridge.withTabLock(args.tabId, async () =>
          bridge.request('tab/activate', { tabId: args.tabId }, { signal: exec?.signal }),
        );
      },
    }),

    makeTool({
      name: 'browser_close_tab',
      description: 'Close an authorized tab in the DSH tab group.',
      parameters: {
        type: 'object',
        properties: { tabId: { type: 'integer' } },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowNavigation',
          toolName: 'browser_close_tab',
          reason: `Close tab ${args.tabId}`,
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          refMaps.delete(args.tabId);
          return bridge.request('tab/close', { tabId: args.tabId }, { signal: exec?.signal });
        });
      },
    }),

    makeTool({
      name: 'browser_navigate',
      description: 'Navigate an authorized tab to an HTTP(S) URL, or go back/forward/reload.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          url: { type: 'string', description: 'Target HTTP(S) URL.' },
          action: { type: 'string', enum: ['goto', 'reload', 'back', 'forward'] },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const action = args.action || 'goto';
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowNavigation',
          toolName: 'browser_navigate',
          reason: `Navigate tab ${args.tabId} (${action} ${args.url || ''})`,
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          if (action === 'reload') {
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Page.reload', params: {} }, { signal: exec?.signal });
            return { ok: true, tabId: args.tabId, action: 'reload' };
          }
          if (action === 'back' || action === 'forward') {
            const hist = await bridge.request('cdp/send', { tabId: args.tabId, method: 'Page.getNavigationHistory', params: {} }, { signal: exec?.signal });
            const delta = action === 'back' ? -1 : 1;
            const entry = hist?.entries?.[hist.currentIndex + delta];
            if (!entry) return { ok: false, reason: `No ${action} history entry` };
            const histCheck = isAllowedTabUrl(entry.url, bridge.getCapabilities().blockedOriginPatterns);
            if (!histCheck.allowed) {
              const err = new Error(`URL blocked: ${histCheck.reason}`);
              err.code = BridgeErrorCode.FORBIDDEN;
              throw err;
            }
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Page.navigateToHistoryEntry', params: { entryId: entry.id } }, { signal: exec?.signal });
            refMaps.delete(args.tabId);
            return { ok: true, tabId: args.tabId, url: entry.url };
          }
          const check = isAllowedTabUrl(args.url, bridge.getCapabilities().blockedOriginPatterns);
          if (!check.allowed) {
            const err = new Error(`URL blocked: ${check.reason}`);
            err.code = BridgeErrorCode.FORBIDDEN;
            throw err;
          }
          const nav = await bridge.request(
            'cdp/send',
            { tabId: args.tabId, method: 'Page.navigate', params: { url: check.url.toString() } },
            { signal: exec?.signal },
          );
          refMaps.delete(args.tabId);
          return { ok: true, tabId: args.tabId, url: check.url.toString(), frameId: nav?.frameId };
        });
      },
    }),

    makeTool({
      name: 'browser_snapshot',
      description: 'Capture a compact accessibility tree of an authorized tab with numbered interactive element refs (@e1, @e2...). Supports interactiveOnly mode, CSS/Shadow-DOM subtree selector scoping, multi-frame iframe merging, and automatic password redaction.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          maxLines: { type: 'integer', description: 'Maximum output lines (20-1000, default 400).' },
          interactiveOnly: { type: 'boolean', description: 'Only include interactive controls and dialogs to save tokens (default false).' },
          selector: { type: 'string', description: 'Optional CSS selector (supports Shadow DOM >>>) to scope the snapshot to a subtree.' },
          includeIframes: { type: 'boolean', description: 'Also merge accessibility trees from child iframes (default true).' },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowDebugRead',
          toolName: 'browser_snapshot',
          reason: `Capture accessibility snapshot of tab ${args.tabId}`,
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          const maxLines = Math.min(1000, Math.max(20, Number(args.maxLines ?? 400) || 400));
          const interactiveOnly = Boolean(args.interactiveOnly);
          const includeIframes = args.includeIframes !== false;

          let rootBackendNodeId = null;
          if (typeof args.selector === 'string' && args.selector.trim()) {
            rootBackendNodeId = await resolveSelectorBackendNodeId(args.tabId, args.selector.trim(), exec?.signal);
          }

          const ax = await bridge.request('cdp/send', { tabId: args.tabId, method: 'Accessibility.getFullAXTree', params: {} }, { signal: exec?.signal });
          const primary = buildAccessibilitySnapshot(ax?.nodes, {
            maxLines,
            interactiveOnly,
            startRef: 1,
            rootBackendNodeId,
          });

          const mergedRefs = new Map(primary.refs);
          const parts = [primary.snapshot];
          let truncated = primary.truncated;
          let nextRef = primary.nextRef;
          let iframeCount = 0;

          if (includeIframes && !rootBackendNodeId && !truncated) {
            const frameTreeRes = await bridge
              .request('cdp/send', { tabId: args.tabId, method: 'Page.getFrameTree', params: {} }, { signal: exec?.signal })
              .catch(() => null);
            const rootFrameId = frameTreeRes?.frameTree?.frame?.id || null;
            const childFrames = collectChildFrameIds(frameTreeRes?.frameTree, rootFrameId).slice(0, 8);
            const usedLines = primary.snapshot.split('\n').length;
            let remainingLines = Math.max(0, maxLines - usedLines);

            for (const cf of childFrames) {
              if (remainingLines < 10) {
                truncated = true;
                break;
              }
              const childAx = await bridge
                .request(
                  'cdp/send',
                  { tabId: args.tabId, method: 'Accessibility.getFullAXTree', params: { frameId: cf.id } },
                  { signal: exec?.signal },
                )
                .catch(() => null);
              if (!Array.isArray(childAx?.nodes) || childAx.nodes.length === 0) continue;
              const childSnap = buildAccessibilitySnapshot(childAx.nodes, {
                maxLines: remainingLines,
                interactiveOnly,
                startRef: nextRef,
                frameId: cf.id,
              });
              if (childSnap.refs.size === 0 && childSnap.snapshot === '(empty accessibility tree)') continue;
              iframeCount += 1;
              for (const [k, v] of childSnap.refs.entries()) mergedRefs.set(k, v);
              nextRef = childSnap.nextRef;
              parts.push(`\n--- iframe (${cf.name || cf.url || cf.id}) ---\n${childSnap.snapshot}`);
              remainingLines = Math.max(0, remainingLines - childSnap.snapshot.split('\n').length - 2);
              if (childSnap.truncated) truncated = true;
            }
          }

          refMaps.set(args.tabId, mergedRefs);
          const tab = resolveTabMeta(args.tabId);
          return {
            tabId: args.tabId,
            title: tab?.title || '',
            url: tab?.url || '',
            refCount: mergedRefs.size,
            iframeCount,
            interactiveOnly,
            truncated,
            snapshot: parts.join('\n'),
          };
        });
      },
    }),

    makeTool({
      name: 'browser_extract_text',
      description: 'Extract clean readable Markdown or plain text from an authorized tab (or CSS/Shadow-DOM subtree) with automatic password redaction. Works without enabling allowEval.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          selector: { type: 'string', description: 'Optional CSS selector (supports Shadow DOM >>>) to scope extraction.' },
          format: { type: 'string', enum: ['markdown', 'text'], description: 'Output format (default markdown).' },
          maxChars: { type: 'integer', description: 'Maximum characters to return (500-100000, default 20000).' },
          includeIframes: { type: 'boolean', description: 'Include same-origin iframe content (default true).' },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowDebugRead',
          toolName: 'browser_extract_text',
          reason: `Extract ${args.format || 'markdown'} content from tab ${args.tabId}`,
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          return bridge.request(
            'page/extractText',
            {
              tabId: args.tabId,
              selector: args.selector,
              format: args.format || 'markdown',
              maxChars: args.maxChars ?? 20000,
              includeIframes: args.includeIframes !== false,
            },
            { signal: exec?.signal },
          );
        });
      },
    }),

    makeTool({
      name: 'browser_click',
      description: 'Click an element on an authorized tab by @eN ref (from browser_snapshot) or CSS/Shadow-DOM selector (supports >>>) using real trusted CDP mouse events.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          ref: { type: 'string' },
          selector: { type: 'string' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          clickCount: { type: 'integer', description: 'Click count (1-3, default 1).' },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          const target = await resolveElementCenter(args.tabId, args, exec?.signal);
          const tab = resolveTabMeta(args.tabId);
          const sens = guard.isSensitiveInteraction({ label: target.label, url: tab?.url || '' });
          await guard.enforceTool({
            capabilities: bridge.getCapabilities(),
            risk: sens.sensitive ? 'medium' : 'low',
            requiredCapability: 'allowInteraction',
            toolName: 'browser_click',
            reason: sens.sensitive
              ? `Click "${target.label}" on ${tab?.url || `tab ${args.tabId}`} (${sens.reason})`
              : `Click "${target.label}"`,
            exec,
          });
          const button = args.button || 'left';
          const clickCount = Math.min(3, Math.max(1, Number(args.clickCount || 1) || 1));
          await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: target.x, y: target.y } }, { signal: exec?.signal });
          await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: target.x, y: target.y, button, clickCount } }, { signal: exec?.signal });
          await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: target.x, y: target.y, button, clickCount } }, { signal: exec?.signal });
          return { ok: true, tabId: args.tabId, clicked: target.label, x: Math.round(target.x), y: Math.round(target.y) };
        });
      },
    }),

    makeTool({
      name: 'browser_type',
      description: 'Focus an input element by @eN ref or CSS/Shadow-DOM selector and type text via trusted CDP input. Set clear=true to replace existing text.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          ref: { type: 'string' },
          selector: { type: 'string' },
          text: { type: 'string' },
          clear: { type: 'boolean', description: 'Select all and clear existing input value before typing (default false).' },
          submit: { type: 'boolean', description: 'Press Enter after typing.' },
        },
        required: ['tabId', 'text'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          const target = await resolveElementCenter(args.tabId, args, exec?.signal);
          const tab = resolveTabMeta(args.tabId);
          const sens = guard.isSensitiveInteraction({ label: target.label, url: tab?.url || '' });
          await guard.enforceTool({
            capabilities: bridge.getCapabilities(),
            risk: sens.sensitive || args.submit ? 'medium' : 'low',
            requiredCapability: 'allowInteraction',
            toolName: 'browser_type',
            reason: `Type text into "${target.label}" on ${tab?.url || `tab ${args.tabId}`}${args.submit ? ' and submit' : ''}`,
            exec,
          });
          await bridge.request('cdp/send', { tabId: args.tabId, method: 'DOM.focus', params: { backendNodeId: target.backendNodeId } }, { signal: exec?.signal });
          if (args.clear) {
            // Select all via Ctrl+A (Windows/Linux) + Meta+A with CDP commands:['selectAll'] (macOS Blink), then Backspace.
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: MODIFIER_BITS.Control, commands: ['selectAll'] } }, { signal: exec?.signal });
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: MODIFIER_BITS.Control } }, { signal: exec?.signal });
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: MODIFIER_BITS.Meta, commands: ['selectAll'] } }, { signal: exec?.signal });
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: MODIFIER_BITS.Meta } }, { signal: exec?.signal });
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 } }, { signal: exec?.signal });
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 } }, { signal: exec?.signal });
          }
          if (args.text.length > 0) {
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.insertText', params: { text: args.text } }, { signal: exec?.signal });
          }
          if (args.submit) {
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 } }, { signal: exec?.signal });
            await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 } }, { signal: exec?.signal });
          }
          return {
            ok: true,
            tabId: args.tabId,
            target: target.label,
            length: args.text.length,
            cleared: Boolean(args.clear),
            submitted: Boolean(args.submit),
          };
        });
      },
    }),

    makeTool({
      name: 'browser_select_option',
      description: 'Select one or more options in a native HTML <select> dropdown by @eN ref or CSS/Shadow-DOM selector (works without allowEval).',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          ref: { type: 'string' },
          selector: { type: 'string' },
          value: { type: 'string', description: 'Match <option value="...">' },
          label: { type: 'string', description: 'Match visible <option> label text.' },
          index: { type: 'integer', description: '0-based option index.' },
          values: {
            type: 'array',
            items: { type: 'string' },
            description: 'Multiple values or labels for <select multiple>.',
          },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          const refEntry = args.ref ? refMaps.get(args.tabId)?.get(args.ref) : null;
          if (args.ref && !refEntry) {
            const err = new Error(`Unknown element ref "${args.ref}" on tab ${args.tabId}. Run browser_snapshot first.`);
            err.code = BridgeErrorCode.INVALID_PARAMS;
            throw err;
          }
          const tab = resolveTabMeta(args.tabId);
          const labelDesc = refEntry?.name || args.selector || args.ref || '<select>';
          const sens = guard.isSensitiveInteraction({ label: labelDesc, url: tab?.url || '' });
          await guard.enforceTool({
            capabilities: bridge.getCapabilities(),
            risk: sens.sensitive ? 'medium' : 'low',
            requiredCapability: 'allowInteraction',
            toolName: 'browser_select_option',
            reason: `Select option on "${labelDesc}" (${tab?.url || `tab ${args.tabId}`})`,
            exec,
          });
          return bridge.request(
            'page/selectOption',
            {
              tabId: args.tabId,
              backendNodeId: refEntry?.backendDOMNodeId,
              selector: args.selector,
              value: args.value,
              label: args.label,
              index: args.index,
              values: args.values,
            },
            { signal: exec?.signal },
          );
        });
      },
    }),

    makeTool({
      name: 'browser_press_key',
      description: 'Send a keyboard key press or chord (e.g. Enter, Escape, Tab, ArrowDown, or key="a" with modifiers=["Control"]) to an authorized tab.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          key: { type: 'string' },
          modifiers: {
            type: 'array',
            items: { type: 'string', enum: ['Control', 'Meta', 'Alt', 'Shift'] },
            description: 'Optional modifier keys held during the key press.',
          },
        },
        required: ['tabId', 'key'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowInteraction',
          toolName: 'browser_press_key',
          reason: `Press key ${args.key}`,
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          const desc = resolveKeyDescriptor(args.key);
          const modMask = computeModifierMask(args.modifiers);
          const baseParams = {
            ...desc,
            ...(modMask ? { modifiers: modMask } : {}),
          };
          await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', ...baseParams } }, { signal: exec?.signal });
          await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...baseParams } }, { signal: exec?.signal });
          return { ok: true, tabId: args.tabId, key: args.key, modifiers: args.modifiers || [] };
        });
      },
    }),

    makeTool({
      name: 'browser_handle_dialog',
      description: 'Accept or dismiss an open JavaScript alert, confirm, prompt, or beforeunload dialog on an authorized tab.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          action: { type: 'string', enum: ['accept', 'dismiss'], description: 'Whether to accept (OK) or dismiss (Cancel) the dialog.' },
          promptText: { type: 'string', description: 'Optional text to enter when accepting a prompt() dialog.' },
        },
        required: ['tabId', 'action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const pending = typeof bridge.getPendingDialog === 'function' ? bridge.getPendingDialog(args.tabId) : null;
        const tab = resolveTabMeta(args.tabId);
        const sens = guard.isSensitiveInteraction({ label: pending?.message || '', url: tab?.url || '' });
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: sens.sensitive ? 'medium' : 'low',
          requiredCapability: 'allowInteraction',
          toolName: 'browser_handle_dialog',
          reason: `${args.action} JS dialog${pending ? ` ("${pending.message.slice(0, 80)}")` : ''} on tab ${args.tabId}`,
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          const accept = args.action === 'accept';
          const params = {
            accept,
            ...(accept && typeof args.promptText === 'string' ? { promptText: args.promptText } : {}),
          };
          await bridge.request('cdp/send', { tabId: args.tabId, method: 'Page.handleJavaScriptDialog', params }, { signal: exec?.signal });
          if (typeof bridge.clearPendingDialog === 'function') {
            bridge.clearPendingDialog(args.tabId);
          }
          return { ok: true, tabId: args.tabId, action: args.action, handledDialog: pending };
        });
      },
    }),

    makeTool({
      name: 'browser_hover',
      description: 'Hover the mouse pointer over an element by @eN ref or CSS/Shadow-DOM selector.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          ref: { type: 'string' },
          selector: { type: 'string' },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowInteraction',
          toolName: 'browser_hover',
          reason: 'Hover element',
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          const target = await resolveElementCenter(args.tabId, args, exec?.signal);
          await bridge.request('cdp/send', { tabId: args.tabId, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: target.x, y: target.y } }, { signal: exec?.signal });
          return { ok: true, tabId: args.tabId, hovered: target.label };
        });
      },
    }),

    makeTool({
      name: 'browser_scroll',
      description: 'Scroll the viewport of an authorized tab by deltaX / deltaY pixels.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          deltaX: { type: 'number' },
          deltaY: { type: 'number' },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowInteraction',
          toolName: 'browser_scroll',
          reason: 'Scroll page',
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          await bridge.request(
            'cdp/send',
            {
              tabId: args.tabId,
              method: 'Input.dispatchMouseEvent',
              params: { type: 'mouseWheel', x: 200, y: 200, deltaX: args.deltaX ?? 0, deltaY: args.deltaY ?? 600 },
            },
            { signal: exec?.signal },
          );
          return { ok: true, tabId: args.tabId, deltaX: args.deltaX ?? 0, deltaY: args.deltaY ?? 600 };
        });
      },
    }),

    makeTool({
      name: 'browser_wait_for',
      description: 'Wait for a condition (CSS/Shadow-DOM selector, visible text, URL substring/pattern, or networkIdleMs) up to timeoutMs, or sleep for a fixed ms delay.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          ms: { type: 'integer', description: 'Fixed delay in milliseconds (50-15000, default 1000 when no condition is given).' },
          selector: { type: 'string', description: 'Wait until a CSS or Shadow-DOM (>>>) selector matches an element.' },
          text: { type: 'string', description: 'Wait until page content contains this text (case-insensitive substring).' },
          urlPattern: { type: 'string', description: 'Wait until the tab URL contains this substring.' },
          networkIdleMs: { type: 'integer', description: 'Wait until no new network activity occurs for at least this many milliseconds (200-10000).' },
          timeoutMs: { type: 'integer', description: 'Maximum wait time for conditional waits (500-30000, default 10000).' },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const hasCondition = Boolean(
          (typeof args.selector === 'string' && args.selector.trim()) ||
            (typeof args.text === 'string' && args.text.trim()) ||
            (typeof args.urlPattern === 'string' && args.urlPattern.trim()) ||
            (typeof args.networkIdleMs === 'number' && args.networkIdleMs > 0),
        );

        if (!hasCondition) {
          const delay = Math.min(15_000, Math.max(50, args.ms ?? 1000));
          await sleepWithAbort(delay, exec?.signal);
          return { ok: true, tabId: args.tabId, waitedMs: delay };
        }

        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowDebugRead',
          toolName: 'browser_wait_for',
          reason: `Wait for condition on tab ${args.tabId}`,
          exec,
        });

        const timeoutMs = Math.min(30_000, Math.max(500, Number(args.timeoutMs ?? 10_000) || 10_000));
        const startedAt = Date.now();
        const deadline = startedAt + timeoutMs;
        const pollMs = 200;
        const idleTargetMs = typeof args.networkIdleMs === 'number' ? Math.min(10_000, Math.max(200, args.networkIdleMs)) : 0;

        const FATAL_WAIT_CODES = new Set([
          BridgeErrorCode.BRIDGE_PAUSED,
          BridgeErrorCode.EXTENSION_DISCONNECTED,
          BridgeErrorCode.TAB_NOT_AUTHORIZED,
          BridgeErrorCode.TAB_NOT_FOUND,
          BridgeErrorCode.FORBIDDEN,
          BridgeErrorCode.CAPABILITY_DISABLED,
          BridgeErrorCode.DIALOG_OPEN,
          BridgeErrorCode.UNAUTHORIZED,
        ]);

        while (Date.now() <= deadline) {
          if (exec?.signal?.aborted) {
            throw new Error('aborted');
          }
          if (typeof bridge.isPaused === 'function' && bridge.isPaused()) {
            const err = new Error('DSH Browser Bridge is currently paused by the user. Resume it in the Chrome extension or DSH panel.');
            err.code = BridgeErrorCode.BRIDGE_PAUSED;
            throw err;
          }
          assertNoPendingDialog(args.tabId);
          let allMatched = true;

          if (typeof args.urlPattern === 'string' && args.urlPattern.trim()) {
            const tab = resolveTabMeta(args.tabId);
            const curUrl = tab?.url || '';
            if (!curUrl.toLowerCase().includes(args.urlPattern.trim().toLowerCase())) {
              allMatched = false;
            }
          }

          if (allMatched && typeof args.selector === 'string' && args.selector.trim()) {
            try {
              const nodeId = await resolveSelectorBackendNodeId(args.tabId, args.selector.trim(), exec?.signal);
              if (typeof nodeId !== 'number') allMatched = false;
            } catch (err) {
              if (FATAL_WAIT_CODES.has(err?.code)) throw err;
              allMatched = false;
            }
          }

          if (allMatched && typeof args.text === 'string' && args.text.trim()) {
            const needle = args.text.trim().toLowerCase();
            try {
              const extracted = await bridge.request(
                'page/extractText',
                { tabId: args.tabId, format: 'text', maxChars: 40_000, includeIframes: true },
                { signal: exec?.signal },
              );
              if (!String(extracted?.content || '').toLowerCase().includes(needle)) {
                allMatched = false;
              }
            } catch (err) {
              if (FATAL_WAIT_CODES.has(err?.code)) throw err;
              // Fallback to AX tree snapshot if extension is older and lacks page/extractText.
              const ax = await bridge
                .request('cdp/send', { tabId: args.tabId, method: 'Accessibility.getFullAXTree', params: {} }, { signal: exec?.signal })
                .catch((axErr) => {
                  if (FATAL_WAIT_CODES.has(axErr?.code)) throw axErr;
                  return null;
                });
              const snap = buildAccessibilitySnapshot(ax?.nodes, { maxLines: 500 }).snapshot;
              if (!snap.toLowerCase().includes(needle)) {
                allMatched = false;
              }
            }
          }

          if (allMatched && idleTargetMs > 0) {
            const lastActivity = typeof bridge.getLastNetworkActivityAt === 'function'
              ? bridge.getLastNetworkActivityAt(args.tabId)
              : 0;
            const baseline = Math.max(startedAt, lastActivity);
            if (Date.now() - baseline < idleTargetMs) {
              allMatched = false;
            }
          }

          if (allMatched) {
            return {
              ok: true,
              matched: true,
              tabId: args.tabId,
              waitedMs: Date.now() - startedAt,
            };
          }

          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await sleepWithAbort(Math.min(pollMs, remaining), exec?.signal);
        }

        const err = new Error(`Timed out after ${timeoutMs}ms waiting for condition on tab ${args.tabId}`);
        err.code = BridgeErrorCode.TIMEOUT;
        throw err;
      },
    }),

    makeTool({
      name: 'browser_screenshot',
      description: 'Capture a PNG/JPEG screenshot of an authorized tab (viewport or full page) as a multimodal image.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          fullPage: { type: 'boolean' },
          format: { type: 'string', enum: ['png', 'jpeg'] },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      projectContent(_exec, result) {
        if (result?.isError) return undefined;
        const v = result?.value;
        const att = v?.attachment;
        if (!att || typeof att.attachmentId !== 'string' || !att.attachmentId) return undefined;
        return [
          {
            type: 'text',
            text: JSON.stringify({
              tabId: v.tabId,
              format: v.format,
              mediaType: att.mediaType,
              byteLength: v.byteLength,
              attachmentId: att.attachmentId,
              ...(typeof att.width === 'number' ? { width: att.width } : {}),
              ...(typeof att.height === 'number' ? { height: att.height } : {}),
            }),
          },
          { type: 'image', attachment: att },
        ];
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowDebugRead',
          toolName: 'browser_screenshot',
          reason: 'Capture screenshot',
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          const format = args.format === 'jpeg' ? 'jpeg' : 'png';
          const mediaType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
          const res = await bridge.request(
            'cdp/send',
            {
              tabId: args.tabId,
              method: 'Page.captureScreenshot',
              params: { format, captureBeyondViewport: Boolean(args.fullPage) },
            },
            { signal: exec?.signal },
          );
          const data = typeof res?.data === 'string' ? res.data : '';
          const bytes = Buffer.from(data, 'base64');
          const attachments = getOptionalService(ctx, 'attachments');
          if (attachments && typeof attachments.saveImage === 'function' && bytes.length > 0) {
            try {
              const ref = await attachments.saveImage({
                data: bytes,
                mediaType,
                name: `browser-tab-${args.tabId}.${format === 'jpeg' ? 'jpg' : 'png'}`,
              });
              const attachment = {
                attachmentId: ref.attachmentId,
                mediaType: ref.mediaType,
                bytes: ref.bytes,
                width: ref.width,
                height: ref.height,
                ...(ref.name !== undefined ? { name: ref.name } : {}),
                ...(ref.originalDimensions !== undefined ? { originalDimensions: { ...ref.originalDimensions } } : {}),
              };
              return {
                ok: true,
                tabId: args.tabId,
                format,
                mediaType,
                byteLength: bytes.length,
                attachment,
              };
            } catch (err) {
              return {
                ok: true,
                tabId: args.tabId,
                format,
                mediaType,
                byteLength: bytes.length,
                warning: `Screenshot captured (${bytes.length} bytes), but attachment storage rejected it: ${err?.message || String(err)}`,
              };
            }
          }
          return {
            ok: true,
            tabId: args.tabId,
            format,
            mediaType,
            byteLength: bytes.length,
            note: 'Screenshot captured; host attachments service is unavailable so only metadata was returned.',
          };
        });
      },
    }),

    makeTool({
      name: 'browser_console_logs',
      description: 'Read buffered browser Console messages (log/warn/error) from an authorized tab.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          level: { type: 'string', enum: ['log', 'info', 'warning', 'error', 'debug'] },
          limit: { type: 'integer', description: 'Maximum entries to return (1-200, default 100).' },
          clear: { type: 'boolean' },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowDebugRead',
          toolName: 'browser_console_logs',
          reason: 'Read console logs',
          exec,
        });
        return {
          tabId: args.tabId,
          entries: bridge.getConsoleLogs(args.tabId, args),
        };
      },
    }),

    makeTool({
      name: 'browser_network_requests',
      description: 'Read buffered HTTP/XHR/Fetch network requests from an authorized tab with optional URL/status/failedOnly filtering (Authorization and Cookie headers are redacted by default).',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          limit: { type: 'integer', description: 'Maximum requests to return (1-200, default 100).' },
          clear: { type: 'boolean' },
          urlFilter: { type: 'string', description: 'Case-insensitive substring filter against request URL.' },
          statusMin: { type: 'integer', description: 'Minimum HTTP status code filter (e.g. 400).' },
          statusMax: { type: 'integer', description: 'Maximum HTTP status code filter (e.g. 599).' },
          failedOnly: { type: 'boolean', description: 'Only return failed requests or HTTP >= 400 responses.' },
          requestId: { type: 'string', description: 'Optional requestId to fetch response body via Network.getResponseBody.' },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowDebugRead',
          toolName: 'browser_network_requests',
          reason: 'Inspect network requests',
          exec,
        });
        if (args.requestId) {
          const bodyRes = await bridge.request(
            'cdp/send',
            { tabId: args.tabId, method: 'Network.getResponseBody', params: { requestId: args.requestId } },
            { signal: exec?.signal },
          );
          const rawBody = String(bodyRes?.body || '');
          return {
            tabId: args.tabId,
            requestId: args.requestId,
            base64Encoded: Boolean(bodyRes?.base64Encoded),
            truncated: rawBody.length > 32_768,
            body: rawBody.slice(0, 32_768),
          };
        }
        return {
          tabId: args.tabId,
          requests: bridge.getNetworkRequests(args.tabId, {
            limit: args.limit,
            clear: args.clear,
            urlFilter: args.urlFilter,
            statusMin: args.statusMin,
            statusMax: args.statusMax,
            failedOnly: Boolean(args.failedOnly),
            includeSensitiveHeaders: false,
          }),
        };
      },
    }),

    makeTool({
      name: 'browser_export',
      description: 'Export an authorized tab as a PDF document (Page.printToPDF) or a HAR 1.2 network archive saved to <workspace>/downloads/. HAR exports redact Authorization/Cookie headers by default.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          format: { type: 'string', enum: ['pdf', 'har'], description: 'Export format.' },
          filename: { type: 'string', description: 'Optional target filename inside <workspace>/downloads/.' },
          landscape: { type: 'boolean', description: 'PDF only: landscape orientation (default false).' },
          printBackground: { type: 'boolean', description: 'PDF only: print CSS backgrounds (default true).' },
          includeBodies: { type: 'boolean', description: 'HAR only: fetch up to 20 recent response bodies (default false).' },
          includeSensitiveHeaders: { type: 'boolean', description: 'HAR only (HIGH RISK): include Authorization/Cookie headers; requires allowCookies + user approval.' },
        },
        required: ['tabId', 'format'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const format = args.format === 'har' ? 'har' : 'pdf';
        const tab = resolveTabMeta(args.tabId);

        if (format === 'har' && args.includeSensitiveHeaders) {
          await guard.enforceTool({
            capabilities: bridge.getCapabilities(),
            risk: 'high',
            requiredCapability: 'allowCookies',
            toolName: 'browser_export',
            reason: `Export HAR with unredacted Authorization/Cookie headers from ${tab?.url || `tab ${args.tabId}`}`,
            exec,
          });
        }
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowDebugRead',
          toolName: 'browser_export',
          reason: `Export ${format.toUpperCase()} from tab ${args.tabId}`,
          exec,
        });

        return bridge.withTabLock(args.tabId, async () => {
          if (format === 'pdf') {
            assertNoPendingDialog(args.tabId);
            const res = await bridge.request(
              'cdp/send',
              {
                tabId: args.tabId,
                method: 'Page.printToPDF',
                params: {
                  landscape: Boolean(args.landscape),
                  printBackground: args.printBackground !== false,
                },
              },
              { signal: exec?.signal, timeoutMs: 60_000 },
            );
            const data = typeof res?.data === 'string' ? res.data : '';
            const bytes = Buffer.from(data, 'base64');
            if (bytes.length === 0) {
              const err = new Error('Page.printToPDF returned empty PDF data');
              err.code = BridgeErrorCode.CDP_ERROR;
              throw err;
            }
            const defaultName = `page-tab-${args.tabId}.pdf`;
            const targetName = args.filename ? (args.filename.endsWith('.pdf') ? args.filename : `${args.filename}.pdf`) : defaultName;
            const saved = fileTransfer.saveWorkspaceExport({
              filename: targetName,
              data: bytes,
              mimeType: 'application/pdf',
              kind: 'pdf-export',
              tabId: args.tabId,
            });
            return { ok: true, format: 'pdf', tabId: args.tabId, ...saved };
          }

          const includeSensitive = Boolean(args.includeSensitiveHeaders);
          const requests = bridge.getNetworkRequests(args.tabId, {
            limit: 200,
            includeSensitiveHeaders: includeSensitive,
          });
          const bodiesByRequestId = new Map();
          if (args.includeBodies) {
            for (const req of requests.slice(-20)) {
              if (!req.requestId || req.failed) continue;
              const bodyRes = await bridge
                .request('cdp/send', { tabId: args.tabId, method: 'Network.getResponseBody', params: { requestId: req.requestId } }, { signal: exec?.signal })
                .catch(() => null);
              if (bodyRes && typeof bodyRes.body === 'string') {
                bodiesByRequestId.set(req.requestId, {
                  body: bodyRes.body.slice(0, 65_536),
                  base64Encoded: Boolean(bodyRes.base64Encoded),
                });
              }
            }
          }

          const har = buildHarArchive({
            pageTitle: tab?.title || '',
            pageUrl: tab?.url || '',
            requests,
            bodiesByRequestId,
            includeSensitiveHeaders: includeSensitive,
          });
          const jsonText = JSON.stringify(har, null, 2);
          const defaultName = `network-tab-${args.tabId}.har`;
          const targetName = args.filename ? (args.filename.endsWith('.har') ? args.filename : `${args.filename}.har`) : defaultName;
          const saved = fileTransfer.saveWorkspaceExport({
            filename: targetName,
            data: jsonText,
            mimeType: 'application/json',
            kind: 'har-export',
            tabId: args.tabId,
          });
          return {
            ok: true,
            format: 'har',
            tabId: args.tabId,
            entryCount: requests.length,
            redactedSensitiveHeaders: !includeSensitive,
            ...saved,
          };
        });
      },
    }),

    makeTool({
      name: 'browser_dom_inspect',
      description: 'Inspect outerHTML snippet and box dimensions of an element by @eN ref or CSS/Shadow-DOM selector.',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          ref: { type: 'string' },
          selector: { type: 'string' },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'low',
          requiredCapability: 'allowDebugRead',
          toolName: 'browser_dom_inspect',
          reason: 'Inspect DOM element',
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          const target = await resolveElementCenter(args.tabId, args, exec?.signal);
          const html = await bridge.request(
            'cdp/send',
            { tabId: args.tabId, method: 'DOM.getOuterHTML', params: { backendNodeId: target.backendNodeId } },
            { signal: exec?.signal },
          );
          const snippet = String(html?.outerHTML || '');
          return {
            tabId: args.tabId,
            label: target.label,
            x: Math.round(target.x),
            y: Math.round(target.y),
            truncated: snippet.length > 8192,
            outerHTML: snippet.slice(0, 8192),
          };
        });
      },
    }),

    makeTool({
      name: 'browser_upload_file',
      description: 'Transfer a file from remote /workspace and inject it into a local webpage <input type="file">, Dropzone, or paste target (requires allowFileTransfer + user approval).',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          workspacePath: { type: 'string', description: 'Path inside /workspace to upload.' },
          ref: { type: 'string', description: 'Element ref from browser_snapshot.' },
          selector: { type: 'string', description: 'CSS selector for input[type=file] or drop zone.' },
          mode: { type: 'string', enum: ['auto', 'input', 'drop', 'paste', 'download-fallback'] },
        },
        required: ['tabId', 'workspacePath'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const mode = args.mode || 'auto';
        const tab = resolveTabMeta(args.tabId);
        // Validate workspace containment and size metadata BEFORE prompting or reading file bytes.
        const meta = fileTransfer.resolveWorkspaceFile(args.workspacePath);

        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'high',
          requiredCapability: 'allowFileTransfer',
          toolName: 'browser_upload_file',
          reason: `Upload workspace file "${meta.filename}" (${meta.size} bytes) to ${tab?.url || `tab ${args.tabId}`}`,
          exec,
        });

        const prepared = fileTransfer.prepareRemoteToLocal(args.workspacePath, {
          forceHttpTicket: mode === 'download-fallback',
          publicTransferBaseUrl: getPublicTransferBaseUrl(),
        });

        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          for (const chunk of prepared.chunks) {
            await bridge.request('file/chunk', chunk, { signal: exec?.signal });
          }

          let backendNodeId;
          if (args.ref) {
            backendNodeId = refMaps.get(args.tabId)?.get(args.ref)?.backendDOMNodeId;
          }

          return bridge.request(
            'file/uploadToElement',
            {
              tabId: args.tabId,
              backendNodeId,
              selector: args.selector,
              mode,
              filename: prepared.meta.filename,
              mimeType: prepared.meta.mimeType,
              size: prepared.meta.size,
              sha256: prepared.sha256,
              transfer: prepared.transfer,
            },
            { signal: exec?.signal, timeoutMs: 60_000 },
          );
        });
      },
    }),

    makeTool({
      name: 'browser_downloads',
      description: 'Enable/disable download capture on an authorized tab or list local webpage exports already captured into /workspace/downloads/.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'enable_capture', 'disable_capture'] },
          tabId: { type: 'integer' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        if (args.action === 'enable_capture') {
          await guard.enforceTool({
            capabilities: bridge.getCapabilities(),
            risk: 'low',
            requiredCapability: 'allowFileTransfer',
            toolName: 'browser_downloads',
            reason: `Enable download capture on tab ${args.tabId}`,
            exec,
          });
          return bridge.request('file/enableDownloadCapture', { tabId: args.tabId }, { signal: exec?.signal });
        }
        if (args.action === 'disable_capture') {
          return bridge.request('file/disableDownloadCapture', { tabId: args.tabId }, { signal: exec?.signal });
        }
        return {
          downloads: fileTransfer.listCapturedDownloads(args.tabId),
        };
      },
    }),

    makeTool({
      name: 'browser_evaluate',
      description: 'Execute a JavaScript expression inside an authorized tab (HIGH RISK: requires allowEval in extension AND user approval).',
      parameters: {
        type: 'object',
        properties: {
          tabId: { type: 'integer' },
          expression: { type: 'string' },
          awaitPromise: { type: 'boolean' },
        },
        required: ['tabId', 'expression'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const tab = resolveTabMeta(args.tabId);
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'high',
          requiredCapability: 'allowEval',
          toolName: 'browser_evaluate',
          reason: `Execute JavaScript on ${tab?.url || `tab ${args.tabId}`}: ${String(args.expression).slice(0, 120)}`,
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          assertNoPendingDialog(args.tabId);
          const res = await bridge.request(
            'cdp/send',
            {
              tabId: args.tabId,
              method: 'Runtime.evaluate',
              params: { expression: args.expression, awaitPromise: Boolean(args.awaitPromise), returnByValue: true },
            },
            { signal: exec?.signal },
          );
          return { ok: true, tabId: args.tabId, result: res?.result?.value, exception: res?.exceptionDetails?.text };
        });
      },
    }),

    makeTool({
      name: 'browser_cookies',
      description: 'Read cookies for an authorized tab origin (HIGH RISK: requires allowCookies in extension AND user approval).',
      parameters: {
        type: 'object',
        properties: { tabId: { type: 'integer' } },
        required: ['tabId'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const tab = resolveTabMeta(args.tabId);
        await guard.enforceTool({
          capabilities: bridge.getCapabilities(),
          risk: 'high',
          requiredCapability: 'allowCookies',
          toolName: 'browser_cookies',
          reason: `Read cookies on ${tab?.url || `tab ${args.tabId}`}`,
          exec,
        });
        return bridge.withTabLock(args.tabId, async () => {
          const urls = tab?.url ? [tab.url] : undefined;
          const res = await bridge.request('cdp/send', { tabId: args.tabId, method: 'Network.getCookies', params: urls ? { urls } : {} }, { signal: exec?.signal });
          return { tabId: args.tabId, cookies: res?.cookies || [] };
        });
      },
    }),
  ];

  const toolsSvc = getOptionalService(ctx, 'tools');
  const disposers = [];
  for (const tool of tools) {
    if (toolsSvc?.register) {
      const dispose = toolsSvc.register(tool);
      if (typeof dispose === 'function') disposers.push(dispose);
    }
  }

  return {
    tools,
    dispose() {
      for (const d of disposers.splice(0)) {
        try { d(); } catch { /* ignore */ }
      }
      refMaps.clear();
      sessionTabs.clear();
    },
  };
}
