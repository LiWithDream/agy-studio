/**
 * Scoped New-Chat Model Defaults.
 *
 * Automatically applies separate default models for new chats started inside a
 * Project vs. standalone (outside-of-project) drafts on `/`, while never
 * fighting manual user picks within the same draft or touching `/c/...` chats.
 */
import { asList, asText, isArray, isCallable, isRecord, lowerText, trimText } from '../core/env.mjs';
import { DEFAULT_STUDIO_PREFS, sanitizeNewChatModelPref } from '../../studio/shared/prefs-schema.mjs';
import {
  isTargetAlreadySelected, isUsableOption, normalizeRoutePathname, resolveNewChatModelTarget, resolveNewChatScope,
} from '../../studio/shared/new-chat-model-rules.mjs';

export { isTargetAlreadySelected, resolveNewChatModelTarget, resolveNewChatScope };

export function createNewChatDefaultsRuntime({ rt, studioPrefs, modelApi, getLocation, getStore, onApplied } = {}) {
  let disposed = false;
  let applying = false;
  let wasOnHome = false;
  let visitSeq = 0;
  let manualPickedVisitSeq = 0;
  let lastObservedSig = '';
  let lastAppliedTargetKey = '';
  let appliedDraftKey = '';
  let missedCatalogSig = '';
  let subscribedStore = null;
  let unsubStore = null;
  let unsubPrefs = null;

  function readSelectionSig(store, api) {
    // Prefer authoritative Redux modelSelection over synthesized Redux-fallback selectedModel,
    // while also including native api.selectedModel so native switches without ms.default writes are detected.
    let reduxSig = '';
    if (store && isCallable(store.getState)) {
      try {
        const ms = store.getState()?.modelSelection;
        const def = ms?.default;
        if (isRecord(def) && def.model !== undefined && def.model !== null) {
          const customKey = def.customLabel ? `:${def.customLabel}` : '';
          const orchDraft = ms?.orchestratorByConversation?.[''];
          const orchKey = orchDraft !== undefined && orchDraft !== null && orchDraft !== '' ? String(orchDraft) : '0';
          reduxSig = `${String(def.model)}${customKey}|${orchKey}`;
        }
      } catch {}
    }
    let nativeSig = '';
    if (api && !api.isReduxFallback && isRecord(api.selectedModel)) {
      const sel = api.selectedModel;
      const modelKey = sel.value !== undefined && sel.value !== null ? String(sel.value) : lowerText(sel.modelId || sel.label);
      if (modelKey) {
        const customKey = sel.customLabel ? `:${sel.customLabel}` : '';
        const pickVal = api.orchestratorPick?.model;
        const orchKey = pickVal !== undefined && pickVal !== null && pickVal !== '' ? String(pickVal) : '0';
        nativeSig = `${modelKey}${customKey}|${orchKey}`;
      }
    }
    if (reduxSig && nativeSig) return reduxSig === nativeSig ? reduxSig : `${reduxSig}::${nativeSig}`;
    return nativeSig || reduxSig;
  }

  function buildCatalogSig(api) {
    const optSig = (o) => `${o?.value ?? ''}:${lowerText(o?.modelId)}:${trimText(o?.label)}:${o?.customLabel || ''}`;
    const usableOpts = asList(api?.modelOptions).filter(isUsableOption).map(optSig).join('|');
    const usableCustom = asList(api?.customModels).filter(isUsableOption).map(optSig).join('|');
    const usablePlanners = asList(api?.orchestratorPlanners).filter(isUsableOption).map(optSig).join('|');
    const hasDynPick = isCallable(api?.orchestratorPick?.select) ? '1' : '0';
    const defPlanner = api?.orchestratorDefaultPlanner ? optSig(api.orchestratorDefaultPlanner) : '';
    return `${usableOpts}#${usableCustom}#${usablePlanners}#${hasDynPick}#${defPlanner}`;
  }

  function resolveLocation(snapshot) {
    if (isCallable(getLocation)) {
      try {
        const loc = getLocation();
        if (isRecord(loc)) {
          return { pathname: asText(loc.pathname), search: loc.search ?? '' };
        }
      } catch {}
    }
    if (isRecord(snapshot) && ('pathname' in snapshot || 'search' in snapshot)) {
      return { pathname: asText(snapshot.pathname), search: snapshot.search ?? '' };
    }
    if (typeof location !== 'undefined' && location) {
      return { pathname: asText(location.pathname), search: asText(location.search) };
    }
    return { pathname: '', search: '' };
  }

  function resolveStore() {
    if (isCallable(getStore)) {
      try { return getStore() || null; } catch { return null; }
    }
    try {
      const resolver = rt?.projects?.resolveProjectsStoreAndBindings;
      const resolved = isCallable(resolver) ? resolver() : null;
      return resolved?.store || null;
    } catch {
      return null;
    }
  }

  function ensureStoreSubscription(store) {
    if (disposed || !store || !isCallable(store.subscribe)) return;
    if (subscribedStore === store) return;
    if (unsubStore) {
      try { unsubStore(); } catch {}
      unsubStore = null;
    }
    subscribedStore = store;
    try {
      const unsub = store.subscribe(() => {
        if (!disposed) sync();
      });
      if (isCallable(unsub)) unsubStore = unsub;
    } catch {
      subscribedStore = null;
    }
  }

  function readPrefValue(scope) {
    const prefs = (isCallable(studioPrefs?.get) ? studioPrefs.get() : null) || DEFAULT_STUDIO_PREFS;
    const key = scope === 'project' ? 'newChatProjectModel' : 'newChatStandaloneModel';
    const raw = isRecord(prefs) && key in prefs ? prefs[key] : DEFAULT_STUDIO_PREFS[key];
    return sanitizeNewChatModelPref(raw, '');
  }

  function sync(locationHint = null) {
    if (disposed || applying) return false;

    const store = resolveStore();
    if (store) ensureStoreSubscription(store);

    const loc = resolveLocation(locationHint);
    const isHome = normalizeRoutePathname(loc.pathname) === '/';
    if (!isHome) {
      wasOnHome = false;
      manualPickedVisitSeq = 0;
      lastObservedSig = '';
      lastAppliedTargetKey = '';
      appliedDraftKey = '';
      missedCatalogSig = '';
      return false;
    }

    if (!wasOnHome) {
      wasOnHome = true;
      visitSeq += 1;
      manualPickedVisitSeq = 0;
      lastObservedSig = '';
      lastAppliedTargetKey = '';
    }

    if (manualPickedVisitSeq === visitSeq) return false;

    const api = modelApi?.discoverModelSelectorApi?.();
    const curSelectionSig = readSelectionSig(store, api);
    if (curSelectionSig) {
      if (!lastObservedSig) {
        lastObservedSig = curSelectionSig;
      } else if (curSelectionSig !== lastObservedSig) {
        const caughtUp = Boolean(
          lastAppliedTargetKey &&
          !curSelectionSig.includes('::') &&
          curSelectionSig.split('|')[0].split(':')[0] === lastAppliedTargetKey
        );
        lastObservedSig = curSelectionSig;
        lastAppliedTargetKey = '';
        if (!caughtUp) {
          manualPickedVisitSeq = visitSeq;
          return false;
        }
      }
    }

    let resourceSelector = null;
    if (store && isCallable(store.getState)) {
      try {
        resourceSelector = store.getState()?.newConvoResourceSelector ?? null;
      } catch {}
    }

    const scopeInfo = resolveNewChatScope({
      pathname: loc.pathname,
      search: loc.search,
      resourceSelector,
    });
    if (!scopeInfo) return false;

    const prefVal = readPrefValue(scopeInfo.scope);
    const draftKey = `${visitSeq}|${scopeInfo.scope}|${scopeInfo.projectId}|${prefVal}`;
    if (draftKey === appliedDraftKey) return false;

    if (!prefVal) {
      appliedDraftKey = draftKey;
      missedCatalogSig = '';
      return false;
    }

    if (!api || !isArray(api.modelOptions) || api.modelOptions.length === 0) {
      return false;
    }

    const catalogSig = buildCatalogSig(api);
    const missKey = `${draftKey}::${catalogSig}`;
    if (missedCatalogSig === missKey) return false;

    const resolved = resolveNewChatModelTarget(api, prefVal, modelApi);
    if (!resolved) {
      missedCatalogSig = missKey;
      return false;
    }

    let didApply = false;
    applying = true;
    try {
      if (!isTargetAlreadySelected(api, resolved, modelApi)) {
        modelApi?.applyModelSelectionOption?.(api, resolved.opt, resolved.plannerOpt);
        didApply = true;
      }
      if (didApply) {
        const afterSig = readSelectionSig(store, api);
        const targetKey = resolved.opt.value !== undefined && resolved.opt.value !== null
          ? String(resolved.opt.value)
          : lowerText(resolved.opt.modelId || resolved.opt.label);
        lastObservedSig = afterSig || lastObservedSig;
        lastAppliedTargetKey = targetKey && (!afterSig || afterSig.includes('::') || afterSig.split('|')[0].split(':')[0] !== targetKey)
          ? targetKey
          : '';
      }
      appliedDraftKey = draftKey;
      missedCatalogSig = '';
    } finally {
      applying = false;
    }

    if (didApply && isCallable(onApplied)) {
      try {
        onApplied({
          scope: scopeInfo.scope,
          projectId: scopeInfo.projectId,
          pref: prefVal,
          resolved,
          draftKey,
        });
      } catch {}
    }
    return didApply;
  }

  if (isCallable(studioPrefs?.subscribe)) {
    try {
      const unsub = studioPrefs.subscribe(() => {
        if (!disposed) sync();
      });
      if (isCallable(unsub)) unsubPrefs = unsub;
    } catch {}
  }

  function read(snapshot) {
    if (disposed) return null;
    return resolveLocation(snapshot);
  }

  function write(snapshot, plan) {
    if (disposed) return;
    sync(plan || snapshot);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (unsubStore) {
      try { unsubStore(); } catch {}
      unsubStore = null;
    }
    subscribedStore = null;
    if (unsubPrefs) {
      try { unsubPrefs(); } catch {}
      unsubPrefs = null;
    }
    wasOnHome = false;
    manualPickedVisitSeq = 0;
    lastObservedSig = '';
    lastAppliedTargetKey = '';
    appliedDraftKey = '';
    missedCatalogSig = '';
  }

  return {
    topics: ['route', 'composer', 'prefs'],
    read,
    write,
    sync,
    dispose,
  };
}
