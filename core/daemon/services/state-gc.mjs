/**
 * Declarative State Registry & Reversible Startup State GC (`core/daemon/services/state-gc.mjs`).
 *
 * Inventories top-level entries under `<stateDir>` (`~/.gemini/antigravity/anti-claude/`)
 * and reversibly moves retired entries into `<stateDir>/.archive/<YYYY-MM-DD>/` on daemon boot.
 * Never deletes user state; when no retired entries exist, performs zero filesystem writes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { copyPathRecursiveSync } from '../env.mjs';
import { readJsonSafe, renameWithWinRetry, writeJsonAtomic, withFileLock, writeAtomicUtf8 } from '../../shared/fs-atomic.mjs';
import { parseBoundaryLines, upsertBoundaryMarkdown } from '../../shared/boundary-compiler.mjs';

const def = (name, kind, owner, schema, status = 'active', removeIn) =>
  Object.freeze(removeIn ? { name, kind, owner, schema, status, removeIn } : { name, kind, owner, schema, status });

export const STATE_REGISTRY = Object.freeze([
  // Active runtime & configuration state (NEVER archived)
  def('studio-prefs.json', 'file', 'core/daemon/prefs-bundle.mjs', 'studio-prefs@3'),
  def('base', 'dir', 'core/install/paths.mjs', 'base-assets@1'),
  def('local-saves', 'dir', 'core/install/paths.mjs', 'local-saves@1'),
  def('opus-gate-data', 'dir', 'core/daemon/services/opus-gate-service.mjs', 'opus-gate-data@1'),
  def('auto-compact-requests', 'dir', 'core/daemon/services/auto-compact-service.mjs', 'auto-compact-requests@1'),
  def('cascade-leases', 'dir', 'core/daemon/cascade-lease.mjs', 'cascade-leases@1'),
  def('conv-worktrees', 'dir', 'core/daemon/worktrees.mjs', 'conv-worktrees@1'),
  def('conv-relations.json', 'file', 'core/shared/subchat-store.mjs', 'conv-relations@1'),
  def('conv-relations.json.lock', 'file', 'core/shared/subchat-store.mjs', 'conv-relations-lock@1'),
  def('daemon-options.json', 'file', 'core/daemon/env.mjs', 'daemon-options@1'),
  def('daemon.log', 'file', 'core/daemon/env.mjs', 'daemon-log@1'),
  def('daemon.pid', 'file', 'core/daemon/pid.mjs', 'daemon-pid@1'),
  def('deploy-meta.json', 'file', 'core/daemon/services/update-service.mjs', 'deploy-meta@1'),
  def('git-workflow-events.json', 'file', 'core/daemon/services/git-workflow-service.mjs', 'git-workflow-events@1'),
  def('git-workflow-policy.json', 'file', 'core/daemon/services/git-workflow-service.mjs', 'git-workflow-policy@1'),
  def('governance-snapshots.json', 'file', 'core/daemon/services/git-workflow-service.mjs', 'governance-snapshots@1'),
  def('install-state.json', 'file', 'core/install/state.mjs', 'install-state@1'),
  def('codex-leases', 'dir', 'core/shared/codex-lease.mjs', 'codex-leases@1'),
  def('project-suggestions-cache', 'dir', 'core/daemon/services/project-suggestions.mjs', 'project-suggestions-cache@1'),
  def('project-suggestions-config.json', 'file', 'core/daemon/services/project-suggestions.mjs', 'project-suggestions-config@1'),
  def('plan-digest-cache', 'dir', 'core/daemon/services/plan-digest-service.mjs', 'plan-digest-cache@1'),
  def('quota-state.json', 'file', 'core/daemon/services/opus-gate-service.mjs', 'quota-state@1'),
  def('receipt-locks', 'dir', 'core/daemon/services/receipt-landing.mjs', 'receipt-locks@1'),
  def('remote', 'dir', 'core/daemon/remote-bridge.mjs', 'remote-state@1'),
  def('user', 'dir', 'core/daemon/env.mjs', 'user-overrides@1'),
  def('wallpapers', 'dir', 'core/daemon/services/appearance-service.mjs', 'wallpapers@1'),
  def('codex-active-pids.json', 'file', 'core/shared/codex-process.mjs', 'codex-active-pids@1'),
  def('codex-session-bindings.json', 'file', 'core/shared/codex-core.mjs', 'codex-session-bindings@1'),
  def('codex-telemetry.jsonl', 'file', 'core/shared/codex-core.mjs', 'codex-telemetry@1'),
  def('codex-review-receipts.jsonl', 'file', 'core/shared/codex-core.mjs', 'codex-review-receipts@1'),
  def('codex-tool-claims', 'dir', 'core/shared/codex-ipc.mjs', 'codex-tool-claims@1'),
  def('anchors-data', 'dir', 'core/shared/anchor-paths.mjs', 'anchors-data@1'),
  def('global-boundaries.md', 'file', 'core/daemon/services/memory-rules-service.mjs', 'global-boundaries@1'),
  def('handoff-nonces.json', 'file', 'core/daemon/services/memory-rules-service.mjs', 'handoff-nonces@1'),
  def('anchor-decisions.jsonl', 'file', 'core/shared/anchor-paths.mjs', 'anchor-decisions@1'),
  def('memory-journal.jsonl', 'file', 'core/daemon/services/memory-rules-service.mjs', 'memory-journal@1'),
  ...['sqlite', 'sqlite-wal', 'sqlite-shm', 'lock'].map(suffix =>
    def('history-index.' + suffix, 'file', 'core/daemon/services/history-index-store.mjs', 'history-index@1')),
  ...['token', 'sock'].map(suffix =>
    def('history-index.' + suffix, 'file', 'core/daemon/services/history-ipc.mjs', 'history-ipc@1')),
  def('rule-snapshots', 'dir', 'core/daemon/services/project-doc-service.mjs', 'rule-snapshots@1'),
  def('hub-client.json', 'file', 'core/daemon/services/hub-client-service.mjs', 'hub-client@1'),
  def('hub-outbox.json', 'file', 'core/daemon/services/hub-client-service.mjs', 'hub-outbox@1'),
  def('hub-outbox.json.lock', 'file', 'core/daemon/services/hub-client-service.mjs', 'hub-outbox-lock@1'),

  // Retired entries (reversibly archived into .archive/<YYYY-MM-DD>/ on daemon boot)
  def('opus-gate-state.json', 'file', 'core/daemon/services/opus-gate-service.mjs', 'opus-gate-state@legacy', 'retired'),
  def('opus-gate-proposals', 'dir', 'core/daemon/services/opus-gate-service.mjs', 'opus-gate-proposals@1', 'retired', '2.9.0'),
  def('lineage-charter', 'dir', 'core/daemon/services/memory-rules-service.mjs', 'lineage-charter@1', 'retired'),
  def('handoff-lineage.json', 'file', 'core/daemon/services/memory-rules-service.mjs', 'handoff-lineage@1', 'retired'),
  def('lineage-v4', 'dir', 'core/daemon/services/memory-rules-service.mjs', 'lineage-charter@4', 'retired'),
  def('evolution', 'dir', 'core/daemon/services/memory-rules-service.mjs', 'evolution@1', 'retired'),
  def('guard-fatigue-events.json', 'file', 'core/daemon/services/memory-rules-service.mjs', 'guard-fatigue-events@1', 'retired'),
  def('learn-packs', 'dir', 'core/daemon/services/memory-rules-service.mjs', 'learn-packs@1', 'retired'),
  def('learn-state', 'dir', 'core/daemon/services/memory-rules-service.mjs', 'learn-state@1', 'retired'),
  def('rule-proposals.jsonl', 'file', 'core/daemon/services/memory-rules-service.mjs', 'rule-proposals@1', 'retired'),
  def('working-guidelines-prefs.json', 'file', 'core/daemon/services/memory-rules-service.mjs', 'working-guidelines-prefs@1', 'retired'),
]);

const RETIRED_ENTRIES = Object.freeze(STATE_REGISTRY.filter((item) => item.status === 'retired'));

export function reconcileArchivedAnchorsData({ stateDir, fsImpl = fs }) {
  const archive = path.join(stateDir, '.archive'), live = path.join(stateDir, 'anchors-data');
  const stat = file => fsImpl.lstatSync(file, { throwIfNoEntry: false });
  if (!stat(archive)?.isDirectory() || stat(live)?.isSymbolicLink()) return;
  const read = file => fsImpl.readFileSync(file, 'utf8');
  function restore(file, merge) {
    if (stat(file)?.isSymbolicLink() || stat(path.dirname(file))?.isSymbolicLink()) return;
    const existing = stat(file) ? read(file) : '';
    if (merge(existing) === existing) return;
    const lock = withFileLock(file, () => {
      const before = stat(file) ? read(file) : '';
      const after = merge(before);
      if (after !== before) writeAtomicUtf8(file, after, { fsImpl });
    });
    if (!lock.ok) throw new Error(lock.error);
  }
  for (const day of fsImpl.readdirSync(archive).sort()) {
    const bucket = path.join(archive, day), root = path.join(bucket, 'anchors-data');
    if (!stat(bucket)?.isDirectory() || !stat(root)?.isDirectory()) continue;
    const sessions = path.join(root, 'sessions');
    if (stat(sessions)?.isDirectory()) {
      for (const name of fsImpl.readdirSync(sessions)) {
        const source = path.join(sessions, name);
        if (!/^[\w-]+\.md$/.test(name) || !stat(source)?.isFile()) continue;
        const raw = read(source);
        restore(path.join(live, 'sessions', name), before =>
          before ? upsertBoundaryMarkdown(before, parseBoundaryLines(raw)) : raw);
      }
    }
    const roots = path.join(root, 'repo-roots.json');
    if (stat(roots)?.isFile()) restore(path.join(live, 'repo-roots.json'), before => {
      const current = JSON.parse(before || '{}'), archived = JSON.parse(read(roots));
      return Object.keys(archived).some(key => !Object.hasOwn(current, key))
        ? JSON.stringify({ ...archived, ...current }, null, 2) + '\n' : before;
    });
  }
}

function pathOccupied(targetPath, fsImpl) {
  try {
    fsImpl.lstatSync(targetPath);
    return true;
  } catch (err) { return err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR'; }
}

function resolveArchiveDestination(dayDir, name, ts, fsImpl) {
  const initial = path.join(dayDir, name);
  if (!pathOccupied(initial, fsImpl)) return initial;
  const stamped = path.join(dayDir, `${name}-${ts}`);
  if (!pathOccupied(stamped, fsImpl)) return stamped;
  for (let idx = 1; idx < 1000; idx += 1) {
    const candidate = path.join(dayDir, `${name}-${ts}-${idx}`);
    if (!pathOccupied(candidate, fsImpl)) return candidate;
  }
  return path.join(dayDir, `${name}-${ts}-${crypto.randomBytes(3).toString('hex')}`);
}

function moveEntryReversibly(from, to, fsImpl) {
  try {
    renameWithWinRetry(from, to, { renameFn: (src, dst) => fsImpl.renameSync(src, dst) });
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    try { copyPathRecursiveSync(from, to, { force: false, fsImpl }); } catch (copyErr) {
      try { fsImpl.rmSync(to, { recursive: true, force: true }); } catch {}
      throw copyErr;
    }
    fsImpl.rmSync(from, { recursive: true, force: true });
  }
}

/**
 * Reversibly archives retired state entries under `<stateDir>` into `<stateDir>/.archive/<YYYY-MM-DD>/`.
 * Fails soft on all filesystem errors and performs zero writes when no retired entries are present.
 */
