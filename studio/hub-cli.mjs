#!/usr/bin/env node
/**
 * AGY Studio Private-Cloud Hub CLI (`npm run hub -- <command>`).
 * Manages Hub server/tokens/graph registry and remote memory/ledger/graph queries.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createHubClient, loadHubClientConfig, saveHubClientConfig } from '../core/daemon/services/hub-client-service.mjs';
import { createHubGraphService } from '../core/hub/graph-service.mjs';
import { createHubMemoryStore } from '../core/hub/memory-store.mjs';
import { createHubServer, createHubTokenEntry } from '../core/hub/server.mjs';
import { writeJsonAtomic } from '../core/shared/fs-atomic.mjs';
import { execGitAsyncWithRaw, normalizeRealPath } from '../core/shared/git-paths.mjs';
import { DEFAULT_HUB_PORT, HUB_SCOPES, normalizeProjectId } from '../core/shared/hub-protocol.mjs';
import { STATE_DIR } from '../core/shared/state-paths.mjs';

const STRING_FLAGS = [
  'data-dir', 'state-dir', 'device', 'label', 'scopes', 'host', 'port', 'branch',
  'url', 'token', 'limit', 'project', 'commit', 'platform', 'command', 'status',
  'summary', 'cwd', 'max-files',
];
const CLI_OPTIONS = {
  ...Object.fromEntries(STRING_FLAGS.map((k) => [k, { type: 'string' }])),
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

const USAGE = [
  'hub init [--data-dir <dir>]',
  'hub token add --device <id> [--label <text>] [--scopes <csv>]',
  'hub serve [--host 127.0.0.1] [--port 39871]',
  'hub repo register <repoId> <repoPath> [--branch main]',
  'hub repo sync [<repoId>]',
  'hub repo list',
  'hub connect --url <http://...> --token <tok> --device <id>',
  'hub status',
  'hub memory search <projectId> [query...] [--limit 10]',
  'hub ledger record --project <id> [--commit <sha>] --platform <darwin|win32|linux> --command <cmd> --status <pass|fail|skipped>',
  'hub ledger status <projectId> [--commit <sha>]',
  'hub graph explore <repoId> <query...> [--cwd <dir>] [--max-files 6]',
  'hub graph impact <repoId> <symbol> [--cwd <dir>]',
];

function resolveDirs(values, opts) {
  return {
    dataDir: path.resolve(String(values['data-dir'] || opts.dataDir || process.env.AGY_HUB_DATA_DIR || path.join(os.homedir(), '.agy-hub'))),
    stateDir: path.resolve(String(values['state-dir'] || opts.stateDir || STATE_DIR)),
    cwd: path.resolve(String(values.cwd || opts.cwd || process.cwd())),
  };
}

async function readGitHead(cwd) {
  const res = await execGitAsyncWithRaw(cwd, ['rev-parse', 'HEAD'], 3000);
  if (!res.ok) return '';
  const sha = res.stdout.trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(sha) ? sha : '';
}

async function readGitDirtyFiles(cwd) {
  const res = await execGitAsyncWithRaw(cwd, ['status', '--porcelain'], 3000);
  if (!res.ok) return [];
  const files = [];
  const seen = new Set();
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    let entry = line.slice(3).trim();
    const arrowIdx = entry.lastIndexOf(' -> ');
    if (arrowIdx >= 0) entry = entry.slice(arrowIdx + 4).trim();
    if (entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1);
    entry = entry.replace(/\\/g, '/');
    if (entry && !seen.has(entry)) {
      seen.add(entry);
      files.push(entry);
      if (files.length >= 200) break;
    }
  }
  return files;
}

async function readLocalGitState(cwd) {
  const [localHeadCommit, localDirtyFiles] = await Promise.all([readGitHead(cwd), readGitDirtyFiles(cwd)]);
  return { localHeadCommit, localDirtyFiles };
}

async function validateCleanGitWorktree(repoPath) {
  try {
    if (!fs.statSync(repoPath).isDirectory()) return { ok: false, error: 'repo_path_not_directory', repoPath };
  } catch {
    return { ok: false, error: 'repo_path_not_found', repoPath };
  }
  const wtRes = await execGitAsyncWithRaw(repoPath, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], 3000);
  if (!wtRes.ok) return { ok: false, error: 'not_a_git_worktree', repoPath };
  const [inside = '', topLevel = ''] = wtRes.stdout.trim().split(/\r?\n/);
  if (inside.trim() !== 'true' || !topLevel.trim()) return { ok: false, error: 'not_a_git_worktree', repoPath };
  if (normalizeRealPath(topLevel.trim()) !== normalizeRealPath(repoPath)) {
    return { ok: false, error: 'repo_path_not_worktree_root', repoPath, topLevel: topLevel.trim() };
  }
  const statusRes = await execGitAsyncWithRaw(repoPath, ['status', '--porcelain'], 3000);
  if (!statusRes.ok) return { ok: false, error: 'git_status_failed', repoPath };
  if (statusRes.stdout.trim() !== '') return { ok: false, error: 'dirty_worktree', repoPath };
  return { ok: true };
}

function buildClient(values, stateDir, opts) {
  const clientOpts = { stateDir };
  if (opts.fetchImpl) clientOpts.fetchImpl = opts.fetchImpl;
  if (values.url !== undefined) clientOpts.baseUrl = values.url;
  if (values.token !== undefined) clientOpts.token = values.token;
  if (values.device !== undefined) clientOpts.deviceId = values.device;
  return (opts.createHubClient || createHubClient)(clientOpts);
}

async function handleInit(dataDir, opts) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const store = (opts.createHubMemoryStore || createHubMemoryStore)({ dataDir });
  try {
    (opts.createHubGraphService || createHubGraphService)({ dataDir });
    const registryPath = path.join(dataDir, 'graph-repos.json');
    if (!fs.existsSync(registryPath)) {
      writeJsonAtomic(registryPath, { version: 1, repos: {} }, { mode: 0o600, dirMode: 0o700, enforceMode: true });
    }
  } finally {
    await store?.close?.();
  }
  return { ok: true, dataDir };
}

function handleTokenAdd(values, dataDir, opts) {
  if (!values.device) throw new Error('missing_device_id');
  const scopes = values.scopes !== undefined
    ? values.scopes.split(',').map((s) => s.trim()).filter(Boolean)
    : [...HUB_SCOPES];
  const entry = (opts.createHubTokenEntry || createHubTokenEntry)({
    dataDir, deviceId: values.device, label: values.label || '', scopes,
  });
  return { ok: true, ...entry };
}

async function handleServe(values, dataDir, opts) {
  const host = values.host || '127.0.0.1';
  const port = values.port !== undefined ? Number(values.port) : DEFAULT_HUB_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid_port');
  const server = await (opts.createHubServer || createHubServer)({ dataDir, host, port });
  const info = { ok: true, command: 'serve', host: server.host, port: server.port, url: server.url, dataDir };
  if (opts.waitForSignal === false) return { ...info, server };
  (opts.stdout || console.log)(JSON.stringify(info, null, 2));
  await new Promise((resolve) => {
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      try { await server.close(); } finally { resolve(); }
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
  return { ...info, closed: true, _printed: true };
}

async function handleRepo(sub, rest, values, dataDir, cwd, opts) {
  const graph = (opts.createHubGraphService || createHubGraphService)({ dataDir });
  if (sub === 'register') {
    if (!rest[0] || !rest[1]) throw new Error('usage: repo register <repoId> <repoPath> [--branch main]');
    const repoId = normalizeProjectId(rest[0]);
    if (!repoId) return { ok: false, error: 'invalid_repo_id' };
    const repoPath = path.resolve(cwd, rest[1]);
    const cleanCheck = await validateCleanGitWorktree(repoPath);
    if (!cleanCheck.ok) return cleanCheck;
    return graph.registerRepo({ repoId, repoPath, branch: values.branch || 'main' });
  }
  if (sub === 'sync') {
    if (rest[0]) return graph.syncRepoLocal(rest[0]);
    const results = [];
    for (const entry of graph.listRepos()) {
      results.push({ repoId: entry.repoId, ...(await graph.syncRepoLocal(entry.repoId)) });
    }
    return { ok: results.every((r) => r.ok !== false), count: results.length, results };
  }
  if (sub === 'list') {
    const repos = graph.listRepos();
    return { ok: true, count: repos.length, repos };
  }
  throw new Error(`unknown_repo_subcommand:${sub || ''}`);
}

async function handleConnect(values, stateDir, opts) {
  if (!values.url || !values.token || !values.device) {
    throw new Error('usage: connect --url <http://...> --token <tok> --device <id>');
  }
  const client = (opts.createHubClient || createHubClient)({
    baseUrl: values.url, token: values.token, deviceId: values.device, stateDir,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  const health = await client.health();
  if (!health?.ok) return { ok: false, error: health?.error || 'health_check_failed', health };
  const saved = (opts.saveHubClientConfig || saveHubClientConfig)(
    { baseUrl: values.url, token: values.token, deviceId: values.device, enabled: true }, { stateDir }
  );
  if (!saved?.ok) return saved;
  return { ok: true, baseUrl: saved.config.baseUrl, deviceId: saved.config.deviceId, path: saved.path, health };
}

async function handleStatus(values, stateDir, opts) {
  const client = buildClient(values, stateDir, opts);
  const [health, reposRes] = await Promise.all([client.health(), client.listGraphRepos()]);
  const error = !health?.ok ? health?.error : (!reposRes?.ok ? reposRes?.error : '');
  return {
    ok: Boolean(health?.ok && reposRes?.ok),
    health,
    repos: Array.isArray(reposRes?.repos) ? reposRes.repos : [],
    ...(error ? { error } : {}),
  };
}

async function handleLedger(sub, rest, values, stateDir, cwd, opts) {
  const client = buildClient(values, stateDir, opts);
  if (sub === 'record') {
    if (!values.project || !values.command || !values.status) {
      throw new Error('usage: ledger record --project <id> --command <cmd> --status <pass|fail|skipped>');
    }
    const commitSha = values.commit || (await readGitHead(cwd));
    return client.recordVerification({
      projectId: values.project, commitSha, platform: values.platform || process.platform,
      command: values.command, status: values.status, summary: values.summary || '', branch: values.branch || '',
      ...(values.device !== undefined ? { deviceId: values.device } : {}),
    });
  }
  if (sub === 'status') {
    if (!rest[0]) throw new Error('usage: ledger status <projectId> [--commit <sha>]');
    return client.queryVerifications({
      projectId: rest[0],
      ...(values.commit ? { commitSha: values.commit } : {}),
      ...(values.platform ? { platform: values.platform } : {}),
      ...(values.limit !== undefined ? { limit: Number(values.limit) } : {}),
    });
  }
  throw new Error(`unknown_ledger_subcommand:${sub || ''}`);
}

async function handleGraph(sub, rest, values, stateDir, cwd, opts) {
  if (sub !== 'explore' && sub !== 'impact') throw new Error(`unknown_graph_subcommand:${sub || ''}`);
  const repoId = rest[0];
  const text = rest.slice(1).join(' ').trim();
  if (!repoId || !text) throw new Error(`usage: graph ${sub} <repoId> <${sub === 'impact' ? 'symbol' : 'query...'}>`);
  const gitState = await readLocalGitState(cwd);
  const payload = sub === 'impact'
    ? { repoId, mode: 'impact', symbol: text, ...gitState }
    : { repoId, mode: 'explore', query: text, maxFiles: values['max-files'] !== undefined ? Number(values['max-files']) : 6, ...gitState };
  return buildClient(values, stateDir, opts).queryGraph(payload);
}

export async function runHubCli(argv = [], opts = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const { values, positionals } = parseArgs({ args, options: CLI_OPTIONS, allowPositionals: true, strict: true });
  const [cmd = '', sub = '', ...rest] = positionals;
  if (!cmd || cmd === 'help' || values.help) return { ok: true, usage: USAGE };
  const { dataDir, stateDir, cwd } = resolveDirs(values, opts);

  if (cmd === 'init') return handleInit(dataDir, opts);
  if (cmd === 'token' && sub === 'add' && rest.length === 0) return handleTokenAdd(values, dataDir, opts);
  if (cmd === 'serve') return handleServe(values, dataDir, opts);
  if (cmd === 'repo') return handleRepo(sub, rest, values, dataDir, cwd, opts);
  if (cmd === 'connect') return handleConnect(values, stateDir, opts);
  if (cmd === 'status') return handleStatus(values, stateDir, opts);
  if (cmd === 'memory' && sub === 'search') {
    if (!rest[0]) throw new Error('usage: memory search <projectId> [query...] [--limit 10]');
    return buildClient(values, stateDir, opts).searchHistory({
      projectId: rest[0], query: rest.slice(1).join(' ').trim(), limit: values.limit !== undefined ? Number(values.limit) : 10,
    });
  }
  if (cmd === 'ledger') return handleLedger(sub, rest, values, stateDir, cwd, opts);
  if (cmd === 'graph') return handleGraph(sub, rest, values, stateDir, cwd, opts);
  throw new Error(`unknown_hub_command:${[cmd, sub].filter(Boolean).join(' ')}`);
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync.native(path.resolve(process.argv[1])).toLowerCase() ===
      fs.realpathSync.native(fileURLToPath(import.meta.url)).toLowerCase()
    );
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  try {
    const result = await runHubCli(process.argv.slice(2));
    if (!result?._printed) console.log(JSON.stringify(result, null, 2));
    if (result?.ok === false) process.exitCode = 1;
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2));
    process.exitCode = 1;
  }
}
