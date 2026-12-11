import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { getSafeCid, SAFE_CID_RE, sha1Short } from '../core/shared/cid.mjs';
import { readJsonSafe, renameWithWinRetry, writeAtomicUtf8, writeJsonAtomic } from '../core/shared/fs-atomic.mjs';
import { findGitRootsNoSpawn, resolveCommonGitDir, resolveCommonGitDirAsync, verifyLinkedWorktree } from '../core/shared/git-paths.mjs';
import { redactSensitiveText } from '../core/shared/redact.mjs';
import {
  getDatabaseSync,
  inspectSqliteFiles,
  isUncOrWslSqlitePath,
  needsTempCopyForSqlite,
  withReadOnlyDb,
  withReadOnlySqlite,
} from '../core/shared/sqlite.mjs';
import { iterateTranscript, parseTranscriptLine, readTranscriptTail, readTranscriptTailSync, stripThinking, transcriptPaths } from '../core/shared/transcript.mjs';
import {
  ALLOWED_MEDIA_MIMES,
  MAX_MEDIA_B64_ITEM,
  MAX_MEDIA_B64_TOTAL,
  MAX_MEDIA_ITEMS,
  PROTOCOL_VERSION,
  REMOTE_WRITE_ACTIONS,
  SILENT_RESUME_PROMPT,
  SILENT_RESUME_SENTINEL,
  isSafeNonTurboPreset,
  isTurboPreset,
  validateMediaItems,
} from '../remote/shared/protocol.mjs';
import { RPC_CONTRACT } from '../studio/shared/rpc-contract.mjs';
import { HOOK_CORE_MANIFEST } from '../studio/hook-core/manifest.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const realpath = fs.realpathSync.native || fs.realpathSync;

function tempDir(t) {
  const dir = realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'wave2-core-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function collect(iterable) {
  const entries = [];
  for await (const entry of iterable) entries.push(entry);
  return entries;
}

test('CID validation prevents path traversal and hashes preserve the requested width', () => {
  assert.equal(getSafeCid('  conv_123-A  '), 'conv_123-A');
  for (const cid of ['../other', 'C:\\secret', 'a/bb', 'foo.json', 'abc', '', 1234, null, 'x'.repeat(129)]) {
    assert.equal(getSafeCid(cid), '');
  }
  assert.equal(SAFE_CID_RE.test('A'.repeat(128)), true);
  assert.equal(sha1Short('abc'), 'a9993e364706');
  assert.equal(sha1Short('abc', 16), 'a9993e364706816a');
  assert.notEqual(sha1Short(0), sha1Short(''));
});

test('atomic UTF-8 and JSON writes replace contents and clean up on failure', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'nested', 'state.json');
  assert.equal(readJsonSafe(file, 'missing'), 'missing');
  writeAtomicUtf8(file, 'invalid');
  assert.equal(readJsonSafe(file, 'invalid-json'), 'invalid-json');
  writeJsonAtomic(file, { value: '测试' }, { mode: 0o600 });
  assert.deepEqual(readJsonSafe(file), { value: '测试' });
  assert.equal(fs.readFileSync(file, 'utf8').at(-1), '\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => writeAtomicUtf8(path.dirname(file), 'cannot replace a directory'));
  assert.deepEqual(fs.readdirSync(dir), ['nested']);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});

test('Windows rename retries EPERM, EBUSY and EACCES with bounded backoff', () => {
  const transient = ['EPERM', 'EBUSY', 'EACCES'];
  const delays = [];
  let calls = 0;
  renameWithWinRetry('src', 'dest', {
    platform: 'win32',
    renameFn: (src, dest) => {
      assert.deepEqual([src, dest], ['src', 'dest']);
      const code = transient[calls++];
      if (code) throw Object.assign(new Error(code), { code });
    },
    sleepFn: (ms) => delays.push(ms),
  });
  assert.equal(calls, 4);
  assert.deepEqual(delays, [20, 30, 45]);
  for (const [platform, code, expected] of [['win32', 'ENOENT', 1], ['darwin', 'EBUSY', 1], ['win32', 'EPERM', 2]]) {
    calls = 0;
    const error = Object.assign(new Error(code), { code });
    assert.throws(() => renameWithWinRetry('src', 'dest', {
      platform, maxAttempts: 2, sleepFn() {}, renameFn() { calls += 1; throw error; },
    }), (thrown) => thrown === error);
    assert.equal(calls, expected);
  }
});

