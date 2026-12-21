/**
 * Model catalog & selection helpers for Remote Tap.
 * zero DOM mutations.
 */
import { pageElement, readAttr, ATTR_CASCADE_ID, SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE } from '../core/dom.mjs';
import { asList, asText, hasDocument, hasWindow, isArray, isCallable, isFiniteNumber, isNumeric, isString, readText, isRecord } from '../core/env.mjs';
import { sanitizeSlashCommands, toJsonSafe, errorResult } from './remote-tap-helpers.mjs';

const EFFORT_LABEL_RE = /^(.*?)\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;
const EFFORT_NORM = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', extra: 'XHigh', max: 'Max' };
const EFFORT_DISPLAY = { XHigh: 'Extra' };

export function parseEffortSuffix(rawLabel) {
  const normalized = asText(rawLabel) .replace(/编排器\s*\(([^)]+)\)/g, 'Orchestrator ($1)')
    .replace(/\s*\(Extra High\)\s*$/i, ' (XHigh)');
  const m = normalized.match(EFFORT_LABEL_RE), baseName = m ? m[1].trim() : normalized.trim();
  const effort = m ? EFFORT_NORM[m[2].toLowerCase()] || m[2] : null;
  return { baseName, effort };
}

export function formatDisplayEffort(effort) { return (effort && EFFORT_DISPLAY[effort]) || effort || ''; }

export function readReduxModelOptions(st) {
  const cfgData = st?.userStatus?.cascadeModelConfigData || null;
  const rawCfgs = asList(cfgData?.clientModelConfigs), modelOptions = [];
  for (const c of rawCfgs) {
    if (!c || !c.label) continue;
    const val = c.modelOrAlias?.choice ? c.modelOrAlias.choice.value : c.value;
    if (val === undefined || val === null) continue;
    modelOptions.push({
      label: String(c.label), value: val, modelId: asText(c.modelId), disabled: Boolean(c.disabled), customLabel: '',
    });
  }
  const rawCustom = isArray(st?.customModels?.models) ? st.customModels.models : asList(st?.customModels);
  const customModels = [];
  for (const c of rawCustom) {
    if (!c || !c.label || c.value === undefined || c.value === null) continue;
    customModels.push({
      label: String(c.label), value: c.value, modelId: asText(c.modelId), disabled: Boolean(c.disabled),
      customLabel: String(c.label),
    });
  }
  return { modelOptions, customModels };
}

function isOrchestratorOption(opt, modelApi = null) {
  if (!opt) return false;
  if (isCallable(modelApi?.isOrchestratorModelOpt)) return Boolean(modelApi.isOrchestratorModelOpt(opt));
  const id = isString(opt.modelId) ? opt.modelId : '';
  if (id === 'gemini-pro-coordinator' || id === 'gemini-pro-orchestrator' || id.startsWith('gemini-pro-orchestrator-')) {
    return true;
  }
  return /orchestrator|编排器/i.test(asText(opt.label));
}

