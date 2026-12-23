import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSafeCid, sha1Short as hashShort } from './cid.mjs';
import { readJsonl, readJsonSafe, renameWithWinRetry, withFileLock, writeAtomicUtf8, writeJsonAtomic } from './fs-atomic.mjs';
import { resolveExistingPrefixRealpath, isInsideDir as isInsideDirPath, CASE_INSENSITIVE_FS, findGitRootsNoSpawn } from './git-paths.mjs';
import { findMatchingProjectEntry, resolveProjectGates } from './repo-profile.mjs';
import { redactSensitiveText } from './redact.mjs';

export { resolveExistingPrefixRealpath, isInsideDirPath, CASE_INSENSITIVE_FS, getSafeCid, readJsonSafe, redactSensitiveText, renameWithWinRetry };
export { writeAtomicUtf8 as writeAtomicText, writeJsonAtomic as writeAtomicJson };

export const CONSENT_TTL_MS = 30 * 60 * 1000;
export const MAX_NOTES_PER_CARD = 12;
export const MAX_TOPICS_PER_REPO = 15;
export const MAX_INDEX_CHARS = 2500;
export const MEMORY_REJECT_FUSE_LIMIT = 3;
export const ANCHOR_CURATION_THRESHOLD = 5;
export const MEMORY_TOPIC_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
export const MEMORY_ID_RE = /^mem:[0-9a-f]{12}$/;
export const ANCHOR_ID_RE = /^anc:[0-9a-f]{12}$/;
export const ANCHOR_KIND_PRIORITY = Object.freeze(['veto', 'quant', 'dead_end']);
export const COMPLETED_CHECKPOINT_STATUSES = Object.freeze(new Set(['DONE', 'COMPLETED', 'COMPLETE', 'SUCCESS', 3]));

export function isCompletedCheckpointStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.type !== 'CHECKPOINT' && Number(step.step_type) !== 23) return false;
  if (step.status === undefined || step.status === null) {
    return typeof step.content === 'string' && step.content.trim().length > 0;
  }
  return COMPLETED_CHECKPOINT_STATUSES.has(step.status);
}

export function selectPrioritizedAnchors(anchors, { maxItems = 12, maxChars = 2200, prefixLen = 0 } = {}) {
  const valid = (Array.isArray(anchors) ? anchors : []).filter(
    (item) => item && typeof item.kind === 'string' && typeof item.text === 'string' && item.text.trim().length > 0
  );
  if (!valid.length || maxItems <= 0) return [];
  const rankOf = (kind) => {
    const idx = ANCHOR_KIND_PRIORITY.indexOf(kind);
    return idx >= 0 ? idx : ANCHOR_KIND_PRIORITY.length;
  };
  const sorted = [...valid].sort((a, b) => rankOf(a.kind) - rankOf(b.kind));
  const selected = [];
  let used = Math.max(0, Number(prefixLen) || 0);
  for (const item of sorted) {
    if (selected.length >= maxItems) break;
    const bulletLen = `\n- [${item.kind}] ${item.text}`.length;
    if (used + bulletLen > maxChars) continue;
    selected.push(item);
    used += bulletLen;
  }
  if (selected.length === 0 && Number.isFinite(maxChars)) {
    const first = sorted[0];
    const headLen = `\n- [${first.kind}] `.length;
    const avail = maxChars - Math.max(0, Number(prefixLen) || 0) - headLen;
    if (avail >= 24) {
      selected.push({ ...first, text: `${first.text.slice(0, avail - 1).trimEnd()}…` });
    }
  }
  return selected;
}

export function sha1Short(text) {
  return hashShort(text || '', 16);
}

export function computeCanonicalRepoIdentity(rawCwd) {
  const roots = findGitRootsNoSpawn(rawCwd || '');
  if (!roots) return { repoHash: 'none', mainRoot: '', commonDir: '', topLevel: '' };
  const mainRoot = resolveExistingPrefixRealpath(roots.mainRoot);
  const commonDir = resolveExistingPrefixRealpath(roots.commonDir || mainRoot);
  const key = commonDir.replace(/\\/g, '/');
  const repoHash = hashShort(CASE_INSENSITIVE_FS ? key.toLowerCase() : key, 12);
  return { repoHash, mainRoot, commonDir, topLevel: roots.topLevel, gitDir: roots.gitDir };
}

