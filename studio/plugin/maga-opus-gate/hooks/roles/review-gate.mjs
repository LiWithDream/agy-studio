import fs from 'node:fs';
import path from 'node:path';
import { detectLandingAction, findGitRootSync, inspectGitSummary, normalizeRelPath, readJsonSafe, resolveAbsPath, resolveEffectiveGitRoot, resolveLandingGitRoot, sanitizePathDisplay, sanitizePromptText, sha1Short } from '../lib/git-landing.mjs';
import { getActiveRung2Escalation } from '../lib/escalation.mjs';
import { detectDiscussPendingMarker } from '../lib/conversation-state.mjs';
import { applyAuditBaselineSnapshot, computeAttribution, computeAttributionHash, dismissProposalIfActive, getProposalPath, persistConvState, publishProposal, removeProposalFile } from '../lib/proposal-builder.mjs';
import { evaluateQuotaPolicy } from '../lib/quota-probe.mjs';
import { syncTranscriptEscalation } from './escalation.mjs';

const PLAN_PATH_RE =
  /(?:^|[\\/])(?:implementation_plan|plan|design|architecture|rfc|spec)(?:[._-][^\\/]*)?\.md$/i;
const FILE_EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

function didCodexReviewFail(payload) {
  if (payload?.error) return true;
  if (payload?.isError === true) return true;
  const tr = payload?.toolResult;
  if (tr && typeof tr === 'object') {
    if (tr.isError === true || tr.ok === false) return true;
    if (typeof tr.error === 'string' && tr.error.trim()) return true;
  }
  const candidates = [tr?.output, payload?.output, tr?.content?.[0]?.text];
  for (const raw of candidates) {
    if (!raw) continue;
    if (typeof raw === 'object') {
      if (raw.ok === false || raw.isError === true || (typeof raw.error === 'string' && raw.error.trim())) {
        return true;
      }
      continue;
    }
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (s.startsWith('{') && s.endsWith('}')) {
        try {
          const obj = JSON.parse(s);
          if (obj && (obj.ok === false || obj.isError === true || (typeof obj.error === 'string' && obj.error.trim()))) {
            return true;
          }
        } catch {}
      }
    }
  }
  return false;
}

