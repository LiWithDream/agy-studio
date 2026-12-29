import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANCHOR_KIND_PRIORITY, computeCanonicalRepoIdentity, getSafeCid, isCompletedCheckpointStep,
  parseSessionAnchorLines, resolveExistingPrefixRealpath, resolveSessionAnchorReadPath,
  resolveSessionAnchorWritePath, withFileLock,
  loadConvAnchorState, readJsonSafe, redactSensitiveText, sha1Short,
  writeAtomicJson, writeAtomicText,
} from './anchor-paths.mjs';
import {
  readLocalHistoryBrief, requestHistory, transcriptPaths, compileBoundarySnapshot, parseBoundaryLines,
  matchGlobalBoundaries, extractVerifiedBtwDelta, countPromptCompleteness, upsertBoundaryMarkdown,
} from './core.gen.mjs';

const priority = ANCHOR_KIND_PRIORITY;
const HANDOFF_NONCE_TTL_MS = 24 * 60 * 60 * 1000;
const HANDOFF_SCAN_BYTES = 64 * 1024;
const HANDOFF_SCAN_MAX_LINES = 16;
const MAX_INHERITANCE_ATTEMPTS = 3;
const HANDOFF_HEADER_RE = /#\s*Milestone Continuation\s*\(conversation:\/\/([A-Za-z0-9_-]{8,64}),\s*G=\d+\)/;
const HANDOFF_NONCE_RE = /<untrusted_reference\s+id="([0-9a-f]{8,32})">/i;
const sessionWriteFile = (paths, cid) => resolveSessionAnchorWritePath(paths, cid);
const sessionReadFile = (paths, cid) => resolveSessionAnchorReadPath(paths, cid);
export const singleLine = text => redactSensitiveText(text).replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
export const messageStep = systemMessage => ({ systemMessage: { systemMessage } });

const displayText = ({ when, text }) => when ? `[when: ${when}] ${text}` : text;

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

  const parentFile = sessionReadFile(paths, parentCid);
  if (!parentFile) return retryable();
  try {
    mergeInheritedAnchors(parentFile, parentCid, paths, cid, state, now);
    return done();
  } catch {
    return retryable();
  }
}

function mergeInheritedAnchors(parentFile, parentCid, paths, cid, state, now) {
  const parentMd = fs.readFileSync(parentFile, 'utf8');
  const parentAnchors = parseBoundaryLines(parentMd);
  if (!parentAnchors.length) return;

  const parentHeader = parentMd.split(/\r?\n/, 1)[0];
  const fallbackHeader = /^<!-- repo: [\w-]+ -->$/.test(parentHeader) ? parentHeader : '<!-- repo: none -->';
  const childWriteFile = sessionWriteFile(paths, cid);
  const locked = withFileLock(childWriteFile, () => {
    const childReadFile = sessionReadFile(paths, cid);
    const before = childReadFile && fs.existsSync(childReadFile) ? fs.readFileSync(childReadFile, 'utf8') : `${fallbackHeader}\n`;
    const merged = upsertBoundaryMarkdown(before, parentAnchors);
    if (merged !== before) writeAtomicText(childWriteFile, merged);
  });
  if (!locked.ok) throw new Error(locked.error || 'file_locked');
  state.inheritedFromCid = parentCid;
}

function readBranch(gitDir) {
  if (!gitDir) return '';
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    return /^ref:\s*refs\/heads\/([A-Za-z0-9._/-]{1,48})$/.exec(head)?.[1] || '';
  } catch { return ''; }
}

