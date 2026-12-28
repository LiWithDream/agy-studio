// One desktop program. Only the stylesheet is composed with a user layer.
import { Script } from 'node:vm';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeAtomicUtf8 } from '../core/daemon/env.mjs';
import { evaluateDeployGuard, writeDeployMeta } from './deploy-meta.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from './shared/prefs-schema.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');
const STYLES_DIR = path.join(__dirname, 'styles');
export const PREBUILT_STUDIO_ENTRY = path.join(__dirname, 'prebuilt', 'studio-entry.js');
const DESKTOP_ENTRY_FILE = path.join(REPO_ROOT, 'desktop', 'entry.mjs');
const REPO_USER_JS = path.join(REPO_ROOT, 'user', 'custom.js');
const REPO_USER_CSS = path.join(REPO_ROOT, 'user', 'custom.css');
let _esbuildPromise = null;
async function loadEsbuild() {
  if (!_esbuildPromise) {
    _esbuildPromise = import('esbuild').catch((err) => {
      _esbuildPromise = null;
      throw new Error(
        `esbuild is not installed (${err?.code || err?.message || 'missing'}). Run "npm install" or use a prebuilt release tarball.`
      );
    });
  }
  return _esbuildPromise;
}
const REMOTE_PWA_DIR = path.join(REPO_ROOT, 'remote', 'pwa');
const REMOTE_PWA_ENTRY = path.join(REMOTE_PWA_DIR, 'src', 'app.mjs');
const REMOTE_PWA_CSS = path.join(REMOTE_PWA_DIR, 'src', 'styles.css');
export const REMOTE_PWA_DIST = path.join(REMOTE_PWA_DIR, 'dist');
const HOME = homedir();

export const STATE_DIR = path.join(HOME, '.gemini', 'antigravity', 'anti-claude');
export const TARGET_USER_DIR = path.join(STATE_DIR, 'user');
export const TARGET_CUSTOM_JS = path.join(TARGET_USER_DIR, 'custom.js');
export const TARGET_CUSTOM_CSS = path.join(TARGET_USER_DIR, 'custom.css');
const STUDIO_PREFS_PATH = path.join(STATE_DIR, 'studio-prefs.json');

// Installer/doctor compatibility: these identify the entire managed file for rollback.
export const JS_BEGIN = '/* AGY Studio desktop (desktop/entry.mjs) */';
export const JS_END = '/* End AGY Studio desktop */';
// The unmodified upstream picker still reads its original host property.
export const PICKER_HOST_DEFINE = { 'window.__agClaudeUxBridge': 'window.__agyStudio' };
export const CSS_BEGIN = '/* === BEGIN AGY-STUDIO-CSS === */';
export const CSS_END = '/* === END AGY-STUDIO-CSS === */';
export const STUDIO_CSS_SENTINEL = '--ag-studio-css-ready';

export const STYLE_FILES = [
  '00-tokens.css',
  'composer-bar-undo.css',
  'sidebar-recents-settings.css',
  'projects-grid-modal.css',
  'customizations-panel.css',
  'overview-panel.css',
  'topbar-worktree.css',
  'typography.css',
  'footer-capsules.css',
  'codex-live-capsule.css',
  'autonomy-pill.css',
  'quota-popover.css',
  'overview-usage.css',
  'studio-settings.css',
  'anchors-pill.css',
  'step-plan-bar.css',
  'plan-mode-markers.css',
  'appearance.css',
  'automation.css',
  'host-overrides.css',
];

const DEFAULT_PREFS = DEFAULT_STUDIO_PREFS;

export function stripCssComments(css) {
  return String(css || '')
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith('/*') ? '' : m))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function stripBlock(content, beginMarker, endMarker) {
  const start = content.indexOf(beginMarker);
  const end = content.indexOf(endMarker);
  if (start === -1 || end === -1 || end < start) return content;
  const before = content.slice(0, start).replace(/\s+$/, '');
  const after = content.slice(end + endMarker.length).replace(/^\s+/, '');
  return after ? `${before}\n\n${after}\n` : `${before}\n`;
}

