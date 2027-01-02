/**
 * Fixed, trusted, parameterized extension-side page helpers.
 *
 * Security invariant: NEVER accepts arbitrary JavaScript expressions from the remote host.
 * All page-side helper functions are hardcoded here and take strictly structured parameters
 * (selectors, backendNodeId, option matchers, maxChars), allowing safe text/Markdown extraction,
 * native <select> option selection, and Shadow DOM (`>>>`) piercing while keeping `allowEval: false`.
 */
import { BridgeErrorCode } from '../shared/protocol.js';

export const PIERCE_QUERY_FN = `function(selector) {
  const parts = String(selector || '').split('>>>').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  let root = document;
  let el = null;
  for (let i = 0; i < parts.length; i += 1) {
    if (!root || typeof root.querySelector !== 'function') return null;
    el = root.querySelector(parts[i]);
    if (!el) return null;
    if (i < parts.length - 1) {
      if (el.shadowRoot) {
        root = el.shadowRoot;
      } else if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try {
          root = el.contentDocument;
        } catch {
          return null;
        }
      } else {
        return null;
      }
    }
  }
  return el;
}`;

export const EXTRACT_TEXT_FN = `function(opts) {
  const format = opts && opts.format === 'text' ? 'text' : 'markdown';
  const maxChars = Math.min(100000, Math.max(500, Number(opts && opts.maxChars) || 20000));
  const includeIframes = !opts || opts.includeIframes !== false;
  const selector = opts && typeof opts.selector === 'string' ? opts.selector.trim() : '';

  function pierceQuery(sel) {
    const parts = sel.split('>>>').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) return null;
    let root = document;
    let el = null;
    for (let i = 0; i < parts.length; i += 1) {
      if (!root || typeof root.querySelector !== 'function') return null;
      el = root.querySelector(parts[i]);
      if (!el) return null;
      if (i < parts.length - 1) {
        if (el.shadowRoot) root = el.shadowRoot;
        else if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          try { root = el.contentDocument; } catch { return null; }
        } else return null;
      }
    }
    return el;
  }

  const rootEl = selector ? pierceQuery(selector) : (document.body || document.documentElement);
  if (!rootEl) {
    return { ok: false, error: selector ? ('Selector not found: ' + selector) : 'Empty document' };
  }

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD']);
  const BLOCK_TAGS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'NAV', 'ASIDE', 'BLOCKQUOTE', 'PRE', 'TR', 'HR']);
  const out = [];
  let charCount = 0;
  let truncated = false;

  function push(str) {
    if (truncated || !str) return;
    if (charCount + str.length > maxChars) {
      out.push(str.slice(0, Math.max(0, maxChars - charCount)));
      charCount = maxChars;
      truncated = true;
      return;
    }
    out.push(str);
    charCount += str.length;
  }

  function isHidden(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
    try {
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
    } catch {
      // ignore cross-realm computedStyle errors
    }
    return false;
  }

  function isPasswordField(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
    const type = String(el.getAttribute('type') || el.type || '').toLowerCase();
    if (type === 'password') return true;
    const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
    if (ac.includes('password') || ac.includes('one-time-code')) return true;
    const name = String(el.getAttribute('name') || el.getAttribute('aria-label') || '').toLowerCase();
    if (/(password|passwd|secret|密码)/i.test(name)) return true;
    return false;
  }

  function containsPasswordField(el, depth) {
    if (!el || depth > 12) return false;
    if (el.nodeType === 1 && isPasswordField(el)) return true;
    if (el.shadowRoot) {
      for (const ch of el.shadowRoot.childNodes || []) {
        if (containsPasswordField(ch, depth + 1)) return true;
      }
    }
    for (const ch of el.childNodes || []) {
      if (containsPasswordField(ch, depth + 1)) return true;
    }
    return false;
  }

  function walk(node, depth) {
    if (truncated || !node || depth > 40) return;
    if (node.nodeType === 3) {
      const txt = String(node.nodeValue || '').replace(/\\s+/g, ' ');
      if (txt.trim()) push(txt);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (SKIP_TAGS.has(tag) || isHidden(node)) return;

    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (isPasswordField(node)) {
        if (node.value) push('[REDACTED_PASSWORD]');
        return;
      }
      const val = typeof node.value === 'string' ? node.value.trim() : '';
      if (val) push(val.slice(0, 300));
      return;
    }

    if (tag === 'SELECT') {
      const selected = Array.from(node.selectedOptions || []).map((o) => (o.textContent || '').trim()).filter(Boolean);
      if (selected.length > 0) push(selected.join(', '));
      return;
    }

    if (tag === 'IFRAME' || tag === 'FRAME') {
      if (!includeIframes) return;
      const src = node.getAttribute('src') || '';
      try {
        const doc = node.contentDocument;
        if (doc && doc.body) {
          push('\\n');
          walk(doc.body, depth + 1);
          push('\\n');
          return;
        }
      } catch {
        // Cross-origin iframe
      }
      if (src) push('\\n[cross-origin iframe: ' + src.slice(0, 200) + ']\\n');
      return;
    }

    if (tag === 'BR') {
      push('\\n');
      return;
    }

    if (format === 'markdown' && /^H[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1));
      push('\\n' + '#'.repeat(level) + ' ');
      walkChildren(node, depth + 1);
      push('\\n\\n');
      return;
    }

    if (format === 'markdown' && tag === 'A') {
      const href = node.getAttribute('href') || '';
      const label = (node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim();
      if (label) {
        if (href && /^https?:\\/\\//i.test(href)) {
          push('[' + label.slice(0, 140) + '](' + href.slice(0, 300) + ')');
        } else {
          push(label.slice(0, 140));
        }
      }
      return;
    }

    if (format === 'markdown' && tag === 'LI') {
      push('\\n- ');
      walkChildren(node, depth + 1);
      return;
    }

    if (format === 'markdown' && tag === 'TABLE') {
      push('\\n');
      const rows = Array.from(node.querySelectorAll(':scope > thead > tr, :scope > tbody > tr, :scope > tr')).slice(0, 120);
      rows.forEach((tr, rowIdx) => {
        if (truncated) return;
        const cells = Array.from(tr.children || []).filter((c) => c.tagName === 'TD' || c.tagName === 'TH');
        if (cells.length === 0) return;
        const texts = cells.map((c) => {
          if (containsPasswordField(c, 0)) return '[REDACTED_PASSWORD]';
          return (c.innerText || c.textContent || '').replace(/\\s+/g, ' ').replace(/\\|/g, '\\\\|').trim().slice(0, 160);
        });
        push('| ' + texts.join(' | ') + ' |\\n');
        if (rowIdx === 0) {
          push('| ' + texts.map(() => '---').join(' | ') + ' |\\n');
        }
      });
      push('\\n');
      return;
    }

    if (format === 'markdown' && tag === 'PRE') {
      push('\\n\`\`\`\\n');
      push((node.textContent || '').slice(0, Math.min(8000, maxChars)));
      push('\\n\`\`\`\\n\\n');
      return;
    }

    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) push('\\n');
    walkChildren(node, depth + 1);
    if (isBlock) push('\\n');
  }

  function walkChildren(el, depth) {
    if (el.shadowRoot) {
      for (const child of el.shadowRoot.childNodes) {
        walk(child, depth);
        if (truncated) return;
      }
    }
    for (const child of el.childNodes) {
      walk(child, depth);
      if (truncated) return;
    }
  }

  walk(rootEl, 0);
  const content = out
    .join('')
    .replace(/[ \\t]+\\n/g, '\\n')
    .replace(/\\n{3,}/g, '\\n\\n')
    .trim();
  return {
    ok: true,
    title: document.title || '',
    url: location.href || '',
    format,
    charCount: content.length,
    truncated,
    content,
  };
}`;

