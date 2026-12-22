/**
 * Strict Worktree Attribution & Audit Baseline
 * Helpers for `maga-opus-gate`.
 * Standalone hook helper (Node built-ins + `./{git-landing,conversation-state,quota-probe}.mjs` only).
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  jsonRows, computeWorktreeRepoFingerprint, isHighRiskPath, loadReviewGateConfig, findGitRootSync,
  getGitCommonDirNoSpawn, normFsPathKey, normalizeRelPath, pruneDirFiles, realpathSafe,
  sanitizePathDisplay, sha1Short,
} from './git-landing.mjs';
import { readTranscriptTailUtf8 } from './conversation-state.mjs';
import { writeAtomicJson } from './quota-probe.mjs';

function clearTouchLog(touchLogFile) {
  if (!touchLogFile) return;
  try { fs.rmSync(touchLogFile, { force: true }); } catch {}
}

export function getProposalPath(proposalsDir, cid) {
  return path.join(proposalsDir, `${path.basename(cid)}.json`);
}

export function removeProposalFile(proposalsDir, cid) {
  if (!cid || !proposalsDir) return;
  try { fs.rmSync(getProposalPath(proposalsDir, cid), { force: true }); } catch {}
}

export function persistConvState(convFile, conv, touchLogFile, pluginDataDir, pruneOpts = {}) {
  if (!convFile) return;
  writeAtomicJson(convFile, conv);
  if (Array.isArray(conv?._drainedTouchLogs)) {
    for (const detached of conv._drainedTouchLogs) clearTouchLog(detached);
    conv._drainedTouchLogs = [];
  } else {
    clearTouchLog(touchLogFile);
  }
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
  const root = git.gitRoot || '', repoPolicy = loadReviewGateConfig(root);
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

    const attributedAbs = [], attributedRel = [], highRiskRel = [];
    const seenRel = new Set();
    let stopLines = 0;

    for (const rawAbs of conv.touchedAbsFiles) {
      const abs = realpathSafe(rawAbs);
      let matchedAbs = gitMap.get(normFsPathKey(abs)) || '', rel = '';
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
      if (isHighRiskPath(rel, repoPolicy) && !highRiskRel.includes(rel)) highRiskRel.push(rel);
    }
    return { stopFiles: attributedAbs.length, stopLines, highRiskRel, attributedRel };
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
    stopFiles: Number(git.changedFiles || 0), stopLines: Number(git.changedLines || 0),
    highRiskRel: Array.from(highRiskSet).slice(0, 12), attributedRel: touchedRel,
  };
}

const CODEX_RECEIPT_TTL_MS = 20 * 60 * 1000;
const CODEX_AUTHORSHIP_TTL_MS = 6 * 60 * 60 * 1000;
const CODEX_RECEIPT_TAIL_LINES = 64;
const CODEX_TELEMETRY_TAIL_LINES = 128;
const CODEX_RECEIPT_TAIL_MAX_BYTES = 128 * 1024;
const CODEX_TELEMETRY_TAIL_MAX_BYTES = 256 * 1024;
const MAX_CONSUMED_RECEIPT_IDS = 32;

export function didCodexReviewFail(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.error) return true;
  if (payload.isError === true) return true;
  const tr = payload.toolResult;
  if (tr && typeof tr === 'object') {
    if (tr.isError === true || tr.ok === false) return true;
    if (typeof tr.error === 'string' && tr.error.trim()) return true;
  }
  const candidates = [tr?.output, payload.output, tr?.content?.[0]?.text];
  for (const raw of candidates) {
    if (!raw) continue;
    if (typeof raw === 'object') {
      if (raw.ok === false || raw.isError === true || (typeof raw.error === 'string' && raw.error.trim())) return true;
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

function parseStructuredJson(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s.startsWith('{') && s.endsWith('}')) {
      try {
        const obj = JSON.parse(s);
        return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function extractCodexErrorPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const tr = payload.toolResult;
  const candidates = [tr?.output, payload.output, tr?.content?.[0]?.text, tr, payload];
  for (const raw of candidates) {
    const obj = parseStructuredJson(raw);
    if (!obj) continue;
    const err = String(obj.error || '').trim(), code = String(obj.code || '').trim();
    const escalate = String(obj.escalate || '').trim();
    if (
      err === 'codex_resume_budget_exceeded' || code === 'codex_resume_budget_exceeded' ||
      escalate === 'review-opus'
    ) {
      return obj;
    }
  }
  return null;
}

function extractCodexStructuredResult(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const tr = payload.toolResult;
  const candidates = [tr?.output, payload.output, tr?.content?.[0]?.text, tr];
  for (const raw of candidates) {
    const obj = parseStructuredJson(raw);
    if (obj && typeof obj.verdict === 'string' && obj.verdict.trim()) return obj;
  }
  return null;
}

function countBlockingFindings(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  if (obj.blocking_count !== undefined && obj.blocking_count !== null && obj.blocking_count !== '') {
    const n = Number(obj.blocking_count);
    if (Number.isFinite(n) && n > 0) return Math.ceil(n);
  }
  if (Array.isArray(obj.findings)) {
    let count = 0;
    for (const f of obj.findings) {
      const sev = String(f?.severity || '').trim().toUpperCase();
      if (sev === 'P0' || sev === 'P1') count += 1;
    }
    return count;
  }
  return 0;
}

export function recordNonOpusRevise(conv, gitRoot) {
  const rootKey = gitRoot ? normFsPathKey(realpathSafe(gitRoot)) : '';
  const changedRoot = rootKey && conv.lastCodexReviseRoot && conv.lastCodexReviseRoot !== rootKey;
  conv.consecutiveCodexRevises = changedRoot ? 1 : (Number(conv.consecutiveCodexRevises) || 0) + 1;
  conv.lastCodexReviseRoot = rootKey || conv.lastCodexReviseRoot || '';
  conv.codexEscalationRequired = conv.codexEscalationRequired === true || conv.consecutiveCodexRevises >= 2;
  return conv.codexEscalationRequired;
}

function markCodexReceiptConsumed(conv, jobId) {
  if (!conv || typeof conv !== 'object' || !jobId) return;
  if (!Array.isArray(conv.consumedCodexReceiptIds)) conv.consumedCodexReceiptIds = [];
  if (!conv.consumedCodexReceiptIds.includes(jobId)) {
    conv.consumedCodexReceiptIds = conv.consumedCodexReceiptIds.concat(jobId).slice(-MAX_CONSUMED_RECEIPT_IDS);
  }
}

function recordVerdict(conv, gitRoot, { verdict, mode, blockingCount, jobId, approved, source }) {
  const duplicate = jobId && Array.isArray(conv?.consumedCodexReceiptIds) && conv.consumedCodexReceiptIds.includes(jobId);
  if (jobId) markCodexReceiptConsumed(conv, jobId);
  if (mode === 'analysis') {
    if (conv) {
      conv.lastAnalysisVerdict = verdict;
      if (verdict === 'ALIGN' && conv.pendingPlanHash) conv.lastAlignedPlanHash = conv.pendingPlanHash;
    }
    return { outcome: verdict === 'ALIGN' ? 'aligned' : 'needs_revision', verdict, mode, blockingCount,
      ...(jobId ? { jobId } : {}), approved: false, source };
  }
  const revise = mode === 'code_review' && (verdict === 'REVISE' || (verdict === 'APPROVE' && blockingCount > 0));
  let outcome = approved ? 'approved' : verdict === 'HOLD' ? 'held' : 'needs_revision';
  if (conv && typeof conv === 'object') {
    conv.lastVerdict = verdict;
    conv.lastReviewerModel = 'codex';
    if (approved) {
      conv.consecutiveCodexRevises = 0;
      conv.lastCodexReviseRoot = '';
      conv.codexEscalationRequired = false;
    } else if (revise && !duplicate && recordNonOpusRevise(conv, gitRoot)) outcome = 'escalate_opus';
    conv.lastReviewOutcome = outcome;
  }
  const escalation = outcome === 'escalate_opus' ? { escalate: 'review-opus', consecutiveRevises: conv.consecutiveCodexRevises } : {};
  return { outcome, ...escalation, verdict, mode, blockingCount, ...(jobId ? { jobId } : {}), approved, source };
}

function readTailLines(filePath, maxLines = CODEX_RECEIPT_TAIL_LINES, maxBytes = CODEX_RECEIPT_TAIL_MAX_BYTES) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const raw = readTranscriptTailUtf8(filePath, fs, maxBytes, st);
    return raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-maxLines);
  } catch {
    return [];
  }
}

/**
 * Reconcile a Codex review completion from explicit PostToolUse `toolResult` JSON
 * or from the append-only `codex-review-receipts.jsonl` sidecar written by `maga-codex`.
 * Fail-closed: empty PostToolUse payloads, stale fingerprints, non-APPROVE verdicts,
 * and contradictory APPROVE (blocking_count > 0) NEVER approve the gate.
 */
