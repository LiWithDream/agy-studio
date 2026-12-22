#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  buildSubchatTags, findGitRootsNoSpawn, formatSubchatDigestPrompt, loadSubchatRelations,
  normalizeSubchatCid, normalizeSubchatTrack, parseSessionAnchorLines, readJsonSafe,
  readLocalHistoryBrief, redactSensitiveText, resolveAnchorPaths, selectPrioritizedAnchors,
  unlinkSubchatRelations, upsertSubchatRelations, writeAtomicJson,
} from '../hooks/lib/core.gen.mjs';

const options = Object.fromEntries([
  'title', 'track', 'prompt', 'spec-file', 'parent', 'project', 'model', 'worktree', 'format', 'lang',
].map(key => [key, { type: 'string' }]));
options.child = { type: 'string', multiple: true };
options.cid = { type: 'string', multiple: true };

function requireCid(value) {
  const cid = normalizeSubchatCid(value);
  if (!cid) throw new Error('invalid_conversation_id');
  return cid;
}

function executorModel(model, stateDir) {
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value)
    && !/^(?:pro)$|claude[-_]?opus|\bopus\b/i.test(value);
  if (model !== undefined) {
    if (!valid(model)) throw new Error('invalid_executor_model');
    return model;
  }
  const synced = readJsonSafe(path.join(stateDir, 'session-model-state.json'))?.executorModelId;
  const id = typeof synced === 'string' ? synced.trim() : '';
  return valid(id) ? id : 'gemini-4-neon-high';
}

function conversationService(opts) {
  const address = opts.lsAddress !== undefined ? opts.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = opts.csrfToken !== undefined ? opts.csrfToken : process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!token || !/^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/i.test(address)) return null;
  return async (method, body) => {
    const response = await (opts.fetchImpl || fetch)(`http://${address}/product.v1.ConversationService/${method}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': token },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
    if (method !== 'UpdateConversation') return (await response.json()).conversation;
  };
}

function inheritedAnchors(paths, parentCid) {
  const roots = [
    paths.pluginDataDir, path.join(paths.pluginDataDir, 'maga-anchors'),
    path.join(paths.antigravityDir, 'plugin_data', 'maga-anchors'), paths.anchorsDataDir,
  ];
  for (const root of new Set(roots)) {
    const file = path.join(root, 'sessions', parentCid + '.md');
    if (!fs.existsSync(file)) continue;
    const anchors = parseSessionAnchorLines(fs.readFileSync(file, 'utf8')).map(({ kind, text, when }) => ({
      kind, text: redactSensitiveText(when ? `[when: ${when}] ${text}` : text),
    }));
    return selectPrioritizedAnchors(anchors).map(({ kind, text }) => `- [${kind}] ${text}`);
  }
  return [];
}

function siblingWorktree(cwd, execute = execFileSync) {
  const roots = findGitRootsNoSpawn(cwd);
  if (!roots) throw new Error('git_root_required');
  const repoRoot = roots.mainRoot;
  const name = 'subchat-' + randomUUID().slice(0, 12);
  const worktreePath = path.join(repoRoot + '-wt', name);
  const branch = 'subchat/' + name;
  execute('git', ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'], {
    cwd: roots.topLevel, windowsHide: true, stdio: 'pipe',
  });
  return { repoRoot, worktreePath, branch };
}

function checked(result) {
  if (!result.ok) throw new Error(result.error);
  return result;
}

async function spawn(values, ctx) {
  const { parentCid, paths, service, cwd } = ctx;
  const model = executorModel(values.model, paths.stateDir);
  if (!service) throw new Error('language_server_required');
  const file = values['spec-file'];
  const spec = file ? JSON.parse(fs.readFileSync(path.resolve(cwd, file), 'utf8').replace(/^\uFEFF/, '')) : {};
  if (!spec || Array.isArray(spec) || typeof spec !== 'object' || 'model' in spec) {
    throw new Error('expected_task_object_use_model_flag');
  }
  const title = String(values.title ?? spec.title ?? '').trim().slice(0, 120);
  const prompt = String(values.prompt ?? spec.prompt ?? '').trim();
  if (!title || !prompt) throw new Error('title_and_prompt_required');
  const track = normalizeSubchatTrack(values.track ?? spec.track);
  const projectId = values.project ?? spec.projectId ?? process.env.ANTIGRAVITY_PROJECT_ID;
  if (values.worktree && values.worktree !== 'sibling') throw new Error('invalid_worktree');
  const anchors = inheritedAnchors(paths, parentCid);
  const binding = values.worktree ? siblingWorktree(cwd, ctx.execute) : null;
  const text = [
    `# Sub-chat Task (parent: conversation://${parentCid})`,
    ...(anchors.length ? ['## Inherited session anchors', ...anchors] : []),
    ...(binding ? [`Worktree: ${binding.worktreePath} (branch: ${binding.branch})`] : []),
    '', prompt,
  ].join('\n');
  let cid;
  try {
    const created = await service('CreateConversation', {
      model, title, ...(projectId ? { projectId } : {}),
      tags: buildSubchatTags([], parentCid, track), prompt: [{ text }],
    });
    cid = requireCid(created?.id);
    checked(upsertSubchatRelations({ parentCid, projectId, children: [{ cid, title, track, ...binding }] }, paths));
    if (binding) {
      writeAtomicJson(path.join(paths.stateDir, 'conv-worktrees', cid + '.json'),
        { cid, ...binding, updatedAt: Date.now() }, { mode: 0o600 });
    }
    return { ok: true, parentCid, cid, title, track, model, ...binding };
  } catch (err) {
    throw new Error([err.message, cid, binding?.worktreePath].filter(Boolean).join(' · '));
  }
}