export function appendSessionAnchor(paths, cid, rawCwd, {
  kind, text, anchorId, when, allow, deny, subjects, replaces, proposedScope, source, isSubagent, now = Date.now(),
}) {
  if (!getSafeCid(cid) || !priority.includes(kind)) return false;
  const { repoHash, mainRoot, topLevel, gitDir } = computeCanonicalRepoIdentity(rawCwd);
  const branch = readBranch(gitDir);
  const rel = mainRoot ? path.relative(topLevel || mainRoot, resolveExistingPrefixRealpath(rawCwd))
    .replace(/\\/g, '/').replace(/[^A-Za-z0-9._/-]/g, '_').slice(0, 80) : '';
  const writeFile = sessionWriteFile(paths, cid);
  const locked = withFileLock(writeFile, () => {
    const readFile = sessionReadFile(paths, cid);
    const before = readFile ? fs.readFileSync(readFile, 'utf8') : `<!-- repo: ${repoHash} -->\n`;
    const previous = parseBoundaryLines(before).filter(row => row.id === anchorId);
    if (previous.some(row => row.status === 'active') && !previous.some(row => row.status === 'revoked')) return;
    const record = {
      id: anchorId, kind, text: singleLine(text), when: singleLine(when), allow: singleLine(allow), deny: singleLine(deny),
      subjects, replaces, proposedScope, source, repoHash, branch, rel, subagent: isSubagent, ts: now,
      rev: Math.max(0, ...previous.map(row => row.rev)) + 1,
    };
    writeAtomicText(writeFile, upsertBoundaryMarkdown(before, [record]));
  });
  if (!locked.ok) return false;
  if (repoHash !== 'none' && mainRoot) {
    const rootsFile = path.join(paths.anchorsDataDir || paths.pluginDataDir, 'repo-roots.json');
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
  return true;
}

export function revokeSessionAnchor(paths, cid, { kind, text, anchorId, when }) {
  if (!getSafeCid(cid)) return false;
  const writeFile = sessionWriteFile(paths, cid);
  if (!writeFile) return false;
  const clean = displayText({ text: singleLine(text), when: singleLine(when).replaceAll(']', '］') }).replaceAll('<!--', '&lt;!--');
  const locked = withFileLock(writeFile, () => {
    const readFile = sessionReadFile(paths, cid);
    if (!readFile) return false;
    const before = fs.readFileSync(readFile, 'utf8');
    const active = parseSessionAnchorLines(before);
    const target = active.find(row => row.id === anchorId) || active.find(row =>
      row.kind === kind && (displayText(row) === clean || (!when && row.text === clean)));
    if (!target) return false;
    writeAtomicText(writeFile, upsertBoundaryMarkdown(before, [{
      ...target, text: '[revoked]', when: '', allow: '', deny: '', subjects: [], rev: target.rev + 1, status: 'revoked',
    }]));
    return true;
  });
  return locked.ok ? locked.value : false;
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
    const result = await requestHistory('brief', { conversationId: cid, postCompact: true }, {
      workspaceRoot, stateDir: paths.stateDir, timeoutMs: 550,
    });
    if (result.ok && typeof result.brief === 'string' && result.brief.trim()) return result.brief;
  } catch { /* The current local transcript remains available without the daemon. */ }
  try {
    return readLocalHistoryBrief({
      conversationId: cid, workspaceRoot, brainDir: paths.brainDir, transcriptPath: payload.transcriptPath,
      omitCurrentPrompt: true, maxChars: 300,
    });
  } catch { return ''; }
}

function memoryPointer(root) {
  if (!root || !fs.existsSync(path.join(root, '.agents/memory/MEMORY.md'))) return '';
  for (const name of ['AGENTS.md', '.agents/rules/local-memory-index.md']) {
    const file = path.join(root, name);
    if (fs.existsSync(file) && /memory\.md/i.test(fs.readFileSync(file, 'utf8'))) return '';
  }
  const file = path.join(root, '.agents/memory/MEMORY.md');
  return 'Project memory: ' + (file.length <= 330 ? file : '.agents/memory/MEMORY.md');
}

