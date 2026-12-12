/**
 * MAGA Remote Gateway — Configuration, State Paths, Device Lock & Atomic 0600 Storage
 * Zero third-party dependencies (Node >= 22 built-ins only).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import {
  ensureRemoteDir,
  getRemotePaths,
  isPosixPermsEnforced,
  isWindowsNamedPipe,
  readJsonSafe,
  resolveRemoteDir,
  resolveCompanionSockPath,
  resolveSockPath,
  withDevicesLock,
  writeAtomicFile,
  writeJsonAtomic,
} from '../shared/fs-paths.mjs';

export {
  ensureRemoteDir,
  getRemotePaths,
  isPosixPermsEnforced,
  isWindowsNamedPipe,
  readJsonSafe,
  resolveRemoteDir,
  resolveCompanionSockPath,
  resolveSockPath,
  withDevicesLock,
  writeAtomicFile,
  writeJsonAtomic,
};

export const ALLOWED_TRANSPORTS = Object.freeze([
  'loopback',
  'trusted-proxy',
  'tailscale-serve',
  'cloudflare-access',
]);
export const ALLOWED_TRANSPORT_SET = new Set(ALLOWED_TRANSPORTS);

export const ALLOWED_ROLES = Object.freeze(['observe', 'steer', 'admin']);
export const ALLOWED_ROLE_SET = new Set(ALLOWED_ROLES);
export const MAX_TICKETS_PER_DEVICE = 24;

export const DEFAULT_REMOTE_CONFIG = Object.freeze({
  enabled: false,
  port: 18791,
  transport: 'loopback',
  allowedHosts: ['127.0.0.1', 'localhost'],
  allowedOrigins: [],
  cfAccessTeamDomain: '',
  cfAccessAud: '',
  tailscaleAllowedUsers: [],
  allowLocalPairingWithoutEdge: true,
  androidBuild: {
    includeUaTag: false,
    uaTag: '',
  },
});

export const ANDROID_UA_TAG_RE = /^[A-Za-z0-9._/-]{8,96}$/;

export const DEFAULT_CODEX_CONFIG = Object.freeze({
  enabled: true,
  autoStart: false,
  mode: 'cdp',
  cdpHost: '127.0.0.1',
  cdpPort: 0,
  cdpPollMs: 3000,
  cdpUrl: '',
  uploadSubdir: '.agy-codex-uploads',
  defaultApprovalPolicy: 'on-request',
  defaultSandboxPolicy: 'workspace-write',
  autoStartQueueDelayMs: 350,
  loveappUrl: '',
  loveappFallbackUrl: '',
  loveappUserAgent: 'LT-APP',
});

const ALLOWED_CDP_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackCdpHost(host) {
  const clean = String(host || '').trim().toLowerCase();
  return ALLOWED_CDP_HOSTS.has(clean);
}

export function normalizeCodexConfig(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const delayMs = Number(src.autoStartQueueDelayMs);
  const pollMs = Number(src.cdpPollMs);
  const portNum = Number(src.cdpPort);
  const rawHost = String(src.cdpHost ?? DEFAULT_CODEX_CONFIG.cdpHost).trim();
  if (rawHost && !isLoopbackCdpHost(rawHost)) {
    throw new Error(`refusing_non_loopback_cdp:${rawHost}`);
  }
  const cdpHost = rawHost ? rawHost.toLowerCase().replace(/^\[|\]$/g, '') : DEFAULT_CODEX_CONFIG.cdpHost;
  const rawCdpUrl = String(src.cdpUrl ?? '').trim().slice(0, 256);
  if (rawCdpUrl) {
    let parsed;
    try {
      parsed = new URL(rawCdpUrl);
    } catch {
      throw new Error('invalid_codex_cdp_url');
    }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol) || !isLoopbackCdpHost(parsed.hostname)) {
      throw new Error(`refusing_non_loopback_cdp:${parsed.hostname}`);
    }
  }
  const uploadSubdir = String(src.uploadSubdir ?? DEFAULT_CODEX_CONFIG.uploadSubdir)
    .trim()
    .replace(/[\\/]+/g, '')
    .slice(0, 64) || DEFAULT_CODEX_CONFIG.uploadSubdir;
  return {
    enabled: src.enabled !== false,
    autoStart: Boolean(src.autoStart),
    mode: String(src.mode || DEFAULT_CODEX_CONFIG.mode).trim() || DEFAULT_CODEX_CONFIG.mode,
    cdpHost,
    cdpPort: Number.isInteger(portNum) && portNum >= 0 && portNum <= 65535 ? portNum : DEFAULT_CODEX_CONFIG.cdpPort,
    cdpPollMs: Number.isFinite(pollMs) && pollMs >= 500 && pollMs <= 60_000 ? Math.round(pollMs) : DEFAULT_CODEX_CONFIG.cdpPollMs,
    cdpUrl: rawCdpUrl,
    uploadSubdir,
    defaultApprovalPolicy: String(src.defaultApprovalPolicy || DEFAULT_CODEX_CONFIG.defaultApprovalPolicy).trim(),
    defaultSandboxPolicy: String(src.defaultSandboxPolicy || DEFAULT_CODEX_CONFIG.defaultSandboxPolicy).trim(),
    autoStartQueueDelayMs: Number.isFinite(delayMs) && delayMs >= 0 && delayMs <= 10_000 ? Math.round(delayMs) : DEFAULT_CODEX_CONFIG.autoStartQueueDelayMs,
    loveappUrl: String(src.loveappUrl ?? '').trim().replace(/\/+$/, '').slice(0, 256),
    loveappFallbackUrl: String(src.loveappFallbackUrl ?? '').trim().replace(/\/+$/, '').slice(0, 256),
    loveappUserAgent: String(src.loveappUserAgent || DEFAULT_CODEX_CONFIG.loveappUserAgent).trim().slice(0, 64),
  };
}

export function normalizeAndroidBuildConfig(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const includeUaTag = Boolean(src.includeUaTag);
  const uaTag = String(src.uaTag ?? '').trim();
  if (uaTag && !ANDROID_UA_TAG_RE.test(uaTag)) {
    throw new Error('invalid_android_ua_tag');
  }
  if (includeUaTag && !uaTag) {
    throw new Error('missing_android_ua_tag');
  }
  return { includeUaTag, uaTag };
}

export function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function normalizeStringArray(val, fallback = []) {
  if (!Array.isArray(val)) return [...fallback];
  return val
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
}

export function normalizePrivateIp(raw) {
  const ip = String(raw ?? '').trim().toLowerCase();
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return ip;
  }
  if (isIP(ip) === 6 && !ip.includes('%')) {
    const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
    if (canonical === '::1' || /^f[cd]/.test(canonical)) return canonical;
  }
  return null;
}

export function normalizeProxyConfig(input = {}, token) {
  const raw = String(input?.origin || '').trim();
  let url;
  try {
    url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  } catch {
    throw new Error('invalid_proxy_origin');
  }
  if (url.protocol !== 'https:' || !url.hostname.includes('.') || url.port === '0' ||
      isIP(url.hostname) || /[\s*\\?#@]/.test(raw) || url.pathname !== '/' || url.username || url.password) {
    throw new Error('invalid_proxy_origin');
  }
  const listenIp = normalizePrivateIp(input.listenIp ?? '127.0.0.1');
  const peerIp = normalizePrivateIp(input.peerIp ?? '127.0.0.1');
  if (!listenIp || !peerIp) throw new Error('invalid_proxy_ip');

  let tokenHash = input.tokenHash;
  if (token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error('invalid_proxy_token');
    tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  }
  if (!/^[a-f0-9]{64}$/.test(tokenHash || '')) throw new Error('invalid_proxy_token');
  return { origin: url.origin, listenIp, peerIp, tokenHash };
}

export function proxyBackendUrl(config, port) {
  const ip = config.transport === 'trusted-proxy' ? config.proxy.listenIp : '127.0.0.1';
  return `http://${ip.includes(':') ? '[' + ip + ']' : ip}:${port}`;
}

export function validateAndNormalizeConfig(raw = {}, overrides = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const ov = overrides && typeof overrides === 'object' && !Array.isArray(overrides) ? overrides : {};
  const merged = { ...DEFAULT_REMOTE_CONFIG, ...src, ...ov };

  const transport = String(merged.transport || 'loopback').trim();
  if (!ALLOWED_TRANSPORT_SET.has(transport)) throw new Error(`invalid_transport:${transport}`);
  const proxy = transport === 'trusted-proxy' ? normalizeProxyConfig(merged.proxy) : null;
  // Host overrides cannot open up a listener. Only a validated proxy configuration can select a LAN IP.
  const hostCandidates = [
    ov.host,
    ov.bindHost,
    ov.listenHost,
    ov.hostname,
    src.host,
    src.bindHost,
    src.listenHost,
    src.hostname,
    process.env.MAGA_REMOTE_HOST,
  ];
  for (const cand of hostCandidates) {
    const host = String(cand ?? '').trim();
    if (host && host !== '127.0.0.1' && host !== proxy?.listenIp) {
      throw new Error(`refusing_non_loopback_bind:${String(cand)}`);
    }
  }

  const allowEphemeralPort = ov.port === 0;
  const port = Number(merged.port);
  if (!Number.isInteger(port) || (allowEphemeralPort ? port < 0 || port > 65535 : port < 1 || port > 65535)) {
    throw new Error(`invalid_port:${String(merged.port)}`);
  }

  const allowedHosts = normalizeStringArray(
    merged.allowedHosts,
    DEFAULT_REMOTE_CONFIG.allowedHosts
  ).map((h) => h.toLowerCase());
  const allowedOrigins = normalizeStringArray(merged.allowedOrigins, []);
  const tailscaleAllowedUsers = normalizeStringArray(merged.tailscaleAllowedUsers, []).map((u) => u.toLowerCase());

  const cfAccessTeamDomain = String(merged.cfAccessTeamDomain || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();

  let cfAccessAud = '';
  if (Array.isArray(merged.cfAccessAud)) {
    cfAccessAud = merged.cfAccessAud.map((s) => String(s ?? '').trim()).filter(Boolean);
  } else {
    cfAccessAud = String(merged.cfAccessAud || '').trim();
  }

  const hasExplicitLocalPair =
    Object.prototype.hasOwnProperty.call(ov, 'allowLocalPairingWithoutEdge') ||
    Object.prototype.hasOwnProperty.call(src, 'allowLocalPairingWithoutEdge');
  const allowLocalPairingWithoutEdge = hasExplicitLocalPair
    ? merged.allowLocalPairingWithoutEdge !== false
    : transport === 'loopback';

  const androidBuild = normalizeAndroidBuildConfig(merged.androidBuild);
  const codex = normalizeCodexConfig(merged.codex);

  return {
    enabled: Boolean(merged.enabled),
    port,
    host: proxy?.listenIp || '127.0.0.1',
    ...(merged.proxy ? { proxy: proxy || merged.proxy } : {}),
    transport,
    allowedHosts: proxy ? [new URL(proxy.origin).host] : (allowedHosts.length > 0 ? allowedHosts : [...DEFAULT_REMOTE_CONFIG.allowedHosts]),
    allowedOrigins: proxy ? [proxy.origin] : allowedOrigins,
    cfAccessTeamDomain,
    cfAccessAud,
    tailscaleAllowedUsers,
    allowLocalPairingWithoutEdge,
    androidBuild,
    codex,
  };
}

export function loadRemoteConfig({ remoteDir = null, overrides = {} } = {}) {
  const { configFile } = getRemotePaths(remoteDir);
  const raw = readJsonSafe(configFile, {});
  if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error('invalid_config_json');
  }
  return validateAndNormalizeConfig(raw || {}, overrides);
}

export function saveRemoteConfig(config, { remoteDir = null } = {}) {
  const { configFile } = getRemotePaths(remoteDir);
  const normalized = validateAndNormalizeConfig(config);
  const persisted = {
    ...(normalized.proxy ? { proxy: normalized.proxy } : {}),
    enabled: normalized.enabled,
    port: normalized.port,
    transport: normalized.transport,
    allowedHosts: normalized.allowedHosts,
    allowedOrigins: normalized.allowedOrigins,
    cfAccessTeamDomain: normalized.cfAccessTeamDomain,
    cfAccessAud: normalized.cfAccessAud,
    tailscaleAllowedUsers: normalized.tailscaleAllowedUsers,
    allowLocalPairingWithoutEdge: normalized.allowLocalPairingWithoutEdge,
    ...(normalized.androidBuild?.includeUaTag || normalized.androidBuild?.uaTag
      ? { androidBuild: normalized.androidBuild }
      : {}),
    ...(config && typeof config === 'object' && config.codex ? { codex: normalized.codex } : {}),
  };
  writeJsonAtomic(configFile, persisted, { mode: 0o600, dirMode: 0o700 });
  return persisted;
}

function isValidP256JwkPair(pubJwk, privJwk) {
  if (!pubJwk || !privJwk || typeof pubJwk !== 'object' || typeof privJwk !== 'object') return false;
  if (pubJwk.kty !== 'EC' || pubJwk.crv !== 'P-256' || privJwk.kty !== 'EC' || privJwk.crv !== 'P-256') return false;
  try {
    crypto.createPublicKey({ key: pubJwk, format: 'jwk' });
    crypto.createPrivateKey({ key: privJwk, format: 'jwk' });
    return true;
  } catch {
    return false;
  }
}

export function loadOrCreateGatewayIdentity({ remoteDir = null, now = Date.now } = {}) {
  const { identityFile } = getRemotePaths(remoteDir);
  const existing = readJsonSafe(identityFile, null);
  const existingFp =
    typeof existing?.gatewayFingerprint === 'string'
      ? existing.gatewayFingerprint.trim()
      : typeof existing?.fingerprint === 'string'
        ? existing.fingerprint.trim()
        : '';

  if (existingFp && isValidP256JwkPair(existing?.publicKeyJwk, existing?.privateKeyJwk)) {
    return {
      gatewayFingerprint: existingFp,
      publicKeyJwk: existing.publicKeyJwk,
      privateKeyJwk: existing.privateKeyJwk,
      createdAt: parseTimestampMs(existing?.createdAt) || now(),
    };
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKeyJwk = publicKey.export({ format: 'jwk' });
  const privateKeyJwk = privateKey.export({ format: 'jwk' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const gatewayFingerprint = existingFp || crypto.createHash('sha256').update(spkiDer).digest('hex');
  const identity = {
    gatewayFingerprint,
    publicKeyJwk,
    privateKeyJwk,
    createdAt: parseTimestampMs(existing?.createdAt) || now(),
  };
  writeJsonAtomic(identityFile, identity, { mode: 0o600, dirMode: 0o700 });
  return identity;
}

export function writeGatewayPid({ remoteDir = null, port, pid = process.pid, startedAt = Date.now() } = {}) {
  const { pidFile } = getRemotePaths(remoteDir);
  writeJsonAtomic(pidFile, { pid, startedAt, port }, { mode: 0o600, dirMode: 0o700 });
  return pidFile;
}

export function removeGatewayPid({ remoteDir = null, pid = process.pid } = {}) {
  const { pidFile } = getRemotePaths(remoteDir);
  try {
    const existing = readJsonSafe(pidFile, null);
    if (existing && typeof existing.pid === 'number' && existing.pid !== pid) {
      return false;
    }
    fs.rmSync(pidFile, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function readDevices({ remoteDir = null } = {}) {
  const { devicesFile } = getRemotePaths(remoteDir);
  const data = readJsonSafe(devicesFile, { devices: [] });
  const list = Array.isArray(data?.devices) ? data.devices : [];
  return list.filter((d) => d && typeof d === 'object' && typeof d.deviceId === 'string' && d.deviceId);
}

export function writeDevices(devices, { remoteDir = null } = {}) {
  const { devicesFile } = getRemotePaths(remoteDir);
  const clean = Array.isArray(devices) ? devices : [];
  writeJsonAtomic(devicesFile, { devices: clean }, { mode: 0o600, dirMode: 0o700 });
  return clean;
}

export function readDeviceLastSeen({ remoteDir = null } = {}) {
  const { deviceLastSeenFile } = getRemotePaths(remoteDir);
  const data = readJsonSafe(deviceLastSeenFile, { lastSeen: {} });
  if (!data || typeof data !== 'object' || typeof data.lastSeen !== 'object' || Array.isArray(data.lastSeen)) {
    return {};
  }
  return { ...data.lastSeen };
}

export function updateDeviceLastSeen(deviceId, ts, { remoteDir = null } = {}) {
  if (!deviceId || typeof deviceId !== 'string') return;
  const { deviceLastSeenFile } = getRemotePaths(remoteDir);
  const current = readDeviceLastSeen({ remoteDir });
  current[deviceId] = ts;
  writeJsonAtomic(deviceLastSeenFile, { lastSeen: current }, { mode: 0o600, dirMode: 0o700 });
}

export function readPairing({ remoteDir = null } = {}) {
  const { pairingFile } = getRemotePaths(remoteDir);
  const data = readJsonSafe(pairingFile, null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  return data;
}

export function writePairing(pairing, { remoteDir = null } = {}) {
  const { pairingFile } = getRemotePaths(remoteDir);
  writeJsonAtomic(pairingFile, pairing, { mode: 0o600, dirMode: 0o700 });
  return pairing;
}

export function clearPairing({ remoteDir = null } = {}) {
  const { pairingFile } = getRemotePaths(remoteDir);
  try {
    fs.rmSync(pairingFile, { force: true });
  } catch {}
}
