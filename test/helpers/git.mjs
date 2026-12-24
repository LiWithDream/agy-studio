import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTempDir } from './tmp.mjs';

let templateRoot = null;
let templateSeq = 0;
const baseTemplateByBranch = new Map();
const committedTemplateByKey = new Map();

function ensureTemplateRoot() {
  if (templateRoot && fs.existsSync(templateRoot)) return templateRoot;
  templateRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-tpl-')));
  process.once('exit', () => {
    try { fs.rmSync(templateRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  });
  return templateRoot;
}

function getBaseTemplate(branch) {
  const existing = baseTemplateByBranch.get(branch);
  if (existing && fs.existsSync(existing)) return existing;
  const tplDir = path.join(ensureTemplateRoot(), `base-${++templateSeq}`);
  fs.mkdirSync(tplDir, { recursive: true });
  git(tplDir, ['init', '-b', branch]);
  git(tplDir, ['config', 'user.name', 'Fixture']);
  git(tplDir, ['config', 'user.email', 'fixture@example.invalid']);
  git(tplDir, ['config', 'core.autocrlf', 'false']);
  baseTemplateByBranch.set(branch, tplDir);
  return tplDir;
}

function validateFixtureFiles(files) {
  for (const name of Object.keys(files)) {
    if (!name || path.isAbsolute(name) || name.includes(':') || name.split(/[\\/]/).some(p => /^(\.\.|\.git)$/i.test(p))) {
      throw new Error(`Invalid fixture path: ${name}`);
    }
  }
}

function writeFixtureFiles(dir, files) {
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
}

function committedCacheKey(branch, files, initialCommit) {
  if (!initialCommit) return null;
  const entries = Object.entries(files);
  if (entries.length > 10) return null;
  let totalBytes = 0;
  const parts = [];
  for (const [k, v] of entries) {
    if (typeof v !== 'string' && !Buffer.isBuffer(v)) return null;
    totalBytes += v.length;
    if (totalBytes > 32768) return null;
    parts.push([k, Buffer.isBuffer(v) ? `b64:${v.toString('base64')}` : v]);
  }
  return JSON.stringify([branch, typeof initialCommit === 'string' ? initialCommit : 'init', parts]);
}

export function makeTmpDir(t, prefix = 'agy-test-') {
  if (!t?.after || !prefix || /[\\/:]/.test(prefix)) throw new TypeError('Expected a test context and directory prefix');
  return makeTempDir(prefix, t);
}

/** Keep inherited worktree, index, hook and credential settings out of fixtures. */
export function git(cwd, args, { env = {}, input } = {}) {
  const inherited = Object.entries(process.env).filter(([key]) => !/^(GIT_|SSH_ASKPASS)/i.test(key));
  return execFileSync('git', args, {
    cwd, input, encoding: 'utf8', windowsHide: true,
    stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    env: {
      ...Object.fromEntries(inherited), ...env,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '',
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
      GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':', GIT_MERGE_AUTOEDIT: 'no',
    },
  }).trim();
}

function initRepo(dir, { files = { 'README.md': '# Fixture\n' }, initialCommit = true, branch = 'main' }) {
  validateFixtureFiles(files);
  const key = committedCacheKey(branch, files, initialCommit);
  if (key) {
    let cached = committedTemplateByKey.get(key);
    if (!cached || !fs.existsSync(cached)) {
      cached = path.join(ensureTemplateRoot(), `committed-${++templateSeq}`);
      fs.cpSync(getBaseTemplate(branch), cached, { recursive: true, force: true });
      writeFixtureFiles(cached, files);
      git(cached, ['add', '--all']);
      git(cached, ['commit', '--allow-empty', '-m', typeof initialCommit === 'string' ? initialCommit : 'init']);
      committedTemplateByKey.set(key, cached);
    }
    fs.cpSync(cached, dir, { recursive: true, force: true });
    return dir;
  }
  fs.cpSync(getBaseTemplate(branch), dir, { recursive: true, force: true });
  writeFixtureFiles(dir, files);
  if (initialCommit) {
    git(dir, ['add', '--all']);
    git(dir, ['commit', '--allow-empty', '-m', typeof initialCommit === 'string' ? initialCommit : 'init']);
  }
  return dir;
}

export function seedGitRepo(dir, options = {}) {
  return initRepo(dir, options);
}

export function createTmpRepo(t, options = {}) {
  return initRepo(makeTmpDir(t, 'agy-repo-'), options);
}

export function createLinkedWorktreeRepo(t, { branch = 'feat/test', slug = 'repo-wt', files } = {}) {
  if (!slug || /[\\/:]/.test(slug) || slug === '.' || slug === '..') throw new Error('Invalid worktree slug');
  const root = makeTmpDir(t, 'agy-wt-');
  const mainDir = initRepo(path.join(root, 'repo-main'), { files });
  const wtDir = path.join(root, slug);
  git(mainDir, ['worktree', 'add', '-b', branch, wtDir]);
  return { root, mainDir, wtDir: fs.realpathSync.native(wtDir) };
}
