import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { makeTempDir } from './helpers/tmp.mjs';

import * as sp from '../core/shared/shell-parser.mjs';
import { evaluateT0CommandGuards } from '../studio/plugin/maga-git-workflow/lib/t0-guards.mjs';
import {
  attachedTargets,
  fallbackBackoffUntil,
  runtimeState,
  skippedNonHostTargets,
  targetThemeModes,
} from '../core/daemon/env.mjs';
import {
  checkPidOwnership,
  checkStopSignal,
  claimPidFile,
  clearPidVerifyCache,
  isOwnDaemonProcess,
  parsePidFileText,
  readProcessCommandLine,
  removeOwnPidFile,
  requestCooperativeStop,
  startStopSignalWatcher,
  triggerGracefulShutdown,
} from '../core/daemon/pid.mjs';
import {
  reclaimOrphanGateway,
  reconcileGatewayProcess,
  stopGatewayChildGracefully,
  stopGatewayChildSync,
} from '../core/daemon/remote/gateway-supervisor.mjs';
import { resetSyncLoopStateForTest, runVerifyOnce, sync } from '../core/daemon/sync-loop.mjs';
import {
  disableCoreDaemon,
  disableMacAutoUpdateAgent,
  enableMacAutoUpdateAgent,
  ensureCoreDaemon,
  getLinuxSystemdUnitPath,
  getWinStartupVbsFile,
  inspectAutoUpdateAgent,
  inspectCoreDaemon,
  spawnDetachedDaemon,
  waitForActiveRelaunchWindow,
} from '../core/install/service.mjs';

// ============================================================================
// 1. core/shared/shell-parser.mjs — Security Boundary & Dual-OS Dialect Tests
// ============================================================================

test('shell-parser: expandHome, splitShellSegmentsWithOffsets, comments, >|, |&, quotes & Windows backticks', () => {
  assert.equal(sp.expandHome(''), '');
  assert.equal(sp.expandHome(null), null);
  assert.equal(sp.expandHome('~'), os.homedir());
  assert.equal(sp.expandHome('~/sub/file'), path.join(os.homedir(), 'sub/file'));
  assert.equal(sp.expandHome('~\\sub'), path.join(os.homedir(), 'sub'));
  assert.equal(sp.expandHome('/abs/path'), '/abs/path');

  assert.deepEqual(sp.splitShellSegmentsWithOffsets(''), []);
  assert.deepEqual(sp.splitShellSegmentsWithOffsets(null), []);

  // Comment containing an apostrophe must NOT swallow following lines
  assert.deepEqual(sp.splitShellSegments("# don't touch main\ngit push --force origin main", 'darwin'), [
    'git push --force origin main',
  ]);
  assert.deepEqual(sp.splitShellSegments("echo ok # don't\nrm -rf /", 'darwin'), ['echo ok', 'rm -rf /']);
  // Mid-word `#`, `$#`, `${#arr}`, quoted `#`, escaped `\#` stay literal
  assert.deepEqual(
    sp.splitShellSegments('echo foo#bar $# ${#arr} "a # b" \'c # d\' \\#lit', 'darwin'),
    ['echo foo#bar $# ${#arr} "a # b" \'c # d\' \\#lit']
  );

  // Noclobber `>|` must NOT split as pipe, whereas escaped `\>|` MUST split as pipe
  const noclobber = sp.splitShellSegmentsWithOps('echo hacked >| .agents/locks.json', 'darwin');
  assert.equal(noclobber.length, 1);
  assert.deepEqual(sp.extractWriteRedirectTargets(noclobber[0].text, 'darwin'), ['.agents/locks.json']);

  const escapedGtPipe = sp.splitShellSegmentsWithOps('echo a \\>| cat', 'darwin');
  assert.deepEqual(
    escapedGtPipe.map((s) => [s.text, s.sepBefore, s.sepAfter]),
    [['echo a \\>', '', '|'], ['cat', '|', '']]
  );

  // Bash `|&` sets sepBefore = '|' so downstream segment is inPipeline
  const pipeStderr = sp.splitShellSegmentsWithOps('echo hi |& cd /tmp && git status', 'darwin');
  assert.equal(pipeStderr[1].sepBefore, '|');
  assert.equal(pipeStderr[1].sepAfter, '&&');

  const ops = sp.splitShellSegmentsWithOps('a 2>&1 <&0 &>f.log; b && c || d & e\r\nf', 'darwin');
  assert.deepEqual(
    ops.map((s) => [s.text, s.sepBefore, s.sepAfter]),
    [['a 2>&1 <&0 &>f.log', '', ';'], ['b', ';', '&&'], ['c', '&&', '||'], ['d', '||', '&'], ['e', '&', ';'], ['f', ';', '']]
  );

  assert.deepEqual(sp.splitShellSegments('echo "a \\" ; b" && echo \'c | d\' \\; e', 'darwin'), [
    'echo "a \\" ; b"',
    'echo \'c | d\' \\; e',
  ]);
  assert.deepEqual(sp.splitShellSegments('echo "a `" ; b" & echo `| lit', 'win32'), [
    'echo "a `" ; b"',
    'echo `| lit',
  ]);

  // P1 #1: CRLF line continuation (`\\\r\n`) keeps single segment and preserves offsets & guards
  const crlfGit = 'git \\\r\n push --force origin main';
  const crlfGitSegs = sp.splitShellSegmentsWithOffsets(crlfGit, 'darwin');
  assert.equal(crlfGitSegs.length, 1);
  assert.equal(crlfGitSegs[0].start, 0);
  assert.equal(crlfGitSegs[0].end, crlfGit.length);
  const crlfInv = sp.extractGitInvocationsDetailed(crlfGit, '/tmp', 0, 'darwin');
  assert.equal(crlfInv.invocations.length, 1);
  assert.equal(crlfInv.invocations[0].subcommand, 'push');
  assert.deepEqual(crlfInv.invocations[0].subArgs, ['--force', 'origin', 'main']);

  const crlfRedir = 'echo hi > \\\r\n /tmp/secret';
  const crlfRedirSegs = sp.splitShellSegments(crlfRedir, 'darwin');
  assert.equal(crlfRedirSegs.length, 1);
  assert.deepEqual(sp.extractWriteRedirectTargets(crlfRedirSegs[0], 'darwin'), ['/tmp/secret']);

  const crlfRm = 'rm \\\r\n -rf /';
  assert.equal(sp.splitShellSegments(crlfRm, 'darwin').length, 1);
  assert.deepEqual(sp.tokenizeSegment(crlfRm, null, 'darwin'), ['rm', '-rf', '/']);
  const t0Res = evaluateT0CommandGuards(crlfRm, '/tmp', {}, { platform: 'darwin' });
  assert.equal(t0Res?.decision, 'force_ask', 'T0 guard must still catch rm \\r\\n -rf /');

  const crlfDquote = 'echo "a\\\r\nb"; echo ok';
  const crlfDqSegs = sp.splitShellSegmentsWithOffsets(crlfDquote, 'darwin');
  assert.equal(crlfDqSegs.length, 2);
  assert.equal(crlfDqSegs[1].text, 'echo ok');
  assert.equal(crlfDqSegs[1].start, crlfDquote.indexOf(';') + 1);
});

test('shell-parser: stripUnquotedGroupDelimiters preserves @{upstream}, %(refname), balanced parens & stays O(N)', () => {
  assert.equal(sp.stripUnquotedGroupDelimiters('(cd /repo && git status)'), 'cd /repo && git status');
  assert.equal(sp.stripUnquotedGroupDelimiters('{ git status; }'), 'git status;');
  assert.equal(sp.stripUnquotedGroupDelimiters('{'), '');
  assert.equal(sp.stripUnquotedGroupDelimiters('}'), '');
  assert.equal(sp.stripUnquotedGroupDelimiters('{a,b}'), '{a,b}');
  assert.equal(sp.stripUnquotedGroupDelimiters('git reset --hard @{upstream}'), 'git reset --hard @{upstream}');
  assert.equal(sp.stripUnquotedGroupDelimiters('echo ${HOME}'), 'echo ${HOME}');
  assert.equal(sp.stripUnquotedGroupDelimiters('echo foo{a,b}'), 'echo foo{a,b}');
  assert.equal(sp.stripUnquotedGroupDelimiters('git log --format=%(refname)'), 'git log --format=%(refname)');
  assert.equal(sp.stripUnquotedGroupDelimiters('(echo $(date))'), 'echo $(date)');
  assert.equal(sp.stripUnquotedGroupDelimiters('echo "a)"'), 'echo "a)"');
  assert.equal(sp.stripUnquotedGroupDelimiters("echo 'a)'"), "echo 'a)'");
  assert.equal(sp.stripUnquotedGroupDelimiters('echo \\)'), 'echo \\)');
  assert.equal(sp.stripUnquotedGroupDelimiters('git commit -m ok)'), 'git commit -m ok');
  assert.equal(sp.stripUnquotedGroupDelimiters('echo "unclosed )'), 'echo "unclosed )');

  // P1 #2: adversarial O(N) performance regression guard (< 300ms vs >7s O(N^2))
  const t0 = performance.now();
  assert.equal(sp.stripUnquotedGroupDelimiters(')'.repeat(50000)), '');
  assert.equal(sp.stripUnquotedGroupDelimiters('('.repeat(25000) + ')'.repeat(25000)), '');
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 300, `stripUnquotedGroupDelimiters took ${elapsedMs.toFixed(1)}ms (>= 300ms)`);
});