export function evaluateCodexCompletion({ payload = null, stateDir = '', gitRoot = '', conv = null, now = Date.now(), opts = {} } = {}) {
  if (payload && didCodexReviewFail(payload)) {
    const errObj = extractCodexErrorPayload(payload);
    if (errObj) {
      if (conv && typeof conv === 'object') {
        conv.lastReviewerModel = 'codex';
        conv.lastReviewOutcome = 'escalate_opus';
        conv.codexEscalationRequired = true;
      }
      return { outcome: 'escalate_opus', escalate: 'review-opus', verdict: '', approved: false, source: 'payload' };
    }
    if (conv && typeof conv === 'object') {
      conv.lastReviewerModel = 'codex';
      conv.lastReviewOutcome = 'failed';
    }
    return { outcome: 'failed', verdict: '', approved: false, source: 'payload' };
  }

  const structured = extractCodexStructuredResult(payload);
  if (structured) {
    const verdict = structured.verdict.trim().toUpperCase();
    const rawMode = String(
      structured.mode || payload?.toolCall?.args?.mode || payload?.toolCall?.args?.Arguments?.mode || ''
    ).trim().toLowerCase();
    const mode = rawMode === 'analysis' || verdict === 'ALIGN' || verdict === 'CHALLENGE' ? 'analysis' : rawMode || 'code_review';
    const blockingCount = countBlockingFindings(structured);
    const approved = mode === 'code_review' && verdict === 'APPROVE' && blockingCount === 0;
    const jobId = String(structured.job_id || structured.jobId || '').trim();
    return recordVerdict(conv, gitRoot, { verdict, mode, blockingCount, jobId, approved, source: 'toolResult' });
  }

  const tsNow = Number(now) > 0 ? Number(now) : Date.now();
  const targetRoot = gitRoot || findGitRootSync(payload?.cwd || '') || payload?.cwd || '';
  if (!stateDir || !targetRoot) return { outcome: 'unknown', verdict: '', approved: false, source: 'none' };
  const lines = readTailLines(path.join(stateDir, 'codex-review-receipts.jsonl'));
  if (!lines.length) return { outcome: 'unknown', verdict: '', approved: false, source: 'none' };
  const canonTarget = normFsPathKey(realpathSafe(targetRoot));
  const consumed = new Set(Array.isArray(conv?.consumedCodexReceiptIds) ? conv.consumedCodexReceiptIds : []);
  let currentRepoFp = null;

  for (const r of jsonRows(lines.reverse())) {
    if (Array.isArray(r)) continue;
    const jobId = String(r.job_id || r.jobId || '').trim();
    if (!jobId || consumed.has(jobId)) continue;
    const rTs = Number(r.ts);
    if (!Number.isFinite(rTs) || tsNow - rTs > CODEX_RECEIPT_TTL_MS) continue;

    const receiptCwd = String(r.canonicalCwd || r.canonical_cwd || r.cwd || '').trim();
    if (!receiptCwd) continue;
    const canonReceipt = normFsPathKey(realpathSafe(receiptCwd));
    let cwdMatches = canonReceipt === canonTarget;
    if (!cwdMatches) {
      const receiptGitRoot = findGitRootSync(receiptCwd);
      if (receiptGitRoot && normFsPathKey(receiptGitRoot) === canonTarget) cwdMatches = true;
    }
    if (!cwdMatches) continue;

    const receiptFp = String(r.content_fingerprint || r.contentFingerprint || '').trim();
    const receiptHeadSha = String(r.head_sha || r.headSha || '').trim();
    if (receiptFp || receiptHeadSha) {
      if (currentRepoFp === null) {
        const hasInjectedFp =
          typeof opts?.worktreeFingerprint === 'string' || typeof opts?.contentFingerprint === 'string';
        const hasInjectedHead = typeof opts?.headSha === 'string';
        if (hasInjectedFp || hasInjectedHead) {
          currentRepoFp = {
            content_fingerprint:
              typeof opts?.worktreeFingerprint === 'string'
                ? opts.worktreeFingerprint
                : typeof opts?.contentFingerprint === 'string' ? opts.contentFingerprint : '',
            head_sha: hasInjectedHead ? opts.headSha : '', injected: true,
          };
        } else {
          currentRepoFp = { ...computeWorktreeRepoFingerprint(targetRoot), injected: false };
        }
      }
      if (receiptFp && (!currentRepoFp.content_fingerprint || receiptFp !== currentRepoFp.content_fingerprint)) {
        continue;
      }
      if (receiptHeadSha && currentRepoFp.head_sha && receiptHeadSha !== currentRepoFp.head_sha) continue;
    }

    if (r.ok === false || (typeof r.error === 'string' && r.error.trim())) {
      markCodexReceiptConsumed(conv, jobId);
      const isEscalated =
        String(r.error || '').trim() === 'codex_resume_budget_exceeded' ||
        String(r.code || '').trim() === 'codex_resume_budget_exceeded' ||
        String(r.escalate || '').trim() === 'review-opus';
      if (conv && typeof conv === 'object') {
        conv.lastReviewerModel = 'codex';
        conv.lastReviewOutcome = isEscalated ? 'escalate_opus' : 'failed';
        if (isEscalated) conv.codexEscalationRequired = true;
      }
      return isEscalated
        ? { outcome: 'escalate_opus', escalate: 'review-opus', verdict: '', jobId, approved: false, source: 'receipt' }
        : { outcome: 'failed', verdict: '', jobId, approved: false, source: 'receipt' };
    }

    const verdict = String(r.verdict || '').trim().toUpperCase();
    const mode = ['ALIGN', 'CHALLENGE'].includes(verdict) ? 'analysis' : String(r.mode || 'code_review').trim().toLowerCase();
    const blockingCount = countBlockingFindings(r);

    const approved = mode === 'code_review' && verdict === 'APPROVE' && blockingCount === 0;
    if (approved || ['ALIGN', 'REVISE', 'HOLD', 'CHALLENGE'].includes(verdict) || (verdict === 'APPROVE' && blockingCount > 0)) {
      return recordVerdict(conv, gitRoot, { verdict, mode, blockingCount, jobId, approved, source: 'receipt' });
    }
  }
  return { outcome: 'unknown', verdict: '', approved: false, source: 'none' };
}

