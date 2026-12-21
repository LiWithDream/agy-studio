import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSafeCid } from './cid.mjs';
import { findGitRootsNoSpawn, isInsideDir, normalizeRealPath, verifyLinkedWorktree } from './git-paths.mjs';

function deny() { throw new Error('forbidden'); }

let containerRoots;
function isContainerRoot(real) {
  if (!containerRoots) {
    const home = os.homedir();
    const gemini = path.join(home, '.gemini');
    containerRoots = new Set([home, path.dirname(home), os.tmpdir(), gemini, path.join(gemini, 'antigravity')]
      .map(normalizeRealPath));
  }
  return containerRoots.has(normalizeRealPath(real));
}

function directory(value, base) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) deny();
  try {
    const input = /^file:/i.test(value) ? fileURLToPath(value) : value;
    if (!base && !path.isAbsolute(input)) deny();
    const absolute = base ? path.resolve(base, input) : input;
    if (base) {
      const rel = path.relative(base, absolute);
      if (path.isAbsolute(rel) || /^\.\.(?:[\\/]|$)/.test(rel)) deny();
    }
    const real = fs.realpathSync.native(absolute);
    if (path.parse(real).root === real || isContainerRoot(real) || !fs.statSync(real).isDirectory()) deny();
    return real;
  } catch { deny(); }
}

// Only a verified *active* linked checkout may also see its main checkout.
// A model-supplied subdirectory must never expand back to the containing repo.
export function historyWorkspace(workspaceRoot, workspace) {
  const bound = directory(workspaceRoot);
  const active = workspace === undefined ? bound : directory(workspace, bound);
  if (!isInsideDir(active, bound)) deny();
  const roots = [active];
  if (normalizeRealPath(active) === normalizeRealPath(bound)) {
    const git = findGitRootsNoSpawn(active);
    if (git?.isLinkedWorktree && normalizeRealPath(git.topLevel) === normalizeRealPath(active)
        && verifyLinkedWorktree(git)) roots.push(directory(git.mainRoot));
  }
  return { active, roots };
}

function sessionRoots(session, cache) {
  try {
    const values = JSON.parse(session.workspace_uris);
    if (!Array.isArray(values) || !values.length) return [];
    return values.map(value => {
      if (!cache.has(value)) cache.set(value, directory(value));
      return cache.get(value);
    });
  } catch { return []; }
}

export function authorizeHistory(sessions, binding, params, op) {
  if (params.scope !== undefined && params.scope !== 'workspace') deny();
  const cache = new Map();
  // Authenticated desktop RPC binds to the host-observed current conversation.
  // IPC callers bind to their trusted launch directory outside the tool arguments.
  let bound = binding.workspaceRoot;
  if (binding.currentCid !== undefined) {
    const current = sessions.find(row => row.cid === binding.currentCid);
    const [first] = sessionRoots(current, cache);
    if (!first || !binding.currentCid || getSafeCid(binding.currentCid) !== binding.currentCid) deny();
    bound = first;
  }
  const scope = historyWorkspace(bound, params.workspace);
  const allowed = new Set();
  const contained = new Map();
  for (const row of sessions) {
    if (!row.cid || getSafeCid(row.cid) !== row.cid) continue;
    const values = sessionRoots(row, cache);
    // Mixed-session text cannot be partitioned by workspace after the fact.
    if (values.length && values.every(value => {
      if (!contained.has(value)) contained.set(value, scope.roots.some(root => isInsideDir(value, root)));
      return contained.get(value);
    })) allowed.add(row.cid);
  }
  const check = cid => {
    if (!allowed.has(cid)) deny();
  };
  if (op === 'read' || op === 'brief' || params.conversationId !== undefined) check(params.conversationId);
  if (params.parentCid !== undefined) check(params.parentCid);
  let ids = [...allowed];
  if (params.conversationIds !== undefined) {
    if (!Array.isArray(params.conversationIds) || params.conversationIds.length > 100) deny();
    params.conversationIds.forEach(check);
    ids = [...new Set(params.conversationIds)];
  }
  if (params.conversationId !== undefined) {
    if (!ids.includes(params.conversationId)) deny();
    ids = [params.conversationId];
  }
  return { ...scope, allowed, ids };
}
