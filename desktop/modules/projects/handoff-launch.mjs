/** Verify the target before submitting a handoff. Restore drafts only on pre-submit failure and never resubmit after an uncertain result. */
import { decodeFileUri, asList, asText, hasDocument, hasWindow, isCallable, isRecord, isString, lowerText, trimText, summaryGet, summaryEntries } from '../../core/env.mjs';
import {
  elementById, findOne, nearest, pageElement, pageElements, SEL_AGY_COMPOSER_FOOTER_BUTTON_INPUT_CANCEL_BUTTON,
  SEL_CONVERSATION_VIEW_AGENT_INPUT_BOX, SEL_LEXICAL_EDITOR_TRUE, SEL_SIDE_PANEL_COMPOSER_SUBAGENT_TAB_COMPOSER,
} from '../../core/dom.mjs';
import { conversationProjectId, conversationWorkspaceUris } from '../../core/runtime-ctx.mjs';

const KEY_MANUAL_REQUIRED = 'manual_required', KEY_SUBMIT_TIMEOUT = 'submit_timeout';

const RACE_EFFORT_NORM = {
  low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', extra: 'XHigh', 'extra high': 'XHigh', max: 'Max',
};

function isCaseInsensitivePlatform() {
  if (typeof process !== 'undefined' && isString(process.platform)) {
    return process.platform === 'darwin' || process.platform === 'win32';
  }
  if (typeof navigator !== 'undefined') { return /Mac|Win/i.test(asText(navigator.platform || navigator.userAgent)); }
  return false;
}

function normalizeFolderForCompare(rawPath, decodeFn = decodeFileUri) {
  const raw = trimText(rawPath);
  if (!raw) return '';
  const decoded = /^file:\/\//i.test(raw) ? (decodeFn || decodeFileUri)(raw) : raw;
  const cleaned = trimText(decoded).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return '';
  return isCaseInsensitivePlatform() ? cleaned.toLowerCase() : cleaned;
}

function sameModelOption(a, b) {
  if (!a || !b) return false;
  if (a.value !== undefined && b.value !== undefined && a.value === b.value) {
    if (a.customLabel || b.customLabel) return a.customLabel === b.customLabel;
    return true;
  }
  if (a.modelId && b.modelId && String(a.modelId).toLowerCase() === String(b.modelId).toLowerCase()) return true;
  if (a.label && b.label && String(a.label).toLowerCase() === String(b.label).toLowerCase()) return true;
  return false;
}

function parseHintTokens(rawHint) {
  const raw = trimText(rawHint);
  if (!raw) return { raw: '', lower: '', baseLower: '', effort: null };
  const cleaned = raw.replace(/\s+/g, ' ');
  const m = cleaned.match(/^(.*?)\s*(?:\((Low|Medium|High|Extra High|XHigh|Extra|Max)\)|\b(Low|Medium|High|Extra High|XHigh|Extra|Max))\s*$/i);
  const rawEff = m ? asText(m[2] || m[3]).toLowerCase() : '';
  const effort = rawEff ? RACE_EFFORT_NORM[rawEff] || null : null;
  const base = (m ? m[1] : cleaned).replace(/[()]/g, '').trim();
  return { raw: cleaned, lower: cleaned.toLowerCase(), baseLower: base.toLowerCase(), effort };
}

function parseLabelEffortFallback(rawLabel) {
  const s = asText(rawLabel).replace(/\s*\(Extra High\)\s*$/i, ' (XHigh)').trim();
  const m = s.match(/^(.*?)\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/i);
  const baseName = m ? m[1].trim() : s;
  const effort = m ? RACE_EFFORT_NORM[m[2].toLowerCase()] || m[2] : null;
  return { baseName, effort };
}

/**
 * Deterministically resolves a user model hint (e.g. `"claude-opus-5-5-high"`, `"Claude Opus 5.5 (High)"`,
 * `"Neon"`, `"Carbon"`) against live non-disabled Antigravity model options.
 */
