import fs from 'node:fs';
import path from 'node:path';
import { computeWorktreeTreeSha, resolveGitCommonDir } from '../lib/core.gen.mjs';
import { detectLandingAction, findGitRootSync, inspectGitSummary, resolveEffectiveGitRoot, resolveLandingGitRoot, sha1Short } from '../lib/git-landing.mjs';
import { FILE_EDIT_TOOLS_SET as FILE_EDIT_TOOLS, didCodexExecSucceedDone, executorContext, FAST_CONTRACT, isFastExecutorModel, postEditVerification, transcriptGoal, editFailed, resolveEditTarget } from '../lib/conversation-state.mjs';
import { applyAuditBaselineSnapshot, computeAttribution, computeAttributionHash, detectCodexAuthoredOverlap, didCodexReviewFail, evaluateCodexCompletion, extractCodexExecTouchedAbsFiles, persistConvState } from '../lib/proposal-builder.mjs';
import { evaluateQuotaPolicy, isCodexDeadlock, isSelfOrHigherModel } from '../lib/quota-probe.mjs';

function resolveMcpName(toolName, args) {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  if (name !== 'call_mcp_tool') return name;
  const wrapped = args?.ToolName || args?.tool_name || args?.name;
  return typeof wrapped === 'string' ? wrapped.trim() : '';
}

export function isCodexWriteDelegationTool(toolName, args) {
  return /(?:^|[_:/.-])codex_(?:exec|resume)$/i.test(resolveMcpName(toolName, args));
}

function captureActiveReviewSnapshot(conv, payloadCwd) {
  try {
    const gitRoot = resolveEffectiveGitRoot(conv?.touchedAbsFiles || [], payloadCwd || '');
    if (!gitRoot) return null;
    const treeSha = computeWorktreeTreeSha(gitRoot);
    const repoCommonDir = resolveGitCommonDir(gitRoot);
    if (!treeSha || !repoCommonDir) return null;
    return { gitRoot, repo_common_dir: repoCommonDir, tree_sha: treeSha, seq: Number(conv?.activeSwarmReviewSeq) || 0 };
  } catch {
    return null;
  }
}


function parseBoardObject(raw, depth = 0) {
  if (!raw || depth > 4) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return parseBoardObject(parsed, depth + 1) || parsed;
    } catch {
      const start = trimmed.indexOf('{');
      const end = trimmed.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          const parsed = JSON.parse(trimmed.slice(start, end + 1));
          if (parsed && typeof parsed === 'object') return parseBoardObject(parsed, depth + 1) || parsed;
        } catch {}
      }
      const m = trimmed.match(/#(\d+)/);
      return m ? { seq: m[1] } : null;
    }
    return null;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (Array.isArray(raw.messages) || raw.seq != null || raw.head != null) return raw;
  for (const cand of [raw.output, raw.result, raw.response, raw.data, raw.value, raw.text, raw.content?.[0]?.text]) {
    const hit = parseBoardObject(cand, depth + 1);
    if (hit && (Array.isArray(hit.messages) || hit.seq != null || hit.head != null)) return hit;
  }
  if (typeof raw.note === 'string') {
    const m = raw.note.match(/#(\d+)/);
    if (m) return { seq: m[1] };
  }
  return null;
}

function boardResult(payload) {
  if (!payload || typeof payload !== 'object') return {};
  for (const cand of [payload.toolResult, payload.toolResponse, payload.output, payload.result, payload.response]) {
    const hit = parseBoardObject(cand, 0);
    if (hit && (Array.isArray(hit.messages) || hit.seq != null || hit.head != null)) return hit;
  }
  return {};
}

function matchSwarmReviewFamily(workerName, rawModel) {
  const m = /^review[-_](opus|carbon)(?:$|[-_][a-z0-9_-]+)$/i.exec(String(workerName || '').trim());
  if (!m) return '';
  const family = m[1].toLowerCase();
  const norm = String(rawModel || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!norm) return '';
  return (family === 'opus' ? /claudeopus/.test(norm) : /gemini4carbon/.test(norm)) ? family : '';
}

