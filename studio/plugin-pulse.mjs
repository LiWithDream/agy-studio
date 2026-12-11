/**
 * Manifest-Driven Plugin Hook Pulse & Adoption Inspector (`studio/plugin-pulse.mjs`).
 *
 * Reads installed `plugin.json` `extensions["dev.agy-studio"].pulse` contracts from
 * `~/.gemini/config/plugins`, checks live hook freshness/skew/post-deploy liveness
 * in `~/.gemini/antigravity/plugin_data`, and reports optional tool-adoption telemetry.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ALWAYS_ACTIVE_HOOK_PLUGINS = ['maga-opus-gate', 'maga-anchors'];
export const CONDITIONAL_HOOK_PLUGINS = ['maga-auto-compact'];
export const DEFAULT_PULSE_MAX_SKEW_MS = 24 * 3600 * 1000;

const VALID_PULSE_MODES = new Set(['always', 'conditional', 'stateless']);

function readJsonFailSoft(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeAdoptionMetric(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const file = typeof raw.file === 'string' ? raw.file.trim() : '';
  if (!file || file.includes('..') || path.isAbsolute(file)) return null;
  const callsKey = typeof raw.callsKey === 'string' && raw.callsKey.trim() ? raw.callsKey.trim() : 'calls';
  const sessionsKey = typeof raw.sessionsKey === 'string' && raw.sessionsKey.trim() ? raw.sessionsKey.trim() : 'sessions';
  const toolName = typeof raw.toolName === 'string' && raw.toolName.trim() ? raw.toolName.trim() : '';
  const minRaw = Number(raw.minSessionsForAlert);
  const minSessionsForAlert = Number.isFinite(minRaw) && minRaw >= 1 ? Math.floor(minRaw) : 5;
  return { file, callsKey, sessionsKey, toolName, minSessionsForAlert };
}

export function scanPluginDataDir(rootDir, maxDepth = 2) {
  let fileCount = 0;
  let latestMtimeMs = 0;
  let latestFile = null;
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry?.name || entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile()) continue;
        fileCount += 1;
        if (st.mtimeMs > latestMtimeMs) {
          latestMtimeMs = st.mtimeMs;
          latestFile = path.relative(rootDir, fullPath).replace(/\\/g, '/');
        }
      } catch {
        // ignore unreadable entry
      }
    }
  };
  walk(rootDir, 0);
  return { fileCount, latestMtimeMs, latestFile };
}

export function discoverPluginPulseSpecs(pluginsDir) {
  const specs = [];
  const declaredByName = new Map();
  let declaredCount = 0;
  let statelessCount = 0;
  if (!pluginsDir || typeof pluginsDir !== 'string') {
    return { specs, declaredByName, declaredCount, statelessCount };
  }

  let entries;
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return { specs, declaredByName, declaredCount, statelessCount };
  }

  entries.sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));

  for (const entry of entries) {
    if (!entry?.name || entry.name.startsWith('.')) continue;
    const pluginPath = path.join(pluginsDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(pluginPath).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;

    const manifest = readJsonFailSoft(path.join(pluginPath, 'plugin.json'));
    const rawPulse = manifest?.extensions?.['dev.agy-studio']?.pulse;
    if (!rawPulse || typeof rawPulse !== 'object' || Array.isArray(rawPulse)) continue;

    const mode = typeof rawPulse.mode === 'string' ? rawPulse.mode.trim().toLowerCase() : '';
    if (!VALID_PULSE_MODES.has(mode)) continue;

    declaredCount += 1;
    if (mode === 'stateless') {
      statelessCount += 1;
      declaredByName.set(entry.name, { name: entry.name, mode: 'stateless', source: 'manifest' });
      continue;
    }

    const maxSkewHours = Number(rawPulse.maxSkewHours);
    const maxSkewMs = Number.isFinite(maxSkewHours) && maxSkewHours > 0 ? maxSkewHours * 3600 * 1000 : null;
    const adoptionMetric = normalizeAdoptionMetric(rawPulse.adoptionMetric);
    const spec = {
      name: entry.name,
      mode,
      ...(maxSkewMs !== null ? { maxSkewMs } : {}),
      ...(adoptionMetric ? { adoptionMetric } : {}),
      source: 'manifest',
    };
    declaredByName.set(entry.name, spec);
    specs.push(spec);
  }

  return { specs, declaredByName, declaredCount, statelessCount };
}

function readAdoptionTelemetry(resolvedDataDir, pluginName, adoptionMetric) {
  if (!adoptionMetric) return null;
  const filePath = path.join(resolvedDataDir, pluginName, adoptionMetric.file);
  const raw = readJsonFailSoft(filePath);
  const calls = Math.max(0, Math.floor(Number(raw?.[adoptionMetric.callsKey]) || 0));
  const sessions = Math.max(0, Math.floor(Number(raw?.[adoptionMetric.sessionsKey]) || 0));
  const lastCallAt = Math.max(0, Math.floor(Number(raw?.lastCallAt) || 0));
  const lastSessionAt = Math.max(0, Math.floor(Number(raw?.lastSessionAt) || 0));
  const toolName =
    adoptionMetric.toolName || (typeof raw?.toolName === 'string' && raw.toolName.trim() ? raw.toolName.trim() : 'unknown');

  let status = 'unobserved';
  if (calls > 0) status = 'adopted';
  else if (sessions >= adoptionMetric.minSessionsForAlert) status = 'zero_adoption_alert';
  else if (sessions > 0) status = 'warming';

  return {
    toolName,
    calls,
    sessions,
    lastCallAt,
    lastSessionAt,
    status,
  };
}

export function inspectPluginPulses({
  pluginsDir,
  pluginDataDir,
  now = Date.now(),
  maxSkewMs,
  deployedAt = 0,
  requireFreshSinceDeploy = false,
  strictSharedModeOverdue = true,
  alwaysActivePlugins,
  conditionalPlugins,
} = {}) {
  const resolvedPluginsDir = pluginsDir || path.join(os.homedir(), '.gemini', 'config', 'plugins');
  const resolvedDataDir = pluginDataDir || path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data');
  const hasExplicitMaxSkew = maxSkewMs !== undefined && maxSkewMs !== null;
  const safeMaxSkewMs = Math.max(1, Number(maxSkewMs) || DEFAULT_PULSE_MAX_SKEW_MS);
  const safeDeployedAt = Number.isFinite(Number(deployedAt)) && Number(deployedAt) > 0 ? Number(deployedAt) : 0;

  const hasExplicitAlways = Array.isArray(alwaysActivePlugins);
  const hasExplicitConditional = Array.isArray(conditionalPlugins);
  const hasExplicitLists = hasExplicitAlways || hasExplicitConditional;
  const discovered = discoverPluginPulseSpecs(resolvedPluginsDir);

  let tracked = [];
  if (hasExplicitLists) {
    const resolvedAlways = hasExplicitAlways ? alwaysActivePlugins : ALWAYS_ACTIVE_HOOK_PLUGINS;
    const resolvedConditional = hasExplicitConditional ? conditionalPlugins : CONDITIONAL_HOOK_PLUGINS;
    const seen = new Set();
    const pushExplicit = (name, mode) => {
      if (!name || seen.has(name)) return;
      seen.add(name);
      const manifestSpec = discovered.declaredByName.get(name);
      tracked.push({
        name,
        mode,
        ...(manifestSpec?.maxSkewMs ? { maxSkewMs: manifestSpec.maxSkewMs } : {}),
        ...(manifestSpec?.adoptionMetric ? { adoptionMetric: manifestSpec.adoptionMetric } : {}),
        source: manifestSpec ? 'manifest' : 'fallback',
      });
    };
    for (const name of resolvedAlways) pushExplicit(name, 'always');
    for (const name of resolvedConditional) pushExplicit(name, 'conditional');
  } else if (discovered.declaredCount > 0) {
    tracked = [...discovered.specs];
    for (const name of ALWAYS_ACTIVE_HOOK_PLUGINS) {
      if (!discovered.declaredByName.has(name)) {
        tracked.push({ name, mode: 'always', source: 'fallback' });
      }
    }
    for (const name of CONDITIONAL_HOOK_PLUGINS) {
      if (!discovered.declaredByName.has(name)) {
        tracked.push({ name, mode: 'conditional', source: 'fallback' });
      }
    }
  } else {
    tracked = [
      ...ALWAYS_ACTIVE_HOOK_PLUGINS.map((name) => ({ name, mode: 'always', source: 'fallback' })),
      ...CONDITIONAL_HOOK_PLUGINS.map((name) => ({ name, mode: 'conditional', source: 'fallback' })),
    ];
  }

  const scanned = tracked.map((spec) => {
    const { name, mode } = spec;
    const pluginPath = path.join(resolvedPluginsDir, name);
    let installed = false;
    let manifestMtimeMs = 0;
    try {
      installed = fs.existsSync(pluginPath);
      if (installed) {
        const hooksPath = path.join(pluginPath, 'hooks.json');
        const pluginJsonPath = path.join(pluginPath, 'plugin.json');
        const mtimes = [];
        for (const p of [hooksPath, pluginJsonPath]) {
          if (fs.existsSync(p)) {
            const st = fs.statSync(p);
            if (st?.mtimeMs) mtimes.push(Number(st.mtimeMs));
          }
        }
        if (mtimes.length > 0) {
          manifestMtimeMs = Math.max(...mtimes);
        } else {
          const st = fs.statSync(pluginPath);
          manifestMtimeMs = Number(st?.mtimeMs || 0);
        }
      }
    } catch {
      installed = false;
      manifestMtimeMs = 0;
    }
    if (!installed) {
      return {
        ...spec,
        installed: false,
        manifestMtimeMs: 0,
        fileCount: 0,
        latestMtimeMs: 0,
        latestFile: null,
      };
    }
    const stats = scanPluginDataDir(path.join(resolvedDataDir, name), 2);
    return { ...spec, installed: true, manifestMtimeMs, ...stats };
  });

  const installedItems = scanned.filter((item) => item.installed);
  const checkedCount = installedItems.length;
  const peerLatestMtimeMs = installedItems.reduce((max, item) => Math.max(max, item.latestMtimeMs), 0);
  const peerMaxFiles = installedItems.reduce((max, item) => Math.max(max, item.fileCount), 0);

  const failures = [];
  const warnings = [];
  const plugins = scanned.map((item) => {
    const ageHours =
      item.latestMtimeMs > 0 ? Math.max(0, Math.round(((now - item.latestMtimeMs) / 3600000) * 10) / 10) : null;
    if (!item.installed) {
      return {
        name: item.name,
        mode: item.mode,
        installed: false,
        manifestMtimeMs: 0,
        fileCount: 0,
        latestMtimeMs: 0,
        latestFile: null,
        status: 'not_installed',
        ageHours: null,
        confirmedSinceDeploy: null,
      };
    }

    const adoption = item.adoptionMetric
      ? readAdoptionTelemetry(resolvedDataDir, item.name, item.adoptionMetric)
      : null;
    if (adoption?.status === 'zero_adoption_alert') {
      warnings.push(`plugin_zero_adoption(${item.name}:${adoption.toolName},sessions=${adoption.sessions})`);
    }

    const effectiveMaxSkewMs =
      item.maxSkewMs && (!hasExplicitMaxSkew || safeMaxSkewMs === DEFAULT_PULSE_MAX_SKEW_MS)
        ? item.maxSkewMs
        : safeMaxSkewMs;

    const freshnessFloorMs = Math.max(safeDeployedAt, item.manifestMtimeMs || 0);
    const confirmedSinceDeploy = freshnessFloorMs <= 0 ? true : item.latestMtimeMs >= freshnessFloorMs;
    if (item.mode === 'conditional') {
      return {
        name: item.name,
        mode: 'conditional',
        installed: true,
        status: item.fileCount > 0 ? 'observed' : 'idle',
        fileCount: item.fileCount,
        latestMtimeMs: item.latestMtimeMs,
        latestFile: item.latestFile,
        manifestMtimeMs: item.manifestMtimeMs,
        confirmedSinceDeploy,
        ageHours,
        ...(adoption ? { adoption } : {}),
      };
    }

    let status = 'healthy';
    let lagHours = null;
    const hasPriorActivity = item.fileCount > 0 || peerMaxFiles > 0;
    const sharedModeOverdue =
      hasPriorActivity && !confirmedSinceDeploy && freshnessFloorMs > 0 && now - freshnessFloorMs > effectiveMaxSkewMs;
    if (item.fileCount === 0 && peerMaxFiles >= 2) {
      status = 'missing';
      failures.push(`plugin_pulse_missing(${item.name})`);
    } else if (item.latestMtimeMs > 0 && peerLatestMtimeMs - item.latestMtimeMs > effectiveMaxSkewMs) {
      status = 'stale';
      lagHours = Math.round((peerLatestMtimeMs - item.latestMtimeMs) / 3600000);
      failures.push(`plugin_pulse_stale(${item.name},lag=${lagHours}h)`);
    } else if (!confirmedSinceDeploy && (requireFreshSinceDeploy || (strictSharedModeOverdue && sharedModeOverdue))) {
      status = 'unconfirmed_since_deploy';
      failures.push(`plugin_pulse_unconfirmed_since_deploy(${item.name})`);
    } else if (item.fileCount === 0) {
      status = 'cold';
    } else {
      if (!confirmedSinceDeploy) {
        status = 'unconfirmed_since_deploy';
        warnings.push(`plugin_pulse_unconfirmed_since_deploy(${item.name})`);
      }
      if (item.latestMtimeMs > 0) {
        lagHours = Math.max(0, Math.round((peerLatestMtimeMs - item.latestMtimeMs) / 3600000));
      }
    }
    return {
      name: item.name,
      mode: 'always',
      installed: true,
      status,
      fileCount: item.fileCount,
      latestMtimeMs: item.latestMtimeMs,
      latestFile: item.latestFile,
      manifestMtimeMs: item.manifestMtimeMs,
      confirmedSinceDeploy,
      ageHours,
      ...(lagHours !== null ? { lagHours } : {}),
      ...(adoption ? { adoption } : {}),
    };
  });

  return {
    ok: failures.length === 0,
    checkedCount,
    statelessCount: discovered.statelessCount,
    manifestDeclaredCount: discovered.declaredCount,
    peerLatestMtimeMs,
    maxSkewMs: safeMaxSkewMs,
    deployedAt: safeDeployedAt || null,
    requireFreshSinceDeploy: Boolean(requireFreshSinceDeploy),
    plugins,
    failures,
    warnings,
  };
}