test('shell-parser: tokenizeSegment handles escapes, line continuations, $VAR/${VAR}, and win32 backticks', () => {
  assert.deepEqual(sp.tokenizeSegment(''), []);
  assert.deepEqual(sp.tokenizeSegment(null), []);
  const vars = new Map([['REPO', '/tmp/my-repo'], ['MSG', 'hello world']]);
  assert.deepEqual(
    sp.tokenizeSegment('git -C $REPO commit -m "${MSG}" \'$REPO\' ${UNKNOWN} ${bad-id} ${unterm $1 $(x) `y`', vars, 'darwin'),
    ['git', '-C', '/tmp/my-repo', 'commit', '-m', 'hello world', '$REPO', '${UNKNOWN}', '${bad-id}', '${unterm', '$1', '$(x)', '`y`']
  );
  assert.deepEqual(
    sp.tokenizeSegment('echo "a\\"b\\\\c\\$d\\`e\\x" "foo\\\nbar" "baz\\\r\nqux"', null, 'darwin'),
    ['echo', 'a"b\\c$d`e\\x', 'foobar', 'bazqux']
  );
  assert.deepEqual(sp.tokenizeSegment('git \\\n  push \\\r\n  --force', null, 'darwin'), ['git', 'push', '--force']);
  assert.deepEqual(sp.tokenizeSegment('echo foo\\', null, 'darwin'), ['echo', 'foo\\']);
  assert.deepEqual(sp.tokenizeSegment('echo foo`', null, 'win32'), ['echo', 'foo`']);
  assert.deepEqual(
    sp.tokenizeSegment('echo "a`"b``c`$d`x" `| "C:\\dir\\"', vars, 'win32'),
    ['echo', 'a"b`c$d`x', '|', 'C:\\dir\\']
  );
  assert.deepEqual(sp.tokenizeSegment('echo "$REPO" $MISSING', vars, 'darwin'), ['echo', '/tmp/my-repo', '$MISSING']);
});

test('shell-parser: isGitBinary, parseCommandWrapper, extractInlineShellString & resolveDirectoryChange', () => {
  assert.equal(sp.isGitBinary(''), false);
  assert.equal(sp.isGitBinary('/usr/bin/git', 'darwin'), true);
  assert.equal(sp.isGitBinary('C:\\Program Files\\Git\\cmd\\GIT.EXE', 'win32'), true);
  assert.equal(sp.isGitBinary('git.cmd', 'win32'), true);
  assert.equal(sp.isGitBinary('mygit', 'darwin'), false);

  const wrapped = sp.parseCommandWrapper(
    [
      '(', 'FOO=1', 'env', '-i', '-u', 'OLD', '--chdir', '/tmp', '--', 'BAR=2',
      'command', '-p', '--', 'nohup', 'time', '-p', 'exec', '-c', '-a', 'git0', '--',
      'sudo', '-u', 'root', '-E', '--', 'nice', '-n', '5', '--', 'xargs', '-I', '{}', '-0', '--', 'git', 'status',
    ],
    'darwin'
  );
  assert.deepEqual(wrapped, { env: { FOO: '1', BAR: '2' }, cmdTokens: ['git', 'status'] });
  assert.deepEqual(sp.parseCommandWrapper(['env.exe', 'A=1', 'git.exe', 'log'], 'win32'), {
    env: { A: '1' },
    cmdTokens: ['git.exe', 'log'],
  });

  assert.equal(sp.extractInlineShellString([]), '');
  assert.equal(sp.extractInlineShellString(['python3', '-c', 'print(1)']), '');
  assert.equal(sp.extractInlineShellString(['cmd.exe', '/d', '/c', 'git', 'status'], 'win32'), 'git status');
  assert.equal(sp.extractInlineShellString(['cmd', '/k', 'echo hi'], 'win32'), 'echo hi');
  assert.equal(sp.extractInlineShellString(['cmd', 'script.bat'], 'win32'), '');
  assert.equal(sp.extractInlineShellString(['pwsh.exe', '-NoProfile', '-c', 'git', 'diff'], 'win32'), 'git diff');
  const b64 = Buffer.from('git push --force', 'utf16le').toString('base64');
  assert.equal(sp.extractInlineShellString(['powershell', '-enc', b64], 'win32'), 'git push --force');
  assert.equal(sp.extractInlineShellString(['powershell', '-File', 'a.ps1'], 'win32'), '');
  assert.equal(sp.extractInlineShellString(['bash', '-o', 'pipefail', '+e', '+o', 'errexit', '-lc', 'git push']), 'git push');
  assert.equal(sp.extractInlineShellString(['sh', '--', '-c', 'nope']), '');
  assert.equal(sp.extractInlineShellString(['zsh', 'script.zsh', '-c', 'nope']), '');
  assert.equal(sp.extractInlineShellString(['bash', '-c']), '');

  assert.equal(sp.resolveDirectoryChange([], '/a', '/b'), null);
  assert.equal(sp.resolveDirectoryChange(['ls', '/a'], '/a', '/b'), null);
  assert.deepEqual(sp.resolveDirectoryChange(['cd'], '/a', '/b', { platform: 'darwin' }), { nextDir: os.homedir(), prevDir: '/a' });
  assert.deepEqual(sp.resolveDirectoryChange(['cd', '-'], '/a', '/b', { platform: 'darwin' }), { nextDir: '/b', prevDir: '/a' });
  assert.deepEqual(sp.resolveDirectoryChange(['cd', '--', '/x'], '/a', '/b', { platform: 'darwin' }), {
    nextDir: path.resolve('/a', '/x'), prevDir: '/a',
  });
  assert.deepEqual(sp.resolveDirectoryChange(['Set-Location', '-Path', 'D:'], 'C:\\base', 'C:\\prev', { platform: 'win32' }), {
    nextDir: 'D:\\', prevDir: 'C:\\base',
  });
  assert.deepEqual(
    sp.resolveDirectoryChange(['chdir', '/d', '--', 'D:\\repo\\sub\\..'], 'C:\\base', 'C:\\prev', { platform: 'win32' }),
    { nextDir: 'D:\\repo', prevDir: 'C:\\base' }
  );
  assert.deepEqual(
    sp.resolveDirectoryChange(['Push-Location', '-LiteralPath', 'child'], 'C:\\base', 'C:\\prev', { platform: 'win32' }),
    { nextDir: 'C:\\base\\child', prevDir: 'C:\\base' }
  );
});

test('shell-parser: extractGitInvocationsDetailed handles multiline, nested shells, flags, pipelines & win32 -C', () => {
  const complex = [
    "# don't skip this",
    'export TARGET=/tmp/r1',
    'SUB=r2',
    'cd /tmp/base | cat',
    'cd /tmp/work',
    'git \\',
    '  --no-pager -C "$TARGET" -c user.name=Bot -cfoo=bar --git-dir=/tmp/.git --git-dir /tmp/.git2 --exec-path=/usr/lib -Z -- push --force origin main',
    'exec bash -o pipefail -c "sh -c \'git -Csub --work-tree=/tmp/wt --work-tree /tmp/wt2 commit -m ok\'"',
  ].join('\n');
  const res = sp.extractGitInvocationsDetailed(complex, '/tmp/init', 0, 'darwin');
  assert.equal(res.finalDir, path.resolve('/tmp/work'));
  assert.equal(res.invocations.length, 2);
  assert.equal(res.invocations[0].subcommand, 'push');
  assert.equal(res.invocations[0].targetDir, path.resolve('/tmp/r1'));
  assert.deepEqual(res.invocations[0].subArgs, ['--force', 'origin', 'main']);
  assert.equal(res.invocations[1].subcommand, 'commit');
  assert.equal(res.invocations[1].targetDir, path.resolve('/tmp/wt2'));

  assert.doesNotThrow(() => sp.extractGitInvocations(`bash -c 'sh -c "zsh -c \\"sh -c git\\""'`, '/tmp', 'darwin'));

  const winInvs = sp.extractGitInvocations(
    'git.exe -C D:\\repo --work-tree=D:\\repo\\wt status && git -C sub commit -m hi',
    'C:\\Users\\dev',
    'win32'
  );
  assert.equal(winInvs.length, 2);
  assert.equal(winInvs[0].targetDir, 'D:\\repo\\wt');
  assert.equal(winInvs[1].targetDir, 'C:\\Users\\dev\\sub');

  const pipeRes = sp.extractGitInvocationsDetailed('export X=1 | Y=2 | git --version', '/tmp', 0, 'darwin');
  assert.equal(pipeRes.invocations.length, 0);
});

