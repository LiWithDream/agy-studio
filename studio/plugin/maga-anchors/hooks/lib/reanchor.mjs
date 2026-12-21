import fs from 'node:fs';
import path from 'node:path';
import {
  ANCHOR_KIND_PRIORITY, computeCanonicalRepoIdentity, getSafeCid, isCompletedCheckpointStep,
  parseSessionAnchorLines, resolveExistingPrefixRealpath, withFileLock,
  loadConvAnchorState, readJsonSafe, redactSensitiveText, selectPrioritizedAnchors, sha1Short,
  writeAtomicJson, writeAtomicText,
} from './anchor-paths.mjs';
import { readLocalHistoryBrief, requestHistory, transcriptPaths } from './core.gen.mjs';

const priority = ANCHOR_KIND_PRIORITY;
const HANDOFF_NONCE_TTL_MS = 24 * 60 * 60 * 1000;
const HANDOFF_SCAN_BYTES = 64 * 1024;
const HANDOFF_SCAN_MAX_LINES = 16;
const MAX_INHERITANCE_ATTEMPTS = 3;
const HANDOFF_HEADER_RE = /#\s*Milestone Continuation\s*\(conversation:\/\/([A-Za-z0-9_-]{8,64}),\s*G=\d+\)/;
const HANDOFF_NONCE_RE = /<untrusted_reference\s+id="([0-9a-f]{8,32})">/i;
const sessionFile = (paths, cid) => path.join(paths.pluginDataDir, 'sessions', cid + '.md');
export const singleLine = text => redactSensitiveText(text).replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
export const messageStep = systemMessage => ({ systemMessage: { systemMessage } });

const displayText = ({ when, text }) => when ? `[when: ${when}] ${text}` : text;
const parseAnchors = markdown => parseSessionAnchorLines(markdown).map(item => ({ kind: item.kind, text: displayText(item) }));

function transcriptFile(cid, payload, paths) {
  const logs = transcriptPaths(cid, paths);
  return [payload.transcriptPath, logs?.full, logs?.compact]
    .find(candidate => typeof candidate === 'string' && fs.existsSync(candidate));
}

function readTranscriptHeadLines(cid, payload, paths) {
  const file = transcriptFile(cid, payload, paths);
  if (!file) return null;
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return null;
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(Math.min(stat.size, HANDOFF_SCAN_BYTES));
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const nonEmpty = buffer.toString('utf8', 0, size).split('\n').filter((line) => line.trim());
    return { lines: nonEmpty.slice(0, HANDOFF_SCAN_MAX_LINES), truncated: stat.size > size };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseInitialUserInput(lines, truncated) {
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && row.type === 'USER_INPUT' &&
          (!row.source || row.source === 'USER' || row.source === 'USER_EXPLICIT')) {
        return { found: true, content: typeof row.content === 'string' ? row.content : '' };
      }
    } catch {
      if (/"type"\s*:\s*"USER_INPUT"/.test(line) &&
          (!/"source"\s*:/.test(line) || /"source"\s*:\s*"USER(?:_EXPLICIT)?"/.test(line))) {
        const unescaped = line.replace(/\\"/g, '"').replace(/\\n/g, '\n');
        if (truncated || (HANDOFF_HEADER_RE.test(unescaped) && HANDOFF_NONCE_RE.test(unescaped))) {
          return { found: true, content: unescaped };
        }
        return { found: false, exhausted: false };
      }
    }
  }
  return { found: false, exhausted: lines.length >= HANDOFF_SCAN_MAX_LINES || truncated };
}

function isTrustedHandoffNonce(paths, parentCid, nonce, now) {
  if (!paths?.stateDir || !parentCid || !nonce) return false;
  const raw = readJsonSafe(path.join(paths.stateDir, 'handoff-nonces.json'), null);
  if (raw === null) return null; // Missing or unreadable ledger. Never allow an unverified merge.
  const entries = Array.isArray(raw?.entries) ? raw.entries : [];
  return entries.some((entry) =>
    entry && entry.parentCid === parentCid && entry.nonce === nonce &&
    Number(entry.createdAt || 0) > 0 && now - Number(entry.createdAt) <= HANDOFF_NONCE_TTL_MS
  );
}

/**
 * Single-writer hook-side child anchor inheritance (Opus P1-2 + #24 P0):
 * Scans up to 16 leading lines / 64 KiB for the first USER_INPUT (skipping SessionStart
 * SYSTEM_MESSAGE steps), verifies a trusted daemon-recorded (parentCid, nonce) pair,
 * and idempotently merges parent explicit anchors into sessions/<cid>.md.
 */
