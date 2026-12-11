import fs from 'node:fs';
import path from 'node:path';
import { buildPlanDelegationOverwrite } from '../lib/fleet-nudges.mjs';
import { isComplexPlanText, readJsonSafe, resolveEffectiveGitRoot, sanitizePathDisplay, sha1Short } from '../lib/git-landing.mjs';
import { dismissProposalIfActive, getProposalPath, persistConvState, publishProposal, removeProposalFile } from '../lib/proposal-builder.mjs';
import { evaluateQuotaPolicy } from '../lib/quota-probe.mjs';

export function evaluate(event, ctx) {
  if (event !== 'PreToolUse' || ctx.toolName !== 'exit_plan_mode') return null;
  const { args, payload, fleetActive, opusReviewEnabled, prefs, conv, hadLog, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, quota, now, repoPolicy } = ctx;
  const allowWithExitPlanLicense = (rawPlan, exitCalls) => {
    if (!fleetActive) return null;
    const overwrite = buildPlanDelegationOverwrite(rawPlan, exitCalls, repoPolicy);
    return overwrite ? { decision: 'allow', overwrite } : null;
  };

  const rawPlan = typeof args.plan === 'string' ? args.plan : '';
  if (!opusReviewEnabled) {
    const res = allowWithExitPlanLicense(rawPlan, conv.exitPlanCalls);
    conv.exitPlanCalls += 1;
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return res;
  }
  if (!prefs.opusGateCheckpoints.plan || !rawPlan.trim()) {
    const res = rawPlan.trim() ? allowWithExitPlanLicense(rawPlan, conv.exitPlanCalls) : null;
    if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return res;
  }
  const planHash = sha1Short(`exit_plan_mode:${rawPlan.slice(0, 8000)}`);
  if (
    conv.planGateDeniedEpoch === conv.execEpoch ||
    conv.lastAuditedPlanHash === planHash ||
    conv.acknowledgedPlanHash === planHash
  ) {
    const effCalls = conv.planGateDeniedEpoch === conv.execEpoch ? 0 : conv.exitPlanCalls;
    conv.blockingPlanHash = '';
    conv.acknowledgedPlanHash = planHash;
    if (conv.planGateDeniedEpoch === conv.execEpoch && conv.pendingPlanHash) {
      conv.lastAuditedPlanHash = conv.pendingPlanHash;
      conv.pendingPlanHash = '';
      conv.pendingPlanReason = '';
    }
    conv.exitPlanCalls += 1;
    dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'plan');
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return allowWithExitPlanLicense(rawPlan, effCalls);
  }
  if (!isComplexPlanText(rawPlan, conv.exitPlanCalls)) {
    const res = allowWithExitPlanLicense(rawPlan, conv.exitPlanCalls);
    if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return res;
  }
  let planFilePath = '';
  try {
    fs.mkdirSync(pluginDataDir, { recursive: true });
    const candidatePath = path.join(pluginDataDir, `${cid}.plan-${planHash}.md`);
    fs.writeFileSync(candidatePath, rawPlan, 'utf8');
    planFilePath = candidatePath;
    conv.lastPlanFile = planFilePath;
    if (!conv.planFiles.includes(planFilePath)) {
      conv.planFiles = conv.planFiles.concat(planFilePath).slice(-10);
    }
  } catch {}

  const quotaPolicy = evaluateQuotaPolicy(prefs, quota);
  if (prefs.opusGateMode === 'auto' && quotaPolicy.healthy && conv.autoCalls < prefs.opusGateMaxAutoPerSession) {
    conv.autoCalls += 1;
    conv.exitPlanCalls += 1;
    conv.planGateDeniedEpoch = conv.execEpoch;
    conv.pendingPlanHash = planHash;
    conv.pendingPlanReason = 'Plan finalized via exit_plan_mode';
    conv.blockingPlanHash = planHash;
    removeProposalFile(proposalsDir, cid);
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    const dispatchInstr =
      quotaPolicy.reviewerModel === 'codex'
        ? `Invoke the read-only \`codex_review\` MCP tool from \`maga-codex\` (do NOT call \`swarm\`) to review this plan before implementing; if \`codex_review\` errors (missing binary, relay allowlist block, timeout, or invalid schema), treat the gate as NOT passed (fail-closed — never silently approve; rerun or invoke \`review-opus\` manually).`
        : `Load the \`opus-gate\` skill and invoke \`swarm\` with one read-only ${quotaPolicy.label} worker \`${quotaPolicy.workerName}\` (\`model: "${quotaPolicy.recommendedModelId}"\`) to review this plan before implementing. Omit fork.`;
    return {
      decision: 'deny',
      reason:
        `[MAGA Review Gate · plan] Complex plan detected before execution.` +
        (planFilePath ? ` Plan saved to: ${sanitizePathDisplay(planFilePath)}.` : '') +
        ` ${dispatchInstr}` +
        ` Ask the reviewer to verify <=3 user-observable ACs (including 1 empty/cold-start/dirty-real case), their real-environment observation method, and the riskiest unverified external-boundary assumption before execution.` +
        ` After applying review feedback (or to proceed without review), re-call \`exit_plan_mode\` — it will be allowed through.`,
    };
  }

  const prevExitCalls = conv.exitPlanCalls;
  conv.exitPlanCalls += 1;
  conv.pendingPlanHash = planHash;
  conv.pendingPlanReason = 'Plan finalized via exit_plan_mode';
  if (prefs.opusGateMode === 'auto') {
    conv.acknowledgedPlanHash = planHash;
  }
  const curProp = readJsonSafe(getProposalPath(proposalsDir, cid), null);
  if (
    conv.lastSuggestedPlanHash !== planHash &&
    !(curProp?.dismissed === true && curProp?.dismissedDiffHash === planHash)
  ) {
    const effectiveGitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
    publishProposal(proposalsDir, cid, {
      kind: 'plan', source: 'hook', reason: 'Plan finalized via exit_plan_mode',
      diffHash: planHash, changedFiles: conv.touchedAbsFiles.length,
      planFiles: planFilePath ? [planFilePath] : [], worktreeRoot: effectiveGitRoot,
      conv, quota, quotaPolicy, now,
    });
    conv.lastSuggestedPlanHash = planHash;
  }
  persistConvState(convFile, conv, touchLogFile, pluginDataDir);
  return allowWithExitPlanLicense(rawPlan, prevExitCalls);
}
