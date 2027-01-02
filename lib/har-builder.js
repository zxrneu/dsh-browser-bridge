/**
 * Zero-dependency HAR 1.2 archive builder for debugging exports (`browser_export` format="har").
 * Always redacts sensitive auth/cookie headers unless explicitly allowed after dual-layer guardrails.
 */

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-api-key',
]);

function headersToHarList(headersObj, includeSensitiveHeaders = false) {
  if (!headersObj || typeof headersObj !== 'object') return [];
  const out = [];
  for (const [name, rawVal] of Object.entries(headersObj)) {
    const redacted = !includeSensitiveHeaders && SENSITIVE_HEADER_NAMES.has(name.toLowerCase());
    out.push({
      name,
      value: redacted ? '[REDACTED]' : String(rawVal ?? ''),
    });
  }
  return out;
}

function queryStringFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const params = [];
    for (const [name, value] of parsed.searchParams.entries()) {
      params.push({ name, value });
    }
    return params;
  } catch {
    return [];
  }
}

/**
 * Build a standard HAR 1.2 JSON object from buffered BridgeSessionManager network entries.
 * @param {{
 *   pageTitle?: string,
 *   pageUrl?: string,
 *   requests: Array<Record<string, any>>,
 *   bodiesByRequestId?: Map<string, { body: string, base64Encoded?: boolean }>,
 *   includeSensitiveHeaders?: boolean,
 *   version?: string,
 * }} opts
 */
export function buildHarArchive({
  pageTitle = '',
  pageUrl = '',
  requests = [],
  bodiesByRequestId = new Map(),
  includeSensitiveHeaders = false,
  version = '0.2.0',
} = {}) {
  const pageId = 'page_1';
  const startedDateTime =
    requests.length > 0 && typeof requests[0].startedAt === 'number'
      ? new Date(requests[0].startedAt).toISOString()
      : new Date().toISOString();

  const entries = requests.map((req) => {
    const startedMs =
      typeof req.startedAt === 'number'
        ? req.startedAt
        : typeof req.timestamp === 'number'
          ? Math.round(req.timestamp * 1000)
          : Date.now();
    const time = typeof req.durationMs === 'number' && Number.isFinite(req.durationMs) ? req.durationMs : 0;
    const bodyRec = req.requestId ? bodiesByRequestId.get(req.requestId) : undefined;
    const mimeType = req.mimeType || 'application/octet-stream';
    const content = {
      size: typeof req.encodedDataLength === 'number' ? req.encodedDataLength : bodyRec ? bodyRec.body.length : 0,
      mimeType,
      ...(bodyRec
        ? {
            text: bodyRec.body,
            ...(bodyRec.base64Encoded ? { encoding: 'base64' } : {}),
          }
        : {}),
    };

    return {
      pageref: pageId,
      startedDateTime: new Date(startedMs).toISOString(),
      time,
      request: {
        method: req.method || 'GET',
        url: req.url || '',
        httpVersion: 'HTTP/1.1',
        cookies: [],
        headers: headersToHarList(req.requestHeaders, includeSensitiveHeaders),
        queryString: queryStringFromUrl(req.url || ''),
        headersSize: -1,
        bodySize: -1,
      },
      response: {
        status: typeof req.status === 'number' ? req.status : 0,
        statusText: req.statusText || (req.failed ? String(req.errorText || 'FAILED') : ''),
        httpVersion: 'HTTP/1.1',
        cookies: [],
        headers: headersToHarList(req.responseHeaders, includeSensitiveHeaders),
        content,
        redirectURL: '',
        headersSize: -1,
        bodySize: typeof req.encodedDataLength === 'number' ? req.encodedDataLength : -1,
        ...(req.failed && req.errorText ? { _error: req.errorText } : {}),
      },
      cache: {},
      timings: {
        send: 0,
        wait: time,
        receive: 0,
      },
      ...(req.type ? { _resourceType: String(req.type).toLowerCase() } : {}),
    };
  });

  return {
    log: {
      version: '1.2',
      creator: {
        name: 'dsh-browser-bridge',
        version,
      },
      pages: [
        {
          startedDateTime,
          id: pageId,
          title: pageTitle || pageUrl || 'DSH Browser Bridge Export',
          pageTimings: {
            onContentLoad: -1,
            onLoad: -1,
          },
        },
      ],
      entries,
    },
  };
}
