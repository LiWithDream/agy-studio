/**
 * Per-Conversation Proposal Lifecycle, Strict Worktree Attribution & Audit Baseline
 * Helpers for `maga-opus-gate`.
 * Standalone hook helper (Node built-ins + `./{git-landing,escalation,quota-probe}.mjs` only).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  isHighRiskPath,
  loadReviewGateConfig,
  findGitRootSync,
  getGitCommonDirNoSpawn,
  normFsPathKey,
  normalizeRelPath,
  pruneDirFiles,
  readJsonSafe,
  realpathSafe,
  sanitizePathDisplay,
  sanitizePromptText,
  sha1Short,
} from './git-landing.mjs';
import { clearEscalationState } from './escalation.mjs';
import { writeAtomicJson } from './quota-probe.mjs';

function clearTouchLog(touchLogFile) {
  if (!touchLogFile) return;
  try {
    fs.rmSync(touchLogFile, { force: true });
  } catch {}
}

export function getProposalPath(proposalsDir, cid) {
  return path.join(proposalsDir, `${path.basename(cid)}.json`);
}

export function writeProposalFile(proposalsDir, cid, proposalObj, pruneOpts = {}) {
  if (!cid || !proposalsDir) return;
  writeAtomicJson(getProposalPath(proposalsDir, cid), proposalObj);
  pruneDirFiles(proposalsDir, pruneOpts);
}

export function removeProposalFile(proposalsDir, cid) {
  if (!cid || !proposalsDir) return;
  try {
    fs.rmSync(getProposalPath(proposalsDir, cid), { force: true });
  } catch {}
}

export function publishProposal(proposalsDir, cid, opts) {
  writeProposalFile(proposalsDir, cid, buildProposalRecord(opts));
}

export function dismissProposalIfActive(proposalsDir, cid, predicate) {
  if (!cid || !proposalsDir) return false;
  const cur = readJsonSafe(getProposalPath(proposalsDir, cid), null);
  if (!cur || cur.dismissed === true) return false;
  if (typeof predicate === 'function' && !predicate(cur)) return false;
  writeProposalFile(proposalsDir, cid, {
    ...cur,
    dismissed: true,
    dismissedDiffHash: cur.diffHash || cur.dismissedDiffHash || '',
  });
  return true;
}

export function persistConvState(convFile, conv, touchLogFile, pluginDataDir, pruneOpts = {}) {
  if (!convFile) return;
  writeAtomicJson(convFile, conv);
  clearTouchLog(touchLogFile);
  pruneDirFiles(pluginDataDir, pruneOpts);
}

export function computeAttributionHash(attr) {
  return sha1Short(
    JSON.stringify({
      files: Array.isArray(attr?.attributedRel) ? attr.attributedRel.slice().sort() : [],
      lines: Number(attr?.stopLines || 0),
      risk: Array.isArray(attr?.highRiskRel) ? attr.highRiskRel.slice().sort() : [],
    })
  );
}

export function computeAttribution(conv, git, { injectedSummary = false } = {}) {
  const root = git.gitRoot || '';
  const repoPolicy = loadReviewGateConfig(root);
  if (Array.isArray(git.changedAbsFiles)) {
    const gitMap = new Map(
      git.changedAbsFiles.map((p) => {
        const r = realpathSafe(p);
        return [normFsPathKey(r), r];
      })
    );
    const gitCommonDir = normFsPathKey(root ? getGitCommonDirNoSpawn(root) : '');
    const changedRelMap = new Map();
    for (const abs of git.changedAbsFiles) {
      const rAbs = realpathSafe(abs);
      const rawRel =
        (git.changedRelByAbs && (git.changedRelByAbs[abs] || git.changedRelByAbs[rAbs])) ||
        normalizeRelPath(rAbs, root);
      if (rawRel) changedRelMap.set(rawRel.split(path.sep).join('/'), rAbs);
    }

    const attributedAbs = [];
    const attributedRel = [];
    const highRiskRel = [];
    const seenRel = new Set();
    let stopLines = 0;

    for (const rawAbs of conv.touchedAbsFiles) {
      const abs = realpathSafe(rawAbs);
      let matchedAbs = gitMap.get(normFsPathKey(abs)) || '';
      let rel = '';
      if (matchedAbs) {
        rel = sanitizePathDisplay(
          (git.changedRelByAbs && (git.changedRelByAbs[rawAbs] || git.changedRelByAbs[matchedAbs])) ||
            normalizeRelPath(matchedAbs, root) ||
            matchedAbs
        );
      } else {
        const touchedRoot = findGitRootSync(abs) || root;
        const touchedRel = normalizeRelPath(abs, touchedRoot);
        if (touchedRel && changedRelMap.has(touchedRel)) {
          const touchedCommon = normFsPathKey(getGitCommonDirNoSpawn(touchedRoot));
          if (!gitCommonDir || !touchedCommon || gitCommonDir === touchedCommon) {
            matchedAbs = changedRelMap.get(touchedRel);
            rel = sanitizePathDisplay(touchedRel);
          }
        }
      }
      if (!matchedAbs) continue;
      if (rel && seenRel.has(rel)) continue;
      if (rel) seenRel.add(rel);
      attributedAbs.push(matchedAbs);
      attributedRel.push(rel);
      stopLines += Number(git.perFileLines?.[matchedAbs] || git.perFileLines?.[abs] || 0);
      if (isHighRiskPath(rel, repoPolicy) && !highRiskRel.includes(rel)) {
        highRiskRel.push(rel);
      }
    }
    return {
      stopFiles: attributedAbs.length,
      stopLines,
      highRiskRel,
      attributedRel,
    };
  }

  // Legacy injected unit-test summary fallback without changedAbsFiles:
  // still enforce strict conversation attribution (0 touched files -> never fires risk/stop).
  if (!injectedSummary || conv.touchedAbsFiles.length === 0) {
    return { stopFiles: 0, stopLines: 0, highRiskRel: [], attributedRel: [] };
  }
  const touchedRel = conv.touchedAbsFiles.map((abs) =>
    sanitizePathDisplay(normalizeRelPath(abs, root) || path.basename(abs))
  );
  const gitHigh = Array.isArray(git.gitHighRisk) ? git.gitHighRisk.map((p) => sanitizePathDisplay(p)) : [];
  const highRiskSet = new Set([...touchedRel.filter((p) => isHighRiskPath(p, repoPolicy)), ...gitHigh]);
  return {
    stopFiles: Number(git.changedFiles || 0),
    stopLines: Number(git.changedLines || 0),
    highRiskRel: Array.from(highRiskSet).slice(0, 12),
    attributedRel: touchedRel,
  };
}

export function buildProposalRecord({
  kind,
  source = 'hook',
  reason,
  diffHash = '',
  changedFiles = 0,
  changedLines = 0,
  highRiskFiles = [],
  planFiles = [],
  worktreeRoot = '',
  escalationRung = 0,
  recommendBoost = false,
  errorSig = '',
  errorSigCount = 0,
  conv,
  quota,
  quotaPolicy,
  now,
}) {
  return {
    kind,
    source,
    reason: sanitizePromptText(reason, 220),
    diffHash,
    changedFiles,
    changedLines,
    highRiskFiles: highRiskFiles.map((f) => sanitizePathDisplay(f)).filter(Boolean),
    planFiles: planFiles.map((f) => sanitizePathDisplay(f)).filter(Boolean),
    worktreeRoot: worktreeRoot ? sanitizePathDisplay(worktreeRoot) : '',
    consecutiveErrors: conv.consecutiveErrors,
    lastErrorSig: sanitizePromptText(errorSig || conv.lastErrorSig, 160),
    ...(escalationRung > 0 ? { escalationRung, recommendBoost: Boolean(recommendBoost), errorSig: sanitizePromptText(errorSig || conv.lastErrorSig, 160), errorSigCount: Number(errorSigCount) || 0 } : {}),
    reviewerModel: quotaPolicy.reviewerModel,
    effectiveModel: quotaPolicy.effectiveModel || quotaPolicy.reviewerModel,
    recommendedModelId: quotaPolicy.recommendedModelId,
    workerName: quotaPolicy.workerName,
    quotaPool: quotaPolicy.quotaPool,
    pool5hPct: quotaPolicy.pool5hPct,
    poolWeeklyPct: quotaPolicy.poolWeeklyPct,
    recommendedTier: 'high',
    quotaBlocked: Boolean(quotaPolicy.quotaBlocked ?? !quotaPolicy.healthy),
    downgradedTo: null,
    useFallback: false,
    fallbackModel: null,
    claude5hPct: quota.claude5hPct,
    claudeWeeklyPct: quota.claudeWeeklyPct,
    gemini5hPct: quota.gemini5hPct,
    geminiWeeklyPct: quota.geminiWeeklyPct,
    ts: now,
    dismissed: false,
  };
}

export function applyAuditBaselineSnapshot(conv, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, effectiveGitRoot, git, attr) {
  removeProposalFile(proposalsDir, cid);
  if (conv.pendingPlanHash) {
    conv.lastAuditedPlanHash = conv.pendingPlanHash;
    conv.lastSuggestedPlanHash = conv.pendingPlanHash;
    conv.acknowledgedPlanHash = conv.pendingPlanHash;
    conv.pendingPlanHash = '';
    conv.pendingPlanReason = '';
  }
  conv.blockingPlanHash = '';
  conv.blockingLandingHash = '';
  conv.planGateDeniedEpoch = conv.execEpoch;
  clearEscalationState(conv);
  if (git && attr) {
    if (attr.highRiskRel.length > 0) {
      const riskHash = sha1Short(attr.highRiskRel.slice().sort().join('\n'));
      conv.lastAuditedRiskHash = riskHash;
      conv.lastSuggestedRiskHash = riskHash;
    }
    conv.lastAuditedStopFiles = Math.max(conv.lastAuditedStopFiles, attr.stopFiles);
    conv.lastAuditedStopLines = Math.max(conv.lastAuditedStopLines, attr.stopLines);
    conv.lastSuggestedStopFiles = Math.max(conv.lastSuggestedStopFiles, attr.stopFiles);
    conv.lastSuggestedStopLines = Math.max(conv.lastSuggestedStopLines, attr.stopLines);
    if (attr.stopFiles > 0) {
      conv.lastAuditedLandingHash = computeAttributionHash(attr);
    }
  }
  persistConvState(convFile, conv, touchLogFile, pluginDataDir);
}
