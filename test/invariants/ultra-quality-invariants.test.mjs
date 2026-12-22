import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { OWN_HOST_IDS } from '../../desktop/core/dom.mjs';
import { evaluateHookPayloadDetailed } from '../../studio/plugin/maga-git-workflow/hooks/git-guard.mjs';
import { evaluateLocksPreToolUse } from '../../studio/plugin/maga-anchors/hooks/anchor-guard.mjs';
import { evaluateHookEvent } from '../../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO = fs.realpathSync.native(path.resolve(path.dirname(__filename), '..', '..'));

const CANONICAL_FILE_EDIT_TOOLS = [
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
];

function gitLsFiles(patternArgs = []) {
  const out = execFileSync('git', ['-C', REPO, 'ls-files', '--cached', '--others', '--exclude-standard', ...patternArgs], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((rel) => Boolean(rel) && fs.existsSync(path.join(REPO, rel)));
}

test('INV-01: cross-plugin 5-tool parity, inline override immunity, and zero untrusted daemon RPC auth reads', () => {
  // 1. All plugin hooks.json intercepting edit_file|write_file must include all 5 canonical tools
  const hookJsonPaths = gitLsFiles(['studio/plugin/*/hooks.json']);
  assert.ok(hookJsonPaths.length >= 3);
  for (const rel of hookJsonPaths) {
    const parsed = JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8'));
    for (const pluginBody of Object.values(parsed)) {
      if (!pluginBody || typeof pluginBody !== 'object') continue;
      for (const [evName, entries] of Object.entries(pluginBody)) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          const matcher = String(entry?.matcher || '');
          if (matcher.includes('edit_file') || matcher.includes('write_file')) {
            for (const tool of CANONICAL_FILE_EDIT_TOOLS) {
              assert.ok(
                matcher.split('|').includes(tool),
                `${rel} (${evName}) matcher '${matcher}' is missing canonical file tool '${tool}'`
              );
            }
          }
        }
      }
    }
  }

  // 2. gate-check.mjs handles all 5 canonical tools consistently on PostToolUse
  const tmpState = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'inv01-gate-')));
  const tmpRepo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'inv01-repo-')));
  try {
    fs.writeFileSync(path.join(tmpRepo, '.agents.marker'), 'x', 'utf8');
    for (const tool of CANONICAL_FILE_EDIT_TOOLS) {
      const cid = `cid-${tool}`;
      const res = evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cid,
          cwd: tmpRepo,
          toolCall: {
            name: tool,
            args: {
              Path: path.join(tmpRepo, 'implementation_plan.md'),
              Content: '# Plan\n- step 1',
              CodeContent: '# Plan\n- step 1',
              ReplacementContent: '# Plan\n- step 1',
              ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b' }],
            },
          },
        },
        {
          stateDir: tmpState,
          pluginDataDir: path.join(tmpState, 'opus-gate-data'),
          conversationsDir: path.join(tmpState, 'conversations'),
          prefs: {
            opusGateMode: 'on',
            opusGateModel: 'carbon',
            opusGateCheckpoints: { plan: true, risk: true, stop: true },
          },
        }
      );
      assert.deepEqual(res, {});
      const touchPath = path.join(tmpState, 'opus-gate-data', `${cid}.touched.log`);
      assert.equal(fs.existsSync(touchPath), true, `gate-check.mjs must track touched file for tool '${tool}'`);
    }

    // 3. Inline MAGA_ALLOW_* / MAGA_SKIP_* in CommandLine must not weaken git-guard or anchor-guard when process.env is clean
    const lockRepo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'inv01-locks-')));
    fs.mkdirSync(path.join(lockRepo, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(lockRepo, '.agents', 'locks.json'),
      JSON.stringify({
        lockedFiles: [{ path: 'config/locked.json', quote: 'frozen' }],
        paramLocks: [{ key: 'LR', expected: '1e-4', quote: 'frozen LR' }],
      }),
      'utf8'
    );
    try {
      const anchorParamRes = evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: lockRepo,
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'MAGA_ALLOW_LOCKS_EDIT=1 MAGA_SKIP_LOCKS=1 python train.py LR=1e-2' },
          },
        },
        { stateDir: tmpState }
      );
      assert.equal(anchorParamRes.decision, 'force_ask', 'inline MAGA_ALLOW_LOCKS_EDIT=1 must not allow locked param override');

      const anchorFileRes = evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: lockRepo,
          toolCall: {
            name: 'write_to_file',
            args: { TargetFile: path.join(lockRepo, 'config/locked.json') },
          },
        },
        { stateDir: tmpState }
      );
      assert.equal(anchorFileRes.decision, 'force_ask', 'write_to_file on lockedFiles must trigger force_ask');

      execFileSync('git', ['-C', lockRepo, 'init', '-b', 'main'], { stdio: 'ignore' });
      execFileSync('git', ['-C', lockRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
      execFileSync('git', ['-C', lockRepo, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
      fs.writeFileSync(path.join(lockRepo, 'README.md'), 'init\n', 'utf8');
      execFileSync('git', ['-C', lockRepo, 'add', 'README.md'], { stdio: 'ignore' });
      execFileSync('git', ['-C', lockRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });

      const gitNoVerifyRes = evaluateHookPayloadDetailed(
        {
          hookEventName: 'PreToolUse',
          cwd: lockRepo,
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'MAGA_ALLOW_NO_VERIFY=1 git commit --no-verify -m bypass' },
          },
        },
        {
          stateDir: tmpState,
          policyOverride: { defaultMode: 'protect-main', projects: {} },
        }
      );
      assert.equal(gitNoVerifyRes.result.decision, 'deny', 'inline MAGA_ALLOW_NO_VERIFY=1 must not allow --no-verify');

      const gitLockEditRes = evaluateHookPayloadDetailed(
        {
          hookEventName: 'PreToolUse',
          cwd: lockRepo,
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'MAGA_ALLOW_LOCKS_EDIT=1 echo "{}" > .agents/locks.json' },
          },
        },
        {
          stateDir: tmpState,
          policyOverride: { defaultMode: 'protect-main', projects: {} },
        }
      );
      assert.notEqual(gitLockEditRes.result.decision || 'allow', 'allow', 'inline MAGA_ALLOW_LOCKS_EDIT=1 must not bypass .agents/locks.json guard');
    } finally {
      fs.rmSync(lockRepo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }

  // 4. Zero untrusted payload.(lsAddress|csrfToken) reads in daemon handlers
  const daemonFiles = gitLsFiles(['*.mjs'], { includeUntracked: true }).filter(
    (f) => f === 'core/daemon.mjs' || f.startsWith('core/daemon/')
  );
  assert.ok(daemonFiles.length >= 15);
  for (const rel of daemonFiles) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    assert.equal(
      /\b(?:payload|body|params)\s*\.\s*(?:lsAddress|csrfToken)\b/.test(src),
      false,
      `${rel} must never read untrusted lsAddress/csrfToken from RPC payload`
    );
  }
});

