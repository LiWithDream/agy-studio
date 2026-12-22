import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const {
  buildWinCimCreateScript,
  decideBootstrapAutoRelaunchAction,
  parseWinLaunchExtraArgs,
  parseWinMainProcesses,
  quoteWinArg,
  quoteWinCommandLine,
  tokenizeWinCommandLine,
  waitForWinRelaunchReady,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'cdp-bootstrap-win.mjs')).href);

const {
  WIN_TASK_NAME,
  buildWinScheduledTaskXml,
  buildWinStartupVbs,
  encodePowerShellBase64,
  encodeUtf16LeWithBom,
  ensureWinCoreDaemon,
  findWinAntigravityDesktopExe,
  getWinAntigravityFingerprint,
  inspectWinCoreDaemon,
  isAntigravityDesktopExe,
  parseWinInternetSettingsReg,
  parseWinScheduledTaskXml,
  parseWinStartupVbs,
  readVersionFromAsar,
  stableWinNodePath,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'win-service.mjs')).href);

const { copyPathRecursiveSync, installWinHeadlessLogTee, isDirectEntryExecution, renameWithWinRetry } = await import(
  pathToFileURL(path.join(REPO, 'core', 'daemon', 'env.mjs')).href
);

const { buildWinFilePickerPsScript, buildWinFolderPickerPsScript } = await import(
  pathToFileURL(path.join(REPO, 'core', 'daemon', 'projects.mjs')).href
);

const {
  checkStopSignal,
  requestCooperativeStop,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'pid.mjs')).href);

const {
  extractGitInvocations,
  extractInlineShellString,
  extractWriteRedirectTargets,
  getShellSegmentWriteInfo,
  isGitBinary,
  resolveDirectoryChange,
  splitShellSegments,
  tokenizeSegment,
} = await import(
  pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-git-workflow', 'lib', 'shell-parser.mjs')).href
);

const {
  createRepoWorktreeCore,
  removeRepoWorktreeCore,
} = await import(
  pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-git-workflow', 'lib', 'worktree-core.mjs')).href
);

const {
  buildPinnedHooksJsonForPlugin,
  extractPluginHookNodeBin,
  formatPinnedHookCommand,
} = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'plugin-sync.mjs')).href);

const { buildPinnedOpusGateHooksJson } = await import(
  pathToFileURL(path.join(REPO, 'core', 'daemon', 'services', 'opus-gate-service.mjs')).href
);

const { evaluateHookEvent } = await import(
  pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'gate-check.mjs')).href
);

const { detectLandingAction } = await import(
  pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks', 'lib', 'git-landing.mjs')).href
);

const { renameWithWinRetry: renameAnchorWithWinRetry } = await import(
  pathToFileURL(path.join(REPO, 'studio', 'plugin', 'maga-anchors', 'hooks', 'anchor-guard.mjs')).href
);

const { evaluateDeployGuard } = await import(pathToFileURL(path.join(REPO, 'studio', 'deploy-meta.mjs')).href);

const { packRelease } = await import(pathToFileURL(path.join(REPO, 'studio', 'pack-release.mjs')).href);

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  }).trim();
}

function createTempGitRepo(branch = 'main') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-wt-repo-'));
  execFileSync('git', ['init', '-b', branch, dir], { stdio: 'ignore' });
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# hello\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
  return fs.realpathSync(dir);
}

const winOnly = { skip: process.platform !== 'win32' };

test('Windows CommandLineToArgvW tokenizer and quoter round-trip complex paths & flags', winOnly, () => {
  const cases = [
    [
      'C:\\Program Files (x86)\\Antigravity\\Antigravity.exe',
      '--proxy-server=http://127.0.0.1:7890',
      '--remote-debugging-port=0',
    ],
    [
      'C:\\Users\\张 三\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe',
      'C:\\repo with spaces\\trailing\\',
      'val"with"quotes',
      'meta%var^&!()',
      '',
    ],
  ];
  for (const argv of cases) {
    const cmdLine = quoteWinCommandLine(argv);
    const parsed = tokenizeWinCommandLine(cmdLine);
    assert.deepEqual(parsed, argv, `Round-trip failed for ${cmdLine}`);
  }
  assert.equal(quoteWinArg('C:\\no-spaces\\node.exe'), 'C:\\no-spaces\\node.exe');
});

test('parseWinLaunchExtraArgs strips exe and debug port while preserving proxy flags and detecting custom profiles', winOnly, () => {
  const normal = parseWinLaunchExtraArgs(
    '"C:\\Program Files\\Antigravity\\Antigravity.exe" --proxy-server http://127.0.0.1:7890 --remote-debugging-port=9222'
  );
  assert.deepEqual(normal.extraArgs, ['--proxy-server', 'http://127.0.0.1:7890']);
  assert.equal(normal.hasCustomProfile, false);
  assert.equal(normal.hasAmbiguousArgs, false);

  const custom = parseWinLaunchExtraArgs(
    '"C:\\Program Files\\Antigravity\\Antigravity.exe" --user-data-dir="C:\\Temp\\prof"'
  );
  assert.equal(custom.hasCustomProfile, true);

  const amb = parseWinLaunchExtraArgs('"C:\\Program Files\\Antigravity\\Antigravity.exe" nonexistent-arg');
  assert.equal(amb.hasAmbiguousArgs, true);
});

