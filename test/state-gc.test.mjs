import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { getAnchorsStatus } from '../studio/daemon/anchors-service.mjs';
import { STATE_REGISTRY, runReversibleStartupStateGc } from '../studio/daemon/state-gc.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXED_NOW = Date.parse('2026-12-11T02:30:00.000Z');
const FIXED_DAY = '2026-12-11';

function withTempStateDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-state-gc-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('STATE_REGISTRY has unique names, existing owners, valid metadata, and zero active/retired overlap', () => {
  assert.ok(Array.isArray(STATE_REGISTRY) && STATE_REGISTRY.length >= 30);
  const seen = new Set();
  const activeNames = new Set();
  const retiredNames = new Set();

  for (const item of STATE_REGISTRY) {
    assert.ok(item && typeof item === 'object');
    assert.ok(typeof item.name === 'string' && item.name.length > 0 && !item.name.includes('/'));
    assert.equal(seen.has(item.name), false, `duplicate STATE_REGISTRY name: ${item.name}`);
    seen.add(item.name);

    assert.ok(item.kind === 'file' || item.kind === 'dir', `${item.name}: invalid kind ${item.kind}`);
    assert.ok(typeof item.owner === 'string' && item.owner.trim().length > 0, `${item.name}: missing owner`);
    assert.equal(fs.existsSync(path.join(REPO, item.owner)), true, `${item.name}: owner does not exist (${item.owner})`);
    assert.ok(typeof item.schema === 'string' && item.schema.trim().length > 0, `${item.name}: missing schema`);
    assert.ok(item.status === 'active' || item.status === 'retired', `${item.name}: invalid status ${item.status}`);

    if (item.status === 'active') activeNames.add(item.name);
    else retiredNames.add(item.name);
  }

  for (const name of retiredNames) {
    assert.equal(activeNames.has(name), false, `overlap between active and retired for ${name}`);
  }

  const byName = new Map(STATE_REGISTRY.map((e) => [e.name, e]));
  assert.equal(byName.get('receipt-locks')?.status, 'active', 'receipt-locks is live in receipt-landing.mjs');
  assert.equal(byName.get('ui-prefs.json')?.status, 'active');
  assert.equal(byName.get('ui-prefs.json')?.removeIn, '2.7.0');
  assert.equal(byName.get('opus-gate-state.json')?.status, 'retired');
  assert.equal(byName.get('lineage-charter')?.status, 'active');
  assert.equal(byName.get('lineage-charter')?.removeIn, '2.7.0');
});

test('archives retired entries reversibly into .archive/<YYYY-MM-DD>/ while leaving all active entries untouched', () => {
  withTempStateDir((stateDir) => {
    // Seed every active entry from STATE_REGISTRY (including transitional read-only lineage-charter/)
    const activeEntries = STATE_REGISTRY.filter((e) => e.status === 'active');
    for (const item of activeEntries) {
      const target = path.join(stateDir, item.name);
      if (item.kind === 'dir') {
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, 'keep.txt'), `keep:${item.name}`, 'utf8');
      } else {
        fs.writeFileSync(target, `active:${item.name}`, 'utf8');
      }
    }
    fs.mkdirSync(path.join(stateDir, 'lineage-charter', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'lineage-charter', 'cid-1.json'), '{"schema":1}', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'lineage-charter', 'nested', 'note.txt'), 'preserved', 'utf8');

    // Seed retired entries
    const retiredFilePayload = JSON.stringify({ legacyState: true, count: 42 });
    fs.writeFileSync(path.join(stateDir, 'opus-gate-state.json'), retiredFilePayload, 'utf8');

    const res = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW });
    assert.equal(res.ok, true);
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(
      res.archived.map((e) => e.name),
      ['opus-gate-state.json']
    );

    // Retired entries moved out of top-level stateDir into .archive/<YYYY-MM-DD>/ with full contents intact
    assert.equal(fs.existsSync(path.join(stateDir, 'opus-gate-state.json')), false);
    const archivedFile = path.join(stateDir, '.archive', FIXED_DAY, 'opus-gate-state.json');
    assert.equal(fs.readFileSync(archivedFile, 'utf8'), retiredFilePayload);

    // Transitional lineage-charter/ stays untouched for read-only legacy v1 adapter
    assert.equal(fs.readFileSync(path.join(stateDir, 'lineage-charter', 'cid-1.json'), 'utf8'), '{"schema":1}');
    assert.equal(fs.readFileSync(path.join(stateDir, 'lineage-charter', 'nested', 'note.txt'), 'utf8'), 'preserved');

    // Manifest written atomically
    const manifestPath = path.join(stateDir, '.archive', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.schema, 1);
    assert.equal(manifest.entries.length, 1);
    assert.deepEqual(
      manifest.entries.map((e) => e.name),
      ['opus-gate-state.json']
    );

    // Every single active entry remains 100% untouched
    for (const item of activeEntries) {
      const target = path.join(stateDir, item.name);
      if (item.kind === 'dir') {
        assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), `keep:${item.name}`);
      } else {
        assert.equal(fs.readFileSync(target, 'utf8'), `active:${item.name}`);
      }
    }
  });
});

