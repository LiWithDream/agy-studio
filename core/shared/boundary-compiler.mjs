import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJsonl } from './fs-atomic.mjs';
import { getSafeCid } from './cid.mjs';
import { redactSensitiveText } from './redact.mjs';

export const ACTIVE_ANCHOR_STATE_NAMES = Object.freeze([
  'anchors-data', 'global-boundaries.md', 'handoff-nonces.json', 'anchor-decisions.jsonl', 'memory-journal.jsonl',
]);
export const ANCHOR_KIND_PRIORITY = Object.freeze(['boundary', 'veto', 'quant', 'dead_end']);
const digest = value => createHash('sha1').update(value).digest('hex');
const clean = value => String(value ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
  .replaceAll('<!--', '&lt;!--').replace(/\|\|(?=\s*(?:allow|deny):)/g, '&#124;|');
const key = row => row.id || row.anchorId || 'anc:' + digest(JSON.stringify([
  row.kind, row.when, row.text, row.allow, row.deny,
])).slice(0, 12);

export function parseBoundaryLines(markdown) {
  const repo = /^<!--\s*repo:\s*([\w-]+)\s*-->/m.exec(markdown)?.[1] || 'none';
  const records = [];
  for (const line of markdown.split(/\r?\n/)) {
    const bullet = /^\s*[-*]\s*\*{0,2}\[(boundary|veto|user_veto|dead_end|verified_dead_end|quant|quant_anchor)\]\*{0,2}\s*:?\s*(.+)$/i.exec(line);
    if (!bullet) continue;
    const kind = bullet[1].toLowerCase().replace(/^(user_|verified_)|_anchor$/g, '');
    const meta = /<!--\s*([^<>]*)-->\s*$/.exec(bullet[2]);
    const fields = Object.fromEntries(Array.from((meta?.[1] || '').matchAll(/(\w+):(\S+)/g), m => [m[1], m[2]]));
    const body = bullet[2].slice(0, meta?.index).trim();
    const when = /^\[when:\s*([^\]]+)\]\s+/.exec(body);
    const [text, ...parts] = body.slice(when?.[0].length || 0).split(/\s+\|\|\s+(allow|deny):\s*/);
    const pair = { allow: '', deny: '' };
    for (let i = 0; i < parts.length; i += 2) pair[parts[i]] = parts[i + 1].trim();
    const cleanText = text.trim();
    const cleanWhen = when?.[1].trim() || '';
    const derivedId = fields.id || 'anc:' + digest(JSON.stringify([kind, cleanWhen, cleanText, pair.allow, pair.deny])).slice(0, 12);
    records.push({
      kind, text: cleanText, when: cleanWhen, ...pair, id: derivedId, anchorId: derivedId,
      rev: /^[1-9]\d*$/.test(fields.rev) && Number.isSafeInteger(+fields.rev) ? +fields.rev : 1,
      status: fields.status === 'revoked' ? 'revoked' : 'active',
      subjects: (fields.subjects || '').split(',').filter(Boolean), replaces: fields.replaces || '',
      source: fields.source || '', proposedScope: fields.proposed || 'session',
      missingAllowBoundary: kind === 'veto' && !pair.allow, ts: Number(fields.ts) || 0,
      repoHash: fields.repo || repo, scope: fields.scope || 'session', branch: fields.branch || '',
      rel: fields.rel || '', subagent: fields.subagent === '1',
    });
  }
  return records;
}

export function boundaryBody(row) {
  const when = row.when ? '[when: ' + clean(row.when).replaceAll(']', '］') + '] ' : '';
  return when + clean(row.text) + (row.allow ? ' || allow: ' + clean(row.allow) : '') +
    (row.deny ? ' || deny: ' + clean(row.deny) : '');
}

export function formatBoundaryLine(row) {
  const fields = {
    id: key(row), rev: row.rev || 1, status: row.status || 'active', subjects: row.subjects?.join(','),
    replaces: row.replaces, source: row.source, proposed: row.proposedScope, ts: row.ts ?? 0,
    repo: row.repoHash || row.repo, scope: row.scope || 'session', branch: row.branch,
    rel: row.rel, subagent: row.subagent && '1',
  };
  const meta = Object.entries(fields).filter(([, v]) => v || v === 0)
    .map(([k, v]) => k + ':' + String(v).replace(/[\s<>]/g, '_')).join(' ');
  return '- [' + row.kind + '] ' + boundaryBody(row) + ' <!-- ' + meta + ' -->';
}

