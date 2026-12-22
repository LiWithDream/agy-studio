import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findGitRootsNoSpawn, isInsideDirPath, normalizeRelCompare, writeAtomicText } from './anchor-paths.mjs';

export const CANONICAL_FILE_EDIT_TOOLS = new Set([
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
]);

export function editTarget(payload) {
  const { name, args = {} } = payload.toolCall || {};
  if (!CANONICAL_FILE_EDIT_TOOLS.has(name)) return null;
  const file = args.Path || args.TargetFile || args.path || args.file_path;
  if (typeof file !== 'string' || !file) return null;
  return path.resolve(args.Cwd || args.cwd || payload.cwd || process.cwd(), file);
}

export function resolveGlobalGeminiDir(opts = {}) {
  if (typeof opts?.geminiDir === 'string' && opts.geminiDir.trim()) return path.resolve(opts.geminiDir);
  if (typeof opts?.homeDir === 'string' && opts.homeDir.trim()) return path.join(path.resolve(opts.homeDir), '.gemini');
  return path.join(os.homedir(), '.gemini');
}

const GLOBAL_EXCLUDED_RE = /^(?:antigravity|studio-state)(?:\/|$)/i;
const GLOBAL_RULE_DOC_RE = /^(?:(?:config\/)?(?:AGENTS|GEMINI)\.md|(?:\.agents\/rules|config\/rules|config\/plugins\/[^/]+\/rules)\/.+\.md)$/i;

function matchesGlobalRuleRel(rel) {
  return Boolean(rel) && !GLOBAL_EXCLUDED_RE.test(rel) && GLOBAL_RULE_DOC_RE.test(rel);
}

export function isGlobalProtectedRuleDocPath(absPath, geminiDir = resolveGlobalGeminiDir()) {
  if (typeof absPath !== 'string' || !absPath || typeof geminiDir !== 'string' || !geminiDir) return false;
  const rawRel = path.relative(path.resolve(geminiDir), path.resolve(absPath));
  if (rawRel && rawRel !== '..' && !rawRel.startsWith('..' + path.sep) && !path.isAbsolute(rawRel)) {
    if (matchesGlobalRuleRel(rawRel.replace(/\\/g, '/'))) return true;
  }
  if (isInsideDirPath(absPath, geminiDir)) {
    const realRel = normalizeRelCompare(absPath, geminiDir).replace(/\\/g, '/');
    if (matchesGlobalRuleRel(realRel)) return true;
  }
  return false;
}

export function isProtectedRuleDocPath(absPath) {
  const file = path.posix.normalize(absPath.replace(/\\/g, '/'));
  return /(?:^|\/)(?:AGENTS|GEMINI)\.md$/i.test(file) || /\/\.agents\/rules\/.+\.md$/i.test(file);
}

export function computePostEditContent(existingText, toolName, args = {}) {
  if (typeof existingText !== 'string' || !CANONICAL_FILE_EDIT_TOOLS.has(toolName)) return null;
  if (toolName === 'write_file' || toolName === 'write_to_file') {
    const content = args.Content ?? args.CodeContent;
    return typeof content === 'string' ? (args.Append === true ? existingText + content : content) : null;
  }
  const edits = toolName === 'multi_replace_file_content' ? args.ReplacementChunks : args.Edits ?? [args];
  if (!Array.isArray(edits) || !edits.length) return null;
  let text = existingText;
  for (const edit of edits) {
    const target = edit?.Target ?? edit?.TargetContent;
    const replacement = edit?.Replacement ?? edit?.ReplacementContent;
    if (typeof target !== 'string' || !target || typeof replacement !== 'string' || !text.includes(target)) return null;
    text = edit.AllowMultiple || args.AllowMultiple
      ? text.split(target).join(replacement) : text.replace(target, () => replacement);
  }
  return text;
}

function ruleFiles(root, allowedRoot = root) {
  const dir = path.join(root, '.agents', 'rules');
  if (!isInsideDirPath(dir, root) && !isInsideDirPath(dir, allowedRoot)) return [];
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.md$/i.test(entry.name))
      .map(entry => path.join(dir, entry.name));
  } catch { return []; }
}