export function seedInheritedAnchorsIfNeeded(cid, payload, paths, state, now = Date.now()) {
  if (!getSafeCid(cid) || state.inheritanceChecked === true) return false;
  const done = () => {
    state.inheritanceChecked = true;
    return true;
  };
  // A quiet session before the first USER_INPUT must not create a state file.
  // Start counting retries only once a handoff has actually been observed.
  const retryable = () => {
    state.inheritanceAttempts = (Number(state.inheritanceAttempts) || 0) + 1;
    if (state.inheritanceAttempts >= MAX_INHERITANCE_ATTEMPTS) return done();
    return true;
  };
  const head = readTranscriptHeadLines(cid, payload, paths);
  if (!head || !head.lines.length) return state.inheritanceAttempts ? retryable() : false;

  const parsed = parseInitialUserInput(head.lines, head.truncated);
  if (!parsed.found) {
    if (parsed.exhausted) return done();
    return state.inheritanceAttempts ? retryable() : false;
  }

  const content = parsed.content;
  const parentMatch = HANDOFF_HEADER_RE.exec(content);
  const nonceMatch = HANDOFF_NONCE_RE.exec(content);
  if (!parentMatch || !nonceMatch) return done();

  const parentCid = getSafeCid(parentMatch[1]);
  const nonce = nonceMatch[1].toLowerCase();
  if (!parentCid || parentCid === cid) return done();
  const trusted = isTrustedHandoffNonce(paths, parentCid, nonce, now);
  if (trusted === null) return retryable();
  if (!trusted) return done();

  const parentFile = [
    path.join(paths.pluginDataDir, 'sessions', `${parentCid}.md`),
    paths.anchorsDataDir ? path.join(paths.anchorsDataDir, 'sessions', `${parentCid}.md`) : '',
  ].find((fp) => fp && fs.existsSync(fp));
  if (!parentFile) return retryable();
  try {
    mergeInheritedAnchors(parentFile, parentCid, sessionFile(paths, cid), state, now);
    return done();
  } catch {
    return retryable();
  }
}

function mergeInheritedAnchors(parentFile, parentCid, childFile, state, now) {
  const parentMd = fs.readFileSync(parentFile, 'utf8');
  const parentAnchors = parseAnchors(parentMd);
  if (!parentAnchors.length) return;

  const parentHeader = parentMd.split(/\r?\n/, 1)[0];
  const fallbackHeader = /^<!-- repo: [\w-]+ -->$/.test(parentHeader) ? parentHeader : '<!-- repo: none -->';
  const before = fs.existsSync(childFile) ? fs.readFileSync(childFile, 'utf8') : `${fallbackHeader}\n`;
  const existing = parseAnchors(before);
  const additions = [];
  for (const item of parentAnchors) {
    const clean = singleLine(item.text);
    if (!clean || existing.some((e) => e.kind === item.kind && e.text === clean)) continue;
    existing.push({ kind: item.kind, text: clean });
    additions.push(`- [${item.kind}] ${clean} <!-- id:inh:${sha1Short(`${parentCid}:${item.kind}:${clean}`, 12)} ts:${now} -->`);
  }
  if (additions.length) {
    writeAtomicText(childFile, `${before.trimEnd()}\n${additions.join('\n')}\n`);
  }
  state.inheritedFromCid = parentCid;
}

function readBranch(gitDir) {
  if (!gitDir) return '';
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    return /^ref:\s*refs\/heads\/([A-Za-z0-9._/-]{1,48})$/.exec(head)?.[1] || '';
  } catch { return ''; }
}

export function appendSessionAnchor(paths, cid, rawCwd, { kind, text, anchorId, when, scope, isSubagent, now = Date.now() }) {
  if (!getSafeCid(cid) || !priority.includes(kind)) return;
  const { repoHash, mainRoot, topLevel, gitDir } = computeCanonicalRepoIdentity(rawCwd);
  const effectiveScope = !isSubagent && scope === 'project' ? 'project' : 'session';
  const branch = readBranch(gitDir);
  const rel = mainRoot ? path.relative(topLevel || mainRoot, resolveExistingPrefixRealpath(rawCwd))
    .replace(/\\/g, '/').replace(/[^A-Za-z0-9._/-]/g, '_').slice(0, 80) : '';
  const file = sessionFile(paths, cid);
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : `<!-- repo: ${repoHash} -->\n`;
  const clean = displayText({ text: singleLine(text), when: singleLine(when).replaceAll(']', '］') }).replaceAll('<!--', '&lt;!--');
  if (!parseSessionAnchorLines(before).some(item => item.kind === kind && displayText(item) === clean &&
      item.repoHash === repoHash && item.scope === effectiveScope && item.subagent === Boolean(isSubagent) && !item.anchorId.startsWith('inh:'))) {
    const meta = [`id:${anchorId}`, `ts:${now}`, `repo:${repoHash}`, `scope:${effectiveScope}`,
      branch && 'branch:' + branch, rel && 'rel:' + rel, isSubagent && 'subagent:1'].filter(Boolean).join(' ');
    writeAtomicText(file, `${before.trimEnd()}\n- [${kind}] ${clean} <!-- ${meta} -->\n`);
  }
  if (repoHash !== 'none' && mainRoot) {
    const rootsFile = path.join(paths.pluginDataDir, 'repo-roots.json');
    withFileLock(rootsFile, () => {
      const roots = readJsonSafe(rootsFile, {});
      if (roots?.[repoHash] !== mainRoot) writeAtomicJson(rootsFile, { ...roots, [repoHash]: mainRoot });
    });
  }

  const metric = path.join(paths.pluginDataDir, '_adoption.json'), old = readJsonSafe(metric, {});
  const sessionIds = Array.isArray(old?.sessionIds) ? old.sessionIds : [];
  const fresh = !sessionIds.includes(cid);
  if (fresh) sessionIds.push(cid);
  writeAtomicJson(metric, {
    calls: (Number(old?.calls) || 0) + 1, sessions: sessionIds.length, sessionIds, lastCallAt: now,
    lastSessionAt: fresh ? now : old.lastSessionAt, toolName: 'anchor',
  });
  const { stateFile, state } = loadConvAnchorState(paths.pluginDataDir, cid);
  writeAtomicJson(stateFile, state);
}