export function parseSessionAnchorLines(markdown) {
  const fileRepo = /^<!--\s*repo:\s*([\w-]+)\s*-->/m.exec(markdown)?.[1] || 'none';
  const anchors = [];
  for (const line of markdown.split(/\r?\n/)) {
    const bullet = /^- \[(veto|dead_end|quant)\]\s+(.+)$/.exec(line);
    if (!bullet) continue;
    const metadata = /<!--\s*((?:id|repo|ts|scope|branch|rel|subagent):[^<>]*)-->\s*$/.exec(bullet[2]);
    const fields = Object.fromEntries(Array.from((metadata?.[1] || '').matchAll(/(\w+):(\S+)/g), m => [m[1], m[2]]));
    const text = bullet[2].slice(0, metadata?.index).trim();
    const when = /^\[when:\s*([^\]]+)\]\s+/.exec(text);
    anchors.push({
      kind: bullet[1], text: text.slice(when?.[0].length || 0).trim(), when: when?.[1].trim() || '',
      anchorId: fields.id || '', ts: Number(fields.ts) || 0,
      repoHash: fields.repo || fileRepo, scope: fields.scope === 'project' ? 'project' : 'session',
      branch: fields.branch || '', rel: fields.rel || '', subagent: fields.subagent === '1',
    });
  }
  return anchors;
}

export function readAnchorDecisions(stateDir, repoHash) {
  const decisions = new Map();
  for (const row of readJsonl(path.join(stateDir, 'anchor-decisions.jsonl'))) {
    if (repoHash && row.repoHash && row.repoHash !== repoHash) continue;
    if (row.anchorId) decisions.set(row.anchorId, row);
  }
  return decisions;
}

export function* undecidedRepoAnchors(paths, repoHash) {
  if (!repoHash || repoHash === 'none') return;
  const decisions = readAnchorDecisions(paths.stateDir, repoHash);
  for (const root of new Set([paths.pluginDataDir, paths.anchorsDataDir])) {
    if (!root) continue;
    const dir = path.join(root, 'sessions');
    let files;
    try { files = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.md')) continue;
      let markdown;
      try { markdown = fs.readFileSync(path.join(dir, file.name), 'utf8'); } catch { continue; }
      for (const item of parseSessionAnchorLines(markdown)) {
        if (item.repoHash !== repoHash || item.subagent || !ANCHOR_ID_RE.test(item.anchorId)) continue;
        if (!decisions.has(item.anchorId)) yield { ...item, cid: file.name.slice(0, -3) };
      }
    }
  }
}

export const normalizeMemoryTextKey = text => hashShort(String(text || '').replace(/\s+/g, ' ').trim().toLowerCase());