export function evaluate(event, ctx) {
  const { payload, toolName, args, opts, opusReviewEnabled, prefs, conv, hadLog, convFile, touchLogFile, pluginDataDir, proposalsDir, stateDir, cid, quota, now } = ctx;
  if (event === 'PreToolUse') {
    if (toolName === 'exit_plan_mode') return null;
    if (!opusReviewEnabled) {
      if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    if (FILE_EDIT_TOOLS.has(toolName)) {
      const rawFile = args.Path || args.path || args.TargetFile || args.AbsolutePath || '';
      const absPath = resolveAbsPath(rawFile, payload.cwd || '');
      const isPlanTarget = Boolean(args.ArtifactMetadata?.RequestFeedback) || (absPath ? PLAN_PATH_RE.test(absPath) : false);
      if (!prefs.opusGateCheckpoints.plan || !conv.pendingPlanHash) {
        if (!isPlanTarget) dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'plan');
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }
      if (isPlanTarget) {
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }
      // PreToolUse NEVER blocks coding after a plan write with `decision: 'deny'` in ANY mode.
      // Surface the non-blocking dock pill once if unacknowledged, then allow execution seamlessly.
      const planHash = conv.pendingPlanHash;
      const curProp = readJsonSafe(getProposalPath(proposalsDir, cid), null);
      if (
        prefs.opusGateMode === 'auto' &&
        conv.lastAuditedPlanHash !== planHash &&
        conv.acknowledgedPlanHash !== planHash &&
        !(curProp?.dismissed === true && curProp?.dismissedDiffHash === planHash)
      ) {
        const effectiveGitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
        const planDisplayList = conv.planFiles
          .map((p) => sanitizePathDisplay(normalizeRelPath(p, effectiveGitRoot) || p))
          .filter(Boolean)
          .slice(-5);
        const quotaPolicy = evaluateQuotaPolicy(prefs, quota, { currentModelName: payload.modelName });
        const planNames = planDisplayList.length ? planDisplayList.join(', ') : 'plan artifact';
        publishProposal(proposalsDir, cid, {
          kind: 'plan', source: 'hook',
          reason: `Plan artifact ready for optional review (${sanitizePromptText(planNames, 120)})`,
          diffHash: planHash, changedFiles: conv.touchedAbsFiles.length,
          planFiles: planDisplayList, worktreeRoot: effectiveGitRoot,
          conv, quota, quotaPolicy, now,
        });
      } else {
        dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'plan');
      }
      conv.acknowledgedPlanHash = planHash;
      persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    if (toolName === 'run_command') {
      const commandLine = String(args.CommandLine || args.command || '');
      const landing = detectLandingAction(commandLine, payload.cwd || '', process.platform, ctx.repoPolicy);
      if (!landing) {
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }
      // PreToolUse NEVER blocks reversible local `git merge`, `git push`, or `deploy` with `deny` in ANY mode.
      // In `auto` mode, optionally publish a non-blocking dock suggestion pill for unreviewed high-risk diffs.
      if (prefs.opusGateMode === 'auto' && (conv.touchedAbsFiles.length > 0 || opts.gitSummary)) {
        const effectiveGitRoot = resolveLandingGitRoot(conv.touchedAbsFiles, landing.repoDir, payload.cwd || '');
        const git =
          opts.gitSummary ||
          inspectGitSummary(effectiveGitRoot, {
            includeBranchDiff: true,
            mergeRepoDir: landing.repoDir,
            mergeSourceRef: landing.sourceRef,
            includeUpstreamOnMain: landing.action === 'push' || landing.action === 'deploy',
          });
        if (!git.gitRoot && effectiveGitRoot) git.gitRoot = effectiveGitRoot;
        const attr = computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) });
        const riskHit = prefs.opusGateCheckpoints.risk && attr.stopFiles > 0 && attr.highRiskRel.length > 0;
        const landingHash = riskHit ? computeAttributionHash(attr) : '';
        const curProp = readJsonSafe(getProposalPath(proposalsDir, cid), null);
        if (
          riskHit &&
          conv.lastAuditedLandingHash !== landingHash &&
          conv.acknowledgedLandingHash !== landingHash &&
          !(curProp?.dismissed === true && curProp?.dismissedDiffHash === landingHash)
        ) {
          const reason = `Optional pre-${landing.action} high-risk review (${attr.highRiskRel.slice(0, 3).join(', ')})`;
          const quotaPolicy = evaluateQuotaPolicy(prefs, quota, { currentModelName: payload.modelName });
          publishProposal(proposalsDir, cid, {
            kind: 'risk', source: 'hook', reason, diffHash: landingHash,
            changedFiles: attr.stopFiles, changedLines: attr.stopLines,
            highRiskFiles: attr.highRiskRel, worktreeRoot: effectiveGitRoot,
            conv, quota, quotaPolicy, now,
          });
          conv.acknowledgedLandingHash = landingHash;
          persistConvState(convFile, conv, touchLogFile, pluginDataDir);
          return null;
        }
      }
      dismissProposalIfActive(proposalsDir, cid, (p) => p.kind === 'risk' || p.kind === 'stop');
      if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return null;
  }
  if (event === 'PostToolUse') {
    if (toolName === 'swarm') {
      const errText = typeof payload.error === 'string' ? payload.error.trim() : '';
      if (errText) {
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }
      const action = String(args.action || '').trim().toLowerCase();
      if (!opusReviewEnabled) {
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }
      const name = String(args.name || '').trim();
      const isReviewName = /(?:^|[-_])(?:opus|review)(?:[-_]|$)/i.test(name);
      const isReviewAdd = action === 'add' && isReviewName;
      const isReviewKill =
        action === 'kill' && ((Boolean(conv.activeReviewWorker) && conv.activeReviewWorker === name) || isReviewName);

      if (!isReviewAdd && !isReviewKill) {
        if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }

      if (isReviewAdd) {
        conv.activeReviewWorker = name;
        conv.planGateDeniedEpoch = conv.execEpoch;
        removeProposalFile(proposalsDir, cid);
        persistConvState(convFile, conv, touchLogFile, pluginDataDir);
        return null;
      }

      conv.activeReviewWorker = '';
      const effectiveGitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
      const git = opts.gitSummary || (effectiveGitRoot ? inspectGitSummary(effectiveGitRoot, { includeBranchDiff: true }) : null);
      if (git && !git.gitRoot && effectiveGitRoot) git.gitRoot = effectiveGitRoot;
      const attr = git ? computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) }) : null;
      applyAuditBaselineSnapshot(conv, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, effectiveGitRoot, git, attr);
      return null;
    }

    const mcpArgs = payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
    const mcpName = toolName === 'call_mcp_tool' ? String(mcpArgs.ToolName || mcpArgs.tool_name || mcpArgs.name || '').trim() : toolName;
    if (mcpName === 'codex_review' || mcpName.endsWith('_codex_review')) {
      if (!didCodexReviewFail(payload) && opusReviewEnabled) {
        conv.activeReviewWorker = '';
        const effectiveGitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
        const git = opts.gitSummary || (effectiveGitRoot ? inspectGitSummary(effectiveGitRoot, { includeBranchDiff: true }) : null);
        if (git && !git.gitRoot && effectiveGitRoot) git.gitRoot = effectiveGitRoot;
        const attr = git ? computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) }) : null;
        applyAuditBaselineSnapshot(conv, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, effectiveGitRoot, git, attr);
      }
      return null;
    }

    if (FILE_EDIT_TOOLS.has(toolName)) {
      const args = payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
      const rawFile = args.Path || args.path || args.TargetFile || args.AbsolutePath || '';
      const absPath = resolveAbsPath(rawFile, payload.cwd || '');
      const isPlan = Boolean(args.ArtifactMetadata?.RequestFeedback) || (absPath ? PLAN_PATH_RE.test(absPath) : false);
      if (!absPath && !isPlan) return null;

      const planBody = isPlan
        ? String(
            args.Content ??
              args.CodeContent ??
              args.Replacement ??
              args.ReplacementContent ??
              (Array.isArray(args.ReplacementChunks) ? JSON.stringify(args.ReplacementChunks) : '')
          ).slice(0, 4000)
        : '';
      const planHash = isPlan ? sha1Short(`${absPath || 'plan'}:${planBody}`) : '';
      const planReason = isPlan
        ? absPath
          ? `Plan artifact updated (${sanitizePathDisplay(path.basename(absPath))})`
          : 'Plan artifact ready for review'
        : '';

      let suggestedPlanHash = '';
      if (opusReviewEnabled && isPlan && prefs.opusGateCheckpoints.plan && prefs.opusGateMode === 'semi') {
        const curProp = readJsonSafe(getProposalPath(proposalsDir, cid), null);
        if (curProp?.diffHash !== planHash && conv.lastSuggestedPlanHash !== planHash) {
          const qp = evaluateQuotaPolicy(prefs, quota, { currentModelName: payload.modelName });
          const gitRoot = findGitRootSync(absPath || payload.cwd || '');
          const dispPlan = absPath ? normalizeRelPath(absPath, gitRoot) || absPath : '';
          const planList = Array.from(
            new Set([
              ...conv.planFiles.map((p) => normalizeRelPath(p, gitRoot) || p),
              ...(dispPlan ? [dispPlan] : []),
            ])
          ).slice(-5);
          publishProposal(proposalsDir, cid, {
            kind: 'plan', source: 'hook', reason: planReason, diffHash: planHash,
            changedFiles: conv.touchedAbsFiles.length, planFiles: planList, worktreeRoot: gitRoot,
            conv, quota, quotaPolicy: qp, now,
          });
          suggestedPlanHash = planHash;
        }
      }
      fs.mkdirSync(pluginDataDir, { recursive: true });
      fs.appendFileSync(
        touchLogFile,
        `${JSON.stringify({ abs: absPath, isPlan, hasCodeEdit: !isPlan, planHash, planReason, suggestedPlanHash })}\n`,
        'utf8'
      );
      return null;
    }
    return null;
  }
  if (event === 'Stop') {
    if (!opusReviewEnabled) return null;
    if (payload.terminationReason !== 'NO_TOOL_CALL' || payload.continuationActive === true) {
      if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    let justPausedLanding = false;
    let justPausedPlan = false;
    if (conv.blockingLandingHash) {
      conv.acknowledgedLandingHash = conv.blockingLandingHash;
      conv.blockingLandingHash = '';
      justPausedLanding = true;
    }
    if (conv.blockingPlanHash) {
      conv.acknowledgedPlanHash = conv.blockingPlanHash;
      conv.blockingPlanHash = '';
      if (prefs.opusGateMode === 'semi') {
        conv.lastSuggestedPlanHash = conv.acknowledgedPlanHash;
      }
      justPausedPlan = true;
    }
    if (conv.pendingPlanHash) {
      conv.acknowledgedPlanHash = conv.pendingPlanHash;
    }

    const effectiveGitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
    const git = opts.gitSummary || inspectGitSummary(effectiveGitRoot, { includeBranchDiff: true });
    if (!git.gitRoot && effectiveGitRoot) git.gitRoot = effectiveGitRoot;

    const attr = computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) });
    const riskHash = attr.highRiskRel.length ? sha1Short(attr.highRiskRel.slice().sort().join('\n')) : '';

    if (justPausedLanding || justPausedPlan) {
      if (justPausedLanding) {
        if (riskHash) conv.lastSuggestedRiskHash = riskHash;
        conv.lastSuggestedStopFiles = Math.max(conv.lastSuggestedStopFiles, attr.stopFiles);
        conv.lastSuggestedStopLines = Math.max(conv.lastSuggestedStopLines, attr.stopLines);
      }
      persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    const discussMarker = prefs.opusGateCheckpoints.plan ? detectDiscussPendingMarker(stateDir, cid, conv) : null;
    if (discussMarker && !conv.pendingPlanHash) {
      conv.pendingPlanHash = discussMarker.hash;
      conv.pendingPlanReason = discussMarker.reason;
    }

    const planPending = Boolean(conv.pendingPlanHash);
    const existingSemiPlan =
      prefs.opusGateMode === 'semi' ? readJsonSafe(getProposalPath(proposalsDir, cid), null) : null;
    const planEligible =
      prefs.opusGateCheckpoints.plan &&
      planPending &&
      ((prefs.opusGateMode === 'auto' && conv.lastAuditedPlanHash !== conv.pendingPlanHash) ||
        (prefs.opusGateMode === 'semi' &&
          conv.lastSuggestedPlanHash !== conv.pendingPlanHash &&
          existingSemiPlan?.diffHash !== conv.pendingPlanHash));

    const riskNotSeen =
      prefs.opusGateMode === 'auto'
        ? conv.lastAuditedRiskHash !== riskHash
        : conv.lastSuggestedRiskHash !== riskHash;
    const riskEligible =
      prefs.opusGateCheckpoints.risk && attr.stopFiles > 0 && attr.highRiskRel.length > 0 && riskNotSeen;

    // Mechanical line-count stop trigger retired; use semantic plan/DISCUSS_PENDING, high-risk, or >=3 error loop triggers.
    const stopEligible = false;

    syncTranscriptEscalation(ctx);
    const rung2Debug = prefs.opusGateCheckpoints.debug ? getActiveRung2Escalation(conv) : null;
    const curStopProp = rung2Debug ? readJsonSafe(getProposalPath(proposalsDir, cid), null) : null;
    const debugNotDismissed = Boolean(rung2Debug && !(curStopProp?.dismissed === true && curStopProp?.dismissedDiffHash === rung2Debug.rung2DiffHash));
    let kind = '';
    let reason = '';
    if (debugNotDismissed) {
      kind = 'debug';
      reason = `Repeated command failures (${rung2Debug.count}x: ${String(rung2Debug.sigLabel || '').slice(0, 80)})`;
    } else if (planEligible) {
      kind = 'plan';
      reason = conv.pendingPlanReason || 'Plan artifact ready for review';
    } else if (riskEligible) {
      kind = 'risk';
      reason = `High-risk file changes (${attr.highRiskRel.slice(0, 3).join(', ')})`;
    } else if (stopEligible) {
      kind = 'stop';
      reason = `Substantial workspace diff (${attr.stopFiles} files, ${attr.stopLines} lines)`;
    }

    if (!kind) {
      dismissProposalIfActive(proposalsDir, cid, (p) => {
        if (p.source !== 'hook') return false;
        if (p.kind === 'risk' || p.kind === 'stop') return true;
        if (p.kind === 'debug') return !rung2Debug;
        if (p.kind === 'plan') return !hadLog;
        return false;
      });
      if (hadLog || conv.pendingPlanHash) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      return null;
    }

    const quotaPolicy = evaluateQuotaPolicy(prefs, quota, { currentModelName: payload.modelName });
    const canAutoContinue =
      prefs.opusGateMode === 'auto' &&
      quotaPolicy.healthy &&
      conv.autoCalls < prefs.opusGateMaxAutoPerSession;

    const planDisplayList = conv.planFiles
      .map((p) => sanitizePathDisplay(normalizeRelPath(p, effectiveGitRoot) || p))
      .filter(Boolean)
      .slice(-5);

    if (canAutoContinue) {
      conv.autoCalls += 1;
      if (kind === 'plan') {
        conv.lastAuditedPlanHash = conv.pendingPlanHash;
        conv.pendingPlanHash = '';
        conv.pendingPlanReason = '';
      } else {
        if (riskHash) conv.lastAuditedRiskHash = riskHash;
        conv.lastAuditedStopFiles = Math.max(conv.lastAuditedStopFiles, attr.stopFiles);
        conv.lastAuditedStopLines = Math.max(conv.lastAuditedStopLines, attr.stopLines);
      }
      persistConvState(convFile, conv, touchLogFile, pluginDataDir);
      removeProposalFile(proposalsDir, cid);

      const safeReason = sanitizePromptText(reason, 200);
      const wtNote = effectiveGitRoot ? ` Worktree: ${sanitizePathDisplay(effectiveGitRoot)}.` : '';
      const planNote = kind === 'plan' && planDisplayList.length ? ` Plan artifacts: ${planDisplayList.join(', ')}.` : '';
      const riskNote =
        kind !== 'plan' && attr.highRiskRel.length ? ` High-risk files: ${attr.highRiskRel.slice(0, 5).join(', ')}.` : '';
      const forkNote =
        kind === 'debug' ? ' You may use fork: "coordinator" if warm error context is needed.' : ' Omit fork to keep context compact.';
      const focusClause =
        ` Focus on what real observation would falsify the riskiest assumption, silent outside-diff host/data failures, and any live observation artifacts (not just diff + unit-test counts).`;
      const dispatchText =
        quotaPolicy.reviewerModel === 'codex'
          ? `Invoke the read-only \`codex_review\` MCP tool from \`maga-codex\` (not \`swarm\`) and report Verdict (APPROVE/REVISE/HOLD) and P0/P1/P2 findings.${focusClause} If \`codex_review\` fails (missing binary, relay allowlist block, timeout, or schema error), treat the gate as NOT passed (fail-closed — never silently approve; rerun or invoke \`review-opus\` manually).`
          : `Load the \`opus-gate\` skill and invoke \`swarm\` with one read-only ${quotaPolicy.label} worker \`${quotaPolicy.workerName}\` (\`model: "${quotaPolicy.recommendedModelId}"\`).${forkNote} ` +
            `Instruct it to post \`@coordinator [done]\` with Verdict (APPROVE/REVISE/HOLD) and P0/P1/P2 findings.${focusClause}`;
      return {
        decision: 'continue',
        reason: `[MAGA Review Gate · ${kind}] ${safeReason}.${wtNote}${planNote}${riskNote} ${dispatchText}`,
      };
    }

    const landingHash = attr.stopFiles > 0 ? computeAttributionHash(attr) : '';
    const diffHash = kind === 'plan' ? conv.pendingPlanHash : kind === 'debug' ? (rung2Debug?.rung2DiffHash || '') : landingHash || riskHash || git.diffHash || '';
    publishProposal(proposalsDir, cid, {
      kind, source: 'hook', reason, diffHash,
      changedFiles: attr.stopFiles, changedLines: attr.stopLines,
      highRiskFiles: attr.highRiskRel, planFiles: kind === 'plan' ? planDisplayList : [],
      worktreeRoot: effectiveGitRoot,
      ...(kind === 'debug' && rung2Debug ? { escalationRung: 2, recommendBoost: true, errorSig: rung2Debug.sigLabel, errorSigCount: rung2Debug.count } : {}),
      conv, quota, quotaPolicy, now,
    });

    if (kind === 'plan') {
      conv.lastSuggestedPlanHash = conv.pendingPlanHash;
    } else {
      if (riskHash) conv.lastSuggestedRiskHash = riskHash;
      conv.lastSuggestedStopFiles = Math.max(conv.lastSuggestedStopFiles, attr.stopFiles);
      conv.lastSuggestedStopLines = Math.max(conv.lastSuggestedStopLines, attr.stopLines);
      if (landingHash) conv.acknowledgedLandingHash = landingHash;
    }
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return null;
  }

  return null;
}