test('redaction removes tokens, embedded credentials and private key bodies', () => {
  const syntheticKey = ['sk', 'fakeABCDEFGHIJKLMNOPQRSTUVWXYZ'].join('-');
  const pemBegin = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const pemEnd = ['-----END', 'PRIVATE KEY-----'].join(' ');
  const raw = [
    'token=placeholder-token', 'Bearer aaaabbbbbccccdddd',
    'https://user:pass@example.test/path', `key ${syntheticKey}`,
    `${pemBegin}\nexample-private-body\n${pemEnd}`,
  ].join('\n');
  assert.equal(redactSensitiveText(raw), [
    'token=[REDACTED]', 'Bearer [REDACTED_TOKEN]', 'https://[REDACTED]@example.test/path',
    'key [REDACTED_TOKEN]', '[REDACTED_KEY]',
  ].join('\n'));
  assert.equal(redactSensitiveText('normal status'), 'normal status');
});

test('SQLite reads active WAL and closes connections even when the callback throws', (t) => {
  const dbPath = path.join(tempDir(t), 'conversation #1.db');
  const DatabaseSync = getDatabaseSync();
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec("CREATE TABLE sample (name TEXT); INSERT INTO sample VALUES ('idle');");
    assert.equal(inspectSqliteFiles(dbPath).hasSidecars, false);
    assert.equal(withReadOnlyDb(dbPath, (db) => db.prepare('SELECT count(*) AS count FROM sample').get().count), 1);
    assert.equal(inspectSqliteFiles(dbPath).hasSidecars, false);

    fs.writeFileSync(`${dbPath}-journal`, '');
    assert.equal(inspectSqliteFiles(dbPath).hasSidecars, true);
    assert.throws(() => withReadOnlyDb(dbPath, () => {}, { walTolerant: false }), /sqlite_sidecars_present/);
    fs.unlinkSync(`${dbPath}-journal`);
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO sample VALUES ('active');");
    assert.ok(fs.existsSync(`${dbPath}-wal`));
    assert.ok(fs.existsSync(`${dbPath}-shm`));
    assert.equal(inspectSqliteFiles(dbPath).hasSidecars, true);
    const failure = new Error('callback failure');
    let captured;
    let callbacks = 0;
    assert.throws(() => withReadOnlyDb(dbPath, (db) => {
      captured = db;
      callbacks += 1;
      assert.equal(db.prepare('SELECT count(*) AS count FROM sample').get().count, 2);
      assert.throws(() => db.exec("INSERT INTO sample VALUES ('blocked')"), /readonly/i);
      throw failure;
    }, { timeoutMs: 45 }), (error) => error === failure);
    assert.equal(callbacks, 1);
    assert.throws(() => captured.prepare('SELECT 1'), /not open|closed/i);
  } finally {
    writer.close();
  }
  assert.throws(() => withReadOnlyDb(path.join(path.dirname(dbPath), 'missing.db'), () => {}), /unable to open|ENOENT/i);
  assert.throws(
    () => withReadOnlyDb(path.join(path.dirname(dbPath), 'missing.db'), () => {}, { tempCopyFallback: 'never' }),
    /unable to open/i
  );
});