test('handles archive name collisions with timestamp suffix without overwriting existing archive', () => {
  withTempStateDir((stateDir) => {
    const dayDir = path.join(stateDir, '.archive', FIXED_DAY);
    fs.mkdirSync(dayDir, { recursive: true });
    fs.writeFileSync(path.join(dayDir, 'opus-gate-state.json'), 'earlier-archive', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'opus-gate-state.json'), 'second-archive', 'utf8');

    const res1 = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW });
    assert.equal(res1.ok, true);
    assert.equal(res1.archived.length, 1);
    const expectedSuffixed = path.join(dayDir, `opus-gate-state.json-${FIXED_NOW}`);
    assert.equal(res1.archived[0].to, expectedSuffixed);
    assert.equal(fs.readFileSync(path.join(dayDir, 'opus-gate-state.json'), 'utf8'), 'earlier-archive');
    assert.equal(fs.readFileSync(expectedSuffixed, 'utf8'), 'second-archive');

    // Same-millisecond collision appends counter suffix and appends to manifest
    fs.writeFileSync(path.join(stateDir, 'opus-gate-state.json'), 'third-archive', 'utf8');
    const res2 = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW });
    assert.equal(res2.ok, true);
    assert.equal(res2.archived.length, 1);
    const expectedCounter = path.join(dayDir, `opus-gate-state.json-${FIXED_NOW}-1`);
    assert.equal(res2.archived[0].to, expectedCounter);
    assert.equal(fs.readFileSync(expectedCounter, 'utf8'), 'third-archive');

    const manifest = JSON.parse(fs.readFileSync(path.join(stateDir, '.archive', 'manifest.json'), 'utf8'));
    assert.equal(manifest.entries.length, 2);
  });
});

test('repeat call and clean stateDir are zero-write idempotent no-ops', () => {
  withTempStateDir((stateDir) => {
    fs.writeFileSync(path.join(stateDir, 'studio-prefs.json'), '{}', 'utf8');

    const writes = [];
    const spyingFs = {
      statSync: (...a) => fs.statSync(...a),
      lstatSync: (...a) => fs.lstatSync(...a),
      readFileSync: (...a) => fs.readFileSync(...a),
      mkdirSync: (...a) => { writes.push('mkdirSync'); return fs.mkdirSync(...a); },
      renameSync: (...a) => { writes.push('renameSync'); return fs.renameSync(...a); },
      writeFileSync: (...a) => { writes.push('writeFileSync'); return fs.writeFileSync(...a); },
      copyFileSync: (...a) => { writes.push('copyFileSync'); return fs.copyFileSync(...a); },
      rmSync: (...a) => { writes.push('rmSync'); return fs.rmSync(...a); },
    };

    const resClean = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW, fsImpl: spyingFs });
    assert.equal(resClean.ok, true);
    assert.deepEqual(resClean.archived, []);
    assert.deepEqual(resClean.errors, []);
    assert.deepEqual(writes, []);
    assert.equal(fs.existsSync(path.join(stateDir, '.archive')), false);

    // Seed once, archive, then repeat with spy and verify zero writes on second pass
    fs.writeFileSync(path.join(stateDir, 'opus-gate-state.json'), '{"v":1}', 'utf8');
    const first = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW });
    assert.equal(first.archived.length, 1);

    const repeat = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW + 1000, fsImpl: spyingFs });
    assert.equal(repeat.ok, true);
    assert.deepEqual(repeat.archived, []);
    assert.deepEqual(repeat.errors, []);
    assert.deepEqual(writes, []);
  });
});

