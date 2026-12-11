/**
 * Static/contract regression tests verifying Android NativeWsWatcher.kt
 * stays wire-aligned with remote/gateway/ws-server.mjs (`maga-remote/1`).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readSrc } from './helpers/repo.mjs';

const WATCHER_KT_PATH = 'remote/android/app/src/main/java/com/agystudio/remote/NativeWsWatcher.kt';
const WS_SERVER_PATH = 'remote/gateway/ws-server.mjs';

function extractBraceBlock(source, markerPattern) {
  const match = markerPattern.exec(source);
  assert.ok(match, `Expected block marker ${markerPattern} in source`);
  const openIdx = source.indexOf('{', match.index);
  assert.notEqual(openIdx, -1, `Expected opening brace after ${markerPattern}`);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIdx, i + 1);
      }
    }
  }
  assert.fail(`Unclosed brace block for ${markerPattern}`);
}

test('Android NativeWsWatcher "deltas" replay envelope matches ws-server.mjs items key', () => {
  const wsServer = readSrc(WS_SERVER_PATH);
  const watcherKt = readSrc(WATCHER_KT_PATH);

  // Gateway emits { type: 'deltas', epoch, seq: seq0, items, ... }
  assert.match(
    wsServer,
    /sendJson\(\{\s*type:\s*['"]deltas['"][^}]*\bitems\b/,
    'ws-server.mjs must emit replay batches under the `items` key'
  );

  // Android must never read the drifted `optJSONArray("deltas")` key
  assert.doesNotMatch(
    watcherKt,
    /optJSONArray\(\s*"deltas"\s*\)/,
    'NativeWsWatcher.kt must not read stale optJSONArray("deltas")'
  );

  const deltasBlock = extractBraceBlock(watcherKt, /"deltas"\s*->\s*\{/);
  assert.match(deltasBlock, /msg\.optJSONArray\(\s*"items"\s*\)/, '"deltas" branch must read msg.optJSONArray("items")');
  assert.match(deltasBlock, /handleSingleDelta\(\s*ctx\s*,\s*d\s*\)/, '"deltas" branch must delegate each item to handleSingleDelta');
  assert.match(deltasBlock, /\blastSeq\b/, '"deltas" branch must advance lastSeq');
  assert.match(deltasBlock, /optBoolean\(\s*"overflow"\s*,\s*false\s*\)/, '"deltas" branch must respect overflow flag');
  assert.match(deltasBlock, /optBoolean\(\s*"resyncRequired"\s*,\s*false\s*\)/, '"deltas" branch must respect resyncRequired flag');
});

test('Android NativeWsWatcher "deltas" replay branch returns true on handled batch and drops dead fallbacks', () => {
  const watcherKt = readSrc(WATCHER_KT_PATH);
  const deltasBlock = extractBraceBlock(watcherKt, /"deltas"\s*->\s*\{/);

  // Trailing return statement of the handled replay path must return true (session established)
  assert.match(
    deltasBlock,
    /return\s+true\s*\}$/,
    '"deltas" replay handler must return true after consuming items instead of unconditionally returning false'
  );

  const singleDeltaBlock = extractBraceBlock(watcherKt, /private\s+fun\s+handleSingleDelta\([^)]*\)\s*\{/);
  assert.match(singleDeltaBlock, /frame\.optString\(\s*"kind"\s*,\s*""\s*\)/);
  assert.match(singleDeltaBlock, /frame\.optJSONObject\(\s*"data"\s*\)/);
  assert.doesNotMatch(singleDeltaBlock, /optJSONObject\(\s*"payload"\s*\)/, 'dead payload wrapper fallback should be removed');
  assert.doesNotMatch(singleDeltaBlock, /optJSONObject\(\s*"summaries"\s*\)/, 'dead data.summaries map fallback should be removed');
});

test('Android NativeWsWatcher keeps cold-welcome lastSeq=0 handshake invariant and accurate ping cadence', () => {
  const wsServer = readSrc(WS_SERVER_PATH);
  const watcherKt = readSrc(WATCHER_KT_PATH);

  // Handshake must remain cold-welcome (lastSeq=0, lastEpoch="") until Phase 3 watcher replay filtering lands
  assert.match(
    watcherKt,
    /val\s+signedText\s*=\s*"maga-remote\/1:hello:\$nonce:\$deviceId:0:"/,
    'signedText must keep cold-welcome :0: seq/epoch binding'
  );
  const helloBlock = extractBraceBlock(watcherKt, /val\s+hello\s*=\s*JSONObject\(\)\.apply\s*\{/);
  assert.match(helloBlock, /put\(\s*"protocol"\s*,\s*"maga-remote\/1"\s*\)/);
  assert.match(helloBlock, /put\(\s*"lastSeq"\s*,\s*0\s*\)/);
  assert.match(helloBlock, /put\(\s*"lastEpoch"\s*,\s*""\s*\)/);
  assert.match(helloBlock, /put\(\s*"watcher"\s*,\s*true\s*\)/);

  // Verify server ping cadence (20s base, 60s = 3x tick for watcherOnly) matches Kotlin opcode 0x9 comment
  assert.match(wsServer, /DEFAULT_PING_INTERVAL_MS\s*=\s*20_000/);
  assert.match(wsServer, /watcherPingTicks\s*%\s*3\s*!==\s*0/);
  assert.match(watcherKt, /0x9\s*->\s*sendFrame\(output,\s*0xA,\s*payload\).*20s normal \/ 60s watcher/);
});
