import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { getAnchorsStatus } from '../../core/daemon/services/memory-rules-service.mjs';
import { STATE_REGISTRY, runReversibleStartupStateGc } from '../../core/daemon/services/state-gc.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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
  assert.equal(byName.get('memory-journal.jsonl')?.status, 'active');
  assert.equal(byName.get('rule-snapshots')?.status, 'active');
  assert.equal(byName.has('ui-prefs.json'), false);
  assert.equal(byName.get('studio-prefs.json')?.status, 'active');
  assert.equal(byName.get('opus-gate-proposals')?.status, 'retired', 'opus-gate-proposals must be retired in STATE_REGISTRY');
  assert.equal(byName.get('opus-gate-proposals')?.removeIn, '2.9.0');
  for (const retiredName of [
    'opus-gate-state.json',
    'lineage-charter',
    'handoff-lineage.json',
    'lineage-v4',
    'evolution',
    'guard-fatigue-events.json',
    'learn-packs',
    'learn-state',
    'rule-proposals.jsonl',
    'working-guidelines-prefs.json',
  ]) {
    assert.equal(byName.get(retiredName)?.status, 'retired', `${retiredName} must be retired in STATE_REGISTRY`);
    assert.equal(byName.get(retiredName)?.removeIn, undefined);
  }
});

