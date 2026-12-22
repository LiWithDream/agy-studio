import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { computeReviewCommitSnapshot, computeWorktreeTreeSha, resolveGitCommonDir } from './core.gen.mjs';
import { findGitRootSync, inspectGitSummary, normalizeRelPath, pruneDirFiles, realpathSafe, resolveEffectiveGateMode, resolveEffectiveGitRoot, sanitizePathDisplay, sanitizePromptText, sha1Short } from './git-landing.mjs';
import { evaluateQuotaPolicy, isCodexDeadlock, isSelfOrHigherModel, loadPrefs, resolvePaths, resolveQuotaSnapshot } from './quota-probe.mjs';
import { applyAuditBaselineSnapshot, computeAttribution, detectCodexAuthoredOverlap, persistConvState, recordNonOpusRevise, removeProposalFile } from './proposal-builder.mjs';
import { getSafeCid, loadConvState } from './conversation-state.mjs';

const VALID_KINDS = new Set([
  'plan', 'risk', 'debug', 'stop', 'review', 'brainstorm', 'architect', 'ui-review', 'diff', 'release',
  'code_audit',
]);
const PLAN_LIKE_KINDS = new Set(['plan', 'brainstorm', 'architect']);

function isCheckpointKindEnabled(prefs, kind) {
  if (kind === 'review') return prefs.opusGateCheckpoints.stop !== false;
  if (kind === 'brainstorm' || kind === 'architect' || kind === 'ui-review') {
    return prefs.opusGateCheckpoints.plan !== false;
  }
  if (kind === 'diff' || kind === 'release' || kind === 'code_audit') return prefs.opusGateCheckpoints.risk !== false;
  return prefs.opusGateCheckpoints[kind] !== false;
}

/**
 * Evaluate a model-initiated semantic checkpoint request before calling `swarm`.
 * Enforces user mode (`off`/`on`), checkpoint switches & per-session auto cap.
 */