function loadUserCapsulePrefs() {
  let saved = {};
  try {
    if (existsSync(STUDIO_PREFS_PATH)) {
      saved = JSON.parse(readFileSync(STUDIO_PREFS_PATH, 'utf8'));
    }
  } catch {}
  return sanitizeStudioPrefs(saved, DEFAULT_PREFS);
}

export async function buildUserCustomJs({ writeToRepo = true, allowPrebuilt = false } = {}) {
  const preferPrebuilt = process.env.MAGA_USE_PREBUILT === '1';
  if (allowPrebuilt && existsSync(REPO_USER_JS)) {
    let esbuildMod = null;
    if (!preferPrebuilt && existsSync(DESKTOP_ENTRY_FILE)) {
      try {
        esbuildMod = await loadEsbuild();
      } catch {
        esbuildMod = null;
      }
    }
    if (preferPrebuilt || !esbuildMod) {
      const code = readFileSync(REPO_USER_JS, 'utf8');
      if (code.trim()) {
        new Script(code);
        return { code, bytes: Buffer.byteLength(code, 'utf8'), prebuilt: true };
      }
    }
  }

  const esbuild = await loadEsbuild();
  const bundled = await esbuild.build({
    banner: { js: JS_BEGIN },
    footer: { js: JS_END },
    define: PICKER_HOST_DEFINE,
    entryPoints: [DESKTOP_ENTRY_FILE],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['chrome126'],
    charset: 'utf8',
    minify: true,
    legalComments: 'none',
  });
  const compiled = (bundled.outputFiles?.[0]?.text || '').trim();
  if (!compiled) {
    throw new Error('esbuild produced an empty bundle for desktop/entry.mjs');
  }
  const code = compiled + '\n';
  new Script(code);
  if (writeToRepo) {
    writeFileSync(REPO_USER_JS, code, 'utf8');
  }
  return { code, bytes: Buffer.byteLength(code, 'utf8'), prebuilt: false };
}

export async function buildStudioBundle({ allowPrebuilt = true } = {}) {
  const { code: jsBlock } = await buildUserCustomJs({ writeToRepo: false, allowPrebuilt });
  const prefs = loadUserCapsulePrefs();
  const combinedCss =
    STYLE_FILES.map((file) => {
      const raw = readFileSync(path.join(STYLES_DIR, file), 'utf8');
      const body = stripCssComments(raw);
      return `/* --- studio/styles/${file} --- */\n${body}`;
    }).join('\n\n') + `\n\n/* --- studio/styles/sentinel --- */\n:root { ${STUDIO_CSS_SENTINEL}: 1; }`;

  const cssBlock = `${CSS_BEGIN}\n${combinedCss}\n${CSS_END}\n`;

  return { jsBlock, cssBlock, prefs };
}

export function applyStudioBlocksToContent({ baseCss = '', jsBlock = '', cssBlock = '' } = {}) {
  let cleanCss = String(baseCss || '');
  for (let prev = ''; prev !== cleanCss; ) {
    prev = cleanCss;
    cleanCss = stripBlock(cleanCss, CSS_BEGIN, CSS_END);
  }
  return {
    jsText: jsBlock,
    cssText: `${cleanCss.replace(/\s+$/, '')}\n\n${cssBlock}`,
  };
}

export async function composeStudioUserFiles({ repoRoot = REPO_ROOT, allowPrebuilt = true, prebuiltBundle = null } = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const userCssPath = path.join(resolvedRoot, 'user', 'custom.css');
  const baseCss = existsSync(userCssPath) ? readFileSync(userCssPath, 'utf8') : '';
  const studioBundle = prebuiltBundle || (await buildStudioBundle({ allowPrebuilt }));
  const { jsBlock, cssBlock, prefs } = studioBundle;
  const { jsText, cssText } = applyStudioBlocksToContent({ baseCss, jsBlock, cssBlock });
  return { jsText, cssText, jsBlock, cssBlock, prefs };
}