test('shell-parser: extractWriteRedirectTargets, getShellSegmentWriteInfo, extractSshRemoteCommand & extractCommandSubstitutions', () => {
  assert.deepEqual(sp.extractWriteRedirectTargets('echo hi'), []);
  assert.deepEqual(
    sp.extractWriteRedirectTargets(
      `echo '>' ">" \\> <> rw.txt <<< herestr >> app.txt >| clob.txt > 's f.txt' > "d\\"f.txt" > esc\\ f.txt > /dev/null 2>&1`,
      'darwin'
    ),
    ['rw.txt', 'app.txt', 'clob.txt', 's f.txt', 'd"f.txt', 'esc f.txt']
  );
  assert.deepEqual(sp.extractWriteRedirectTargets('echo hi > /dev/null', 'darwin', { includeDevNull: true }), ['/dev/null']);
  // stdoutOnly must skip `2>>` and `2>|` completely
  assert.deepEqual(sp.extractWriteRedirectTargets('cat 2>> err.log 2>| err2.log 2> err3.log', 'darwin', { stdoutOnly: true }), []);
  assert.deepEqual(
    sp.extractWriteRedirectTargets('cat 2>> err.log 1> out.log > out2.log', 'darwin', { stdoutOnly: true }),
    ['out.log', 'out2.log']
  );
  assert.deepEqual(sp.extractWriteRedirectTargets('echo hi > \\\n  out.txt > "a\\\nb.txt" > c\\\nd.txt', 'darwin'), [
    'out.txt', 'ab.txt', 'cd.txt',
  ]);
  assert.deepEqual(sp.extractWriteRedirectTargets('echo `> "`>" > "a`"b" > x` y > NUL', 'win32'), ['a"b', 'x y']);

  assert.deepEqual(sp.getShellSegmentWriteInfo([], ''), { mutating: false, inlineScript: false });
  assert.equal(sp.getShellSegmentWriteInfo(['rm', '-f', 'a'], 'rm -f a', 'darwin').mutating, true);
  assert.equal(sp.getShellSegmentWriteInfo(['Remove-Item', 'a'], 'Remove-Item a', 'win32').mutating, true);
  assert.equal(sp.getShellSegmentWriteInfo(['sed', '-i', 's/a/b/', 'f'], 'sed -i s/a/b/ f').mutating, true);
  assert.equal(sp.getShellSegmentWriteInfo(['sed', '-n', '1p', 'f'], 'sed -n 1p f').mutating, false);
  assert.equal(sp.getShellSegmentWriteInfo(['perl', '-pi', '-e', 's/a/b/', 'f'], 'perl -pi -e s/a/b/ f').mutating, true);
  assert.deepEqual(
    sp.getShellSegmentWriteInfo(['node', '-e', 'fs.writeFileSync("a","b")'], 'node -e fs.writeFileSync("a","b")'),
    { mutating: true, inlineScript: true }
  );
  assert.equal(sp.getShellSegmentWriteInfo(['python3', '-c', "open('a','w')"], "python3 -c open('a','w')").mutating, true);
  assert.equal(sp.getShellSegmentWriteInfo(['python3', '-c', "open('a','r')"], "python3 -c open('a','r')").mutating, false);
  assert.equal(sp.getShellSegmentWriteInfo(['git', 'clean', '-fd'], 'git clean -fd').mutating, true);
  assert.equal(sp.getShellSegmentWriteInfo(['git', 'status'], 'git status').mutating, false);

  assert.equal(sp.extractSshRemoteCommand(['ssh']), '');
  assert.equal(sp.extractSshRemoteCommand(['ssh', '-p', '2222', '-i~/.ssh/k', '-t', '', '--', 'host']), '');
  assert.equal(sp.extractSshRemoteCommand(['ssh', '-p', '22', 'host', 'ls -la']), 'ls -la');
  assert.equal(sp.extractSshRemoteCommand(['ssh', 'host', 'bash', '-c', 'git status']), 'git status');
  assert.equal(sp.extractSshRemoteCommand(['ssh', 'host', 'ls', '-la']), 'ls -la');

  assert.deepEqual(sp.extractCommandSubstitutions(''), []);
  assert.deepEqual(
    sp.extractCommandSubstitutions('a \\$(no) \\`no\\` $(echo "x)y" \'z)w\' \\)k) $(outer $(inner)) `echo \\`hi\\` \\$v`', 'darwin'),
    ['echo "x)y" \'z)w\' \\)k', 'outer $(inner)', 'echo `hi` $v']
  );
  assert.deepEqual(sp.extractCommandSubstitutions('$(unterminated cmd', 'darwin'), ['unterminated cmd']);
  assert.deepEqual(sp.extractCommandSubstitutions('`unterm backtick', 'win32'), ['unterm backtick']);
});

test('shell-parser: stripAndExtractHeredocs covers file-write, ssh, piped ssh, inline-exec, <<- tabs, tee & unterminated', () => {
  assert.deepEqual(sp.stripAndExtractHeredocs('echo hi'), {
    sanitizedCommand: 'echo hi', sshBodies: [], inlineSubstitutions: [], unterminatedCount: 0,
  });

  const fw = ["# don't drop command", 'if true; then cat <<EOF >| out.txt', 'hello $(rm -rf /tmp/x) and `id`', 'EOF', 'fi'].join('\n');
  const fwRes = sp.stripAndExtractHeredocs(fw, 'darwin');
  assert.equal(fwRes.unterminatedCount, 0);
  assert.equal(fwRes.sanitizedCommand.includes('rm -rf'), false);
  assert.deepEqual(fwRes.inlineSubstitutions, ['rm -rf /tmp/x', 'id']);

  const qfw = ['tee -a -- out.txt <<-"E\\"OF" \\', '  # trailing comment', '$(should_not_extract)', '\t\tE"OF'].join('\n');
  const qfwRes = sp.stripAndExtractHeredocs(qfw, 'darwin');
  assert.equal(qfwRes.unterminatedCount, 0);
  assert.deepEqual(qfwRes.inlineSubstitutions, []);
  assert.equal(qfwRes.sanitizedCommand.includes('should_not_extract'), false);

  // `tee -- - <<'EOF'` and `tee - << 'EOF'` have no file operand -> inline-exec (body kept!)
  assert.equal(sp.stripAndExtractHeredocs("tee -- - <<'EOF'\nkeep_me\nEOF", 'darwin').sanitizedCommand.includes('keep_me'), true);
  assert.equal(sp.stripAndExtractHeredocs("tee - << 'EOF'\nkeep_me2\nEOF", 'darwin').sanitizedCommand.includes('keep_me2'), true);

  const sshWriteRes = sp.stripAndExtractHeredocs("ssh prod 'cat > /tmp/cfg' <<'EOF'\nsecret_body\nEOF", 'darwin');
  assert.equal(sshWriteRes.sshBodies.length, 0);
  assert.equal(sshWriteRes.sanitizedCommand.includes('secret_body'), false);

  const sshExecRes = sp.stripAndExtractHeredocs("ssh prod bash <<'EOF'\necho remote_run\nEOF", 'darwin');
  assert.equal(sshExecRes.sshBodies.length, 1);
  assert.equal(sshExecRes.sshBodies[0].body, 'echo remote_run');
  assert.equal(sshExecRes.sshBodies[0].quoted, true);

  const pipeSshRes = sp.stripAndExtractHeredocs('cat <<\\EOF | ssh prod bash\necho piped_remote\nEOF', 'darwin');
  assert.equal(pipeSshRes.sshBodies.length, 1);
  assert.equal(pipeSshRes.sshBodies[0].body, 'echo piped_remote');

  const inlineRes = sp.stripAndExtractHeredocs("bash <<'EOF'\ngit push --force\nEOF", 'darwin');
  assert.equal(inlineRes.sanitizedCommand.includes('git push --force'), true);
  assert.equal(inlineRes.sanitizedCommand.includes('\nEOF'), false);

  const untermRes = sp.stripAndExtractHeredocs("cat <<'EOF' > out.txt\nrm -rf /\n", 'darwin');
  assert.equal(untermRes.unterminatedCount, 1);
  assert.equal(untermRes.sanitizedCommand.includes('rm -rf /'), true);

  assert.equal(sp.stripAndExtractHeredocs('cat <<< "hello"').unterminatedCount, 0);
  const dualRes = sp.stripAndExtractHeredocs("cat <<'A' > a.txt && cat <<'B' > b.txt\nbodyA\nA\nbodyB\nB", 'darwin');
  assert.equal(dualRes.unterminatedCount, 0);
  assert.equal(dualRes.sanitizedCommand.includes('bodyA') || dualRes.sanitizedCommand.includes('bodyB'), false);
});

// ============================================================================
// 2. core/daemon/pid.mjs — Locking, Malformed PID Recovery, Cache & Shutdown
// ============================================================================