test('SQLite unified helper handles UNC/WSL/win32 non-ASCII paths, forceTempCopy, and -journal sidecar cleanup', (t) => {
  assert.equal(isUncOrWslSqlitePath('\\\\server\\share\\a.db'), true);
  assert.equal(isUncOrWslSqlitePath('//server/share/a.db'), true);
  assert.equal(isUncOrWslSqlitePath('/mnt/c/Users/dev/a.db'), true);
  assert.equal(isUncOrWslSqlitePath('C:\\Users\\dev\\a.db'), false);
  assert.equal(needsTempCopyForSqlite('C:\\Users\\测试\\a.db', { platform: 'win32' }), true);
  assert.equal(needsTempCopyForSqlite('C:\\Users\\测试\\a.db', { platform: 'darwin' }), false);
  assert.equal(needsTempCopyForSqlite('/tmp/local.db', { forceTempCopy: true }), true);

  const dir = tempDir(t);
  const customTmpDir = path.join(dir, 'sq-tmp');
  fs.mkdirSync(customTmpDir, { recursive: true });
  const dbPath = path.join(dir, 'journaled.db');
  const DatabaseSync = getDatabaseSync();
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec("CREATE TABLE items (name TEXT); INSERT INTO items VALUES ('ok');");
  } finally {
    writer.close();
  }
  fs.writeFileSync(`${dbPath}-journal`, '');

  let openedPath = '';
  class SpyDatabaseSync extends DatabaseSync {
    constructor(loc, opts) {
      openedPath = String(loc);
      super(loc, opts);
    }
  }
  const count = withReadOnlyDb(
    dbPath,
    (db) => db.prepare('SELECT count(*) AS count FROM items').get().count,
    { forceTempCopy: true, tmpDir: customTmpDir, DatabaseSyncImpl: SpyDatabaseSync }
  );
  assert.equal(count, 1);
  assert.equal(path.dirname(openedPath), customTmpDir);
  assert.deepEqual(fs.readdirSync(customTmpDir), [], 'temp-copy DB and -wal/-shm/-journal sidecars must be cleaned up');

  const countAlias = withReadOnlySqlite(
    dbPath,
    (db) => db.prepare('SELECT count(*) AS count FROM items').get().count,
    { forceTempCopy: true, tmpDir: customTmpDir }
  );
  assert.equal(countAlias, 1);
  assert.deepEqual(fs.readdirSync(customTmpDir), []);
});

