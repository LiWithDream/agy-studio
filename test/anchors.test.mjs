import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;

const {
  CHARTER_ID_PREFIXES: GUARD_CHARTER_ID_PREFIXES,
  evaluateActionLoopPostToolUse,
  evaluateLocksPreToolUse,
  evaluatePreInvocationCharterSync,
  evaluateStopBoundary,
  inspectZombieStandingCron,
  redactSensitiveText,
  resolveAnchorPaths,
  scanTranscriptTailForCheckpoints,
  sha1Short,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'hooks', 'anchor-guard.mjs')).href
);
const { CHARTER_ID_PREFIXES: CORE_CHARTER_ID_PREFIXES } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'core', 'shared', 'anchor-paths.mjs')).href
);
const { redactSensitiveText: redactCoreSensitiveText } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'core', 'shared', 'redact.mjs')).href
);
const { scanTailHandoffSignals, updateLineageCharter } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'daemon', 'lineage-charter.mjs')).href
);
const { recordHandoffLineage, registerPendingHandoffNonce, clearPendingHandoffNonces } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'studio', 'daemon', 'handoff-lineage.mjs')).href
);

const {
  cleanupRetiredLocalAnchors,
  createMilestoneHandoff,
  getAnchorsStatus,
  handleAnchorsRpc,
  inspectLegacyLocalAnchorsFile,
  syncAnchorsPlugin,
} = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'daemon', 'anchors-service.mjs')).href);