function memoryRepoKey(root) {
  if (typeof root !== 'string' || !root) return '';
  const resolved = path.resolve(root);
  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

export function activeMemoryNotes(rows) {
  const replaced = new Set();
  return rows.slice().reverse().filter(row => {
    if (row.undone || row.status === 'undone') return false;
    const root = memoryRepoKey(row.repoRoot || row.mainRoot);
    const hidden = replaced.has(root + ':' + row.noteId);
    if (row.replacedNoteId) replaced.add(root + ':' + row.replacedNoteId);
    return !hidden;
  });
}

export function isDuplicateProjectMemory(paths, mainRoot, topic, text) {
  const root = memoryRepoKey(mainRoot), name = topic.toLowerCase(), key = normalizeMemoryTextKey(text);
  return Boolean(root) && activeMemoryNotes(readJsonl(path.join(paths.stateDir, 'memory-journal.jsonl'))).some(rec =>
    String(rec.topic || '').toLowerCase() === name &&
    memoryRepoKey(rec.repoRoot || rec.mainRoot) === root && normalizeMemoryTextKey(rec.text) === key);
}

export function withMemoryLock(paths, fn) {
  try {
    const lock = withFileLock(path.join(paths.stateDir, 'memory-journal.jsonl'), fn);
    return lock.ok ? lock.value : lock;
  } catch { return { ok: false, error: 'memory_write_failed' }; }
}

export function appendAnchorDecision(paths, entry) {
  fs.appendFileSync(path.join(paths.stateDir, 'anchor-decisions.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
  return { ok: true, ...entry };
}

export function memoryFiles(repoRoot, topic) {
  const agents = path.join(repoRoot, '.agents'), dir = path.join(agents, 'memory');
  const card = path.join(dir, topic + '.md'), index = path.join(dir, 'MEMORY.md');
  for (const file of [agents, dir, card, index]) {
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  }
  const shared = topic.toLowerCase() === 'memory' && (fs.existsSync(card) && fs.existsSync(index)
    ? fs.statSync(card).ino === fs.statSync(index).ino : CASE_INSENSITIVE_FS);
  return { card, index, shared };
}

export const memoryBulletId = line => /^- /.test(line)
  ? /<!--\s*note:(mem:[0-9a-f]{12})(?:\s|-->)/.exec(line)?.[1] : undefined;
export const memoryBulletText = line => line.replace(/^- (?:\[\d{4}-\d\d-\d\d\]\s*)?/, '').split('<!--')[0].trim();
export const pinnedMemoryLine = line => /<!--\s*pin\b/i.test(line);
const readText = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
const appendLine = (raw, line) => raw + (raw && !raw.endsWith('\n') ? '\n' : '') + line + '\n';

export function memoryIndexTopic(line) {
  if (/^\s*#/.test(line) || memoryBulletId(line)) return '';
  return /\]\((?:\.agents\/memory\/|\.\/)?([a-z0-9._-]+)\.md\)/i.exec(line)?.[1].toLowerCase() || '';
}

// Keep hand-written summaries and unrelated rows. Refresh only summaries derived from the old note.
export function planMemoryIndex(raw, topic, text, oldText = '') {
  const lines = raw.split(/\r?\n/);
  const topics = new Set(lines.map(memoryIndexTopic).filter(Boolean));
  if (!topics.has(topic) && topics.size >= MAX_TOPICS_PER_REPO) {
    return { ok: false, error: 'topic_limit_reached', message: [...topics].join(', ') };
  }
  let summary = '', position = -1;
  const kept = lines.filter((line, i) => {
    if (memoryIndexTopic(line) !== topic) return true;
    if (position < 0) position = i;
    const description = line.slice(line.indexOf(')', line.indexOf('](')) + 1).trim().replace(/^[—–-]\s*/, '');
    if (description.length > summary.length) summary = description;
    return false;
  });
  if (summary === oldText.slice(0, 72)) summary = '';
  const link = `- [${topic}](${topic}.md)`;
  const render = description => {
    const row = link + (description ? ' — ' + description : '');
    if (position < 0) return appendLine(raw, row);
    return kept.toSpliced(position, 0, row).join(raw.includes('\r\n') ? '\r\n' : '\n');
  };
  let content = render(summary || text.slice(0, 72));
  if (!summary && content.length > MAX_INDEX_CHARS) {
    const room = MAX_INDEX_CHARS - render('').length - 3;
    content = render(text.slice(0, Math.max(0, room)));
  }
  return content.length > MAX_INDEX_CHARS ? { ok: false, error: 'index_char_limit' } : { ok: true, content };
}

// Both writers hold the journal lock across source validation, planning and the final decision.
export function saveProjectMemory(paths, { repoRoot, repoHash, cid, topic, text, replaces, source, createdAt }) {
  if (typeof topic !== 'string' || !MEMORY_TOPIC_RE.test(topic)) return { ok: false, error: 'invalid_topic' };
  if (typeof text !== 'string' || !text.trim() || text.length > 500) return { ok: false, error: 'invalid_text' };
  if (replaces !== undefined && (typeof replaces !== 'string' || !MEMORY_ID_RE.test(replaces))) {
    return { ok: false, error: 'replace_target_missing' };
  }
  const files = memoryFiles(repoRoot, topic);
  if (!files) return { ok: false, error: 'symlink_target_forbidden' };
  const { card, index, shared } = files;
  const noteId = 'mem:' + hashShort(topic + ':' + redactSensitiveText(text.trim()));
  text = redactSensitiveText(text).replace(/[\r\n\u2028\u2029]+/g, ' ').replaceAll('<!--', '&lt;!--').trim();
  const before = readText(card), previousIndex = readText(index);
  const lines = before.split(/\r?\n/);
  const bullets = lines.filter(line => /^- /.test(line) && !(shared && memoryIndexTopic(line)));
  const replaced = {};
  let position = -1;
  if (replaces) {
    position = lines.findIndex(line => memoryBulletId(line) === replaces);
    if (position < 0) return { ok: false, error: 'replace_target_missing' };
    if (pinnedMemoryLine(lines[position])) return { ok: false, error: 'replace_target_protected' };
    replaced.replacedNoteId = replaces;
    replaced.replacedLine = lines[position];
    replaced.replacedText = memoryBulletText(lines[position]);
  } else if (bullets.length >= MAX_NOTES_PER_CARD) {
    const choices = bullets.filter(line => memoryBulletId(line) && !pinnedMemoryLine(line))
      .slice(0, MAX_NOTES_PER_CARD).map(line => `${memoryBulletId(line)}: ${redactSensitiveText(memoryBulletText(line)).slice(0, 48)}`);
    return { ok: false, error: 'card_full', message: choices.length ? 'replaces: ' + choices.join(' | ') : 'No replaceable notes.' };
  }
  if (isDuplicateProjectMemory(paths, repoRoot, topic, text) || bullets.some(line => memoryBulletId(line) === noteId)) {
    return { ok: false, error: 'duplicate' };
  }
  const date = new Date(createdAt).toISOString().slice(0, 10);
  const bullet = `- [${date}] ${text} <!-- note:${noteId} cid:${cid.slice(0, 8)} -->`;
  if (replaces) lines[position] = bullet;
  const nextCard = replaces ? lines.join(before.includes('\r\n') ? '\r\n' : '\n') : appendLine(before, bullet);
  const plan = planMemoryIndex(shared ? nextCard : previousIndex, topic, text, replaced.replacedText);
  if (!plan.ok) return plan;
  const entry = { repoRoot, repoHash, cid, topic, noteId, text, relPath: `.agents/memory/${topic}.md`,
    createdAt, undone: false, source, ...replaced };
  if (!shared) writeAtomicUtf8(card, nextCard);
  writeAtomicUtf8(index, plan.content);
  fs.appendFileSync(path.join(paths.stateDir, 'memory-journal.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
  if (source) appendAnchorDecision(paths, { anchorId: source, repoHash, mainRoot: repoRoot, decision: 'promoted',
    noteId, topic, cid, ts: createdAt });
  return { ok: true, noteId, topic, ...(source && { anchorId: source, decision: 'promoted' }) };
}

export function resolveAnchorPaths(opts = {}) {
  const hasExplicitAntigravityDir =
    typeof opts.antigravityDir === 'string' && opts.antigravityDir.trim().length > 0;
  const defaultRoot = hasExplicitAntigravityDir
    ? opts.antigravityDir
    : process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  const stateDir =
    opts.stateDir ||
    (hasExplicitAntigravityDir ? '' : process.env.ANTI_CLAUDE_STATE_DIR) ||
    path.join(defaultRoot, 'anti-claude');
  const conversationsDir =
    opts.conversationsDir ||
    (hasExplicitAntigravityDir ? '' : process.env.ANTI_CLAUDE_CONVERSATIONS_DIR) ||
    path.join(defaultRoot, 'conversations');
  const brainDir =
    opts.brainDir ||
    (hasExplicitAntigravityDir ? '' : process.env.ANTI_CLAUDE_BRAIN_DIR) ||
    path.join(defaultRoot, 'brain');
  const inferredRoot = hasExplicitAntigravityDir
    ? opts.antigravityDir
    : process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR ||
      (opts.brainDir
        ? path.dirname(opts.brainDir)
        : opts.conversationsDir
          ? path.dirname(opts.conversationsDir)
          : opts.stateDir
            ? path.dirname(opts.stateDir)
            : process.env.ANTI_CLAUDE_STATE_DIR
              ? path.dirname(process.env.ANTI_CLAUDE_STATE_DIR)
              : defaultRoot);
  const annotationsDir =
    opts.annotationsDir ||
    (hasExplicitAntigravityDir ? '' : process.env.ANTI_CLAUDE_ANNOTATIONS_DIR) ||
    path.join(inferredRoot, 'annotations');
  return {
    antigravityDir: inferredRoot,
    stateDir,
    conversationsDir,
    brainDir,
    annotationsDir,
    prefsFile: opts.studioPrefsFile || path.join(stateDir, 'studio-prefs.json'),
    userConfigFile: opts.userConfigFile || path.join(stateDir, 'user', 'config.json'),
    anchorsDataDir:
      opts.anchorsDataDir ||
      (opts.pluginDataDir && !opts.stateDir ? opts.pluginDataDir : path.join(stateDir, 'anchors-data')),
    pluginDataDir:
      opts.pluginDataDir ||
      (hasExplicitAntigravityDir ? '' : process.env.PLUGIN_DATA) ||
      path.join(stateDir, 'anchors-data'),
  };
}

export function resolveSessionAnchorWritePath(paths, cid) {
  const safeCid = getSafeCid(cid);
  if (!safeCid) return '';
  const root =
    paths?.anchorsDataDir ||
    (paths?.stateDir ? path.join(paths.stateDir, 'anchors-data') : '') ||
    paths?.pluginDataDir ||
    '';
  return root ? path.join(root, 'sessions', `${safeCid}.md`) : '';
}

export function resolveSessionAnchorReadPath(paths, cid) {
  const safeCid = getSafeCid(cid);
  if (!safeCid) return '';
  const candidates = [
    paths?.anchorsDataDir ? path.join(paths.anchorsDataDir, 'sessions', `${safeCid}.md`) : '',
    paths?.stateDir ? path.join(paths.stateDir, 'anchors-data', 'sessions', `${safeCid}.md`) : '',
    paths?.antigravityDir ? path.join(paths.antigravityDir, 'plugin_data', 'maga-anchors', 'sessions', `${safeCid}.md`) : '',
    paths?.pluginDataDir ? path.join(paths.pluginDataDir, 'sessions', `${safeCid}.md`) : '',
    paths?.pluginDataDir ? path.join(paths.pluginDataDir, 'maga-anchors', 'sessions', `${safeCid}.md`) : '',
  ];
  for (const candidate of new Set(candidates.filter(Boolean))) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

export function isDeterministicLocksEnabled(prefsFile) {
  const raw = readJsonSafe(prefsFile, null);
  return raw?.deterministicLocksEnabled !== false;
}

export function isConversationMemoryEnabled(prefsFile) {
  const raw = readJsonSafe(prefsFile, null);
  return raw?.conversationMemoryEnabled !== false;
}

export function isSafeBoundedRegex(pattern) {
  if (typeof pattern !== 'string' || !pattern || pattern.length > 384) return false;
  // Reject nested repeating groups that risk catastrophic backtracking
  if (/\([^)]*[+*][^)]*\)[+*?]/.test(pattern)) return false;
  return true;
}

export function findFastUpwardLocks(startDir) {
  if (!startDir || typeof startDir !== 'string') return null;
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 16; depth += 1) {
    const locksCandidate = path.join(cur, '.agents', 'locks.json');
    if (fs.existsSync(locksCandidate)) {
      const parsed = readJsonSafe(locksCandidate, null);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { locks: parsed, locksRoot: cur };
      }
    }
    const gitEntry = path.join(cur, '.git');
    if (fs.existsSync(gitEntry)) {
      // Linked worktree `.git` is a file pointing to `<commonDir>/worktrees/<slug>`; check mainRoot too!
      try {
        const st = fs.statSync(gitEntry);
        if (st.isFile()) {
          const gitPtr = fs.readFileSync(gitEntry, 'utf8').trim();
          const m = gitPtr.match(/^gitdir:\s*(.+)$/i);
          if (m) {
            const wtGitDir = path.resolve(cur, m[1].trim());
            const commonCandidate = path.resolve(wtGitDir, '..', '..');
            if (path.basename(commonCandidate) === '.git') {
              const mainRoot = path.dirname(commonCandidate);
              const mainLocks = path.join(mainRoot, '.agents', 'locks.json');
              if (fs.existsSync(mainLocks)) {
                const parsed = readJsonSafe(mainLocks, null);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  return { locks: parsed, locksRoot: mainRoot, topLevel: cur, mainRoot };
                }
              }
            }
          }
        }
      } catch {}
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function normalizeLocksSchema(locks) {
  if (!locks || typeof locks !== 'object') {
    return { lockedFiles: [], paramLocks: [], bannedPatterns: [] };
  }
  const lockedFiles = [
    ...(Array.isArray(locks.lockedFiles) ? locks.lockedFiles : []),
    ...(Array.isArray(locks.locked_files) ? locks.locked_files : []),
  ];
  const paramLocks = [
    ...(Array.isArray(locks.paramLocks) ? locks.paramLocks : []),
    ...(Array.isArray(locks.param_locks) ? locks.param_locks : []),
  ];
  const rawBanned = [
    ...(Array.isArray(locks.bannedPatterns) ? locks.bannedPatterns : []),
    ...(Array.isArray(locks.tombstone_rules) ? locks.tombstone_rules : []),
  ];
  const bannedPatterns = rawBanned.map((b) => {
    const scope = typeof b?.scope === 'string' ? b.scope.trim() : '';
    const defaultApplies = scope && /sanitization/i.test(scope) ? ['file'] : ['shell'];
    const appliesTo = Array.isArray(b?.appliesTo)
      ? b.appliesTo.map((x) => String(x || '').toLowerCase())
      : Array.isArray(b?.applies_to)
        ? b.applies_to.map((x) => String(x || '').toLowerCase())
        : defaultApplies;
    const rawExclude = Array.isArray(b?.excludeFiles)
      ? b.excludeFiles
      : Array.isArray(b?.exclude_files)
        ? b.exclude_files
        : [];
    const excludeFiles = rawExclude
      .map((x) => {
        const norm = String(x || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
        return CASE_INSENSITIVE_FS ? norm.toLowerCase() : norm;
      })
      .filter(Boolean);
    return {
      id: b?.id || '',
      scope,
      appliesTo,
      excludeFiles,
      pattern: b?.pattern || '',
      flags: b?.flags || '',
      quote: b?.quote || b?.message || '',
      source: b?.source || b?.provenance || '',
      reopenIf: b?.reopenIf || b?.reopen_if || '',
    };
  });
  return { lockedFiles, paramLocks, bannedPatterns };
}

export function normalizeRelCompare(absTarget, rootDir) {
  const realT = resolveExistingPrefixRealpath(absTarget);
  const realR = resolveExistingPrefixRealpath(rootDir);
  const rel = path.relative(realR, realT).replace(/\\/g, '/');
  return CASE_INSENSITIVE_FS ? rel.toLowerCase() : rel;
}

export function resolveProjectShellLocksMode(startDir, stateDir) {
  if (!startDir || !stateDir) return 'hook';
  const policy = readJsonSafe(path.join(stateDir, 'git-workflow-policy.json'));
  if (!policy?.projects || typeof policy.projects !== 'object') return 'hook';
  const roots = findGitRootsNoSpawn(startDir);
  if (!roots) return 'hook';
  const { entry } = findMatchingProjectEntry(policy.projects, roots);
  if (!entry && isInsideDirPath(roots.mainRoot, path.join(os.homedir(), 'Research'))) return 'launcher';
  return resolveProjectGates(entry).shellLocks;
}

export function matchesShellScope(scope, cmd) {
  const s = String(scope || '').trim().toLowerCase();
  if (!s || s === 'global' || s === 'all' || s === 'cluster' || s === 'shell' || s === 'any') return true;
  const cmdLower = String(cmd || '').toLowerCase();
  const tokens = s.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  if (tokens.length === 0) return true;
  return tokens.some((tok) => cmdLower.includes(tok));
}

export function hasValidLockedFileConsent(state, lockKey, now) {
  const map = state?.approvedLocks && typeof state.approvedLocks === 'object' ? state.approvedLocks : null;
  if (!map) return false;
  const ts = Number(map[lockKey] || 0);
  return ts > 0 && now - ts < CONSENT_TTL_MS;
}

export function loadConvAnchorState(pluginDataDir, cid) {
  if (!cid) return { stateFile: '', state: {} };
  const stateFile = path.join(pluginDataDir, `${cid}.json`);
  const existing = readJsonSafe(stateFile, null);
  return { stateFile, state: existing && typeof existing === 'object' ? { ...existing } : {} };
}