export function mergeBoundaryRecords(baseRecords, incomingRecords) {
  const map = new Map();
  for (const row of [...baseRecords, ...incomingRecords]) {
    const id = key(row), old = map.get(id);
    if (!old || (row.rev || 1) > (old.rev || 1) ||
        ((row.rev || 1) === (old.rev || 1) && row.status === 'revoked' && old.status !== 'revoked')) map.set(id, row);
  }
  return [...map.values()];
}

export function activeBoundaryRecords(records) {
  const merged = mergeBoundaryRecords(records, []);
  const hidden = new Set(merged.map(r => r.replaces).filter(Boolean));
  return merged.filter(r => r.status !== 'revoked' && !hidden.has(key(r)));
}

// Preserve comments and surrounding prose during recovery, inheritance and revocation.
export function upsertBoundaryMarkdown(before, incoming) {
  const current = parseBoundaryLines(before);
  const changes = new Map(mergeBoundaryRecords(current, incoming)
    .filter(row => !current.includes(row)).map(row => [key(row), row]));
  if (!changes.size) return before;
  const lines = before.split(/\r?\n/).filter(line => {
    const row = parseBoundaryLines(line)[0];
    return !row || !changes.has(key(row));
  });
  const head = lines.join('\n').trimEnd();
  return (head ? head + '\n' : '') + [...changes.values()].map(formatBoundaryLine).join('\n') + '\n';
}

export function compileBoundarySnapshot(records, { maxChars = 1400, maxItems = 12 } = {}) {
  const rank = r => ANCHOR_KIND_PRIORITY.indexOf(r.kind);
  const active = activeBoundaryRecords(records).sort((a, b) => rank(a) - rank(b));
  const items = [];
  let rendered = '';
  for (const row of active) {
    if (items.length >= maxItems) break;
    const line = (rendered ? '\n' : '') + '- [' + row.kind + '] ' + boundaryBody(row);
    if (rendered.length + line.length > maxChars) continue;
    items.push(row);
    rendered += line;
  }
  return { items, rendered, budgetFolded: items.length < active.length,
    digest: digest(rendered.replace(/\s+/g, ' ').trim()) };
}

export function matchGlobalBoundaries(records, contextText, { maxChars = 400 } = {}) {
  const context = String(contextText).toLowerCase();
  return compileBoundarySnapshot(activeBoundaryRecords(records).filter(row =>
    row.subjects?.some(token => token && context.includes(token.toLowerCase()))), { maxChars });
}

const human = row => row?.type === 'USER_INPUT' && (!row.source || ['USER', 'USER_EXPLICIT'].includes(row.source));
export function countPromptCompleteness(transcriptPath) {
  const prompts = readJsonl(transcriptPath).filter(human);
  return { total: prompts.length, complete: prompts.filter(row => typeof row.content === 'string' && row.content.trim()).length };
}

export function extractVerifiedBtwDelta({ cid, brainDir, transcriptPath, activeRecords = [], maxChars = 600 }) {
  if (!getSafeCid(cid) || !brainDir) return [];
  const seen = new Set(activeRecords.map(row => row.source));
  const senders = new Set();
  for (const row of readJsonl(transcriptPath)) {
    if (row?.type !== 'SYSTEM_MESSAGE') continue;
    const sender = /\bsender=([0-9a-f-]{8,64})(?:\s|$)/.exec(row.content)?.[1];
    if (sender && sender !== cid) senders.add(sender);
  }
  const candidates = [];
  for (const sender of senders) {
    if (fs.existsSync(path.join(brainDir, cid, '.system_generated', 'subagents', sender + '.json'))) continue;
    const logs = path.join(brainDir, sender, '.system_generated', 'logs');
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      for (const row of readJsonl(path.join(logs, name))) {
        if (!human(row) || !Number.isInteger(row.step_index) || typeof row.content !== 'string' || !row.content.trim()) continue;
        const step = row.step_index, source = sender + '#' + step;
        if (seen.has(source)) continue;
        seen.add(source);
        const safe = redactSensitiveText(row.content).replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
        if (!safe) continue;
        const text = safe.length <= 260 ? safe :
          '[Uncompiled /btw human input: history_read("' + sender + '", step=' + step + ')]';
        candidates.push({ sender, step, source, text });
      }
    }
  }
  const items = [];
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const item = candidates[i];
    if (item.text.length > maxChars) continue;
    items.unshift(item);
    maxChars -= item.text.length + 1;
  }
  return items;
}