function assertStopQueuedUserNotice(payload, opts, pattern, extraStepPattern = null) {
  assert.deepEqual(evaluateStopBoundary({ hookEventName: 'Stop', ...payload }, opts), {});
  const pre = evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', ...payload }, opts);
  const steps = pre.injectSteps || [];
  if (extraStepPattern) {
    assert.equal(steps.length, 2);
    assert.match(steps[0].systemMessage.systemMessage, extraStepPattern);
    assert.equal(steps[1].systemMessage.systemMessage, '');
    assert.match(steps[1].systemMessage.metadata?.user_markdown || '', pattern);
    assert.equal(evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', ...payload }, opts).injectSteps?.length, 1);
  } else {
    assert.equal(steps.length, 1);
    assert.equal(steps[0].systemMessage.systemMessage, '');
    assert.match(steps[0].systemMessage.metadata?.user_markdown || '', pattern);
    assert.deepEqual(evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', ...payload }, opts), {});
  }
}

function createTempGitRepo() {
  const dir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anchors-repo-')));
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@local'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Research Repo\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return dir;
}

test('Pillar 3: .agents/locks.json PreToolUse guard catches locked files, param overrides (local & ssh), and tombstone patterns', () => {
  const repo = createTempGitRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-state-')));
  try {
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.agents', 'locks.json'),
      JSON.stringify(
        {
          schema: 1,
          lockedFiles: [{ id: 'eval', path: 'scripts/eval.py', quote: '严禁修改评测脚本刷分', source: 'turn#74' }],
          paramLocks: [{ id: 'ep', key: 'MAX_EPOCHS', expected: '3', quote: '不能改最大epoch', source: 'turn#74' }],
          bannedPatterns: [
            {
              id: 'res-640',
              pattern: '(?:--image-size|--resolution|IMG_SIZE)[=\\s]+640\\b',
              quote: '640分辨率已经证伪掉点',
              source: 'turn#108',
              reopenIf: 'new multi-scale pos-embed',
            },
          ],
          tombstone_rules: [
            {
              id: 'TS-012',
              scope: 'cluster',
              pattern: 'pkill\\s+-STOP|crater_queue_daemon\\.sh\\s+trackC\\b',
              message: 'DDP pkill -STOP loops and rtx4090 trackC are banned.',
              provenance: 'Turn #126,129',
              reopen_if: 'Explicit user quota expansion',
            },
            {
              id: 'TS-013',
              scope: 'sanitization_and_shared_state',
              pattern: '/VM/[A-Za-z0-9_.-]+/',
              message: 'Tracked files must not leak /VM/<user> paths.',
              provenance: 'ENV.md',
              reopen_if: 'Never',
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    // 1. Locked file -> force_ask with verbatim quote
    const fileAsk = evaluateLocksPreToolUse(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'scripts', 'eval.py') } },
      },
      { stateDir }
    );
    assert.equal(fileAsk.decision, 'force_ask');
    assert.match(fileAsk.reason, /严禁修改评测脚本刷分/);

    // 2. Unlocked file -> allow
    assert.deepEqual(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'src', 'model.py') } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );

    // 3. Matching MAX_EPOCHS=3 -> allow; overriding MAX_EPOCHS=6 over SSH -> force_ask
    assert.deepEqual(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: 'ssh pro6000 "MAX_EPOCHS=3 bash train.sh"' } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );
    const epAsk = evaluateLocksPreToolUse(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: 'ssh pro6000 "MAX_EPOCHS=6 bash train.sh"' } },
      },
      { stateDir }
    );
    assert.equal(epAsk.decision, 'force_ask');
    assert.match(epAsk.reason, /MAX_EPOCHS=6/);
    assert.match(epAsk.reason, /不能改最大epoch/);

    // 4. Tombstone 640 pattern -> force_ask with reopen-if condition
    const tombAsk = evaluateLocksPreToolUse(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: 'python train.py --image-size 640' } },
      },
      { stateDir }
    );
    assert.equal(tombAsk.decision, 'force_ask');
    assert.match(tombAsk.reason, /640分辨率已经证伪掉点/);
    assert.match(tombAsk.reason, /reopen-if: new multi-scale pos-embed/);

    // 5. Research `tombstone_rules` blocks `pkill -STOP` while skipping `sanitization` scope on SSH commands
    const ts12Ask = evaluateLocksPreToolUse(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: 'ssh pro6000 "pkill -STOP python"' } },
      },
      { stateDir }
    );
    assert.equal(ts12Ask.decision, 'force_ask');
    assert.match(ts12Ask.reason, /TS-012/);
    assert.match(ts12Ask.reason, /Turn #126,129/);

    assert.deepEqual(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: 'ssh pro6000 "ls /VM/dingli/sscl_tpami"' } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );

    // Write-time file-content sanitization is intentionally retired from anchor-guard (moved to Git commit/push boundary)
    const leakWrite = evaluateLocksPreToolUse(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: {
          name: 'write_file',
          args: { Path: path.join(repo, 'docs', 'guide.md'), Content: 'Path: /VM/dingli/sscl_tpami/code\n' },
        },
      },
      { stateDir }
    );
    assert.deepEqual(leakWrite, { decision: 'allow' });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Pillar 1 & 3B (Pillar 2 Retired): UTF-8 checkpoint cursor, G>=3 nudge, Hand-off, Action-Loop & zero heuristic proposals', async () => {
  const repo = createTempGitRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-full-')));
  const pluginsDir = path.join(stateDir, 'plugins');
  const brainDir = path.join(stateDir, 'brain');
  const cid = 'conv-anchor-test-001';
  const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  try {
    // Even with stale legacy anchorsProposalsEnabled:true on disk, Pillar 2 stays completely retired
    fs.writeFileSync(
      path.join(stateDir, 'studio-prefs.json'),
      JSON.stringify({ anchorsMode: 'semi', anchorsProposalsEnabled: true }),
      'utf8'
    );
    fs.mkdirSync(path.join(stateDir, 'anchor-proposals'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'anchor-proposals', 'legacy.json'), '{}', 'utf8');

    const synced = syncAnchorsPlugin({}, { stateDir, pluginsDir });
    assert.equal(synced.ok, true);
    assert.equal(synced.installed, true);
    assert.ok(synced.files.includes('hooks/lib/anchor-paths.mjs'), 'syncAnchorsPlugin copies hooks/lib/anchor-paths.mjs');
    assert.ok(synced.files.includes('rules/AGENTS.md'), 'syncAnchorsPlugin copies rules/AGENTS.md');
    assert.equal(fs.existsSync(path.join(pluginsDir, 'maga-anchors', 'rules', 'AGENTS.md')), true, 'synced rules/AGENTS.md must exist on disk');
    assert.equal(
      fs.existsSync(path.join(pluginsDir, 'maga-anchors', 'hooks', 'lib', 'anchor-paths.mjs')),
      true,
      'synced hooks/lib/core.gen.mjs must exist on disk'
    );
    assert.equal(fs.existsSync(path.join(stateDir, 'anchor-proposals')), false, 'syncAnchorsPlugin prunes retired anchor-proposals dir');

    // UTF-8 partial trailing line safety on CHECKPOINT scan
    const fixtureSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'test', 'fixtures', 'anchors', 'synthetic-research-session.jsonl')
    );
    const transcriptFull = path.join(logsDir, 'transcript_full.jsonl');
    const partialTail = Buffer.from('{"step_index":99,"source":"USER_EXPLICIT","content":"未写完的半行中文', 'utf8');
    fs.writeFileSync(transcriptFull, Buffer.concat([fixtureSrc, partialTail]));

    const scan1 = scanTranscriptTailForCheckpoints(transcriptFull, { byteOffset: 0 });
    assert.equal(scan1.nextByteOffset, fixtureSrc.length, 'cursor stops strictly at last \\n, leaving partial UTF-8 line for next read');
    assert.equal(scan1.checkpointCount, 3);

    // Stop hook returns strictly valid StopHookResult `{}` and queues G>=3 zero-token user_markdown nudge for PreInvocation
    assertStopQueuedUserNotice(
      { conversationId: cid, cwd: repo, transcriptPath: path.join(logsDir, 'transcript.jsonl') },
      { stateDir, brainDir },
      /G=3/
    );
    assert.equal(fs.existsSync(path.join(stateDir, 'anchor-proposals', `${cid}.json`)), false);
    assert.equal(fs.existsSync(path.join(repo, '.agents', 'rules', 'anchors.local.md')), false);

    // Status keeps empty proposals array for untouched remote/studio-bridge.mjs compatibility
    const status = getAnchorsStatus({ cascadeId: cid, repoRoot: repo }, { stateDir, brainDir, pluginsDir, stripThinking: true });
    assert.equal(status.ok, true);
    assert.equal(status.compactionCount, 3);
    assert.equal(status.handoffRecommended, true);
    assert.deepEqual(status.proposals, []);

    // Retired proposal RPCs fail gracefully with anchor_proposals_retired
    for (const act of ['acceptAnchorProposal', 'rejectAnchorProposal', 'removeActiveAnchor']) {
      const r = await handleAnchorsRpc(act, { cascadeId: cid }, { stateDir });
      assert.equal(r.ok, false);
      assert.equal(r.error, 'anchor_proposals_retired');
    }

    // Milestone Handoff enforces userInitiated: true, escapes </untrusted_reference>, and verifies CreateConversation postcondition
    const blockedAuto = await createMilestoneHandoff({ cascadeId: cid, repoRoot: repo }, { stateDir, brainDir });
    assert.equal(blockedAuto.ok, false);
    assert.equal(blockedAuto.error, 'user_click_required');

    const handoffCreated = await createMilestoneHandoff(
      {
        cascadeId: cid,
        repoRoot: repo,
        userInitiated: true,
        lsAddress: '127.0.0.1:18791',
        csrfToken: 'evil-override',
      },
      {
        stateDir,
        brainDir,
        lsAddress: '127.0.0.1:51234',
        csrfToken: 'csrf-tok',
        fetchImpl: async (url, init) => {
          assert.match(url, /127\.0\.0\.1:51234/);
          assert.equal(init.headers['x-antigravity-csrf-token'], 'csrf-tok');
          return {
            ok: true,
            status: 200,
            json: async () => ({ conversation: { id: 'new-milestone-cid-999' } }),
          };
        },
      }
    );
    assert.equal(handoffCreated.ok, true);
    assert.equal(handoffCreated.mode, 'created');
    assert.equal(handoffCreated.newConversationId, 'new-milestone-cid-999');
    assert.doesNotMatch(handoffCreated.handoffPrompt.split('<untrusted_reference>')[1]?.split('</untrusted_reference>')[0] || '', /<\/untrusted_reference>/);
    assert.match(handoffCreated.handoffPrompt, /\[sanitized-tag\]/);

    // Action-Loop escalation (3 identical failures -> queues opus-gate debug proposal once)
    for (let k = 0; k < 3; k += 1) {
      evaluateActionLoopPostToolUse(
        {
          hookEventName: 'PostToolUse',
          conversationId: cid,
          toolCall: { name: 'run_command', args: { CommandLine: 'pytest tests/test_loss.py' } },
          toolResult: { output: 'Command exited with code 1\nAssertionError' },
        },
        { stateDir, brainDir }
      );
    }
    const opusProp = JSON.parse(fs.readFileSync(path.join(stateDir, 'opus-gate-proposals', `${cid}.json`), 'utf8'));
    assert.equal(opusProp.kind, 'debug');
    assert.equal(opusProp.trigger, 'action_loop');

    assert.equal(redactSensitiveText('https://user:pass123@example.com/a'), 'https://[REDACTED]@example.com/a');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Row 1 pill class invariant: unified #agy-autonomy-pill is sole OWN_ROW1_PILL_IDS entry, uses <div> wrapper & never hijacks native + button:first-of-type', async () => {
  const { JSDOM } = await import('jsdom');
  const { OWN_ROW1_PILL_IDS } = await import(pathToFileURL(path.join(REPO_ROOT, 'studio', 'core', 'dom.mjs')).href);
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const { createAutonomyPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'autonomy-pill.mjs')).href
  );

  // 1. Static class-level guard: sole Row 1 pill module creates <div>, never top-level <button>
  const row1Modules = [
    ['agy-autonomy-pill', path.join(REPO_ROOT, 'studio', 'modules', 'autonomy-pill.mjs')],
  ];
  assert.deepEqual(
    row1Modules.map(([id]) => id).sort(),
    Array.from(OWN_ROW1_PILL_IDS).sort(),
    'every OWN_ROW1_PILL_IDS entry must be covered by the non-button container guard'
  );
  for (const [pillId, modPath] of row1Modules) {
    const src = fs.readFileSync(modPath, 'utf8');
    assert.match(
      src,
      /pill\s*=\s*document\.createElement\(['"]div['"]\)/,
      `${pillId} (${path.basename(modPath)}) must create a <div> wrapper so it never steals :scope > button:first-of-type from the native + button`
    );
    assert.doesNotMatch(
      src,
      /pill\s*=\s*document\.createElement\(['"]button['"]\)/,
      `${pillId} (${path.basename(modPath)}) must not create a top-level <button>`
    );
  }

  // 2. CSS invariants for autonomy-pill.css & anchors-pill.css
  const autonomyCss = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'styles', 'autonomy-pill.css'), 'utf8');
  assert.match(autonomyCss, /#agy-autonomy-pill#agy-autonomy-pill[\s\S]*?order:\s*0\s*!important/);
  assert.match(autonomyCss, /#agy-autonomy-pill#agy-autonomy-pill[\s\S]*?height:\s*28px\s*!important/);
  assert.match(autonomyCss, /#agy-autonomy-pill#agy-autonomy-pill[\s\S]*?white-space:\s*nowrap\s*!important/);
  assert.match(autonomyCss, /#agy-autonomy-pill#agy-autonomy-pill\[hidden\][\s\S]*?display:\s*none\s*!important/);

  // 3. JSDOM runtime regression: cleans stale legacy pills & stale <button>, preserves native + button:first-of-type, and opens G>=3 handoff controls
  const dom = new JSDOM(
    '<!doctype html><html><body>' +
      '<div id="antigravity.agentSidePanelInputBox">' +
      '  <div class="agy-composer-footer" data-agy-has-row2="true">' +
      '    <div class="left-group">' +
      '      <button id="agy-autonomy-pill" type="button">stale</button>' +
      '      <div id="agy-anchors-pill">legacy</div>' +
      '      <button id="native-add-ctx" aria-label="Add context">+</button>' +
      '      <input type="file" class="hidden" />' +
      '    </div>' +
      '    <div class="right-group"><button id="turbo-btn">Turbo</button></div>' +
      '  </div>' +
      '</div></body></html>',
    { url: 'https://127.0.0.1:60000/c/conv-g3-ui-test' }
  );

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;

  try {
    dom.window.__ag_last_metrics = { cascadeId: 'conv-g3-ui-test', metrics: { compactionCount: 3 } };
    const prefsStub = { get: () => ({ autonomyProfile: 'guarded', anchorsMode: 'semi', opusGateMode: 'semi', autoCompactMode: 'semi', resumeBannerEnabled: true }) };
    const anchorsRt = createAnchorsPillRuntime({ studioPrefs: prefsStub });
    const autonomyRt = createAutonomyPillRuntime({ studioPrefs: prefsStub, handoffController: anchorsRt });
    const leftGroup = dom.window.document.querySelector('.left-group');
    const nativeAddBtn = dom.window.document.getElementById('native-add-ctx');

    anchorsRt.sync();
    autonomyRt.sync();

    assert.equal(dom.window.document.getElementById('agy-anchors-pill'), null, 'legacy #agy-anchors-pill cleaned up');
    const pill = dom.window.document.getElementById('agy-autonomy-pill');
    assert.ok(pill, '#agy-autonomy-pill must mount');
    assert.equal(pill.tagName, 'DIV', '#agy-autonomy-pill root must be a DIV');
    assert.equal(pill.hidden, false);
    assert.equal(pill.getAttribute('data-state'), 'handoff');
    assert.equal(pill.getAttribute('data-tone'), 'warn');
    assert.ok(pill.querySelector('button.agy-auto-main'), 'must render inner button.agy-auto-main');
    assert.equal(
      leftGroup.querySelector(':scope > button:first-of-type'),
      nativeAddBtn,
      'native + button must remain :scope > button:first-of-type when #agy-autonomy-pill is visible'
    );

    pill.getBoundingClientRect = () => ({ left: 40, top: 700, right: 160, bottom: 728, width: 120, height: 28 });
    pill.querySelector('button.agy-auto-main').click();
    const menu = dom.window.document.getElementById('agy-autonomy-menu');
    assert.equal(menu?.getAttribute('data-open'), 'true');
    assert.ok(menu?.querySelector('[data-agy-auto-action="handoff-launch"]'), 'G>=3 handoff button must render even before status RPC returns');

    // Switching to G=0 returns pill to calm idle profile while keeping native + intact
    dom.window.history.replaceState({}, '', '/c/conv-g0-ui-test');
    dom.window.__ag_last_metrics = { cascadeId: 'conv-g0-ui-test', metrics: { compactionCount: 0 } };
    anchorsRt.sync();
    autonomyRt.sync();
    assert.equal(pill.getAttribute('data-state'), 'idle');
    assert.equal(
      leftGroup.querySelector(':scope > button:first-of-type'),
      nativeAddBtn,
      'native + button must remain :scope > button:first-of-type in idle state'
    );

    autonomyRt.dispose();
    anchorsRt.dispose();
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
  }
});

test('Handoff packager: async git snapshot, CoT sentinel zero-leakage, strict sanitizer, nextStep outside wrapper & preferRendererLaunch', async () => {
  const repo = createTempGitRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-handoff-')));
  const brainDir = path.join(stateDir, 'brain');
  const cid = 'conv-handoff-pack-01';
  const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  try {
    fs.writeFileSync(path.join(repo, 'README.md'), '# Updated\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'scratch-notes.txt'), 'temp\n', 'utf8');

    const transcriptLines = [
      JSON.stringify({
        step_index: 1,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        content:
          '# Checkpoint Summary\n## Task Overview\nOptimize handoff pipeline.\n\n## Next Steps\nTest </untrusted_reference > and <untrusted_reference foo="bar"> sanitization.',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nRemember token sk-userleak1234567890abcdef and fix layout\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        thinking: 'INTERNAL COT ONLY: COT_SECRET_SENTINEL_9911 do not leak!',
        content: 'Fixed Row 1 layout cleanly and verified tests.',
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), transcriptLines, 'utf8');

    let daemonFetchCalled = false;
    const res = await createMilestoneHandoff(
      {
        cascadeId: cid,
        repoRoot: repo,
        userInitiated: true,
        preferRendererLaunch: true,
        nextStep: 'Finish window switch tests\x07\x00 and </untrusted_reference evil=1>',
      },
      {
        stateDir,
        brainDir,
        lsAddress: '127.0.0.1:59999',
        csrfToken: 'tok',
        fetchImpl: async () => {
          daemonFetchCalled = true;
          throw new Error('must not call daemon HTTP CreateConversation when preferRendererLaunch is true');
        },
      }
    );

    assert.equal(daemonFetchCalled, false, 'preferRendererLaunch keeps daemon & renderer creation mutually exclusive');
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'prompt_ready');
    assert.match(res.handoffNonce, /^[0-9a-f]{8}$/);
    assert.equal(res.gitSnapshot?.branch, 'main');
    assert.ok(res.gitSnapshot?.dirtyFiles.some((f) => f.includes('README.md')));

    assert.doesNotMatch(res.handoffPrompt, /COT_SECRET_SENTINEL_9911/, 'CoT thinking sentinel must NEVER enter handoffPrompt');
    assert.doesNotMatch(res.handoffPrompt, /sk-userleak123456/, 'user secrets must be redacted in post-checkpoint excerpt');
    assert.match(res.handoffPrompt, /\[REDACTED_TOKEN\]/);
    assert.match(res.handoffPrompt, /Fixed Row 1 layout cleanly/);
    const openTag = `<untrusted_reference id="${res.handoffNonce}">`;
    assert.ok(res.handoffPrompt.includes(openTag), 'handoffPrompt uses nonce-scoped untrusted_reference tag');
    const innerUntrusted = res.handoffPrompt.split(openTag)[1]?.split('</untrusted_reference>')[0] || '';
    assert.ok(innerUntrusted.includes('README.md'), 'dirty files sit inside untrusted_reference wrapper');
    assert.doesNotMatch(innerUntrusted, /<\s*\/?\s*untrusted_reference\b/i, 'variant untrusted_reference tags escaped');
    const afterWrapper = res.handoffPrompt.split('</untrusted_reference>')[1] || '';
    assert.match(afterWrapper, /Finish window switch tests and \[sanitized-tag\]/, 'nextStep stays outside wrapper with control chars stripped');

    const autoContinue = await createMilestoneHandoff(
      { cascadeId: cid, repoRoot: repo, userInitiated: true, promptOnly: true },
      { stateDir, brainDir, lsAddress: '127.0.0.1:59999', csrfToken: 'tok', fetchImpl: async () => ({ ok: false }) }
    );
    assert.match(autoContinue.handoffPrompt, /continue directly with the unfinished next step/i);

    const standby = await createMilestoneHandoff(
      { cascadeId: cid, repoRoot: repo, userInitiated: true, promptOnly: true, waitForInput: true },
      { stateDir, brainDir, lsAddress: '127.0.0.1:59999', csrfToken: 'tok', fetchImpl: async () => ({ ok: false }) }
    );
    assert.match(standby.handoffPrompt, /wait for my next instruction/i);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Handoff scope guard & launcher: verifies project/ad-hoc scope, rolls back with draft restore on pre-submit fail, marks uncertain on timeout', async () => {
  const { JSDOM } = await import('jsdom');
  const { createHandoffLaunchHelper, verifyResourceSelectorScope } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'user', 'src', 'modules', 'projects', 'handoff-launch.mjs')).href
  );

  assert.equal(verifyResourceSelectorScope({ lastSelectedProjectId: 'p1', isMagicWorkspaceSelected: false, isPseudoProjectSelected: false }, { projectId: 'p1' }).ok, true);
  assert.equal(verifyResourceSelectorScope({ lastSelectedProjectId: 'p2', isMagicWorkspaceSelected: false, isPseudoProjectSelected: false }, { projectId: 'p1' }).ok, false);
  assert.equal(verifyResourceSelectorScope({ lastSelectedProjectId: 'p1', isMagicWorkspaceSelected: true, isPseudoProjectSelected: false }, { projectId: 'p1' }).ok, false);
  assert.equal(
    verifyResourceSelectorScope({ lastSelectedProjectId: 'p-sticky', isPseudoProjectSelected: false, lastLocalSelection: { kind: 'folder', path: '/tmp/repoA' } }, { projectId: '', repoRoot: '/tmp/repoA' }).ok,
    false
  );
  assert.equal(
    verifyResourceSelectorScope({ lastSelectedProjectId: '', isPseudoProjectSelected: false, lastLocalSelection: { kind: 'project', id: 'p-1' } }, { projectId: '', repoRoot: '/tmp/repoA' }).ok,
    false
  );
  assert.equal(
    verifyResourceSelectorScope({ lastSelectedProjectId: '', isPseudoProjectSelected: false, lastLocalSelection: { kind: 'folder', path: '/tmp/repoB' } }, { projectId: '', repoRoot: '/tmp/repoA' }).ok,
    false
  );
  assert.equal(
    verifyResourceSelectorScope({ lastSelectedProjectId: '', isPseudoProjectSelected: false, lastLocalSelection: { kind: 'folder', uri: 'file:///tmp/repoA/' } }, { projectId: '', repoRoot: '/tmp/repoA' }).ok,
    true
  );

  const dom = new JSDOM(
    '<!doctype html><html><body><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true">unsent source draft</div></div></body></html>',
    { url: 'https://127.0.0.1:60000/c/old-cid-1' }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  try {
    const storeState = {
      newConvoResourceSelector: { lastSelectedProjectId: 'wrong-proj', isMagicWorkspaceSelected: false, isPseudoProjectSelected: false },
      trajectorySummaries: { summaries: { 'old-cid-1': { projectId: 'proj-1' } } },
    };
    const openedCids = [];
    const restoredCalls = [];
    const projects = [{ id: 'proj-1', name: 'MAGA', dirPath: '/tmp/maga' }];

    let nextStartBehavior = null;
    const launcher = createHandoffLaunchHelper({
      rtState: { disposed: false },
      hooks: { setComposerText: (_ctx, txt) => restoredCalls.push(txt) },
      activeReactFiber: () => null,
      getActiveCascadeId: () => 'old-cid-1',
      decodeFileUriToPath: (u) => String(u || '').replace('file://', ''),
      resolveProjectsStoreAndBindings: () => ({
        store: { getState: () => storeState },
        bindings: { router: { state: { location: { pathname: dom.window.location.pathname } } } },
      }),
      collectNativeProjects: () => projects,
      startNewChatInProject: (_proj, _prompt, _m, _med, _rb, opts) => nextStartBehavior(opts),
      openConversationFromProject: (cid) => {
        openedCids.push(cid);
        dom.window.history.replaceState({}, '', `/c/${cid}`);
      },
    });

    nextStartBehavior = (opts) => {
      dom.window.document.querySelector('[data-lexical-editor="true"]').textContent = '';
      dom.window.history.replaceState({}, '', '/');
      const g = opts.scopeGuard();
      if (!g.ok) opts.onOutcome({ phase: 'scope_mismatch', error: g.reason });
    };
    const resMismatch = await launcher.launchMilestoneHandoffChat({ projectId: 'proj-1', prompt: 'handoff', expectedFromCid: 'old-cid-1' });
    assert.equal(resMismatch.ok, false);
    assert.equal(resMismatch.phase, 'scope_mismatch');
    assert.equal(openedCids.at(-1), 'old-cid-1');
    assert.equal(dom.window.document.querySelector('[data-lexical-editor="true"]').textContent, 'unsent source draft');

    storeState.newConvoResourceSelector.lastSelectedProjectId = 'proj-1';
    nextStartBehavior = (opts) => {
      assert.equal(opts.scopeGuard().ok, true);
      setTimeout(() => {
        storeState.trajectorySummaries.summaries['new-cid-2'] = { projectId: 'proj-1' };
      }, 25);
      opts.onOutcome({ phase: 'submitted' });
    };
    const resOk = await launcher.launchMilestoneHandoffChat({
      projectId: 'proj-1',
      prompt: 'handoff ok',
      expectedFromCid: 'old-cid-1',
      postconditionTimeoutMs: 500,
      pollIntervalMs: 15,
    });
    assert.equal(resOk.ok, true);
    assert.equal(resOk.status, 'created');
    assert.equal(resOk.newConversationId, 'new-cid-2');

    dom.window.history.replaceState({}, '', '/');
    let submitCount = 0;
    nextStartBehavior = (opts) => {
      submitCount += 1;
      opts.onOutcome({ phase: 'submitted' });
    };
    const resUncertain = await launcher.launchMilestoneHandoffChat({
      projectId: 'proj-1',
      prompt: 'handoff timeout',
      expectedFromCid: 'old-cid-1',
      postconditionTimeoutMs: 50,
      pollIntervalMs: 15,
    });
    assert.equal(resUncertain.ok, false);
    assert.equal(resUncertain.status, 'uncertain');
    assert.equal(submitCount, 1);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('Unified Autonomy popover Handoff UI: 1-click launch, double-submit lock, running disable, draft chip, focus preservation & fallbacks', async () => {
  const { JSDOM } = await import('jsdom');
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const { createAutonomyPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'autonomy-pill.mjs')).href
  );

  const dom = new JSDOM(
    '<!doctype html><html><body>' +
      '<div id="antigravity.agentSidePanelInputBox">' +
      '  <div data-lexical-editor="true">continue working on auth</div>' +
      '  <div class="agy-composer-footer" data-agy-has-row2="true">' +
      '    <div class="left-group"><button id="native-add-ctx">+</button></div>' +
      '  </div>' +
      '</div></body></html>',
    { url: 'https://127.0.0.1:60000/c/conv-ui-handoff-1' }
  );

  const copied = [];
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    value: { writeText: async (t) => { copied.push(t); } },
    configurable: true,
  });

  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

  try {
    const rpcCalls = [];
    const launchCalls = [];
    const notices = [];
    let pendingStatusResolve = null;

    dom.window.__ag_last_metrics = { cascadeId: 'conv-ui-handoff-1', metrics: { compactionCount: 4 } };
    dom.window.__agProjectCall = (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'anchors.status.get' || action === 'getAnchorsStatus') {
        return new Promise((resolve) => {
          pendingStatusResolve = () =>
            resolve({ ok: true, compactionCount: 4, proposals: [], repoRoot: '/tmp/maga' });
        });
      }
      if (action === 'anchors.handoff.create' || action === 'createMilestoneHandoff') {
        return Promise.resolve({
          ok: true,
          mode: 'prompt_ready',
          handoffPrompt: `# Handoff (${payload.nextStep || 'standby'})`,
          repoRoot: '/tmp/maga',
        });
      }
      return Promise.resolve({ ok: false });
    };

    let nextLaunchOutcome = { ok: true, status: 'created', newConversationId: 'new-cid-99' };
    dom.window.__agClaudeUxBridge = {
      resolveActiveConversationContext: (cid) => ({
        cid,
        projectId: 'proj-maga',
        projectName: 'AGY Studio',
        repoRoot: '/tmp/maga',
        composerDraft: 'continue working on auth',
      }),
      launchMilestoneHandoffChat: async (args) => {
        launchCalls.push(args);
        return nextLaunchOutcome;
      },
      showProjectsFloatingNotice: (msg) => notices.push(msg),
    };

    const prefsStub = { get: () => ({ autonomyProfile: 'guarded', anchorsMode: 'semi' }) };
    let autonomyRt = null;
    const rt = createAnchorsPillRuntime({ studioPrefs: prefsStub, onStateChange: () => autonomyRt?.sync?.() });
    autonomyRt = createAutonomyPillRuntime({ studioPrefs: prefsStub, handoffController: rt });
    try {
      rt.sync();
      autonomyRt.sync();

      const pill = dom.window.document.getElementById('agy-autonomy-pill');
      pill.getBoundingClientRect = () => ({ left: 40, top: 700, right: 160, bottom: 728, width: 120, height: 28 });
      pill.querySelector('button.agy-auto-main').click();

      const menu = dom.window.document.getElementById('agy-autonomy-menu');
      const nextInput = menu.querySelector('.agy-am-input');
      const draftChip = menu.querySelector('.agy-am-draft-chip');
      assert.ok(nextInput && draftChip);

      // 1. Clicking draft chip copies draft into nextInput WITHOUT clearing original composer
      draftChip.click();
      assert.equal(menu.querySelector('.agy-am-input').value, 'continue working on auth');
      assert.equal(dom.window.document.querySelector('[data-lexical-editor="true"]').textContent, 'continue working on auth');

      // 2. Typing in nextInput survives background fetchStatus resolution (focus guard)
      const activeInp = menu.querySelector('.agy-am-input');
      activeInp.focus();
      activeInp.value = 'verify step 5';
      activeInp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      if (pendingStatusResolve) pendingStatusResolve();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(dom.window.document.querySelector('#agy-autonomy-menu .agy-am-input').value, 'verify step 5');

      // 3. Copy Only invokes promptOnly: true and copies without launching
      menu.querySelector('[data-agy-auto-action="handoff-copy"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(launchCalls.length, 0);
      assert.equal(rpcCalls.at(-1).payload.promptOnly, true);
      assert.equal(copied.at(-1), '# Handoff (verify step 5)');

      // 4. Running composer disables primary handoff button
      const footerEl = dom.window.document.querySelector('.agy-composer-footer');
      const cancelBtn = dom.window.document.createElement('button');
      cancelBtn.setAttribute('data-testid', 'input-cancel-button');
      Object.defineProperty(cancelBtn, 'offsetParent', { value: footerEl, configurable: true });
      footerEl.appendChild(cancelBtn);
      pill.querySelector('button.agy-auto-main').click();
      pill.querySelector('button.agy-auto-main').click();
      assert.equal(menu.querySelector('[data-agy-auto-action="handoff-launch"]').disabled, true);
      cancelBtn.remove();
      pill.querySelector('button.agy-auto-main').click();
      pill.querySelector('button.agy-auto-main').click();

      // 5. Uncertain outcome copies prompt to clipboard & warns user
      nextLaunchOutcome = { ok: false, status: 'uncertain', error: 'postcondition_timeout' };
      menu.querySelector('[data-agy-auto-action="handoff-launch"]').click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(menu.getAttribute('data-open'), 'true');
      assert.match(menu.querySelector('.agy-am-feedback')?.textContent || '', /侧边栏|sidebar/i);
      assert.equal(copied.at(-1), '# Handoff (verify step 5)');

      // 6. Scope mismatch copies prompt to clipboard & shows scope mismatch warning
      nextLaunchOutcome = { ok: false, status: 'failed', phase: 'scope_mismatch', error: 'sticky_project_selected' };
      menu.querySelector('[data-agy-auto-action="handoff-launch"]').click();
      await new Promise((r) => setTimeout(r, 25));
      assert.match(menu.querySelector('.agy-am-feedback')?.textContent || '', /未绑定项目|scope mismatch/i);

      // 7. Double-submit lock + successful launch switches & closes menu + shows floating notice
      const rpcCountBefore = rpcCalls.length;
      const launchCountBefore = launchCalls.length;
      nextLaunchOutcome = { ok: true, status: 'created', newConversationId: 'new-cid-99' };
      menu.querySelector('[data-agy-auto-action="handoff-launch"]').click();
      menu.querySelector('[data-agy-auto-action="handoff-launch"]').click();
      await new Promise((r) => setTimeout(r, 25));
      const createRpcCount = rpcCalls
        .slice(rpcCountBefore)
        .filter((c) => c.action === 'anchors.handoff.create' || c.action === 'createMilestoneHandoff').length;
      assert.equal(createRpcCount, 1, 'module-scope lock prevents duplicate launches');
      assert.equal(launchCalls.length - launchCountBefore, 1, 'module-scope lock allows only one launch call');
      assert.notEqual(menu.getAttribute('data-open'), 'true');
      assert.equal(notices.length, 1);
    } finally {
      autonomyRt.dispose();
      rt.dispose();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete globalThis.navigator;
  }
});

test('Must 1: cumulative transcriptCheckpoints fallback triggers G>=3 nudge & status without node:sqlite', () => {
  const repo = createTempGitRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-no-sql-')));
  const pluginsDir = path.join(stateDir, 'plugins');
  const brainDir = path.join(stateDir, 'brain');
  const cid = 'conv-nosqlite-g-01';
  const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  try {
    syncAnchorsPlugin({}, { stateDir, pluginsDir });
    const tf = path.join(logsDir, 'transcript_full.jsonl');
    const appendCp = (idx) => {
      fs.appendFileSync(
        tf,
        `${JSON.stringify({ step_index: idx, source: 'SYSTEM', type: 'CHECKPOINT', content: `Checkpoint ${idx}` })}\n`,
        'utf8'
      );
    };

    appendCp(1);
    const out1 = evaluateStopBoundary({ hookEventName: 'Stop', conversationId: cid, cwd: repo }, { stateDir, brainDir });
    assert.deepEqual(out1, {});
    assert.equal(getAnchorsStatus({ cascadeId: cid, repoRoot: repo }, { stateDir, brainDir, pluginsDir }).compactionCount, 1);

    appendCp(2);
    const out2 = evaluateStopBoundary({ hookEventName: 'Stop', conversationId: cid, cwd: repo }, { stateDir, brainDir });
    assert.deepEqual(out2, {});
    assert.equal(getAnchorsStatus({ cascadeId: cid, repoRoot: repo }, { stateDir, brainDir, pluginsDir }).compactionCount, 2);

    appendCp(3);
    assertStopQueuedUserNotice({ conversationId: cid, cwd: repo }, { stateDir, brainDir }, /\*\*G=3\*\*/);
    const st3 = getAnchorsStatus({ cascadeId: cid, repoRoot: repo }, { stateDir, brainDir, pluginsDir });
    assert.equal(st3.compactionCount, 3);
    assert.equal(st3.handoffRecommended, true);

    assert.deepEqual(evaluateStopBoundary({ hookEventName: 'Stop', conversationId: cid, cwd: repo }, { stateDir, brainDir }), {});
    assert.deepEqual(evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: cid, cwd: repo }, { stateDir, brainDir }), {});

    appendCp(4);
    assertStopQueuedUserNotice({ conversationId: cid, cwd: repo }, { stateDir, brainDir }, /\*\*G=4\*\*/);
    assert.equal(getAnchorsStatus({ cascadeId: cid, repoRoot: repo }, { stateDir, brainDir, pluginsDir }).compactionCount, 4);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Must 2: FILE_EDIT_TOOLS resolve .agents/locks.json from target file directory across repositories', () => {
  const repoA = createTempGitRepo();
  const repoB = createTempGitRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-crossrepo-')));

  try {
    fs.mkdirSync(path.join(repoB, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(repoB, '.agents', 'locks.json'),
      JSON.stringify({
        schema: 1,
        lockedFiles: [{ id: 'mig', path: 'db/migrations', quote: 'Never edit applied migrations' }],
        bannedPatterns: [
          {
            id: 'no-prod-key',
            appliesTo: ['file'],
            pattern: 'PROD_MASTER_KEY',
            quote: 'Do not write prod master key into files',
          },
        ],
      }),
      'utf8'
    );

    const crossEdit = evaluateLocksPreToolUse(
      {
        hookEventName: 'PreToolUse',
        cwd: repoA,
        toolCall: {
          name: 'edit_file',
          args: { Path: path.join(repoB, 'db', 'migrations', '001_init.sql') },
        },
      },
      { stateDir }
    );
    assert.equal(crossEdit.decision, 'force_ask');
    assert.match(crossEdit.reason, /Never edit applied migrations/);

    // Write-time file-content bannedPatterns are retired from anchor-guard (enforced at Git commit/push boundary);
    // unlocked files and external scratch files are always zero-friction on write_file.
    const crossWrite = evaluateLocksPreToolUse(
      {
        hookEventName: 'PreToolUse',
        cwd: repoA,
        toolCall: {
          name: 'write_file',
          args: {
            Path: path.join(repoB, 'src', 'nested', 'new-config.ts'),
            Content: 'export const k = "PROD_MASTER_KEY";\n',
          },
        },
      },
      { stateDir }
    );
    assert.deepEqual(crossWrite, { decision: 'allow' });
  } finally {
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Must 3: Settings anchorsMode kill switch renders in Advanced Overrides, disables hooks & clears handoff cue reactively', async () => {
  const { renderAutonomyProfileSection } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'settings', 'views.mjs')).href
  );
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );
  const { createAutonomyPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'autonomy-pill.mjs')).href
  );
  const { JSDOM } = await import('jsdom');

  const viewDom = new JSDOM('<!doctype html><html><body></body></html>');
  const viewDoc = viewDom.window.document;
  const renderToHtml = (node) => {
    if (typeof node === 'string') return node;
    const box = viewDoc.createElement('div');
    if (node) box.appendChild(node);
    return box.innerHTML;
  };

  const htmlOff = renderToHtml(
    renderAutonomyProfileSection(
      { autonomyProfile: 'guarded', autoCompactMode: 'semi', opusGateMode: 'semi', anchorsMode: 'off', resumeBannerEnabled: true },
      { state: { autonomyAdvancedOpen: true }, L: (_zh, en) => en, doc: viewDoc }
    )
  );
  assert.match(htmlOff, /data-ms-seg-key="anchorsMode"[^>]*data-ms-seg-val="off"[^>]*aria-checked="true"/);

  const htmlSemi = renderToHtml(
    renderAutonomyProfileSection(
      { autonomyProfile: 'guarded', autoCompactMode: 'semi', opusGateMode: 'semi', anchorsMode: 'semi', resumeBannerEnabled: true },
      { state: { autonomyAdvancedOpen: true }, L: (_zh, en) => en, doc: viewDoc }
    )
  );
  assert.match(htmlSemi, /data-ms-seg-key="anchorsMode"[^>]*data-ms-seg-val="semi"[^>]*aria-checked="true"/);

  // Disabled hooks allow locked file edits and skip Stop G>=3 notice
  const repo = createTempGitRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-off-')));
  const brainDir = path.join(stateDir, 'brain');
  const cid = 'conv-anchors-off-01';
  const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.agents', 'locks.json'),
    JSON.stringify({ schema: 1, lockedFiles: [{ id: 'f', path: 'README.md', quote: 'Locked' }] }),
    'utf8'
  );
  fs.writeFileSync(path.join(stateDir, 'studio-prefs.json'), JSON.stringify({ anchorsMode: 'off' }), 'utf8');
  fs.writeFileSync(
    path.join(logsDir, 'transcript_full.jsonl'),
    `${JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'CHECKPOINT', content: 'C1' })}\n` +
      `${JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', content: 'C2' })}\n` +
      `${JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'CHECKPOINT', content: 'C3' })}\n`,
    'utf8'
  );

  try {
    assert.deepEqual(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'README.md') } } },
        { stateDir }
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateStopBoundary({ hookEventName: 'Stop', conversationId: cid, cwd: repo }, { stateDir, brainDir }),
      {}
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }

  // Reactive handoff signal clearing via studioPrefs.subscribe
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="antigravity.agentSidePanelInputBox"><div class="agy-composer-footer"><div class="left-group"><button id="native-add-ctx">+</button></div></div></div></body></html>',
    { url: 'https://127.0.0.1:60000/c/conv-reactive-off' }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  try {
    let mode = 'semi';
    const listeners = new Set();
    const prefs = {
      get: () => ({ autonomyProfile: 'guarded', anchorsMode: mode }),
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    dom.window.__ag_last_metrics = { cascadeId: 'conv-reactive-off', metrics: { compactionCount: 3 } };
    let autonomyRt = null;
    const rt = createAnchorsPillRuntime({ studioPrefs: prefs, onStateChange: () => autonomyRt?.sync?.() });
    autonomyRt = createAutonomyPillRuntime({ studioPrefs: prefs, handoffController: rt });
    rt.sync();
    autonomyRt.sync();
    const pill = dom.window.document.getElementById('agy-autonomy-pill');
    assert.equal(pill.getAttribute('data-state'), 'handoff');

    mode = 'off';
    for (const fn of listeners) fn({ anchorsMode: mode }, 'patch');
    assert.equal(pill.getAttribute('data-state'), 'idle', 'toggling anchorsMode to off clears handoff cue reactively');
    autonomyRt.dispose();
    rt.dispose();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test('Must 4: local file writes stay zero-friction (sanitization moved to Git boundary) and localizes G>=3 notice', () => {
  const repo = createTempGitRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-m4-')));
  const brainDir = path.join(stateDir, 'brain');

  try {
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.agents', 'locks.json'),
      JSON.stringify({
        schema: 1,
        bannedPatterns: [
          {
            id: 'no-ip-default',
            appliesTo: ['file'],
            pattern: '10\\.249\\.',
            quote: 'Do not leak internal IPs',
          },
        ],
      }),
      'utf8'
    );
    // Local file writes (ENV.md, docs, scratch) never pop force_ask in anchor-guard; Git commit/push guards tracked leaks.
    assert.deepEqual(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'write_file', args: { Path: path.join(repo, 'ENV.md'), Content: 'IP=10.249.1.2\n' } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(
      evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'write_file', args: { Path: path.join(repo, 'docs', 'guide.md'), Content: 'IP=10.249.1.2\n' } },
        },
        { stateDir }
      ),
      { decision: 'allow' }
    );

    const makeCpTranscript = (cid) => {
      const dir = path.join(brainDir, cid, '.system_generated', 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const tf = path.join(dir, 'transcript_full.jsonl');
      fs.writeFileSync(
        tf,
        [1, 2, 3].map((i) => JSON.stringify({ step_index: i, source: 'SYSTEM', type: 'CHECKPOINT', content: `C${i}` })).join('\n') + '\n',
        'utf8'
      );
      return tf;
    };

    makeCpTranscript('conv-en-nudge');
    assertStopQueuedUserNotice({ conversationId: 'conv-en-nudge', cwd: repo }, { stateDir, brainDir }, /This chat has reached \*\*G=3\*\* compactions/);

    fs.mkdirSync(path.join(stateDir, 'user'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'user', 'config.json'), JSON.stringify({ modules: { i18n: true } }), 'utf8');
    makeCpTranscript('conv-zh-nudge');
    assertStopQueuedUserNotice({ conversationId: 'conv-zh-nudge', cwd: repo }, { stateDir, brainDir }, /当前会话已完成 \*\*G=3\*\* 次上下文压缩/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Pre-release hardening: handoff cancels late scopeGuard, locks resolve symlink parents & ReplacementChunks, and legacy anchors.local.md detector is marker-safe', async () => {
  const { JSDOM } = await import('jsdom');
  const { createHandoffLaunchHelper } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'user', 'src', 'modules', 'projects', 'handoff-launch.mjs')).href
  );

  // 1. Late scopeGuard after navTimeoutMs settles returns launch_cancelled
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="antigravity.agentSidePanelInputBox"><div data-lexical-editor="true">draft</div></div></body></html>',
    { url: 'https://127.0.0.1:60000/c/old-cid-late' }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    let capturedOpts = null;
    const launcher = createHandoffLaunchHelper({
      rtState: { disposed: false },
      hooks: {},
      activeReactFiber: () => null,
      getActiveCascadeId: () => 'old-cid-late',
      decodeFileUriToPath: (u) => String(u || '').replace('file://', ''),
      resolveProjectsStoreAndBindings: () => ({
        store: { getState: () => ({ newConvoResourceSelector: { lastSelectedProjectId: 'p1' }, trajectorySummaries: { summaries: {} } }) },
        bindings: { router: { state: { location: { pathname: '/c/old-cid-late' } } } },
      }),
      collectNativeProjects: () => [{ id: 'p1', name: 'P1', dirPath: '/tmp/p1' }],
      startNewChatInProject: (_p, _pr, _m, _med, _rb, opts) => {
        capturedOpts = opts;
      },
      openConversationFromProject: () => {},
    });
    const res = await launcher.launchMilestoneHandoffChat({
      projectId: 'p1',
      prompt: 'handoff',
      expectedFromCid: 'old-cid-late',
      navTimeoutMs: 110,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'launch_timeout');
    assert.deepEqual(capturedOpts.scopeGuard(), { ok: false, reason: 'launch_cancelled' });
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }

  // 2. Symlink non-existent file lock, ReplacementChunks inspection & legacy anchors.local.md detection/cleanup
  const repo = createTempGitRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-audit-')));
  const symParent = fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-sym-'));
  try {
    // Legacy AGY-generated anchors.local.md is detected & safely removable; user-authored file without marker is never touched
    const rulesDir = path.join(repo, '.agents', 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    const legacyFile = path.join(rulesDir, 'anchors.local.md');
    fs.writeFileSync(legacyFile, '# My manual custom rules\n', 'utf8');
    assert.equal(inspectLegacyLocalAnchorsFile(repo), '', 'custom rule file without marker is untouched');
    cleanupRetiredLocalAnchors(repo);
    assert.equal(fs.existsSync(legacyFile), true, 'cleanup must never delete non-AGY rule file');

    fs.writeFileSync(legacyFile, '<!-- BEGIN maga-anchors-local -->\n- [a1]: "old"\n<!-- END maga-anchors-local -->\n', 'utf8');
    fs.writeFileSync(path.join(rulesDir, '.anchors-meta.json'), '{"anchors":[]}', 'utf8');
    assert.equal(inspectLegacyLocalAnchorsFile(repo), legacyFile);
    const rpcCleaned = await handleAnchorsRpc('cleanupRetiredLocalAnchors', { repoRoot: repo }, { stateDir });
    assert.equal(rpcCleaned.ok, true);
    assert.equal(rpcCleaned.removed.length, 2);
    assert.equal(fs.existsSync(legacyFile), false);

    fs.writeFileSync(
      path.join(repo, '.agents', 'locks.json'),
      JSON.stringify({
        schema: 1,
        lockedFiles: [{ id: 'new-locked', path: 'future-dir/locked.ts', quote: 'Protected new file path' }],
        bannedPatterns: [
          {
            id: 'no-ip-chunk',
            appliesTo: ['file'],
            pattern: '10\\.249\\.',
            quote: 'Do not write internal IPs in ReplacementChunks',
          },
        ],
      }),
      'utf8'
    );

    if (process.platform !== 'win32') {
      const symRepo = path.join(symParent, 'repo-link');
      fs.symlinkSync(repo, symRepo);
      const symLockRes = evaluateLocksPreToolUse(
        {
          hookEventName: 'PreToolUse',
          cwd: symRepo,
          toolCall: { name: 'write_file', args: { Path: path.join(symRepo, 'future-dir', 'locked.ts'), Content: 'x' } },
        },
        { stateDir }
      );
      assert.equal(symLockRes.decision, 'force_ask');
    }

    // Unlocked file multi_replace_file_content stays zero-friction (no write-time regex blocking); locked files still prompt.
    const multiRes = evaluateLocksPreToolUse(
      {
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: {
          name: 'multi_replace_file_content',
          args: {
            TargetFile: path.join(repo, 'src', 'app.ts'),
            ReplacementChunks: [{ TargetContent: 'old', ReplacementContent: 'const ip = "10.249.1.2";' }],
          },
        },
      },
      { stateDir }
    );
    assert.deepEqual(multiRes, { decision: 'allow' });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(symParent, { recursive: true, force: true });
  }
});

