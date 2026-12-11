import fs from 'node:fs';
import path from 'node:path';
import { GLOBAL_AGENTS_DIR, GLOBAL_SKILLS_DIR, HOME, copyPathRecursiveSync } from '../../env.mjs';
import { createLocalAgent, createLocalSkill, sanitizeSkillFolderName } from '../../overview-skills.mjs';
import {
  isPathInsideDir, normalizePathForCompare, openExternalUrl, pickLocalFilesNative, pickLocalFolderNative,
  resolveLocalProjectDir, revealLocalPath,
} from '../../projects.mjs';
import { getRealPathPreserveCase, normalizeRealPath } from '../../../shared/git-paths.mjs';
import { collectAuthorizedWorktreeRootsAsync, getAuthorizedProjectDirs } from '../../worktrees.mjs';
import { defineRpc } from '../registry.mjs';

function isSamePath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  if (normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform)) return true;
  if (platform === process.platform) {
    return normalizeRealPath(a) === normalizeRealPath(b);
  }
  return false;
}

const SAFE_BRAIN_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;

function isSafeBrainMarkdownArtifact(absTarget, brainDir, platform = process.platform) {
  if (!absTarget || !brainDir) return false;
  const pathMod = platform === 'win32' && process.platform !== 'win32' ? path.win32 : path;
  const resolvedBrain = pathMod.resolve(brainDir);
  const resolvedTarget = pathMod.resolve(absTarget);
  const checkPair = (root, target) => {
    if (!isPathInsideDir(root, target, { platform })) return false;
    const rel = pathMod.relative(root, target);
    const parts = rel.split(/[\\/]+/).filter(Boolean);
    if (parts.length !== 2) return false;
    const [cidSeg, fileSeg] = parts;
    if (!SAFE_BRAIN_CID_RE.test(cidSeg) || cidSeg.startsWith('.')) return false;
    return !fileSeg.startsWith('.') && /\.md$/i.test(fileSeg);
  };
  if (!checkPair(resolvedBrain, resolvedTarget)) return false;
  if (platform === process.platform) {
    return checkPair(getRealPathPreserveCase(resolvedBrain), getRealPathPreserveCase(resolvedTarget));
  }
  return true;
}

export function isRevealPathAuthorized(
  rawTarget,
  { globalAgentsMd = '', allowedRoots = [], brainArtifactsDir = '', platform = process.platform } = {}
) {
  if (!rawTarget) return false;
  const pathMod = platform === 'win32' && process.platform !== 'win32' ? path.win32 : path;
  const absTarget = pathMod.resolve(String(rawTarget));
  if (globalAgentsMd && isSamePath(absTarget, globalAgentsMd, platform)) return true;
  if (brainArtifactsDir && isSafeBrainMarkdownArtifact(absTarget, brainArtifactsDir, platform)) return true;
  return allowedRoots.some((root) => {
    if (!root) return false;
    if (isSamePath(root, absTarget, platform)) return true;
    if (isPathInsideDir(root, absTarget, { platform })) return true;
    if (platform === process.platform) {
      return isPathInsideDir(getRealPathPreserveCase(root), getRealPathPreserveCase(absTarget), { platform });
    }
    return false;
  });
}

async function importLocalSkillNative() {
  const picked = await pickLocalFolderNative();
  if (!picked || !picked.ok || picked.canceled || !picked.folderPath) {
    return { ok: true, canceled: true };
  }
  const srcDir = path.resolve(picked.folderPath);
  const srcSkillMd = path.join(srcDir, 'SKILL.md');
  if (!fs.existsSync(srcSkillMd)) {
    return { ok: false, error: 'missing_skill_md' };
  }
  const baseName = sanitizeSkillFolderName(path.basename(srcDir));
  if (!baseName) return { ok: false, error: 'invalid_skill_name' };
  fs.mkdirSync(GLOBAL_SKILLS_DIR, { recursive: true });
  let destName = baseName;
  let destDir = path.join(GLOBAL_SKILLS_DIR, destName);
  let idx = 1;
  while (fs.existsSync(destDir)) {
    if (isSamePath(destDir, srcDir)) {
      return { ok: true, canceled: false, alreadyInstalled: true, folderName: destName, dirPath: destDir };
    }
    destName = `${baseName}-${idx++}`;
    destDir = path.join(GLOBAL_SKILLS_DIR, destName);
  }
  if (!isPathInsideDir(GLOBAL_SKILLS_DIR, destDir)) return { ok: false, error: 'invalid_skill_path' };
  copyPathRecursiveSync(srcDir, destDir);
  return { ok: true, canceled: false, folderName: destName, dirPath: destDir, skillMdPath: path.join(destDir, 'SKILL.md') };
}