test('archives retired entries reversibly into .archive/<YYYY-MM-DD>/ while leaving all active entries untouched', () => {
  withTempStateDir((stateDir) => {
    // Seed every active entry from STATE_REGISTRY (studio-prefs.json, base/, local-saves/, receipt-locks/, etc.)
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

    // Seed retired entries: opus-gate-state.json and lineage-charter/ (with nested files)
    const retiredFilePayload = JSON.stringify({ legacyState: true, count: 42 });
    fs.writeFileSync(path.join(stateDir, 'opus-gate-state.json'), retiredFilePayload, 'utf8');
    fs.mkdirSync(path.join(stateDir, 'lineage-charter', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'lineage-charter', 'cid-1.json'), '{"schema":1}', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'lineage-charter', 'nested', 'note.txt'), 'preserved', 'utf8');

    const res = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW });
    assert.equal(res.ok, true);
    assert.deepEqual(res.skipped, [
      'opus-gate-proposals',
      'handoff-lineage.json',
      'lineage-v4',
      'evolution',
      'guard-fatigue-events.json',
      'learn-packs',
      'learn-state',
      'rule-proposals.jsonl',
      'working-guidelines-prefs.json',
    ]);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(
      res.archived.map((e) => e.name),
      ['opus-gate-state.json', 'lineage-charter']
    );

    // Retired entries moved out of top-level stateDir into .archive/<YYYY-MM-DD>/ with full contents intact
    assert.equal(fs.existsSync(path.join(stateDir, 'opus-gate-state.json')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'lineage-charter')), false);
    const archivedFile = path.join(stateDir, '.archive', FIXED_DAY, 'opus-gate-state.json');
    assert.equal(fs.readFileSync(archivedFile, 'utf8'), retiredFilePayload);
    const archivedCharterDir = path.join(stateDir, '.archive', FIXED_DAY, 'lineage-charter');
    assert.equal(fs.readFileSync(path.join(archivedCharterDir, 'cid-1.json'), 'utf8'), '{"schema":1}');
    assert.equal(fs.readFileSync(path.join(archivedCharterDir, 'nested', 'note.txt'), 'utf8'), 'preserved');

    // Manifest written atomically
    const manifestPath = path.join(stateDir, '.archive', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.schema, 1);
    assert.equal(manifest.entries.length, 2);
    assert.deepEqual(
      manifest.entries.map((e) => e.name),
      ['opus-gate-state.json', 'lineage-charter']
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
      readdirSync: (...args) => fs.readdirSync(...args),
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

test('two consecutive GC boots archive retired lineage/learn/guidelines entries, stay 0-write on boot 2, and preserve unified getAnchorsStatus', () => {
  withTempStateDir((rootDir) => {
    const stateDir = path.join(rootDir, 'anti-claude');
    const brainDir = path.join(rootDir, 'brain');
    const conversationsDir = path.join(rootDir, 'conversations');
    const pluginDataDir = path.join(rootDir, 'plugin_data', 'maga-anchors');
    const legacyCid = 'legacy-v1-conv-2026';
    const activeCid = 'active-unified-conv-2026';

    fs.mkdirSync(path.join(stateDir, 'lineage-charter', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'lineage-v4'), { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'learn-packs'), { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'base'), { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'local-saves'), { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'receipt-locks'), { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'rule-snapshots'), { recursive: true });
    fs.mkdirSync(path.join(pluginDataDir, 'sessions'), { recursive: true });
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(conversationsDir, { recursive: true });

    // Seed retired entries
    const retiredPayload = JSON.stringify({ legacyGate: true, round: 3 });
    fs.writeFileSync(path.join(stateDir, 'opus-gate-state.json'), retiredPayload, 'utf8');
    const legacyDoc = { schema: 1, rootCid: legacyCid, rootUserGoal: 'Retired v1 goal', updatedAtMs: FIXED_NOW };
    fs.writeFileSync(path.join(stateDir, 'lineage-charter', `${legacyCid}.json`), JSON.stringify(legacyDoc, null, 2), 'utf8');
    fs.writeFileSync(path.join(stateDir, 'lineage-charter', 'nested', 'note.txt'), 'archived-reversibly', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'handoff-lineage.json'), '{"schema":1,"edges":[]}', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'lineage-v4', `${legacyCid}--none.json`), '{"schema":4}', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'learn-packs', 'pack-1.json'), '{"schema":1}', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'working-guidelines-prefs.json'), '{"alwaysFollow":[]}', 'utf8');

    const legacyQueue = '{"status":"pending"}\n';
    fs.writeFileSync(path.join(stateDir, 'rule-proposals.jsonl'), legacyQueue, 'utf8');

    // Seed active entries (memory-journal.jsonl, rule-snapshots/, base/, local-saves/, receipt-locks/)
    fs.writeFileSync(path.join(stateDir, 'ui-prefs.json'), '{"legacyUi":true}', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'base', 'keep.txt'), 'base-ok', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'local-saves', 'keep.txt'), 'saves-ok', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'receipt-locks', 'keep.txt'), 'locks-ok', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'rule-snapshots', 'doc-memory-gc-1.json'), '{}');
    fs.writeFileSync(
      path.join(stateDir, 'memory-journal.jsonl'),
      `${JSON.stringify({ noteId: 'note-gc-1', cid: activeCid, topic: 'gc', text: 'Active memory journal survives GC', createdAt: FIXED_NOW })}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginDataDir, 'sessions', `${activeCid}.md`),
      '<!-- repo: none -->\n- [veto] Never archive active unified session anchors\n',
      'utf8'
    );

    // (a) Boot 1 reversibly archives all seeded retired entries while leaving active entries untouched
    const boot1 = runReversibleStartupStateGc({ stateDir, now: FIXED_NOW });
    assert.equal(boot1.ok, true);
    assert.deepEqual(boot1.errors, []);
    assert.deepEqual(
      boot1.archived.map((e) => e.name),
      [
        'opus-gate-state.json',
        'lineage-charter',
        'handoff-lineage.json',
        'lineage-v4',
        'learn-packs',
        'rule-proposals.jsonl',
        'working-guidelines-prefs.json',
      ]
    );
    for (const retired of ['opus-gate-state.json', 'lineage-charter', 'handoff-lineage.json', 'lineage-v4', 'learn-packs', 'working-guidelines-prefs.json']) {
      assert.equal(fs.existsSync(path.join(stateDir, retired)), false);
      assert.equal(fs.existsSync(path.join(stateDir, '.archive', FIXED_DAY, retired)), true);
    }
    assert.equal(fs.readFileSync(path.join(stateDir, '.archive', FIXED_DAY, 'opus-gate-state.json'), 'utf8'), retiredPayload);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(stateDir, '.archive', FIXED_DAY, 'lineage-charter', `${legacyCid}.json`), 'utf8')),
      legacyDoc
    );
    assert.equal(fs.readFileSync(path.join(stateDir, '.archive', FIXED_DAY, 'lineage-charter', 'nested', 'note.txt'), 'utf8'), 'archived-reversibly');

    assert.equal(fs.existsSync(path.join(stateDir, 'rule-proposals.jsonl')), false);
    assert.equal(fs.readFileSync(path.join(stateDir, '.archive', FIXED_DAY, 'rule-proposals.jsonl'), 'utf8'), legacyQueue);
    assert.equal(fs.readFileSync(path.join(stateDir, 'rule-snapshots', 'doc-memory-gc-1.json'), 'utf8'), '{}');
    assert.equal(fs.existsSync(path.join(stateDir, 'memory-journal.jsonl')), true);
    assert.equal(fs.readFileSync(path.join(stateDir, 'ui-prefs.json'), 'utf8'), '{"legacyUi":true}');
    assert.equal(fs.readFileSync(path.join(stateDir, 'base', 'keep.txt'), 'utf8'), 'base-ok');
    assert.equal(fs.readFileSync(path.join(stateDir, 'local-saves', 'keep.txt'), 'utf8'), 'saves-ok');
    assert.equal(fs.readFileSync(path.join(stateDir, 'receipt-locks', 'keep.txt'), 'utf8'), 'locks-ok');

    // (b) Boot 2 archives nothing and performs zero filesystem writes
    const boot2Writes = [];
    const spyingFs = {
      readdirSync: (...args) => fs.readdirSync(...args),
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

    // (c) getAnchorsStatus reads active unified sessions/<cid>.md cleanly
    const status = getAnchorsStatus(
      { cascadeId: activeCid },
      { antigravityDir: rootDir, stateDir, brainDir, conversationsDir, pluginDataDir, now: FIXED_NOW }
    );
    assert.equal(status.ok, true);
    assert.equal(status.cascadeId, activeCid);
    assert.equal(status.sessionAnchors.length, 1);
    assert.equal('pendingCount' in status, false);
    assert.equal('recentMemoryNote' in status, false);

    const archivedLegacyStatus = getAnchorsStatus(
      { cascadeId: legacyCid },
      { antigravityDir: rootDir, stateDir, brainDir, conversationsDir, pluginDataDir, now: FIXED_NOW }
    );
    assert.equal(archivedLegacyStatus.ok, true);
    assert.deepEqual(archivedLegacyStatus.sessionAnchors, []);
    assert.equal(fs.existsSync(path.join(stateDir, 'lineage-charter')), false);
  });
});

test('startup merges dated anchors without overwriting live roots or tombstones', () => {
  withTempStateDir(stateDir => {
    const live = path.join(stateDir, 'anchors-data');
    const seed = (root, record, roots) => {
      fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(root, 'sessions', 'session.md'), record);
      fs.writeFileSync(path.join(root, 'repo-roots.json'), JSON.stringify(roots));
    };
    seed(live, '- [veto] live <!-- id:anc:111111111111 rev:2 status:revoked -->', { a: 'live' });
    seed(path.join(stateDir, '.archive', '2026-01-01', 'anchors-data'),
      '- [veto] old <!-- id:anc:111111111111 rev:1 -->\n- [quant] keep <!-- id:anc:222222222222 -->', { a: 'old', b: 'new' });
    assert.deepEqual(runReversibleStartupStateGc({ stateDir }).errors, []);
    const raw = fs.readFileSync(path.join(live, 'sessions', 'session.md'), 'utf8');
    assert.match(raw, /status:revoked/);
    assert.match(raw, /keep/);
    assert.doesNotMatch(raw, /old/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(live, 'repo-roots.json'))), { a: 'live', b: 'new' });
  });
});
