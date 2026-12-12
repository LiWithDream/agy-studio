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
    if (ch === "'" && source[i + 1] && (source[i + 2] === "'" || (source[i + 1] === '\\' && source[i + 3] === "'"))) {
      i += source[i + 1] === '\\' ? 3 : 2;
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

test('Android NativeWsWatcher sends tracked lastSeq/lastEpoch for incremental replay and preserves ping cadence', () => {
  const wsServer = readSrc(WS_SERVER_PATH);
  const watcherKt = readSrc(WATCHER_KT_PATH);

  // Handshake binds tracked helloSeq/helloEpoch into both signedText and hello JSON
  assert.match(
    watcherKt,
    /val\s+helloSeq\s*=\s*if\s*\(\s*lastEpoch\.isNotEmpty\(\)\s*&&\s*lastSeq\s*>\s*0L\s*\)\s*lastSeq\s*else\s*0L/,
    'connectAndReadSession must compute helloSeq from tracked lastSeq/lastEpoch'
  );
  assert.match(
    watcherKt,
    /val\s+helloEpoch\s*=\s*if\s*\(\s*helloSeq\s*>\s*0L\s*\)\s*lastEpoch\s*else\s*""/,
    'connectAndReadSession must compute helloEpoch from tracked lastEpoch'
  );
  assert.match(
    watcherKt,
    /val\s+signedText\s*=\s*"maga-remote\/1:hello:\$nonce:\$deviceId:\$helloSeq:\$helloEpoch"/,
    'signedText must sign tracked helloSeq/helloEpoch'
  );
  const helloBlock = extractBraceBlock(watcherKt, /val\s+hello\s*=\s*JSONObject\(\)\.apply\s*\{/);
  assert.match(helloBlock, /put\(\s*"protocol"\s*,\s*"maga-remote\/1"\s*\)/);
  assert.match(helloBlock, /put\(\s*"lastSeq"\s*,\s*helloSeq\s*\)/);
  assert.match(helloBlock, /put\(\s*"lastEpoch"\s*,\s*helloEpoch\s*\)/);
  assert.match(helloBlock, /put\(\s*"watcher"\s*,\s*true\s*\)/);

  // Overflow / replayOverflow / epoch mismatch must reset lastSeq=0L and lastEpoch="" (and resync on welcome overflow)
  const welcomeBlock = extractBraceBlock(watcherKt, /"welcome"\s*->\s*\{/);
  assert.match(welcomeBlock, /if\s*\(\s*overflowed\s*\)\s*\{[\s\S]*lastEpoch\s*=\s*""[\s\S]*lastSeq\s*=\s*0L[\s\S]*closeActiveSocket\(\)[\s\S]*return\s+false/);
  const deltasBlock = extractBraceBlock(watcherKt, /"deltas"\s*->\s*\{/);
  assert.match(deltasBlock, /optBoolean\(\s*"replayOverflow"\s*,\s*false\s*\)/);
  assert.match(deltasBlock, /epoch\s*!=\s*lastEpoch/);
  assert.match(deltasBlock, /lastSeq\s*=\s*0L[\s\S]*?lastEpoch\s*=\s*""/);

  // Verify server ping cadence (20s base, 60s = 3x tick for watcherOnly) matches Kotlin opcode 0x9 comment
  assert.match(wsServer, /DEFAULT_PING_INTERVAL_MS\s*=\s*20_000/);
  assert.match(wsServer, /watcherPingTicks\s*%\s*3\s*!==\s*0/);
  assert.match(watcherKt, /0x9\s*->\s*sendFrame\(output,\s*0xA,\s*payload\).*20s normal \/ 60s watcher/);
});

test('Android Kotlin reliability invariants: Throwable finally reset, WAIT exclusion, KeepAlive lock, 302 reauth & API<29 dedupe', () => {
  const watcherKt = readSrc(WATCHER_KT_PATH);
  const keepAliveKt = readSrc('remote/android/app/src/main/java/com/agystudio/remote/KeepAliveService.kt');
  const mainKt = readSrc('remote/android/app/src/main/java/com/agystudio/remote/MainActivity.kt');

  // 1. NativeWsWatcher.runLoop catches Throwable and resets runningFlag in finally
  const runLoopBlock = extractBraceBlock(watcherKt, /private\s+fun\s+runLoop\(\)\s*\{/);
  assert.match(runLoopBlock, /catch\s*\([^)]*:\s*Throwable\)/, 'runLoop must catch Throwable');
  assert.match(runLoopBlock, /finally\s*\{[\s\S]*runningFlag\.set\(false\)/, 'runLoop finally must clear runningFlag');

  // 2. NativeWsWatcher.isRunningStatus excludes "WAIT"
  const runningBlock = extractBraceBlock(watcherKt, /private\s+fun\s+isRunningStatus\([^)]*\):\s*Boolean\s*\{/);
  assert.doesNotMatch(runningBlock, /"WAIT"/, 'isRunningStatus must exclude WAIT so approvals do not inflate running count');
  assert.match(runningBlock, /"RUN"/);

  // 3. KeepAliveService synchronizes @Volatile lastRenderedKey (including start() catch failure)
  assert.match(keepAliveKt, /@Volatile\s+private\s+var\s+lastRenderedKey:\s*String/);
  assert.match(keepAliveKt, /private\s+val\s+renderLock\s*=\s*Any\(\)/);
  assert.match(keepAliveKt, /synchronized\(renderLock\)[\s\S]*lastRenderedKey/);
  const kaStartBlock = extractBraceBlock(keepAliveKt, /fun\s+start\([^)]*\):\s*Boolean\s*\{/);
  assert.match(kaStartBlock, /synchronized\(renderLock\)\s*\{\s*isRunning\s*=\s*false\s+lastRenderedKey\s*=\s*""\s*\}/);

  // 4. MainActivity onDownloadFile handles 302 Cloudflare Access expiry & API<29 filename dedupe
  const dlBlock = extractBraceBlock(mainKt, /override\s+fun\s+onDownloadFile\([^)]*\):\s*Boolean\s*\{/);
  const downloads = readSrc('remote/android/app/src/main/java/com/agystudio/remote/AppDownloads.kt');
  assert.match(dlBlock, /AppDownloads\.enqueue/);
  assert.match(downloads, /main\.post.*onAuthExpired/);
  assert.match(downloads, /\b302\b/, 'onDownloadFile must detect HTTP 302 redirects');
  assert.match(dlBlock, /\?reauth=/, 'onDownloadFile must trigger reauth navigation on Cloudflare Access expiry');
  assert.match(downloads, /val target = MainActivity\.resolveUniqueDownloadFile\(/, 'API < 29 download branch must deduplicate filenames');
  const dedupeBlock = extractBraceBlock(mainKt, /fun\s+resolveUniqueDownloadFile\([^)]*\):\s*File\s*\{/);
  assert.match(dedupeBlock, /"\$base \(\$idx\)\$ext"/, 'dedupe must format file (1).ext');

  // 5. MainActivity Back gesture differentiates SPA root vs non-SPA pages
  const backBlock = extractBraceBlock(mainKt, /private\s+fun\s+bindBackGesture\(\)\s*\{/);
  assert.match(backBlock, /window\.__agyNativeBack/);
  assert.match(backBlock, /"2"\s*->\s*handleExitConfirmation\(\)/);
});
