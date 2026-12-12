import fs from 'node:fs';
import { detectLandingAction, isHighRiskPath, normalizeRelPath, readJsonSafe, resolveEffectiveGitRoot } from '../lib/git-landing.mjs';
import { consumePreInvocationEscalationHint, recordCommandFailure, recordCommandSuccess, syncEscalationFromTranscript } from '../lib/escalation.mjs';
import { dismissProposalIfActive, getProposalPath, persistConvState, publishProposal } from '../lib/proposal-builder.mjs';
import { evaluateQuotaPolicy } from '../lib/quota-probe.mjs';

function handleRung2Proposal(ctx, escRes) {
  const { payload, opusReviewEnabled, prefs, proposalsDir, cid, quota, conv, now, repoPolicy } = ctx;
  if (!opusReviewEnabled || !prefs.opusGateCheckpoints.debug || !escRes?.emitProposal) return;
  const curProp = readJsonSafe(getProposalPath(proposalsDir, cid), null);
  if (curProp?.dismissed === true && curProp?.dismissedDiffHash === escRes.diffHash) return;
  const quotaPolicy = evaluateQuotaPolicy(prefs, quota, { currentModelName: payload.modelName });
  const gitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
  const highRiskFiles = conv.touchedAbsFiles
    .map((p) => normalizeRelPath(p, gitRoot) || p)
    .filter((rel) => isHighRiskPath(rel, repoPolicy)).slice(0, 10);
  publishProposal(proposalsDir, cid, {
    kind: 'debug', source: 'hook', diffHash: escRes.diffHash,
    reason: `Repeated command failures (${escRes.count}x: ${escRes.sigLabel.slice(0, 80)})`,
    changedFiles: conv.touchedAbsFiles.length, highRiskFiles,
    worktreeRoot: gitRoot, escalationRung: 2, recommendBoost: true, errorSig: escRes.sigLabel, errorSigCount: escRes.count,
    conv, quota, quotaPolicy, now,
  });
}

export function syncTranscriptEscalation(ctx) {
  const { payload, opusReviewEnabled, proposalsDir, cid, conv, now, repoPolicy } = ctx;
  const res = syncEscalationFromTranscript(conv, payload.transcriptPath, { now, repoPolicy });
  if (opusReviewEnabled) {
    if (res.shouldDismissDebug && res.rung2Events.length === 0) dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'debug');
    for (const r2 of res.rung2Events) handleRung2Proposal(ctx, r2);
  }
  return res;
}

export function evaluate(event, ctx) {
  const { payload, toolName, fleetActive, fleetPrefEnabled, opusReviewEnabled, prefs, basePrefs, conv, hadLog, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, now, repoPolicy } = ctx;
  if (event === 'PreInvocation') {
    if (!fleetActive && basePrefs.opusGateCheckpoints.debug === false) return null;
    const sync = syncTranscriptEscalation(ctx);
    const allowDebugHint = !opusReviewEnabled || prefs.opusGateCheckpoints.debug !== false;
    let clearedPendingHint = false;
    if (
      fleetPrefEnabled === false &&
      conv?.escalation &&
      (conv.escalation.pendingHintSig || conv.escalation.pendingHintKind)
    ) {
      conv.escalation.pendingHintSig = '';
      conv.escalation.pendingHintKind = '';
      conv.escalation.pendingHintMeta = { count: 0, label: '', cmdFamily: '', file: '' };
      clearedPendingHint = true;
    }
    const hint =
      allowDebugHint && fleetPrefEnabled !== false && (fleetActive || opusReviewEnabled)
        ? consumePreInvocationEscalationHint(conv)
        : null;
    ctx.escalationHint = hint;
    ctx.persistAfterInvocation = Boolean(sync.processed || sync.cursorAdvanced || hint || hadLog || clearedPendingHint);
    return hint;
  }
  if (event === 'Stop' && !opusReviewEnabled) {
    const sync = syncTranscriptEscalation(ctx);
    if (sync.processed || sync.cursorAdvanced || hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return null;
  }
  if (event !== 'PostToolUse' || toolName !== 'run_command') return null;
  const errText = typeof payload.error === 'string' ? payload.error.trim() : '';
  const cmdLine = String(payload.toolCall?.args?.CommandLine || payload.toolCall?.args?.command || '');
  if (errText) {
    if (payload.transcriptPath && fs.existsSync(payload.transcriptPath)) syncTranscriptEscalation(ctx);
    const alreadySyncedStep =
      Number.isInteger(payload.stepIdx) && conv.escalation.lastTranscriptStepIdx >= payload.stepIdx;
    if (!alreadySyncedStep) {
      handleRung2Proposal(ctx, recordCommandFailure(conv, { errText, cmdLine, now, repoPolicy }));
      if (Number.isInteger(payload.stepIdx) && payload.stepIdx > conv.escalation.lastTranscriptStepIdx) {
        conv.escalation.lastTranscriptStepIdx = payload.stepIdx;
      }
    }
  } else if (payload.transcriptPath && fs.existsSync(payload.transcriptPath)) {
    syncTranscriptEscalation(ctx);
  } else {
    const okRes = recordCommandSuccess(conv, { cmdLine, now, repoPolicy });
    if (opusReviewEnabled && okRes.shouldDismissDebug) {
      dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'debug');
    }
  }
  if (opusReviewEnabled && detectLandingAction(cmdLine, payload.cwd || '', process.platform, repoPolicy)) {
    dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'risk' || p.kind === 'stop');
  }
  persistConvState(convFile, conv, touchLogFile, pluginDataDir);
  return null;
}