async function link(unlink, values, positionals, { paths, parentCid, service }) {
  const ids = [...(values.child || []), ...(values.cid || []), ...positionals].map(requireCid);
  const children = [...new Set(ids)].map(cid => ({ cid, title: values.title, track: values.track }));
  const write = unlink ? unlinkSubchatRelations : upsertSubchatRelations;
  const result = checked(write({ parentCid, projectId: values.project, children }, paths));
  const syncErrors = [];
  if (service) {
    for (const { cid } of children) {
      try {
        const current = await service('GetConversation', { conversationId: cid });
        if (!current) throw new Error('conversation_unavailable');
        const existing = current.annotations?.tags ?? current.trajectoryMetadata?.tags ?? current.metadata?.tags;
        const tags = buildSubchatTags(existing, result.parentCid, result.relations[cid].track);
        await service('UpdateConversation', { conversationId: cid, annotations: { tags } });
      } catch (err) { syncErrors.push({ cid, error: err.message }); }
    }
  }
  return {
    ok: !syncErrors.length, parentCid: result.parentCid,
    linkedCount: result.linkedCount, unlinkedCount: result.unlinkedCount, syncErrors,
  };
}

async function inspect(command, values, { paths, parentCid, service }) {
  const fold = command === 'fold';
  if (fold && !service) throw new Error('language_server_required');
  const children = [];
  const folded = [];
  for (const [cid, row] of Object.entries(loadSubchatRelations(paths))) {
    if (row.unlinked || row.parentCid !== parentCid) continue;
    let live;
    if (service) {
      try { live = await service('GetConversation', { conversationId: cid }); }
      catch (err) { if (fold) throw err; }
    }
    const state = live?.runState ?? live?.trajectoryMetadata?.runState ?? live?.metadata?.runState;
    const archived = live?.annotations?.archived ?? row.archived;
    if (fold) {
      if (state !== 'RUN_STATE_IDLE' || archived) continue;
      await service('UpdateConversation', { conversationId: cid, annotations: { archived: true } });
      checked(upsertSubchatRelations({ parentCid, children: [{ cid, archived: true }] },
        { stateDir: paths.stateDir, requireLinked: true }));
      folded.push(cid);
      continue;
    }
    const status = archived ? 'archived' : state?.replace(/^RUN_STATE_/, '').toLowerCase() || 'unknown';
    const title = live?.annotations?.title || live?.summary || row.title || cid;
    const brief = readLocalHistoryBrief({ conversationId: cid, brainDir: paths.brainDir, workspaceRoot: row.worktreePath });
    children.push({ ...row, cid, status, archived, title, brief });
  }
  if (fold) return { ok: true, parentCid, folded };
  const digestPrompt = formatSubchatDigestPrompt({ parentCid, children, lang: values.lang });
  return { ok: true, parentCid, children, digestPrompt };
}

export async function runSubchat([command, ...args], opts = {}) {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const paths = resolveAnchorPaths(opts);
  const parentCid = command === 'unlink' ? '' : requireCid(values.parent ?? process.env.ANTIGRAVITY_CONVERSATION_ID);
  const ctx = { paths, parentCid, service: conversationService(opts), cwd: opts.cwd || process.cwd(), execute: opts.execute };
  if (command === 'link' || command === 'unlink') return link(command === 'unlink', values, positionals, ctx);
  if (positionals.length || values.child || values.cid) throw new Error('unexpected_child_argument');
  if (command === 'spawn') return spawn(values, ctx);
  if (['fold', 'status', 'collect'].includes(command)) {
    const result = await inspect(command, values, ctx);
    return values.format === 'md' && result.digestPrompt ? result.digestPrompt : result;
  }
  throw new Error('expected_spawn_status_collect_link_unlink_fold');
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync.native(fileURLToPath(import.meta.url));
    const b = fs.realpathSync.native(path.resolve(process.argv[1]));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch { return false; }
}

if (isDirectEntry()) {
  try {
    const result = await runSubchat(process.argv.slice(2));
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    if (result.ok === false) process.exitCode = 1;
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 1;
  }
}