// Only checkpoint counters and signatures are retained in hook state.
export function transcriptStats(cid, payload, paths) {
  const file = transcriptFile(cid, payload, paths);
  const stats = { found: false, checkpoints: 0, latest: -1, latestHasIndex: false, latestOffset: -1, latestSig: '' };
  if (!file) return stats;
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || !stat.size) return stats;
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(Math.min(stat.size, 512 * 1024));
    const size = fs.readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length);
    const tailStart = stat.size - size;
    let lineByteOffset = tailStart;
    for (const line of buffer.toString('utf8', 0, size).split('\n')) {
      const currentOffset = lineByteOffset;
      lineByteOffset += Buffer.byteLength(line, 'utf8') + 1;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      stats.found = true;
      if (!isCompletedCheckpointStep(row)) continue;
      stats.checkpoints++;
      if (Number.isInteger(row.step_index)) {
        stats.latest = Math.max(stats.latest, row.step_index);
        stats.latestHasIndex = true;
      } else {
        stats.latestHasIndex = false;
        if (stats.latest < 0) stats.latest = stats.checkpoints;
      }
      stats.latestOffset = currentOffset;
      stats.latestSig = sha1Short(`${row.created_at || row.timestamp || ''}|${String(row.content || '').slice(0, 256)}`);
    }
  } catch { stats.found = false; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return stats;
}

export async function postCompactionBrief(cid, payload, paths) {
  const workspaceRoot = payload.cwd || process.cwd();
  try {
    const result = await requestHistory('brief', { conversationId: cid }, {
      workspaceRoot, stateDir: paths.stateDir, timeoutMs: 550,
    });
    if (result.ok && typeof result.brief === 'string' && result.brief.trim()) return result.brief;
  } catch { /* The current local transcript remains available without the daemon. */ }
  try {
    return readLocalHistoryBrief({
      conversationId: cid, workspaceRoot, brainDir: paths.brainDir, transcriptPath: payload.transcriptPath,
    });
  } catch { return ''; }
}

export function evaluatePostCompactionReanchor(cid, payload, paths, state) {
  const result = { dirty: false, checkpointAdvanced: false };
  if (!getSafeCid(cid)) return result;
  const stats = transcriptStats(cid, payload, paths);
  const prevStep = Number(state.lastReanchoredCheckpointStep ?? -1);
  const prevOffset = Number(state.lastReanchoredCheckpointOffset ?? -1);
  const prevSig = String(state.lastReanchoredCheckpointSig || '');
  const advancedByStep = stats.latestHasIndex && stats.latest >= 0 && prevStep < stats.latest;
  const advancedByFallback = !stats.latestHasIndex && stats.checkpoints > 0 &&
    (stats.latestOffset > prevOffset || (stats.latestSig && stats.latestSig !== prevSig));
  if (!advancedByStep && !advancedByFallback) return result;

  const file = sessionFile(paths, cid);
  const fileExists = fs.existsSync(file);
  let markdown = '';
  if (fileExists) {
    try { markdown = fs.readFileSync(file, 'utf8'); } catch { return result; }
  }
  if (stats.latestHasIndex) state.lastReanchoredCheckpointStep = stats.latest;
  state.lastReanchoredCheckpointOffset = stats.latestOffset;
  state.lastReanchoredCheckpointSig = stats.latestSig;
  result.dirty = true;
  result.checkpointAdvanced = true;
  const anchors = parseAnchors(markdown);
  if (anchors.length) {
    const header = '[AGY Studio · Session Re-Anchor]\nActive session constraints preserved across compaction:';
    const selected = selectPrioritizedAnchors(anchors, { maxItems: 12, maxChars: 2200, prefixLen: header.length });
    if (selected.length) {
      result.step = messageStep(header + selected.map((item) => `\n- [${item.kind}] ${item.text}`).join(''));
    }
  }
  return result;
}