export const SELECT_OPTION_FN = `function(opts) {
  const el = this;
  if (!el || el.tagName !== 'SELECT') {
    return { ok: false, error: 'Target element is not a <select> element' };
  }
  const options = Array.from(el.options || []);
  const targets = [];

  if (Array.isArray(opts.values) && opts.values.length > 0) {
    for (const val of opts.values) {
      const found = options.find((o) => o.value === String(val) || o.text.trim() === String(val));
      if (found) targets.push(found);
    }
  } else if (opts.value !== undefined && opts.value !== null) {
    const found = options.find((o) => o.value === String(opts.value));
    if (found) targets.push(found);
  } else if (opts.label !== undefined && opts.label !== null) {
    const want = String(opts.label).trim();
    const found = options.find((o) => o.text.trim() === want || o.label.trim() === want);
    if (found) targets.push(found);
  } else if (typeof opts.index === 'number' && Number.isInteger(opts.index)) {
    if (opts.index >= 0 && opts.index < options.length) {
      targets.push(options[opts.index]);
    }
  } else {
    return { ok: false, error: 'One of value, label, index, or values is required' };
  }

  if (targets.length === 0) {
    return {
      ok: false,
      error: 'No matching <option> found',
      availableOptions: options.slice(0, 30).map((o, idx) => ({ index: idx, value: o.value, label: o.text.trim() })),
    };
  }

  if (el.multiple) {
    const targetSet = new Set(targets);
    for (const o of options) {
      o.selected = targetSet.has(o);
    }
  } else {
    const picked = targets[0];
    el.value = picked.value;
    picked.selected = true;
  }

  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));

  const selected = Array.from(el.selectedOptions || []);
  return {
    ok: true,
    selectedValues: selected.map((o) => o.value),
    selectedLabels: selected.map((o) => o.text.trim()),
  };
}`;