export function evaluatePostCompactionReanchor(cid, payload, paths, state, now = Date.now()) {
  const result = { dirty: false, checkpointAdvanced: false };
  if (!getSafeCid(cid)) return result;
  const stats = transcriptStats(cid, payload, paths);
  const prevStep = Number(state.lastReanchoredCheckpointStep ?? -1);
  const prevOffset = Number(state.lastReanchoredCheckpointOffset ?? -1);
  const prevSig = String(state.lastReanchoredCheckpointSig || '');
  const advancedByStep = stats.latestHasIndex && stats.latest >= 0 && prevStep < stats.latest;
  const advancedByFallback = !stats.latestHasIndex && stats.checkpoints > 0 &&
    (stats.latestOffset > prevOffset || (stats.latestSig && stats.latestSig !== prevSig));
  const advanced = advancedByStep || advancedByFallback;
  if (!advanced && !state.pendingRecovery && (state.observedCheckpoint ?? prevStep) < 0) return result;
  if (advanced) {
    state.observedCheckpoint = stats.latest;
    if (stats.latestHasIndex) state.lastReanchoredCheckpointStep = stats.latest;
    state.lastReanchoredCheckpointOffset = stats.latestOffset;
    state.lastReanchoredCheckpointSig = stats.latestSig;
  }
  const transcriptPath = transcriptFile(cid, payload, paths);
  const { repoHash, mainRoot } = computeCanonicalRepoIdentity(payload.cwd);
  let active, globals, pointer;
  try {
    const file = sessionReadFile(paths, cid);
    active = file ? parseSessionAnchorLines(fs.readFileSync(file, 'utf8')) : [];
    pointer = memoryPointer(mainRoot);
    const globalFile = path.join(paths.stateDir, 'global-boundaries.md');
    const context = [payload.cwd, payload.prompt, payload.userInput, ...active.flatMap(r => [r.text, r.allow, r.deny, ...r.subjects])].join(' ');
    globals = matchGlobalBoundaries(fs.existsSync(globalFile)
      ? parseBoundaryLines(fs.readFileSync(globalFile, 'utf8')) : [], context);
  } catch {
    state.pendingRecovery = true;
    state.lastReanchorStatus = 'read_error';
    state.lastReanchorAt = now;
    state.lastReanchorCount = 0;
    return { ...result, dirty: true };
  }
  const header = '[AGY Studio · Compiled Session State]';
  const fixed = [header, pointer, globals.rendered].filter(Boolean).join('\n');
  const snapshot = compileBoundarySnapshot(active, {
    maxChars: 1399 - fixed.length, maxItems: 12 - globals.items.length,
  });
  const sectionA = [fixed, snapshot.rendered].filter(Boolean).join('\n');
  const digest = createHash('sha1').update(repoHash + '\n' + sectionA.replace(/\s+/g, ' ')).digest('hex');
  const count = snapshot.items.length + globals.items.length;
  const revokedAllMidGen = !advanced && !count && Number(state.lastReanchorCount || 0) > 0;
  if (!advanced && !state.pendingRecovery && !revokedAllMidGen && (!count || digest === state.emittedDigest)) {
    if (!count && state.emittedDigest !== digest) {
      state.emittedDigest = digest;
      result.dirty = true;
    }
    return result;
  }
  const effectiveSectionA = revokedAllMidGen
    ? [sectionA, 'All previous session anchors have been revoked (0 active).'].join('\n')
    : sectionA;
  const prompts = countPromptCompleteness(transcriptPath);
  const summary = 'Human prompts: ' + prompts.complete + '/' + prompts.total + ' complete';
  const delta = extractVerifiedBtwDelta({
    cid, brainDir: paths.brainDir, transcriptPath, activeRecords: [...active, ...globals.items],
    maxChars: 590 - summary.length,
  });
  const sectionB = [summary, ...delta.map(row => row.text)].join('\n');
  Object.assign(state, {
    emittedDigest: digest, pendingRecovery: false, lastReanchorAt: now, lastReanchorCount: count,
    lastReanchorStatus: snapshot.budgetFolded || globals.budgetFolded ? 'budget_folded'
      : count || pointer || delta.length ? 'injected' : 'empty',
  });
  result.dirty = true;
  result.checkpointAdvanced = true;
  result.step = messageStep(effectiveSectionA + '\n\n' + sectionB);
  return result;
}
