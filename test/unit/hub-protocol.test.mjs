import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_HUB_PORT,
  HUB_PROTOCOL_VERSION,
  HUB_SCOPES,
  MAX_EVENT_BODY_BYTES,
  MAX_INGEST_BATCH,
  hashHubToken,
  normalizeDeviceId,
  normalizeProjectId,
  validateAnchorHandoffPayload,
  validateGraphQueryParams,
  validateHistoryIngestBatch,
  validateHistoryReadParams,
  validateHistorySearchParams,
  validateLedgerQuery,
  validateLedgerRecord,
  verifyHubToken,
} from '../../core/shared/hub-protocol.mjs';

test('normalizeProjectId normalizes HTTPS/SSH/slugs and rejects traversal or drive prefixes', () => {
  assert.equal(normalizeProjectId('https://github.com/LiWithDream/AGY-Studio.git'), 'liwithdream/agy-studio');
  assert.equal(normalizeProjectId('git@github.com:LiWithDream/agy-studio.git'), 'liwithdream/agy-studio');
  assert.equal(normalizeProjectId('my-repo'), 'my-repo');
  assert.equal(normalizeProjectId('../secret/repo'), '');
  assert.equal(normalizeProjectId('C:\\work\\repo'), '');
  assert.equal(normalizeProjectId('org//repo'), '');
  assert.equal(normalizeProjectId(''), '');
});

test('normalizeDeviceId & Hub token hashing/verification enforce strict format and timing-safe checks', () => {
  assert.equal(normalizeDeviceId('mac-studio_01'), 'mac-studio_01');
  assert.equal(normalizeDeviceId('bad device/id'), '');
  assert.equal(normalizeDeviceId('*'), '');
  assert.equal(normalizeDeviceId('*', { allowWildcard: true }), '*');

  const rawToken = ['agyhub', 'test_token_material_012345'].join('_');
  const storedHash = hashHubToken(rawToken);
  assert.equal(storedHash.length, 64);
  assert.equal(verifyHubToken(rawToken, storedHash), true);
  assert.equal(verifyHubToken(`${rawToken}x`, storedHash), false);
  assert.equal(verifyHubToken('', storedHash), false);
  assert.equal(HUB_PROTOCOL_VERSION, 1);
  assert.equal(DEFAULT_HUB_PORT, 39871);
  assert.equal(HUB_SCOPES.includes('graph:read'), true);
});

test('validateHistoryIngestBatch redacts secrets, bounds batches/bodies, and normalizes tombstones', () => {
  const synthKey = ['sk', 'proj', 'TESTFAKEKEY1234567890ABCD'].join('-');
  const synthAuth = ['Bearer', 'eyJhbGciOiJIUzI1NiJ9fakePayloadSig'].join(' ');
  const hugeBody = 'a'.repeat(MAX_EVENT_BODY_BYTES + 250);

  const okRes = validateHistoryIngestBatch({
    deviceId: 'mac-m4',
    projectId: 'git@github.com:LiWithDream/agy-studio.git',
    events: [
      {
        eventId: 'ev-1',
        conversationId: 'conv_alpha_1',
        step: 1,
        kind: 'answer',
        sourceSeq: 10,
        body: `leaked ${synthKey} and ${synthAuth}`,
        files: ['./src/app.mjs', '../escape.mjs', 'C:\\bad\\path.mjs'],
      },
      {
        eventId: 'ev-2',
        conversationId: 'conv_alpha_1',
        step: 2,
        kind: 'prompt',
        operation: 'tombstone',
        sourceSeq: 11,
        body: 'must be cleared on tombstone',
      },
      {
        eventId: 'ev-3',
        conversationId: 'conv_alpha_1',
        step: 3,
        kind: 'tool_result',
        sourceSeq: 12,
        body: hugeBody,
      },
    ],
  });

  assert.equal(okRes.ok, true);
  assert.equal(okRes.value.projectId, 'liwithdream/agy-studio');
  assert.equal(okRes.value.events[0].body.includes(synthKey), false);
  assert.equal(okRes.value.events[0].body.includes('eyJhbGci'), false);
  assert.deepEqual(okRes.value.events[0].files, ['./src/app.mjs']);
  assert.equal(okRes.value.events[1].operation, 'tombstone');
  assert.equal(okRes.value.events[1].body, '');
  assert.ok(Buffer.byteLength(okRes.value.events[2].body, 'utf8') <= MAX_EVENT_BODY_BYTES);

  const oversizeBatch = Array.from({ length: MAX_INGEST_BATCH + 1 }, (_, i) => ({
    eventId: `ev-${i}`,
    conversationId: 'conv_alpha_1',
    step: i,
    kind: 'answer',
    sourceSeq: i + 1,
    body: 'ok',
  }));
  assert.equal(
    validateHistoryIngestBatch({ deviceId: 'mac-m4', projectId: 'repo', events: oversizeBatch }).error,
    'invalid_events_batch'
  );
});

test('search/read/handoff/ledger/graph validators accept omitted optional filters and reject bad inputs', () => {
  const s1 = validateHistorySearchParams({ projectId: 'repo', deviceId: '', query: 'fts' });
  assert.equal(s1.ok, true);
  assert.equal(s1.value.deviceId, '');
  assert.equal(validateHistorySearchParams({ projectId: 'repo', deviceId: 'bad device' }).error, 'invalid_device_id');

  const r1 = validateHistoryReadParams({ projectId: 'repo', conversationId: 'conv_1234', deviceId: '' });
  assert.equal(r1.ok, true);
  assert.equal(validateHistoryReadParams({ projectId: 'repo', conversationId: '../bad' }).error, 'invalid_conversation_id');

  const synthSecret = ['sk', 'live', 'TESTFAKEKEY99887766554433'].join('-');
  const h1 = validateAnchorHandoffPayload({
    projectId: 'repo',
    conversationId: 'conv_1234',
    toDeviceId: 'home-5080',
    expectedRevision: 1,
    anchors: [{ kind: 'veto', text: `Never expose ${synthSecret}` }],
  });
  assert.equal(h1.ok, true);
  assert.equal(h1.value.anchors[0].text.includes(synthSecret), false);
  assert.equal(
    validateAnchorHandoffPayload({
      projectId: 'repo',
      conversationId: 'conv_1234',
      toDeviceId: 'home-5080',
      expectedRevision: -1,
      anchors: [],
    }).error,
    'invalid_expected_revision'
  );

  const l1 = validateLedgerRecord({
    projectId: 'repo',
    commitSha: 'ABCDEF1234',
    platform: 'DARWIN',
    deviceId: 'mac-m4',
    command: 'npm test',
    status: 'pass',
  });
  assert.equal(l1.ok, true);
  assert.equal(l1.value.commitSha, 'abcdef1234');
  assert.equal(l1.value.platform, 'darwin');
  assert.equal(validateLedgerQuery({ projectId: 'repo', platform: 'win32' }).ok, true);

  const g1 = validateGraphQueryParams({
    repoId: 'repo',
    mode: 'explore',
    query: 'computeTax',
    localHeadCommit: '1234abc',
    localDirtyFiles: ['src\\a.js', '../bad.js'],
  });
  assert.equal(g1.ok, true);
  assert.deepEqual(g1.value.localDirtyFiles, ['src/a.js']);
  assert.equal(validateGraphQueryParams({ repoId: 'repo', mode: 'impact' }).error, 'missing_symbol');
});
