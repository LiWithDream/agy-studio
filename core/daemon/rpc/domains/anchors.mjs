import fs from 'node:fs';
import path from 'node:path';
import {
  parseSessionAnchorLines, readJsonSafe, resolveAnchorPaths, selectPrioritizedAnchors,
} from '../../../shared/anchor-paths.mjs';
import { getSafeCid } from '../../../shared/cid.mjs';
import { defineLazyService, defineRpc } from '../registry.mjs';

const MAX_ACTIVE_ANCHORS = 12;

function sessionDataDirs(opts = {}) {
  const paths = resolveAnchorPaths(opts);
  const primary = path.join(paths.stateDir, 'anchors-data');
  const legacyPlugin = path.join(paths.antigravityDir, 'plugin_data', 'maga-anchors');
  return [...new Set([primary, legacyPlugin, opts.pluginDataDir].filter(Boolean))];
}

function normalizeAnchorItem(item) {
  if (!item || typeof item !== 'object') return null;
  const kind = String(item.kind || '').trim();
  const text = String(item.text || '').trim();
  if (!kind || !text) return null;
  const anchorId = String(item.anchorId || '').trim();
  return { ...item, kind, text, when: String(item.when || '').trim(), ...(anchorId ? { anchorId } : {}) };
}

function readLiveActiveAnchors(cid, opts = {}) {
  if (!cid) return [];
  for (const dir of sessionDataDirs(opts)) {
    const file = path.join(dir, 'sessions', `${cid}.md`);
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = parseSessionAnchorLines(fs.readFileSync(file, 'utf8'));
      const prioritized = selectPrioritizedAnchors(parsed, { maxItems: MAX_ACTIVE_ANCHORS, maxChars: Infinity });
      return prioritized.map(normalizeAnchorItem).filter(Boolean);
    } catch { /* Fall through to read-only fallback dir. */ }
  }
  return [];
}

function readLastReanchorSummary(cid, compactionCount, activeCount, opts = {}) {
  if (!cid) return null;
  for (const dir of sessionDataDirs(opts)) {
    const state = readJsonSafe(path.join(dir, `${cid}.json`), null);
    if (!state || typeof state !== 'object') continue;
    const step = Number(state.lastReanchoredCheckpointStep);
    const offset = Number(state.lastReanchoredCheckpointOffset);
    const sig = String(state.lastReanchoredCheckpointSig || '').trim();
    const at = Number(state.lastReanchoredAt || state.lastReanchor?.at || 0) || 0;
    const summary = typeof state.lastReanchor?.summary === 'string' ? state.lastReanchor.summary.trim() : '';
    if (Number.isFinite(step) && step >= 0 || Number.isFinite(offset) && offset >= 0 || sig || at || summary) {
      return {
        checkpointStep: Number.isFinite(step) && step >= 0 ? step : null,
        compactionCount: Math.max(0, Number(compactionCount || 0)),
        anchorCount: state.lastReanchorCount ?? activeCount, count: state.lastReanchorCount ?? activeCount,
        status: state.lastReanchorStatus || (activeCount ? 'injected' : 'empty'),
        ...(at > 0 ? { at } : {}),
        ...(summary ? { summary } : {}),
      };
    }
  }
  return null;
}

export function enrichAnchorsStatus(baseStatus = {}, payload = {}, opts = {}) {
  const cid = getSafeCid(baseStatus?.cid || baseStatus?.cascadeId || payload.cascadeId || payload.cid);
  const fromBase = Array.isArray(baseStatus?.activeAnchors)
    ? baseStatus.activeAnchors.map(normalizeAnchorItem).filter(Boolean).slice(0, MAX_ACTIVE_ANCHORS)
    : [];
  const fromDisk = fromBase.length ? fromBase : readLiveActiveAnchors(cid, opts);
  const activeAnchors = fromDisk.length
    ? fromDisk
    : (Array.isArray(baseStatus?.sessionAnchors)
        ? baseStatus.sessionAnchors.map(normalizeAnchorItem).filter(Boolean).slice(0, MAX_ACTIVE_ANCHORS)
        : []);
  const compactionCount = Math.max(0, Number(baseStatus?.compactionCount || 0));
  const lastReanchor = baseStatus?.lastReanchor !== undefined
    ? baseStatus.lastReanchor
    : readLastReanchorSummary(cid, compactionCount, activeAnchors.length, opts);
  return { ...baseStatus, activeAnchors, lastReanchor };
}

export async function handleAnchorsStatusRpc(payload = {}, opts = {}) {
  const { handleAnchorsRpc } = await import('../../services/memory-rules-service.mjs');
  const base = await handleAnchorsRpc('anchors.status.get', payload, opts);
  if (!base?.ok) return base;
  return enrichAnchorsStatus(base, payload, opts);
}

defineRpc('anchors.status.get', {
  handler: (payload) => handleAnchorsStatusRpc(payload),
});

defineLazyService(
  ['anchors.doc.read', 'anchors.doc.save', 'anchors.session.promote', 'anchors.session.delete', 'anchors.handoff.create', 'anchors.plugin.sync'],
  () => import('../../services/memory-rules-service.mjs'), 'handleAnchorsRpc'
);