async function importLocalAgentNative() {
  const picked = await pickLocalFilesNative();
  if (!picked || !picked.ok || picked.canceled || !Array.isArray(picked.paths) || picked.paths.length === 0) {
    return { ok: true, canceled: true };
  }
  const mdFiles = picked.paths.filter((p) => /\.md$/i.test(p) && fs.existsSync(p));
  if (!mdFiles.length) return { ok: false, error: 'missing_md_file' };
  fs.mkdirSync(GLOBAL_AGENTS_DIR, { recursive: true });
  const imported = [];
  for (const src of mdFiles) {
    const absSrc = path.resolve(src);
    const stem = sanitizeSkillFolderName(path.basename(absSrc, path.extname(absSrc)));
    if (!stem) continue;
    let destName = stem;
    let destPath = path.join(GLOBAL_AGENTS_DIR, `${destName}.md`);
    let idx = 1;
    while (fs.existsSync(destPath)) {
      if (isSamePath(destPath, absSrc)) break;
      destName = `${stem}-${idx++}`;
      destPath = path.join(GLOBAL_AGENTS_DIR, `${destName}.md`);
    }
    if (!isPathInsideDir(GLOBAL_AGENTS_DIR, destPath)) continue;
    if (!isSamePath(destPath, absSrc)) fs.copyFileSync(absSrc, destPath);
    imported.push({ name: destName, filePath: destPath });
  }
  if (!imported.length) return { ok: false, error: 'invalid_agent_name' };
  return { ok: true, canceled: false, imported, dirPath: GLOBAL_AGENTS_DIR };
}

function getSafePluginDocRoots(configDir = path.join(HOME, '.gemini', 'config')) {
  const pluginsRoot = path.join(configDir, 'plugins');
  const roots = [];
  let entries = [];
  try {
    entries = fs.readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    return roots;
  }
  for (const ent of entries) {
    if ((!ent.isDirectory() && !ent.isSymbolicLink()) || ent.name.startsWith('.')) continue;
    for (const sub of ['skills', 'rules', 'agents']) {
      roots.push(path.join(pluginsRoot, ent.name, sub));
    }
  }
  return roots;
}

async function revealFile(payload) {
  const rawTarget = typeof payload.targetPath === 'string' ? payload.targetPath.trim() : '';
  if (!rawTarget) return { ok: false, error: 'missing_path' };
  const absTarget = path.resolve(rawTarget);
  const explicitProj = resolveLocalProjectDir(payload.dirPath);
  const globalAgentsMd = path.join(HOME, '.gemini', 'AGENTS.md');
  const builtinRootDir = path.join(HOME, '.gemini', 'antigravity', 'builtin');
  const brainArtifactsDir = path.join(HOME, '.gemini', 'antigravity', 'brain');
  const authorizedWorktrees = await collectAuthorizedWorktreeRootsAsync(explicitProj);
  const allowedRoots = [
    ...getAuthorizedProjectDirs(),
    ...authorizedWorktrees,
    GLOBAL_SKILLS_DIR,
    GLOBAL_AGENTS_DIR,
    builtinRootDir,
    ...getSafePluginDocRoots(),
  ];
  const authorized = isRevealPathAuthorized(absTarget, { globalAgentsMd, allowedRoots, brainArtifactsDir });
  if (!authorized) return { ok: false, error: 'path_outside_project' };
  return revealLocalPath(absTarget, { openFolderContents: Boolean(payload.openFolder) });
}

function openFolder(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return revealLocalPath(dir, { openFolderContents: true });
}

defineRpc('host.url.open', { handler: ({ url }) => openExternalUrl(url) });
defineRpc('host.files.pick', { handler: () => pickLocalFilesNative() });
defineRpc('host.folder.pick', { handler: () => pickLocalFolderNative() });
defineRpc('host.file.reveal', { handler: revealFile });
defineRpc('host.skills.open', { handler: () => openFolder(GLOBAL_SKILLS_DIR) });
defineRpc('host.skill.create', { handler: (payload) => createLocalSkill(payload) });
defineRpc('host.skill.import', { handler: importLocalSkillNative });
defineRpc('host.agents.open', { handler: () => openFolder(GLOBAL_AGENTS_DIR) });
defineRpc('host.agent.create', { handler: (payload) => createLocalAgent(payload) });
defineRpc('host.agent.import', { handler: importLocalAgentNative });
