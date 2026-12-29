/**
 * Pure priority & view-model resolver for on-demand `#agy-autonomy-pill` and legacy DOM cleanup.
 * Acyclic leaf imported by `desktop/modules/autonomy-pill.mjs`.
 */
import { UI_AGY_AUTONOMY_PILL } from '../../core/dom.mjs';
import { asText, hasDocument, isCallable } from '../../core/env.mjs';
import { resolveAutonomyProfileState } from '../../../studio/shared/prefs-schema.mjs';
import {
  REVIEWER_META, normalizeConcreteReviewerModel, normalizeReviewerModel,
  resolveAlternateReviewerModel, resolveProposalReviewerModel,
} from '../opus-gate-pill.mjs';

export const AUTONOMY_PILL_ID = UI_AGY_AUTONOMY_PILL;

export const LEGACY_ROW1_NODE_IDS = Object.freeze([
  'agy-resume-pill', 'agy-opus-gate-pill', 'agy-opus-gate-menu', 'agy-auto-compact-pill', 'agy-anchors-pill',
  'agy-anchors-menu', 'agy-autonomy-menu', 'agy-handoff-lineage-bar', 'agy-ov-digest-card',
]);

export function cleanupLegacyRow1Pills(doc = hasDocument() ? document : null) {
  if (!doc || !isCallable(doc.getElementById)) return 0;
  let removed = 0;
  for (const id of LEGACY_ROW1_NODE_IDS) {
    const el = doc.getElementById(id);
    if (el) { try { el.remove(); removed += 1; } catch {} }
  }
  return removed;
}

export function getProfileDisplayLabel(profile, isZh = false) {
  if (profile === 'solo') return isZh ? '专注' : 'Solo';
  if (profile === 'fleet') return isZh ? '舰队' : 'Fleet';
  return isZh ? '护航' : 'Guarded';
}

/**
 * Pure priority & presentation resolver for on-demand `#agy-autonomy-pill`.
 * Priority: reviewing > resume > boost > compact > handoff > idle (hidden).
 */