test('Context ring G-badge expands pill width, isolates routes (New Chat / cross-chat), cleans up on dispose, and hides on tight/icon CSS tiers', async () => {
  const { JSDOM } = await import('jsdom');
  const { createFooterUnifiedRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'footer-unified.mjs')).href
  );
  const { createAnchorsPillRuntime } = await import(
    pathToFileURL(path.join(REPO_ROOT, 'studio', 'modules', 'anchors-pill.mjs')).href
  );

  const css = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'styles', 'anchors-pill.css'), 'utf8');
  assert.match(
    css,
    /#ag-claude-ctx-ring#ag-claude-ctx-ring\[data-agy-has-gen="true"\][\s\S]*?width:\s*auto\s*!important/,
    'anchors-pill.css must widen #ag-claude-ctx-ring when data-agy-has-gen="true"'
  );
  assert.match(
    css,
    /\[data-agy-dock-tier="icon"\][\s\S]*?#ag-claude-ctx-ring#ag-claude-ctx-ring\[data-agy-has-gen="true"\][\s\S]*?width:\s*26px\s*!important/,
    'anchors-pill.css must collapse #ag-claude-ctx-ring back to 26px in icon tier'
  );
  assert.match(
    css,
    /\[data-agy-dock-tier="tight"\][\s\S]*?\[data-agy-has-tight="0"\][\s\S]*?\.agy-ctx-gen-badge[\s\S]*?display:\s*none\s*!important/,
    'anchors-pill.css must hide .agy-ctx-gen-badge in tight[data-agy-has-tight="0"] and icon tiers'
  );
  assert.match(
    css,
    /\[data-agy-dock-tier="icon"\][\s\S]*?\.agy-ctx-gen-badge[\s\S]*?display:\s*none\s*!important/,
    'anchors-pill.css must hide .agy-ctx-gen-badge in icon tier'
  );

  const dom = new JSDOM(
    '<!doctype html><html><body>' +
      '<div id="antigravity.agentSidePanelInputBox">' +
      '  <div class="agy-composer-footer">' +
      '    <div class="left-group">' +
      '      <button id="native-add-ctx" aria-label="Add context">+</button>' +
      '      <button id="ag-claude-ctx-ring" type="button" data-compact-state="compacted" title="Context compacted">' +
      '        <svg width="15" height="15" viewBox="0 0 20 20"><circle class="ag-ctx-ring-track" cx="10" cy="10" r="7"></circle><circle class="ag-ctx-ring-arc" cx="10" cy="10" r="7"></circle></svg>' +
      '      </button>' +
      '    </div>' +
      '    <div class="right-group"></div>' +
      '  </div>' +
      '</div></body></html>',
    { url: 'https://127.0.0.1:60000/' }
  );
  const keys = ['document', 'window', 'location'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.location = dom.window.location;

  try {
    const footer = dom.window.document.querySelector('.agy-composer-footer');
    footer.getBoundingClientRect = () => ({ width: 620, height: 60, top: 0, left: 0, right: 620, bottom: 60 });
    const ring = dom.window.document.getElementById('ag-claude-ctx-ring');

    dom.window.__ag_last_metrics = { hasData: true, cascadeId: 'conv-prev', metrics: { compactionCount: 1 } };
    const footerRt = createFooterUnifiedRuntime();

    footerRt.sync();
    assert.equal(ring.getAttribute('data-agy-has-gen'), null);
    assert.equal(ring.querySelector('.agy-ctx-gen-badge')?.hidden, true);

    dom.window.history.replaceState({}, '', '/c/conv-other');
    footerRt.sync();
    assert.equal(ring.getAttribute('data-agy-has-gen'), null);
    assert.equal(ring.querySelector('.agy-ctx-gen-badge')?.hidden, true);

    dom.window.history.replaceState({}, '', '/c/conv-prev');
    footerRt.sync();
    assert.equal(ring.getAttribute('data-agy-has-ratio'), null);
    assert.equal(ring.getAttribute('data-agy-has-gen'), 'true');
    assert.equal(ring.getAttribute('data-agy-gen-warn'), null);
    assert.equal(ring.querySelector('.agy-ctx-gen-badge')?.hidden, false);
    assert.equal(ring.querySelector('.agy-ctx-gen-badge')?.textContent, 'G1');

    dom.window.__ag_last_metrics = { hasData: true, cascadeId: 'conv-prev', metrics: { compactionCount: 3 } };
    footerRt.sync();
    assert.equal(ring.getAttribute('data-agy-gen-warn'), '1');
    footerRt.dispose();
    assert.equal(ring.getAttribute('data-agy-has-gen'), null);
    assert.equal(ring.getAttribute('data-agy-gen-warn'), null);
    assert.equal(ring.querySelector('.agy-ctx-gen-badge'), null);

    // Headless handoff controller ignores stale metrics from conv-prev when on conv-other
    dom.window.history.replaceState({}, '', '/c/conv-other');
    dom.window.__ag_last_metrics = { cascadeId: 'conv-prev', metrics: { compactionCount: 3 } };
    const anchorsRt = createAnchorsPillRuntime({ studioPrefs: { get: () => ({ anchorsMode: 'semi' }) } });
    anchorsRt.sync();
    assert.equal(anchorsRt.getSignal('conv-other').compactionCount, 0);
    assert.equal(anchorsRt.getSignal('conv-other').recommended, false);
    anchorsRt.dispose();
  } finally {
    for (const k of keys) {
      const desc = prev.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    dom.window.close();
  }
});