function stripAllBlocks(content, beginMarker, endMarker) {
  let out = String(content ?? '');
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = stripBlock(out, beginMarker, endMarker);
  }
  return out;
}

export function stripStudioBlocksOnly() {
  if (existsSync(TARGET_CUSTOM_JS)) {
    const raw = stripAllBlocks(readFileSync(TARGET_CUSTOM_JS, 'utf8'), JS_BEGIN, JS_END);
    writeAtomicUtf8(TARGET_CUSTOM_JS, raw);
  }
  if (existsSync(TARGET_CUSTOM_CSS)) {
    const raw = stripAllBlocks(readFileSync(TARGET_CUSTOM_CSS, 'utf8'), CSS_BEGIN, CSS_END);
    writeAtomicUtf8(TARGET_CUSTOM_CSS, raw);
  }
}

export async function deployStudio({ allowNonMain = false, force = false, mode = 'deploy', metaPath, prebuiltBundle = null } = {}) {
  if (!existsSync(TARGET_CUSTOM_JS) || !existsSync(TARGET_CUSTOM_CSS)) {
    throw new Error(
      `Anti-Claude user directory not initialized at ${TARGET_USER_DIR}. Run "node studio/cli.mjs install" first.`
    );
  }

  const guard = evaluateDeployGuard(REPO_ROOT, { allowNonMain, force, mode, metaPath });
  if (!guard.allowed) {
    throw new Error(guard.reason);
  }

  const remotePwa = await buildRemotePwa({ allowPrebuilt: true });
  const { jsBlock, cssBlock, prefs } = prebuiltBundle || await buildStudioBundle();
  new Script(jsBlock);
  const baseCss = existsSync(REPO_USER_CSS)
    ? readFileSync(REPO_USER_CSS, 'utf8')
    : readFileSync(TARGET_CUSTOM_CSS, 'utf8');
  const { jsText, cssText } = applyStudioBlocksToContent({ baseCss, jsBlock, cssBlock });

  writeAtomicUtf8(TARGET_CUSTOM_JS, jsText);
  writeAtomicUtf8(TARGET_CUSTOM_CSS, cssText);

  const baseDir = path.join(STATE_DIR, 'base');
  const installStatePath = path.join(STATE_DIR, 'install-state.json');
  if (existsSync(baseDir) && existsSync(installStatePath)) {
    try {
      const installState = JSON.parse(readFileSync(installStatePath, 'utf8'));
      if (
        installState &&
        typeof installState === 'object' &&
        installState.files &&
        typeof installState.files === 'object'
      ) {
        let stateDirty = false;
        for (const [fname, content] of [
          ['custom.js', jsText],
          ['custom.css', cssText],
        ]) {
          if (installState.files[fname] && typeof installState.files[fname] === 'object') {
            writeAtomicUtf8(path.join(baseDir, fname), content);
            installState.files[fname].deployedSha = createHash('sha256').update(content).digest('hex');
            stateDirty = true;
          }
        }
        if (stateDirty) {
          writeAtomicUtf8(installStatePath, `${JSON.stringify(installState, null, 2)}\n`);
        }
      }
    } catch {}
  }

  const deployedFrom = writeDeployMeta(REPO_ROOT, metaPath, { preview: Boolean(guard.preview) });

  return {
    ok: true,
    action: 'deployed',
    customJsPath: TARGET_CUSTOM_JS,
    customCssPath: TARGET_CUSTOM_CSS,
    studioPrefsPath: STUDIO_PREFS_PATH,
    jsBytes: Buffer.byteLength(jsBlock, 'utf8'),
    cssBytes: Buffer.byteLength(cssBlock, 'utf8'),
    remotePwa,
    deployedFrom,
    ...(guard.warnings.length ? { deployWarnings: guard.warnings } : {}),
    prefs,
  };
}