test('SQLite temp-copy skips stale -shm, recovers hot -journal read-write without mutating live DB, and defaults to unc fallback', (t) => {
  const dir = tempDir(t);
  const customTmpDir = path.join(dir, 'sq-tmp');
  fs.mkdirSync(customTmpDir, { recursive: true });
  const DatabaseSync = getDatabaseSync();

  // 1. Stale/corrupt -shm alongside active -wal: temp-copy skips -shm and SQLite rebuilds it cleanly
  const walLivePath = path.join(dir, 'wal-live.db');
  const walSnapPath = path.join(dir, 'wal-stale-shm.db');
  const walWriter = new DatabaseSync(walLivePath);
  try {
    walWriter.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE kv (k TEXT, v TEXT); INSERT INTO kv VALUES ('a', 'from_wal');");
    fs.copyFileSync(walLivePath, walSnapPath);
    fs.copyFileSync(`${walLivePath}-wal`, `${walSnapPath}-wal`);
    // Poison -shm with garbage bytes to prove temp-copy skips copying -shm
    fs.writeFileSync(`${walSnapPath}-shm`, Buffer.alloc(32768, 0xff));
  } finally {
    walWriter.close();
  }

  let shmExistedAtOpen = null;
  let tempOpenReadOnly = null;
  class TempCopySpyDb extends DatabaseSync {
    constructor(loc, opts) {
      shmExistedAtOpen = fs.existsSync(`${loc}-shm`);
      tempOpenReadOnly = opts?.readOnly;
      super(loc, opts);
    }
  }
  const walVal = withReadOnlyDb(
    walSnapPath,
    (db) => db.prepare("SELECT v FROM kv WHERE k = 'a'").get()?.v,
    { forceTempCopy: true, tmpDir: customTmpDir, DatabaseSyncImpl: TempCopySpyDb }
  );
  assert.equal(walVal, 'from_wal');
  assert.equal(shmExistedAtOpen, false, 'withTempCopyDb must NOT copy stale -shm sidecar');
  assert.equal(tempOpenReadOnly, false, 'disposable temp copy must open readOnly: false for recovery/-shm rebuild');
  assert.deepEqual(fs.readdirSync(customTmpDir), [], 'all temp-copy files (-db/-wal/-shm/-journal) must be removed in finally');

  // 2. Genuine hot rollback -journal: temp-copy recovers cleanly while live DB + -journal stay untouched
  const hotSrcPath = path.join(dir, 'hot-src.db');
  const hotDbPath = path.join(dir, 'hot-crash.db');
  const hotWriter = new DatabaseSync(hotSrcPath);
  try {
    hotWriter.exec('PRAGMA page_size = 4096; PRAGMA cache_size = 1; PRAGMA journal_mode = DELETE;');
    hotWriter.exec("CREATE TABLE items (name TEXT, pad BLOB); INSERT INTO items VALUES ('committed', zeroblob(4096));");
    hotWriter.exec('BEGIN IMMEDIATE;');
    hotWriter.exec("INSERT INTO items VALUES ('uncommitted', randomblob(16384));");
    assert.ok(fs.existsSync(`${hotSrcPath}-journal`) && fs.statSync(`${hotSrcPath}-journal`).size > 0, 'fixture must create a hot rollback journal');
    fs.copyFileSync(hotSrcPath, hotDbPath);
    fs.copyFileSync(`${hotSrcPath}-journal`, `${hotDbPath}-journal`);
    hotWriter.exec('ROLLBACK;');
  } finally {
    hotWriter.close();
  }
  const origHotDbBytes = fs.readFileSync(hotDbPath);
  const origHotJournalBytes = fs.readFileSync(`${hotDbPath}-journal`);

  // Confirm the fixture genuinely fails under readOnly: true (proving readOnly: false temp-copy recovery is required)
  const roProbe = new DatabaseSync(hotDbPath, { readOnly: true });
  try {
    assert.throws(() => roProbe.prepare('SELECT name FROM items').all(), /readonly/i);
  } finally {
    roProbe.close();
  }

  const recoveredNames = withReadOnlyDb(
    hotDbPath,
    (db) => db.prepare('SELECT name FROM items ORDER BY name').all().map((r) => r.name),
    { forceTempCopy: true, tmpDir: customTmpDir }
  );
  assert.deepEqual(recoveredNames, ['committed'], 'temp-copy must roll back hot -journal cleanly');
  assert.deepEqual(fs.readFileSync(hotDbPath), origHotDbBytes, 'live DB must never be mutated');
  assert.deepEqual(fs.readFileSync(`${hotDbPath}-journal`), origHotJournalBytes, 'live -journal must never be mutated');
  assert.deepEqual(fs.readdirSync(customTmpDir), [], 'all temp files must be cleaned up after hot-journal recovery');

  // 3. Default tempCopyFallback = 'unc' automatically protects Windows non-ASCII paths; explicit false opts out
  const nonAsciiPath = path.join(dir, '测试-win.db');
  const naWriter = new DatabaseSync(nonAsciiPath);
  try {
    naWriter.exec("CREATE TABLE t (n INT); INSERT INTO t VALUES (7);");
  } finally {
    naWriter.close();
  }
  const openedLocations = [];
  class LocationSpyDb extends DatabaseSync {
    constructor(loc, opts) {
      openedLocations.push({ loc: String(loc), readOnly: opts?.readOnly });
      super(loc, opts);
    }
  }
  const defaultFallbackVal = withReadOnlyDb(
    nonAsciiPath,
    (db) => {
      assert.throws(() => db.exec('INSERT INTO t VALUES (99)'), /readonly/i, 'temp-copy DB must enforce PRAGMA query_only = ON');
      return db.prepare('SELECT n FROM t').get().n;
    },
    { platform: 'win32', tmpDir: customTmpDir, DatabaseSyncImpl: LocationSpyDb }
  );
  assert.equal(defaultFallbackVal, 7);
  assert.equal(path.dirname(openedLocations.at(-1).loc), customTmpDir, 'withReadOnlyDb must default tempCopyFallback to unc');
  assert.deepEqual(fs.readdirSync(customTmpDir), []);

  // walTolerant: false must still throw sqlite_sidecars_present on win32 non-ASCII paths before temp-copy fallback
  fs.writeFileSync(`${nonAsciiPath}-journal`, '');
  try {
    assert.throws(
      () => withReadOnlyDb(nonAsciiPath, () => {}, { platform: 'win32', walTolerant: false, tmpDir: customTmpDir }),
      /sqlite_sidecars_present/
    );
  } finally {
    fs.unlinkSync(`${nonAsciiPath}-journal`);
  }

  const optOutVal = withReadOnlyDb(
    nonAsciiPath,
    (db) => db.prepare('SELECT n FROM t').get().n,
    { tempCopyFallback: false, platform: 'win32', tmpDir: customTmpDir, DatabaseSyncImpl: LocationSpyDb }
  );
  assert.equal(optOutVal, 7);
  assert.notEqual(path.dirname(openedLocations.at(-1).loc), customTmpDir, 'explicit tempCopyFallback: false must opt out of temp copy');
  assert.equal(openedLocations.at(-1).readOnly, true);
});