export function createPageHelpers({ tabManager, debuggerDriver }) {
  async function resolveElementObjectId(tabId, { backendNodeId, selector }) {
    if (typeof backendNodeId === 'number') {
      const resolved = await debuggerDriver.sendCommand(
        tabId,
        'DOM.resolveNode',
        { backendNodeId },
        { internalTrustedHelper: true },
      );
      if (resolved?.object?.objectId) {
        return { objectId: resolved.object.objectId, backendNodeId };
      }
    }

    if (typeof selector === 'string' && selector.trim()) {
      const evalRes = await debuggerDriver.sendCommand(
        tabId,
        'Runtime.evaluate',
        {
          expression: `(${PIERCE_QUERY_FN})(${JSON.stringify(selector.trim())})`,
          returnByValue: false,
        },
        { internalTrustedHelper: true },
      );
      const objectId = evalRes?.result?.objectId;
      if (!objectId) {
        const err = new Error(`Selector "${selector}" did not match any element on tab ${tabId}`);
        err.code = BridgeErrorCode.INVALID_PARAMS;
        throw err;
      }
      const desc = await debuggerDriver.sendCommand(
        tabId,
        'DOM.describeNode',
        { objectId },
        { internalTrustedHelper: true },
      );
      return {
        objectId,
        backendNodeId: desc?.node?.backendNodeId,
        nodeName: desc?.node?.nodeName || '',
      };
    }

    const err = new Error('Either backendNodeId or selector is required');
    err.code = BridgeErrorCode.INVALID_PARAMS;
    throw err;
  }

  async function pierceQuery({ tabId, selector }) {
    const { capabilities } = await tabManager.assertTabAuthorized(tabId);
    if (!capabilities.allowDebugRead && !capabilities.allowInteraction) {
      const err = new Error('Querying DOM requires allowDebugRead or allowInteraction');
      err.code = BridgeErrorCode.CAPABILITY_DISABLED;
      throw err;
    }
    const { objectId, backendNodeId, nodeName } = await resolveElementObjectId(tabId, { selector });
    await debuggerDriver
      .sendCommand(tabId, 'Runtime.releaseObject', { objectId }, { internalTrustedHelper: true })
      .catch(() => {});
    return {
      found: typeof backendNodeId === 'number',
      backendNodeId,
      nodeName,
    };
  }

  async function extractText({ tabId, selector, format = 'markdown', maxChars = 20000, includeIframes = true }) {
    const { capabilities } = await tabManager.assertTabAuthorized(tabId);
    if (!capabilities.allowDebugRead) {
      const err = new Error('Extracting page text requires allowDebugRead to be enabled in the extension');
      err.code = BridgeErrorCode.CAPABILITY_DISABLED;
      throw err;
    }
    const safeOpts = {
      format: format === 'text' ? 'text' : 'markdown',
      maxChars: Math.min(100000, Math.max(500, Number(maxChars) || 20000)),
      includeIframes: includeIframes !== false,
      selector: typeof selector === 'string' ? selector.trim().slice(0, 512) : '',
    };
    const res = await debuggerDriver.sendCommand(
      tabId,
      'Runtime.evaluate',
      {
        expression: `(${EXTRACT_TEXT_FN})(${JSON.stringify(safeOpts)})`,
        returnByValue: true,
      },
      { internalTrustedHelper: true },
    );
    const val = res?.result?.value;
    if (!val || val.ok !== true) {
      const err = new Error(val?.error || res?.exceptionDetails?.text || 'Failed to extract text from page');
      err.code = BridgeErrorCode.CDP_ERROR;
      throw err;
    }
    return { tabId, ...val };
  }

  async function selectOption({ tabId, backendNodeId, selector, value, label, index, values }) {
    const { capabilities } = await tabManager.assertTabAuthorized(tabId);
    if (!capabilities.allowInteraction) {
      const err = new Error('Selecting option requires allowInteraction to be enabled in the extension');
      err.code = BridgeErrorCode.CAPABILITY_DISABLED;
      throw err;
    }
    const { objectId } = await resolveElementObjectId(tabId, { backendNodeId, selector });
    try {
      const safeOpts = {
        ...(value !== undefined ? { value: String(value) } : {}),
        ...(label !== undefined ? { label: String(label) } : {}),
        ...(typeof index === 'number' ? { index } : {}),
        ...(Array.isArray(values) ? { values: values.map((v) => String(v)) } : {}),
      };
      const res = await debuggerDriver.sendCommand(
        tabId,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: SELECT_OPTION_FN,
          arguments: [{ value: safeOpts }],
          returnByValue: true,
        },
        { internalTrustedHelper: true },
      );
      const val = res?.result?.value;
      if (!val || val.ok !== true) {
        const err = new Error(val?.error || res?.exceptionDetails?.text || 'Failed to select option');
        err.code = BridgeErrorCode.INVALID_PARAMS;
        if (val?.availableOptions) err.data = { availableOptions: val.availableOptions };
        throw err;
      }
      return { tabId, ...val };
    } finally {
      await debuggerDriver
        .sendCommand(tabId, 'Runtime.releaseObject', { objectId }, { internalTrustedHelper: true })
        .catch(() => {});
    }
  }

  return {
    pierceQuery,
    extractText,
    selectOption,
  };
}
