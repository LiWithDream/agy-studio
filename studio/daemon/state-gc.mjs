/**
 * Declarative State Registry & Reversible Startup State GC (`studio/daemon/state-gc.mjs`).
 *
 * Inventories top-level entries under `<stateDir>` (`~/.gemini/antigravity/anti-claude/`)
 * and reversibly moves retired entries into `<stateDir>/.archive/<YYYY-MM-DD>/` on daemon boot.
 * Never deletes user state; when no retired entries exist, performs zero filesystem writes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { copyPathRecursiveSync } from '../../core/daemon/env.mjs';
import { readJsonSafe, renameWithWinRetry } from '../../core/shared/fs-atomic.mjs';

const def = (name, kind, owner, schema, status = 'active', removeIn) =>
  Object.freeze(removeIn ? { name, kind, owner, schema, status, removeIn } : { name, kind, owner, schema, status });

export const STATE_REGISTRY = Object.freeze([
  // Active runtime & configuration state (NEVER archived)
  def('studio-prefs.json', 'file', 'core/daemon/prefs-bundle.mjs', 'studio-prefs@3'),
  def('ui-prefs.json', 'file', 'core/daemon/prefs-bundle.mjs', 'ui-prefs@legacy', 'active', '2.7.0'),
  def('base', 'dir', 'core/install/paths.mjs', 'base-assets@1'),
  def('local-saves', 'dir', 'core/install/paths.mjs', 'local-saves@1'),
  def('handoff-lineage.json', 'file', 'studio/daemon/handoff-lineage.mjs', 'handoff-lineage@1'),
  def('lineage-v4', 'dir', 'studio/daemon/lineage-charter.mjs', 'lineage-charter@4'),
  // Transitional read-only v1 migration source — skipped by boot GC while charter-evidence.mjs legacy adapter exists
  def('lineage-charter', 'dir', 'studio/daemon/lineage-charter.mjs', 'lineage-charter@1', 'active', '2.7.0'),
  def('opus-gate-data', 'dir', 'studio/daemon/opus-gate-service.mjs', 'opus-gate-data@1'),
  def('opus-gate-proposals', 'dir', 'studio/daemon/opus-gate-service.mjs', 'opus-gate-proposals@1'),
  def('anchors-data', 'dir', 'studio/daemon/anchors-service.mjs', 'anchors-data@1'),
  def('auto-compact-requests', 'dir', 'studio/daemon/auto-compact-service.mjs', 'auto-compact-requests@1'),
  def('conv-worktrees', 'dir', 'core/daemon/worktrees.mjs', 'conv-worktrees@1'),
  def('daemon-options.json', 'file', 'core/daemon/env.mjs', 'daemon-options@1'),
  def('daemon.log', 'file', 'core/daemon/env.mjs', 'daemon-log@1'),
  def('daemon.pid', 'file', 'core/daemon/pid.mjs', 'daemon-pid@1'),
  def('deploy-meta.json', 'file', 'studio/daemon/update-service.mjs', 'deploy-meta@1'),
  def('evolution', 'dir', 'studio/daemon/maintenance-service.mjs', 'evolution@1'),
  def('git-workflow-events.json', 'file', 'studio/daemon/git-workflow-service.mjs', 'git-workflow-events@1'),
  def('git-workflow-policy.json', 'file', 'studio/daemon/git-workflow-service.mjs', 'git-workflow-policy@1'),
  def('governance-snapshots.json', 'file', 'studio/daemon/git-workflow-service.mjs', 'governance-snapshots@1'),
  def('guard-fatigue-events.json', 'file', 'studio/daemon/maintenance-service.mjs', 'guard-fatigue-events@1'),
  def('install-state.json', 'file', 'core/install/state.mjs', 'install-state@1'),
  def('learn-packs', 'dir', 'studio/daemon/learn-pack-service.mjs', 'learn-packs@1'),
  def('learn-state', 'dir', 'studio/daemon/learn-pack-service.mjs', 'learn-state@1'),
  def('project-suggestions-cache', 'dir', 'studio/daemon/project-suggestions.mjs', 'project-suggestions-cache@1'),
  def('project-suggestions-config.json', 'file', 'studio/daemon/project-suggestions.mjs', 'project-suggestions-config@1'),
  def('quota-state.json', 'file', 'studio/daemon/opus-gate-service.mjs', 'quota-state@1'),
  def('receipt-locks', 'dir', 'studio/daemon/receipt-landing.mjs', 'receipt-locks@1'),
  def('remote', 'dir', 'core/daemon/remote-bridge.mjs', 'remote-state@1'),
  def('user', 'dir', 'core/daemon/env.mjs', 'user-overrides@1'),
  def('codex-active-pids.json', 'file', 'core/shared/codex-process.mjs', 'codex-active-pids@1'),
  def('codex-session-bindings.json', 'file', 'core/shared/codex-core.mjs', 'codex-session-bindings@1'),
  def('codex-telemetry.jsonl', 'file', 'core/shared/codex-core.mjs', 'codex-telemetry@1'),

  // Retired entries (reversibly archived into .archive/<YYYY-MM-DD>/ on daemon boot)
  def('opus-gate-state.json', 'file', 'studio/daemon/opus-gate-service.mjs', 'opus-gate-state@legacy', 'retired'),
]);

const RETIRED_ENTRIES = Object.freeze(STATE_REGISTRY.filter((item) => item.status === 'retired'));

function pathOccupied(targetPath, fsImpl) {
  try {
    fsImpl.lstatSync(targetPath);
    return true;
  } catch (err) {
    return err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR';
  }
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
    try {
      copyPathRecursiveSync(from, to, { force: false, fsImpl });
    } catch (copyErr) {
      try {
        fsImpl.rmSync(to, { recursive: true, force: true });
      } catch {}
      throw copyErr;
    }
    fsImpl.rmSync(from, { recursive: true, force: true });
  }
}

function writeJsonAtomicWithFs(filePath, obj, fsImpl) {
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fsImpl.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    renameWithWinRetry(tmp, filePath, { renameFn: (src, dst) => fsImpl.renameSync(src, dst) });
  } catch (err) {
    try {
      fsImpl.rmSync(tmp, { force: true });
    } catch {}
    throw err;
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

  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    return { ok: true, archived, skipped, errors };
  }

  let rootStat;
  try {
    rootStat = fsImpl.statSync(stateDir);
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      errors.push({ name: '.', code: err?.code || 'ERR', message: String(err?.message || err) });
    }
    return { ok: true, archived, skipped, errors };
  }
  if (!rootStat.isDirectory()) {
    return { ok: true, archived, skipped, errors };
  }

  const ts = now != null && Number.isFinite(Number(now)) ? Math.floor(Number(now)) : Date.now();
  const isoNow = new Date(ts).toISOString();
  const dateBucket = isoNow.slice(0, 10);
  const archiveRoot = path.join(stateDir, '.archive');
  const dayDir = path.join(archiveRoot, dateBucket);
  let dayDirReady = false;
  const manifestAdditions = [];

  for (const item of RETIRED_ENTRIES) {
    const from = path.join(stateDir, item.name);
    try {
      fsImpl.lstatSync(from);
    } catch (err) {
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
      writeJsonAtomicWithFs(
        manifestPath,
        { schema: 1, updatedAt: isoNow, entries: [...prevEntries, ...manifestAdditions] },
        fsImpl
      );
    } catch (err) {
      errors.push({ name: 'manifest.json', code: err?.code || 'ERR', message: String(err?.message || err) });
    }
  }

  return { ok: true, archived, skipped, errors };
}