export function runReversibleStartupStateGc({ stateDir, now = Date.now(), fsImpl = fs } = {}) {
  const archived = [];
  const skipped = [];
  const errors = [];

  if (typeof stateDir !== 'string' || !stateDir.trim()) return { ok: true, archived, skipped, errors };

  let rootStat;
  try { rootStat = fsImpl.statSync(stateDir); } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      errors.push({ name: '.', code: err?.code || 'ERR', message: String(err?.message || err) });
    }
    return { ok: true, archived, skipped, errors };
  }
  if (!rootStat.isDirectory()) return { ok: true, archived, skipped, errors };
  try { reconcileArchivedAnchorsData({ stateDir, fsImpl }); }
  catch (err) { errors.push({ name: 'anchors-data', code: err.code || 'ERR', message: err.message }); }

  const ts = now != null && Number.isFinite(Number(now)) ? Math.floor(Number(now)) : Date.now();
  const isoNow = new Date(ts).toISOString();
  const dateBucket = isoNow.slice(0, 10);
  const archiveRoot = path.join(stateDir, '.archive');
  const dayDir = path.join(archiveRoot, dateBucket);
  let dayDirReady = false;
  const manifestAdditions = [];

  for (const item of RETIRED_ENTRIES) {
    const from = path.join(stateDir, item.name);
    try { fsImpl.lstatSync(from); } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        skipped.push(item.name);
      } else {
        errors.push({ name: item.name, code: err?.code || 'ERR', message: String(err?.message || err) });
      }
      continue;
    }

    try {
      if (!dayDirReady) {
        fsImpl.mkdirSync(dayDir, { recursive: true });
        dayDirReady = true;
      }
      const to = resolveArchiveDestination(dayDir, item.name, ts, fsImpl);
      moveEntryReversibly(from, to, fsImpl);
      archived.push({ name: item.name, from, to });
      manifestAdditions.push({ name: item.name, kind: item.kind, archivedAt: isoNow, from, to });
    } catch (err) {
      if (err?.code === 'ENOENT') {
        skipped.push(item.name);
      } else {
        errors.push({ name: item.name, code: err?.code || 'ERR', message: String(err?.message || err) });
      }
    }
  }

  if (archived.length > 0) {
    const manifestPath = path.join(archiveRoot, 'manifest.json');
    try {
      const existing = readJsonSafe(manifestPath, null, fsImpl);
      const prevEntries = Array.isArray(existing?.entries) ? existing.entries : [];
      writeJsonAtomic(
        manifestPath,
        { schema: 1, updatedAt: isoNow, entries: [...prevEntries, ...manifestAdditions] },
        { fsImpl }
      );
    } catch (err) {
      errors.push({ name: 'manifest.json', code: err?.code || 'ERR', message: String(err?.message || err) });
    }
  }

  return { ok: true, archived, skipped, errors };
}
