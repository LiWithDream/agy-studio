/**
 * Pure L0 scope & model matching rules for scoped new-chat defaults.
 * Zero DOM / node:* dependencies.
 */
import { parseNewChatModelPref } from './prefs-schema.mjs';

const EFFORT_LABEL_RE = /^(.*?)\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;
const EFFORT_NORM = {
  off: 'Off', minimal: 'Minimal', low: 'Low', med: 'Medium', medium: 'Medium',
  high: 'High', xhigh: 'XHigh', extra: 'XHigh', 'extra-high': 'XHigh', 'extra high': 'XHigh', max: 'Max',
};
const asList = (v) => (Array.isArray(v) ? v : []);
const asText = (v) => (v == null ? '' : String(v));
const trimText = (v) => asText(v).trim();
const lowerText = (v) => trimText(v).toLowerCase();
const isCallable = (v) => typeof v === 'function';
const isRecord = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isPlainObject = (v) => {
  if (!isRecord(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null || Object.getPrototypeOf(proto) === null;
};

export const normalizeRoutePathname = (pathname) => trimText(pathname).replace(/\/+$/, '') || '/';
export const isUsableOption = (o) => Boolean(o && !o.disabled && !o.isDisabled && o.isAvailable !== false && trimText(o.label));

function extractUrlProject(search) {
  if (!search) return '';
  if (typeof search === 'string') {
    const t = search.trim();
    if (!t) return '';
    try { return trimText(new URLSearchParams(t.startsWith('?') ? t.slice(1) : t).get('project')); } catch { return ''; }
  }
  if (isCallable(search.get)) { try { return trimText(search.get('project')); } catch { return ''; } }
  return isRecord(search) && 'project' in search ? trimText(search.project) : '';
}

export function resolveNewChatScope({ pathname, search, resourceSelector } = {}) {
  if (normalizeRoutePathname(pathname) !== '/') return null;
  const urlProject = extractUrlProject(search);
  if (urlProject) return urlProject === 'outside-of-project' ? { scope: 'standalone', projectId: '' } : { scope: 'project', projectId: urlProject };
  if (!isPlainObject(resourceSelector)) return null;
  if (resourceSelector.isPseudoProjectSelected === true || resourceSelector.isMagicWorkspaceSelected === true) return { scope: 'standalone', projectId: '' };
  if (resourceSelector.lastLocalSelection?.kind && resourceSelector.lastLocalSelection.kind !== 'project') return { scope: 'standalone', projectId: '' };
  const lastProjectId = resourceSelector.lastSelectedProjectId ? trimText(resourceSelector.lastSelectedProjectId) : '';
  return lastProjectId && lastProjectId !== 'outside-of-project' ? { scope: 'project', projectId: lastProjectId } : { scope: 'standalone', projectId: '' };
}

function fallbackIsOrchestratorModelOpt(opt) {
  if (!opt) return false;
  const id = typeof opt.modelId === 'string' ? opt.modelId : '';
  return id === 'gemini-pro-coordinator' || id === 'gemini-pro-orchestrator' || id.startsWith('gemini-pro-orchestrator-') || /orchestrator|编排器/i.test(asText(opt.label));
}

function fallbackParseModelLabelEffort(rawLabel) {
  const norm = asText(rawLabel).replace(/编排器\s*\(([^)]+)\)/g, 'Orchestrator ($1)').replace(/\s*\(Extra High\)\s*$/i, ' (XHigh)');
  const m = norm.match(EFFORT_LABEL_RE);
  return { baseName: m ? m[1].trim() : norm.trim(), effort: m ? EFFORT_NORM[m[2].toLowerCase()] || m[2] : null };
}

const normalizeEffort = (raw) => EFFORT_NORM[lowerText(raw).replace(/\s+/g, ' ')] || null;
const normalizeLabelForMatch = (raw) => trimText(raw).replace(/\s+/g, ' ').replace(/编排器\s*\(([^)]+)\)/g, 'Orchestrator ($1)').replace(/\(\s*(?:extra\s+high|extra|xhigh)\s*\)/gi, '(XHigh)').toLowerCase();
const tokenizeBase = (raw) => lowerText(raw).split(/[^a-z0-9]+/).filter(Boolean);
const tokensEqual = (a, b) => a.length > 0 && a.length === b.length && a.every((x, i) => x === b[i]);

function extractBaseAndEffort(raw, parseEffortFn) {
  const text = trimText(raw);
  if (!text) return { tokens: [], effort: null };
  const parsed = isCallable(parseEffortFn) ? parseEffortFn(text) : fallbackParseModelLabelEffort(text);
  let base = trimText(parsed?.baseName || text);
  let effort = normalizeEffort(parsed?.effort);
  if (!effort) {
    const m = base.match(/^(.*?)[\s_-]+(extra[\s_-]+high|xhigh|extra|medium|med|minimal|high|low|max|off)$/i);
    if (m && trimText(m[1])) { base = trimText(m[1]); effort = normalizeEffort(m[2].replace(/[_]+/g, '-')); }
  }
  return { tokens: tokenizeBase(base), effort };
}