export function rollbackStudio() {
  stripStudioBlocksOnly();
  const baseDir = path.join(STATE_DIR, 'base');
  const installStatePath = path.join(STATE_DIR, 'install-state.json');
  if (existsSync(baseDir) && existsSync(installStatePath)) {
    try {
      const installState = JSON.parse(readFileSync(installStatePath, 'utf8'));
      if (
        installState &&
        typeof installState === 'object' &&
        installState.files &&
        typeof installState.files === 'object'
      ) {
        let stateDirty = false;
        for (const [fname, beginMarker, endMarker] of [
          ['custom.js', JS_BEGIN, JS_END],
          ['custom.css', CSS_BEGIN, CSS_END],
        ]) {
          const basePath = path.join(baseDir, fname);
          if (installState.files[fname] && typeof installState.files[fname] === 'object' && existsSync(basePath)) {
            const stripped = stripAllBlocks(readFileSync(basePath, 'utf8'), beginMarker, endMarker);
            writeAtomicUtf8(basePath, stripped);
            installState.files[fname].deployedSha = createHash('sha256').update(stripped).digest('hex');
            stateDirty = true;
          }
        }
        if (stateDirty) {
          writeAtomicUtf8(installStatePath, `${JSON.stringify(installState, null, 2)}\n`);
        }
      }
    } catch {}
  }
  return { ok: true, action: 'rolled_back' };
}