test('missing or non-directory stateDir fails soft cleanly with zero writes', () => {
  withTempStateDir((parentDir) => {
    const missingDir = path.join(parentDir, 'does-not-exist');
    const resMissing = runReversibleStartupStateGc({ stateDir: missingDir, now: FIXED_NOW });
    assert.deepEqual(resMissing, { ok: true, archived: [], skipped: [], errors: [] });
    assert.equal(fs.existsSync(missingDir), false);

    const filePath = path.join(parentDir, 'not-a-dir');
    fs.writeFileSync(filePath, 'plain-file', 'utf8');
    const resFile = runReversibleStartupStateGc({ stateDir: filePath, now: FIXED_NOW });
    assert.deepEqual(resFile, { ok: true, archived: [], skipped: [], errors: [] });

    const resEmpty = runReversibleStartupStateGc({ stateDir: '' });
    assert.deepEqual(resEmpty, { ok: true, archived: [], skipped: [], errors: [] });
  });
});

test('fails soft on EACCES and supports EXDEV fallback copy+rm without data loss', () => {
  const makeMockFs = (code) => ({
    existsSync: (...a) => fs.existsSync(...a),
    statSync: (...a) => fs.statSync(...a),
    lstatSync: (...a) => fs.lstatSync(...a),
    realpathSync: (...a) => fs.realpathSync(...a),
    readdirSync: (...a) => fs.readdirSync(...a),
    readFileSync: (...a) => fs.readFileSync(...a),
    readlinkSync: (...a) => fs.readlinkSync(...a),
    symlinkSync: (...a) => fs.symlinkSync(...a),
    mkdirSync: (...a) => fs.mkdirSync(...a),
    writeFileSync: (...a) => fs.writeFileSync(...a),
    copyFileSync: (...a) => fs.copyFileSync(...a),
    rmSync: (...a) => fs.rmSync(...a),
    renameSync: (src, dst) => {
      if (src.endsWith('opus-gate-state.json')) {
        const err = new Error(code === 'EACCES' ? 'permission denied' : 'cross-device link');
        err.code = code;
        throw err;
      }
      return fs.renameSync(src, dst);
    },
  });

  withTempStateDir((stateDir) => {
    fs.writeFileSync(path.join(stateDir, 'opus-gate-state.json'), 'locked-file', 'utf8');
    const res = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW, fsImpl: makeMockFs('EACCES') });
    assert.equal(res.ok, true);
    assert.equal(res.errors.length, 1);
    assert.equal(res.errors[0].name, 'opus-gate-state.json');
    assert.equal(res.errors[0].code, 'EACCES');
    assert.equal(fs.readFileSync(path.join(stateDir, 'opus-gate-state.json'), 'utf8'), 'locked-file');
  });

  withTempStateDir((stateDir) => {
    const payload = JSON.stringify({ migrated: false, exdev: true });
    fs.writeFileSync(path.join(stateDir, 'opus-gate-state.json'), payload, 'utf8');
    const res = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW, fsImpl: makeMockFs('EXDEV') });
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.equal(res.archived.length, 1);
    assert.equal(res.archived[0].name, 'opus-gate-state.json');
    assert.equal(fs.existsSync(path.join(stateDir, 'opus-gate-state.json')), false);
    assert.equal(
      fs.readFileSync(path.join(stateDir, '.archive', FIXED_DAY, 'opus-gate-state.json'), 'utf8'),
      payload
    );
  });
});