function findMatchingOption(list, target, parseEffortFn) {
  const needle = trimText(target);
  if (!needle || !Array.isArray(list) || !list.length) return null;
  const lo = needle.toLowerCase();
  const direct = list.find((o) => lowerText(o?.modelId) === lo) || list.find((o) => lowerText(o?.label) === lo);
  if (direct) return direct;
  const norm = normalizeLabelForMatch(needle);
  const byNorm = list.find((o) => normalizeLabelForMatch(o?.label) === norm);
  if (byNorm) return byNorm;
  const tp = extractBaseAndEffort(needle, parseEffortFn);
  if (!tp.tokens.length) return null;
  for (const o of list) {
    const lp = extractBaseAndEffort(o?.label, parseEffortFn);
    if (tokensEqual(lp.tokens, tp.tokens) && lp.effort === tp.effort) return o;
    if (o?.modelId) {
      const ip = extractBaseAndEffort(o.modelId, parseEffortFn);
      if (tokensEqual(ip.tokens, tp.tokens) && ip.effort === tp.effort) return o;
    }
  }
  return null;
}

function matchStaticOrchestratorOption(orchOpts, target, parseEffortFn) {
  const clean = trimText(target);
  if (!clean) return null;
  if (clean.toLowerCase() === 'default') return orchOpts[0] || null;
  const direct = findMatchingOption(orchOpts, clean, parseEffortFn);
  if (direct) return direct;
  const targetTokens = new Set(tokenizeBase(clean));
  if (!targetTokens.size) return null;
  const generic = new Set(['orchestrator', 'coordinator', 'default', 'low', 'medium', 'high', 'xhigh', 'extra', 'max']);
  let bestOpt = null, bestScore = 0;
  for (const opt of orchOpts) {
    const tags = [asText(opt?.label).match(/\(([^)]+)\)/)?.[1], asText(opt?.modelId).match(/^gemini-pro-orchestrator-(.+)$/i)?.[1]].filter(Boolean);
    for (const rawTag of tags) {
      const tt = tokenizeBase(rawTag).filter((t) => !generic.has(t));
      if (tt.length > bestScore && tt.every((t) => targetTokens.has(t))) { bestOpt = opt; bestScore = tt.length; }
    }
  }
  return bestOpt;
}

export function resolveNewChatModelTarget(api, rawPref, modelApi = null) {
  const parsed = parseNewChatModelPref(rawPref);
  if (!parsed.enabled || !isRecord(api)) return null;
  const usable = asList(api.modelOptions).filter(isUsableOption).concat(asList(api.customModels).filter(isUsableOption));
  if (!usable.length) return null;
  const isOrch = isCallable(modelApi?.isOrchestratorModelOpt) ? modelApi.isOrchestratorModelOpt : fallbackIsOrchestratorModelOpt;
  const parseEffortFn = isCallable(modelApi?.parseModelLabelEffort) ? modelApi.parseModelLabelEffort : fallbackParseModelLabelEffort;
  if (parsed.orchestrator) {
    const orchOpts = usable.filter((o) => isOrch(o));
    if (!orchOpts.length) return null;
    const planners = asList(api.orchestratorPlanners).filter(isUsableOption);
    if (planners.length > 0 && isCallable(api.orchestratorPick?.select)) {
      const rootOpt = api.selectedModel && isOrch(api.selectedModel) && isUsableOption(api.selectedModel) ? api.selectedModel : orchOpts[0];
      const plannerOpt = parsed.target.toLowerCase() === 'default'
        ? (api.orchestratorDefaultPlanner && isUsableOption(api.orchestratorDefaultPlanner) ? api.orchestratorDefaultPlanner : planners[0])
        : findMatchingOption(planners, parsed.target, parseEffortFn);
      return plannerOpt ? { opt: rootOpt, plannerOpt, orchestrator: true } : null;
    }
    const matchedOrch = matchStaticOrchestratorOption(orchOpts, parsed.target, parseEffortFn);
    return matchedOrch ? { opt: matchedOrch, plannerOpt: null, orchestrator: true } : null;
  }
  const matched = findMatchingOption(usable.filter((o) => !isOrch(o)), parsed.target, parseEffortFn);
  return matched ? { opt: matched, plannerOpt: null, orchestrator: false } : null;
}

function sameOption(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.value !== undefined && b.value !== undefined && a.value === b.value) return true;
  const aId = lowerText(a.modelId), bId = lowerText(b.modelId);
  if (aId && bId && aId === bId) return true;
  const aLbl = lowerText(a.label), bLbl = lowerText(b.label);
  return Boolean(aLbl && bLbl && aLbl === bLbl);
}

export function isTargetAlreadySelected(api, resolved, modelApi = null) {
  if (!isRecord(api) || !isRecord(resolved) || !resolved.opt || !sameOption(api.selectedModel, resolved.opt)) return false;
  if (resolved.orchestrator && resolved.plannerOpt) {
    const planners = asList(api.orchestratorPlanners).filter(isUsableOption);
    const active = isCallable(modelApi?.resolveActiveOrchestratorPlanner) ? modelApi.resolveActiveOrchestratorPlanner(api, planners) : null;
    if (active) return sameOption(active, resolved.plannerOpt);
    const pick = api.orchestratorPick?.model;
    if (pick !== undefined && pick !== null && pick !== 0 && pick !== '') {
      if (isRecord(pick)) return sameOption(pick, resolved.plannerOpt);
      if (resolved.plannerOpt.value !== undefined && pick === resolved.plannerOpt.value) return true;
      const opt = planners.find((p) => (p.value !== undefined && p.value === pick) || lowerText(p.modelId) === lowerText(pick));
      return opt ? sameOption(opt, resolved.plannerOpt) : false;
    }
    return api.orchestratorDefaultPlanner ? sameOption(api.orchestratorDefaultPlanner, resolved.plannerOpt) : false;
  }
  return true;
}