export function matchModelOptionByHint(api, rawHint, modelApi = null) {
  if (!isRecord(api)) return null;
  const parsed = parseHintTokens(rawHint);
  if (!parsed.raw || parsed.lower === 'default' || parsed.lower === 'auto') return null;
  const usable = [] .concat(asList(api.modelOptions)) .concat(asList(api.customModels))
    .filter((o) => o && !o.disabled && !o.isDisabled && o.isAvailable !== false && o.label);
  if (usable.length === 0) return null;

  // 1. Exact modelId match
  const exactId = usable.find((o) => o.modelId && String(o.modelId).toLowerCase() === parsed.lower);
  if (exactId) return { opt: exactId, plannerOpt: null };

  // 2. Exact label match
  const exactLabel = usable.find((o) => String(o.label).trim().toLowerCase() === parsed.lower);
  if (exactLabel) return { opt: exactLabel, plannerOpt: null };
  const parseLbl = isCallable(modelApi?.parseModelLabelEffort) ? modelApi.parseModelLabelEffort : parseLabelEffortFallback;

  // 3. Family + effort match (or preferred variant when effort omitted)
  const candidates = usable.filter((o) => {
    const info = parseLbl(o.label);
    const hay = `${o.modelId || ''} ${o.label || ''} ${info.baseName || ''}`.toLowerCase();
    const tokens = parsed.baseLower.split(/[\s/_-]+/).filter(Boolean);
    return tokens.length > 0 && tokens.every((tok) => hay.includes(tok));
  });
  if (candidates.length === 0) return null;
  if (parsed.effort) {
    const effHit = candidates.find((o) => parseLbl(o.label).effort === parsed.effort);
    if (effHit) return { opt: effHit, plannerOpt: null };
  }
  const highHit = candidates.find((o) => parseLbl(o.label).effort === 'High');
  if (highHit) return { opt: highHit, plannerOpt: null };
  const medHit = candidates.find((o) => parseLbl(o.label).effort === 'Medium');
  return { opt: medHit || candidates[0], plannerOpt: null };
}

/**
 * I10 fail-soft model switch with precondition check and postcondition read-back verification.
 * Never throws, never auto-retries blindly, and never aborts or mutates composer drafts on mismatch.
 */
export async function trySwitchModelFailSoft(
  modelHint,
  { modelApi = null, discoverApi = null, applyOption = null, verifyWaitMs = 45 } = {}
) {
  const hint = trimText(modelHint);
  if (!hint || /^(?:default|auto)$/i.test(hint)) { return { ok: true, status: 'default', switched: false, requested: '' }; }

  const readApi = () => {
    if (isCallable(discoverApi)) return discoverApi();
    return modelApi?.discoverModelSelectorApi?.() || modelApi?.buildReduxModelSelectorApi?.() || null;
  };
  let api = null;
  try { api = readApi(); } catch { api = null; }
  if (!api || !isCallable(api.setSelectedModel)) {
    return { ok: false, status: KEY_MANUAL_REQUIRED, switched: false, requested: hint, reason: 'model_selector_unavailable', };
  }
  const matched = matchModelOptionByHint(api, hint, modelApi);
  if (!matched || !matched.opt) {
    return {
      ok: false, status: KEY_MANUAL_REQUIRED, switched: false, requested: hint,
      actualLabel: api.selectedModel?.label || '', reason: 'model_not_found',
    };
  }
  if (sameModelOption(api.selectedModel, matched.opt)) {
    return {
      ok: true, status: 'already_selected', switched: true, requested: hint, appliedLabel: matched.opt.label,
      appliedModelId: matched.opt.modelId || '',
    };
  }
  try {
    if (isCallable(applyOption)) { applyOption(api, matched.opt, matched.plannerOpt); } else if (isCallable(modelApi?.applyModelSelectionOption)) {
      modelApi.applyModelSelectionOption(api, matched.opt, matched.plannerOpt);
    } else { api.setSelectedModel(matched.opt); }
  } catch (err) {
    return {
      ok: false, status: KEY_MANUAL_REQUIRED, switched: false, requested: hint, reason: 'model_dispatch_failed',
      detail: asText(err?.message || err),
    };
  }
  if (verifyWaitMs > 0) { await new Promise((r) => setTimeout(r, verifyWaitMs)); }
  let afterApi = null;
  try { afterApi = readApi(); } catch { afterApi = null; }
  if (afterApi && sameModelOption(afterApi.selectedModel, matched.opt)) {
    return {
      ok: true, status: 'switched', switched: true, requested: hint, appliedLabel: matched.opt.label,
      appliedModelId: matched.opt.modelId || '',
    };
  }
  return {
    ok: false, status: KEY_MANUAL_REQUIRED, switched: false, requested: hint,
    actualLabel: afterApi?.selectedModel?.label || '', reason: 'postcondition_mismatch',
  };
}