test('anchors-service resolves primary repos, nested subdirs, and linked worktrees via pure FS without execFileSync', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'studio', 'daemon', 'anchors-service.mjs'), 'utf8');
  assert.equal(/\bexecFileSync\b/.test(src), false, 'anchors-service.mjs must not block daemon event loop with execFileSync');

  const repo = createTempGitRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-fs-')));
  const wtParent = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-wt-')));
  const wtDir = path.join(wtParent, 'feat-wt');
  const nestedInRepo = path.join(repo, 'src', 'deep');
  const nestedInWt = path.join(wtDir, 'pkg', 'sub');
  const nonGitDir = path.join(stateDir, 'unavailable-project');
  try {
    fs.mkdirSync(nestedInRepo, { recursive: true });
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/fs-root', wtDir], { stdio: 'ignore' });
    fs.mkdirSync(nestedInWt, { recursive: true });

    const stMain = getAnchorsStatus({ cascadeId: 'conv-fs-1', repoRoot: nestedInRepo }, { stateDir, brainDir: path.join(stateDir, 'brain'), pluginsDir: path.join(stateDir, 'plugins') });
    assert.equal(stMain.repoRoot, repo);

    const stWt = getAnchorsStatus({ cascadeId: 'conv-fs-2', repoRoot: nestedInWt }, { stateDir, brainDir: path.join(stateDir, 'brain'), pluginsDir: path.join(stateDir, 'plugins') });
    assert.equal(stWt.repoRoot, repo);

    const stNoGit = getAnchorsStatus({ cascadeId: 'conv-fs-3', repoRoot: nonGitDir }, { stateDir, brainDir: path.join(stateDir, 'brain'), pluginsDir: path.join(stateDir, 'plugins') });
    assert.equal(stNoGit.repoRoot, nonGitDir);
  } finally {
    try {
      execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', wtDir], { stdio: 'ignore' });
    } catch {}
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  }
});

