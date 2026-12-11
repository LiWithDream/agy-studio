/**
 * Antigravity CLI (`agy`) detection, statusline script deployment, and uninstall
 * restoration extracted from `install.mjs`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  AGY_CLI_DIR,
  AGY_CLI_SETTINGS_JSON,
  AGY_CLI_STATUSLINE_FILE,
  AGY_CLI_STATUSLINE_NAME,
  AGY_DIR,
  BACKUP_DIR,
  BASE_DIR,
  HOME,
  INCOMING_DIR,
  LOCAL_SAVE_DIR,
  NO_CLI,
  REPO_ROOT,
  clone,
  deepEqual,
  isPlainObject,
  readJsonSafe,
  readTextSafe,
  sha256Text,
  stableNodePath,
  writeFileAtomic,
  writeJsonAtomic,
} from './paths.mjs';

export function findAgyCliBinary() {
  if (NO_CLI) return null;
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(cmd, ['agy'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch {}
  const fallbacks =
    process.platform === 'win32'
      ? [
          path.join(HOME, '.gemini', 'bin', 'agy.exe'),
          path.join(HOME, '.gemini', 'bin', 'agy.cmd'),
          path.join(HOME, '.local', 'bin', 'agy.exe'),
          path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'npm', 'agy.cmd'),
        ]
      : [
          path.join(HOME, '.gemini', 'bin', 'agy'),
          path.join(HOME, '.local', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy',
        ];
  for (const p of fallbacks) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function detectAntigravityCli() {
  const configDirExists = fs.existsSync(AGY_CLI_DIR);
  const settingsExists = fs.existsSync(AGY_CLI_SETTINGS_JSON);
  const binary = findAgyCliBinary();
  let version = null;
  if (binary) {
    try {
      const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binary);
      const execCmd = isWinBatch ? 'cmd.exe' : binary;
      const execArgs = isWinBatch ? ['/d', '/c', binary, '--version'] : ['--version'];
      version =
        execFileSync(execCmd, execArgs, {
          encoding: 'utf8',
          timeout: 2000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim() || null;
    } catch {}
  }
  const settings = settingsExists ? readJsonSafe(AGY_CLI_SETTINGS_JSON, null) : null;
  const statusLineInstalled = fs.existsSync(AGY_CLI_STATUSLINE_FILE);
  const statusLineEnabled = Boolean(
    settings?.statusLine?.enabled === true &&
      String(settings?.statusLine?.command || '').includes(AGY_CLI_STATUSLINE_NAME)
  );
  return {
    detected: Boolean(binary || configDirExists),
    binary,
    version,
    configDir: AGY_CLI_DIR,
    configDirExists,
    settingsExists,
    statusLineInstalled,
    statusLineEnabled,
  };
}

export function buildCliStatusLineCommand(nodePath = stableNodePath(), scriptPath = AGY_CLI_STATUSLINE_FILE) {
  return `"${nodePath}" "${scriptPath}"`;
}

function deployCliStatusLineScript(text, state) {
  writeFileAtomic(AGY_CLI_STATUSLINE_FILE, text);
  try {
    fs.chmodSync(AGY_CLI_STATUSLINE_FILE, 0o755);
  } catch {}
  writeFileAtomic(path.join(BASE_DIR, AGY_CLI_STATUSLINE_NAME), text);
  state.cli.statusLineScript.deployedSha = sha256Text(text);
  fs.rmSync(path.join(INCOMING_DIR, AGY_CLI_STATUSLINE_NAME), { force: true });
}

export function installCliLayer(
  state,
  { sourceRoot = REPO_ROOT, overwriteLocal = false, allowSettingsEnable = true } = {}
) {
  state.cli = state.cli || {};
  if (state.options.cliStatusLine === false) {
    return { skipped: 'disabled_by_option' };
  }
  const srcPath = path.join(sourceRoot, 'cli', 'statusline.mjs');
  const srcText = readTextSafe(srcPath);
  if (srcText === null) {
    return { error: 'cli_statusline_source_missing' };
  }

  fs.mkdirSync(AGY_CLI_DIR, { recursive: true });
  const localText = readTextSafe(AGY_CLI_STATUSLINE_FILE);
  let scriptAction = 'unchanged';
  let conflict = false;

  if (!state.cli.statusLineScript) {
    const bakPath = path.join(BACKUP_DIR, AGY_CLI_STATUSLINE_NAME);
    const baseText = readTextSafe(path.join(BASE_DIR, AGY_CLI_STATUSLINE_NAME));
    if (fs.existsSync(bakPath) || baseText !== null) {
      state.cli.statusLineScript = {
        existedBefore: fs.existsSync(bakPath),
        deployedSha: baseText !== null ? sha256Text(baseText) : '',
      };
    } else {
      if (localText !== null) {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        fs.writeFileSync(bakPath, localText, 'utf8');
      }
      state.cli.statusLineScript = { existedBefore: localText !== null, deployedSha: '' };
      deployCliStatusLineScript(srcText, state);
      scriptAction = 'created';
    }
  }
  if (scriptAction !== 'created') {
    if (localText === null) {
      deployCliStatusLineScript(srcText, state);
      scriptAction = 'updated';
    } else if (localText === srcText) {
      if (readTextSafe(path.join(BASE_DIR, AGY_CLI_STATUSLINE_NAME)) !== srcText) {
        deployCliStatusLineScript(srcText, state);
      }
      scriptAction = 'unchanged';
    } else {
      const baseText = readTextSafe(path.join(BASE_DIR, AGY_CLI_STATUSLINE_NAME));
      const localUntouched =
        baseText !== null ? localText === baseText : sha256Text(localText) === state.cli.statusLineScript.deployedSha;
      if (localUntouched) {
        deployCliStatusLineScript(srcText, state);
        scriptAction = 'updated';
      } else if (overwriteLocal) {
        writeFileAtomic(
          path.join(LOCAL_SAVE_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${AGY_CLI_STATUSLINE_NAME}`),
          localText
        );
        deployCliStatusLineScript(srcText, state);
        scriptAction = 'overwritten';
      } else if (baseText === srcText) {
        scriptAction = 'unchanged (local edits kept)';
      } else {
        writeFileAtomic(path.join(INCOMING_DIR, AGY_CLI_STATUSLINE_NAME), srcText);
        scriptAction = 'conflict';
        conflict = true;
      }
    }
  }

  const cmd = buildCliStatusLineCommand();
  const settingsExisted = fs.existsSync(AGY_CLI_SETTINGS_JSON);
  let cfg = {};
  if (settingsExisted) {
    const parsed = readJsonSafe(AGY_CLI_SETTINGS_JSON, null);
    if (!isPlainObject(parsed)) {
      return { script: scriptAction, conflict, settings: { error: 'invalid_json', path: AGY_CLI_SETTINGS_JSON } };
    }
    cfg = parsed;
  }

  const currentStatusLine = cfg.statusLine;
  const isOurs = String(currentStatusLine?.command || '').includes(AGY_CLI_STATUSLINE_NAME);
  const hasCustomOverride = Boolean(currentStatusLine && !isOurs);
  let settingsAction = 'unchanged';

  if (allowSettingsEnable) {
    if (state.cli.settings && hasCustomOverride && !overwriteLocal) {
      /* Preserve user-configured custom statusLine on re-install unless --overwrite-local is passed */
      settingsAction = 'user_override_respected';
    } else {
      if (!state.cli.settings) {
        state.cli.settings = {
          existedBefore: settingsExisted,
          changed: true,
          hadStatusLine: Object.prototype.hasOwnProperty.call(cfg, 'statusLine'),
          beforeStatusLine: clone(cfg.statusLine),
          deployedCommand: cmd,
        };
      } else {
        if (hasCustomOverride) {
          try {
            writeFileAtomic(
              path.join(LOCAL_SAVE_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-cli-statusline.json`),
              `${JSON.stringify({ statusLine: currentStatusLine }, null, 2)}\n`
            );
          } catch {}
        }
        state.cli.settings.changed = true;
        state.cli.settings.deployedCommand = cmd;
      }
      const desired = { type: 'command', command: cmd, enabled: true };
      if (!deepEqual(cfg.statusLine, desired)) {
        cfg.statusLine = desired;
        writeJsonAtomic(AGY_CLI_SETTINGS_JSON, cfg);
        settingsAction = settingsExisted ? 'updated' : 'created';
      }
    }
  } else if (isOurs && currentStatusLine?.enabled === true && currentStatusLine.command !== cmd) {
    cfg.statusLine = Object.assign({}, currentStatusLine, { command: cmd });
    writeJsonAtomic(AGY_CLI_SETTINGS_JSON, cfg);
    if (state.cli.settings) state.cli.settings.deployedCommand = cmd;
    settingsAction = 'command_refreshed';
  } else if (!isOurs) {
    settingsAction = 'user_override_respected';
  }

  return {
    script: scriptAction,
    scriptPath: AGY_CLI_STATUSLINE_FILE,
    conflict,
    settings: { action: settingsAction, path: AGY_CLI_SETTINGS_JSON },
  };
}

export function restoreCliLayer(state, sharedSaveDir = null) {
  const out = { script: 'not_managed', settings: 'not_managed', savedLocalEdits: [] };
  const cliState = state?.cli;
  if (!cliState || (!cliState.statusLineScript && !cliState.settings)) return out;

  if (cliState.settings?.changed && fs.existsSync(AGY_CLI_SETTINGS_JSON)) {
    const cfg = readJsonSafe(AGY_CLI_SETTINGS_JSON, null);
    if (isPlainObject(cfg)) {
      const currentCmd = String(cfg.statusLine?.command || '');
      if (currentCmd.includes(AGY_CLI_STATUSLINE_NAME)) {
        if (cliState.settings.hadStatusLine) {
          cfg.statusLine = clone(cliState.settings.beforeStatusLine);
          writeJsonAtomic(AGY_CLI_SETTINGS_JSON, cfg);
          out.settings = 'restored';
        } else {
          delete cfg.statusLine;
          if (cliState.settings.existedBefore === false && Object.keys(cfg).length === 0) {
            fs.rmSync(AGY_CLI_SETTINGS_JSON, { force: true });
            out.settings = 'removed';
          } else {
            writeJsonAtomic(AGY_CLI_SETTINGS_JSON, cfg);
            out.settings = 'statusline_removed';
          }
        }
      } else {
        out.settings = 'user_override_kept';
      }
    }
  }

  const scriptEntry = cliState.statusLineScript;
  if (scriptEntry) {
    const cur = readTextSafe(AGY_CLI_STATUSLINE_FILE);
    const base = readTextSafe(path.join(BASE_DIR, AGY_CLI_STATUSLINE_NAME));
    if (cur !== null && base !== null && cur !== base) {
      const saveDir =
        sharedSaveDir || path.join(AGY_DIR, `anti-claude-uninstall-saved-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      fs.mkdirSync(saveDir, { recursive: true });
      const savedPath = path.join(saveDir, AGY_CLI_STATUSLINE_NAME);
      fs.writeFileSync(savedPath, cur, 'utf8');
      out.savedLocalEdits.push(savedPath);
    }
    const bak = path.join(BACKUP_DIR, AGY_CLI_STATUSLINE_NAME);
    if (scriptEntry.existedBefore === true && fs.existsSync(bak)) {
      fs.copyFileSync(bak, AGY_CLI_STATUSLINE_FILE);
      out.script = 'restored';
    } else if (scriptEntry.existedBefore === false) {
      fs.rmSync(AGY_CLI_STATUSLINE_FILE, { force: true });
      out.script = 'removed';
    } else {
      out.script = 'kept';
    }
  }

  return out;
}