function readDoc(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function snapshot(paths, file, text, now) {
  const dir = path.join(paths.stateDir, 'rule-snapshots'), prefix = path.basename(file) + '-';
  writeAtomicText(path.join(dir, prefix + now + '.md'), text, { mode: 0o600 });
  const backups = fs.readdirSync(dir).filter(name =>
    name.startsWith(prefix) && /^\d+\.md$/.test(name.slice(prefix.length))
  ).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const name of backups.slice(10)) fs.unlinkSync(path.join(dir, name));
}

const whyPin = /<!--\s*why:\s*(.+?)\s*-->/i;
const core = text => text.replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*(?:[-+#>]|\d+\.)\s+/gm, '')
  .replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

function missingRule(before, after, root, target, mainRoot = root) {
  const retained = new Set(after.split(/\r?\n/));
  const removed = before.split(/\r?\n/).filter(line => !retained.has(line) && whyPin.test(line));
  if (!removed.length) return;
  const siblings = [];
  const seen = new Set();
  for (const base of new Set([root, mainRoot])) {
    const docs = [path.join(base, 'AGENTS.md'), path.join(base, 'GEMINI.md'), ...ruleFiles(base, mainRoot)];
    for (const file of docs) {
      const rel = path.relative(base, file);
      if (seen.has(rel) || normalizeRelCompare(path.join(root, rel), target) === '') continue;
      if (!fs.existsSync(file)) continue;
      seen.add(rel);
      if (isInsideDirPath(file, base) || isInsideDirPath(file, mainRoot)) siblings.push(file);
    }
  }
  const tree = [
    after,
    ...siblings.map(readDoc),
  ].join('\n');
  const normalized = core(tree), tags = new Set(tree.replace(/<!--|-->/g, ' ').split(/[\s,]+/));
  for (const line of removed) {
    const why = whyPin.exec(line)?.[1]?.trim(), clause = core(line);
    if (clause && (!why || clause.length >= 24) && normalized.includes(clause)) continue;
    if (why) {
      const tokens = why.split(/[\s,]+/);
      const cid = tokens.find(token => /^cid:\S+$/i.test(token));
      const tag = tokens.at(-1);
      if ((cid && tags.has(cid)) || (!/^\d{4}-\d\d-\d\d$/.test(tag) && tags.has(tag))) continue;
    }
    return (why || line.trim()).slice(0, 200);
  }
}

export function evaluateRuleWhyPinGuard(payload, paths, opts = {}) {
  const allow = { decision: 'allow' }, file = editTarget(payload);
  if (!file) return allow;
  const { name, args } = payload.toolCall;
  if (isGlobalProtectedRuleDocPath(file, resolveGlobalGeminiDir(opts))) {
    const before = readDoc(file);
    const after = before !== null ? computePostEditContent(before, name, args) : null;
    if (before !== null && after === before) return allow;
    if (before !== null) {
      try { snapshot(paths, file, before, opts.now ?? Date.now()); } catch { /* Best-effort local history. */ }
    }
    return {
      decision: 'force_ask',
      reason: `[AGY Studio Global Rule Guard] Modifying global rule '${path.basename(file)}' under ~/.gemini affects all workspaces. Review the diff and approve to apply.`,
    };
  }
  if (!isProtectedRuleDocPath(file)) return allow;
  const before = readDoc(file);
  if (before === null) return allow;
  const after = computePostEditContent(before, name, args);
  const roots = findGitRootsNoSpawn(path.dirname(file));
  const root = roots?.topLevel || roots?.mainRoot || path.dirname(file);
  const mainRoot = roots?.mainRoot || root;
  if (after !== null && !/retire:\s*\S+/i.test(after + '\n' + JSON.stringify(args))) {
    const missing = missingRule(before, after, root, file, mainRoot);
    if (missing) return {
      decision: 'force_ask',
      reason: `[AGY Studio Why-Pin Guard] Deleting Why-Pin rule from '${path.basename(file)}' (${missing}). Move it to .agents/rules/*.md, keep the <!-- why: ... --> pin, or add <!-- retire: reason -->.`,
    };
  }
  if (!roots) {
    try { snapshot(paths, file, before, opts.now ?? Date.now()); } catch { /* Best-effort local history. */ }
  }
  return allow;
}