/**
 * Verifies `store.getState().newConvoResourceSelector` matches the target scope before auto-submitting.
 * Fails closed on any mismatch or missing ad-hoc folder lock so a handoff never lands in the wrong project.
 */
export function verifyResourceSelectorScope(sel, { projectId = '', repoRoot = '', decodeFileUriToPath = null } = {}) {
  if (!isRecord(sel)) { return { ok: false, reason: 'missing_resource_selector' }; }
  if (sel.isMagicWorkspaceSelected === true) { return { ok: false, reason: 'magic_workspace_selected' }; }
  const pid = trimText(projectId);
  if (pid) {
    if (sel.isPseudoProjectSelected === true) { return { ok: false, reason: 'pseudo_project_selected' }; }
    if (sel.lastSelectedProjectId !== pid) { return { ok: false, reason: 'project_id_mismatch' }; }
    return { ok: true };
  }

  // Non-project / ad-hoc conversation: require clean unpinned project state AND exact folder match
  if (sel.lastSelectedProjectId && sel.isPseudoProjectSelected !== true) {
    return { ok: false, reason: 'sticky_project_selected' };
  }
  const localSel = sel.lastLocalSelection;
  if (localSel && typeof localSel === 'object' && localSel.kind === 'project') {
    return { ok: false, reason: 'local_selection_is_project' };
  }
  const targetFolder = normalizeFolderForCompare(repoRoot, decodeFileUriToPath || decodeFileUri);
  const localRaw =
    localSel && typeof localSel === 'object'
      ? localSel.path || localSel.uri || localSel.folderPath || localSel.workspaceFolderAbsoluteUri || ''
      : '';
  const selectedFolder = normalizeFolderForCompare(localRaw, decodeFileUriToPath || decodeFileUri);
  if (!targetFolder || !selectedFolder || selectedFolder !== targetFolder) {
    return { ok: false, reason: 'local_folder_mismatch' };
  }
  return { ok: true };
}

function extractSummarySearchText(sum) {
  if (!isRecord(sum)) return '';
  return [
    sum.title, sum.summary, sum.firstUserMessage, sum.lastUserMessage, sum.trajectoryMetadata?.title,
    sum.trajectoryMetadata?.firstUserMessage,
  ]
    .filter((v) => isString(v) && v.trim())
    .join(' ');
}