export function evaluatePreflight(params, opts, isChildConversation) {
  const rawKind = String(params?.kind || '').trim().toLowerCase();
  const kind = VALID_KINDS.has(rawKind) ? rawKind : 'review';

  const { stateDir, conversationsDir, prefsFile, quotaFile, pluginDataDir } = resolvePaths(opts);
  const basePrefs = loadPrefs(prefsFile);
  if (basePrefs.opusGateMode === 'off') return { action: 'skip', reason: 'mode_off', mode: 'off' };
  const effectiveCwd = params?.cwd || opts?.cwd || '';
  const effectiveGate = resolveEffectiveGateMode(basePrefs, effectiveCwd, stateDir);
  if (effectiveGate.mode === 'off') {
    return {
      action: 'skip',
      reason: effectiveGate.source === 'project' ? 'project_mode_off' : 'mode_off',
      mode: 'off',
    };
  }
  const prefs =
    effectiveGate.mode !== basePrefs.opusGateMode ? { ...basePrefs, opusGateMode: effectiveGate.mode } : basePrefs;

  const fullFileList = (Array.isArray(params?.files) ? params.files : String(params?.files || '').split(','))
    .map((s) => sanitizePathDisplay(s))
    .filter(Boolean);
  const cid = getSafeCid(params?.cid);
  const { convFile, touchLogFile, conv, hadLog } = loadConvState(pluginDataDir, cid);
  const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const preGitRoot = effectiveCwd ? (findGitRootSync(effectiveCwd) || effectiveCwd) : '';
  const codexOverlap =
    prefs.opusGateModel === 'split' && fullFileList.length > 0 && preGitRoot
      ? detectCodexAuthoredOverlap({ stateDir, gitRoot: preGitRoot, changedRelPaths: fullFileList, now })
      : { matched: false, matchedFiles: [], jobIds: [] };
  const quota = resolveQuotaSnapshot(quotaFile);
  const quotaPolicy = evaluateQuotaPolicy(prefs, quota, {
    kind, changedRelPaths: fullFileList, auditSubtype: params?.auditSubtype,
    overrideModel: prefs.opusGateModel === 'split' && isCodexDeadlock(conv) ? 'opus' : params?.overrideModel,
    currentModelName: params?.model, codexAuthored: codexOverlap.matched,
    codexAuthoredFiles: codexOverlap.matchedFiles,
  });

  if (isSelfOrHigherModel(quotaPolicy.reviewerModel, params?.model)) {
    return { action: 'skip', reason: 'already_self_or_higher', reviewerModel: quotaPolicy.reviewerModel };
  }

  const effectiveKind = quotaPolicy.effectiveKind || kind;
  if (!isCheckpointKindEnabled(prefs, kind)) {
    return { action: 'skip', reason: 'checkpoint_disabled', kind, mode: prefs.opusGateMode };
  }

  if (cid && isChildConversation(cid, params, { conversationsDir })) {
    return { action: 'skip', reason: 'subagent_conversation', kind, mode: prefs.opusGateMode };
  }

  const fileList = fullFileList.slice(0, 10);
  const reasonText = sanitizePromptText(params?.reason || '', 220) || `Semantic ${effectiveKind} checkpoint`;
  // A deadlock can change the reviewer without changing the files or the reason.
  const reviewerScope = prefs.opusGateModel === 'split' ? `${quotaPolicy.reviewerModel}|` : '';
  const semanticHash = sha1Short(`${reviewerScope}${effectiveKind}|${reasonText}|${fileList.join(',')}`);
  const recommendedModelId = quotaPolicy.recommendedModelId;
  const preflightBase = () => ({
    kind: effectiveKind,
    configuredModel: quotaPolicy.configuredModel || prefs.opusGateModel,
    reviewerModel: quotaPolicy.reviewerModel,
    effectiveModel: quotaPolicy.effectiveModel || quotaPolicy.reviewerModel,
    workerName: quotaPolicy.workerName, quotaPool: quotaPolicy.quotaPool, recommendedTier: 'high',
    recommendedModelId,
    dispatchTool: quotaPolicy.dispatchTool || (quotaPolicy.reviewerModel === 'codex' ? 'codex_review' : 'swarm'),
    dispatchGuidance:
      quotaPolicy.reviewerModel === 'codex'
        ? 'Invoke the read-only codex_review MCP tool from maga-codex (do NOT call swarm).'
        : 'Pass explicit model on swarm add and read the reviewer reply via read_board before --clear --verdict APPROVE.',
    useFallback: false, downgradedTo: null, fallbackAvailable: false, fallbackModel: null,
    fallbackModelId: '', pool5hPct: quotaPolicy.pool5hPct, poolWeeklyPct: quotaPolicy.poolWeeklyPct,
    claude5hPct: quota.claude5hPct, claudeWeeklyPct: quota.claudeWeeklyPct, gemini5hPct: quota.gemini5hPct,
    geminiWeeklyPct: quota.geminiWeeklyPct, codex5hPct: quota.codex5hPct ?? quota.codexFiveHourPct ?? null,
    codexWeeklyPct: quota.codexWeeklyPct ?? null,
    ...(quotaPolicy.reason ? { quotaReason: quotaPolicy.reason } : {}),
    ...(quotaPolicy.authorOverride ? { authorOverride: quotaPolicy.authorOverride } : {}),
    ...(quotaPolicy.codexAuthored === true || quotaPolicy.authorOverride === 'codex_authored'
      ? { codexAuthored: true, codexAuthoredFiles: quotaPolicy.codexAuthoredFiles || [] }
      : {}),
  });

  const explicit = params.explicitlyRequested === true || params.explicit === true || params.userRequested === true;
  const skip = (reason) => {
    if (hadLog) persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return { action: 'skip', reason, mode: 'on', kind: effectiveKind };
  };
  if (PLAN_LIKE_KINDS.has(effectiveKind) && !explicit) return skip('explicit_request_required');
  if (conv.lastAutoSemanticHash === semanticHash) return skip('already_audited');
  if (conv.autoCalls >= prefs.opusGateMaxAutoPerSession) return skip('auto_cap_reached');
  conv.autoCalls += 1;
  conv.lastAutoSemanticHash = semanticHash;
  persistConvState(convFile, conv, touchLogFile, pluginDataDir);
  return {
    action: 'run_swarm', mode: 'on', ...preflightBase(), quotaBlocked: Boolean(quotaPolicy.quotaBlocked),
    fallbackFrom: '', fallbackReason: '', autoCallsUsed: conv.autoCalls, autoCallsMax: prefs.opusGateMaxAutoPerSession,
  };
}

export function classifyReviewWorkerFamily(rawName = '', rawModel = '') {
  const name = String(rawName || '').trim().toLowerCase();
  if (/^(?:review[-_])?carbon(?:[-_][a-z0-9_-]+)?$/i.test(name)) return 'carbon';
  if (/^(?:review[-_])?opus(?:[-_][a-z0-9_-]+)?$/i.test(name)) return 'opus';
  if (/^(?:codex|codex[-_]review)$/i.test(name)) return 'codex';
  const model = String(rawModel || '').trim().toLowerCase();
  if (model.includes('carbon')) return 'carbon';
  if (model.includes('opus')) return 'opus';
  return '';
}