test('daemon/pid: parsePidFileText, readProcessCommandLine cross-OS, and isOwnDaemonProcess LRU cache', () => {
  clearPidVerifyCache();
  try {
    assert.equal(parsePidFileText('12345\n'), 12345);
    assert.equal(parsePidFileText('12345corrupt'), 0);
    assert.equal(parsePidFileText('0'), 0);
    assert.equal(parsePidFileText('-5'), 0);
    assert.equal(parsePidFileText(''), 0);
    assert.equal(parsePidFileText(null), 0);

    assert.equal(
      readProcessCommandLine(77, { platform: 'linux', readFileSyncFn: () => '/usr/bin/node\0/app/core/daemon.mjs\0' }),
      '/usr/bin/node /app/core/daemon.mjs'
    );
    assert.equal(
      readProcessCommandLine(77, {
        platform: 'linux',
        readFileSyncFn: () => { throw new Error('ENOENT'); },
        execFileSyncFn: () => '  node daemon.mjs  ',
      }),
      'node daemon.mjs'
    );
    assert.equal(
      readProcessCommandLine(88, {
        platform: 'win32',
        execFileSyncFn: (bin, args) => {
          assert.equal(bin, 'powershell');
          assert.ok(args[2].includes('ProcessId=88'));
          return 'C:\\node.exe C:\\anti-claude\\core\\daemon.mjs\r\n';
        },
      }),
      'C:\\node.exe C:\\anti-claude\\core\\daemon.mjs'
    );
    assert.equal(readProcessCommandLine(88, { platform: 'win32', execFileSyncFn: () => { throw new Error('fail'); } }), '');
    assert.equal(readProcessCommandLine(89, { platform: 'darwin', execFileSyncFn: () => { throw new Error('fail'); } }), '');

    assert.equal(isOwnDaemonProcess(0), false);
    assert.equal(isOwnDaemonProcess(-1), false);
    assert.equal(isOwnDaemonProcess(1.5), false);
    assert.equal(isOwnDaemonProcess(process.pid), true);

    let nowMs = 10_000;
    let reads = 0;
    const reader = (pid) => {
      reads += 1;
      return pid % 2 === 0 ? `node /opt/app/core/daemon.mjs --id ${pid}` : 'sleep 60';
    };
    const cacheOpts = { commandReader: reader, killProbe: () => true, useCacheOverride: true, nowFn: () => nowMs };
    assert.equal(isOwnDaemonProcess(50002, cacheOpts), true);
    assert.equal(reads, 1);
    nowMs += 5000;
    assert.equal(isOwnDaemonProcess(50002, cacheOpts), true);
    assert.equal(reads, 1, 'hit cache within 15s TTL');
    nowMs += 15_000;
    assert.equal(isOwnDaemonProcess(50002, cacheOpts), true);
    assert.equal(reads, 2, 're-verified after TTL expiry');
    for (let p = 60000; p < 60140; p += 2) {
      assert.equal(isOwnDaemonProcess(p, cacheOpts), true);
    }
    assert.equal(
      isOwnDaemonProcess(60138, {
        ...cacheOpts,
        killProbe: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); },
      }),
      false
    );
    assert.equal(isOwnDaemonProcess(50001, cacheOpts), false);
  } finally {
    clearPidVerifyCache();
  }
});

test('daemon/pid: claimPidFile, checkPidOwnership, removeOwnPidFile, stop signals, watcher & graceful shutdown', async (t) => {
  const dir = makeTempDir('agy-pid-deep-', t);
  const pidFile = path.join(dir, 'daemon.pid');
  const stopFile = path.join(dir, 'daemon-stop.signal');
  const prevShuttingDown = runtimeState.shuttingDown;
  const prevRelaunch = runtimeState.activeRelaunchPromise;

  try {
    claimPidFile({ pidFile, stateDir: dir, stopFile, runOnce: true, bindExit: false });
    assert.equal(fs.existsSync(pidFile), false);
    assert.equal(checkPidOwnership({ pidFile, stateDir: dir, runOnce: true }), 'once');

    fs.writeFileSync(pidFile, '54321\n', 'utf8');
    requestCooperativeStop(99999, { stopFile });
    const killed = [];
    claimPidFile({
      pidFile, stateDir: dir, stopFile, runOnce: false, bindExit: false,
      isDaemonFn: (p) => p === 54321,
      killFn: (p, sig) => killed.push([p, sig]),
    });
    assert.deepEqual(killed, [[54321, 'SIGTERM']]);
    assert.equal(fs.existsSync(stopFile), false);
    assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), String(process.pid));

    // Malformed PID file must NOT trigger kill; own stopFile is preserved
    fs.writeFileSync(pidFile, '54321corrupt\n', 'utf8');
    requestCooperativeStop(process.pid, { stopFile });
    killed.length = 0;
    claimPidFile({
      pidFile, stateDir: dir, stopFile, runOnce: false, bindExit: false,
      isDaemonFn: () => true,
      killFn: (p, sig) => killed.push([p, sig]),
    });
    assert.deepEqual(killed, []);
    assert.equal(fs.existsSync(stopFile), true);

    fs.writeFileSync(pidFile, '11111\n', 'utf8');
    removeOwnPidFile(pidFile);
    assert.equal(fs.existsSync(pidFile), true);
    fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
    removeOwnPidFile(pidFile);
    assert.equal(fs.existsSync(pidFile), false);

    assert.equal(checkPidOwnership({ pidFile, stateDir: dir, runOnce: false }), 'reclaimed_missing');
    assert.equal(checkPidOwnership({ pidFile, stateDir: dir, runOnce: false }), 'owned');
    fs.writeFileSync(pidFile, 'not-a-pid', 'utf8');
    assert.equal(checkPidOwnership({ pidFile, stateDir: dir, runOnce: false, isDaemonFn: () => true }), 'reclaimed_stale');
    assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), String(process.pid));

    fs.writeFileSync(pidFile, '77777\n', 'utf8');
    let supersededBy = null;
    assert.equal(
      checkPidOwnership({
        pidFile, stateDir: dir, runOnce: false,
        isDaemonFn: (p) => p === 77777,
        onSuperseded: (owner) => { supersededBy = owner; },
      }),
      'superseded'
    );
    assert.equal(supersededBy, 77777);

    let wsClosed = 0;
    let exitCode = null;
    attachedTargets.set('pid-test-target', { ws: { close: () => { wsClosed += 1; } } });
    assert.equal(
      checkPidOwnership({
        pidFile, stateDir: dir, runOnce: false,
        isDaemonFn: (p) => p === 77777,
        exitFn: (code) => { exitCode = code; },
      }),
      'superseded'
    );
    assert.equal(wsClosed, 1);
    assert.equal(exitCode, 0);
    attachedTargets.delete('pid-test-target');
    assert.equal(checkPidOwnership({ pidFile: dir, stateDir: dir, runOnce: false }), 'error');

    fs.rmSync(stopFile, { force: true });
    assert.equal(checkStopSignal({ stopFile, pidFile }), false);
    fs.writeFileSync(stopFile, '{bad json', 'utf8');
    assert.equal(checkStopSignal({ stopFile, pidFile }), false);
    requestCooperativeStop(process.pid + 123, { stopFile });
    assert.equal(checkStopSignal({ stopFile, pidFile }), false);

    let stopHits = 0;
    requestCooperativeStop(0, { stopFile });
    assert.equal(checkStopSignal({ stopFile, pidFile, onStop: () => { stopHits += 1; } }), true);
    assert.equal(stopHits, 1);
    assert.equal(fs.existsSync(stopFile), false);

    let watchedStop = 0;
    const handle = startStopSignalWatcher({ stateDir: dir, stopFile, pidFile, pollMs: 100, onStop: () => { watchedStop += 1; } });
    try {
      requestCooperativeStop(process.pid, { stopFile });
      await new Promise((r) => setTimeout(r, 140));
      assert.ok(watchedStop >= 1);
    } finally {
      handle.stop();
    }

    fs.writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
    let shutdownExit = null;
    let closedOnShutdown = 0;
    attachedTargets.set('shutdown-t', { ws: { close: () => { closedOnShutdown += 1; } } });
    runtimeState.shuttingDown = false;
    runtimeState.activeRelaunchPromise = Promise.resolve();
    triggerGracefulShutdown(pidFile, { relaunchTimeoutMs: 50, exitFn: (c) => { shutdownExit = c; } });
    triggerGracefulShutdown(pidFile, { exitFn: () => { shutdownExit = 99; } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(shutdownExit, 0);
    assert.equal(closedOnShutdown, 1);
    assert.equal(fs.existsSync(pidFile), false);
  } finally {
    runtimeState.shuttingDown = prevShuttingDown;
    runtimeState.activeRelaunchPromise = prevRelaunch;
    attachedTargets.delete('pid-test-target');
    attachedTargets.delete('shutdown-t');
  }
});

// ============================================================================
// 3. core/daemon/remote/gateway-supervisor.mjs — Lifecycle, Races & Backoff
// ============================================================================

function makeFakeGatewayChild({ connected = true, pid = 40001, autoExitOnIpc = false, autoExitOnSigterm = false, throwOnSend = false, throwOnKill = false } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.connected = connected;
  child.killed = false;
  child.exitCode = null;
  child.ipcMessages = [];
  child.signals = [];
  child.send = (msg) => {
    if (throwOnSend) throw new Error('ERR_IPC_CHANNEL_CLOSED');
    child.ipcMessages.push(msg);
    if (autoExitOnIpc) {
      queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0, null); });
    }
  };
  child.kill = (sig) => {
    if (throwOnKill) throw new Error('ESRCH');
    child.signals.push(sig);
    child.killed = true;
    if (sig === 'SIGKILL' || (sig === 'SIGTERM' && autoExitOnSigterm)) {
      queueMicrotask(() => { child.exitCode = sig === 'SIGKILL' ? null : 0; child.emit('exit', child.exitCode, sig); });
    }
  };
  return child;
}