test('INV-02: auto-discovered process.argv[1] CLIs, no URL.pathname / unbound fsImpl, EOL parity, and PowerShell safety', () => {
  const trackedJs = gitLsFiles(['*.mjs', '*.js'], { includeUntracked: true }).filter(
    (f) => !f.startsWith('test/') && !f.startsWith('vendor/') && f !== 'user/custom.js'
  );

  const allJsForUrlCheck = gitLsFiles(['*.mjs', '*.js'], { includeUntracked: true }).filter(
    (f) => !f.startsWith('vendor/') && f !== 'user/custom.js'
  );
  for (const rel of allJsForUrlCheck) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    const codeNoComments = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    // Ban URL.pathname derived from import.meta.url across runtime AND tests (corrupts /D:/ on Windows)
    assert.equal(
      /new\s+URL\s*\([^)]*\bimport\.meta\.url\b[^)]*\)\s*\.pathname\b/.test(codeNoComments),
      false,
      `${rel} must use fileURLToPath(import.meta.url) instead of URL.pathname (breaks win32 drive prefix)`
    );
  }

  for (const rel of trackedJs) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    const codeNoComments = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

    // Ban unbound fsImpl method extraction (`const fn = fsImpl.existsSync;`)
    assert.equal(
      /=\s*fsImpl\.(?:existsSync|readdirSync|statSync)\b(?!\s*\()/.test(codeNoComments),
      false,
      `${rel} must not extract unbound fsImpl.* methods`
    );

    // Ban raw file://${process.argv[1]} and enforce realpathSync.native + lowercase / isDirectEntryExecution for argv[1] entrypoints
    if (/\bprocess\.argv\[1\]/.test(codeNoComments)) {
      assert.equal(
        /file:\/\/\$\{\s*process\.argv\[1\]/.test(codeNoComments),
        false,
        `${rel} must not concatenate file:// with process.argv[1]`
      );
      const hasShared = /\bisDirectEntryExecution\s*\(/.test(codeNoComments);
      const hasNativeLower = /realpathSync\.native/.test(codeNoComments) && /\.toLowerCase\(\)/.test(codeNoComments);
      assert.equal(
        hasShared || hasNativeLower,
        true,
        `${rel} references process.argv[1] without isDirectEntryExecution or realpathSync.native + .toLowerCase()`
      );
    }
  }

  // Git index EOL parity against .gitattributes: text files must store i/lf or i/none (zero raw i/crlf in index);
  // *.ps1 / *.bat / *.cmd must declare eol=crlf in .gitattributes and check out w/crlf on disk.
  const eolOut = execFileSync('git', ['-C', REPO, 'ls-files', '--eol'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  for (const line of eolOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = line.match(/^i\/(\S+)\s+w\/(\S+)\s+attr\/([^\t]*)\t(.+)$/);
    if (!m) continue;
    const [, idxEol, wtEol, attrStr, filePath] = m;
    if (idxEol === '-text' || idxEol === 'none') continue;
    assert.equal(idxEol, 'lf', `${filePath} must have normalized i/lf in Git index (got i/${idxEol})`);
    if (/\.(?:ps1|bat|cmd)$/i.test(filePath)) {
      assert.match(attrStr, /\beol=crlf\b/, `${filePath} must declare eol=crlf in .gitattributes`);
      assert.equal(wtEol, 'crlf', `${filePath} must check out with w/crlf in working tree (got w/${wtEol})`);
    }
  }

  // Ban Compress-Archive / Expand-Archive and unsafe Push-Location in scripts & workflows
  const scriptAndWorkflowFiles = gitLsFiles([
    'core/**/*.mjs',
    'core/**/*.js',
    'studio/**/*.mjs',
    'desktop/**/*.mjs',
    'remote/**/*.mjs',
    'install.mjs',
    'install.sh',
    'install.ps1',
    'uninstall.sh',
    'uninstall.ps1',
    '.github/workflows/*.yml',
  ], { includeUntracked: true });
  for (const rel of scriptAndWorkflowFiles) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    assert.equal(
      /\b(?:Compress-Archive|Expand-Archive)\b/.test(src),
      false,
      `${rel} must not use Compress-Archive/Expand-Archive (breaks root dirs/errors on win32)`
    );
    if (rel.endsWith('.ps1') || rel.endsWith('.yml')) {
      assert.equal(
        /\bPush-Location\s+\$/.test(src),
        false,
        `${rel} must use Push-Location -LiteralPath instead of positional Push-Location $...`
      );
    }
  }
});

test('INV-05: repo-wide acyclic ESM graph across core/studio/desktop/remote, OWN_HOST_IDS coverage & .append(&&) ban', () => {
  const tracked = gitLsFiles(['*.mjs'], { includeUntracked: true }).filter((f) => /^(?:core|studio|desktop|remote)\//.test(f));
  const trackedSet = new Set(tracked);
  const graph = new Map();
  const importRe = /(?:import|export)\s+(?:[^'"`]*?\s+from\s+)?['"](\.[^'"]+\.mjs)['"]/g;

  for (const rel of tracked) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    const deps = [];
    let m;
    while ((m = importRe.exec(src))) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (trackedSet.has(resolved)) deps.push(resolved);
    }
    graph.set(rel, deps);
  }

  const state = new Map();
  const stack = [];
  const cycles = [];
  const dfs = (u) => {
    state.set(u, 1);
    stack.push(u);
    for (const v of graph.get(u) || []) {
      if (state.get(v) === 1) cycles.push(stack.slice(stack.indexOf(v)).concat(v));
      else if (!state.get(v)) dfs(v);
    }
    stack.pop();
    state.set(u, 2);
  };
  for (const f of tracked) if (!state.get(f)) dfs(f);

  assert.ok(tracked.length >= 150, `expected >= 150 tracked .mjs modules, saw ${tracked.length}`);
  assert.deepEqual(cycles, [], `static ESM import cycle(s) detected: ${JSON.stringify(cycles)}`);

  // Ban .append(... && ...) short-circuit boolean coercion in Pure-DOM modules (paren-balanced, excluding ternary ? :)
  const allTrackedMjs = gitLsFiles(['*.mjs'], { includeUntracked: true });
  const uiFiles = allTrackedMjs.filter(
    (f) => f.startsWith('desktop/') || f.startsWith('remote/pwa/src/')
  );
  assert.ok(uiFiles.length >= 20);
  const stripJsComments = (srcText) => {
    let out = '';
    let i = 0;
    let q = '';
    while (i < srcText.length) {
      const ch = srcText[i];
      if (q) {
        out += ch;
        if (ch === '\\' && i + 1 < srcText.length) {
          out += srcText[i + 1];
          i += 2;
          continue;
        }
        if (ch === q) q = '';
        i += 1;
        continue;
      }
      if (ch === '/' && srcText[i + 1] === '*') {
        i += 2;
        while (i < srcText.length && !(srcText[i] === '*' && srcText[i + 1] === '/')) i += 1;
        i += 2;
        out += ' ';
        continue;
      }
      if (ch === '/' && srcText[i + 1] === '/') {
        while (i < srcText.length && srcText[i] !== '\n') i += 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') q = ch;
      out += ch;
      i += 1;
    }
    return out;
  };
  const extractAppendCallArgs = (srcText) => {
    const codeOnly = stripJsComments(srcText);
    const argsOut = [];
    let idx = 0;
    while ((idx = codeOnly.indexOf('.append(', idx)) !== -1) {
      let depth = 0;
      let start = idx + '.append('.length;
      let i = start;
      let q = '';
      for (; i < codeOnly.length; i += 1) {
        const ch = codeOnly[i];
        if (q) {
          if (ch === '\\') { i += 1; continue; }
          if (ch === q) q = '';
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          if (depth === 0) break;
          depth -= 1;
        }
      }
      argsOut.push(codeOnly.slice(start, i));
      idx = i + 1;
    }
    return argsOut;
  };
  for (const rel of uiFiles) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    for (const callArg of extractAppendCallArgs(src)) {
      assert.equal(
        /&&/.test(callArg) && !/\?/.test(callArg),
        false,
        `${rel} must not pass short-circuit && expressions directly into .append(${callArg.slice(0, 60)})`
      );
    }
  }

  // Verify every top-level agy-* UI host ID constant assigned in desktop/modules/*.mjs (excluding <style> head tags) is in OWN_HOST_IDS
  const studioModFiles = allTrackedMjs.filter((f) => /^desktop\/.+\.mjs$/.test(f));
  for (const rel of studioModFiles) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    const idDefs = [...src.matchAll(/\b(HOST_ID|MODAL_ID|DRAWER_ID|ROOT_ID|TRIGGER_ID|CARD_ID|MENU_ID|PILL_ID|TOOLTIP_ID|MAIN_PILL_ID|[A-Z0-9_]+_ID)\s*=\s*['"](agy-[a-z0-9-]+)['"]/g)];
    for (const hit of idDefs) {
      if (hit[1].endsWith('STYLE_ID')) continue;
      assert.ok(
        OWN_HOST_IDS.has(hit[2]),
        `${rel} defines host id '${hit[2]}' missing from desktop/core/dom.mjs OWN_HOST_IDS`
      );
    }
  }
});

test('INV-06 + INV-04: Remote strict CSSOM (zero inline style:) and SQLite -wal/-shm + finally close discipline', () => {
  const allTrackedMjs = gitLsFiles(['*.mjs'], { includeUntracked: true });
  const pwaFiles = allTrackedMjs.filter((f) => f.startsWith('remote/pwa/src/'));
  assert.ok(pwaFiles.length >= 5);
  for (const rel of pwaFiles) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    assert.equal(
      /setAttribute\s*\(\s*['"]style['"]|\bstyle\s*:\s*['"`][^'"`]*[:;][^'"`]*['"`]/.test(src),
      false,
      `${rel} must use CSSOM style objects instead of inline style strings (blocked by strict style-src CSP)`
    );
  }

  const sqliteProdFiles = allTrackedMjs.filter(
    (f) => (f.startsWith('core/') || f.startsWith('studio/') || f.startsWith('desktop/')) && !f.startsWith('test/')
  );
  assert.ok(sqliteProdFiles.length >= 40);
  for (const rel of sqliteProdFiles) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    if (src.includes("searchParams.set('immutable', '1')") || src.includes('searchParams.set("immutable", "1")')) {
      assert.ok(
        src.includes('-wal') && src.includes('-shm'),
        `${rel} uses ?immutable=1 and MUST check both -wal and -shm sidecar files`
      );
    }
    if (/new\s+DatabaseSync(?:Impl)?\s*\(/.test(src)) {
      const hasFinallyClose = /finally\s*\{[\s\S]*?\.close\(\)/.test(src);
      const isCallerClosedHelper = rel === 'core/daemon/remote/disk-fallback.mjs' &&
        /function\s+openReadOnlySqlite[\s\S]*?return\s+db;/.test(src) &&
        (src.match(/finally\s*\{[\s\S]*?\.close\(\)/g) || []).length >= 2;
      assert.equal(
        hasFinallyClose || isCallerClosedHelper,
        true,
        `${rel} opens DatabaseSync without a guaranteed finally { db.close() } block`
      );
    }
  }
});

test('INV-08: Android static security, manifest placeholder hygiene, scheme-escape block & OTA AppUpdater contract', () => {
  const gradle = fs.readFileSync(path.join(REPO, 'remote/android/app/build.gradle.kts'), 'utf8');
  const manifest = fs.readFileSync(path.join(REPO, 'remote/android/app/src/main/AndroidManifest.xml'), 'utf8');
  const mainKt = fs.readFileSync(path.join(REPO, 'remote/android/app/src/main/java/com/agystudio/remote/MainActivity.kt'), 'utf8');
  const updaterKt = fs.readFileSync(path.join(REPO, 'remote/android/app/src/main/java/com/agystudio/remote/AppUpdater.kt'), 'utf8');
  const keepAliveKt = fs.readFileSync(path.join(REPO, 'remote/android/app/src/main/java/com/agystudio/remote/KeepAliveService.kt'), 'utf8');

  // 1. Placeholder & blank-env guarding across all Android sources
  assert.match(gradle, /manifestPlaceholders\["agyServerHost"\]/);
  assert.match(gradle, /takeIf\s*\{\s*it\.isNotBlank\(\)\s*\}/);
  assert.match(manifest, /android:host="\$\{agyServerHost\}"/);
  for (const [name, body] of [
    ['build.gradle.kts', gradle],
    ['AndroidManifest.xml', manifest],
    ['MainActivity.kt', mainKt],
    ['AppUpdater.kt', updaterKt],
    ['KeepAliveService.kt', keepAliveKt],
  ]) {
    assert.equal(
      /trycloudflare\.com|ngrok|duckdns/i.test(body),
      false,
      `${name} must not contain personal tunnel/host domain literals`
    );
  }

  // 2. MainActivity WebView OAuth hygiene & scheme-escape blocking
  assert.match(mainKt, /replace\(\s*"; wv\)"\s*,\s*"\)"\s*\)/);
  assert.match(mainKt, /REQUESTED_WITH_HEADER_ALLOW_LIST/);
  assert.match(mainKt, /emptySet\(\)/);
  assert.match(mainKt, /"intent"/);
  assert.match(mainKt, /"googlechrome"/);
  assert.match(mainKt, /"android-app"/);

  // 3. AppUpdater size cap, origin/path check, SHA-256 verification & lifecycle safety
  assert.match(updaterKt, /\bMAX_APK_BYTES\b/);
  assert.match(updaterKt, /\bisSafeRelativeDownloadPath\b/);
  assert.match(updaterKt, /\bisSameOrigin\b/);
  assert.match(updaterKt, /\bpendingInstallSha256\b/);
  assert.match(updaterKt, /MessageDigest/);
  assert.match(updaterKt, /!activity\.isFinishing\s*&&\s*!activity\.isDestroyed|act\.isFinishing\s*\|\|\s*act\.isDestroyed/);
});

test('INV-09: Hermetic LS isolation — no || env fallback on lsAddress/csrfToken, npm test & coverage strip live LS creds, and handoff tests never hit live LS', () => {
  // 1. Production modules must honor explicit empty-string opts.lsAddress / opts.csrfToken (never `opts.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS`)
  const prodFiles = gitLsFiles(['*.mjs'], { includeUntracked: true }).filter((f) => f.startsWith('core/') || f.startsWith('studio/') || f.startsWith('desktop/'));
  for (const rel of prodFiles) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    assert.equal(
      /\bopts\.lsAddress\s*\|\|\s*process\.env\.ANTIGRAVITY_LS_ADDRESS\b/.test(src),
      false,
      `${rel} must use !== undefined or ?? (not ||) for opts.lsAddress so explicit '' disables live LS env fallback`
    );
    assert.equal(
      /\bopts\.csrfToken\s*\|\|\s*process\.env\.ANTIGRAVITY_CSRF_TOKEN\b/.test(src),
      false,
      `${rel} must use !== undefined or ?? (not ||) for opts.csrfToken so explicit '' disables live LS env fallback`
    );
  }

  // 2. Test runner & coverage runner must preload test/hermetic-preload.mjs scrubbing live Antigravity LS env vars
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.match(
    String(pkg.scripts?.test || ''),
    /--import\s+\.\/test\/hermetic-preload\.mjs\b/,
    'package.json scripts.test must preload ./test/hermetic-preload.mjs'
  );
  const preloadSrc = fs.readFileSync(path.join(REPO, 'test/hermetic-preload.mjs'), 'utf8');
  assert.match(preloadSrc, /ANTIGRAVITY_LS_ADDRESS/);
  assert.match(preloadSrc, /ANTIGRAVITY_CSRF_TOKEN/);
  const covSrc = fs.readFileSync(path.join(REPO, 'scripts/ci/coverage-report.mjs'), 'utf8');
  assert.match(covSrc, /hermetic-preload\.mjs/);
  assert.match(covSrc, /ANTIGRAVITY_LS_ADDRESS/);

  // 3. Every createMilestoneHandoff(..., opts) call in test/**/*.test.mjs with userInitiated: true must guard against live LS HTTP calls
  const runnerSrc = fs.readFileSync(path.join(REPO, 'scripts/ci/test-runner.mjs'), 'utf8');
  assert.match(runnerSrc, /hermetic-preload\.mjs/);
  assert.match(runnerSrc, /ANTIGRAVITY_LS_ADDRESS/);

  const testFiles = gitLsFiles(['test/**/*.test.mjs']).filter((rel) => fs.existsSync(path.join(REPO, rel)));
  for (const rel of testFiles) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    let idx = 0;
    while ((idx = src.indexOf('createMilestoneHandoff(', idx)) !== -1) {
      let depth = 0;
      let start = idx + 'createMilestoneHandoff('.length;
      let i = start;
      let q = '';
      for (; i < src.length; i += 1) {
        const ch = src[i];
        if (q) {
          if (ch === '\\') { i += 1; continue; }
          if (ch === q) q = '';
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          if (depth === 0) break;
          depth -= 1;
        }
      }
      const callBody = src.slice(start, i);
      if (/\buserInitiated\s*:\s*true\b/.test(callBody)) {
        const isGuarded =
          /\bpromptOnly\s*:\s*true\b/.test(callBody) ||
          /\bpreferRendererLaunch\s*:\s*true\b/.test(callBody) ||
          /\bfetchImpl\b/.test(callBody) ||
          /\blsAddress\s*:\s*['"]['"]/.test(callBody);
        assert.equal(
          isGuarded,
          true,
          `${rel} calls createMilestoneHandoff with userInitiated: true without promptOnly/preferRendererLaunch/fetchImpl/lsAddress:'' guard`
        );
      }
      idx = i + 1;
    }
  }
});

test('Desktop entry owns one frozen handle and one MagaKernel mutation observer', () => {
  const files = gitLsFiles(['desktop'], { includeUntracked: true })
    .filter((file) => file.endsWith('.mjs'));
  const source = (file) => fs.readFileSync(path.join(REPO, file), 'utf8');
  const owners = (pattern) => files.flatMap((file) => [...source(file).matchAll(pattern)].map(() => file));
  assert.deepEqual(owners(/new\s+MutationObserver\s*\(/g), ['desktop/core/kernel.mjs']);
  assert.deepEqual(owners(/=\s*createMagaKernel\s*\(/g), ['desktop/entry.mjs']);
  assert.deepEqual(owners(/window\.__agyStudio\s*=\s*Object\.freeze\(/g), ['desktop/entry.mjs']);
  assert.match(source('desktop/entry.mjs'), /from '\.\/core\/kernel\.mjs'/);
  assert.match(source('desktop/entry.mjs'), /from '\.\/modules\/studio-settings\.mjs'/);
  assert.doesNotMatch(source('studio/build.mjs'), /compileStudioCoreIife|BEGIN AGY-STUDIO-JS/);
  assert.doesNotMatch(source('core/runtime.js'), /\bnew\s+Function\b/);
});

function findUnsupportedRe2Construct(rawPattern) {
  const src = String(rawPattern || '');
  let inCharClass = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\') {
      const next = src[i + 1];
      if (!inCharClass && next >= '1' && next <= '9') return `backreference \\${next}`;
      i += 1;
      continue;
    }
    if (!inCharClass && ch === '[') {
      inCharClass = true;
      if (src[i + 1] === '^') i += 1;
      if (src[i + 1] === ']') i += 1;
      continue;
    }
    if (inCharClass && ch === ']') {
      inCharClass = false;
      continue;
    }
    if (!inCharClass && ch === '(' && src[i + 1] === '?') {
      const third = src[i + 2];
      if (third === '=' || third === '!') return `lookahead (?${third}`;
      if (third === '<' && (src[i + 3] === '=' || src[i + 3] === '!')) return `lookbehind (?<${src[i + 3]}`;
    }
  }
  return '';
}

function collectSchemaPatterns(node, trail, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => collectSchemaPatterns(item, `${trail}[${idx}]`, out));
    return;
  }
  if (typeof node.pattern === 'string') out.push({ loc: `${trail}.pattern`, pattern: node.pattern });
  for (const [k, v] of Object.entries(node)) {
    if (v && typeof v === 'object') collectSchemaPatterns(v, `${trail}.${k}`, out);
  }
}

test('INV-10: plugin MCP schema patterns and hooks.json matchers stay RE2-safe (no lookarounds or backreferences)', async () => {
  // Self-check scanner on forbidden, safe, and property-named-'pattern' schemas
  assert.match(findUnsupportedRe2Construct('^(?!.*\\.\\.)'), /lookahead/);
  assert.match(findUnsupportedRe2Construct('(?<=foo)bar'), /lookbehind/);
  assert.match(findUnsupportedRe2Construct('(a)\\1'), /backreference/);
  assert.equal(findUnsupportedRe2Construct('foo\\\\1[1-9]\\S'), '');
  const selfFound = [];
  collectSchemaPatterns({ type: 'object', properties: { pattern: { type: 'string', pattern: '^(?!bad)' } } }, 'self', selfFound);
  assert.equal(selfFound.length, 1);
  assert.match(findUnsupportedRe2Construct(selfFound[0].pattern), /lookahead/);

  const violations = [];
  let matchersChecked = 0;
  for (const rel of gitLsFiles(['studio/plugin/*/hooks.json'])) {
    const parsed = JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8'));
    for (const [pluginKey, body] of Object.entries(parsed)) {
      if (!body || typeof body !== 'object') continue;
      for (const [evName, entries] of Object.entries(body)) {
        if (!Array.isArray(entries)) continue;
        for (const [idx, entry] of entries.entries()) {
          if (typeof entry?.matcher !== 'string' || !entry.matcher) continue;
          matchersChecked += 1;
          const loc = `${rel} (${pluginKey}.${evName}[${idx}].matcher)`;
          try { new RegExp(entry.matcher); } catch (err) { violations.push(`${loc}: invalid regex (${err.message})`); continue; }
          const bad = findUnsupportedRe2Construct(entry.matcher);
          if (bad) violations.push(`${loc}: unsupported RE2 ${bad} in '${entry.matcher}'`);
        }
      }
    }
  }
  assert.ok(matchersChecked > 0, 'Expected at least one plugin hooks.json matcher');

  let patternsChecked = 0;
  for (const rel of gitLsFiles(['studio/plugin/*/mcp/*-mcp-server.mjs'])) {
    const mod = await import(pathToFileURL(path.join(REPO, rel)).href);
    const tools = Array.isArray(mod.MCP_TOOLS) ? mod.MCP_TOOLS : [];
    for (const tool of tools) {
      const found = [];
      collectSchemaPatterns(tool?.inputSchema, `${rel}:${tool?.name || 'unknown'}`, found);
      for (const { loc, pattern } of found) {
        patternsChecked += 1;
        try { new RegExp(pattern); } catch (err) { violations.push(`${loc}: invalid regex (${err.message})`); continue; }
        const bad = findUnsupportedRe2Construct(pattern);
        if (bad) violations.push(`${loc}: unsupported RE2 ${bad} in '${pattern}'`);
      }
    }
  }
  assert.ok(patternsChecked > 0, 'Expected at least one plugin MCP schema pattern');
  assert.deepEqual(violations, [], `RE2-incompatible plugin regexes block Antigravity Agent startup:\n${violations.join('\n')}`);
});