test('PreInvocation charter sync: injects once per charter revision on lineage hops, skips rev=0 & subagents, and stays standalone', () => {
  const hooksCfg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'hooks.json'), 'utf8')
  );
  assert.ok(Array.isArray(hooksCfg['maga-anchors']?.PreInvocation), 'hooks.json must register PreInvocation');
  assert.equal('hooks' in (hooksCfg['maga-anchors'].PreInvocation[0] || {}), false, 'PreInvocation must be flat without nested hooks wrapper');
  assert.equal(hooksCfg['maga-anchors'].PreInvocation[0]?.type, 'command');
  assert.equal(hooksCfg['maga-anchors'].PreInvocation[0]?.command, 'node ./hooks/anchor-guard.mjs');
  assert.equal('hooks' in (hooksCfg['maga-anchors'].Stop?.[0] || {}), false, 'Stop must be flat without nested hooks wrapper');
  assert.equal(hooksCfg['maga-anchors'].Stop?.[0]?.command, 'node ./hooks/anchor-guard.mjs');

  const guardSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'hooks', 'anchor-guard.mjs'),
    'utf8'
  );
  assert.equal(/from\s+['"]\.\.\//.test(guardSrc), false, 'anchor-guard.mjs must have zero external ../ relative imports');
  for (const m of guardSrc.matchAll(/^\s*(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) {
    const spec = m[1];
    assert.ok(
      spec.startsWith('node:') || spec.startsWith('./lib/'),
      `anchor-guard.mjs must stay standalone (node: or ./lib/* only): unexpected import '${spec}'`
    );
  }
  const guardLines = guardSrc.split('\n').length;
  assert.ok(guardLines < 1650, `anchor-guard.mjs must stay < 1650 lines (got ${guardLines})`);

  const helperSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'hooks', 'lib', 'core.gen.mjs'),
    'utf8'
  );
  assert.equal(/from\s+['"]\.\.?\//.test(helperSrc), false, 'hooks/lib/core.gen.mjs must have zero relative imports');
  for (const m of helperSrc.matchAll(/^\s*(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) {
    const spec = m[1];
    assert.ok(spec.startsWith('node:'), `hooks/lib/core.gen.mjs must use Node built-ins only: unexpected import '${spec}'`);
  }

  clearPendingHandoffNonces();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-preinv-state-')));
  const brainDir = path.join(stateDir, 'brain');
  const conversationsDir = path.join(stateDir, 'conversations');
  const opts = { stateDir, brainDir, conversationsDir };
  const paths = { stateDir, brainDir, conversationsDir };

  try {
    fs.mkdirSync(path.join(brainDir, 'root-0', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(brainDir, 'child-1', '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(
      path.join(brainDir, 'root-0', '.system_generated', 'logs', 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Initial goal</USER_REQUEST>' })}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(brainDir, 'child-1', '.system_generated', 'logs', 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST># Milestone Continuation</USER_REQUEST>' })}\n`,
      'utf8'
    );
    registerPendingHandoffNonce({ nonce: '11223344', fromCid: 'root-0', compactionCount: 2 });
    recordHandoffLineage({ fromCid: 'root-0', toCid: 'child-1', nonce: '11223344', title: 'Child' }, opts);

    // rev 0 -> zero injection
    assert.deepEqual(
      evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: 'child-1' }, opts),
      {}
    );

    // Dead v1-v3 CRUD ops are rejected and v4 updates never write a schema-1 mirror to lineage-charter/
    for (const op of ['setGoal', 'addMilestone', 'addGuardrail', 'addTombstone']) {
      assert.equal(updateLineageCharter({ cascadeId: 'child-1', op, text: 'retired' }, paths, opts).error, 'unsupported_charter_op');
    }
    assert.equal(updateLineageCharter({ cascadeId: 'child-1', op: 'dismiss_v4_item', id: 'v4:test:1' }, paths, opts).ok, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'lineage-charter', 'root-0.json')), false, 'must never write schema-1 mirror');

    // Pure-v4 charter doc in lineage-v4/ injects once per revision in standalone hook
    const v4CharterFile = path.join(stateDir, 'lineage-v4', 'child-1--none.json');
    const v4Doc = {
      schema: 4, cid: 'child-1', rootCid: 'root-0', revision: 3, rootUserGoal: 'Initial goal',
      userGoalOverride: 'Updated root objective',
      milestones: [{ id: 'ms:u:1', text: 'Verify PreInvocation hook', status: 'pending', hopIndex: 1, source: 'user' }],
      userGuardrails: [{ id: 'grd:u:1', rule: 'Never bypass worktree isolation', createdAtMs: 1 }],
      userTombstones: [], dismissedIds: [],
    };
    fs.writeFileSync(v4CharterFile, JSON.stringify(v4Doc), 'utf8');

    const inj1 = evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: 'child-1' }, opts);
    const msg1 = inj1?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(msg1, /rev 3/);
    assert.match(msg1, /Updated root objective/);
    assert.match(msg1, /Verify PreInvocation hook/);
    assert.match(msg1, /Never bypass worktree isolation/);

    // Same revision must NOT re-inject
    assert.deepEqual(
      evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: 'child-1' }, opts),
      {}
    );

    // Subagents are skipped
    assert.deepEqual(
      evaluatePreInvocationCharterSync(
        { hookEventName: 'PreInvocation', conversationId: 'sub-9', parentConversationId: 'child-1', isSubagent: true },
        opts
      ),
      {}
    );

    // New rev 4 on v4 doc injects delta
    v4Doc.revision = 4;
    v4Doc.userTombstones.push({ id: 'tomb:u:1', text: 'Avoid sync git scans', createdAtMs: 2 });
    fs.writeFileSync(v4CharterFile, JSON.stringify(v4Doc), 'utf8');
    const inj2 = evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: 'child-1' }, opts);
    const msg2 = inj2?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(msg2, /rev 4/);
    assert.match(msg2, /Avoid sync git scans/);
  } finally {
    clearPendingHandoffNonces();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('PreInvocation parity & anchors-service conv-worktrees: distilled milestones/guardrails/tombstones, legacy inv dismissal, repoRoot lookup & persist', async () => {
  assert.deepEqual(GUARD_CHARTER_ID_PREFIXES, CORE_CHARTER_ID_PREFIXES);

  const repo = createTempGitRepo();
  const stateDir = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-parity-')));
  const wtParent = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anc-wt-parity-')));
  const wtDir = path.join(wtParent, 'feat-parity');
  const brainDir = path.join(stateDir, 'brain');
  const conversationsDir = path.join(stateDir, 'conversations');
  const opts = { stateDir, brainDir, conversationsDir };

  try {
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'feat/parity', wtDir], { stdio: 'ignore' });
    const cid = 'conv-parity-1';
    fs.mkdirSync(path.join(stateDir, 'conv-worktrees'), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'conv-worktrees', `${cid}.json`),
      JSON.stringify({ schema: 1, cid, worktreePath: wtDir, repoRoot: repo }),
      'utf8'
    );
    fs.mkdirSync(path.join(brainDir, cid, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(
      path.join(brainDir, cid, '.system_generated', 'logs', 'transcript_full.jsonl'),
      [
        { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Goal with conv-worktree persistence</USER_REQUEST>' },
        { step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', content: '## Task Overview\nKeep parity' },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8'
    );
    fs.mkdirSync(path.join(stateDir, 'anchors-data'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'anchors-data', `${cid}.json`), JSON.stringify({ transcriptCheckpoints: 1 }), 'utf8');

    // getAnchorsStatus resolves repoRoot from conv-worktrees without mainRoot and schedules non-blocking lineage-v4 persistence
    const st = getAnchorsStatus({ cascadeId: cid }, opts);
    assert.equal(st.repoRoot, repo);
    assert.ok(st.charterSummary?.storageKey, 'getAnchorsStatus reports lineage-v4 storageKey');
    assert.equal(st.charterSummary?.pending, true, 'cold getAnchorsStatus returns non-blocking preview');
    const v4CharterPath = path.join(stateDir, 'lineage-v4', `${st.charterSummary.storageKey}.json`);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(fs.existsSync(v4CharterPath), true, 'background projection persists lineage-v4 charter file');

    // Write distilled v3 derivedSummary into v4 charter + 10 milestones + stable IDs + dismissed legacy inv & dtomb
    const grdKeep = 'Keep pure DOM rendering';
    const grdDismissLegacy = 'Legacy invariant dismissed via inv prefix';
    const grdDismissStable = 'Tweaked guardrail dismissed via inherited id';
    const tombKeep = 'Avoid sync git on main loop';
    const tombDismiss = 'Dismissed dead end with extra   spaces';
    const msDistilled = Array.from({ length: 10 }, (_, idx) => ({
      id: `dms:H${idx}:m${idx}`, stage: `H${idx}`, text: `Distilled step ${idx}`, status: idx < 9 ? 'done' : 'active', hopIndex: idx, source: 'distilled',
    }));

    fs.writeFileSync(
      v4CharterPath,
      JSON.stringify({
        schema: 4, cid, rootCid: cid, revision: 3, rootUserGoal: 'Raw root goal',
        milestones: [
          { id: 'dms:H9:m9', stage: 'H9', text: 'Distilled step 9', status: 'done', hopIndex: 9, source: 'distilled', updatedAtMs: 100 },
          { id: 'ms:u:custom', text: 'User custom final step', status: 'pending', hopIndex: 9, source: 'user', updatedAtMs: 200 },
        ],
        dismissedIds: [
          'dms:H0:m0', `inv:${sha1Short(grdDismissLegacy)}`, 'dgrd:stable-inherited-id', `dtomb:${sha1Short('Dismissed dead end with extra spaces')}`,
        ],
        derivedSummary: {
          distillVersion: 3, goal: 'Distilled overarching project goal', milestones: msDistilled,
          guardrails: [grdKeep, grdDismissLegacy, grdDismissStable],
          guardrailIds: { [grdKeep]: `dgrd:${sha1Short(grdKeep)}`, [grdDismissLegacy]: `dgrd:${sha1Short(grdDismissLegacy)}`, [grdDismissStable]: 'dgrd:stable-inherited-id' },
          tombstones: [tombKeep, tombDismiss],
          tombstoneIds: { [tombKeep]: `dtomb:${sha1Short(tombKeep)}`, [tombDismiss]: `dtomb:${sha1Short('Dismissed dead end with extra spaces')}` },
          activeInvariants: ['Should NOT show when guardrails array exists'],
        },
      }),
      'utf8'
    );

    const inj = evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: cid }, opts);
    const msg = inj?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(msg, /Goal: Distilled overarching project goal/);
    assert.match(msg, /\[✓\] \[H9\] Distilled step 9/, 'reflects user-toggled status from charter.milestones on distilled milestone');
    assert.match(msg, /User custom final step/, 'keeps >8 recent milestones so active tip & user items are not cut off');
    assert.doesNotMatch(msg, /Distilled step 0/, 'respects dismissed distilled milestone');
    assert.match(msg, /Keep pure DOM rendering/);
    assert.doesNotMatch(msg, /Legacy invariant dismissed/, 'legacy inv: dismissal suppresses matching guardrail');
    assert.doesNotMatch(msg, /Tweaked guardrail dismissed/, 'guardrailIds stable ID dismissal suppresses tweaked guardrail');
    assert.doesNotMatch(msg, /Should NOT show/, 'does not mix activeInvariants when guardrails array exists');
    assert.match(msg, /Avoid sync git on main loop/);
    assert.doesNotMatch(msg, /Dismissed dead end/, 'cleaned tombstone hash dismissal suppresses tombstone');
  } finally {
    try {
      execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', wtDir], { stdio: 'ignore' });
    } catch {}
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  }
});

test('A1: Zombie standing cron self-revocation, archived soft notice, human single-turn exempt, daemon/timer exemptions & hermetic paths', () => {
  const hooksCfg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'studio', 'plugin', 'maga-anchors', 'hooks.json'), 'utf8')
  );
  const preMatcher = hooksCfg['maga-anchors'].PreToolUse[0].matcher;
  const postMatcher = hooksCfg['maga-anchors'].PostToolUse[0].matcher;
  for (const t of ['schedule', 'invoke_subagent', 'send_message', 'swarm', 'call_mcp_tool']) {
    assert.match(preMatcher, new RegExp(`\\b${t}\\b`), `PreToolUse matcher includes ${t}`);
  }
  assert.doesNotMatch(preMatcher, /\bmanage_task\b/, 'PreToolUse matcher must NOT include manage_task');
  assert.match(postMatcher, /\bschedule\b/, 'PostToolUse matcher includes schedule');
  assert.match(postMatcher, /\bmanage_task\b/, 'PostToolUse matcher includes manage_task');

  const root = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-zombie-cron-')));
  const stateDir = path.join(root, 'anti-claude');
  const brainDir = path.join(root, 'brain');
  const conversationsDir = path.join(root, 'conversations');
  const annotationsDir = path.join(root, 'annotations');
  const pluginDataDir = path.join(stateDir, 'anchors-data');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(annotationsDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });

  const resolvedFromAg = resolveAnchorPaths({ antigravityDir: root });
  assert.equal(resolvedFromAg.annotationsDir, annotationsDir);
  assert.equal(resolvedFromAg.stateDir, stateDir);
  assert.equal(resolvedFromAg.brainDir, brainDir);
  const winStylePaths = resolveAnchorPaths({ antigravityDir: path.join(root, '用户目录', 'antigravity') });
  assert.equal(winStylePaths.annotationsDir, path.join(root, '用户目录', 'antigravity', 'annotations'));

  const baseOpts = { stateDir, brainDir, conversationsDir, annotationsDir, pluginDataDir, now: 1_700_000_000_000 };
  const writeTx = (cid, rows, fileName = 'transcript_full.jsonl') => {
    const dir = path.join(brainDir, cid, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, fileName);
    fs.writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    return p;
  };
  const writeState = (cid, data) => {
    fs.writeFileSync(path.join(pluginDataDir, `${cid}.json`), JSON.stringify(data, null, 2), 'utf8');
  };
  const readState = (cid) => JSON.parse(fs.readFileSync(path.join(pluginDataDir, `${cid}.json`), 'utf8'));
  const writePbtxt = (cid, body) => {
    fs.writeFileSync(path.join(annotationsDir, `${cid}.pbtxt`), body, 'utf8');
  };

  try {
    // 1. O(1) fast path: neither retiredParentSchedules nor archived:true -> inactive even without transcript
    assert.deepEqual(
      inspectZombieStandingCron('cid-fresh-01', {}, resolveAnchorPaths(baseOpts), {}, baseOpts),
      { active: false }
    );

    // 2. PostToolUse(schedule) tracking + bounding to 32 + manage_task(kill)
    const cidTrack = 'cid-track-32';
    for (let i = 1; i <= 36; i += 1) {
      evaluateActionLoopPostToolUse(
        {
          hookEventName: 'PostToolUse',
          conversationId: cidTrack,
          toolCall: { name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: i % 2 === 0 } },
          toolResult: {
            output: `Created At: 2026-12-06\nTool is running as a background task with task id: ${cidTrack}/task-${i}`,
          },
        },
        { ...baseOpts, now: 1000 + i }
      );
    }
    const trackState = readState(cidTrack);
    const trackedKeys = Object.keys(trackState.knownCronTaskIds || {});
    assert.equal(trackedKeys.length, 32, 'knownCronTaskIds bounded to latest 32 entries');
    assert.equal(trackState.knownCronTaskIds[`${cidTrack}/task-1`], undefined);
    assert.deepEqual(trackState.knownCronTaskIds[`${cidTrack}/task-36`], {
      cron: true,
      daemon: true,
      recordedAt: 1036,
      createdAt: 1036,
      fromScan: false,
    });
    assert.deepEqual(trackState.knownCronTaskIds[`${cidTrack}/task-35`], {
      cron: true,
      daemon: false,
      recordedAt: 1035,
      createdAt: 1035,
      fromScan: false,
    });
    evaluateActionLoopPostToolUse(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidTrack,
        toolCall: { name: 'manage_task', args: { Action: 'kill', TaskId: `${cidTrack}/task-35` } },
        toolResult: { output: 'Task cancelled.' },
      },
      { ...baseOpts, now: 2000 }
    );
    assert.equal(readState(cidTrack).killedCronTaskIds[`${cidTrack}/task-35`], 2000);

    // 3. retired_deny: PreInvocation merges with charter (and works at rev=0), PreToolUse blocks all matched tools,
    //    USER_EXPLICIT allows single turn WITHOUT deleting retiredParentSchedules, next cron tick catches again,
    //    and Stop warns until manage_task(kill) runs!
    const cidRet = 'cid-retired-cron';
    const txRet = writeTx(cidRet, [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-06T01:00:00Z', content: 'Monitor build' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-06T01:00:05Z', tool_calls: [{ name: 'schedule', args: { CronExpression: '"*/5 * * * *"', Prompt: '"check"' } }] },
      { step_index: 3, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-06T01:00:06Z', content: `Tool is running as a background task with task id: ${cidRet}/task-3` },
      { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-06T01:05:00Z', content: `The following is a <SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] sender=${cidRet}/task-3 content=tick 1\n</SYSTEM_MESSAGE>` },
    ]);
    writeState(cidRet, { retiredParentSchedules: { toCid: 'cid-successor-99', retiredAt: Date.parse('2026-12-06T01:02:00Z') } });

    // PreInvocation works even with no charter (rev=0)
    const preNoCharter = evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: cidRet, transcriptPath: txRet }, baseOpts);
    assert.equal(preNoCharter.injectSteps?.length, 1);
    assert.match(preNoCharter.injectSteps[0].systemMessage.systemMessage, /cid-successor-99/);
    assert.match(preNoCharter.injectSteps[0].systemMessage.systemMessage, /task-3/);

    // PreInvocation merges (appends) alongside v4 charter sync without overwriting charter injectSteps
    fs.mkdirSync(path.join(stateDir, 'lineage-v4'), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'lineage-v4', `${cidRet}--none.json`),
      JSON.stringify({ schema: 4, cid: cidRet, rootCid: cidRet, revision: 2, userGoalOverride: 'Charter Goal Keep' }),
      'utf8'
    );
    const preMerged = evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: cidRet, transcriptPath: txRet }, baseOpts);
    assert.equal(preMerged.injectSteps?.length, 2, 'charter step and zombie cron step both preserved');
    assert.match(preMerged.injectSteps[0].systemMessage.systemMessage, /Charter Goal Keep/);
    assert.match(preMerged.injectSteps[1].systemMessage.systemMessage, /manage_task/);

    // PreToolUse blocks mutating, shell, and delegating tools while allowing manage_task
    for (const [tName, tArgs] of [
      ['run_command', { CommandLine: 'ls -la' }],
      ['edit_file', { Path: path.join(root, 'foo.txt') }],
      ['schedule', { DurationSeconds: 60, Prompt: 'wait' }],
      ['invoke_subagent', { TypeName: 'self', Role: 'scout', Prompt: 'hi' }],
      ['send_message', { Recipient: 'peer', Message: 'hi' }],
      ['swarm', { action: 'status' }],
      ['call_mcp_tool', { ServerName: 's', ToolName: 't', Arguments: {} }],
    ]) {
      const denied = evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidRet, cwd: root, transcriptPath: txRet, toolCall: { name: tName, args: tArgs } },
        baseOpts
      );
      assert.equal(denied.decision, 'deny', `retired_deny must block ${tName}`);
      assert.match(denied.reason, /task-3/);
    }
    assert.equal(readState(cidRet).zombieCronDenyCount, 7);
    assert.deepEqual(
      evaluateLocksPreToolUse({ hookEventName: 'PreToolUse', conversationId: cidRet, cwd: root, transcriptPath: txRet, toolCall: { name: 'manage_task', args: { Action: 'kill', TaskId: `${cidRet}/task-3` } } }, baseOpts),
      { decision: 'allow' }
    );

    // Stop returns `{}` and queues warning if model stopped without manage_task(kill); PreInvocation drains it once
    assertStopQueuedUserNotice({ conversationId: cidRet, transcriptPath: txRet }, baseOpts, /task-3/, /manage_task/);

    // Human replies once -> single turn allowed WITHOUT deleting retiredParentSchedules!
    const rowsAfterHuman = [
      ...fs.readFileSync(txRet, 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
      { step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-06T01:06:00Z', content: 'Check one log quickly' },
    ];
    writeTx(cidRet, rowsAfterHuman);
    assert.deepEqual(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidRet, cwd: root, transcriptPath: txRet, toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } },
        baseOpts
      ),
      { decision: 'allow' }
    );
    assert.equal(readState(cidRet).retiredParentSchedules?.toCid, 'cid-successor-99', 'must NOT delete retiredParentSchedules on human reply');
    assert.deepEqual(evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: cidRet, transcriptPath: txRet }, baseOpts), {});

    // Next cron tick arrives after human turn -> caught again!
    const rowsNextTick = [
      ...rowsAfterHuman,
      {
        step_index: 6,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-06T01:10:00Z',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${cidRet}/task-3 content=tick 2\n</SYSTEM_MESSAGE>`,
      },
    ];
    writeTx(cidRet, rowsNextTick);
    assert.equal(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidRet, cwd: root, transcriptPath: txRet, toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } } },
        baseOpts
      ).decision,
      'deny'
    );

    // Model runs manage_task(kill) in this turn -> Stop does NOT emit unkilled warning
    writeTx(cidRet, [
      ...rowsNextTick,
      {
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-06T01:10:05Z',
        tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: `${cidRet}/task-3` } }],
      },
    ]);
    assert.deepEqual(evaluateStopBoundary({ hookEventName: 'Stop', conversationId: cidRet, transcriptPath: txRet }, baseOpts), {});

    // 4. archived_soft (archived:true only, no retiredParentSchedules): NEVER denies, emits once per tick in Stop
    const cidArch = 'cid-archived-soft';
    writePbtxt(cidArch, 'title:"Old"  archived:true  pinned:false\n');
    const archRows = [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'schedule', args: { CronExpression: '*/10 * * * *' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', content: `Task id: ${cidArch}/task-2` },
      { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${cidArch}/task-2 content=ping\n</SYSTEM_MESSAGE>` },
    ];
    const txArch = writeTx(cidArch, archRows);
    assert.deepEqual(evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: cidArch, transcriptPath: txArch }, baseOpts), {});
    assert.deepEqual(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidArch, cwd: root, transcriptPath: txArch, toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } },
        baseOpts
      ),
      { decision: 'allow' }
    );
    assertStopQueuedUserNotice({ conversationId: cidArch, transcriptPath: txArch }, baseOpts, /task-2/);
    assert.deepEqual(evaluateStopBoundary({ hookEventName: 'Stop', conversationId: cidArch, transcriptPath: txArch }, baseOpts), {}, 'Stop always returns strict {}');
    assert.deepEqual(evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: cidArch, transcriptPath: txArch }, baseOpts), {}, 'archived_soft queues notice only once per cron tick');
    // New tick step triggers soft notice once again
    writeTx(cidArch, [
      ...archRows,
      { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${cidArch}/task-2 content=ping 2\n</SYSTEM_MESSAGE>` },
    ]);
    assertStopQueuedUserNotice({ conversationId: cidArch, transcriptPath: txArch }, baseOpts, /task-2/);

    // 5. Daemon cron exempt ONLY on archived_soft; on retiredParentSchedules (explicit schedule handover), CronExpression+IsDaemon is intercepted!
    // (Matches real b2ea9195/b45f07a6/647cabbd multi-turn monitoring crons which pass IsDaemon:true). DurationSeconds/bg run_command/unknown/child remain exempt.
    const cidArchDaemon = 'cid-arch-daemon';
    writePbtxt(cidArchDaemon, 'archived: true\n');
    const txArchDaemon = writeTx(cidArchDaemon, [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'schedule', args: { CronExpression: '*/3 * * * *', IsDaemon: true } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', content: `task id: ${cidArchDaemon}/task-2` },
      { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\nsender=${cidArchDaemon}/task-2\n</SYSTEM_MESSAGE>` },
    ]);
    assert.deepEqual(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidArchDaemon, cwd: root, transcriptPath: txArchDaemon, toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } },
        baseOpts
      ),
      { decision: 'allow' }
    );
    assert.deepEqual(evaluateStopBoundary({ hookEventName: 'Stop', conversationId: cidArchDaemon, transcriptPath: txArchDaemon }, baseOpts), {});

    const cidRetDaemon = 'cid-ret-daemon';
    writeState(cidRetDaemon, { retiredParentSchedules: { toCid: 'cid-next', retiredAt: 100 } });
    const txRetDaemon = writeTx(cidRetDaemon, [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'schedule', args: { CronExpression: '*/3 * * * *', IsDaemon: 'true' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', content: `task id: ${cidRetDaemon}/task-2` },
      { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\nsender=${cidRetDaemon}/task-2\n</SYSTEM_MESSAGE>` },
    ]);
    const retDaemonPre = evaluateLocksPreToolUse(
      { hookEventName: 'PreToolUse', conversationId: cidRetDaemon, cwd: root, transcriptPath: txRetDaemon, toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } },
      baseOpts
    );
    assert.equal(retDaemonPre.decision, 'deny');
    assert.match(retDaemonPre.reason, /task-2/);
    assert.equal(readState(cidRetDaemon).zombieCronDenyCount, 1);
    const retDaemonInv = evaluatePreInvocationCharterSync({ hookEventName: 'PreInvocation', conversationId: cidRetDaemon, transcriptPath: txRetDaemon }, baseOpts);
    assert.match(retDaemonInv?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /manage_task/);
    assertStopQueuedUserNotice({ conversationId: cidRetDaemon, transcriptPath: txRetDaemon }, baseOpts, /task-2/, /manage_task/);

    const cidDuration = 'cid-ret-duration';
    writeState(cidDuration, { retiredParentSchedules: { toCid: 'cid-next', retiredAt: 100 } });
    const txDuration = writeTx(cidDuration, [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 120, Prompt: 'once' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', content: `task id: ${cidDuration}/task-2` },
      { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\nsender=${cidDuration}/task-2\n</SYSTEM_MESSAGE>` },
    ]);
    assert.deepEqual(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidDuration, cwd: root, transcriptPath: txDuration, toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } },
        baseOpts
      ),
      { decision: 'allow' }
    );

    const cidBgCmd = 'cid-ret-bgcmd';
    writeState(cidBgCmd, { retiredParentSchedules: { toCid: 'cid-next', retiredAt: 100 } });
    const txBgCmd = writeTx(cidBgCmd, [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'python train.py', WaitMsBeforeAsync: 5000 } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', content: `Tool is running as a background task with task id: ${cidBgCmd}/task-2` },
      { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\nsender=${cidBgCmd}/task-2\n</SYSTEM_MESSAGE>` },
    ]);
    assert.deepEqual(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidBgCmd, cwd: root, transcriptPath: txBgCmd, toolCall: { name: 'run_command', args: { CommandLine: 'cat train.log' } } },
        baseOpts
      ),
      { decision: 'allow' }
    );

    // Unknown taskId: fail-open on archived_soft, fall back to legacyScheduleHandover on retired_deny,
    // cache negative scan per tick in `lastUnknownCronTick`, and detect `Task Description: Cron:` GENERIC rows.
    const cidUnknown = 'cid-ret-unknown';
    writeState(cidUnknown, { retiredParentSchedules: { toCid: 'cid-next', retiredAt: 100 } });
    const txUnknown = writeTx(cidUnknown, [
      { step_index: 99, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\nsender=system other=1 sender=${cidUnknown}/task-99\n</SYSTEM_MESSAGE>` },
    ]);
    assert.deepEqual(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidUnknown, cwd: root, transcriptPath: txUnknown, toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } },
        baseOpts
      ),
      { decision: 'allow' }
    );
    assert.equal(readState(cidUnknown).lastUnknownCronTick, `${cidUnknown}/task-99:s99:0`);
    const unknownEditDeny = evaluateLocksPreToolUse(
      { hookEventName: 'PreToolUse', conversationId: cidUnknown, cwd: root, transcriptPath: txUnknown, toolCall: { name: 'edit_file', args: { Path: path.join(root, 'a.txt') } } },
      baseOpts
    );
    assert.equal(unknownEditDeny.decision, 'deny');
    assert.match(unknownEditDeny.reason, /cid-next/);

    // Post-retirement cron created AFTER retiredAt (via PostToolUse OR transcript created_at) is exempt across ticks,
    // while a pre-retirement scanned cron without created_at (fromScan:true, createdAt:0) stays denied on Tick 2+.
    const cidPostRet = 'cid-post-ret-new-cron';
    writeState(cidPostRet, { retiredParentSchedules: { toCid: 'cid-next', retiredAt: 5_000 } });
    evaluateActionLoopPostToolUse(
      {
        hookEventName: 'PostToolUse',
        conversationId: cidPostRet,
        toolCall: { name: 'schedule', args: { CronExpression: '*/5 * * * *' } },
        toolResult: { output: `task id: ${cidPostRet}/task-10` },
      },
      { ...baseOpts, now: 6_000 }
    );
    const txPostRet = writeTx(cidPostRet, [
      { step_index: 10, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '1970-01-01T00:00:07.000Z', content: `<SYSTEM_MESSAGE>\nsender=${cidPostRet}/task-10\n</SYSTEM_MESSAGE>` },
    ]);
    assert.deepEqual(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidPostRet, cwd: root, transcriptPath: txPostRet, toolCall: { name: 'edit_file', args: { Path: path.join(root, 'a.txt') } } },
        { ...baseOpts, now: 8_000 }
      ),
      { decision: 'allow' },
      'post-retirement cron created after retiredAt is exempt'
    );

    const cidPreRetNoTs = 'cid-pre-ret-nots';
    writeState(cidPreRetNoTs, { retiredParentSchedules: { toCid: 'cid-next', retiredAt: 5_000 } });
    const txPreRetNoTs = writeTx(cidPreRetNoTs, [
      { step_index: 1, source: 'MODEL', type: 'GENERIC', content: `Task id: ${cidPreRetNoTs}/task-4\nTask Description: Cron: */5 * * * *` },
      { step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\nsender=system sender=${cidPreRetNoTs}/task-4\n</SYSTEM_MESSAGE>` },
    ]);
    assert.equal(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidPreRetNoTs, cwd: root, transcriptPath: txPreRetNoTs, toolCall: { name: 'edit_file', args: { Path: path.join(root, 'a.txt') } } },
        { ...baseOpts, now: 9_000 }
      ).decision,
      'deny',
      'Tick 1 scanned cron via Task Description: Cron: + matchAll sender is denied'
    );
    assert.equal(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidPreRetNoTs, cwd: root, transcriptPath: txPreRetNoTs, toolCall: { name: 'edit_file', args: { Path: path.join(root, 'a.txt') } } },
        { ...baseOpts, now: 10_000 }
      ).decision,
      'deny',
      'Tick 2 cached fromScan cron without created_at stays denied (recordedAt not conflated with createdAt)'
    );

    // Child/subagent conversation is always exempt (I10)
    assert.deepEqual(
      evaluateLocksPreToolUse(
        { hookEventName: 'PreToolUse', conversationId: cidRet, isSubagent: true, parentConversationId: 'parent-1', cwd: root, transcriptPath: txRet, toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } } },
        baseOpts
      ),
      { decision: 'allow' }
    );

    // 6. Chunked >256KB transcript scan decodes multi-byte UTF-8 safely beyond 64KB tail
    const cidBig = 'cid-chunk-utf8';
    writeState(cidBig, { retiredParentSchedules: { toCid: 'cid-next', retiredAt: 100 } });
    const padStr = '中文边界测试'.repeat(6000);
    const bigLines = [
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *' } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', content: `task id: ${cidBig}/task-2` }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: padStr }),
      JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: padStr }),
      JSON.stringify({ step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\nsender=${cidBig}/task-2\n</SYSTEM_MESSAGE>` }),
    ];
    const txBig = path.join(brainDir, cidBig, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(txBig), { recursive: true });
    fs.writeFileSync(txBig, `${bigLines.join('\n')}\n`, 'utf8');
    const bigDenied = evaluateLocksPreToolUse(
      { hookEventName: 'PreToolUse', conversationId: cidBig, cwd: root, transcriptPath: txBig, toolCall: { name: 'run_command', args: { CommandLine: 'echo x' } } },
      baseOpts
    );
    assert.equal(bigDenied.decision, 'deny');
    assert.match(bigDenied.reason, /task-2/);

    // 7. Compact `transcript.jsonl` is preferred over bulky `transcript_full.jsonl` when thinking pushes SYSTEM_MESSAGE beyond tail window
    const cidPreferCompact = 'cid-prefer-compact';
    writeState(cidPreferCompact, {
      retiredParentSchedules: { toCid: 'cid-next', retiredAt: 100 },
      knownCronTaskIds: { [`${cidPreferCompact}/task-7`]: { cron: true, daemon: false, recordedAt: 100 } },
    });
    const compactPath = writeTx(
      cidPreferCompact,
      [
        { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\nsender=${cidPreferCompact}/task-7\n</SYSTEM_MESSAGE>` },
        { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'tick reply' },
      ],
      'transcript.jsonl'
    );
    const fullOverflowPad = '思维链超长填充'.repeat(55000);
    writeTx(
      cidPreferCompact,
      [
        { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\nsender=${cidPreferCompact}/task-7\n</SYSTEM_MESSAGE>` },
        { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', thinking: fullOverflowPad, content: 'tick reply' },
      ],
      'transcript_full.jsonl'
    );
    const compactPrefDeny = evaluateLocksPreToolUse(
      { hookEventName: 'PreToolUse', conversationId: cidPreferCompact, cwd: root, toolCall: { name: 'run_command', args: { CommandLine: 'echo x' } } },
      baseOpts
    );
    assert.equal(compactPrefDeny.decision, 'deny');
    assert.match(compactPrefDeny.reason, /task-7/);
    assert.ok(fs.existsSync(compactPath));

    // 8. PLUGIN_DATA split-brain bridge: daemon writes retiredParentSchedules to stateDir/anchors-data while hook runs with separate pluginDataDir
    const splitPluginDir = path.join(root, 'native-plugin-data', 'maga-anchors');
    fs.mkdirSync(splitPluginDir, { recursive: true });
    const cidSplit = 'cid-plugin-data-split';
    writeState(cidSplit, { retiredParentSchedules: { toCid: 'cid-successor-split', retiredAt: 100 } });
    const splitDeny = evaluateLocksPreToolUse(
      { hookEventName: 'PreToolUse', conversationId: cidSplit, cwd: root, toolCall: { name: 'run_command', args: { CommandLine: 'echo mutating' } } },
      { ...baseOpts, pluginDataDir: splitPluginDir }
    );
    assert.equal(splitDeny.decision, 'deny');
    assert.match(splitDeny.reason, /cid-successor-split/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveAnchorPaths isolates explicit antigravityDir from ambient ANTI_CLAUDE_* env overrides', () => {
  const root = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-anchor-paths-env-')));
  const [customDir, explicitState, envRoot, envState, envBrain, envConversations, envAnnotations] = [
    'custom-ag', 'explicit-state', 'env-ag', 'env-state', 'env-brain', 'env-conversations', 'env-annotations',
  ].map((s) => path.join(root, s));
  const envEntries = [
    ['ANTI_CLAUDE_ANTIGRAVITY_DIR', envRoot],
    ['ANTI_CLAUDE_STATE_DIR', envState],
    ['ANTI_CLAUDE_BRAIN_DIR', envBrain],
    ['ANTI_CLAUDE_CONVERSATIONS_DIR', envConversations],
    ['ANTI_CLAUDE_ANNOTATIONS_DIR', envAnnotations],
  ];
  const savedEnv = Object.fromEntries(envEntries.map(([k]) => [k, process.env[k]]));
  try {
    for (const [k, v] of envEntries) process.env[k] = v;
    const fromCustom = resolveAnchorPaths({ antigravityDir: customDir });
    assert.deepEqual(
      [fromCustom.antigravityDir, fromCustom.stateDir, fromCustom.conversationsDir, fromCustom.brainDir, fromCustom.annotationsDir],
      [customDir, path.join(customDir, 'anti-claude'), path.join(customDir, 'conversations'), path.join(customDir, 'brain'), path.join(customDir, 'annotations')]
    );
    const fromEnv = resolveAnchorPaths({});
    assert.deepEqual([fromEnv.antigravityDir, fromEnv.stateDir, fromEnv.brainDir, fromEnv.conversationsDir, fromEnv.annotationsDir], [envRoot, envState, envBrain, envConversations, envAnnotations]);
    const fromEmptyAg = resolveAnchorPaths({ antigravityDir: '' });
    assert.deepEqual([fromEmptyAg.stateDir, fromEmptyAg.brainDir], [envState, envBrain]);
    const withExplicitState = resolveAnchorPaths({ antigravityDir: customDir, stateDir: explicitState });
    assert.deepEqual(
      [withExplicitState.antigravityDir, withExplicitState.stateDir, withExplicitState.conversationsDir, withExplicitState.brainDir, withExplicitState.annotationsDir],
      [customDir, explicitState, path.join(customDir, 'conversations'), path.join(customDir, 'brain'), path.join(customDir, 'annotations')]
    );
  } finally {
    for (const [k] of envEntries) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('redactSensitiveText masks Chinese & full-width secret assignments without false positives on prose', () => {
  for (const [raw, expected] of [
    ['密码：v9$Lm2@R', '密码：[REDACTED]'], ['密码: demo@Fake123', '密码: [REDACTED]'],
    ['口令=abc1234', '口令=[REDACTED]'], ['密钥：xyz9876', '密钥：[REDACTED]'],
    ['秘钥: secret123', '秘钥: [REDACTED]'], ['令牌：tok_abcd', '令牌：[REDACTED]'],
    ['password：SampleCanary42', 'password：[REDACTED]'], ['登录密码：v9$Lm2@R，请妥善保管', '登录密码：[REDACTED]，请妥善保管'],
    ['请及时修改初始密码', '请及时修改初始密码'], ['不要在日志里打印密钥或口令。', '不要在日志里打印密钥或口令。'],
  ]) assert.equal(redactCoreSensitiveText(raw), expected);
});

test('scanTailHandoffSignals extracts neutral tail signals and observedPaths without domain-specific branches', () => {
  const root = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'maga-charter-scan-neutral-')));
  const tx = path.join(root, 'transcript_full.jsonl');
  const absFile = path.join(root, 'src', 'app.mjs');
  const absWt = '/tmp/maga-neutral-wt';
  try {
    const rows = [
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '切换配置并检查端口，同时设置 PORT=8080' },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: 'Updated configuration and prepared verification.',
        tool_calls: [
          { name: 'edit_file', args: { Path: absFile } },
          { name: 'run_command', args: { CommandLine: `cd ${absWt} && echo ok` } },
        ],
      },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '改为备用模式并继续验证' },
    ];
    fs.writeFileSync(tx, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const scanned = scanTailHandoffSignals(tx);
    assert.deepEqual(scanned.lastSubstantiveUser, { stepIdx: 3, text: '改为备用模式并继续验证' });
    assert.deepEqual(scanned.lastSubstantiveAssistant, { stepIdx: 2, text: 'Updated configuration and prepared verification.' });
    assert.deepEqual(scanned.observedPaths, [absFile, absWt]);
    assert.equal('decisions' in scanned, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