export function createTapModelController({ modelApi, locateHandles, safeCall, discoverSlashCommandItems, uuidRe, onManualModelPick = null }) {
  function normalizeModelCatalog(store, cid = '') {
    const st = safeCall(() => store.getState()) || {};
    const api = safeCall(() => modelApi?.discoverModelSelectorApi?.()) || null;
    const familiesOut = [], ms = st.modelSelection || {};
    const convPick = (cid && ms.byConversation && ms.byConversation[cid]) || ms.default || null;
    const convOrch =
      cid && ms.orchestratorByConversation && ms.orchestratorByConversation[cid] !== undefined
        ? ms.orchestratorByConversation[cid]
        : ms.orchestratorByConversation?.[''];
    let fallbackSelected = null;
    if (api && isCallable(modelApi?.buildModelCatalog)) {
      const cat = safeCall(() => modelApi.buildModelCatalog(api));
      if (cat && (isArray(cat.primaryFamilies) || isArray(cat.moreFamilies))) {
        const pushFamily = (fam, group) => {
          if (!fam || !isArray(fam.variants) || !fam.variants.length) return;
          const variants = [];
          for (const v of fam.variants) {
            const opt = v?.opt;
            if (!opt || opt.disabled || opt.value === undefined || opt.value === null) continue;
            const plannerOpt = v.plannerOpt || null, effort = v.effort || null;
            variants.push({
              effort, displayEffort: formatDisplayEffort(effort),
              label: String(plannerOpt?.label || opt.label || fam.baseName), value: toJsonSafe(opt.value),
              customLabel: asText(opt.customLabel),
              plannerValue: plannerOpt && plannerOpt.value !== undefined ? toJsonSafe(plannerOpt.value) : null,
              modelId: asText(plannerOpt?.modelId || opt.modelId),
            });
          }
          if (variants.length > 0) {
            familiesOut.push({
              baseName: String(fam.baseName || variants[0].label), group,
              isOrchestrator: Boolean(fam.isOrchestratorFamily || group === 'orch'), variants,
            });
          }
        };
        for (const f of cat.primaryFamilies || []) pushFamily(f, 'primary');
        for (const entry of cat.moreFamilies || []) {
          pushFamily(entry?.fam || entry, entry?.group === 'orch' ? 'orch' : 'other');
        }
        if (cat.activeFamily && cat.activeVariant?.opt) {
          const ao = cat.activeVariant.opt, ap = cat.activeVariant.plannerOpt || null;
          const eff = cat.activeVariant.effort || null;
          fallbackSelected = {
            label: String(ap?.label || ao.label || cat.activeFamily.baseName),
            baseName: asText(cat.activeFamily.baseName), effort: eff, displayEffort: formatDisplayEffort(eff),
            value: toJsonSafe(ao.value), customLabel: asText(ao.customLabel),
            modelId: asText(ap?.modelId || ao.modelId),
            isOrchestrator: Boolean(cat.activeFamily.isOrchestratorFamily),
            plannerValue: ap && ap.value !== undefined ? toJsonSafe(ap.value) : null,
            plannerLabel: ap?.label ? String(ap.label) : '',
          };
        }
      }
    }

    if (familiesOut.length === 0) {
      const { modelOptions, customModels } = readReduxModelOptions(st);
      const merged = modelOptions.concat(customModels).filter((o) => !o.disabled);
      const famMap = new Map();
      for (const opt of merged) {
        const parsed = parseEffortSuffix(opt.label), base = parsed.baseName || opt.label;
        if (!famMap.has(base)) {
          famMap.set(base, {
            baseName: base, group: /orchestrator|编排器/i.test(base) ? 'orch' : 'primary',
            isOrchestrator: /orchestrator|编排器/i.test(base), variants: [],
          });
        }
        famMap.get(base).variants.push({
          effort: parsed.effort, displayEffort: formatDisplayEffort(parsed.effort), label: opt.label,
          value: toJsonSafe(opt.value), customLabel: opt.customLabel || '', plannerValue: null,
          modelId: opt.modelId || '',
        });
      }
      for (const fam of famMap.values()) familiesOut.push(fam);
    }
    let selected = null;
    const convModelVal = isRecord(convPick) ? convPick.model : convPick;
    const convCustomLbl = isRecord(convPick) ? asText(convPick.customLabel) : '';
    const convOrchVal = isRecord(convOrch) ? convOrch.model : convOrch;
    if (convModelVal !== undefined && convModelVal !== null) {
      for (const fam of familiesOut) {
        for (const v of fam.variants) {
          const valMatch = v.value === convModelVal || String(v.value) === String(convModelVal);
          const customOk = !convCustomLbl || v.customLabel === convCustomLbl || v.label === convCustomLbl;
          const plannerOk =
            !fam.isOrchestrator || convOrchVal === undefined || convOrchVal === null || convOrchVal === 0 ||
            v.plannerValue === convOrchVal ||
            String(v.plannerValue) === String(convOrchVal);
          if (valMatch && customOk && plannerOk) {
            selected = {
              label: v.label, baseName: fam.baseName, effort: v.effort, displayEffort: v.displayEffort,
              value: v.value, customLabel: v.customLabel, modelId: v.modelId, isOrchestrator: fam.isOrchestrator,
              plannerValue: v.plannerValue, plannerLabel: fam.isOrchestrator ? v.label : '',
            };
            break;
          }
        }
        if (selected) break;
      }
    }

    if (!selected) {
      if (fallbackSelected) { selected = fallbackSelected; } else if (familiesOut.length > 0 && familiesOut[0].variants.length > 0) {
        const f0 = familiesOut[0], v0 = f0.variants[0];
        selected = {
          label: v0.label, baseName: f0.baseName, effort: v0.effort, displayEffort: v0.displayEffort,
          value: v0.value, customLabel: v0.customLabel, modelId: v0.modelId, isOrchestrator: f0.isOrchestrator,
          plannerValue: v0.plannerValue, plannerLabel: f0.isOrchestrator ? v0.label : '',
        };
      }
    }
    return { ok: true, cascadeId: cid || '', selected, families: familiesOut };
  }

  function listModels(payload = {}) {
    const rawCid = readText(payload?.cascadeId);
    if (rawCid && !uuidRe.test(rawCid)) { return errorResult('invalid_cascade_id'); }
    let { store } = locateHandles();
    if (!store) ({ store } = locateHandles(true));
    if (!store) return errorResult('store_unavailable');
    const catalog = normalizeModelCatalog(store, rawCid);
    return { ...catalog, slashCommands: sanitizeSlashCommands(discoverSlashCommandItems()) };
  }

  function selectModel(payload = {}) {
    const rawCid = readText(payload?.cascadeId);
    if (rawCid && !uuidRe.test(rawCid)) { return errorResult('invalid_cascade_id'); }
    const targetModel = payload?.model;
    const validTarget =
      (isNumeric(targetModel) && isFiniteNumber(targetModel)) ||
      (isString(targetModel) && targetModel.trim().length > 0 && targetModel.trim().length <= 128);
    if (!validTarget) return errorResult('invalid_model');
    const customLabel = isString(payload?.customLabel) ? payload.customLabel.trim().slice(0, 128) : '';
    const hasPlanner = payload?.plannerModel !== undefined && payload?.plannerModel !== null && payload?.plannerModel !== '';
    const plannerTarget = payload?.plannerModel;
    if (hasPlanner) {
      const validPlanner =
        (isNumeric(plannerTarget) && isFiniteNumber(plannerTarget)) ||
        (isString(plannerTarget) && plannerTarget.trim().length > 0 && plannerTarget.trim().length <= 128);
      if (!validPlanner) return errorResult('invalid_planner_model');
    }
    let { store } = locateHandles();
    if (!store) ({ store } = locateHandles(true));
    if (!store || !isCallable(store.dispatch)) return errorResult('store_unavailable');
    const st = safeCall(() => store.getState()) || {};
    const api = safeCall(() => modelApi?.discoverModelSelectorApi?.()) || null;
    const reduxOpts = readReduxModelOptions(st);
    const allOpts = [] .concat(isArray(api?.modelOptions) ? api.modelOptions : reduxOpts.modelOptions)
      .concat(isArray(api?.customModels) ? api.customModels : reduxOpts.customModels)
      .filter((o) => o && !o.disabled);

    const sameModel = (o, val) => o.value === val || String(o.value) === String(val) || o.modelId === val;
    const matched = (customLabel && allOpts.find((o) => sameModel(o, targetModel) && (o.customLabel === customLabel || o.label === customLabel)))
      || allOpts.find((o) => sameModel(o, targetModel)) || null;
    if (!matched) return errorResult('model_not_found');
    let matchedPlanner = null;
    if (hasPlanner) {
      if (!isOrchestratorOption(matched, modelApi)) return errorResult('incompatible_planner_model');
      const plannerPool = isArray(api?.orchestratorPlanners) ? api.orchestratorPlanners.filter((o) => o && !o.disabled) : allOpts;
      matchedPlanner = plannerPool.find((o) => sameModel(o, plannerTarget)) || null;
      if (!matchedPlanner) return errorResult('model_not_found');
    }
    const selCid = hasDocument() ? readAttr(pageElement(SEL_CONVERSATION_ROW_SIDEBAR_SELECTED_TRUE), ATTR_CASCADE_ID) : '';
    const isActivePane =
      !rawCid ||
      (hasWindow() &&
        ((isString(window.location?.pathname) && window.location.pathname.includes(rawCid)) ||
          window.__ag_watched_cascade_id === rawCid ||
          selCid === rawCid));
    let appliedViaNative = false;
    if (isActivePane && api && isCallable(modelApi?.applyModelSelectionOption)) {
      try { modelApi.applyModelSelectionOption(api, matched, matchedPlanner); appliedViaNative = true; } catch {}
    }
    if (!appliedViaNative || api?.isReduxFallback || rawCid) {
      if (matchedPlanner) {
        store.dispatch({
          type: 'modelSelection/orchestratorModelPicked',
          payload: { ...(rawCid ? { cascadeId: rawCid, conversationId: rawCid } : {}), model: matchedPlanner.value },
        });
      }
      store.dispatch({
        type: 'modelSelection/modelPicked',
        payload: {
          ...(rawCid ? { cascadeId: rawCid, conversationId: rawCid } : {}),
          model: matched.value,
          ...(matched.customLabel || customLabel ? { customLabel: matched.customLabel || customLabel } : {}),
        },
      });
    }
    const catalog = normalizeModelCatalog(store, rawCid);
    if (rawCid && isCallable(onManualModelPick)) {
      try { onManualModelPick({ cascadeId: rawCid, selected: catalog.selected }); } catch {}
    }
    return { ok: true, cascadeId: rawCid || '', selected: catalog.selected, catalog };
  }

  return { normalizeModelCatalog, listModels, selectModel };
}
