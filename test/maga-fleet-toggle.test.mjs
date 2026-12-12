import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateHookEvent } from '../studio/plugin/maga-opus-gate/hooks/gate-check.mjs';
import { loadPrefs } from '../studio/plugin/maga-opus-gate/hooks/lib/quota-probe.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeStudioPrefs } from '../studio/shared/prefs-schema.mjs';

function makeTempDirs(prefix = 'maga-fleet-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stateDir = path.join(root, 'state');
  const pluginsDir = path.join(root, 'plugins');
  const proposalsDir = path.join(stateDir, 'opus-gate-proposals');
  const pluginDataDir = path.join(stateDir, 'opus-gate-data');
  const prefsFile = path.join(stateDir, 'studio-prefs.json');
  const quotaStateFile = path.join(stateDir, 'quota-state.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  return {
    root,
    stateDir,
    pluginsDir,
    proposalsDir,
    pluginDataDir,
    prefsFile,
    quotaStateFile,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeHookOpts(dirs, extra = {}) {
  return {
    stateDir: dirs.stateDir,
    proposalsDir: dirs.proposalsDir,
    pluginDataDir: dirs.pluginDataDir,
    studioPrefsFile: dirs.prefsFile,
    quotaStateFile: dirs.quotaStateFile,
    ...extra,
  };
}

test('fleetDelegationEnabled defaults ON and suppresses runtime Fleet/Rung-1 delegation nudges immediately when toggled OFF', () => {
  assert.equal(DEFAULT_STUDIO_PREFS.fleetDelegationEnabled, true);
  assert.equal(sanitizeStudioPrefs({}).fleetDelegationEnabled, true);
  assert.equal(sanitizeStudioPrefs({ fleetDelegationEnabled: false }).fleetDelegationEnabled, false);

  const dirs = makeTempDirs('fleet-toggle-');
  const opts = makeHookOpts(dirs);
  try {
    // Default studio-prefs (omitted key) -> fleetDelegationEnabled: true
    fs.writeFileSync(dirs.prefsFile, JSON.stringify({ opusGateMode: 'semi' }), 'utf8');
    assert.equal(loadPrefs(dirs.prefsFile).fleetDelegationEnabled, true);

    const tpExplore = path.join(dirs.root, 'toggle-explore.jsonl');
    const lines = [JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Investigate' })];
    for (let i = 0; i < 8; i += 1) {
      lines.push(
        JSON.stringify({
          step_index: 1 + i * 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 12000,
          cache_read_tokens: 210000,
          tool_calls: [{ name: 'read_file', args: { Path: `/repo/f${i}.mjs` } }],
        })
      );
      lines.push(JSON.stringify({ step_index: 2 + i * 2, type: 'GENERIC', status: 'DONE', content: 'ok' }));
    }
    fs.writeFileSync(tpExplore, `${lines.join('\n')}\n`, 'utf8');

    // Toggle OFF in studio-prefs.json while maga-fleet/plugin.json still exists on disk
    fs.writeFileSync(
      dirs.prefsFile,
      JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: false }),
      'utf8'
    );
    assert.equal(loadPrefs(dirs.prefsFile).fleetDelegationEnabled, false);

    // 1. PreInvocation exploration & context nudges are suppressed immediately
    const cidOff = 'conv_fleet_toggle_off_1';
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidOff, transcriptPath: tpExplore }, opts),
      {}
    );

    // 2. PreToolUse(exit_plan_mode) omits Plan Delegation overwrite when OFF
    const planOff = evaluateHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: cidOff,
        toolCall: {
          name: 'exit_plan_mode',
          args: { Plan: '## Plan\n1. Read codebase\n2. Edit module\n3. Run tests' },
        },
      },
      opts
    );
    assert.deepEqual(planOff, { decision: 'allow' });

    // 3. Repeated command failures suppress Rung-1 invoke_subagent hint when OFF, while Rung-2 Opus debug proposal at 5x still works
    for (let i = 1; i <= 3; i += 1) {
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cidOff,
          toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/demo.test.mjs' } },
          error: `ERR_TOGGLE_OFF: attempt ${i}`,
        },
        opts
      );
    }
    assert.deepEqual(
      evaluateHookEvent({ hookEventName: 'PreInvocation', conversationId: cidOff }, opts),
      {},
      'Rung-1 subagent offload hint must stay silent when fleetDelegationEnabled is false'
    );
    for (let i = 4; i <= 5; i += 1) {
      evaluateHookEvent(
        {
          hookEventName: 'PostToolUse',
          conversationId: cidOff,
          toolCall: { name: 'run_command', args: { CommandLine: 'node --test test/demo.test.mjs' } },
          error: `ERR_TOGGLE_OFF: attempt ${i}`,
        },
        opts
      );
    }
    assert.equal(
      fs.existsSync(path.join(dirs.proposalsDir, `${cidOff}.json`)),
      true,
      'Rung-2 debug proposal still fires when opusGateMode is semi'
    );

    // 4. Flipping back to ON restores runtime Fleet nudges immediately
    fs.writeFileSync(
      dirs.prefsFile,
      JSON.stringify({ opusGateMode: 'semi', fleetDelegationEnabled: true }),
      'utf8'
    );
    const cidOn = 'conv_fleet_toggle_on_1';
    const onNudge = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: cidOn, transcriptPath: tpExplore },
      opts
    );
    assert.match(
      onNudge?.injectSteps?.[0]?.systemMessage?.systemMessage || '',
      /\[MAGA Fleet · Context 222k\]/
    );
    // Context pressure consumes the exploration nudge for this user turn.
    const repeat = evaluateHookEvent(
      { hookEventName: 'PreInvocation', conversationId: cidOn, transcriptPath: tpExplore },
      opts
    );
    assert.equal(repeat?.injectSteps?.length || 0, 0);
  } finally {
    dirs.cleanup();
  }
});
