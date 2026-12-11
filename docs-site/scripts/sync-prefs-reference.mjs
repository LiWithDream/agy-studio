#!/usr/bin/env node
/**
 * Static source generator: imports `studio/shared/prefs-schema.mjs` and updates
 * `<!-- BEGIN GENERATED:PREFS --> ... <!-- END GENERATED:PREFS -->` markers inside
 * EN and ZH `reference/cli-shortcuts-and-prefs.md`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTONOMY_PROFILE_PRESETS,
  DEFAULT_STUDIO_PREFS,
  STUDIO_PREFS_ENUMS,
  STUDIO_PREFS_SCHEMA_VERSION,
  sanitizeStudioPrefs,
} from '../../studio/shared/prefs-schema.mjs';

const __filename = fileURLToPath(import.meta.url);
const DOCS_SITE_DIR = path.resolve(path.dirname(__filename), '..');

const BEGIN_MARK = '<!-- BEGIN GENERATED:PREFS -->';
const END_MARK = '<!-- END GENERATED:PREFS -->';

function isRetiredNoopPref(key, defVal) {
  if (typeof defVal !== 'boolean') return false;
  return sanitizeStudioPrefs({ [key]: !defVal })[key] === defVal;
}

function fmtVal(v) {
  if (v === null || v === undefined) return '`null`';
  if (typeof v === 'object') return `\`${JSON.stringify(v)}\``;
  return `\`${String(v)}\``;
}

function fmtAllowed(key, defVal) {
  const enumSet = STUDIO_PREFS_ENUMS[key];
  if (enumSet) return [...enumSet].map((x) => `\`${x}\``).join(' · ');
  if (defVal === null) return '`string` · `null`';
  if (Array.isArray(defVal)) return '`array`';
  return `\`${typeof defVal}\``;
}

export function renderPrefsMarkdown(lang = 'en') {
  const isZh = lang === 'zh';
  const lines = [];
  lines.push(isZh ? '### 自治预设档位（`AUTONOMY_PROFILE_PRESETS`）' : '### Autonomy Presets (`AUTONOMY_PROFILE_PRESETS`)');
  lines.push('');
  lines.push(
    isZh
      ? '| 预设 | 跨模型审查 (`opusGateMode`) | 自动压缩 (`autoCompactMode`) | 触发条件 (`autoCompactTriggers`) | 停稳核验提醒 (`fleetVerifyMode`) |'
      : '| Preset | Review Gate (`opusGateMode`) | Auto-Compact (`autoCompactMode`) | Triggers (`autoCompactTriggers`) | Settle Verify (`fleetVerifyMode`) |'
  );
  lines.push('| :--- | :--- | :--- | :--- | :--- |');
  for (const [name, p] of Object.entries(AUTONOMY_PROFILE_PRESETS)) {
    const tr = Object.entries(p.autoCompactTriggers || {})
      .filter(([, on]) => on)
      .map(([k]) => k)
      .join(', ');
    lines.push(`| \`${name}\` | \`${p.opusGateMode}\` | \`${p.autoCompactMode}\` | \`${tr || 'none'}\` | \`${p.fleetVerifyMode}\` |`);
  }
  lines.push('');
  lines.push(isZh
    ? `### 桌面配置 v${STUDIO_PREFS_SCHEMA_VERSION}（\`studio-prefs.json\`）`
    : `### Studio Preferences v${STUDIO_PREFS_SCHEMA_VERSION} (\`studio-prefs.json\`)`);
  lines.push('');
  lines.push(isZh ? '| 配置键 | 默认值 | 可选枚举 / 说明 |' : '| Key | Default | Allowed Values / Type |');
  lines.push('| :--- | :--- | :--- |');
  for (const [key, defVal] of Object.entries(DEFAULT_STUDIO_PREFS)) {
    if (isRetiredNoopPref(key, defVal)) continue;
    lines.push(`| \`${key}\` | ${fmtVal(defVal)} | ${fmtAllowed(key, defVal)} |`);
  }
  return lines.join('\n');
}

function replaceGeneratedBlock(filePath, content) {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, 'utf8');
  const startIdx = raw.indexOf(BEGIN_MARK);
  const endIdx = raw.indexOf(END_MARK);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return false;
  const next = `${raw.slice(0, startIdx + BEGIN_MARK.length)}\n${content.trim()}\n${raw.slice(endIdx)}`;
  if (next === raw) return false;
  fs.writeFileSync(filePath, next, 'utf8');
  return true;
}

export function runSyncPrefsReference() {
  const targets = [
    { rel: path.join(DOCS_SITE_DIR, 'reference', 'cli-shortcuts-and-prefs.md'), lang: 'en' },
    { rel: path.join(DOCS_SITE_DIR, 'zh', 'reference', 'cli-shortcuts-and-prefs.md'), lang: 'zh' },
  ];
  let updated = 0;
  for (const t of targets) {
    if (replaceGeneratedBlock(t.rel, renderPrefsMarkdown(t.lang))) updated += 1;
  }
  return { keys: Object.keys(DEFAULT_STUDIO_PREFS).length, updated };
}

function isDirectExec() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync.native(fileURLToPath(import.meta.url)).toLowerCase() ===
      fs.realpathSync.native(path.resolve(process.argv[1])).toLowerCase()
    );
  } catch {
    return false;
  }
}

if (isDirectExec()) {
  const res = runSyncPrefsReference();
  console.log(`[sync-prefs-reference] Parsed ${res.keys} pref keys (updated ${res.updated} docs)`);
}