export function createHandoffLaunchHelper(deps) {
  const {
    rtState, setComposerText, modelApi = null, activeReactFiber, getActiveCascadeId, decodeFileUriToPath,
    resolveProjectsStoreAndBindings, collectNativeProjects, startNewChatInProject, openConversationFromProject,
  } = deps;

  function readLiveComposerDraft() {
    if (!hasDocument()) return '';
    const box = elementById('antigravity.agentSidePanelInputBox') || pageElement(SEL_CONVERSATION_VIEW_AGENT_INPUT_BOX);
    const editor = findOne(box, SEL_LEXICAL_EDITOR_TRUE);
    if (!editor) return '';
    return asText(editor.textContent) .replace(/[\u200B-\u200D\uFEFF]/g, '') .trim();
  }

  function findInputContextOnBox(box) {
    if (!box || !isCallable(activeReactFiber)) return null;
    let f = activeReactFiber(box);
    for (let d = 0; f && d < 40; d += 1, f = f.return) {
      const mp = f.memoizedProps;
      if (mp?.inputBoxRef?.current) return { inputBoxRef: mp.inputBoxRef };
      for (let dep = f.dependencies?.firstContext; dep; dep = dep.next) {
        const val = dep.memoizedValue;
        if (val?.inputBoxRef?.current) return val;
      }
    }
    return null;
  }

  function resolveActiveConversationContext(cidOverride = '', { includeModel = true } = {}) {
    const { store, bindings } = resolveProjectsStoreAndBindings();
    const rPath = bindings?.router?.state?.location?.pathname || '';
    const winPath = hasWindow() && window.location ? asText(window.location.pathname) : '';
    const routeMatch = (rPath || winPath).match(/^\/c\/([^/?#]+)/);
    const cid = trimText(cidOverride || (routeMatch ? decodeURIComponent(routeMatch[1]) : '') || getActiveCascadeId());
    const state = isCallable(store?.getState) ? store.getState() : null;
    const sum = summaryGet(state, cid), remote = /^rc~/i.test(cid);
    const allProjects = remote ? [] : (collectNativeProjects({ includeConversations: false }) || []).filter(p => !p.isRemoteHost);
    const pid = sum && !remote ? conversationProjectId(state, cid, sum) : '';
    let project = pid && pid !== 'outside-of-project' ? allProjects.find((p) => p.id === pid) || null : null;
    let repoRoot = project?.dirPath || '';
    if (sum && !remote) {
      for (const rawUri of conversationWorkspaceUris(sum)) {
        if (!isString(rawUri) || !rawUri.trim()) continue;
        const decoded = (decodeFileUriToPath || decodeFileUri)(rawUri).replace(/\/+$/, '');
        if (!decoded) continue;
        if (!repoRoot) repoRoot = decoded;
        if (!project) {
          const normDecoded = normalizeFolderForCompare(decoded, decodeFileUriToPath);
          project =
            allProjects.find((p) => p.dirPath && normalizeFolderForCompare(p.dirPath, decodeFileUriToPath) === normDecoded) ||
            null;
          if (project) break;
        }
      }
    }
    let activeModelLabel = '', activeModelId = '';
    if (includeModel) {
      try {
        const mApi = modelApi?.discoverModelSelectorApi?.() || modelApi?.buildReduxModelSelectorApi?.() || null;
        if (mApi?.selectedModel) {
          activeModelLabel = trimText(mApi.selectedModel.label);
          activeModelId = trimText(mApi.selectedModel.modelId);
        }
      } catch {}
    }

    return {
      cid, projectId: project?.id || '', projectName: project?.name || '',
      repoRoot: repoRoot || project?.dirPath || '',
      title: trimText((sum?.annotations && sum.annotations.title) || sum?.summary),
      archived: Boolean(sum?.annotations && sum.annotations.archived), activeModelLabel, activeModelId,
    };
  }

  async function launchMilestoneHandoffChat({
    projectId = '', repoRoot = '', prompt = '', expectedFromCid = '', modelHint = '', postconditionTimeoutMs = 4000,
    pollIntervalMs = 120, navTimeoutMs = 6000, skipRunningCheck = false, excludeIds = null, beforeSubmit = null,
    matchToken = '',
  } = {}) {
    const cleanPrompt = trimText(prompt);
    if (!cleanPrompt) { return { ok: false, status: 'failed', phase: 'precondition', error: 'empty_prompt' }; }
    if (!skipRunningCheck && hasDocument()) {
      const cancelBtns = pageElements(SEL_AGY_COMPOSER_FOOTER_BUTTON_INPUT_CANCEL_BUTTON);
      for (const btn of cancelBtns) {
        if (nearest(btn, SEL_SIDE_PANEL_COMPOSER_SUBAGENT_TAB_COMPOSER)) continue;
        if (!btn.hidden && btn.style?.display !== 'none') {
          return { ok: false, status: 'failed', phase: 'precondition', error: 'composer_running' };
        }
      }
    }
    const { store, bindings } = resolveProjectsStoreAndBindings();
    const targetPid = trimText(projectId);
    const targetProj = targetPid ? (collectNativeProjects({ includeConversations: false }) || []).find((p) => p.id === targetPid) || null : null;
    if (targetPid && !targetProj) { return { ok: false, status: 'failed', phase: 'precondition', error: 'project_not_found' }; }
    const fromCid = trimText(expectedFromCid || getActiveCascadeId());
    if (targetProj?.isRemoteHost || /^rc~/i.test(fromCid)) {
      return { ok: false, status: 'failed', phase: 'precondition', error: 'remote_project_read_only' };
    }
    const beforeIds = new Set(summaryEntries(store?.getState?.()).map(([id]) => id));
    if (excludeIds) { for (const ex of excludeIds) { if (ex) beforeIds.add(String(ex)); } }
    const savedDraft = readLiveComposerDraft();

    const rollbackToSource = async () => {
      if (rtState?.disposed) return;
      if (fromCid) openConversationFromProject(fromCid);
      if (!savedDraft || !hasDocument()) return;
      const deadline = Date.now() + 1200;
      while (Date.now() < deadline && !rtState?.disposed) {
        const box = elementById('antigravity.agentSidePanelInputBox');
        const editor = findOne(box, SEL_LEXICAL_EDITOR_TRUE);
        if (box && editor) {
          const curText = asText(editor.textContent) .replace(/[\u200B-\u200D\uFEFF]/g, '') .trim();
          if (!curText) {
            const ctx = findInputContextOnBox(box);
            if (ctx && isCallable(setComposerText)) { setComposerText(ctx, savedDraft); } else { editor.textContent = savedDraft; }
          }
          break;
        }
        await new Promise((r) => setTimeout(r, 60));
      }
    };
    let scopePassed = false;
    const outcome = await new Promise((resolve) => {
      let settled = false;
      const done = (res) => { if (settled) return; settled = true; clearTimeout(guardTimer); resolve(res); };
      const guardTimer = setTimeout(() => {
        done(
          scopePassed
            ? { phase: KEY_SUBMIT_TIMEOUT, error: 'launch_timeout_after_scope' }
            : { phase: 'nav_fail', error: 'launch_timeout' }
        );
      }, Math.max(100, Number(navTimeoutMs) || 6000));
      const cleanModelHint = trimText(modelHint);
      const effectiveBeforeSubmit =
        isCallable(beforeSubmit)
          ? beforeSubmit
          : cleanModelHint ? async () => { await trySwitchModelFailSoft(cleanModelHint, { modelApi, verifyWaitMs: 45 }); } : null;
      startNewChatInProject(targetProj || null, cleanPrompt, [], [], null, {
        ...(effectiveBeforeSubmit ? { beforeSubmit: effectiveBeforeSubmit } : {}),
        scopeGuard: () => {
          if (settled) return { ok: false, reason: 'launch_cancelled' };
          const sel = isCallable(store?.getState) ? store.getState()?.newConvoResourceSelector : null;
          const res = verifyResourceSelectorScope(sel, { projectId: targetPid, repoRoot, decodeFileUriToPath });
          if (res?.ok) scopePassed = true;
          return res;
        },
        onOutcome: (ev) => done(ev || { phase: 'nav_fail', error: 'unknown_outcome' }),
      });
    });
    if (outcome.phase === KEY_SUBMIT_TIMEOUT) {
      return { ok: false, status: 'uncertain', phase: KEY_SUBMIT_TIMEOUT, error: outcome.error || 'launch_timeout_after_scope' };
    }
    if (outcome.phase !== 'submitted') {
      await rollbackToSource();
      return {
        ok: false, status: 'failed', phase: outcome.phase || 'nav_fail',
        error: outcome.error || outcome.phase || 'handoff_launch_failed',
      };
    }

    // Submitted cleanly: wait up to 4s for postcondition read-back (route /c/<newCid> or beforeIds diff); NEVER auto-resubmit!
    const deadline = Date.now() + Math.max(20, Number(postconditionTimeoutMs) || 4000);
    const stepMs = Math.max(10, Number(pollIntervalMs) || 120), cleanToken = lowerText(matchToken);
    let newCid = '';
    while (Date.now() < deadline && !rtState?.disposed) {
      const curPath =
        bindings?.router?.state?.location?.pathname || (hasWindow() && window.location ? asText(window.location.pathname) : '');
      const routeMatch = curPath.match(/^\/c\/([^/?#]+)/);
      const routeCid = routeMatch ? decodeURIComponent(routeMatch[1]) : '';
      const current = store?.getState?.();
      const addedIds = summaryEntries(current).map(([id]) => id).filter(id => !/^rc~/i.test(id) && !beforeIds.has(id) && id !== fromCid);

      // Prefer exact route match when a new conversation has been navigated to
      if (routeCid && !/^rc~/i.test(routeCid) && !beforeIds.has(routeCid) && routeCid !== fromCid) { newCid = routeCid; break; }
      if (addedIds.length === 1) { newCid = addedIds[0]; break; }
      if (addedIds.length > 1 && cleanToken) {
        const matchedByToken = addedIds.find((id) => extractSummarySearchText(summaryGet(current, id)).toLowerCase().includes(cleanToken) );
        if (matchedByToken) { newCid = matchedByToken; break; }
      }
      await new Promise((r) => setTimeout(r, stepMs));
    }
    if (!newCid) { return { ok: false, status: 'uncertain', phase: 'submitted', error: 'postcondition_timeout' }; }
    const activePath =
      bindings?.router?.state?.location?.pathname || (hasWindow() && window.location ? asText(window.location.pathname) : '');
    if (!activePath.includes(`/c/${newCid}`)) { openConversationFromProject(newCid); }
    return { ok: true, status: 'created', newConversationId: newCid, projectId: targetPid };
  }

  return { resolveActiveConversationContext, launchMilestoneHandoffChat };
}
