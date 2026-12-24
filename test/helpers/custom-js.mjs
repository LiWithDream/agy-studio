import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildUserCustomJs } from '../../studio/build.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CUSTOM_JS_PATH = path.join(REPO, 'user', 'custom.js');
const FRESHNESS_DIRS = ['desktop', path.join('studio', 'shared'), path.join('studio', 'styles')];
const FRESHNESS_FILES = [path.join('core', 'runtime.js'), path.join('studio', 'build.mjs')];

let cachedSrc = null;
let cachedScript = null;

function hasNewerMtimeInDir(absDir, targetMtimeMs) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const abs = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      if (hasNewerMtimeInDir(abs, targetMtimeMs)) return true;
    } else if (entry.isFile()) {
      try {
        if (fs.statSync(abs).mtimeMs > targetMtimeMs) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

export function isCustomJsFresh(builtPath = CUSTOM_JS_PATH) {
  let builtMtimeMs;
  try {
    builtMtimeMs = fs.statSync(builtPath).mtimeMs;
  } catch {
    return false;
  }
  for (const relFile of FRESHNESS_FILES) {
    try {
      if (fs.statSync(path.join(REPO, relFile)).mtimeMs > builtMtimeMs) return false;
    } catch {
      // Ignore optional file absence
    }
  }
  for (const relDir of FRESHNESS_DIRS) {
    if (hasNewerMtimeInDir(path.join(REPO, relDir), builtMtimeMs)) return false;
  }
  return true;
}

export async function loadCustomJsSource() {
  if (cachedSrc !== null) return cachedSrc;
  if (isCustomJsFresh(CUSTOM_JS_PATH)) {
    cachedSrc = fs.readFileSync(CUSTOM_JS_PATH, 'utf8');
  } else {
    const { code } = await buildUserCustomJs({ writeToRepo: false });
    cachedSrc = code;
  }
  return cachedSrc;
}

export function loadCustomJsSourceSync() {
  if (cachedSrc !== null) return cachedSrc;
  if (!isCustomJsFresh(CUSTOM_JS_PATH)) {
    throw new Error('user/custom.js is missing or stale; run npm run build:user');
  }
  cachedSrc = fs.readFileSync(CUSTOM_JS_PATH, 'utf8');
  return cachedSrc;
}

export async function loadCustomJsScript() {
  if (cachedScript) return cachedScript;
  const src = await loadCustomJsSource();
  cachedScript = new vm.Script(src, { filename: 'user/custom.js' });
  return cachedScript;
}

export function loadCustomJsScriptSync() {
  if (cachedScript) return cachedScript;
  const src = loadCustomJsSourceSync();
  cachedScript = new vm.Script(src, { filename: 'user/custom.js' });
  return cachedScript;
}

export function evalCustomJsInDom(dom, script = loadCustomJsScriptSync()) {
  return script.runInContext(dom.getInternalVMContext());
}