function normRepoRelPath(rawPath, platform = process.platform) {
  let s = String(rawPath || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/^\/+/, '');
  if (!s) return '';
  return platform === 'win32' ? s.toLowerCase() : s;
}

function relPathMatchesOwnedEntry(normChanged, rawOwned, platform = process.platform) {
  if (!normChanged) return false;
  const raw = String(rawOwned || '').trim().replace(/\\/g, '/');
  if (!raw) return false;
  if (raw === '.' || raw === './') return true;
  const isDirPrefix = raw.endsWith('/'), normOwned = normRepoRelPath(raw, platform);
  if (!normOwned) return false;
  if (isDirPrefix) {
    const prefix = normOwned.endsWith('/') ? normOwned : `${normOwned}/`;
    return normChanged.startsWith(prefix);
  }
  return normChanged === normOwned;
}

function recentMergeTokens(gitRoot) {
  try {
    const subjects = execFileSync('git', ['-C', gitRoot, 'log', '--merges', '--first-parent', '-n', '25', '--format=%s'], {
      encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    // Keep punctuation inside branch names so a shorter prefix cannot match.
    return new Set(subjects.split(/[\s'"`]+/));
  } catch {
    return new Set();
  }
}

function transferredFileHash(gitRoot, relPath) {
  try {
    if (relPath.split('/').includes('..') || path.isAbsolute(relPath)) return '';
    const file = path.join(gitRoot, relPath), st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return '';
    const rel = path.relative(realpathSafe(gitRoot), fs.realpathSync(file));
    if (path.isAbsolute(rel) || rel.startsWith(`..${path.sep}`)) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

/** Cross-worktree attribution requires a shared repository and a merge or exact file transfer. */
export function detectCodexAuthoredOverlap({
  stateDir = '', gitRoot = '', changedRelPaths = [], now = Date.now(), ttlMs = CODEX_AUTHORSHIP_TTL_MS,
  platform = process.platform,
} = {}) {
  const empty = { matched: false, matchedFiles: [], jobIds: [] };
  if (!stateDir || !gitRoot || !Array.isArray(changedRelPaths) || changedRelPaths.length === 0) return empty;
  const normalizedInputs = [];
  for (const raw of changedRelPaths) {
    const clean = sanitizePathDisplay(raw), norm = normRepoRelPath(clean, platform);
    if (norm) normalizedInputs.push({ display: clean, norm });
  }
  if (normalizedInputs.length === 0) return empty;

  const lines = readTailLines(
    path.join(stateDir, 'codex-telemetry.jsonl'),
    CODEX_TELEMETRY_TAIL_LINES,
    CODEX_TELEMETRY_TAIL_MAX_BYTES
  );
  if (!lines.length) return empty;

  const tsNow = Number(now) > 0 ? Number(now) : Date.now();
  const effectiveTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : CODEX_AUTHORSHIP_TTL_MS;
  const canonDirKey = (dirPath) => {
    const base = String(realpathSafe(dirPath) || dirPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? base.toLowerCase() : normFsPathKey(base);
  };
  const canonTarget = canonDirKey(gitRoot);
  let targetCommonDir, mergeTokens;
  const targetHashes = new Map(), matchedFiles = [], seenFiles = new Set();
  const jobIds = [], seenJobs = new Set();

  for (const rec of jsonRows(lines.reverse())) {
    if (Array.isArray(rec)) continue;
    const kind = String(rec.kind || '').trim().toLowerCase();
    if (kind !== 'exec' && kind !== 'resume') continue;

    const recTs = typeof rec.ts === 'number' ? rec.ts : Date.parse(String(rec.ts || ''));
    if (!Number.isFinite(recTs) || tsNow - recTs > effectiveTtl) continue;

    const recCwd = String(rec.cwd || rec.worktree_root || '').trim();
    let cwdMatches = Boolean(recCwd && canonDirKey(recCwd) === canonTarget);
    if (!cwdMatches && recCwd) {
      const recGitRoot = findGitRootSync(recCwd);
      if (recGitRoot && canonDirKey(recGitRoot) === canonTarget) cwdMatches = true;
    }

    const changedList = Array.isArray(rec.changed_files)
      ? rec.changed_files.map((p) => normRepoRelPath(p, platform)).filter(Boolean)
      : [];
    const wroteAnything = rec.ok === true || Number(rec.changed_files_count) > 0 || changedList.length > 0;
    const ownedList = wroteAnything && Array.isArray(rec.owned_files) ? rec.owned_files : [];
    if (changedList.length === 0 && ownedList.length === 0) continue;

    const changedSet = new Set(changedList);
    const candidates = normalizedInputs.filter((item) =>
      changedSet.has(item.norm) || ownedList.some((owned) => relPathMatchesOwnedEntry(item.norm, owned, platform))
    );
    if (!candidates.length) continue;

    let requiredHashes = null;
    if (!cwdMatches) {
      targetCommonDir ??= canonDirKey(getGitCommonDirNoSpawn(gitRoot));
      if (!targetCommonDir) continue;
      const common = typeof rec.git_common_dir === 'string' && rec.git_common_dir.trim();
      if (canonDirKey(common || getGitCommonDirNoSpawn(recCwd)) !== targetCommonDir) continue;

      const branch = String(rec.branch || '').trim();
      if (branch) mergeTokens ??= recentMergeTokens(gitRoot);
      if (!branch || !mergeTokens.has(branch)) {
        const hashes = rec.changed_file_hashes;
        if (!hashes || typeof hashes !== 'object' || Array.isArray(hashes)) continue;
        requiredHashes = new Map();
        for (const [file, hash] of Object.entries(hashes)) {
          if (typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash)) {
            requiredHashes.set(normRepoRelPath(file, platform), hash.toLowerCase());
          }
        }
      }
    }
    let hitThisJob = false;
    for (const item of candidates) {
      if (requiredHashes) {
        const expected = requiredHashes.get(item.norm);
        if (!expected) continue;
        if (!targetHashes.has(item.norm)) targetHashes.set(item.norm, transferredFileHash(gitRoot, item.display));
        if (targetHashes.get(item.norm) !== expected) continue;
      }
      hitThisJob = true;
      if (!seenFiles.has(item.norm) && matchedFiles.length < 16) {
        seenFiles.add(item.norm);
        matchedFiles.push(item.display);
      }
    }
    if (hitThisJob) {
      const jid = String(rec.job_id || rec.jobId || '').trim();
      if (jid && !seenJobs.has(jid) && jobIds.length < 8) {
        seenJobs.add(jid);
        jobIds.push(jid);
      }
    }
  }
  return { matched: matchedFiles.length > 0, matchedFiles, jobIds };
}

/**
 * Extract absolute file paths modified by a `codex_exec` / `codex_resume` PostToolUse event
 * so Stop & pre-landing attribution tracks Codex-written files in the active conversation.
 */
export function extractCodexExecTouchedAbsFiles(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const rawArgs = payload.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const args = rawArgs.Arguments && typeof rawArgs.Arguments === 'object' ? rawArgs.Arguments : rawArgs;
  const tr = payload.toolResult;
  let structured = null;
  for (const cand of [tr?.output, payload.output, tr?.content?.[0]?.text, tr]) {
    const obj = parseStructuredJson(cand);
    if (obj && (Array.isArray(obj.changed_files) || Array.isArray(obj.owned_files) || typeof obj.worktree_root === 'string')) {
      structured = obj;
      break;
    }
  }
  const baseDir = String(structured?.worktree_root || structured?.cwd || args.cwd || payload.cwd || '').trim();
  if (!baseDir) return [];
  let rels = [];
  if (Array.isArray(structured?.changed_files) && structured.changed_files.length > 0) {
    rels = structured.changed_files;
  } else if (Array.isArray(structured?.files_modified) && structured.files_modified.length > 0) {
    rels = structured.files_modified;
  } else if (!didCodexReviewFail(payload)) {
    const owned = Array.isArray(structured?.owned_files)
      ? structured.owned_files
      : Array.isArray(args.owned_files) ? args.owned_files : [];
    rels = owned.filter((p) => {
      const s = String(p || '').trim().replace(/\\/g, '/');
      return Boolean(s) && s !== '.' && s !== './' && !s.endsWith('/');
    });
  }
  const absOut = [], seen = new Set(), baseResolved = path.resolve(baseDir);
  for (const rawRel of rels) {
    const clean = String(rawRel || '').trim();
    if (!clean) continue;
    const candidate = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(baseResolved, clean);
    const relCheck = path.relative(baseResolved, candidate);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
    const key = normFsPathKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    absOut.push(candidate);
    if (absOut.length >= 64) break;
  }
  return absOut;
}

export function applyAuditBaselineSnapshot(conv, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, effectiveGitRoot, git, attr) {
  removeProposalFile(proposalsDir, cid);
  conv.activeBoardSeq = Math.max(conv.activeBoardSeq || 0, conv.observedSwarmVerdict?.seq || 0);
  conv.activeReviewSnapshot = null;
  conv.observedSwarmVerdict = null;
  conv.consecutiveCodexRevises = 0;
  conv.lastCodexReviseRoot = '';
  conv.codexEscalationRequired = false;
  if (git && attr) {
    if (attr.highRiskRel.length > 0) {
      const riskHash = sha1Short(attr.highRiskRel.slice().sort().join('\n'));
      conv.lastAuditedRiskHash = riskHash;
    }
    conv.lastAuditedStopFiles = Math.max(conv.lastAuditedStopFiles, attr.stopFiles);
    conv.lastAuditedStopLines = Math.max(conv.lastAuditedStopLines, attr.stopLines);
    if (attr.stopFiles > 0) conv.lastAuditedLandingHash = computeAttributionHash(attr);
  }
  persistConvState(convFile, conv, touchLogFile, pluginDataDir);
}