test('two consecutive GC boots archive opus-gate-state.json, stay 0-write on boot 2, and preserve legacy v1 lineage-charter for getAnchorsStatus', () => {
  withTempStateDir((rootDir) => {
    const stateDir = path.join(rootDir, 'anti-claude');
    const brainDir = path.join(rootDir, 'brain');
    const conversationsDir = path.join(rootDir, 'conversations');
    const legacyCid = 'legacy-v1-conv-2026';
    const legacyGoal = 'Preserve legacy v1 conversation goal across startup GC';

    fs.mkdirSync(path.join(stateDir, 'lineage-charter'), { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(conversationsDir, { recursive: true });

    const retiredPayload = JSON.stringify({ legacyGate: true, round: 3 });
    fs.writeFileSync(path.join(stateDir, 'opus-gate-state.json'), retiredPayload, 'utf8');

    const legacyDoc = {
      schema: 1,
      rootCid: legacyCid,
      rootUserGoal: legacyGoal,
      userGoalOverride: legacyGoal,
      guardrails: [{ id: 'grd:legacy-1', text: 'Do not archive active migration sources' }],
      updatedAtMs: FIXED_NOW,
    };
    const legacyPath = path.join(stateDir, 'lineage-charter', `${legacyCid}.json`);
    fs.writeFileSync(legacyPath, JSON.stringify(legacyDoc, null, 2), 'utf8');

    // (a) Boot 1 archives retired opus-gate-state.json and preserves transitional lineage-charter/
    const boot1 = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW });
    assert.equal(boot1.ok, true);
    assert.deepEqual(boot1.errors, []);
    assert.deepEqual(
      boot1.archived.map((e) => e.name),
      ['opus-gate-state.json']
    );
    assert.equal(fs.existsSync(path.join(stateDir, 'opus-gate-state.json')), false);
    assert.equal(
      fs.readFileSync(path.join(stateDir, '.archive', FIXED_DAY, 'opus-gate-state.json'), 'utf8'),
      retiredPayload
    );
    assert.equal(fs.existsSync(legacyPath), true, 'legacy lineage-charter/<cid>.json must survive boot 1 GC');

    // (b) Boot 2 archives nothing and performs zero filesystem writes
    const boot2Writes = [];
    const spyingFs = {
      statSync: (...a) => fs.statSync(...a),
      lstatSync: (...a) => fs.lstatSync(...a),
      readFileSync: (...a) => fs.readFileSync(...a),
      mkdirSync: (...a) => { boot2Writes.push('mkdirSync'); return fs.mkdirSync(...a); },
      renameSync: (...a) => { boot2Writes.push('renameSync'); return fs.renameSync(...a); },
      writeFileSync: (...a) => { boot2Writes.push('writeFileSync'); return fs.writeFileSync(...a); },
      copyFileSync: (...a) => { boot2Writes.push('copyFileSync'); return fs.copyFileSync(...a); },
      rmSync: (...a) => { boot2Writes.push('rmSync'); return fs.rmSync(...a); },
    };
    const boot2 = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW + 60_000, fsImpl: spyingFs });
    assert.equal(boot2.ok, true);
    assert.deepEqual(boot2.archived, []);
    assert.deepEqual(boot2.errors, []);
    assert.deepEqual(boot2Writes, []);
    assert.equal(fs.existsSync(legacyPath), true, 'legacy lineage-charter/<cid>.json must survive boot 2 GC');

    // (c) getAnchorsStatus succeeds with valid v4 result without losing the legacy conversation
    const coldStatus = getAnchorsStatus(
      { cascadeId: legacyCid },
      { antigravityDir: rootDir, stateDir, brainDir, conversationsDir, persist: false }
    );
    assert.equal(coldStatus.ok, true);
    assert.equal(coldStatus.cascadeId, legacyCid);
    assert.ok(coldStatus.charterSummary, 'cold getAnchorsStatus must still recognize legacy v1-only conversation');
    assert.equal(coldStatus.charterSummary.schema, 4);
    assert.equal(coldStatus.charterSummary.rootCid, legacyCid);

    const syncedStatus = getAnchorsStatus(
      { cascadeId: legacyCid },
      { antigravityDir: rootDir, stateDir, brainDir, conversationsDir, syncImmediate: true }
    );
    assert.equal(syncedStatus.ok, true);
    assert.ok(syncedStatus.charterSummary);
    assert.equal(syncedStatus.charterSummary.schema, 4);
    assert.equal(syncedStatus.charterSummary.rootCid, legacyCid);
    assert.equal(syncedStatus.charterSummary.rootGoal, legacyGoal);
    const v4File = path.join(stateDir, 'lineage-v4', `${legacyCid}--none.json`);
    assert.equal(fs.existsSync(v4File), true, 'v1 legacy charter should adopt cleanly into lineage-v4/');
    assert.equal(JSON.parse(fs.readFileSync(v4File, 'utf8')).schema, 4);
  });
});