export function resolveAutonomyPillViewModel(input = {}) {
  const isZh = Boolean(input.isZh);
  const tr = (zh, en) => (isZh ? zh : en);
  const cid = asText(input.cid);
  const profileState =
    input.profileState || resolveAutonomyProfileState(input.prefs || { autonomyProfile: input.profile || 'guarded' });
  const profile = profileState.baseProfile || 'guarded', isCustom = Boolean(profileState.isCustom);
  const isBusy = Boolean(input.isBusy || input.isRunning);
  const isHandoffBlocked = input.isHandoffBusy !== undefined ? Boolean(input.isHandoffBusy || input.isRunning) : isBusy;
  const activeReview = input.review?.activeReview || null;
  const resumeAvail = Boolean(!isBusy && cid && input.resume?.available);
  const reviewProp = !isBusy && cid && !activeReview ? input.review?.proposal || null : null;
  const boostAvail = Boolean(reviewProp && reviewProp.recommendBoost && input.review?.boostAvailable);
  const compactAvail = Boolean(!isHandoffBlocked && cid && input.compact?.available && input.compact?.request);
  const handoffGen = Math.max(0, Number(input.handoff?.compactionCount || 0));
  const handoffRec = Boolean(
    !isHandoffBlocked && cid && (input.prefs?.anchorsMode || 'semi') !== 'off' &&
    input.handoff?.enabled !== false && input.handoff?.recommended && !input.handoff?.dismissed && !input.handoff?.inFlight
  );
  const vl = input.verifyLand || null;
  const revResultAvail = Boolean(
    !isBusy && cid && vl && !vl.dismissed && !vl.reviewStaleAfterEdit &&
    (vl.reviewVerdict === 'REVISE' || vl.reviewVerdict === 'HOLD')
  );
  const revReadyAvail = Boolean(!isBusy && cid && vl && !vl.dismissed && vl.reviewReady && !vl.reviewRunning && !revResultAvail);
  const readyActionCount =
    (resumeAvail ? 1 : 0) + (boostAvail ? 1 : 0) + (compactAvail ? 1 : 0);
  const configuredReviewerModel = input.prefs?.opusGateModel || input.review?.configuredModel || input.review?.defaultModel || '';
  const defaultReviewerModel = normalizeReviewerModel(input.review?.defaultModel, 'opus');
  const base = {
    cid, visible: true, profile, isCustom, badgeText: '', canDismiss: false, dismissTarget: '', reviewing: false,
    reviewerModel: defaultReviewerModel, quotaBlocked: false, linkedOpen: false, readyActionCount,
    secondaryAction: '', secondaryLabel: '', secondaryTip: '',
  };
  if (activeReview) {
    const revModel = normalizeConcreteReviewerModel(activeReview.model) || normalizeReviewerModel(activeReview.model, 'opus');
    const short = revModel === 'codex' ? 'Codex' : revModel === 'carbon' ? 'Carbon' : 'Opus';
    const label = tr(`${short} 审查中`, `${short} Reviewing`);
    return {
      ...base,
      state: 'reviewing', tone: 'reviewing', icon: '✦', iconKind: 'reviewing', label, tightLabel: short,
      tip: activeReview.tip || label, reviewing: true, reviewerModel: revModel,
      reviewerLabel: REVIEWER_META[revModel]?.shortLabel || short, linkedOpen: Boolean(activeReview.linkedOpen),
    };
  }

  if (resumeAvail) {
    return {
      ...base,
      state: 'resume', tone: 'warn', icon: '▶', iconKind: 'resume', label: tr('继续任务', 'Resume'),
      tightLabel: tr('继续', 'Resume'),
      tip: input.resume.tip || tr('检测到未完成任务，点击继续', 'Unfinished task detected — click to resume'),
      canDismiss: true, dismissTarget: 'resume', dismissPayload: input.resume?.lastIdx ?? null,
    };
  }

  if (boostAvail) {
    const revModel = resolveProposalReviewerModel(configuredReviewerModel, reviewProp, '', true);
    const spec = REVIEWER_META[revModel] || REVIEWER_META.opus;
    const altModel = resolveAlternateReviewerModel(revModel, reviewProp);
    return {
      ...base,
      state: 'boost', tone: 'warn', icon: '⚡', iconKind: 'compact', label: tr('建议 /boost', 'Try /boost'),
      tightLabel: 'Boost',
      tip: reviewProp.tip || tr('连续报错未解，点击直接运行 /boost', 'Persistent failure — click to run /boost'),
      canDismiss: false, dismissTarget: '', dismissPayload: null, reviewerModel: revModel,
      reviewerLabel: spec.shortLabel, alternateReviewerModel: altModel,
    };
  }

  if (compactAvail) {
    if (Boolean(input.compact?.softHandoffGate || input.compact?.request?.softHandoffGate) || handoffGen >= 2) {
      const gen = Math.max(handoffGen, 2);
      return {
        ...base,
        state: 'handoff', tone: 'compact', icon: '⚓', iconKind: 'handoff',
        label: tr(`在新对话继续 (G${gen})`, `New chat (G${gen})`),
        tightLabel: `G${gen}`,
        tip: tr(`当前对话已压缩 ${gen} 次，点击携带高密度摘要在新对话继续`, `Compacted ${gen} times — click to continue in a new chat`),
        secondaryAction: 'compact',
        secondaryLabel: tr('仍压缩', 'Compact'),
        secondaryTip: input.compact.tip || tr('仍在本对话执行 /compact', 'Run /compact in-place'),
        canDismiss: true, dismissTarget: 'compact', dismissPayload: input.compact?.request || null,
      };
    }
    const pct = Number(input.compact?.ctxPct || input.compact?.request?.ctxPct || 0);
    return {
      ...base,
      state: 'compact', tone: 'compact', icon: '⚡', iconKind: 'compact',
      label: pct > 0 ? tr(`建议压缩 (${pct}%)`, `Compact (${pct}%)`) : tr('建议压缩', 'Compact'),
      tightLabel: pct > 0 ? `${pct}%` : tr('压缩', 'Compact'),
      tip: input.compact.tip || tr('点击执行 /compact 压缩上下文', 'Click to run /compact'),
      canDismiss: true, dismissTarget: 'compact', dismissPayload: input.compact?.request || null,
    };
  }

  if (revResultAvail) {
    const n = Array.isArray(vl.reviewFindings) ? vl.reviewFindings.length : 0;
    const isHold = vl.reviewVerdict === 'HOLD';
    return {
      ...base, state: 'review_result', tone: isHold ? 'danger' : 'review', icon: '✦', iconKind: 'review',
      label: n > 0 ? tr(`Review 发现 ${n} 项`, `Review: ${n}`) : tr(isHold ? 'Review 暂停' : 'Review 需改', `Review: ${vl.reviewVerdict}`),
      tightLabel: n > 0 ? `${n}` : 'Rev', tip: vl.reviewSummary || tr('查看审查结果', 'View review'),
      canDismiss: true, dismissTarget: 'review', dismissPayload: null, reviewerModel: 'codex',
    };
  }

  if (handoffRec) {
    return {
      ...base,
      state: 'handoff', tone: 'neutral', icon: '⚓', iconKind: 'handoff',
      label: tr('在新对话继续', 'Continue in new chat'),
      tightLabel: handoffGen > 0 ? `G${handoffGen}` : tr('新对话', 'New chat'),
      tip: tr(`当前对话已压缩 ${handoffGen} 次，点击携带高密度摘要在新对话继续`, `Compacted ${handoffGen} times — click to continue in a new chat`),
      canDismiss: true, dismissTarget: 'handoff', dismissPayload: handoffGen,
    };
  }

  if (revReadyAvail) {
    return {
      ...base, state: 'review_ready', tone: 'ready', icon: '✦', iconKind: 'review',
      label: tr('测试已过 · Review', 'Tests passed · Review'), tightLabel: 'Review',
      tip: tr('发起跨模型审查', 'Start cross-model review'),
      canDismiss: true, dismissTarget: 'review', dismissPayload: null,
    };
  }
  return {
    ...base, visible: false, state: 'idle', tone: 'neutral', icon: '', iconKind: profile, label: '', tightLabel: '',
    tip: '', readyActionCount: 0,
  };
}