export async function buildRemotePwa({ outDir = REMOTE_PWA_DIST, allowPrebuilt = false } = {}) {
  const prebuiltAssets = ['index.html', 'app.js', 'styles.css', 'manifest.webmanifest', 'sw.js'];
  const preferPrebuilt = process.env.MAGA_USE_PREBUILT === '1';
  if (allowPrebuilt && prebuiltAssets.every((f) => existsSync(path.join(outDir, f)))) {
    let esbuildMod = null;
    if (!preferPrebuilt && existsSync(DESKTOP_ENTRY_FILE)) {
      try {
        esbuildMod = await loadEsbuild();
      } catch {
        esbuildMod = null;
      }
    }
    if (preferPrebuilt || !esbuildMod) {
      const appCode = readFileSync(path.join(outDir, 'app.js'), 'utf8');
      if (appCode.trim()) {
        new Script(appCode);
        const files = Object.fromEntries(
          prebuiltAssets.map((f) => [f, readFileSync(path.join(outDir, f)).byteLength])
        );
        return { ok: true, outDir, prebuilt: true, files };
      }
    }
  }

  if (!existsSync(REMOTE_PWA_ENTRY)) {
    throw new Error(`Missing remote PWA entry point at ${REMOTE_PWA_ENTRY}`);
  }
  if (!existsSync(REMOTE_PWA_CSS)) {
    throw new Error(`Missing remote PWA stylesheet at ${REMOTE_PWA_CSS}`);
  }

  const esbuild = await loadEsbuild();
  const bundled = await esbuild.build({
    entryPoints: [REMOTE_PWA_ENTRY],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['chrome126', 'safari17'],
    minify: true,
    keepNames: false,
    legalComments: 'none',
  });
  const compiledJs = (bundled.outputFiles?.[0]?.text || '').trim();
  if (!compiledJs) {
    throw new Error('esbuild produced an empty bundle for remote/pwa/src/app.mjs');
  }
  const jsOut = `/* AGY Studio Remote PWA — compiled from remote/pwa/src/app.mjs */\n${compiledJs}\n`;
  new Script(jsOut);

  if (!existsSync(REMOTE_PWA_CSS)) {
    throw new Error(`Missing remote PWA stylesheet at ${REMOTE_PWA_CSS}`);
  }
  const cssBundled = await esbuild.build({
    entryPoints: [REMOTE_PWA_CSS],
    bundle: true,
    write: false,
    minify: true,
    legalComments: 'none',
  });
  const cssOut = cssBundled.outputFiles?.[0]?.text || '';
  if (!cssOut.trim()) {
    throw new Error('esbuild produced an empty CSS bundle for remote/pwa/src/styles.css');
  }
  if (cssOut.includes(':has(')) {
    throw new Error('remote/pwa/src/styles.css must not contain :has() selectors');
  }
  if (cssOut.includes('height: 100dvh') || cssOut.includes('height:100dvh')) {
    throw new Error('remote/pwa/src/styles.css must avoid height: 100dvh');
  }

  mkdirSync(outDir, { recursive: true });

  const jsDest = path.join(outDir, 'app.js');
  const cssDest = path.join(outDir, 'styles.css');
  writeFileSync(jsDest, jsOut, 'utf8');
  writeFileSync(cssDest, cssOut, 'utf8');

  const staticFileNames = ['index.html', 'manifest.webmanifest', 'sw.js'];
  const binaryStaticFiles = ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png'];
  const staticSources = {};
  for (const staticFile of staticFileNames) {
    const src = path.join(REMOTE_PWA_DIR, staticFile);
    if (!existsSync(src)) {
      throw new Error(`Missing remote PWA static asset at ${src}`);
    }
    staticSources[staticFile] = readFileSync(src, 'utf8');
  }

  const buildHash = createHash('sha256')
    .update(jsOut)
    .update('\0')
    .update(cssOut)
    .update('\0')
    .update(staticSources['index.html'])
    .update('\0')
    .update(staticSources['sw.js'])
    .update('\0')
    .update(staticSources['manifest.webmanifest'])
    .digest('hex')
    .slice(0, 8);

  const files = {
    'app.js': Buffer.byteLength(jsOut, 'utf8'),
    'styles.css': Buffer.byteLength(cssOut, 'utf8'),
  };

  for (const staticFile of staticFileNames) {
    const src = path.join(REMOTE_PWA_DIR, staticFile);
    const dst = path.join(outDir, staticFile);
    if (staticFile === 'index.html') {
      const htmlSrc = staticSources['index.html']
        .replace('href="/styles.css"', `href="/styles.css?v=${buildHash}"`)
        .replace('src="/app.js"', `src="/app.js?v=${buildHash}"`);
      writeFileSync(dst, htmlSrc, 'utf8');
    } else if (staticFile === 'sw.js') {
      const swSrc = staticSources['sw.js'].replace(
        /const CACHE_NAME = ['"][^'"]+['"];/,
        `const CACHE_NAME = 'maga-remote-shell-${buildHash}';`
      );
      writeFileSync(dst, swSrc, 'utf8');
    } else {
      copyFileSync(src, dst);
    }
    files[staticFile] = readFileSync(dst).byteLength;
  }

  for (const iconFile of binaryStaticFiles) {
    const src = path.join(REMOTE_PWA_DIR, iconFile);
    if (!existsSync(src)) continue;
    const dst = path.join(outDir, iconFile);
    copyFileSync(src, dst);
    files[iconFile] = readFileSync(dst).byteLength;
  }

  const wpSrcDir = path.join(REMOTE_PWA_DIR, 'wallpapers');
  if (existsSync(wpSrcDir)) {
    const wpOutDir = path.join(outDir, 'wallpapers');
    mkdirSync(wpOutDir, { recursive: true });
    for (const name of readdirSync(wpSrcDir)) {
      if (!/\.(?:jpe?g|webp|png)$/i.test(name)) continue;
      const src = path.join(wpSrcDir, name);
      const dst = path.join(wpOutDir, name);
      copyFileSync(src, dst);
      files[`wallpapers/${name}`] = readFileSync(dst).byteLength;
    }
  }

  return {
    ok: true,
    outDir,
    prebuilt: false,
    buildHash,
    files,
  };
}
