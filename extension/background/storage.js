/**
 * Persistent (chrome.storage.local) and ephemeral session (chrome.storage.session)
 * state store for the MV3 service worker. Never relies on in-memory SW globals.
 *
 * v0.2.0: Supports multiple independent DSH connection profiles (each with its own
 * wsUrl, token, label, capabilities, and blockedOriginPatterns) while keeping full
 * backward compatibility with v0.1.0 flat config fields.
 */
import {
  DEFAULT_EXTENSION_CAPABILITIES,
  normalizeAuditEntry,
  normalizeCapabilities,
} from '../shared/protocol.js';

export const LOCAL_CONFIG_KEY = 'dshBridgeConfig';
export const SESSION_STATE_KEY = 'dshBridgeSession';

const MAX_PROFILES = 16;
const MAX_AUDIT_ENTRIES = 50;

function makeProfileId() {
  return `prof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function defaultLabelForWsUrl(wsUrl, fallback = '默认实例') {
  if (typeof wsUrl !== 'string' || !wsUrl.trim()) return fallback;
  try {
    const parsed = new URL(wsUrl.trim());
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
      return `本地 DSH (${parsed.host})`;
    }
    return parsed.host;
  } catch {
    return fallback;
  }
}

function normalizeProfile(raw, index = 0) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const wsUrl = typeof src.wsUrl === 'string' ? src.wsUrl.trim() : '';
  const token = typeof src.token === 'string' ? src.token.trim() : '';
  const id =
    typeof src.id === 'string' && src.id.trim().length > 0
      ? src.id.trim().slice(0, 64)
      : index === 0
        ? 'default'
        : makeProfileId();
  const label =
    typeof src.label === 'string' && src.label.trim().length > 0
      ? src.label.trim().slice(0, 80)
      : defaultLabelForWsUrl(wsUrl, index === 0 ? '默认实例' : `实例 ${index + 1}`);
  return {
    id,
    label,
    wsUrl,
    token,
    capabilities: normalizeCapabilities(src.capabilities),
    lastConnectedAt:
      typeof src.lastConnectedAt === 'number' && Number.isFinite(src.lastConnectedAt)
        ? src.lastConnectedAt
        : 0,
  };
}

export const DEFAULT_LOCAL_CONFIG = Object.freeze({
  wsUrl: '',
  token: '',
  label: '默认实例',
  autoReconnect: true,
  desiredConnected: false,
  activeProfileId: 'default',
  profiles: Object.freeze([
    Object.freeze({
      id: 'default',
      label: '默认实例',
      wsUrl: '',
      token: '',
      capabilities: { ...DEFAULT_EXTENSION_CAPABILITIES, blockedOriginPatterns: [] },
      lastConnectedAt: 0,
    }),
  ]),
  capabilities: { ...DEFAULT_EXTENSION_CAPABILITIES, blockedOriginPatterns: [] },
});

export const DEFAULT_SESSION_STATE = Object.freeze({
  connectionState: 'disconnected', // disconnected | connecting | connected | sleeping | auth_error
  lastError: '',
  remoteMode: 'native',
  paused: false,
  managedGroupId: null,
  attachedTabIds: [],
  offscreenState: 'idle', // idle | creating | ready
  recentTransfers: [],
  recentAudit: [],
});

function buildConfigView(raw) {
  let profiles;
  if (Array.isArray(raw?.profiles) && raw.profiles.length > 0) {
    const seen = new Set();
    profiles = [];
    for (let i = 0; i < raw.profiles.length && profiles.length < MAX_PROFILES; i += 1) {
      const p = normalizeProfile(raw.profiles[i], i);
      if (seen.has(p.id)) p.id = makeProfileId();
      seen.add(p.id);
      profiles.push(p);
    }
  } else {
    // Seamless v0.1.0 -> v0.2.0 migration
    profiles = [
      normalizeProfile(
        {
          id: 'default',
          label: raw?.label || defaultLabelForWsUrl(raw?.wsUrl, '默认实例'),
          wsUrl: raw?.wsUrl || '',
          token: raw?.token || '',
          capabilities: raw?.capabilities,
          lastConnectedAt: 0,
        },
        0,
      ),
    ];
  }

  let activeProfileId =
    typeof raw?.activeProfileId === 'string' && profiles.some((p) => p.id === raw.activeProfileId)
      ? raw.activeProfileId
      : profiles[0].id;
  const active = profiles.find((p) => p.id === activeProfileId) || profiles[0];
  activeProfileId = active.id;

  return {
    wsUrl: active.wsUrl,
    token: active.token,
    label: active.label,
    autoReconnect: typeof raw?.autoReconnect === 'boolean' ? raw.autoReconnect : true,
    desiredConnected: typeof raw?.desiredConnected === 'boolean' ? raw.desiredConnected : false,
    activeProfileId,
    profiles,
    capabilities: normalizeCapabilities(active.capabilities),
  };
}

export async function getLocalConfig(storage = chrome.storage.local) {
  const data = await storage.get(LOCAL_CONFIG_KEY);
  const raw = data?.[LOCAL_CONFIG_KEY];
  if (!raw || typeof raw !== 'object') {
    return buildConfigView(DEFAULT_LOCAL_CONFIG);
  }
  return buildConfigView(raw);
}

export async function patchLocalConfig(patch, storage = chrome.storage.local) {
  const current = await getLocalConfig(storage);
  const profiles = current.profiles.map((p) => ({
    ...p,
    capabilities: normalizeCapabilities(p.capabilities),
  }));
  let activeProfileId = current.activeProfileId;

  if (Array.isArray(patch.profiles) && patch.profiles.length > 0) {
    const normalized = patch.profiles.slice(0, MAX_PROFILES).map((p, idx) => normalizeProfile(p, idx));
    profiles.splice(0, profiles.length, ...normalized);
  }
  if (typeof patch.activeProfileId === 'string' && profiles.some((p) => p.id === patch.activeProfileId)) {
    activeProfileId = patch.activeProfileId;
  }

  const activeIdx = Math.max(0, profiles.findIndex((p) => p.id === activeProfileId));
  const active = { ...profiles[activeIdx] };
  if (typeof patch.wsUrl === 'string') active.wsUrl = patch.wsUrl.trim();
  if (typeof patch.token === 'string') active.token = patch.token.trim();
  if (typeof patch.label === 'string' && patch.label.trim()) active.label = patch.label.trim().slice(0, 80);
  if (patch.capabilities) active.capabilities = normalizeCapabilities(patch.capabilities);
  if (typeof patch.lastConnectedAt === 'number' && Number.isFinite(patch.lastConnectedAt)) {
    active.lastConnectedAt = patch.lastConnectedAt;
  }
  profiles[activeIdx] = active;

  const next = buildConfigView({
    autoReconnect: typeof patch.autoReconnect === 'boolean' ? patch.autoReconnect : current.autoReconnect,
    desiredConnected: typeof patch.desiredConnected === 'boolean' ? patch.desiredConnected : current.desiredConnected,
    activeProfileId: active.id,
    profiles,
  });
  await storage.set({ [LOCAL_CONFIG_KEY]: next });
  return next;
}

/**
 * Save pairing credentials into a matching profile (matched by explicit profileId or same wsUrl),
 * or create a new profile when pairing to a distinct DSH instance so existing profiles stay intact.
 */
export async function upsertProfile(
  { id, wsUrl, token, label, capabilities, createNew = false } = {},
  storage = chrome.storage.local,
) {
  const current = await getLocalConfig(storage);
  const cleanUrl = typeof wsUrl === 'string' ? wsUrl.trim() : '';
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  const profiles = current.profiles.map((p) => ({
    ...p,
    capabilities: normalizeCapabilities(p.capabilities),
  }));

  let targetIdx = -1;
  if (!createNew) {
    if (typeof id === 'string' && id) {
      targetIdx = profiles.findIndex((p) => p.id === id);
    }
    if (targetIdx < 0 && cleanUrl) {
      targetIdx = profiles.findIndex((p) => p.wsUrl === cleanUrl);
    }
    // Reuse initial empty default placeholder instead of leaving a blank orphan profile behind.
    if (targetIdx < 0 && profiles.length === 1 && !profiles[0].wsUrl && !profiles[0].token) {
      targetIdx = 0;
    }
  }

  let activeProfileId;
  if (targetIdx >= 0) {
    const prev = profiles[targetIdx];
    const nextLabel =
      typeof label === 'string' && label.trim()
        ? label.trim().slice(0, 80)
        : prev.label && prev.label !== '默认实例'
          ? prev.label
          : defaultLabelForWsUrl(cleanUrl || prev.wsUrl, '默认实例');
    profiles[targetIdx] = normalizeProfile(
      {
        ...prev,
        wsUrl: cleanUrl || prev.wsUrl,
        token: cleanToken || prev.token,
        label: nextLabel,
        capabilities: capabilities ? normalizeCapabilities(capabilities) : prev.capabilities,
      },
      targetIdx,
    );
    activeProfileId = profiles[targetIdx].id;
  } else {
    const created = normalizeProfile(
      {
        id: makeProfileId(),
        wsUrl: cleanUrl,
        token: cleanToken,
        label:
          typeof label === 'string' && label.trim()
            ? label.trim().slice(0, 80)
            : defaultLabelForWsUrl(cleanUrl, `实例 ${profiles.length + 1}`),
        capabilities: capabilities ? normalizeCapabilities(capabilities) : DEFAULT_EXTENSION_CAPABILITIES,
      },
      profiles.length,
    );
    if (profiles.length >= MAX_PROFILES) {
      profiles.pop();
    }
    profiles.push(created);
    activeProfileId = created.id;
  }

  const next = buildConfigView({
    autoReconnect: current.autoReconnect,
    desiredConnected: current.desiredConnected,
    activeProfileId,
    profiles,
  });
  await storage.set({ [LOCAL_CONFIG_KEY]: next });
  return next;
}

export async function switchProfile(profileId, storage = chrome.storage.local) {
  const current = await getLocalConfig(storage);
  if (!current.profiles.some((p) => p.id === profileId)) {
    throw new Error(`Profile "${profileId}" not found`);
  }
  const next = buildConfigView({
    ...current,
    activeProfileId: profileId,
  });
  await storage.set({ [LOCAL_CONFIG_KEY]: next });
  return next;
}

export async function renameProfile(profileId, label, storage = chrome.storage.local) {
  const cleanLabel = typeof label === 'string' ? label.trim().slice(0, 80) : '';
  if (!cleanLabel) throw new Error('Profile name cannot be empty');
  const current = await getLocalConfig(storage);
  const profiles = current.profiles.map((p) => (p.id === profileId ? { ...p, label: cleanLabel } : p));
  if (!profiles.some((p) => p.id === profileId)) {
    throw new Error(`Profile "${profileId}" not found`);
  }
  const next = buildConfigView({ ...current, profiles });
  await storage.set({ [LOCAL_CONFIG_KEY]: next });
  return next;
}

export async function deleteProfile(profileId, storage = chrome.storage.local) {
  const current = await getLocalConfig(storage);
  const remaining = current.profiles.filter((p) => p.id !== profileId);
  if (remaining.length === current.profiles.length) {
    throw new Error(`Profile "${profileId}" not found`);
  }
  const nextProfiles =
    remaining.length > 0
      ? remaining
      : [normalizeProfile({ id: 'default', label: '默认实例', wsUrl: '', token: '' }, 0)];
  const nextActive =
    current.activeProfileId === profileId ? nextProfiles[0].id : current.activeProfileId;
  const next = buildConfigView({
    ...current,
    activeProfileId: nextActive,
    profiles: nextProfiles,
  });
  await storage.set({ [LOCAL_CONFIG_KEY]: next });
  return next;
}

export async function getSessionState(storage = chrome.storage.session) {
  const data = await storage.get(SESSION_STATE_KEY);
  const raw = data?.[SESSION_STATE_KEY];
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SESSION_STATE, attachedTabIds: [], recentTransfers: [], recentAudit: [] };
  }
  return {
    connectionState: typeof raw.connectionState === 'string' ? raw.connectionState : 'disconnected',
    lastError: typeof raw.lastError === 'string' ? raw.lastError : '',
    remoteMode: typeof raw.remoteMode === 'string' ? raw.remoteMode : 'native',
    paused: Boolean(raw.paused),
    managedGroupId: typeof raw.managedGroupId === 'number' ? raw.managedGroupId : null,
    attachedTabIds: Array.isArray(raw.attachedTabIds)
      ? raw.attachedTabIds.filter((id) => typeof id === 'number')
      : [],
    offscreenState: typeof raw.offscreenState === 'string' ? raw.offscreenState : 'idle',
    recentTransfers: Array.isArray(raw.recentTransfers) ? raw.recentTransfers.slice(0, 20) : [],
    recentAudit: Array.isArray(raw.recentAudit)
      ? raw.recentAudit.slice(0, MAX_AUDIT_ENTRIES).map((e) => normalizeAuditEntry(e))
      : [],
  };
}

export async function patchSessionState(patch, storage = chrome.storage.session) {
  const current = await getSessionState(storage);
  const next = {
    ...current,
    ...patch,
    paused: typeof patch.paused === 'boolean' ? patch.paused : current.paused,
    attachedTabIds: Array.isArray(patch.attachedTabIds)
      ? [...new Set(patch.attachedTabIds.filter((id) => typeof id === 'number'))]
      : current.attachedTabIds,
    recentTransfers: Array.isArray(patch.recentTransfers)
      ? patch.recentTransfers.slice(0, 20)
      : current.recentTransfers,
    recentAudit: Array.isArray(patch.recentAudit)
      ? patch.recentAudit.slice(0, MAX_AUDIT_ENTRIES).map((e) => normalizeAuditEntry(e))
      : current.recentAudit,
  };
  await storage.set({ [SESSION_STATE_KEY]: next });
  return next;
}

export async function appendRecentTransfer(entry, storage = chrome.storage.session) {
  const current = await getSessionState(storage);
  const nextTransfers = [
    { ...entry, timestamp: entry.timestamp ?? Date.now() },
    ...current.recentTransfers,
  ].slice(0, 20);
  return patchSessionState({ recentTransfers: nextTransfers }, storage);
}

export async function appendRecentAudit(entry, storage = chrome.storage.session) {
  const current = await getSessionState(storage);
  const normalized = normalizeAuditEntry(entry);
  const deduped = current.recentAudit.filter((item) => item.id !== normalized.id);
  const nextAudit = [normalized, ...deduped].slice(0, MAX_AUDIT_ENTRIES);
  return patchSessionState({ recentAudit: nextAudit }, storage);
}
