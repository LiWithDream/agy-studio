import fs from 'node:fs';
import {
  MEMORY_ID_RE, memoryBulletId, memoryBulletText, memoryFiles, memoryIndexTopic, pinnedMemoryLine, planMemoryIndex,
} from '../../shared/anchor-paths.mjs';
import { writeAtomicUtf8 } from '../../shared/fs-atomic.mjs';

const RETIRED_CURATION_SUMMARY = Object.freeze({
  repoHash: '', mainRoot: '', threshold: 0, count: 0, ready: false, candidates: [], recentReplacements: [],
});

export function buildCurationPrompt() { return ''; }

export function getAnchorCurationSummary() {
  return { ...RETIRED_CURATION_SUMMARY, candidates: [], recentReplacements: [] };
}

export function listProjectAnchorCandidates() {
  return { ok: false, error: 'curation_retired', ...getAnchorCurationSummary(), curationPrompt: '' };
}

export function dismissAnchorCandidate() {
  return { ok: false, error: 'curation_retired' };
}

export function promoteAnchorCandidate() {
  return { ok: false, error: 'curation_retired' };
}

export function undoMemoryCard(repoRoot, topic, noteId, record) {
  const files = memoryFiles(repoRoot, topic);
  if (!files) return { ok: false, error: 'symlink_target_forbidden' };
  const { card, index, shared } = files;
  if (!fs.existsSync(card)) return { ok: true };
  const raw = fs.readFileSync(card, 'utf8'), eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  let hit = lines.findIndex(line => memoryBulletId(line) === noteId);
  if (hit < 0 && !MEMORY_ID_RE.test(noteId) && record.text) {
    hit = lines.findLastIndex(line => line.includes(String(record.text).trim()));
  }
  if (hit >= 0 && pinnedMemoryLine(lines[hit])) return { ok: false, error: 'replace_target_protected' };
  if (record.replacedLine) {
    if (hit >= 0) lines[hit] = record.replacedLine;
    else if (!raw) lines[0] = record.replacedLine;
    else if (!lines.includes(record.replacedLine)) lines.splice(lines.length - Number(raw.endsWith('\n')), 0, record.replacedLine);
  } else if (hit >= 0) lines.splice(hit, 1);
  else return { ok: true };

  const next = lines.join(eol);
  const previous = shared ? next : fs.existsSync(index) ? fs.readFileSync(index, 'utf8') : '';
  const body = shared ? lines.filter(line => !memoryIndexTopic(line)) : lines;
  const hasBody = body.some(line => line.trim() && !/^\s*(#|<!--.*-->\s*$)/.test(line));
  if (!hasBody) {
    if (!shared) fs.rmSync(card, { force: true });
    if (previous || shared) writeAtomicUtf8(index, previous.split(/\r?\n/).filter(line =>
      memoryIndexTopic(line) !== topic.toLowerCase()).join(previous.includes('\r\n') ? '\r\n' : '\n'));
    return { ok: true };
  }
  const replacement = record.replacedLine || body.find(line => /^- /.test(line));
  const plan = planMemoryIndex(previous, topic, replacement ? memoryBulletText(replacement) : '', record.text);
  if (!plan.ok) return plan;
  if (!shared) writeAtomicUtf8(card, next);
  if (shared || plan.content !== previous) writeAtomicUtf8(index, plan.content);
  return { ok: true };
}
