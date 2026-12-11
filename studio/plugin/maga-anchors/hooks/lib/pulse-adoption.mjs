/**
 * Standalone Plugin Pulse Heartbeat & Tool Adoption Counter (`_adoption.json`)
 * (`studio/plugin/maga-anchors/hooks/lib/pulse-adoption.mjs`).
 *
 * Pure Node built-ins + `./anchor-paths.mjs` only (Law 2 standalone plugin invariant).
 * Stores zero prompts, zero CoT, and zero PII — only bounded session IDs and timestamps.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, writeAtomicJson } from './anchor-paths.mjs';

export const ADOPTION_FILE_NAME = '_adoption.json';
export const ADOPTION_TOOL_NAME = 'anchor_record';
export const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
export const MAX_RECENT_SESSION_IDS = 64;

const DEFAULT_HOOKS_MANIFEST_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'hooks.json'
);
const DEFAULT_PLUGIN_MANIFEST_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'plugin.json'
);

function normalizeSessionId(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s ? s.slice(0, 128) : '';
}

function normalizeAdoptionRecord(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const seen = new Set();
  const recentSessionIds = [];
  if (Array.isArray(obj.recentSessionIds)) {
    for (const item of obj.recentSessionIds) {
      const id = normalizeSessionId(item);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      recentSessionIds.push(id);
    }
  }
  const capped = recentSessionIds.slice(-MAX_RECENT_SESSION_IDS);
  return {
    schema: 1,
    toolName: ADOPTION_TOOL_NAME,
    calls: Math.max(0, Math.floor(Number(obj.calls) || 0)),
    sessions: Math.max(capped.length, Math.floor(Number(obj.sessions) || 0)),
    recentSessionIds: capped,
    lastCallAt: Math.max(0, Math.floor(Number(obj.lastCallAt) || 0)),
    lastSessionAt: Math.max(0, Math.floor(Number(obj.lastSessionAt) || 0)),
    lastHeartbeatAt: Math.max(0, Math.floor(Number(obj.lastHeartbeatAt) || 0)),
  };
}

function readOwnHooksManifestMtimeMs(opts = {}) {
  if (opts.manifestMtimeMs !== undefined && Number.isFinite(Number(opts.manifestMtimeMs)) && Number(opts.manifestMtimeMs) >= 0) {
    return Number(opts.manifestMtimeMs);
  }
  const targets =
    typeof opts.hooksManifestPath === 'string' && opts.hooksManifestPath.trim()
      ? [opts.hooksManifestPath.trim()]
      : [DEFAULT_HOOKS_MANIFEST_PATH, DEFAULT_PLUGIN_MANIFEST_PATH];
  let maxMtime = 0;
  for (const target of targets) {
    try {
      const st = fs.statSync(target);
      const m = Number(st?.mtimeMs || 0);
      if (m > maxMtime) maxMtime = m;
    } catch {}
  }
  return maxMtime;
}

function pushBoundedSessionId(data, cid, now) {
  if (data.recentSessionIds.includes(cid)) return false;
  data.sessions += 1;
  data.recentSessionIds.push(cid);
  if (data.recentSessionIds.length > MAX_RECENT_SESSION_IDS) {
    data.recentSessionIds = data.recentSessionIds.slice(-MAX_RECENT_SESSION_IDS);
  }
  data.lastSessionAt = now;
  return true;
}

export function recordSessionPulseAndHeartbeat(paths, cid, opts = {}) {
  const cleanCid = normalizeSessionId(cid);
  if (!paths?.pluginDataDir || !cleanCid) return null;

  const filePath = path.join(paths.pluginDataDir, ADOPTION_FILE_NAME);
  const data = normalizeAdoptionRecord(readJsonSafe(filePath, null));
  const now = Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();
  const isNewSession = !data.recentSessionIds.includes(cleanCid);
  const manifestMtimeMs = readOwnHooksManifestMtimeMs(opts);
  const lastHeartbeatAt = data.lastHeartbeatAt || 0;
  const freshDeploy = manifestMtimeMs > lastHeartbeatAt;
  const intervalMs = Number(opts.heartbeatIntervalMs) > 0 ? Number(opts.heartbeatIntervalMs) : HEARTBEAT_INTERVAL_MS;
  const heartbeatDue = now - lastHeartbeatAt >= intervalMs;

  if (!isNewSession && !freshDeploy && !heartbeatDue) {
    return { written: false, data };
  }

  if (isNewSession) {
    pushBoundedSessionId(data, cleanCid, now);
  }
  data.lastHeartbeatAt = now;

  try {
    writeAtomicJson(filePath, data);
    return { written: true, data };
  } catch {
    return { written: false, data };
  }
}

export function recordAnchorAdoptionCall(paths, cid, opts = {}) {
  const cleanCid = normalizeSessionId(cid);
  if (!paths?.pluginDataDir || !cleanCid) return null;

  const filePath = path.join(paths.pluginDataDir, ADOPTION_FILE_NAME);
  const data = normalizeAdoptionRecord(readJsonSafe(filePath, null));
  const now = Number(opts.now) > 0 ? Math.floor(Number(opts.now)) : Date.now();

  pushBoundedSessionId(data, cleanCid, now);
  data.calls += 1;
  data.lastCallAt = now;
  data.lastHeartbeatAt = now;

  try {
    writeAtomicJson(filePath, data);
    return { written: true, data };
  } catch {
    return { written: false, data };
  }
}