test('gateway-supervisor: stopGatewayChildSync & stopGatewayChildGracefully prevent stop-during-restart & Windows zombie races', async () => {
  stopGatewayChildSync(null);
  await stopGatewayChildGracefully(null);

  let timerFired = false;
  const stTimer = { gatewayChild: null, restartTimer: setTimeout(() => { timerFired = true; }, 30) };
  stopGatewayChildSync(stTimer);
  assert.equal(stTimer.restartTimer, 0);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(timerFired, false);

  const posixChild = makeFakeGatewayChild({ connected: true });
  stopGatewayChildSync({ gatewayChild: posixChild }, { platform: 'darwin' });
  assert.equal(posixChild.ipcMessages.length, 1);
  assert.deepEqual(posixChild.signals, ['SIGTERM']);

  const winConn = makeFakeGatewayChild({ connected: true });
  stopGatewayChildSync({ gatewayChild: winConn }, { platform: 'win32' });
  assert.equal(winConn.ipcMessages.length, 1);
  assert.deepEqual(winConn.signals, []);

  const winBrokenIpc = makeFakeGatewayChild({ connected: true, throwOnSend: true });
  stopGatewayChildSync({ gatewayChild: winBrokenIpc }, { platform: 'win32' });
  assert.deepEqual(winBrokenIpc.signals, ['SIGTERM']);

  const ipcChild = makeFakeGatewayChild({ connected: true, autoExitOnIpc: true });
  await stopGatewayChildGracefully({ gatewayChild: ipcChild }, { termDelayMs: 20, killDelayMs: 60, unrefTimers: false });
  assert.equal(ipcChild.ipcMessages[0].type, 'shutdown');
  assert.deepEqual(ipcChild.signals, []);

  const termChild = makeFakeGatewayChild({ connected: true, autoExitOnSigterm: true });
  await stopGatewayChildGracefully({ gatewayChild: termChild }, { termDelayMs: 15, killDelayMs: 80, unrefTimers: false });
  assert.deepEqual(termChild.signals, ['SIGTERM']);

  const stubborn = makeFakeGatewayChild({ connected: true });
  await stopGatewayChildGracefully({ gatewayChild: stubborn }, { termDelayMs: 10, killDelayMs: 30, unrefTimers: false });
  assert.deepEqual(stubborn.signals, ['SIGTERM', 'SIGKILL']);

  const disconnThrow = makeFakeGatewayChild({ connected: false, throwOnKill: true });
  await stopGatewayChildGracefully({ gatewayChild: disconnThrow }, { termDelayMs: 10, killDelayMs: 30, unrefTimers: false });

  // stopGatewayChildSync during in-flight graceful stop also terminates stoppingChild
  const slowChild = makeFakeGatewayChild({ connected: true });
  const sharedState = { gatewayChild: slowChild, restartTimer: 0 };
  const stopPromise = stopGatewayChildGracefully(sharedState, { termDelayMs: 200, killDelayMs: 400, unrefTimers: false });
  assert.equal(sharedState.gatewayChild, null);
  assert.equal(sharedState.stoppingChild, slowChild);
  stopGatewayChildSync(sharedState, { platform: 'darwin' });
  assert.ok(slowChild.signals.includes('SIGTERM'));
  slowChild.emit('exit', 0, 'SIGTERM');
  await stopPromise;
  assert.equal(sharedState.stoppingChild, null);
  assert.equal(sharedState.stoppingPromise, null);
});

test('gateway-supervisor: reconcileGatewayProcess handles config reload lock, backoff, spawn error & disable', async (t) => {
  const dir = makeTempDir('agy-gw-sup-', t);
  const configFile = path.join(dir, 'config.json');
  const gatewayScript = path.join(dir, 'server.mjs');
  fs.writeFileSync(gatewayScript, '// fake gateway\n', 'utf8');

  const forked = [];
  let fakeNow = 10_000;
  const st = {
    shuttingDown: false, gatewayChild: null, restartTimer: 0, stoppingChild: null, stoppingPromise: null,
    backoffIdx: 0, lastConfigRaw: '', gatewayScript, udsWriteToken: 'tok-synthetic-001',
    paths: { remoteDir: dir, configFile, sockPath: path.join(dir, 'bridge.sock') },
  };

  reconcileGatewayProcess(null);
  st.shuttingDown = true;
  reconcileGatewayProcess(st);
  st.shuttingDown = false;
  fs.writeFileSync(configFile, '{corrupt', 'utf8');
  reconcileGatewayProcess(st, { forkFn: () => { throw new Error('must not fork'); } });
  assert.equal(st.gatewayChild, null);

  fs.writeFileSync(configFile, JSON.stringify({ enabled: true, port: 18791 }), 'utf8');
  const forkFn = (script, _args, opts) => {
    const c = makeFakeGatewayChild({ connected: true, pid: 41000 + forked.length });
    forked.push({ script, opts, child: c });
    return c;
  };
  const opts = { forkFn, backoffMs: [15, 30, 60], stableResetMs: 5000, nowFn: () => fakeNow, termDelayMs: 50, killDelayMs: 120 };
  reconcileGatewayProcess(st, opts);
  assert.equal(forked.length, 1);
  assert.equal(forked[0].opts.env.MAGA_REMOTE_UDS_TOKEN, 'tok-synthetic-001');

  // Config reload blocks concurrent double-fork while old child exits
  fs.writeFileSync(configFile, JSON.stringify({ enabled: true, port: 18792 }), 'utf8');
  reconcileGatewayProcess(st, opts);
  reconcileGatewayProcess(st, opts);
  assert.equal(forked.length, 1);
  forked[0].child.exitCode = 0;
  forked[0].child.emit('exit', 0, null);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(forked.length, 2);

  // Crash backoff + stable uptime reset
  forked[1].child.exitCode = 1;
  forked[1].child.emit('exit', 1, null);
  assert.equal(st.backoffIdx, 1);
  assert.ok(st.restartTimer);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(forked.length, 3);

  fakeNow += 10_000;
  forked[2].child.exitCode = 1;
  forked[2].child.emit('exit', 1, null);
  assert.equal(st.backoffIdx, 1);

  // Disabling while restartTimer is pending clears timer immediately
  fs.writeFileSync(configFile, JSON.stringify({ enabled: false }), 'utf8');
  reconcileGatewayProcess(st, opts);
  assert.equal(st.restartTimer, 0);
  assert.equal(st.backoffIdx, 0);

  const prevWarn = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    fs.writeFileSync(configFile, JSON.stringify({ enabled: true, port: 18793 }), 'utf8');
    reconcileGatewayProcess(st, { ...opts, forkFn: () => makeFakeGatewayChild({ pid: null }) });
    st.gatewayChild.emit('error', new Error('spawn ENOENT'));
    assert.equal(st.gatewayChild, null);
    assert.ok(warns.some((w) => w.includes('Gateway child error')));
    stopGatewayChildSync(st);

    reconcileGatewayProcess(st, { ...opts, forkFn: () => { throw new Error('EAGAIN'); } });
    assert.ok(warns.some((w) => w.includes('Failed to fork gateway')));
  } finally {
    console.warn = prevWarn;
    stopGatewayChildSync(st);
  }
});

test('gateway-supervisor: reclaimOrphanGateway validates pid/cmdline and escalates SIGTERM -> SIGKILL cleanly', async (t) => {
  const dir = makeTempDir('agy-gw-reclaim-', t);
  const pidFile = path.join(dir, 'gateway.pid');

  await reclaimOrphanGateway(dir, { killFn: () => { throw new Error('must not call'); } });
  fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid }), 'utf8');
  await reclaimOrphanGateway(dir, { killFn: () => { throw new Error('must not kill self'); } });

  fs.writeFileSync(pidFile, JSON.stringify({ pid: 55100 }), 'utf8');
  await reclaimOrphanGateway(dir, { killFn: () => { throw new Error('ESRCH'); } });

  const kills = [];
  await reclaimOrphanGateway(dir, {
    killFn: (pid, sig) => kills.push([pid, sig]),
    readCmdFn: async () => 'node unrelated-server.mjs',
  });
  assert.deepEqual(kills, [[55100, 0]]);

  kills.length = 0;
  let polls = 0;
  await reclaimOrphanGateway(dir, {
    killFn: (pid, sig) => {
      kills.push([pid, sig]);
      if (sig === 0 && polls > 0) throw new Error('ESRCH');
    },
    readCmdFn: async () => 'node /opt/agy/remote/gateway/server.mjs',
    sleepFn: async () => { polls += 1; },
  });
  assert.deepEqual(kills, [[55100, 0], [55100, 'SIGTERM'], [55100, 0]]);

  kills.length = 0;
  let clock = 1000;
  await reclaimOrphanGateway(dir, {
    killFn: (pid, sig) => kills.push([pid, sig]),
    readCmdFn: async () => 'node C:\\agy\\remote\\gateway\\server.mjs',
    nowFn: () => clock,
    sleepFn: async (ms) => { clock += ms; },
    timeoutMs: 250,
    pollMs: 100,
  });
  assert.equal(kills.at(-1)[1], 'SIGKILL');
});