const APPROVAL_RECEIPTS_FILENAME = 'review-approvals.jsonl';
const CLEAN_BASE_CANDIDATES = Object.freeze(['origin/dev', 'dev', 'origin/main', 'main']);

function runGateGit(gitRoot, args) {
  try {
    return String(
      execFileSync('git', ['-C', gitRoot, ...args], {
        encoding: 'utf8', timeout: 4000, maxBuffer: 2 * 1024 * 1024,
        windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        stdio: ['ignore', 'pipe', 'ignore'],
      }) || ''
    );
  } catch {
    return null;
  }
}

function resolveAttributedCleanBase(gitRoot, touchedAbsFiles) {
  if (!gitRoot || !Array.isArray(touchedAbsFiles) || touchedAbsFiles.length === 0) return '';
  const headSha = (runGateGit(gitRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']) || '').trim();
  if (!headSha) return '';
  const touchedRelSet = new Set();
  for (const abs of touchedAbsFiles) {
    const rel = normalizeRelPath(realpathSafe(abs), gitRoot);
    if (rel) touchedRelSet.add(rel.replace(/\\/g, '/'));
  }
  if (touchedRelSet.size === 0) return '';

  let bestBase = '';
  let bestCount = Infinity;
  for (const ref of CLEAN_BASE_CANDIDATES) {
    const mb = (runGateGit(gitRoot, ['merge-base', ref, headSha]) || '').trim();
    if (!mb || mb === headSha) continue;
    const countRaw = (runGateGit(gitRoot, ['rev-list', '--count', `${mb}..${headSha}`]) || '').trim();
    const count = parseInt(countRaw, 10);
    if (Number.isFinite(count) && count > 0 && count < bestCount) {
      bestCount = count;
      bestBase = mb;
    }
  }
  if (!bestBase) return '';

  const diffFilesOut = runGateGit(gitRoot, ['diff', '--no-renames', '--name-only', '-z', `${bestBase}..${headSha}`]);
  if (!diffFilesOut) return '';
  const changed = diffFilesOut.split('\0').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
  if (changed.length === 0) return '';
  return changed.every((rel) => touchedRelSet.has(rel)) ? bestBase : '';
}

function appendGateApprovalReceipt(pluginDataDir, entry) {
  if (!pluginDataDir) return false;
  const receiptPath = path.join(pluginDataDir, APPROVAL_RECEIPTS_FILENAME);
  try {
    fs.mkdirSync(pluginDataDir, { recursive: true });
    const existed = fs.existsSync(receiptPath);
    fs.appendFileSync(receiptPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (!existed && process.platform !== 'win32') {
      try { fs.chmodSync(receiptPath, 0o600); } catch {}
    }
    return true;
  } catch {
    return false;
  }
}

function isStaleSeqRoundId(rawId, currentSeq) {
  const m = String(rawId || '').trim().match(/^swarm-seq:(\d+)$/);
  return Boolean(m && Number(m[1]) !== Number(currentSeq));
}

function appendConsumedRounds(conv, ids) {
  const consumed = Array.isArray(conv.consumedReviewRoundIds) ? conv.consumedReviewRoundIds.slice() : [];
  for (const id of ids) {
    const clean = String(id || '').trim();
    if (clean && !consumed.includes(clean)) consumed.push(clean);
  }
  conv.consumedReviewRoundIds = consumed.slice(-32);
}

export function clearGateState(params = {}, opts = {}) {
  const cid = getSafeCid(params?.cid);
  if (!cid) return { ok: false, error: 'invalid_cid' };

  const { proposalsDir, pluginDataDir } = resolvePaths(opts);
  const { convFile, touchLogFile, conv } = loadConvState(pluginDataDir, cid);
  const explicitFamily = classifyReviewWorkerFamily(params?.reviewer);
  const activeFamily = classifyReviewWorkerFamily(conv.activeReviewWorker);
  const fallbackFamily = !explicitFamily && !activeFamily && conv.lastReviewerModel === 'carbon' ? 'carbon' : '';
  const reviewerFamily = explicitFamily || activeFamily || fallbackFamily;
  const activeSnap =
    conv.activeReviewSnapshot && typeof conv.activeReviewSnapshot === 'object' ? conv.activeReviewSnapshot : null;
  const activeSeq = Number(conv.activeSwarmReviewSeq) || 0;
  const seqRoundId = activeSeq > 0 ? `swarm-seq:${activeSeq}` : '';
  const explicitRoundId = String(params?.reviewRoundId || '').trim();
  const consumedRounds = Array.isArray(conv.consumedReviewRoundIds) ? conv.consumedReviewRoundIds : [];

  const effectiveGitRoot = findGitRootSync(params?.dir || '') || resolveEffectiveGitRoot(conv.touchedAbsFiles, '');
  const rawVerdict = String(params?.verdict || '').trim().toUpperCase();
  const isApproving = rawVerdict === 'APPROVE';
  const effectiveVerdict = isApproving ? 'HOLD' : rawVerdict || 'HOLD';
  const hold = { ok: true, cid, worktreeRoot: effectiveGitRoot, verdict: 'HOLD', outcome: 'held', baselineAdvanced: false, clearedProposal: false };
  if (!rawVerdict) return hold;
  const isActiveSwarm = Boolean(activeFamily && (activeFamily === 'carbon' || activeFamily === 'opus'));

  // Validate active reviewer match, explicit consumed/stale round IDs, and post-drift retries BEFORE any state mutation.
  if (isActiveSwarm && explicitFamily && explicitFamily !== activeFamily) {
    return {
      ok: false, error: 'reviewer_mismatch', cid, worktreeRoot: effectiveGitRoot || '',
      verdict: effectiveVerdict, outcome: 'rejected_reviewer_mismatch', baselineAdvanced: false,
    };
  }
  if (explicitRoundId && (consumedRounds.includes(explicitRoundId) || isStaleSeqRoundId(explicitRoundId, activeSeq))) {
    return {
      ok: false, error: 'stale_review_round', cid, worktreeRoot: effectiveGitRoot || '',
      verdict: effectiveVerdict, outcome: 'rejected_stale_round', baselineAdvanced: false,
    };
  }
  if (isApproving && !isActiveSwarm && activeSeq > 0 && Number(conv.lastDriftedSwarmSeq) === activeSeq) {
    return {
      ok: false, error: 'stale_review_round', cid, worktreeRoot: effectiveGitRoot || '',
      verdict: effectiveVerdict, outcome: 'rejected_stale_round', baselineAdvanced: false,
    };
  }

  if (!isApproving) {
    if (explicitFamily || activeFamily) conv.lastReviewerModel = explicitFamily || activeFamily;
    conv.activeReviewWorker = '';
    conv.activeReviewSnapshot = null;
    conv.activeBoardSeq = Math.max(conv.activeBoardSeq || 0, conv.observedSwarmVerdict?.seq || 0);
    conv.observedSwarmVerdict = null;
    if (rawVerdict === 'ALIGN') {
      conv.lastAnalysisVerdict = 'ALIGN';
      if (conv.pendingPlanHash) conv.lastAlignedPlanHash = conv.pendingPlanHash;
    }
    let outcome = rawVerdict === 'ALIGN' ? 'aligned' : rawVerdict === 'HOLD' ? 'held' : 'needs_revision';
    const shouldCountRevise =
      rawVerdict === 'REVISE' &&
      (reviewerFamily === 'carbon' || (reviewerFamily === 'codex' && explicitFamily === 'codex'));
    if (shouldCountRevise) {
      const roundId = explicitRoundId || seqRoundId;
      const consumedCodex = Array.isArray(conv.consumedCodexReceiptIds) ? conv.consumedCodexReceiptIds : [];
      const duplicateById = Boolean(
        roundId && (consumedRounds.includes(roundId) || (reviewerFamily === 'codex' && consumedCodex.includes(roundId)))
      );
      const duplicateBareFallback = Boolean(!roundId && !explicitFamily && !activeFamily && conv.lastReviewOutcome === 'needs_revision');
      if (!duplicateById && !duplicateBareFallback) {
        appendConsumedRounds(conv, [explicitRoundId, activeFamily ? seqRoundId : '']);
        if (recordNonOpusRevise(conv, effectiveGitRoot)) outcome = 'escalate_opus';
      } else {
        if (activeFamily && seqRoundId) appendConsumedRounds(conv, [seqRoundId]);
        if (conv.codexEscalationRequired) outcome = 'escalate_opus';
      }
    } else {
      appendConsumedRounds(conv, [explicitRoundId, activeFamily ? seqRoundId : '']);
    }
    removeProposalFile(proposalsDir, cid);
    conv.lastVerdict = rawVerdict;
    conv.lastReviewOutcome = outcome;
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    pruneDirFiles(proposalsDir);
    return {
      ok: true, cid, clearedProposal: true, worktreeRoot: effectiveGitRoot || '', verdict: rawVerdict, outcome,
      ...(outcome === 'escalate_opus' ? { escalate: 'review-opus', consecutiveRevises: conv.consecutiveCodexRevises } : {}),
      baselineAdvanced: false,
    };
  }

  const verdict = 'APPROVE';
  const approveRoundId = explicitRoundId || seqRoundId;
  const receipt = conv.observedSwarmVerdict;
  if (!isActiveSwarm || !seqRoundId || consumedRounds.includes(seqRoundId) ||
      receipt?.worker !== conv.activeReviewWorker || receipt.roundSeq !== activeSeq ||
      receipt.verdict !== 'APPROVE' || !(receipt.seq > Number(conv.activeBoardSeq || 0))) {
    return { ...hold, reason: 'unobserved_swarm_approve' };
  }

  conv.activeBoardSeq = receipt.seq;
  const liveTree = effectiveGitRoot && computeWorktreeTreeSha(effectiveGitRoot);
  const liveCommon = effectiveGitRoot && resolveGitCommonDir(effectiveGitRoot);
  conv.observedSwarmVerdict = null;
  if (!liveTree || !liveCommon || activeSnap?.seq !== activeSeq ||
      liveTree !== activeSnap.tree_sha || liveCommon !== activeSnap.repo_common_dir) {
    conv.lastReviewerModel = activeFamily;
    conv.activeReviewWorker = '';
    conv.activeReviewSnapshot = null;
    conv.lastDriftedSwarmSeq = activeSeq;
    appendConsumedRounds(conv, [explicitRoundId, seqRoundId]);
    conv.lastVerdict = 'HOLD';
    conv.lastReviewOutcome = 'held';
    persistConvState(convFile, conv, touchLogFile, pluginDataDir);
    return { ...hold, worktreeRoot: effectiveGitRoot, drifted: true };
  }

  if (explicitFamily || activeFamily) conv.lastReviewerModel = explicitFamily || activeFamily;
  conv.activeReviewWorker = '';
  conv.activeReviewSnapshot = null;
  if (isActiveSwarm) appendConsumedRounds(conv, [approveRoundId, seqRoundId]);
  conv.lastVerdict = verdict;
  conv.lastReviewOutcome = 'approved';

  const git =
    opts.gitSummary || (effectiveGitRoot ? inspectGitSummary(effectiveGitRoot, { includeBranchDiff: true }) : null);
  let attr = null;
  if (git) {
    if (!git.gitRoot && effectiveGitRoot) git.gitRoot = effectiveGitRoot;
    attr = computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) });
  }
  applyAuditBaselineSnapshot(conv, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, effectiveGitRoot, git, attr);
  pruneDirFiles(proposalsDir);

  let approvalReceiptRecorded = false;
  if (effectiveGitRoot) {
    try {
      const explicitBase = String(params?.diffBase || '').trim();
      let effectiveBase = explicitBase;
      if (!effectiveBase) {
        const statusOut = runGateGit(effectiveGitRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
        if (statusOut && statusOut.length > 0) {
          effectiveBase = 'HEAD';
        } else if (statusOut === '') {
          effectiveBase = resolveAttributedCleanBase(effectiveGitRoot, conv.touchedAbsFiles);
        }
      }
      if (effectiveBase) {
        const parsedFiles = (Array.isArray(params?.files) ? params.files : String(params?.files || '').split(','))
          .map((s) => String(s || '').trim())
          .filter(Boolean);
        const snap = computeReviewCommitSnapshot(effectiveGitRoot, { diffBase: effectiveBase, files: parsedFiles });
        const matchesDispatch =
          snap.tree_sha === activeSnap.tree_sha && snap.repo_common_dir === activeSnap.repo_common_dir;
        if (matchesDispatch && snap.tree_sha && snap.reviewed_base_sha && snap.reviewed_patch_id) {
          const tsNow = Number(opts?.now) > 0 ? Number(opts.now) : Date.now();
          approvalReceiptRecorded = appendGateApprovalReceipt(pluginDataDir, {
            job_id: approveRoundId || `gate-${cid}-${tsNow}`,
            reviewer: activeFamily,
            mode: 'code_review',
            verdict: 'APPROVE',
            blocking_count: 0,
            canonical_cwd: effectiveGitRoot,
            ...snap,
            ts: tsNow,
          });
        }
      }
    } catch {}
  }

  return {
    ok: true, cid, clearedProposal: true, worktreeRoot: effectiveGitRoot || '', verdict, outcome: 'approved',
    baselineAdvanced: true,
    ...(approvalReceiptRecorded ? { approvalReceiptRecorded: true } : {}),
  };
}