test('isAntigravityDesktopExe & parseWinMainProcesses distinguish Desktop from IDE and child processes', winOnly, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-app-'));
  try {
    const desktopDir = path.join(tmp, 'Local', 'Programs', 'Antigravity');
    const desktopExe = path.join(desktopDir, 'Antigravity.exe');
    fs.mkdirSync(path.join(desktopDir, 'resources'), { recursive: true });
    fs.writeFileSync(desktopExe, 'mz', 'utf8');
    fs.writeFileSync(path.join(desktopDir, 'resources', 'app.asar'), 'asar', 'utf8');
    fs.writeFileSync(path.join(desktopDir, 'resources', 'app-update.yml'), 'version: 2.33.1\n', 'utf8');

    const ideDir = path.join(tmp, 'IDE', 'Antigravity');
    const ideExe = path.join(ideDir, 'Antigravity.exe');
    fs.mkdirSync(path.join(ideDir, 'resources', 'app', 'out', 'vs'), { recursive: true });
    fs.writeFileSync(ideExe, 'mz', 'utf8');
    fs.writeFileSync(path.join(ideDir, 'resources', 'app', 'product.json'), '{"nameShort":"Antigravity"}', 'utf8');

    assert.equal(isAntigravityDesktopExe(desktopExe), true);
    assert.equal(isAntigravityDesktopExe(ideExe), false);
    assert.equal(
      isAntigravityDesktopExe(ideExe, { env: { AGY_APP_EXE: ideExe } }),
      true,
      'explicit AGY_APP_EXE override is honored'
    );

    const found = findWinAntigravityDesktopExe({
      home: tmp,
      env: { LOCALAPPDATA: path.join(tmp, 'Local'), ProgramFiles: path.join(tmp, 'PF') },
    });
    assert.equal(found, desktopExe);

    const fp = getWinAntigravityFingerprint({
      home: tmp,
      env: { LOCALAPPDATA: path.join(tmp, 'Local'), ProgramFiles: path.join(tmp, 'PF') },
    });
    assert.equal(fp.version, '2.33.1');
    assert.equal(fp.exePath, desktopExe);
    assert.match(fp.sig, /^2\.33\.1\|\d+:\d+$/);

    const nowMs = 1_700_000_050_000;
    const rawJson = JSON.stringify([
      {
        ProcessId: 101,
        ExecutablePath: ideExe,
        CommandLine: `"${ideExe}"`,
        CreatedMs: nowMs - 5000,
      },
      {
        ProcessId: 102,
        ExecutablePath: desktopExe,
        CommandLine: `"${desktopExe}" --type=renderer --field=1`,
        CreatedMs: nowMs - 5000,
      },
      {
        ProcessId: 103,
        ExecutablePath: desktopExe,
        CommandLine: `"${desktopExe}" --proxy-server=http://127.0.0.1:7890`,
        CreatedMs: nowMs - 6000,
      },
    ]);
    const procs = parseWinMainProcesses(rawJson, { nowMs });
    assert.equal(procs.length, 1);
    assert.equal(procs[0].pid, 103);
    assert.equal(procs[0].hasCdp, false);
    assert.equal(Math.round(procs[0].age), 6);
    assert.deepEqual(procs[0].extraArgs, ['--proxy-server=http://127.0.0.1:7890']);

    // Single object JSON returned by PowerShell ConvertTo-Json when only 1 process matches
    const single = parseWinMainProcesses(
      JSON.stringify({
        ProcessId: 204,
        ExecutablePath: desktopExe,
        CommandLine: `"${desktopExe}" --remote-debugging-port=0`,
        CreatedMs: nowMs - 4000,
      }),
      { nowMs }
    );
    assert.equal(single.length, 1);
    assert.equal(single[0].pid, 204);
    assert.equal(single[0].hasCdp, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('waitForWinRelaunchReady waits for exit & lockfile release, and launches anyway if lockfile times out', winOnly, async () => {
  let aliveChecks = 0;
  let lockChecks = 0;
  let opened = 0;
  const ok = await waitForWinRelaunchReady({
    targetPid: 4242,
    isProcessAlive: () => ++aliveChecks < 2,
    listMainProcs: async () => [],
    hasLockfile: () => ++lockChecks < 3,
    onReadyToOpen: async () => {
      opened += 1;
      return true;
    },
    sleepFn: async () => {},
    pollMs: 1,
    initialSettleMs: 0,
  });
  assert.deepEqual(ok, { relaunched: true });
  assert.equal(opened, 1);

  const lockedTimeout = await waitForWinRelaunchReady({
    targetPid: 4242,
    isProcessAlive: () => false,
    listMainProcs: async () => [],
    hasLockfile: () => true,
    onReadyToOpen: async () => {
      opened += 1;
      return true;
    },
    sleepFn: async () => {},
    nowFn: (() => {
      let t = 0;
      return () => (t += 3000);
    })(),
    lockTimeoutMs: 5000,
    pollMs: 1,
    initialSettleMs: 0,
  });
  assert.deepEqual(lockedTimeout, { relaunched: true, reason: 'lockfile_timeout_launched' });
  assert.equal(opened, 2);

  const exitTimeout = await waitForWinRelaunchReady({
    targetPid: 4242,
    isProcessAlive: () => true,
    listMainProcs: async () => [],
    hasLockfile: () => true,
    onReadyToOpen: async () => {
      opened += 1;
      return true;
    },
    sleepFn: async () => {},
    nowFn: (() => {
      let t = 0;
      return () => (t += 5000);
    })(),
    exitTimeoutMs: 4000,
    pollMs: 1,
    initialSettleMs: 0,
  });
  assert.deepEqual(exitTimeout, { relaunched: false, reason: 'exit_timeout' });
  assert.equal(opened, 2, 'must not launch duplicate instance when target process never exited');
});

test('Windows Scheduled Task XML, UTF-16LE BOM, VBS parser, CIM script, and Proxy reg parser work cleanly', winOnly, () => {
  const nodePath = 'C:\\Program Files\\nodejs\\node.exe';
  const daemonScript = 'C:\\Users\\张三\\AppData\\Local\\agy-studio\\core\\daemon.mjs';
  const userDir = 'C:\\Users\\张三\\.gemini\\antigravity\\anti-claude\\user';

  const xml = buildWinScheduledTaskXml({
    nodePath,
    daemonScript,
    userDir,
    userId: 'PC\\张三',
  });
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
  assert.match(xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
  assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xml, /<Hidden>true<\/Hidden>/);
  assert.match(xml, /<Interval>PT5M<\/Interval>/);
  assert.match(xml, /<Command>%SystemRoot%\\System32\\conhost\.exe<\/Command>/);
  assert.match(xml, /--headless &quot;/);

  const bomBuf = encodeUtf16LeWithBom(xml);
  assert.equal(bomBuf[0], 0xff);
  assert.equal(bomBuf[1], 0xfe);
  assert.equal(bomBuf.subarray(2).toString('utf16le'), xml);

  const parsedXml = parseWinScheduledTaskXml(xml);
  assert.equal(parsedXml.nodePath, nodePath);
  assert.equal(parsedXml.scriptPath, daemonScript);
  assert.equal(parsedXml.userDir, userDir);

  const vbs = buildWinStartupVbs(nodePath, daemonScript, userDir);
  const parsedVbs = parseWinStartupVbs(vbs);
  assert.equal(parsedVbs.nodePath, nodePath);
  assert.equal(parsedVbs.scriptPath, daemonScript);
  assert.equal(parsedVbs.userDir, userDir);

  const cimScript = buildWinCimCreateScript('"C:\\App\\Antigravity.exe" --remote-debugging-port=0', "C:\\O'Brien\\App");
  assert.match(cimScript, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
  assert.match(cimScript, /C:\\O''Brien\\App/);
  const b64 = encodePowerShellBase64(cimScript);
  assert.equal(Buffer.from(b64, 'base64').toString('utf16le'), cimScript);

  const regOut = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    AutoConfigURL  REG_SZ    http://127.0.0.1:7891/pac.js
`;
  assert.deepEqual(parseWinInternetSettingsReg(regOut), {
    httpEnabled: true,
    httpsEnabled: true,
    socksEnabled: false,
    pacEnabled: true,
    proxyServer: '127.0.0.1:7890',
    pacUrl: 'http://127.0.0.1:7891/pac.js',
  });
  assert.equal(WIN_TASK_NAME, 'AGYStudioDaemon');

  // Volta stable node path preference
  const fakeVoltaExec = 'C:\\Users\\alice\\AppData\\Local\\Volta\\tools\\image\\node\\22.14.0\\node.exe';
  const fakeVoltaShim = 'C:\\Users\\alice\\AppData\\Local\\Volta\\bin\\node.exe';
  assert.equal(
    stableWinNodePath(fakeVoltaExec, {
      env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      existsSync: (p) => p === fakeVoltaShim,
      realpathSync: (p) => p,
    }),
    fakeVoltaShim
  );

  // fnm ephemeral multishell junction must resolve to persistent realExec
  const fnmEphemeral = 'C:\\Users\\alice\\AppData\\Local\\fnm_multishells\\12345_1700000\\node.exe';
  const fnmReal = 'C:\\Users\\alice\\AppData\\Roaming\\fnm\\node-versions\\v22.14.0\\installation\\node.exe';
  assert.equal(
    stableWinNodePath(fnmEphemeral, {
      env: {},
      existsSync: () => false,
      realpathSync: (p) => (p === fnmEphemeral ? fnmReal : p),
    }),
    fnmReal
  );

  // ensureWinCoreDaemon ends lingering Running task before /Run and falls back if no PID appears
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-svc-'));
  try {
    const calls = [];
    const res = ensureWinCoreDaemon({
      nodePath,
      daemonScript,
      userDir: path.join(dir, 'user'),
      stateDir: dir,
      pidFile: path.join(dir, 'daemon.pid'),
      stopFile: path.join(dir, 'daemon-stop.signal'),
      metaFile: path.join(dir, 'win-daemon-meta.json'),
      vbsPath: path.join(dir, 'Daemon.vbs'),
      shortcutPath: path.join(dir, 'Shortcut.lnk'),
      createShortcut: false,
      waitPidTimeoutMs: 0,
      sleepFn: () => {},
      execFileSyncFn: (_cmd, args) => {
        calls.push(args[0]);
      },
      spawnDetachedFn: () => 9876,
    });
    assert.deepEqual(calls, ['/Create', '/End', '/Run']);
    assert.equal(res.pid, 9876);

    // inspectWinCoreDaemon recovers from OEM codepage replacement chars (\uFFFD) via meta fallback
    const goodMeta = path.join(dir, 'meta-oem.json');
    const fakeNode = path.join(dir, 'node.exe');
    const fakeDaemon = path.join(dir, 'daemon.mjs');
    fs.writeFileSync(fakeNode, '', 'utf8');
    fs.writeFileSync(fakeDaemon, '', 'utf8');
    fs.writeFileSync(
      goodMeta,
      JSON.stringify({ mode: 'schtasks', nodePath: fakeNode, scriptPath: fakeDaemon, userDir }),
      'utf8'
    );
    const mangledXml = xml.replace(daemonScript, 'C:\\Users\\\uFFFD\uFFFD\\daemon.mjs');
    const inspected = inspectWinCoreDaemon({
      pidFile: path.join(dir, 'missing.pid'),
      metaFile: goodMeta,
      vbsPath: path.join(dir, 'missing.vbs'),
      execFileSyncFn: () => mangledXml,
    });
    assert.equal(inspected.scriptPath, fakeDaemon);
    assert.equal(inspected.scriptExists, true);

    // renameWithWinRetry default maxAttempts (10) survives brief Defender locks
    let renameTries = 0;
    renameWithWinRetry('a', 'b', {
      platform: 'win32',
      backoffMs: 1,
      renameFn: () => {
        renameTries += 1;
        if (renameTries < 8) {
          const e = new Error('locked');
          e.code = 'EBUSY';
          throw e;
        }
      },
    });
    assert.equal(renameTries, 8);

    // fsImpl injection allows testing raw Win32 paths without touching host disk, while uninjected POSIX calls reject C:\ paths
    const memFiles = new Map();
    const mockFs = {
      existsSync: (p) => memFiles.has(p),
      mkdirSync: () => {},
      writeFileSync: (p, c) => memFiles.set(p, c),
      readFileSync: (p) => memFiles.get(p) || '',
      rmSync: (p) => memFiles.delete(p),
      readdirSync: () => [],
    };
    const mockRes = ensureWinCoreDaemon({
      nodePath,
      daemonScript,
      userDir,
      stateDir: 'C:\\Users\\张三\\.gemini\\antigravity\\anti-claude',
      pidFile: 'C:\\Users\\张三\\.gemini\\antigravity\\anti-claude\\daemon.pid',
      stopFile: 'C:\\Users\\张三\\.gemini\\antigravity\\anti-claude\\daemon-stop.signal',
      metaFile: 'C:\\Users\\张三\\.gemini\\antigravity\\anti-claude\\win-daemon-meta.json',
      vbsPath: 'C:\\Users\\张三\\Startup\\Daemon.vbs',
      shortcutPath: 'C:\\Users\\张三\\Start Menu\\AGY.lnk',
      createShortcut: false,
      waitPidTimeoutMs: 0,
      sleepFn: () => {},
      execFileSyncFn: () => {},
      spawnDetachedFn: () => 5555,
      fsImpl: mockFs,
    });
    assert.equal(mockRes.ok, true);
    assert.equal(mockRes.pid, 5555);
    assert.equal(memFiles.has('C:\\Users\\张三\\.gemini\\antigravity\\anti-claude\\win-daemon-meta.json'), true);

    if (process.platform !== 'win32') {
      assert.throws(
        () =>
          ensureWinCoreDaemon({
            nodePath,
            daemonScript,
            userDir,
            stateDir: 'C:\\Users\\张三\\.gemini\\antigravity\\anti-claude',
          }),
        /Refusing to write Windows path/
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cooperative stop signal matches target PID and invokes graceful stop handler', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-stop-'));
  try {
    const stopFile = path.join(dir, 'daemon-stop.signal');
    const pidFile = path.join(dir, 'daemon.pid');
    let stoppedCount = 0;

    requestCooperativeStop(99999999, { stopFile });
    assert.equal(
      checkStopSignal({
        stopFile,
        pidFile,
        onStop: () => {
          stoppedCount += 1;
        },
      }),
      false,
      'mismatched targetPid must be ignored'
    );
    assert.equal(fs.existsSync(stopFile), true);
    assert.equal(stoppedCount, 0);

    requestCooperativeStop(process.pid, { stopFile });
    assert.equal(
      checkStopSignal({
        stopFile,
        pidFile,
        onStop: () => {
          stoppedCount += 1;
        },
      }),
      true
    );
    assert.equal(stoppedCount, 1);
    assert.equal(fs.existsSync(stopFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shell-parser Windows dialect preserves backslashes, catches cmd/powershell inline git, and detects Windows mutators', () => {
  const winTokens = tokenizeSegment('"C:\\Users\\alice\\my repo\\" && git.exe status', null, 'win32');
  assert.equal(winTokens[0], 'C:\\Users\\alice\\my repo\\');

  const segs = splitShellSegments('cd /d "C:\\Users\\alice\\repo\\" && git.exe push --force origin main', 'win32');
  assert.equal(segs.length, 2);
  assert.equal(segs[0], 'cd /d "C:\\Users\\alice\\repo\\"');

  const invCmd = extractGitInvocations(
    'cmd.exe /d /c "git.exe push --force origin main"',
    'C:\\Users\\alice\\repo',
    'win32'
  );
  assert.equal(invCmd.length, 1);
  assert.equal(invCmd[0].subcommand, 'push');
  assert.deepEqual(invCmd[0].subArgs, ['--force', 'origin', 'main']);

  const psEncoded = encodePowerShellBase64('git reset --hard HEAD~1');
  const invPsEnc = extractGitInvocations(
    `powershell.exe -NoProfile -EncodedCommand ${psEncoded}`,
    'C:\\Users\\alice\\repo',
    'win32'
  );
  assert.equal(invPsEnc.length, 1);
  assert.equal(invPsEnc[0].subcommand, 'reset');

  assert.equal(isGitBinary('C:\\Program Files\\Git\\cmd\\git.exe', 'win32'), true);
  assert.equal(
    extractInlineShellString(['powershell.exe', '-NoProfile', '-Command', 'git status'], 'win32'),
    'git status'
  );
  assert.equal(getShellSegmentWriteInfo(['del', '/Q', 'foo.txt'], 'del /Q foo.txt', 'win32').mutating, true);
  assert.equal(
    getShellSegmentWriteInfo(['Remove-Item', '-Force', 'foo.txt'], 'Remove-Item -Force foo.txt', 'win32').mutating,
    true
  );
  assert.equal(
    getShellSegmentWriteInfo(['Set-Content', 'foo.txt', 'bar'], 'Set-Content foo.txt bar', 'win32').mutating,
    true
  );
  assert.deepEqual(extractWriteRedirectTargets('echo hi > C:\\temp\\out.txt > NUL', 'win32'), ['C:\\temp\\out.txt']);
});

test('removeRepoWorktreeCore unlinks node_modules link before git worktree remove and restores on failure', async () => {
  const mainRepo = createTempGitRepo('main');
  const wtParent = `${mainRepo}-wt`;
  try {
    const nmDir = path.join(mainRepo, 'node_modules', 'dummy-pkg');
    fs.mkdirSync(nmDir, { recursive: true });
    fs.writeFileSync(path.join(nmDir, 'index.js'), 'export default 1;\n', 'utf8');

    const mainEntry = { realPath: mainRepo, branch: 'main', isMain: true };
    const created = await createRepoWorktreeCore(mainEntry, {
      type: 'feat',
      slug: 'safe-nm',
      baseBranch: 'main',
    });
    assert.equal(created.ok, true, created.error);

    const wtNm = path.join(created.worktreePath, 'node_modules');
    assert.equal(fs.lstatSync(wtNm).isSymbolicLink(), true);

    // Dirty worktree -> removeRepoWorktreeCore fails, but MUST restore node_modules link
    fs.writeFileSync(path.join(created.worktreePath, 'dirty.txt'), 'dirty\n', 'utf8');
    const failedRm = await removeRepoWorktreeCore(
      mainEntry,
      [{ realPath: created.worktreePath, path: created.worktreePath, branch: 'feat/safe-nm', isMain: false }],
      { worktreePath: created.worktreePath }
    );
    assert.equal(failedRm.ok, false);
    assert.equal(fs.lstatSync(wtNm).isSymbolicLink(), true, 'junction/symlink restored when remove fails');

    // Clean worktree -> remove succeeds and primary node_modules remains completely intact
    fs.rmSync(path.join(created.worktreePath, 'dirty.txt'), { force: true });
    const okRm = await removeRepoWorktreeCore(
      mainEntry,
      [{ realPath: created.worktreePath, path: created.worktreePath, branch: 'feat/safe-nm', isMain: false }],
      { worktreePath: created.worktreePath, deleteBranch: true }
    );
    assert.equal(okRm.ok, true, okRm.detail);
    assert.equal(fs.existsSync(path.join(nmDir, 'index.js')), true, 'primary node_modules untouched');
  } finally {
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(mainRepo, { recursive: true, force: true });
  }
});

test('plugin-sync & opus-gate handle Windows paths with spaces, parens, and backslashes cleanly', () => {
  const shortCmd = formatPinnedHookCommand(
    'node ./hooks/gate-check.mjs',
    'C:\\Program Files (x86)\\nodejs\\node.exe',
    {
      platform: 'win32',
      resolveShortPathFn: () => 'C:\\PROGRA~2\\nodejs\\node.exe',
    }
  );
  assert.equal(shortCmd, 'C:\\PROGRA~2\\nodejs\\node.exe ./hooks/gate-check.mjs');
  assert.equal(
    extractPluginHookNodeBin('maga-opus-gate', {
      'maga-opus-gate': { Stop: [{ type: 'command', command: shortCmd }] },
    }),
    'C:\\PROGRA~2\\nodejs\\node.exe'
  );

  const quotedCmd = formatPinnedHookCommand(
    'node ./hooks/gate-check.mjs',
    'C:\\Program Files\\nodejs\\node.exe',
    { platform: 'win32', resolveShortPathFn: null }
  );
  assert.equal(quotedCmd, '"C:\\Program Files\\nodejs\\node.exe" ./hooks/gate-check.mjs');
  assert.equal(
    extractPluginHookNodeBin('maga-opus-gate', {
      'maga-opus-gate': { Stop: [{ type: 'command', command: quotedCmd }] },
    }),
    'C:\\Program Files\\nodejs\\node.exe'
  );

  const rawHooks = fs.readFileSync(path.join(REPO, 'studio', 'plugin', 'maga-opus-gate', 'hooks.json'), 'utf8');
  const pinnedHooks = JSON.parse(buildPinnedOpusGateHooksJson(rawHooks, 'C:\\nodejs\\node.exe'));
  assert.match(pinnedHooks['maga-opus-gate'].Stop[0].command, /node\.exe.*gate-check\.mjs/);
});

test('cdp-bootstrap decideBootstrapAutoRelaunchAction enforces autoRelaunch=false and CDP attach behavior, and evaluateDeployGuard reports platform daemon names', () => {
  assert.deepEqual(
    decideBootstrapAutoRelaunchAction({ enabled: false, autoRelaunch: true, port: 0, attachedCount: 0 }),
    { action: 'skip_poll', delayMs: 15000, reason: 'disabled' }
  );
  assert.deepEqual(
    decideBootstrapAutoRelaunchAction({ enabled: true, autoRelaunch: false, port: 0, attachedCount: 0 }),
    { action: 'skip_poll', delayMs: 6000, reason: 'auto_relaunch_disabled_no_port' }
  );
  assert.deepEqual(
    decideBootstrapAutoRelaunchAction({ enabled: true, autoRelaunch: false, port: 9222, attachedCount: 0 }),
    { action: 'probe', delayMs: null, reason: 'ready' }
  );
  assert.deepEqual(
    decideBootstrapAutoRelaunchAction({
      enabled: true,
      autoRelaunch: false,
      port: 9222,
      attachedCount: 0,
      procs: [{ pid: 100, hasCdp: true }],
    }),
    { action: 'attach', delayMs: null, reason: 'cdp_ready' }
  );
  assert.deepEqual(
    decideBootstrapAutoRelaunchAction({
      enabled: true,
      autoRelaunch: false,
      port: 9222,
      attachedCount: 0,
      procs: [{ pid: 100, hasCdp: false }],
    }),
    { action: 'skip_relaunch', delayMs: 6000, reason: 'auto_relaunch_disabled' }
  );
  assert.deepEqual(
    decideBootstrapAutoRelaunchAction({
      enabled: true,
      autoRelaunch: true,
      port: 0,
      attachedCount: 0,
      procs: [{ pid: 100, hasCdp: false }],
    }),
    { action: 'check_relaunch', delayMs: null, reason: 'relaunch_eligible' }
  );

  const tmpRepo = createTempGitRepo('feat/win-preview-msg');
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-deploy-msg-'));
  try {
    const metaPath = path.join(tmpState, 'deploy-meta.json');
    const winGuard = evaluateDeployGuard(tmpRepo, { platform: 'win32', metaPath });
    assert.equal(winGuard.allowed, false);
    assert.match(winGuard.reason || '', /Windows daemon/);

    const macGuard = evaluateDeployGuard(tmpRepo, { platform: 'darwin', metaPath });
    assert.equal(macGuard.allowed, false);
    assert.match(macGuard.reason || '', /LaunchAgent daemon/);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('installWinHeadlessLogTee writes and rotates daemon.log on win32 without mutating global console', winOnly, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-logtee-'));
  const logFile = path.join(dir, 'daemon.log');
  try {
    const fakeConsole = { log: () => {}, warn: () => {}, error: () => {} };
    assert.equal(
      installWinHeadlessLogTee({ platform: 'darwin', logFile, targetConsole: fakeConsole }),
      false
    );
    assert.equal(fs.existsSync(logFile), false);

    const installed = installWinHeadlessLogTee({
      platform: 'win32',
      logFile,
      maxBytes: 64,
      targetConsole: fakeConsole,
    });
    assert.equal(installed, true);
    fakeConsole.log('[win-logtee-test]', 'hello');
    fakeConsole.warn('[win-logtee-test]', 'careful');
    fakeConsole.error('[win-logtee-test]', new Error('boom'));
    const content = fs.readFileSync(logFile, 'utf8');
    assert.match(content, /\[INFO\] \[win-logtee-test\] hello/);
    assert.match(content, /\[WARN\] \[win-logtee-test\] careful/);
    assert.match(content, /\[ERROR\] \[win-logtee-test\] .*boom/);

    // Exceeding maxBytes triggers rotation to daemon.log.prev on next install call
    fakeConsole.log('padding-line-to-exceed-64-bytes-threshold-for-rotation-check');
    const rotated = installWinHeadlessLogTee({
      platform: 'win32',
      logFile,
      maxBytes: 64,
      targetConsole: fakeConsole,
    });
    assert.equal(rotated, true);
    assert.equal(fs.existsSync(`${logFile}.prev`), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readVersionFromAsar and getWinAntigravityFingerprint extract version from non-Squirrel app.asar safely', winOnly, () => {
  const buildTestAsar = (filesMap) => {
    const chunks = [];
    let offset = 0;
    const files = {};
    for (const [name, content] of Object.entries(filesMap)) {
      const buf = Buffer.from(content, 'utf8');
      files[name] = { size: buf.length, offset: String(offset) };
      chunks.push(buf);
      offset += buf.length;
    }
    const headerJson = Buffer.from(JSON.stringify({ files }), 'utf8');
    const alignedLen = Math.ceil(headerJson.length / 4) * 4;
    const headerPickleSize = 8 + alignedLen;
    const hdr = Buffer.alloc(16);
    hdr.writeUInt32LE(4, 0);
    hdr.writeUInt32LE(headerPickleSize, 4);
    hdr.writeUInt32LE(headerPickleSize - 4, 8);
    hdr.writeUInt32LE(headerJson.length, 12);
    return Buffer.concat([hdr, headerJson, Buffer.alloc(alignedLen - headerJson.length), ...chunks]);
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-asar-'));
  try {
    const appDir = path.join(tmp, 'Local', 'Programs', 'Antigravity');
    const exePath = path.join(appDir, 'Antigravity.exe');
    const resDir = path.join(appDir, 'resources');
    const asarPath = path.join(resDir, 'app.asar');
    fs.mkdirSync(resDir, { recursive: true });
    fs.writeFileSync(exePath, 'mz', 'utf8');
    fs.writeFileSync(path.join(resDir, 'app-update.yml'), 'provider: generic\nurl: https://example.com\n', 'utf8');
    fs.writeFileSync(asarPath, buildTestAsar({ 'package.json': JSON.stringify({ name: 'antigravity', version: '2.34.0' }) }));

    const fp = getWinAntigravityFingerprint({
      home: tmp,
      env: { LOCALAPPDATA: path.join(tmp, 'Local'), ProgramFiles: path.join(tmp, 'PF') },
    });
    assert.equal(fp.version, '2.34.0');
    assert.match(fp.sig, /^2\.34\.0\|\d+:\d+$/);

    const badAsar = path.join(tmp, 'corrupt.asar');
    fs.writeFileSync(badAsar, 'asar', 'utf8');
    assert.equal(readVersionFromAsar(badAsar), null);
    assert.equal(readVersionFromAsar(path.join(tmp, 'missing.asar')), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('maga-opus-gate matches Windows backslash plan and high-risk paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-opus-'));
  const stateDir = path.join(root, 'state');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const studioPrefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json');
  try {
    fs.mkdirSync(proposalsDir, { recursive: true });
    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.writeFileSync(studioPrefsFile, JSON.stringify({ opusGateMode: 'semi' }), 'utf8');
    fs.writeFileSync(
      quotaStateFile,
      JSON.stringify({ schema: 1, updatedAt: 500_000, claude: { fiveHourRemainingPct: 80, weeklyRemainingPct: 80 } }),
      'utf8'
    );
    const opts = { stateDir, proposalsDir, pluginDataDir, studioPrefsFile, quotaStateFile, now: 1_000_000 };

    const planCid = 'win_plan_gate_01';
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: planCid,
        cwd: root,
        toolCall: {
          name: 'write_file',
          args: { Path: 'C:\\workspace\\proj\\implementation_plan.md', Content: '# Windows Plan' },
        },
      },
      opts
    );
    const planLog = fs.readFileSync(path.join(pluginDataDir, `${planCid}.touched.log`), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(planLog[0].isPlan, true);
    assert.ok(planLog[0].abs.includes('implementation_plan.md'));
    assert.equal(fs.existsSync(path.join(proposalsDir, `${planCid}.json`)), false);

    const riskCid = 'win_risk_gate_02';
    evaluateHookEvent(
      {
        hookEventName: 'PostToolUse',
        conversationId: riskCid,
        cwd: root,
        toolCall: {
          name: 'write_file',
          args: { Path: 'C:\\workspace\\proj\\core\\daemon.mjs', Content: 'export const ok = true;\n' },
        },
      },
      opts
    );
    const riskLog = fs.readFileSync(path.join(pluginDataDir, `${riskCid}.touched.log`), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(riskLog[0].hasCodeEdit, true);
    assert.ok(riskLog[0].abs.endsWith('daemon.mjs'));
    evaluateHookEvent(
      { hookEventName: 'Stop', conversationId: riskCid, terminationReason: 'NO_TOOL_CALL' },
      { ...opts, gitSummary: { changedFiles: 1, changedLines: 12, gitHighRisk: [], diffHash: 'win-risk-1' } }
    );
    const riskConv = JSON.parse(fs.readFileSync(path.join(pluginDataDir, `${riskCid}.json`), 'utf8'));
    assert.equal(riskConv.editEpoch, 1);
    assert.ok(riskConv.touchedAbsFiles.some((f) => f.endsWith('daemon.mjs')));
    assert.equal(fs.existsSync(path.join(pluginDataDir, `${riskCid}.touched.log`)), false);
    assert.equal(fs.existsSync(path.join(proposalsDir, `${riskCid}.json`)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shell-parser resolveDirectoryChange handles cd /d, Set-Location -Path, sl -LiteralPath, and Push-Location on win32', () => {
  assert.deepEqual(
    resolveDirectoryChange(['cd', '/d', 'D:\\Work\\repo'], 'C:\\Users\\alice', 'C:\\Prev', { platform: 'win32' }),
    { nextDir: 'D:\\Work\\repo', prevDir: 'C:\\Users\\alice' }
  );
  assert.deepEqual(
    resolveDirectoryChange(['Set-Location', '-Path', 'D:'], 'C:\\Users\\alice', 'C:\\Prev', { platform: 'win32' }),
    { nextDir: 'D:\\', prevDir: 'C:\\Users\\alice' }
  );
  assert.deepEqual(
    resolveDirectoryChange(['sl', '-LiteralPath', 'C:\\Temp\\proj\\..'], 'C:\\Users\\alice', 'C:\\Prev', {
      platform: 'win32',
    }),
    { nextDir: 'C:\\Temp', prevDir: 'C:\\Users\\alice' }
  );
  assert.deepEqual(
    resolveDirectoryChange(['Push-Location', 'C:\\Repo\\sub'], 'C:\\Users\\alice', 'C:\\Prev', { platform: 'win32' }),
    { nextDir: 'C:\\Repo\\sub', prevDir: 'C:\\Users\\alice' }
  );

  const psInv = extractGitInvocations(
    'Set-Location -Path "C:\\Users\\alice\\repo"; git status',
    'C:\\Users\\alice',
    'win32'
  );
  assert.equal(psInv.length, 1);
  assert.equal(psInv[0].targetDir, 'C:\\Users\\alice\\repo');
  assert.equal(psInv[0].subcommand, 'status');
});

test('projects chrome-geometry pure helpers distinguish Windows top menu bar and track sliver vs macOS layout', async () => {
  const { isTopMenuBarRect, isTopMenuBarAnchorRect, computeProjectsOverlayMetrics } = await import(
    pathToFileURL(path.join(REPO, 'desktop', 'modules', 'projects', 'chrome-geometry.mjs')).href
  );

  // Win32 full-width top menu bar (.bg-sidebar) vs left sidebar
  const winTopBar = { left: 0, top: 0, width: 1920, height: 30, right: 1920, bottom: 30 };
  const winSidebar = { left: 0, top: 30, width: 256, height: 1002, right: 256, bottom: 1032 };
  assert.equal(isTopMenuBarRect(winTopBar, 1920), true);
  assert.equal(isTopMenuBarAnchorRect(winTopBar, 1920), true);
  assert.equal(isTopMenuBarRect(winSidebar, 1920), false);
  assert.equal(isTopMenuBarAnchorRect(winSidebar, 1920), false);

  // macOS: no full-width top bar, full-height sidebar starts at top=0
  const macSidebar = { left: 0, top: 0, width: 260, height: 1000, right: 260, bottom: 1000 };
  assert.deepEqual(
    computeProjectsOverlayMetrics({ sidebarRect: macSidebar, topBarPx: 0, winW: 1440 }),
    { leftPx: 260, topPx: 0, collapsed: false, safeLeftPad: 24 }
  );

  // Win32 expanded: topPx=30, leftPx=256
  assert.deepEqual(
    computeProjectsOverlayMetrics({ sidebarRect: winSidebar, trackRect: winSidebar, topBarPx: 30, winW: 1920 }),
    { leftPx: 256, topPx: 30, collapsed: false, safeLeftPad: 24 }
  );

  // Win32 collapsing/collapsed sliver (track width <= 8px while inner sidebar still 256px) snaps cleanly to leftPx=0
  const winCollapsedTrack = { left: 0, top: 30, width: 3, height: 1002, right: 3, bottom: 1032 };
  assert.deepEqual(
    computeProjectsOverlayMetrics({ sidebarRect: winSidebar, trackRect: winCollapsedTrack, topBarPx: 30, winW: 1920 }),
    { leftPx: 0, topPx: 30, collapsed: true, safeLeftPad: 224 }
  );
});

function buildDomFromChromeFixture(fixture, { JSDOM, includeAnchors = true, trackWidthOverride = null, includeOverviewHost = true, includeToggleBtns = true } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const { window } = dom;
  const { document } = window;
  Object.defineProperty(window, 'innerWidth', { value: fixture.viewport.innerWidth, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: fixture.viewport.innerHeight, configurable: true });

  const patchRect = (el, r) => {
    const safe = r || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    el.getBoundingClientRect = () => ({ ...safe, x: safe.left, y: safe.top });
  };

  const sidebarNodes = [];
  for (const item of fixture.bgSidebars || []) {
    const sb = document.createElement(String(item.tag || 'div').toLowerCase());
    sb.className = (item.classes || ['bg-sidebar']).join(' ');
    if (item.testId) sb.setAttribute('data-testid', item.testId);
    patchRect(sb, item.rect);

    if (includeAnchors && item.anchors) {
      if (item.anchors.hasProjectsNav) {
        const nav = document.createElement('button');
        nav.id = 'ag-claude-projects-nav-btn';
        sb.appendChild(nav);
      }
      if (item.anchors.hasAutomationsBtn) {
        const btn = document.createElement('button');
        btn.setAttribute('data-testid', 'automations-button');
        sb.appendChild(btn);
      }
      if (item.anchors.hasProjectHeader) {
        const hdr = document.createElement('div');
        hdr.setAttribute('data-testid', 'project-header');
        sb.appendChild(hdr);
      }
    }

    let root = sb;
    for (const parentMeta of item.parentChain || []) {
      const wrap = document.createElement(String(parentMeta.tag || 'div').toLowerCase());
      if (parentMeta.overflow) wrap.style.overflow = parentMeta.overflow;
      if (parentMeta.overflowX) wrap.style.overflowX = parentMeta.overflowX;
      if (parentMeta.transition) wrap.style.transition = parentMeta.transition;
      const isTrack =
        parentMeta.overflow === 'hidden' ||
        parentMeta.overflowX === 'hidden' ||
        String(parentMeta.transition || '').includes('width');
      const rect =
        isTrack && typeof trackWidthOverride === 'number' && parentMeta.rect
          ? {
              ...parentMeta.rect,
              width: trackWidthOverride,
              right: parentMeta.rect.left + trackWidthOverride,
            }
          : parentMeta.rect;
      patchRect(wrap, rect);
      wrap.appendChild(root);
      root = wrap;
    }

    document.body.appendChild(root);
    sidebarNodes.push(sb);
  }

  let ovBtn = null;
  let auxBtn = null;
  if (includeToggleBtns && fixture.controls?.overviewToggleRect) {
    ovBtn = document.createElement('button');
    ovBtn.setAttribute('data-testid', 'toggle-overview-panel');
    patchRect(ovBtn, fixture.controls.overviewToggleRect);
    document.body.appendChild(ovBtn);
  }
  if (includeToggleBtns && fixture.controls?.auxToggleRect) {
    auxBtn = document.createElement('button');
    auxBtn.setAttribute('data-testid', 'toggle-aux-sidebar');
    patchRect(auxBtn, fixture.controls.auxToggleRect);
    document.body.appendChild(auxBtn);
  }
  if (includeOverviewHost && fixture.controls?.overviewPanelHostRect) {
    const host = document.createElement('div');
    host.setAttribute('data-testid', 'overview-panel-host');
    patchRect(host, fixture.controls.overviewPanelHostRect);
    document.body.appendChild(host);
  }

  return { dom, window, document, sidebarNodes, ovBtn, auxBtn };
}

test('dual-OS Chrome DOM geometry fixtures pass privacy hygiene and end-to-end JSDOM layout regression checks', async () => {
  const { JSDOM } = await import('jsdom');
  const geom = await import(
    pathToFileURL(path.join(REPO, 'desktop', 'modules', 'projects', 'chrome-geometry.mjs')).href
  );
  const { computeSettingsDrawerTopInset } = await import(
    pathToFileURL(path.join(REPO, 'desktop', 'modules', 'settings', 'constants.mjs')).href
  );

  const darwinPath = path.join(REPO, 'test', 'fixtures', 'darwin', 'chrome-layout.json');
  const win32Path = path.join(REPO, 'test', 'fixtures', 'win32', 'chrome-layout.json');
  const darwinRaw = fs.readFileSync(darwinPath, 'utf8');
  const win32Raw = fs.readFileSync(win32Path, 'utf8');

  // Strict privacy hygiene on committed fixtures
  const personalTokenRe = new RegExp(['miracle', 'li'].join('') + '|' + ['dark-unit', 'b0d1'].join('-') + '|/Users/|C:\\\\Users\\\\', 'i');
  for (const [label, raw] of [['darwin', darwinRaw], ['win32', win32Raw]]) {
    assert.equal(personalTokenRe.test(raw), false, `${label} fixture must not contain personal identifiers or home paths`);
  }

  const darwinFixture = JSON.parse(darwinRaw);
  const win32Fixture = JSON.parse(win32Raw);
  assert.equal(darwinFixture.schema, 1);
  assert.equal(darwinFixture.platform, 'darwin');
  assert.match(darwinFixture.hostVersion, /^\d+\.\d+/);
  assert.equal(win32Fixture.schema, 1);
  assert.equal(win32Fixture.platform, 'win32');
  assert.match(win32Fixture.hostVersion, /^\d+\.\d+/);

  // 1. Real macOS live fixture regression
  {
    const { window, document, ovBtn, auxBtn } = buildDomFromChromeFixture(darwinFixture, { JSDOM });
    assert.equal(geom.measureTopMenuBarHeight(document, window), 0);
    geom.syncWinTopBarCssVar(undefined, document, window);
    assert.equal(document.documentElement.style.getPropertyValue('--ag-win-top-bar'), '');

    const sb = geom.findLeftSidebarEl(document, window);
    assert.ok(sb, 'darwin fixture must resolve a left sidebar element');
    assert.equal(sb.getBoundingClientRect().top, 0);
    assert.ok(sb.getBoundingClientRect().width >= 200);
    assert.equal(sb.getBoundingClientRect().height, darwinFixture.viewport.innerHeight);

    const track = geom.findLeftSidebarTrackEl(sb, document, window);
    assert.ok(track && track !== sb, 'darwin fixture must resolve the width-animating ancestor track');
    assert.equal(
      geom.computeProjectsOverlayMetrics({
        sidebarRect: sb.getBoundingClientRect(),
        trackRect: track.getBoundingClientRect(),
        topBarPx: 0,
        winW: window.innerWidth,
      }).topPx,
      0
    );

    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.document = document;
    globalThis.window = window;
    try {
      const inset = computeSettingsDrawerTopInset(ovBtn, auxBtn);
      assert.ok(inset >= 48 && inset <= 96, `unexpected macOS settings drawer inset: ${inset}`);
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  }

  // 2. Windows 10/11 top-menu-bar fixture regression (anchors, fallback, collapsing track sliver, settings drawer)
  {
    const { window, document, ovBtn, auxBtn } = buildDomFromChromeFixture(win32Fixture, { JSDOM });
    assert.equal(geom.measureTopMenuBarHeight(document, window), 30);
    geom.syncWinTopBarCssVar(undefined, document, window);
    assert.equal(document.documentElement.style.getPropertyValue('--ag-win-top-bar'), '30px');

    const sb = geom.findLeftSidebarEl(document, window);
    assert.ok(sb, 'win32 fixture must resolve left sidebar rather than top menu bar');
    assert.equal(sb.getBoundingClientRect().top, 30);
    assert.equal(sb.getBoundingClientRect().width, 256);

    const track = geom.findLeftSidebarTrackEl(sb, document, window);
    assert.ok(track && track !== sb, 'win32 fixture must resolve width-animating sidebar track');
    assert.deepEqual(
      geom.computeProjectsOverlayMetrics({
        sidebarRect: sb.getBoundingClientRect(),
        trackRect: track.getBoundingClientRect(),
        topBarPx: geom.measureTopMenuBarHeight(document, window),
        winW: window.innerWidth,
      }),
      { leftPx: 256, topPx: 30, collapsed: false, safeLeftPad: 24 }
    );

    // Fallback path when anchor nodes are absent must still skip bgSidebars[0] (top menu bar)
    const noAnchors = buildDomFromChromeFixture(win32Fixture, { JSDOM, includeAnchors: false });
    const fallbackSb = geom.findLeftSidebarEl(noAnchors.document, noAnchors.window);
    assert.equal(fallbackSb?.getBoundingClientRect().width, 256);
    assert.equal(fallbackSb?.getBoundingClientRect().top, 30);

    // Collapsing track sliver (width=3px) snaps Projects overlay cleanly to leftPx=0 while preserving topPx=30
    const sliver = buildDomFromChromeFixture(win32Fixture, { JSDOM, trackWidthOverride: 3 });
    const sliverSb = geom.findLeftSidebarEl(sliver.document, sliver.window);
    const sliverTrack = geom.findLeftSidebarTrackEl(sliverSb, sliver.document, sliver.window);
    assert.deepEqual(
      geom.computeProjectsOverlayMetrics({
        sidebarRect: sliverSb.getBoundingClientRect(),
        trackRect: sliverTrack.getBoundingClientRect(),
        topBarPx: 30,
        winW: sliver.window.innerWidth,
      }),
      { leftPx: 0, topPx: 30, collapsed: true, safeLeftPad: 224 }
    );

    // Settings drawer top inset clears Windows 30px top bar across host, toggle-btn, and bare-topbar fallback modes
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    try {
      globalThis.document = document;
      globalThis.window = window;
      assert.equal(computeSettingsDrawerTopInset(ovBtn, auxBtn), 84);

      const toggleOnly = buildDomFromChromeFixture(win32Fixture, { JSDOM, includeOverviewHost: false });
      globalThis.document = toggleOnly.document;
      globalThis.window = toggleOnly.window;
      assert.equal(computeSettingsDrawerTopInset(toggleOnly.ovBtn, toggleOnly.auxBtn), 78);

      const barOnly = buildDomFromChromeFixture(win32Fixture, {
        JSDOM,
        includeOverviewHost: false,
        includeToggleBtns: false,
      });
      globalThis.document = barOnly.document;
      globalThis.window = barOnly.window;
      assert.equal(computeSettingsDrawerTopInset(null, null), 78);
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  }
});

test('cdp-probe and capture-chrome-fixture sanitize untrusted fields and skip non-workspace targets', async () => {
  const { selectWorkspacePage, resolveLiveCdpPort } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'cdp-probe.mjs')).href
  );
  const { sanitizeFixtureSnapshot } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'capture-chrome-fixture.mjs')).href
  );

  const picked = selectWorkspacePage([
    { type: 'page', url: 'data:text/html,splash', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/splash' },
    { type: 'page', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/dt' },
    { type: 'service_worker', url: 'https://127.0.0.1:60000/sw.js', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/sw' },
    { type: 'page', url: 'https://127.0.0.1:60000/c/conv-1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/app' },
  ]);
  assert.equal(picked?.webSocketDebuggerUrl, 'ws://127.0.0.1:9222/app');
  assert.equal(selectWorkspacePage([{ type: 'page', url: 'data:text/html,only', webSocketDebuggerUrl: 'ws://x' }]), null);

  const resolved = resolveLiveCdpPort({
    endpoints: [
      { channel: 'darwin', portFile: '/missing/port' },
      { channel: 'win32', portFile: '/valid/port' },
    ],
    existsSyncFn: (p) => p === '/valid/port',
    readPortFn: (p) => (p === '/valid/port' ? 60123 : 0),
  });
  assert.deepEqual(resolved, { port: 60123, channel: 'win32', portFile: '/valid/port' });

  const sanitized = sanitizeFixtureSnapshot(
    {
      viewport: { innerWidth: 1440.4, innerHeight: 900.2, devicePixelRatio: 2 },
      cssVars: {
        winTopBar: '30px',
        projTop: 'javascript:alert(1)',
        drawerTop: 'calc(var(--ag-win-top-bar, 0px) + 48px)',
        ovEffectiveReserve: '/Users/secret/path',
      },
      bgSidebars: [
        {
          tag: 'div',
          testId: 'secret-project-name',
          classes: ['bg-sidebar', 'flex-col', 'user-secret-class'],
          rect: { left: 0.2, top: 29.8, right: 256.1, bottom: 1032, width: 256.1, height: 1002.2 },
          anchors: { hasProjectsNav: 1 },
          parentChain: [
            {
              tag: 'div',
              overflow: 'hidden',
              overflowX: 'evil',
              transition: 'background url(file:///Users/alice/x.png)',
              rect: { left: 0, top: 30, right: 256, bottom: 1032, width: 256, height: 1002 },
            },
          ],
        },
      ],
      secretLeakedField: 'should-be-dropped',
    },
    { platform: 'win32', source: 'unit-test' }
  );
  assert.equal(sanitized.secretLeakedField, undefined);
  assert.equal(sanitized.hostVersion, 'unknown');
  assert.equal(
    sanitizeFixtureSnapshot({ hostVersion: '2.35.2' }, { platform: 'darwin', source: 'unit' }).hostVersion,
    '2.35.2'
  );
  assert.equal(
    sanitizeFixtureSnapshot({ hostVersion: 'file:///Users/alice/bad' }, { platform: 'darwin', source: 'unit' }).hostVersion,
    'unknown'
  );
  assert.equal(sanitized.cssVars.winTopBar, '30px');
  assert.equal(sanitized.cssVars.projTop, '');
  assert.equal(sanitized.cssVars.ovEffectiveReserve, '');
  assert.equal(sanitized.bgSidebars[0].testId, null);
  assert.deepEqual(sanitized.bgSidebars[0].classes, ['bg-sidebar', 'flex-col']);
  assert.equal(sanitized.bgSidebars[0].parentChain[0].overflowX, 'visible');
  assert.equal(sanitized.bgSidebars[0].parentChain[0].transition, 'all');
});

test('copyPathRecursiveSync copies nested non-ASCII/space dirs, honors force/filter/self-guard, and replaces all cpSync in source', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-copy-rec-'));
  try {
    const src = path.join(root, '源 目录 (x64)');
    const nested = path.join(src, 'sub', '深层 文件夹');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(src, 'root.txt'), 'v2-root\n', 'utf8');
    fs.writeFileSync(path.join(nested, 'keep.txt'), 'v2-keep\n', 'utf8');
    fs.writeFileSync(path.join(nested, 'skip.log'), 'skip-me\n', 'utf8');

    const dst = path.join(root, '目标 目录 (out)');
    fs.mkdirSync(dst, { recursive: true });
    fs.writeFileSync(path.join(dst, 'root.txt'), 'existing-root\n', 'utf8');

    copyPathRecursiveSync(src, dst, {
      force: false,
      filter: (s) => !s.endsWith('.log'),
    });
    assert.equal(fs.readFileSync(path.join(dst, 'root.txt'), 'utf8'), 'existing-root\n', 'force=false preserves existing file');
    assert.equal(fs.readFileSync(path.join(dst, 'sub', '深层 文件夹', 'keep.txt'), 'utf8'), 'v2-keep\n');
    assert.equal(fs.existsSync(path.join(dst, 'sub', '深层 文件夹', 'skip.log')), false, 'filter excludes .log');

    copyPathRecursiveSync(src, dst, { force: true });
    assert.equal(fs.readFileSync(path.join(dst, 'root.txt'), 'utf8'), 'v2-root\n', 'force=true overwrites existing file');

    copyPathRecursiveSync(path.join(dst, 'root.txt'), path.join(dst, 'root.txt'), { force: true });
    assert.equal(fs.readFileSync(path.join(dst, 'root.txt'), 'utf8'), 'v2-root\n', 'self-copy of file is safe no-op');

    assert.throws(() => copyPathRecursiveSync(src, path.join(src, 'child')), /cannot_copy_dir_into_self/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // Static repo-wide guard: zero fs.cpSync / cpSync / fs.promises.cp in production modules
  const tracked = execFileSync('git', ['-C', REPO, 'ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((rel) => rel && !rel.startsWith('test/') && /\.(?:mjs|js|cjs)$/.test(rel) && fs.existsSync(path.join(REPO, rel)));
  for (const rel of tracked) {
    const body = fs.readFileSync(path.join(REPO, rel), 'utf8');
    assert.equal(/\b(?:cpSync|promises\.cp)\s*\(/.test(body), false, `Disallowed cpSync/promises.cp found in ${rel}`);
  }
});

test('Windows WinForms file/folder picker PowerShell scripts host dialogs under TopMost hidden owner Form', winOnly, () => {
  const filePs = buildWinFilePickerPsScript();
  const folderPs = buildWinFolderPickerPsScript();
  for (const [label, ps] of [['OpenFileDialog', filePs], ['FolderBrowserDialog', folderPs]]) {
    assert.match(ps, /\$owner\s*=\s*New-Object\s+System\.Windows\.Forms\.Form/, `${label} creates owner Form`);
    assert.match(ps, /\$owner\.TopMost\s*=\s*\$true/, `${label} sets TopMost`);
    assert.match(ps, /\$owner\.ShowInTaskbar\s*=\s*\$false/, `${label} hides from taskbar`);
    assert.match(ps, /\$owner\.Opacity\s*=\s*0/, `${label} hides carrier window`);
    assert.match(ps, /\$owner\.Show\(\)/, `${label} shows carrier`);
    assert.match(ps, /\$owner\.Activate\(\)/, `${label} activates carrier`);
    assert.match(ps, /\$dlg\.ShowDialog\(\$owner\)/, `${label} passes owner to ShowDialog`);
    assert.match(ps, /\$dlg\.Dispose\(\);\s*\$owner\.Dispose\(\)/, `${label} disposes dialog and owner`);
  }
  assert.match(filePs, /OpenFileDialog/);
  assert.match(filePs, /\$dlg\.Multiselect\s*=\s*\$true/);
  assert.match(folderPs, /FolderBrowserDialog/);
});

test('Windows 30px top-bar clearance applies to all fixed fullscreen drawers and modals without :has()', async () => {
  const { JSDOM } = await import('jsdom');
  const styleFiles = ['studio/styles/studio-settings.css', 'studio/styles/projects-grid-modal.css'];
  const cssByRel = Object.fromEntries(styleFiles.map((rel) => [rel, fs.readFileSync(path.join(REPO, rel), 'utf8')]));
  const extractRuleBlock = (css, selectorPrefix) => {
    const m = css.match(new RegExp(`${selectorPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
    assert.ok(m, `Missing CSS rule block for ${selectorPrefix}`);
    return m[1];
  };
  for (const [rel, sel] of [['studio/styles/studio-settings.css', '#agy-maga-settings-drawer'], ['studio/styles/projects-grid-modal.css', '#ag-claude-project-modal']]) {
    const block = extractRuleBlock(cssByRel[rel], sel);
    assert.equal(/\binset\s*:\s*0\b/.test(block), false, `${sel} must not use bare inset: 0`);
    assert.match(block, /--ag-win-top-bar/, `${sel} must offset top by --ag-win-top-bar`);
  }
  // JSDOM CSSOM verification under win32 + --ag-win-top-bar: 30px
  const dom = new JSDOM(
    `<!doctype html><html data-agy-platform="win32" style="--ag-win-top-bar: 30px"><head><style>${styleFiles.map((f) => cssByRel[f]).join('\n')}</style></head><body><div id="agy-maga-settings-drawer" data-open="1"></div><div id="ag-claude-project-modal" class="open"></div></body></html>`,
    { url: 'http://127.0.0.1/' }
  );
  const { document, getComputedStyle } = dom.window;
  for (const sel of ['#agy-maga-settings-drawer', '#ag-claude-project-modal']) {
    const el = document.querySelector(sel);
    assert.ok(el, `Element ${sel} present`);
    const topVal = getComputedStyle(el).top;
    assert.notEqual(topVal, '0px', `${sel} computed top must not collapse to 0px on win32`);
    assert.match(topVal, /--ag-win-top-bar|30px|78px/, `${sel} computed top must reference --ag-win-top-bar (got ${topVal})`);
  }
});

test('isDirectEntryExecution and all 17 CLI entrypoints handle Windows 8.3 short paths and drive-letter case safely', () => {
  // Unit test with injected Win32 short path <-> long path & mixed drive-letter casing
  const shortCli = 'C:\\PROGRA~1\\agy-studio\\studio\\cli.mjs';
  const longCliUpper = 'C:\\Program Files\\agy-studio\\studio\\cli.mjs';
  const longCliLower = 'c:\\program files\\agy-studio\\studio\\cli.mjs';
  const mapReal = (p) => {
    const k = String(p).toLowerCase();
    if (k === shortCli.toLowerCase() || k === longCliLower) return longCliUpper;
    return p;
  };
  assert.equal(
    isDirectEntryExecution('file:///C:/Program%20Files/agy-studio/studio/cli.mjs', shortCli, {
      platform: 'win32',
      realpathFn: mapReal,
    }),
    true
  );
  assert.equal(
    isDirectEntryExecution('file:///C:/Program%20Files/agy-studio/studio/cli.mjs', longCliLower, {
      platform: 'win32',
      realpathFn: mapReal,
    }),
    true
  );
  assert.equal(
    isDirectEntryExecution('file:///C:/Program%20Files/agy-studio/studio/cli.mjs', 'C:\\Other\\script.mjs', {
      platform: 'win32',
      realpathFn: mapReal,
    }),
    false
  );
  assert.equal(isDirectEntryExecution('file:///C:/a.mjs', '', { platform: 'win32' }), false);

  // Static guard across all 17 direct CLI / hook entrypoints
  const entryFiles = [
    '.githooks/guard-main-branch.mjs',
    '.githooks/guard-release-tag.mjs',
    '.githooks/guard-stale-merge.mjs',
    'cli/statusline.mjs',
    'core/daemon.mjs',
    'install.mjs',
    'remote/gateway/server.mjs',
    'studio/capture-chrome-fixture.mjs',
    'studio/cli.mjs',
    'core/daemon/services/update-worker.mjs',
    'studio/pack-release.mjs',
    'studio/plugin/maga-anchors/hooks/anchor-guard.mjs',
    'studio/plugin/maga-auto-compact/hooks/compact-check.mjs',
    'studio/plugin/maga-git-workflow/hooks/git-guard.mjs',
    'studio/plugin/maga-opus-gate/hooks/gate-check.mjs',
    'studio/probe-host.mjs',
    'studio/smoke-live.mjs',
  ];
  assert.equal(entryFiles.length, 17);
  for (const rel of entryFiles) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    assert.equal(
      /path\.resolve\(process\.argv\[1\]\)\s*===|fs\.realpathSync\(process\.argv\[1\]\)\s*===|realpathSync\(process\.argv\[1\]\)\s*===/.test(src),
      false,
      `${rel} must not use raw path.resolve or non-native realpathSync for isMain check`
    );
    const usesShared = /isDirectEntryExecution\s*\(/.test(src);
    const usesInlineNativeCase = /realpathSync\.native/.test(src) && /\.toLowerCase\(\)/.test(src);
    assert.equal(
      usesShared || usesInlineNativeCase,
      true,
      `${rel} must normalize 8.3 short paths (realpathSync.native) and drive-letter case (.toLowerCase())`
    );
  }
});

test('detectLandingAction handles Windows unquoted backslashes, .exe/.cmd, single &, cd /d, and PowerShell Set-Location', () => {
  assert.deepEqual(
    detectLandingAction('cd C:\\Users\\alice\\repo && git.exe merge --no-ff feat/x', 'C:\\Users\\alice', 'win32'),
    { action: 'merge', repoDir: 'C:\\Users\\alice\\repo', sourceRef: 'feat/x', label: 'git merge' }
  );
  assert.deepEqual(
    detectLandingAction('cd /d D:\\Work\\repo & "C:\\Program Files\\nodejs\\npm.cmd" run deploy', 'C:\\Users\\alice', 'win32'),
    { action: 'deploy', repoDir: 'D:\\Work\\repo', sourceRef: '', label: 'npm run deploy' }
  );
  assert.deepEqual(
    detectLandingAction('cd /d D:\\Work\\repo & C:\\nodejs\\npm.cmd run deploy', 'C:\\Users\\alice', 'win32'),
    { action: 'deploy', repoDir: 'D:\\Work\\repo', sourceRef: '', label: 'npm run deploy' }
  );
  assert.deepEqual(
    detectLandingAction('Set-Location -Path "C:\\Users\\中文\\repo"; GIT.EXE push origin main', 'C:\\Users\\中文', 'win32'),
    { action: 'push', repoDir: 'C:\\Users\\中文\\repo', sourceRef: '', label: 'git push' }
  );
  assert.deepEqual(
    detectLandingAction('Push-Location D:\\Proj && npm.cmd deploy', 'C:\\Users\\alice', 'win32'),
    { action: 'deploy', repoDir: 'D:\\Proj', sourceRef: '', label: 'npm deploy' }
  );
  assert.equal(detectLandingAction('git.exe commit -m "git push && npm.cmd run deploy"', 'C:\\repo', 'win32'), null);
});

test('shell-parser splits cmd.exe single & segments without breaking redirects or quoted strings', () => {
  assert.deepEqual(splitShellSegments('echo ok & git checkout main', 'win32'), ['echo ok', 'git checkout main']);
  assert.deepEqual(splitShellSegments('echo ok&git checkout main', 'win32'), ['echo ok', 'git checkout main']);

  const cmdInv = extractGitInvocations('cmd.exe /c "echo ok & git checkout main"', 'C:\\repo', 'win32');
  assert.equal(cmdInv.length, 1);
  assert.equal(cmdInv[0].subcommand, 'checkout');
  assert.deepEqual(cmdInv[0].subArgs, ['main']);

  const psCallInv = extractGitInvocations('& "C:\\Program Files\\Git\\cmd\\git.exe" push origin main', 'C:\\repo', 'win32');
  assert.equal(psCallInv.length, 1);
  assert.equal(psCallInv[0].subcommand, 'push');

  assert.deepEqual(splitShellSegments('git status 2>&1', 'win32'), ['git status 2>&1']);
  assert.deepEqual(splitShellSegments('git status &> out.log', 'darwin'), ['git status &> out.log']);
  assert.deepEqual(splitShellSegments('git commit -m "a & b"', 'win32'), ['git commit -m "a & b"']);
});

test('anchor-guard renameWithWinRetry retries EPERM/EBUSY/EACCES on win32 and fails fast on non-retryable errors', () => {
  let tries = 0;
  const slept = [];
  renameAnchorWithWinRetry('tmp.json', 'dest.json', {
    platform: 'win32',
    maxAttempts: 5,
    backoffMs: 10,
    sleepFn: (ms) => slept.push(ms),
    renameFn: () => {
      tries += 1;
      const codes = ['EPERM', 'EBUSY', 'EACCES'];
      if (tries <= codes.length) {
        const err = new Error(`locked_${codes[tries - 1]}`);
        err.code = codes[tries - 1];
        throw err;
      }
    },
  });
  assert.equal(tries, 4);
  assert.equal(slept.length, 3);

  assert.throws(
    () =>
      renameAnchorWithWinRetry('tmp.json', 'dest.json', {
        platform: 'win32',
        maxAttempts: 4,
        sleepFn: () => {},
        renameFn: () => {
          const err = new Error('missing');
          err.code = 'ENOENT';
          throw err;
        },
      }),
    /missing/
  );

  let exhaustedTries = 0;
  assert.throws(
    () =>
      renameAnchorWithWinRetry('tmp.json', 'dest.json', {
        platform: 'win32',
        maxAttempts: 3,
        sleepFn: () => {},
        renameFn: () => {
          exhaustedTries += 1;
          const err = new Error('always_busy');
          err.code = 'EBUSY';
          throw err;
        },
      }),
    /always_busy/
  );
  assert.equal(exhaustedTries, 3);
});

test('studio/tar-gz.mjs pure-Node ustar+PAX round-trips under non-ASCII paths and interops with POSIX tar', async () => {
  const { writeTarGzPure, listTarGzEntriesPure, extractTarGzPure } = await import(
    pathToFileURL(path.join(REPO, 'studio', 'tar-gz.mjs')).href
  );
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-targz-'));
  const unicodeParent = path.join(base, '测试 用户 (x64)');
  const stageDir = path.join(unicodeParent, 'stage');
  const rootName = 'agy-studio-v2.0.1-macos';
  const rootDir = path.join(stageDir, rootName);
  const longRelDir = path.join('very', 'deeply', 'nested', 'directory', 'segment-alpha-beta-gamma-delta', 'sub-segment-0123456789', 'leaf-dir');
  const outArchive = path.join(unicodeParent, 'dist', `${rootName}.tar.gz`);
  const pureUnpack = path.join(unicodeParent, 'unpack-pure');
  try {
    fs.mkdirSync(path.join(rootDir, longRelDir), { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'install.sh'), '#!/usr/bin/env bash\necho ok\n', 'utf8');
    fs.writeFileSync(path.join(rootDir, longRelDir, '说明-payload.txt'), '你好 AGY Studio\n', 'utf8');

    writeTarGzPure(stageDir, rootName, outArchive);
    const listed = listTarGzEntriesPure(outArchive);
    assert.ok(listed.includes(`${rootName}/install.sh`), `missing install.sh in ${listed.join(', ')}`);
    assert.ok(
      listed.some((e) => e.endsWith('/说明-payload.txt')),
      `missing PAX long+unicode entry in ${listed.join(', ')}`
    );

    extractTarGzPure(outArchive, pureUnpack);
    assert.equal(
      fs.readFileSync(path.join(pureUnpack, rootName, longRelDir, '说明-payload.txt'), 'utf8'),
      '你好 AGY Studio\n'
    );
    assert.equal(
      fs.readFileSync(path.join(pureUnpack, rootName, 'install.sh'), 'utf8'),
      '#!/usr/bin/env bash\necho ok\n'
    );

    if (process.platform !== 'win32') {
      // Cross-verify our pure-Node archive extracts cleanly with native POSIX tar
      const nativeUnpack = path.join(unicodeParent, 'unpack-native');
      fs.mkdirSync(nativeUnpack, { recursive: true });
      const nativeList = execFileSync('tar', ['-tzf', outArchive], { encoding: 'utf8' });
      assert.match(nativeList, /install\.sh/);
      execFileSync('tar', ['-xzf', outArchive, '-C', nativeUnpack]);
      assert.equal(
        fs.readFileSync(path.join(nativeUnpack, rootName, longRelDir, '说明-payload.txt'), 'utf8'),
        '你好 AGY Studio\n'
      );
      const st = fs.statSync(path.join(nativeUnpack, rootName, 'install.sh'));
      assert.ok((st.mode & 0o111) !== 0, 'install.sh should retain executable bit');

      // Reverse direction: archive created by native POSIX tar must parse & extract via pure-Node reader
      const nativeArchive = path.join(unicodeParent, 'dist', 'native.tar.gz');
      execFileSync('tar', ['-czf', nativeArchive, '-C', stageDir, rootName]);
      const revUnpack = path.join(unicodeParent, 'unpack-rev');
      extractTarGzPure(nativeArchive, revUnpack);
      assert.equal(
        fs.readFileSync(path.join(revUnpack, rootName, longRelDir, '说明-payload.txt'), 'utf8'),
        '你好 AGY Studio\n'
      );
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Windows perf lite mode keeps visible sidebar status icons animating while stopping motion-off, hidden containers, outer halos, and win32 backdrop blurs', async () => {
  const { JSDOM } = await import('jsdom');
  const entrySrc = fs.readFileSync(path.join(REPO, 'desktop', 'entry.mjs'), 'utf8');
  const sidebarRecentsCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'sidebar-recents-settings.css'), 'utf8');
  const overviewCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'overview-panel.css'), 'utf8');
  const customCss = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8');
  const gridModalCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'projects-grid-modal.css'), 'utf8');
  const footerCapsulesCss = fs.readFileSync(path.join(REPO, 'studio', 'styles', 'footer-capsules.css'), 'utf8');

  assert.match(entrySrc, /detectedPlatform === 'win32'[\s\S]*?setAttribute\('data-agy-perf', 'lite'\)/);
  assert.match(entrySrc, /removeAttribute\('data-agy-perf'\)/);
  assert.doesNotMatch(sidebarRecentsCss, /html\[data-agy-perf="lite"\]\s+\.ag-folder-orbit/);
  assert.match(sidebarRecentsCss, /html\[data-agy-perf="lite"\]\s+\.ag-run-bg-dot::after[\s\S]*?animation:\s*none(?:\s*!important)?;[\s\S]*?opacity:\s*0(?:\s*!important)?;/);
  assert.match(sidebarRecentsCss, /html\[data-agy-motion="off"\]\s+\.ag-folder-orbit[\s\S]*?html\[data-agy-motion="off"\]\s+\.ag-run-ico/);
  assert.match(overviewCss, /\[data-testid="overview-panel"\]:is\(\[hidden\], \[aria-hidden="true"\]\),\s*\[data-testid="overview-panel"\]:is\(\[hidden\], \[aria-hidden="true"\]\)\s+\*\s*\{\s*animation:\s*none(?:\s*!important)?;\s*\}/);
  assert.match(footerCapsulesCss, /html\[data-agy-perf="lite"\][\s\S]*?#ag-claude-ctx-ring#ag-claude-ctx-ring\[data-agy-ctx-tier="crit"\]::after[\s\S]*?\.agy-speed-dot::after[\s\S]*?animation:\s*none(?:\s*!important)?;/);
  assert.match(customCss, /html\[data-agy-platform="win32"\]\s+\.ag-pinned-drag-ghost[\s\S]*?backdrop-filter:\s*none(?:\s*!important)?;/);
  assert.match(gridModalCss, /html\[data-agy-platform="win32"\][\s\S]*?#ag-claude-project-modal[\s\S]*?backdrop-filter:\s*none(?:\s*!important)?;/);

  const dom = new JSDOM(
    `<!doctype html><html data-agy-platform="win32" data-agy-perf="lite">
      <head><style>svg[data-testid="status-task-running"]{animation:nativeSpin 1s linear infinite;}\n${sidebarRecentsCss}\n${customCss}\n${gridModalCss}</style></head>
      <body>
        <span class="ag-folder-orbit"></span>
        <span class="ag-run-ico ag-run-ico-subagent"><svg class="ag-run-svg"><g class="ag-run-bot-body"><path class="ag-run-bot-antenna"></path></g></svg></span>
        <svg class="ag-pend-svg ag-pend-svg-bell"><g class="ag-pend-bell-body"></g></svg>
        <svg id="visible-status-svg" data-testid="status-task-running"><path></path></svg>
        <div class="ag-pinned-drag-ghost"></div>
        <div id="ag-claude-project-modal"></div>
      </body>
    </html>`,
    { url: 'http://127.0.0.1/' }
  );
  const { document, getComputedStyle } = dom.window;
  assert.equal(getComputedStyle(document.querySelector('.ag-folder-orbit')).animationName, 'agOrbitSpin');
  assert.equal(getComputedStyle(document.querySelector('.ag-pend-svg-bell')).animationName, 'none');
  assert.equal(getComputedStyle(document.querySelector('.ag-pend-svg-bell .ag-pend-bell-body')).animationName, 'none');
  assert.equal(getComputedStyle(document.querySelector('.ag-run-ico-subagent')).animationName, 'none');
  assert.equal(getComputedStyle(document.querySelector('.ag-run-ico-subagent .ag-run-bot-body')).animationName, 'none');
  assert.equal(getComputedStyle(document.querySelector('#visible-status-svg')).animationName, 'nativeSpin');
  assert.equal(getComputedStyle(document.querySelector('.ag-pinned-drag-ghost')).backdropFilter, 'none');
  assert.equal(getComputedStyle(document.querySelector('#ag-claude-project-modal')).backdropFilter, 'none');

  document.documentElement.removeAttribute('data-agy-platform');
  assert.equal(getComputedStyle(document.querySelector('#ag-claude-project-modal')).backdropFilter, 'blur(2px)');
  document.documentElement.setAttribute('data-agy-motion', 'off');
  assert.equal(getComputedStyle(document.querySelector('#ag-claude-project-modal')).backdropFilter, 'none');
  assert.equal(getComputedStyle(document.querySelector('.ag-folder-orbit')).animationName, 'none');
  assert.equal(getComputedStyle(document.querySelector('.ag-run-ico')).animationName, 'none');
  assert.equal(getComputedStyle(document.querySelector('.ag-run-ico-subagent .ag-run-bot-body')).animationName, 'none');
  assert.equal(getComputedStyle(document.querySelector('.ag-pend-svg-bell .ag-pend-bell-body')).animationName, 'none');
  assert.equal(getComputedStyle(document.querySelector('#visible-status-svg')).animationName, 'none');
});

test('syncWinTopBarCssVar avoids redundant style mutations when value is unchanged', async () => {
  const { syncWinTopBarCssVar } = await import(
    pathToFileURL(path.join(REPO, 'desktop', 'modules', 'projects', 'chrome-geometry.mjs')).href
  );
  let setCalls = 0;
  let removeCalls = 0;
  const props = new Map();
  const fakeDoc = {
    documentElement: {
      style: {
        getPropertyValue: (k) => props.get(k) || '',
        setProperty: (k, v) => {
          setCalls += 1;
          props.set(k, v);
        },
        removeProperty: (k) => {
          removeCalls += 1;
          props.delete(k);
        },
      },
    },
  };

  syncWinTopBarCssVar(36, fakeDoc, null);
  syncWinTopBarCssVar(36, fakeDoc, null);
  syncWinTopBarCssVar(36, fakeDoc, null);
  assert.equal(setCalls, 1, 'identical --ag-win-top-bar value must write only once');
  assert.equal(props.get('--ag-win-top-bar'), '36px');

  syncWinTopBarCssVar(0, fakeDoc, null);
  syncWinTopBarCssVar(0, fakeDoc, null);
  assert.equal(removeCalls, 1, 'removing already-absent --ag-win-top-bar must execute only once');
});

test('native-store decodeFileUriToPath memoizes and collectNativeProjects matches single-pass index across Windows & POSIX paths', async () => {
  const { createProjectNativeStore } = await import(
    pathToFileURL(path.join(REPO, 'desktop', 'modules', 'projects', 'native-store.mjs')).href
  );
  const storeState = {
    sidebarProjects: {
      projects: [
        { id: 'proj-win', name: 'WinRepo', folderUris: ['file:///C:/Users/Alice%20Test/repo'] },
        { id: 'proj-nix', name: 'NixRepo', folderUris: ['file:///tmp/my%20app'] },
      ],
    },
    trajectorySummaries: {
      summaries: {
        c1: { projectId: 'proj-win', summary: 'Chat 1', lastModifiedTime: { seconds: 100 } },
        c2: { summary: 'Chat 2', lastModifiedTime: { seconds: 200 }, workspaces: [{ workspaceFolderAbsoluteUri: 'file:///C:/Users/Alice%20Test/repo/' }] },
        c3: { summary: 'Chat 3', lastModifiedTime: { seconds: 300 }, trajectoryMetadata: { workspaces: ['file:///tmp/my%20app'] } },
      },
      indexes: { byProject: {} },
    },
  };
  const fakeStore = { getState: () => storeState };
  const nativeStore = createProjectNativeStore({
    FEAT: { i18n: false },
    L: (_zh, en) => en,
    FILE_MANAGER_ZH: '资源管理器',
    FILE_MANAGER_EN: 'Explorer',
    rtState: { disposed: false, sidebarStoreRef: fakeStore, optimisticallyArchivedProjectIds: new Map(), optimisticallyDeletedProjectIds: new Set(), optimisticProjectNames: new Map() },
    escapeHtml: (s) => String(s ?? ''),
    setLeafText: () => {},
    pState: { optimisticallyArchivedProjectIds: new Map(), optimisticallyDeletedProjectIds: new Set(), optimisticProjectNames: new Map(), projectsContextQueueByDir: new Map(), projectMgmtSvcRef: { deleteProject: () => {} } },
    ICONS: {},
    pHooks: {},
    activeReactFiber: () => null,
    invalidateOverviewSnapshotCache: () => {},
    isSidebarVisibleSummary: () => true,
    isSummaryPinned: () => false,
    classifySidebarConversation: () => ({ kind: 'idle' }),
    pickDominantRunningSubkind: () => 'orbit',
    protoSeconds: (t) => Number(t?.seconds || 0),
    findSidebarBindings: () => ({
      store: fakeStore,
      router: { state: { location: { pathname: '/' } }, navigate: () => {} },
    }),
    scheduleSidebarSync: () => {},
    closeRecentRowMenu: () => {},
    getActiveCascadeId: () => '',
  });

  assert.equal(nativeStore.decodeFileUriToPath('file:///C:/Users/Alice%20Test/repo'), 'C:/Users/Alice Test/repo');
  assert.equal(nativeStore.decodeFileUriToPath('file:///C:/Users/Alice%20Test/repo'), 'C:/Users/Alice Test/repo');
  assert.equal(nativeStore.decodeFileUriToPath('file:///tmp/my%20app?foo=1'), '/tmp/my app');

  const full = nativeStore.collectNativeProjects();
  assert.equal(full.length, 2);
  assert.deepEqual(full[0].chats.map((c) => c.id), ['c2', 'c1']);
  assert.deepEqual(full[1].chats.map((c) => c.id), ['c3']);

  const stubs = nativeStore.collectNativeProjectStubs();
  assert.deepEqual(stubs.map((p) => ({ id: p.id, dirPath: p.dirPath })), [
    { id: 'proj-win', dirPath: 'C:/Users/Alice Test/repo' },
    { id: 'proj-nix', dirPath: '/tmp/my app' },
  ]);
});