test('transcript readers preserve UTF-8 and offsets while dropping private reasoning', async (t) => {
  const brainDir = tempDir(t);
  assert.equal(transcriptPaths('../escape', { brainDir }), null);
  const { full, compact } = transcriptPaths('conv-1', { brainDir });
  assert.equal(compact, path.join(brainDir, 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const first = JSON.stringify({ type: 'USER_INPUT', content: '继续推进', thought: 'hidden' });
  const last = JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'done', thinking: 'hidden', detail: [{ rawThinking: 'hidden', status: 1 }] });
  const middle = 'truncated-json\n{"type":"THINKING","content":"secret"}\n';
  fs.writeFileSync(full, `${first}\r\n${middle}${last}`);
  const entries = [{ type: 'USER_INPUT', content: '继续推进' }, { type: 'PLANNER_RESPONSE', content: 'done', detail: [{ status: 1 }] }];
  assert.equal(parseTranscriptLine('[]'), null);
  assert.equal(parseTranscriptLine('broken'), null);
  const original = { nested: { thought: 1, rawThinking: 2, message: 'safe' }, thinking: 'private' };
  assert.deepEqual(stripThinking(original), { nested: { message: 'safe' } });
  assert.equal(original.thinking, 'private');
  assert.deepEqual(readTranscriptTailSync(full), entries);
  assert.deepEqual(await readTranscriptTail(full), entries);
  assert.deepEqual(readTranscriptTailSync(full, { maxLines: 1 }), entries.slice(-1));
  assert.deepEqual(await readTranscriptTail(full, { maxBytes: Buffer.byteLength(last) }), entries.slice(-1));
  assert.deepEqual(readTranscriptTailSync(full, { maxBytes: 16 }), []);
  assert.deepEqual(await readTranscriptTail(compact), []);
  assert.deepEqual(await collect(iterateTranscript(compact)), []);
  assert.deepEqual(await collect(iterateTranscript(full)), entries);
  assert.deepEqual(await collect(iterateTranscript(full, { fromByte: Buffer.byteLength(`${first}\r\n${middle}`) })), entries.slice(-1));
  assert.deepEqual(await collect(iterateTranscript(full, { fromByte: Buffer.byteLength(first) - 15 })), entries.slice(-1));
  const controller = new AbortController();
  const stream = iterateTranscript(full, { signal: controller.signal });
  assert.deepEqual((await stream.next()).value, entries[0]);
  controller.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });
});