// ============================================================================
// 4. core/daemon/sync-loop.mjs — Re-entrancy, Hysteresis, Error Isolation & Verify
// ============================================================================

test('sync-loop: sync handles shuttingDown guard, re-entrancy, fallback backoff, 3-fail hysteresis, error isolation & skipped TTL', async () => {
  const prevShuttingDown = runtimeState.shuttingDown;
  const prevPort = runtimeState.lastReachablePort;
  const prevWarn = console.warn;
  resetSyncLoopStateForTest();
  attachedTargets.clear();
  skippedNonHostTargets.clear();
  targetThemeModes.clear();
  fallbackBackoffUntil.clear();

  try {
    runtimeState.shuttingDown = true;
    let pidChecks = 0;
    await sync({ _deps: { checkPidOwnership: () => { pidChecks += 1; } } });
    assert.equal(pidChecks, 0);
    runtimeState.shuttingDown = false;

    let nowMs = 100_000;
    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    let fetchCalls = 0;
    let driftCalls = 0;
    let maintCalls = 0;
    let maintInvalidated = 0;
    const attachedIds = [];

    const makeDeps = (overrides = {}) => ({
      nowFn: () => nowMs,
      runOnce: false,
      checkPidOwnership: () => { pidChecks += 1; },
      rebuildBundleIfNeeded: () => false,
      getActiveConfig: () => ({
        enabled: true,
        modules: { customCss: true },
        endpoints: [{ channel: 'darwin', portFile: '/fake/port', fallbackPort: 9222, conversationsDir: '/fake/c' }],
      }),
      readPort: () => 9333,
      fetchTargets: async () => ({ ok: true, targets: [] }),
      isAntigravityFallbackPort: async () => false,
      attachTarget: async (page, endpoint) => {
        attachedIds.push(page.id);
        attachedTargets.set(page.id, {
          id: page.id, type: page.type, endpoint, hostConfirmed: true,
          ws: { readyState: WebSocket.OPEN, close() { this.readyState = 3; } },
          updateTargetUrl() {},
          async updateNewDocScript() {},
          async checkAndInject() {},
          async syncMetricsForSession() {},
        });
      },
      hostDriftMonitor: { tick: async () => { driftCalls += 1; } },
      invalidateMaintenanceSchedule: () => { maintInvalidated += 1; },
      runMaintenanceTick: async () => { maintCalls += 1; },
      ...overrides,
    });

    const p1 = sync({
      _deps: makeDeps({
        fetchTargets: async () => {
          fetchCalls += 1;
          await firstGate;
          return {
            ok: true,
            targets: [
              { id: 'pg-1', type: 'page', url: 'https://127.0.0.1:9333/c/1', title: 'Main', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/1' },
              { id: 'pg-2', type: 'page', url: 'https://127.0.0.1:9333/c/2', title: 'Second', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/2' },
              { id: 'if-1', type: 'iframe', url: 'plugin://swarm--abc/index.html', title: 'Swarm', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/3' },
              { id: 'skip-dt', type: 'page', url: 'devtools://devtools/bundled', title: 'DevTools', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/4' },
              { id: 'skip-lp', type: 'page', url: 'https://127.0.0.1:9333/', title: 'Launchpad', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/5' },
              { id: 'skip-nh', type: 'page', url: 'https://127.0.0.1:9333/nh', title: 'NH', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/6' },
            ],
          };
        },
      }),
    });
    skippedNonHostTargets.set('skip-nh', { origin: 'https://127.0.0.1:9333', expiresAt: nowMs + 5000 });
    skippedNonHostTargets.set('gone-nh', { origin: 'https://127.0.0.1:9333', expiresAt: nowMs + 5000 });

    await sync({ _deps: makeDeps({ fetchTargets: async () => { fetchCalls += 99; return { ok: true, targets: [] }; } }) });
    releaseFirst();
    await p1;

    assert.equal(fetchCalls, 1);
    assert.equal(pidChecks, 1);
    assert.deepEqual(attachedIds, ['pg-1', 'pg-2', 'if-1']);
    assert.equal(skippedNonHostTargets.has('skip-nh'), true);
    assert.equal(skippedNonHostTargets.has('gone-nh'), false);
    assert.equal(runtimeState.lastReachablePort, 9333);
    assert.equal(driftCalls, 1);
    assert.equal(maintCalls, 1);

    // Error isolation inside syncBatch: throwing pg-1 must NOT starve pg-2 or reject sync()
    let pg2Updated = 0;
    let pg2DocUpdated = 0;
    attachedTargets.get('pg-1').updateNewDocScript = async () => { throw new Error('ws_closed_mid_tick'); };
    attachedTargets.get('pg-2').updateNewDocScript = async () => { pg2DocUpdated += 1; };
    attachedTargets.get('pg-2').syncMetricsForSession = async () => { pg2Updated += 1; };
    nowMs += 11_000;
    await sync({
      _deps: makeDeps({
        rebuildBundleIfNeeded: () => true,
        fetchTargets: async () => ({
          ok: true,
          targets: [
            { id: 'pg-1', type: 'page', url: 'https://127.0.0.1:9333/c/1', title: 'Main', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/1' },
            { id: 'pg-2', type: 'page', url: 'https://127.0.0.1:9333/c/2', title: 'Second', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/2' },
            { id: 'if-1', type: 'iframe', url: 'plugin://swarm--abc/index.html', title: 'Swarm', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/3' },
            { id: 'skip-nh', type: 'page', url: 'https://127.0.0.1:9333/nh', title: 'NH', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/6' },
          ],
        }),
      }),
    });
    assert.equal(pidChecks, 2);
    assert.equal(pg2DocUpdated, 1);
    assert.equal(pg2Updated, 1);
    assert.equal(maintInvalidated, 1);
    assert.equal(attachedTargets.has('skip-nh'), true);

    // 3-failure hysteresis + fallback backoff + disabled theme clear
    targetThemeModes.set('pg-1', 'dark');
    const failingDeps = makeDeps({
      getActiveConfig: () => ({
        enabled: false,
        modules: { customCss: true },
        endpoints: [{ channel: 'darwin', portFile: '/fake/port', fallbackPort: 9222 }],
      }),
      readPort: () => 0,
      isAntigravityFallbackPort: async () => false,
    });
    await sync({ _deps: failingDeps });
    assert.equal(targetThemeModes.size, 0);
    assert.equal(attachedTargets.has('pg-1'), true);
    assert.ok(fallbackBackoffUntil.get(9222) > nowMs);
    await sync({ _deps: failingDeps });
    assert.equal(attachedTargets.has('pg-1'), true);
    await sync({ _deps: failingDeps });
    assert.equal(attachedTargets.size, 0);

    // Fallback port success clears backoff and attaches target
    nowMs += 15_000;
    await sync({
      _deps: makeDeps({
        readPort: () => 0,
        isAntigravityFallbackPort: async () => true,
        fetchTargets: async (port) => ({
          ok: true,
          targets: port === 9222
            ? [{ id: 'fb-1', type: 'page', url: 'vscode-file://vscode-app/index.html', title: 'AG', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/fb' }]
            : [],
        }),
      }),
    });
    assert.equal(attachedTargets.has('fb-1'), true);
    assert.equal(fallbackBackoffUntil.has(9222), false);
    assert.equal(runtimeState.lastReachablePort, 9222);

    const warns = [];
    console.warn = (...a) => warns.push(a.join(' '));
    await sync({ _deps: makeDeps({ rebuildBundleIfNeeded: () => { throw new Error('corrupt_fs'); } }) });
    assert.ok(warns.some((w) => w.includes('corrupt_fs')));
    await sync({ _deps: makeDeps({ fetchTargets: async () => ({ ok: true, targets: [] }) }) });
    assert.equal(attachedTargets.size, 0);
  } finally {
    console.warn = prevWarn;
    runtimeState.shuttingDown = prevShuttingDown;
    runtimeState.lastReachablePort = prevPort;
    attachedTargets.clear();
    skippedNonHostTargets.clear();
    targetThemeModes.clear();
    fallbackBackoffUntil.clear();
    resetSyncLoopStateForTest();
  }
});

test('sync-loop: runVerifyOnce handles retry + injectNow fallback, disabled config & unreachable exit codes', async () => {
  attachedTargets.clear();
  try {
    let injected = 0;
    let closed = 0;
    let exitCode = null;
    const logs = [];
    const fakeEntry = {
      type: 'page', hostConfirmed: true,
      ws: { close: () => { closed += 1; } },
      async send() {
        return {
          result: {
            result: {
              value: injected > 0
                ? { themeStyle: { present: true, length: 512 }, customStyle: { present: true, length: 1024 } }
                : { themeStyle: { present: false, length: 0 }, customStyle: { present: false, length: 0 } },
            },
          },
        };
      },
      async injectNow() { injected += 1; },
    };
    const r1 = await runVerifyOnce({
      _deps: {
        sync: async () => { attachedTargets.set('v1', fakeEntry); },
        getActiveConfig: () => ({ enabled: true, modules: { customCss: true } }),
        getCachedVersion: () => 'anti-claude-test',
        sleepFn: async () => {},
        retryDelayMs: 0,
        logFn: (s) => logs.push(s),
        exitFn: (c) => { exitCode = c; },
      },
    });
    assert.equal(r1.ok, true);
    assert.equal(injected, 1);
    assert.equal(closed, 1);
    assert.equal(exitCode, 0);
    assert.equal(JSON.parse(logs[0]).live.targets, 1);

    attachedTargets.clear();
    exitCode = null;
    const r2 = await runVerifyOnce({
      _deps: {
        sync: async () => {},
        getActiveConfig: () => ({ enabled: true, modules: { customCss: true } }),
        getCachedVersion: () => 'anti-claude-test',
        logFn: () => {},
        exitFn: (c) => { exitCode = c; },
      },
    });
    assert.equal(r2.ok, false);
    assert.equal(exitCode, 1);

    attachedTargets.clear();
    exitCode = null;
    const r3 = await runVerifyOnce({
      _deps: {
        sync: async () => {
          attachedTargets.set('v3', {
            type: 'page', hostConfirmed: true, ws: { close() {} },
            async send() { throw new Error('eval err'); },
          });
        },
        getActiveConfig: () => ({ enabled: false, modules: { customCss: true } }),
        getCachedVersion: () => 'anti-claude-test',
        logFn: () => {},
        exitFn: (c) => { exitCode = c; },
      },
    });
    assert.equal(r3.ok, true);
    assert.equal(exitCode, 0);
  } finally {
    attachedTargets.clear();
  }
});

// ============================================================================
// 5. core/install/service.mjs — macOS/Windows/Linux Lifecycle, Escaping & Edge Cases
// ============================================================================

test('install/service: helpers, waitForActiveRelaunchWindow & spawnDetachedDaemon error safety', (t) => {
  const dir = makeTempDir('agy-svc-basic-', t);
  assert.ok(getWinStartupVbsFile(dir, { APPDATA: path.join(dir, 'AppData') }).endsWith('Anti-Claude-Daemon.vbs'));
  assert.equal(getLinuxSystemdUnitPath(dir), path.join(dir, '.config', 'systemd', 'user', 'anti-claude-daemon.service'));

  let nowMs = 50_000;
  let sleeps = 0;
  waitForActiveRelaunchWindow(1000, { stateDir: dir, nowFn: () => nowMs, sleepFn: () => { sleeps += 1; } });
  assert.equal(sleeps, 0);

  fs.writeFileSync(path.join(dir, 'relaunch-intent.json'), JSON.stringify({ startedAt: nowMs - 14_700 }), 'utf8');
  waitForActiveRelaunchWindow(2000, {
    stateDir: dir, nowFn: () => nowMs, sleepFn: (ms) => { sleeps += 1; nowMs += ms; },
  });
  assert.equal(sleeps, 2);

  const logFile = path.join(dir, 'logs', 'daemon.log');
  let unrefCalled = false;
  let capturedChild = null;
  const pid = spawnDetachedDaemon('/fake/node', {
    daemonLogFile: logFile, daemonScript: '/fake/daemon.mjs', userDir: path.join(dir, 'user'),
    spawnFn: () => {
      const c = new EventEmitter();
      c.pid = 71234;
      c.unref = () => { unrefCalled = true; };
      capturedChild = c;
      return c;
    },
  });
  assert.equal(pid, 71234);
  assert.equal(unrefCalled, true);
  assert.equal(fs.existsSync(logFile), true);
  assert.doesNotThrow(() => capturedChild.emit('error', new Error('ENOENT')));
});

test('install/service: ensureCoreDaemon, disableCoreDaemon & inspectCoreDaemon across darwin, linux & win32', (t) => {
  const root = makeTempDir('agy-svc-all-', t);
  const home = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const userDir = path.join(root, 'user');
  const fakeTmp = path.join(root, 'tmp');
  const permRepo = path.join(root, 'tmp-perm', process.platform === 'win32' ? "a&b'c" : 'a&b"c<d>');
  const tempRepo = path.join(fakeTmp, 'ephemeral-repo');
  const fakeNode = path.join(permRepo, 'node');
  const fakeScript = path.join(permRepo, 'core', 'daemon.mjs');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.dirname(fakeScript), { recursive: true });
  fs.mkdirSync(tempRepo, { recursive: true });
  fs.writeFileSync(fakeNode, '', 'utf8');
  fs.writeFileSync(fakeScript, '', 'utf8');

  assert.deepEqual(ensureCoreDaemon({ noLaunchd: true }), { ok: true, skipped: 'launchd_disabled' });

  assert.deepEqual(
    ensureCoreDaemon({
      platform: 'darwin', noLaunchd: false, repoRoot: tempRepo, tmpDir: fakeTmp,
      stateDir, userDir, nodePathOverride: fakeNode, spawnDetachedFn: () => 88001,
    }),
    { ok: true, mode: 'detached_temp', pid: 88001 }
  );

  // darwin permanent repo with `/tmp-perm` prefix + XML special chars `&"<>`
  const daemonPlist = path.join(home, 'Library', 'LaunchAgents', 'test.daemon.plist');
  const launchCalls = [];
  let printCount = 0;
  let fakeNow = 10_000;
  const macRes = ensureCoreDaemon({
    platform: 'darwin', noLaunchd: false, repoRoot: permRepo, tmpDir: fakeTmp,
    stateDir, userDir, daemonPlist, daemonLabel: 'test.daemon', daemonScript: fakeScript,
    daemonLogFile: path.join(stateDir, 'daemon.log'), nodePathOverride: fakeNode, uidOverride: 501,
    nowFn: () => fakeNow, sleepFn: (ms) => { fakeNow += ms; },
    execFileSyncFn: (bin, args) => {
      launchCalls.push([bin, ...args]);
      if (args[0] === 'print' && ++printCount >= 3) throw new Error('not loaded');
      return '';
    },
  });
  assert.equal(macRes.ok, true);
  assert.ok(launchCalls.some((c) => c[1] === 'bootout'));
  assert.ok(launchCalls.some((c) => c[1] === 'bootstrap'));

  const pidFile = path.join(stateDir, 'daemon.pid');
  fs.writeFileSync(pidFile, '44556\n', 'utf8');
  const macInsp = inspectCoreDaemon({
    platform: 'darwin', pidFile, daemonPlist, daemonLabel: 'test.daemon', isMatchingPidFn: (p) => p === 44556,
  });
  assert.equal(macInsp.installed, true);
  assert.equal(macInsp.running, true);
  assert.equal(macInsp.nodePath, fakeNode);
  assert.equal(macInsp.nodeExists, true);
  assert.equal(macInsp.scriptPath, fakeScript);
  assert.equal(macInsp.scriptExists, true);

  // Cross-OS XML entity round-trip (`&`, `"`, `<`, `>`) without requiring NTFS-illegal directory names
  const xmlPlist = path.join(home, 'Library', 'LaunchAgents', 'test.xml-escape.plist');
  const xmlNode = '/opt/a&b"c<d>/node';
  const xmlScript = '/opt/a&b"c<d>/core/daemon.mjs';
  assert.equal(
    ensureCoreDaemon({
      platform: 'darwin', noLaunchd: false, repoRoot: '/opt/a&b"c<d>', tmpDir: fakeTmp,
      stateDir, userDir, daemonPlist: xmlPlist, daemonLabel: 'test.xml', daemonScript: xmlScript,
      nodePathOverride: xmlNode, uidOverride: 501, sleepFn: () => {}, execFileSyncFn: () => '',
    }).ok,
    true
  );
  const xmlInsp = inspectCoreDaemon({ platform: 'darwin', pidFile, daemonPlist: xmlPlist });
  assert.equal(xmlInsp.nodePath, xmlNode);
  assert.equal(xmlInsp.scriptPath, xmlScript);

  let kickstarted = false;
  assert.equal(
    ensureCoreDaemon({
      platform: 'darwin', noLaunchd: false, repoRoot: permRepo, tmpDir: fakeTmp,
      stateDir, userDir, daemonPlist, daemonLabel: 'test.daemon', daemonScript: fakeScript,
      nodePathOverride: fakeNode, uidOverride: 501, sleepFn: () => {},
      execFileSyncFn: (_b, args) => {
        if (args[0] === 'print') throw new Error('unloaded');
        if (args[0] === 'bootstrap') throw Object.assign(new Error('already'), { stderr: 'already loaded' });
        if (args[0] === 'kickstart') kickstarted = true;
        return '';
      },
    }).ok,
    true
  );
  assert.equal(kickstarted, true);

  const failExec = (_b, args) => {
    if (args[0] === 'bootstrap') throw Object.assign(new Error('fail5'), { stderr: 'Bootstrap failed: 5' });
    if (args[0] === 'print') throw new Error('unloaded');
    return '';
  };
  const macFallback = ensureCoreDaemon({
    platform: 'darwin', noLaunchd: false, repoRoot: permRepo, tmpDir: fakeTmp,
    stateDir, userDir, daemonPlist, daemonLabel: 'test.daemon', daemonScript: fakeScript,
    nodePathOverride: fakeNode, uidOverride: 501, sleepFn: () => {}, spawnDetachedFn: () => 88002, execFileSyncFn: failExec,
  });
  assert.equal(macFallback.fallbackDetached, true);
  assert.equal(macFallback.pid, 88002);

  const macHardFail = ensureCoreDaemon({
    platform: 'darwin', noLaunchd: false, repoRoot: permRepo, tmpDir: fakeTmp,
    stateDir, userDir, daemonPlist, daemonLabel: 'test.daemon', daemonScript: fakeScript,
    nodePathOverride: fakeNode, uidOverride: 501, sleepFn: () => {}, spawnDetachedFn: () => null, execFileSyncFn: failExec,
  });
  assert.equal(macHardFail.ok, false);
  assert.match(macHardFail.reason, /launchctl_bootstrap_failed/);

  // darwin disable removes plist & kills PID without touching Linux systemd unit
  const linuxUnit = getLinuxSystemdUnitPath(home);
  fs.mkdirSync(path.dirname(linuxUnit), { recursive: true });
  fs.writeFileSync(linuxUnit, '[Unit]\n', 'utf8');
  const killedPids = [];
  assert.equal(
    disableCoreDaemon({
      platform: 'darwin', noLaunchd: false, home, pidFile, daemonPlist, uidOverride: 501,
      execFileSyncFn: () => '', isMatchingPidFn: (p) => p === 44556, killFn: (p, sig) => killedPids.push([p, sig]),
    }).stopped,
    true
  );
  assert.deepEqual(killedPids, [[44556, 'SIGTERM']]);
  assert.equal(fs.existsSync(linuxUnit), true);

  assert.equal(
    disableCoreDaemon({
      platform: 'darwin', noLaunchd: false, home, pidFile, daemonPlist,
      execFileSyncFn: () => { throw new Error('must not call systemctl on darwin'); },
    }).stopped,
    false
  );
  assert.deepEqual(inspectCoreDaemon({ platform: 'darwin', pidFile, daemonPlist }), {
    installed: false, running: false, pid: null,
  });

  // linux systemd: `%`, `$`, and `"` escaping in ExecStart, systemctl success & fallback, inspect & disable
  const sysCalls = [];
  const linUserDir = path.join(root, process.platform === 'win32' ? '100%_$HOME_user' : '100%_$HOME_"user"');
  const linNodePath = '/opt/100%_$HOME_"node"/node';
  const linRes = ensureCoreDaemon({
    platform: 'linux', noLaunchd: false, home, stateDir, userDir: linUserDir,
    daemonScript: fakeScript, nodePathOverride: linNodePath,
    execFileSyncFn: (bin, args) => { sysCalls.push([bin, ...args]); return ''; },
  });
  assert.equal(linRes.systemdUnit, linuxUnit);
  const unitText = fs.readFileSync(linuxUnit, 'utf8');
  assert.ok(unitText.includes('100%%_$$HOME_\\"node\\"'));
  assert.ok(unitText.includes(process.platform === 'win32' ? '100%%_$$HOME_user' : '100%%_$$HOME_\\"user\\"'));
  assert.equal(sysCalls.length, 3);

  assert.deepEqual(
    ensureCoreDaemon({
      platform: 'linux', noLaunchd: false, home, stateDir, userDir, daemonScript: fakeScript,
      nodePathOverride: fakeNode, spawnDetachedFn: () => 88003,
      execFileSyncFn: () => { throw new Error('no systemd'); },
    }),
    { ok: true, mode: 'detached', pid: 88003 }
  );

  fs.writeFileSync(pidFile, '9999bad', 'utf8');
  const linInsp = inspectCoreDaemon({ platform: 'linux', home, pidFile, isMatchingPidFn: () => true });
  assert.equal(linInsp.installed, true);
  assert.equal(linInsp.pid, null);
  assert.equal(disableCoreDaemon({ platform: 'linux', noLaunchd: false, home, pidFile, execFileSyncFn: () => '' }).stopped, true);
  assert.equal(fs.existsSync(linuxUnit), false);

  // win32 delegation
  assert.deepEqual(
    ensureCoreDaemon({
      platform: 'win32', noLaunchd: false, home, stateDir, userDir, createShortcut: false,
      nodePathOverride: 'C:\\node.exe', ensureWinCoreDaemonFn: (a) => ({ ok: true, cs: a.createShortcut }),
    }),
    { ok: true, cs: false }
  );
  assert.deepEqual(disableCoreDaemon({ platform: 'win32', home, disableWinCoreDaemonFn: () => ({ stopped: true }) }), { stopped: true });
  assert.deepEqual(inspectCoreDaemon({ platform: 'win32', home, inspectWinCoreDaemonFn: () => ({ installed: true }) }), { installed: true });
});

test('install/service: macOS AutoUpdate LaunchAgent enable, legacy migration, inspect & disable', (t) => {
  const root = makeTempDir('agy-svc-auto-', t);
  const fakeTmp = path.join(root, 'tmp');
  const permRepo = path.join(root, 'perm', process.platform === 'win32' ? "a&b'c" : 'a&b"c');
  const tempRepo = path.join(fakeTmp, 'repo');
  const stateDir = path.join(root, 'state');
  const autosyncPlist = path.join(root, 'LaunchAgents', 'autosync.plist');
  const legacyPlist = path.join(root, 'LaunchAgents', 'legacy.plist');
  const cellarNode = path.join(root, 'Cellar', 'node', '22', 'bin', 'node');
  const cellarNodePosix = cellarNode.replace(/\\/g, '/');
  fs.mkdirSync(path.dirname(cellarNode), { recursive: true });
  fs.mkdirSync(permRepo, { recursive: true });
  fs.mkdirSync(tempRepo, { recursive: true });
  fs.writeFileSync(cellarNode, '', 'utf8');
  fs.writeFileSync(path.join(permRepo, 'install.mjs'), '', 'utf8');

  assert.deepEqual(enableMacAutoUpdateAgent({ platform: 'linux' }), { ok: false, reason: 'macos_launchd_only' });
  assert.deepEqual(enableMacAutoUpdateAgent({ platform: 'darwin', noLaunchd: true }), { ok: false, reason: 'launchd_disabled' });
  assert.match(
    enableMacAutoUpdateAgent({ platform: 'darwin', noLaunchd: false, repoRoot: tempRepo, tmpDir: fakeTmp }).reason,
    /repo_in_temp_dir/
  );
  assert.deepEqual(inspectAutoUpdateAgent({ autosyncPlist, legacyAutosyncPlist: legacyPlist }), { installed: false });

  fs.mkdirSync(path.dirname(legacyPlist), { recursive: true });
  fs.writeFileSync(legacyPlist, '<plist/>', 'utf8');
  const calls = [];
  const en = enableMacAutoUpdateAgent({
    platform: 'darwin', noLaunchd: false, repoRoot: permRepo, tmpDir: fakeTmp, stateDir,
    autosyncPlist, legacyAutosyncPlist: legacyPlist, autosyncLabel: 'test.autosync',
    launchdLogFile: path.join(stateDir, 'launchd.log'), nodePathOverride: cellarNodePosix, uidOverride: 501,
    execFileSyncFn: (_b, args) => { calls.push(args); return ''; },
  });
  assert.equal(en.ok, true);
  assert.equal(fs.existsSync(legacyPlist), false);
  assert.ok(calls.some((a) => a[0] === 'bootstrap'));

  const insp = inspectAutoUpdateAgent({ autosyncPlist, legacyAutosyncPlist: legacyPlist });
  assert.equal(insp.installed, true);
  assert.equal(insp.legacyPlist, false);
  assert.equal(insp.nodeVersionPinned, true);
  assert.equal(insp.nodeExists, true);
  assert.equal(insp.scriptPath, path.join(permRepo, 'install.mjs'));
  assert.equal(insp.scriptExists, true);

  const enFail = enableMacAutoUpdateAgent({
    platform: 'darwin', noLaunchd: false, repoRoot: permRepo, tmpDir: fakeTmp, stateDir,
    autosyncPlist, legacyAutosyncPlist: legacyPlist, autosyncLabel: 'test.autosync',
    nodePathOverride: cellarNode, uidOverride: 501,
    execFileSyncFn: (_b, args) => { if (args[0] === 'bootstrap') throw new Error('bootstrap denied'); return ''; },
  });
  assert.equal(enFail.ok, false);
  assert.match(enFail.reason, /launchctl_bootstrap_failed/);

  assert.deepEqual(disableMacAutoUpdateAgent({ platform: 'win32' }), { removed: false });
  fs.writeFileSync(legacyPlist, fs.readFileSync(autosyncPlist, 'utf8'), 'utf8');
  fs.rmSync(autosyncPlist, { force: true });
  assert.equal(inspectAutoUpdateAgent({ autosyncPlist, legacyAutosyncPlist: legacyPlist }).legacyPlist, true);

  assert.deepEqual(
    disableMacAutoUpdateAgent({
      platform: 'darwin', noLaunchd: false, autosyncPlist, legacyAutosyncPlist: legacyPlist,
      autosyncLabel: 'test.autosync', uidOverride: 501, execFileSyncFn: () => '',
    }),
    { removed: true, label: 'test.autosync' }
  );
  assert.equal(fs.existsSync(legacyPlist), false);
  assert.deepEqual(
    disableMacAutoUpdateAgent({ platform: 'darwin', noLaunchd: true, autosyncPlist, legacyAutosyncPlist: legacyPlist }),
    { removed: false }
  );
});