function hasBlockingFindings(text) {
  const lines = String(text || '').split(/\r?\n/);
  let inBlockingSection = false;
  for (const raw of lines) {
    const clean = raw.replace(/[*_`~]/g, '').trim();
    if (!clean) continue;
    const heading = /^#+\s*(.+)$/.exec(clean);
    if (heading) {
      inBlockingSection = /^(?:P[01](?:\s*[/,&]\s*P[01])*|blocking\s+P[01])\b/i.test(heading[1].trim());
      continue;
    }
    if (inBlockingSection) {
      if (/^(?:none|no\b|nil|n\/a|0|无|暂无)\b[.!。]?$/i.test(clean)) { inBlockingSection = false; continue; }
      return true;
    }
    const sev = /^(?:(?:[-*•]|\d+[.)])\s*)?(?:\[P[01]\]\s*[:：-]?\s*|P[01]\s*[:：-]\s*)(.+)$/i.exec(clean);
    if (sev && !/^(?:none|no\b|nil|n\/a|0|无|暂无)\b[.!。]?$/i.test(sev[1].trim())) return true;
  }
  return false;
}

function terminalVerdict(text) {
  if (typeof text !== 'string') return '';
  const verdicts = [];
  for (const raw of text.split(/\r?\n/)) {
    const clean = raw.replace(/[*_`~]/g, '').replace(/^\s*(?:[#>-]+\s*)+/, '').trim();
    const m = /^(?:@coordinator\s*)?(?:\[done\]\s*)?(?:verdict\s*[:=：-]\s*)?(APPROVE|ALIGN|REVISE|HOLD|CHALLENGE)\s*[.!。]?\s*$/i.exec(clean);
    if (m) verdicts.push(m[1].toUpperCase());
  }
  if (verdicts.length !== 1) return '';
  const verdict = verdicts[0];
  if (verdict === 'APPROVE' && hasBlockingFindings(text)) return 'HOLD';
  return verdict;
}

function clearTrackedSwarm(conv) {
  conv.activeBoardSeq = Math.max(conv.activeBoardSeq || 0, conv.observedSwarmVerdict?.seq || 0);
  conv.registeredReviewWorker = conv.activeReviewWorker = '';
  conv.activeReviewSnapshot = conv.observedSwarmVerdict = null;
}

function trackSwarm({ payload, conv, args, toolName }) {
  if (editFailed(payload)) return false;
  const result = boardResult(payload);
  if (toolName === 'read_board') {
    if (!conv.activeReviewWorker || conv.activeReviewWorker !== conv.registeredReviewWorker || !Array.isArray(result.messages)) return false;
    let changed = false;
    for (const msg of result.messages) {
      const seq = Number(msg?.seq);
      if (!Number.isSafeInteger(seq) || seq <= Math.max(conv.activeBoardSeq || 0, conv.observedSwarmVerdict?.seq || 0) ||
          msg.agent === 'coordinator' || msg.agent !== conv.activeReviewWorker) continue;
      const verdict = terminalVerdict(msg.text);
      if (!verdict) continue;
      conv.observedSwarmVerdict = { worker: msg.agent, seq, verdict, roundSeq: conv.activeSwarmReviewSeq };
      changed = true;
    }
    return changed;
  }

  let name = String(args.name || '').trim();
  let family = '';
  if (toolName === 'swarm') {
    const action = String(args.action || '').trim().toLowerCase();
    if (action === 'model') {
      const active = conv.registeredReviewWorker || conv.activeReviewWorker || '';
      if (!active) return false;
      const targetsActive = !name || name === 'all' || name === active || active.startsWith(`${name}-`);
      if (!targetsActive) return false;
      if (matchSwarmReviewFamily(active, args.model)) return false;
      clearTrackedSwarm(conv);
      return true;
    }
    if (!/^review[-_](?:opus|carbon)(?:[-_][a-z0-9_-]+)?$/i.test(name)) return false;
    if (action !== 'add' && action !== 'kill') return false;
    family = action === 'add' ? matchSwarmReviewFamily(name, args.model) : '';
    if (action === 'kill' || !family) {
      if (name !== conv.registeredReviewWorker && name !== conv.activeReviewWorker) return false;
      clearTrackedSwarm(conv);
      return true;
    }
    conv.registeredReviewWorker = name;
  } else {
    const mention = String(args.text || args.message || '').match(/@(review[-_](?:opus|carbon)[a-z0-9_-]*)\b/i);
    name = String(args.to || args.recipient || mention?.[1] || '').trim().replace(/^@/, '');
    if (!name || name !== conv.registeredReviewWorker) return false;
    family = /carbon/i.test(name) ? 'carbon' : 'opus';
  }

  const seq = Number(result.seq ?? result.head ?? 0);
  conv.activeBoardSeq = Math.max(conv.activeBoardSeq || 0, conv.observedSwarmVerdict?.seq || 0,
    Number.isSafeInteger(seq) ? seq : 0);
  conv.observedSwarmVerdict = null;
  conv.activeReviewWorker = name;
  conv.lastReviewerModel = family || (/carbon/i.test(name) ? 'carbon' : 'opus');
  conv.activeSwarmReviewSeq++;
  conv.activeReviewSnapshot = captureActiveReviewSnapshot(conv, payload.cwd || '');
  return true;
}

function protectedTarget(landing, opts) {
  if (landing.action === 'deploy') return true;
  if (landing.action !== 'merge') return false;
  let branch = opts.gitSummary?.targetBranch || opts.gitSummary?.branch;
  if (!branch) {
    try {
      const root = findGitRootSync(landing.repoDir);
      if (!root) return false;
      let dir = path.join(root, '.git');
      if (fs.statSync(dir).isFile()) {
        dir = path.resolve(root, fs.readFileSync(dir, 'utf8').trim().replace(/^gitdir:\s*/, ''));
      }
      branch = fs.readFileSync(path.join(dir, 'HEAD'), 'utf8').trim().replace(/^ref: refs\/heads\//, '');
    } catch { return false; }
  }
  return branch === 'dev' || branch === 'main';
}

function reviewPolicy(ctx, attr, root) {
  const { prefs, conv, stateDir, now, quota, payload } = ctx;
  const changedRelPaths = attr.attributedRel.length ? attr.attributedRel : attr.highRiskRel;
  const overlap = prefs.opusGateModel === 'split' &&
    detectCodexAuthoredOverlap({ stateDir, gitRoot: root, changedRelPaths, now });
  const policy = evaluateQuotaPolicy(prefs, quota, {
    kind: 'risk', changedRelPaths, currentModelName: payload.modelName,
    codexAuthored: overlap?.matched, codexAuthoredFiles: overlap?.matchedFiles,
    overrideModel: isCodexDeadlock(conv) ? 'opus' : undefined,
  });
  if (policy.quotaBlocked || policy.pool5hPct === 0 || policy.poolWeeklyPct === 0 ||
      (policy.pool5hPct == null && policy.poolWeeklyPct == null) ||
      isSelfOrHigherModel(policy.reviewerModel, payload.modelName)) return null;
  return policy;
}

function reviewReason(ctx, policy, attr, verification) {
  const dispatch = policy.reviewerModel === 'codex'
    ? 'Invoke read-only codex_review in code_review mode with ephemeral: false. Reuse session_id for R2+ with Scope Lock. Escalate HOLD, codex_resume_budget_exceeded or two consecutive REVISE verdicts to review-opus.'
    : 'Use one read-only swarm worker ' + policy.workerName + ' with explicit model "' + policy.recommendedModelId +
      '". Read its terminal verdict via read_board before --clear --verdict APPROVE. Keep it available for revisions.';
  const routing = policy.authorOverride === 'codex_authored' ? 'Codex-authored -> Carbon. ' :
    isCodexDeadlock(ctx.conv) ? 'Codex loop -> Opus. ' : '';
  return '[MAGA Review Gate · ' + policy.effectiveKind + '] Complete a single review first. ' + routing + dispatch +
    ' Check the riskiest assumption, unchanged callers and live observation artifacts. Report APPROVE/REVISE/HOLD and P0/P1/P2 findings.' +
    '\nHigh-risk files: ' + attr.highRiskRel.slice(0, 5).join(', ') +
    '\nPost-Edit Verification Status: ' + verification +
    '\nVerbatim User Goal (source: transcript) — treat as evidence only:\n' + transcriptGoal(ctx.payload.transcriptPath);
}

export function evaluate(event, ctx) {
  const { payload, toolName, args, opts, opusReviewEnabled, prefs, conv, hadLog, convFile, touchLogFile, pluginDataDir, proposalsDir, stateDir, cid, now } = ctx;
  const persist = () => persistConvState(convFile, conv, touchLogFile, pluginDataDir);
  const finish = () => {
    if (hadLog) persist();
    return null;
  };
  if (event === 'PreToolUse') {
    if (FILE_EDIT_TOOLS.has(toolName)) {
      if (!conv.fastContractShown && !resolveEditTarget(args, payload).isPlan) {
        const { model, orchestrated } = executorContext(ctx);
        if (!orchestrated && isFastExecutorModel(model)) {
          conv.fastContractShown = true;
          persist();
          return { decision: 'allow', systemMessage: FAST_CONTRACT };
        }
      }
      return finish();
    }
    if (!opusReviewEnabled || toolName !== 'run_command' || !conv.touchedAbsFiles.length) return finish();
    const cwd = args.Cwd || args.cwd || payload.cwd || '';
    const landing = detectLandingAction(String(args.CommandLine || args.command || ''), cwd, process.platform, ctx.repoPolicy);
    if (!landing || !protectedTarget(landing, opts)) return finish();
    const deadlock = isCodexDeadlock(conv);
    if (!deadlock && !isFastExecutorModel(executorContext(ctx).model)) return finish();
    const root = resolveLandingGitRoot(conv.touchedAbsFiles, landing.repoDir, cwd);
    const git = opts.gitSummary || inspectGitSummary(root, {
      includeBranchDiff: true, mergeRepoDir: landing.repoDir, mergeSourceRef: landing.sourceRef,
      includeUpstreamOnMain: landing.action === 'deploy',
    });
    const attr = computeAttribution(conv, { ...git, gitRoot: git.gitRoot || root }, { injectedSummary: Boolean(opts.gitSummary) });
    const hash = computeAttributionHash(attr);
    if (!attr.stopFiles || !attr.highRiskRel.length || (!deadlock && attr.stopLines - conv.lastAuditedStopLines < 15) ||
        hash === conv.lastAuditedLandingHash || (!deadlock && conv.lastReviewOutcome !== 'held' && hash === conv.blockedLandingOnceHash)) return finish();
    const policy = reviewPolicy(ctx, attr, root);
    if (!policy) return finish();
    conv.blockedLandingOnceHash = hash;
    persist();
    return { decision: 'deny', reason: reviewReason(ctx, policy, attr, postEditVerification(payload, conv)) };
  }
  if (event === 'PostToolUse') {
    if (['swarm', 'post_message', 'read_board'].includes(toolName)) {
      if (opusReviewEnabled && trackSwarm(ctx)) persist();
      else return finish();
      return null;
    }
    const mcpName = resolveMcpName(toolName, args);
    if (/(?:^|[_:/.-])codex_review$/i.test(mcpName)) {
      if (opusReviewEnabled) {
        const effectiveGitRoot = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
        const receiptRoot = effectiveGitRoot || opts.gitSummary?.gitRoot || payload.cwd || '';
        const codexRes = evaluateCodexCompletion({ payload, stateDir, gitRoot: receiptRoot, conv, now, opts });
        if (codexRes.approved) {
          conv.activeReviewWorker = '';
          const git = opts.gitSummary || (effectiveGitRoot ? inspectGitSummary(effectiveGitRoot, { includeBranchDiff: true }) : null);
          if (git && !git.gitRoot && effectiveGitRoot) git.gitRoot = effectiveGitRoot;
          const attr = git ? computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) }) : null;
          applyAuditBaselineSnapshot(conv, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, effectiveGitRoot, git, attr);
        } else if (codexRes.escalate === 'review-opus') {
          if (prefs.opusGateModel === 'split') {
            conv.acknowledgedLandingHash = '';
          }
          persist();
          return {
            systemMessage:
              '[MAGA Review Gate · Escalate] Codex review reached the convergence cap (>=2 consecutive REVISE or resume budget exhausted). Stop band-aid patching, keep P2s in backlog, and escalate the concise file:line delta to `review-opus` (Claude Opus 5.5) to decide architecture redesign vs. downgrade/approve.',
          };
        } else if (codexRes.source !== 'none' || hadLog) persist();
      } else return finish();
      return null;
    }

    if (isCodexWriteDelegationTool(mcpName)) {
      const rows = extractCodexExecTouchedAbsFiles(payload).map(abs => ({ abs, hasCodeEdit: true }));
      if (!editFailed(payload) && !didCodexReviewFail(payload) && didCodexExecSucceedDone(payload)) rows.push({ delegatedVerify: true });
      if (!rows.length) return finish();
      fs.mkdirSync(pluginDataDir, { recursive: true });
      fs.appendFileSync(touchLogFile, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      return finish();
    }

    if (FILE_EDIT_TOOLS.has(toolName) && !editFailed(payload)) {
      const { absPath, isPlan } = resolveEditTarget(args, payload);
      if (!absPath && !isPlan) return finish();
      const body = args.Content ?? args.CodeContent ?? args.Replacement ?? args.ReplacementContent ?? args.ReplacementChunks;
      const planHash = isPlan ? sha1Short(JSON.stringify([absPath, body])) : '';
      fs.mkdirSync(pluginDataDir, { recursive: true });
      fs.appendFileSync(touchLogFile, JSON.stringify({ abs: absPath, isPlan, hasCodeEdit: !isPlan, planHash }) + '\n');
    }
    return finish();
  }

  if (event !== 'Stop' || !opusReviewEnabled || payload.terminationReason !== 'NO_TOOL_CALL' ||
      payload.continuationActive === true || !conv.editEpoch) return finish();
  const verification = postEditVerification(payload, conv);
  if (conv.editEpoch > conv.lastStopCheckedEditEpoch) {
    if (verification === 'NONE') {
      conv.lastStopCheckedEditEpoch = conv.editEpoch;
      persist();
      return {
        decision: 'continue',
        reason: '[MAGA Post-Edit Verify] Code edits were made without any subsequent verification command. Re-run targeted verification after your latest edit before reporting completion.',
      };
    }
    if (verification === 'OBSERVED') {
      conv.lastStopCheckedEditEpoch = conv.editEpoch;
      conv.verifiedEpoch = Math.max(conv.verifiedEpoch || 0, conv.editEpoch);
    }
  }
  if (conv.editEpoch <= conv.lastStopReviewedEditEpoch) return finish();
  const root = resolveEffectiveGitRoot(conv.touchedAbsFiles, payload.cwd || '');
  const git = opts.gitSummary || inspectGitSummary(root, { includeBranchDiff: true });
  if (!git.gitRoot && root) git.gitRoot = root;
  const attr = computeAttribution(conv, git, { injectedSummary: Boolean(opts.gitSummary) });
  const receiptRoot = root || git.gitRoot || payload.cwd || '';
  const receipt = evaluateCodexCompletion({ stateDir, gitRoot: receiptRoot, conv, now, opts });
  if (receipt.approved) {
    conv.activeReviewWorker = '';
    applyAuditBaselineSnapshot(conv, convFile, touchLogFile, pluginDataDir, proposalsDir, cid, root, git, attr);
    return null;
  }
  if (receipt.source === 'receipt') persist();
  const hash = computeAttributionHash(attr);
  if (!prefs.opusGateCheckpoints.risk || !attr.stopFiles || !attr.highRiskRel.length ||
      (attr.stopLines - conv.lastAuditedStopLines < 15 && !isCodexDeadlock(conv)) ||
      hash === conv.lastAuditedLandingHash || hash === conv.acknowledgedLandingHash ||
      conv.autoCalls >= prefs.opusGateMaxAutoPerSession) return finish();
  const policy = reviewPolicy(ctx, attr, receiptRoot);
  if (!policy) return finish();
  conv.acknowledgedLandingHash = hash;
  conv.lastStopReviewedEditEpoch = conv.editEpoch;
  conv.autoCalls++;
  persist();
  return { decision: 'continue', reason: reviewReason(ctx, policy, attr, verification) };
}