test('Git path helpers resolve real linked worktrees from nested paths', async (t) => {
  const dir = tempDir(t);
  const primary = path.join(dir, 'primary repo');
  const worktree = path.join(dir, 'linked tree');
  fs.mkdirSync(primary);
  git(primary, 'init', '-b', 'main');
  git(primary, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
  git(primary, 'worktree', 'add', '-b', 'feature/fixture', worktree);
  const nested = path.join(worktree, 'src', 'nested');
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(resolveCommonGitDir(primary).isLinkedWorktree, false);
  const roots = resolveCommonGitDir(nested);
  assert.equal(roots.topLevel, realpath(worktree));
  assert.equal(roots.mainRoot, primary);
  assert.equal(roots.commonDir, realpath(path.join(primary, '.git')));
  assert.deepEqual(roots, await resolveCommonGitDirAsync(nested));
  assert.deepEqual(roots, findGitRootsNoSpawn(nested));
  assert.ok(verifyLinkedWorktree(roots));
  fs.writeFileSync(path.join(roots.gitDir, 'gitdir'), path.join(primary, '.git'));
  assert.equal(verifyLinkedWorktree(roots), false);
});

test('Git reverse links compare native Windows paths case-insensitively and reject foreign links', () => {
  const commonDir = 'C:\\Project Files\\Main\\.git';
  const gitDir = `${commonDir}\\worktrees\\feature`;
  const topLevel = 'C:\\Work Trees\\Feature';
  const roots = { commonDir, gitDir, topLevel, isLinkedWorktree: true };
  const short = 'c:\\WORKTR~1\\FEATURE\\.git';
  const symlink = 'C:\\Aliases\\worktree.git';
  const canonical = `${topLevel}\\.git`;
  const aliases = new Map([[short, canonical.toUpperCase()], [symlink, 'C:\\Other\\Worktree\\.git']]);
  const fakeRealpath = () => { assert.fail('native realpath is required'); };
  fakeRealpath.native = (p) => aliases.get(p) || p;
  let backlink = short;
  const fsImpl = {
    readFileSync(file) { assert.equal(file, `${gitDir}\\gitdir`); return `${backlink}\n`; },
    realpathSync: fakeRealpath,
  };
  const options = { fsImpl, platform: 'win32' };
  assert.equal(verifyLinkedWorktree(roots, options), true);
  backlink = symlink;
  assert.equal(verifyLinkedWorktree(roots, options), false);
  aliases.set(gitDir, 'C:\\Other\\worktrees\\feature');
  backlink = short;
  assert.equal(verifyLinkedWorktree(roots, options), false);
});

test('Remote protocol models fail closed and media validation enforces every limit', () => {
  assert.equal(PROTOCOL_VERSION, 'maga-remote/1');
  assert.equal(SILENT_RESUME_SENTINEL, '\u2063\u200B\u2063');
  assert.ok(SILENT_RESUME_PROMPT.startsWith(SILENT_RESUME_SENTINEL));
  assert.ok(REMOTE_WRITE_ACTIONS.has('convo.send') && REMOTE_WRITE_ACTIONS.has('file.prepareUpload'));
  assert.throws(() => REMOTE_WRITE_ACTIONS.add('test.mutate'), TypeError);
  assert.equal(ALLOWED_MEDIA_MIMES.size, 4);
  for (const preset of [1, 2, ' 1 ', '02']) assert.equal(isSafeNonTurboPreset(preset), true);
  for (const preset of [null, undefined, true, 3, '1.0', '0x1', [1], Symbol('unknown')]) assert.equal(isTurboPreset(preset), true);
  const item = { mimeType: ' IMAGE/PNG ', dataBase64: ' abcd ' };
  assert.deepEqual(validateMediaItems([item]), { ok: true, items: [{ mimeType: 'image/png', dataBase64: 'abcd', name: 'remote-image.png' }] });
  assert.deepEqual(validateMediaItems(null), { ok: true, items: [] });
  const invalid = [
    [{}, 'invalid_media'], [[null], 'invalid_media_item'], [[{ ...item, mimeType: 'text/plain' }], 'unsupported_media_mime'],
    [[{ ...item, dataBase64: '😸' }], 'invalid_media_data'], [Array(MAX_MEDIA_ITEMS + 1).fill(item), 'too_many_media_items'],
    [[{ ...item, dataBase64: 'a'.repeat(MAX_MEDIA_B64_ITEM + 1) }], 'invalid_media_data'],
    [Array(3).fill({ ...item, dataBase64: 'a'.repeat(Math.floor(MAX_MEDIA_B64_TOTAL / 3) + 1) }), 'media_payload_too_large'],
  ];
  for (const [value, error] of invalid) assert.deepEqual(validateMediaItems(value), { ok: false, error });
});

test('RPC contract declares unique aliases and valid Desktop timeouts', () => {
  const aliases = Object.values(RPC_CONTRACT).flatMap((entry) => entry.legacy);
  assert.equal(new Set(aliases).size, aliases.length);
  assert.deepEqual(RPC_CONTRACT['codex.status'].legacy, ['getCodexStatus']);
  for (const [name, { timeoutMs }] of Object.entries(RPC_CONTRACT)) {
    assert.match(name, /^(?:[a-z]+\.[a-z]\w*\.[a-z]+|codex\.status)$/);
    assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0);
  }
});

test('generated hook bundles are current, LF-delimited and use only Node built-ins', () => {
  const result = execFileSync(process.execPath, ['studio/build-hooks.mjs', '--check'], { cwd: root, encoding: 'utf8' });
  const bundles = Object.entries(HOOK_CORE_MANIFEST).flatMap(([plugin, specs]) => specs.map(({ output }) => `studio/plugin/${plugin}/${output}`));
  assert.match(result, new RegExp(`Verified ${bundles.length} hook bundles`));
  for (const filename of bundles) {
    const source = fs.readFileSync(path.join(root, filename), 'utf8');
    assert.match(source, /^\/\/ @generated from core\/shared@[0-9a-f]{40} DO NOT EDIT\n/);
    assert.ok(source.endsWith('\n'));
    assert.ok(!source.includes('\r'));
    assert.doesNotMatch(source, /(?:^import\s+|\bfrom\s+)['"](?!node:)[^'"\n]+['"]/m);
  }
});
