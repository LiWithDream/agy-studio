/**
 * Delegated DOM Click & Change Event Wiring for AGY Studio Unified Settings Root.
 */
import {
  SEL_MS_CODEX_INPUT_API_KEY, SEL_MS_GEMINI_INPUT_API_KEY, loadAppearancePresetsIfNeeded, loadGitWorkflowStatusIfNeeded,
  loadGeminiConfigIfNeeded, buildCodexFormDraft, ensureCodexForm, captureCodexFormInputs, restoreCodexApiKey,
  restoreGeminiApiKey, clearSensitiveSettingsDrafts, formatCodexSaveError, loadCodexStatusIfNeeded,
} from './form-state.mjs';
import { dispatchWindowCustomEvent as emitWindowEvent, rpcReady } from '../../core/ui-helpers.mjs';
import {
  appendNode, bindEvent, findAll, findOne, hasAttr, nearest, newElement, readAttr, unbindEvent, writeAttr,
  ATTR_AG_UX_LANG, ATTR_ARIA_CHECKED, ATTR_MS_CODEX_EFFORT, ATTR_MS_CODEX_MODE, ATTR_MS_CODEX_MODEL, ATTR_MS_HOST,
  ATTR_MS_REMOTE_PAIR_ROLE, ATTR_MS_REMOTE_PAIR_TTL, ATTR_MS_REMOTE_PROXY_LOC, ATTR_MS_REMOTE_TRANSPORT,
  ATTR_MS_WF_PROJ_MODE, ATTR_MS_WF_PROJ_REMOTE_KILL, ATTR_OPEN, EVENT_CODEX_STATUS_UPDATED,
} from '../../core/dom.mjs';
import { resolveActiveWorkspacePath, asList, asText, isArray, isCallable, isFiniteNumber, isNumeric, isRecord, isString, trimText } from '../../core/env.mjs';
import { isSameRepoAllowlistPath, normalizeRepoAllowlistPath } from '../../../studio/shared/prefs-schema.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';
import { setAppearanceRangeVar } from '../appearance.mjs';
import { PREVIEW_SAMPLE_GROUPS, buildDefaultPreviewSelectionMap } from './constants.mjs';
import { handleRemoteSettingsClick, handleRemoteSettingsInput, loadRemoteControlStatusIfNeeded, stopRemotePairingTimer } from './remote-events.mjs';
import { handleUpdateSettingsClick, loadStudioVersionInfoIfNeeded, stopUpdateStatusPolling } from './update-events.mjs';

const ATTR_MS_SEG_KEY = 'data-ms-seg-key', ATTR_MS_SEG_KIND = 'data-ms-seg-kind';
const ATTR_MS_SEG_VAL = 'data-ms-seg-val', ATTR_MS_WP = 'data-ms-wp';
const UI_AGY_AP_DROP_ACTIVE = 'agy-ap-drop-active';

export {
  loadAppearancePresetsIfNeeded, loadGitWorkflowStatusIfNeeded, loadGeminiConfigIfNeeded, restoreGeminiApiKey,
  clearSensitiveSettingsDrafts, loadCodexStatusIfNeeded,
  loadRemoteControlStatusIfNeeded, loadStudioVersionInfoIfNeeded, stopRemotePairingTimer, stopUpdateStatusPolling,
};

const MAX_AP_BYTES = 8 * 1024 * 1024, AP_MIME_RE = /^image\/(?:png|jpe?g|webp)$/i;
const AP_EXT_RE = /\.(?:png|jpe?g|webp)$/i, AP_DROP_SELECTOR = '.agy-ap-preview, .agy-ap-grid';
const RADIO_NAV_KEYS = new Set(['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']);
const TAB_NAV_KEYS = new Set(['ArrowRight', 'ArrowLeft', 'Home', 'End']);
const previewControls = [
  ['data-ms-fx-model', 'fxPreviewModel', value => value && PREVIEW_SAMPLE_GROUPS[value]],
];
const SINGLE_FOCUS_ATTRS = [
  ATTR_MS_WP, 'data-ms-fx-model', ATTR_MS_CODEX_MODE, ATTR_MS_CODEX_MODEL,
  ATTR_MS_CODEX_EFFORT, ATTR_MS_REMOTE_TRANSPORT, ATTR_MS_REMOTE_PROXY_LOC, ATTR_MS_REMOTE_PAIR_ROLE,
  ATTR_MS_REMOTE_PAIR_TTL,
];
const cssEsc = (v) => String(v).replace(/["\\]/g, '\\$&');
const isZhLangDoc = () => /^zh/i.test(asText(readAttr(document.documentElement, ATTR_AG_UX_LANG)));

function readFileDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(asText(r.result));
    r.onerror = () => reject(new Error('read_failed'));
    r.readAsDataURL(file);
  });
}

function buildRadioFocusSelector(el) {
  if (!el?.getAttribute) return '';
  for (const attr of SINGLE_FOCUS_ATTRS) { const v = readAttr(el, attr); if (v) return `[${attr}="${cssEsc(v)}"]`; }
  const segKey = readAttr(el, ATTR_MS_SEG_KEY), segVal = readAttr(el, ATTR_MS_SEG_VAL);
  if (segKey && segVal !== null) {
    const kind = readAttr(el, ATTR_MS_SEG_KIND);
    return `${kind ? `[data-ms-seg-kind="${cssEsc(kind)}"]` : ''}[data-ms-seg-key="${cssEsc(segKey)}"][data-ms-seg-val="${cssEsc(segVal)}"]`;
  }
  const dir = readAttr(el, 'data-ms-wf-proj-dir');
  if (dir !== null) {
    for (const k of [ATTR_MS_WF_PROJ_MODE, ATTR_MS_WF_PROJ_REMOTE_KILL]) {
      const v = readAttr(el, k);
      if (v !== null) return `[data-ms-wf-proj-dir="${cssEsc(dir)}"][${k}="${cssEsc(v)}"]`;
    }
  }
  return '';
}

function stepNavIndex(key, cur, len, allowVert) {
  if (key === 'ArrowRight' || (allowVert && key === 'ArrowDown')) return (cur + 1) % len;
  if (key === 'ArrowLeft' || (allowVert && key === 'ArrowUp')) return (cur - 1 + len) % len;
  if (key === 'Home') return 0;
  if (key === 'End') return len - 1;
  return cur;
}

function isEditableTarget(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = asText(el.tagName).toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') return !['range', 'button', 'checkbox', 'radio', 'file', 'submit', 'reset'].includes(String(el.type || 'text').toLowerCase());
  return Boolean(nearest(el, '[contenteditable="true"], [contenteditable=""], [role="textbox"]'));
}

function isAppearanceViewActive(root) {
  if (!root?.isConnected || !findOne(root, '[data-ap-preview]')) return false;
  const drawer = nearest(root, '#agy-maga-settings-drawer');
  if (drawer && readAttr(drawer, ATTR_OPEN) !== '1') return false;
  const panel = nearest(root, '#ag-claude-ux-settings-panel');
  return !(panel && panel.hidden);
}

function extractTransferFile(transfer, { imageOnly = false } = {}) {
  if (!transfer) return null;
  const files = [];
  for (const f of transfer.files || []) if (f) files.push(f);
  if (!files.length) {
    for (const it of transfer.items || []) { const f = it?.kind === 'file' ? it.getAsFile?.() : null; if (f) files.push(f); }
  }
  if (!files.length) return null;
  const ok = files.find((f) => (f.type ? AP_MIME_RE.test(f.type) : AP_EXT_RE.test(f.name || '')));
  if (ok) return ok;
  return imageOnly ? files.find((f) => /^image\//i.test(f.type || '') || /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i.test(f.name || '')) || null : files[0];
}

const syncFleet = (on) => (rpcReady() ? desktopRpc.fleet.plugin.sync({ remove: on === false }, { timeoutMs: 5000 }).catch(() => null) : Promise.resolve(null));
const syncFastIo = (on) => {
  if (!rpcReady()) return Promise.resolve(null);
  const f = on !== false;
  return desktopRpc.studio.fastIo.sync({ remove: !f, enabled: f }, { timeoutMs: 5000 }).catch(() => null);
};
const isFastIoOk = (res, on) => Boolean(res?.ok && (on ? res.installed !== false : res.installed === false));

async function syncChangedPlugins(prev, after, { includeRemovals = false } = {}) {
  if (!rpcReady()) return { attempted: 0, failed: 0 };
  const checks = [];
  if (prev?.opusGateMode === 'off' && after?.opusGateMode !== 'off') checks.push(desktopRpc.opus.plugin.sync().then((r) => Boolean(r?.ok), () => false));
  if (prev?.autoCompactMode === 'off' && after?.autoCompactMode !== 'off') checks.push(desktopRpc.compact.plugin.sync().then((r) => Boolean(r?.ok), () => false));
  if ((prev?.anchorsMode === 'off' && after?.anchorsMode !== 'off') || (prev?.conversationMemoryEnabled === false && after?.conversationMemoryEnabled !== false)) {
    checks.push((desktopRpc.anchors?.plugin?.sync?.() || Promise.resolve(null)).then((r) => Boolean(r?.ok), () => false));
  }
  const pFleet = prev?.fleetDelegationEnabled !== false, aFleet = after?.fleetDelegationEnabled !== false;
  if (includeRemovals && pFleet !== aFleet) {
    checks.push(syncFleet(aFleet).then((r) => Boolean(r?.ok), () => false));
  }
  if (includeRemovals && (prev?.fastIoRulesEnabled !== false) !== (after?.fastIoRulesEnabled !== false)) {
    const aFast = after?.fastIoRulesEnabled !== false;
    checks.push(syncFastIo(aFast).then((r) => isFastIoOk(r, aFast), () => false));
  }
  if (!checks.length) return { attempted: 0, failed: 0 };
  const results = await Promise.all(checks);
  return { attempted: checks.length, failed: results.filter((ok) => !ok).length };
}

function isWriteFailed(res) {
  if (res === false) return true;
  if (!isRecord(res)) return false;
  return Boolean(res.ok === false || res.hostOk === false || res.partial || res.hostWriteFailed || res.failedHostKeys?.length || res.failedHostPrefs?.length);
}

export function bindSettingsRootEvents(root, { studioPrefs, state, appearance, pushView, popView, selectCategory, openMcpServers, closeDrawer, renderActiveHost, flashToast }) {
  if (!root || root.__agyMsBound) return root?.__agyMsDispose;
  root.__agyMsBound = true;
  const doc = root.ownerDocument || (typeof document === 'object' ? document : null);
  const rootGen = (state._eventsRootGen = (state._eventsRootGen || 0) + 1);
  let rootDisposed = false;
  const isRootActive = () => !rootDisposed && state._eventsRootGen === rootGen;
  const formGuard = () => { const g = state._formGen || 0; return () => isRootActive() && (state._formGen || 0) === g; };
  const hasRpc = () => rpcReady();
  const rerender = () => renderActiveHost(true);
  const attr = (el, k) => readAttr(el, k);
  const qs = (s) => findOne(root, s);
  const getP = () => studioPrefs.get();
  const patchP = (o, opt) => studioPrefs.patch(o, opt);
  let everConnected = Boolean(root.isConnected), kbFocusGen = 0, activeKbClick = null;

  const flashLocal = () => flashToast('已在本机更新', 'Updated locally');
  const flashSyncFail = () => flashToast('插件同步失败，请重试', 'Plugin sync failed. Try again.', 'error');
  const flashPartial = () => flashToast('部分设置未能应用', 'Some settings could not be applied', 'error');

  const finishKbFocus = (gen, sel) => {
    if (!sel || gen !== kbFocusGen || !root.isConnected) return;
    const el = findOne(root, sel);
    if (el?.isConnected && doc?.activeElement !== el) el.focus?.();
  };
  const scheduleKbFocus = (gen, sel) => {
    if (!sel) return;
    finishKbFocus(gen, sel);
    Promise.resolve().then(() => finishKbFocus(gen, sel));
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => finishKbFocus(gen, sel));
  };

  const clearDropZones = (except = null) => {
    for (const z of findAll(root, '.agy-ap-drop-active')) if (z !== except) z.classList.remove(UI_AGY_AP_DROP_ACTIVE);
  };

  const applyGitPolicy = async (patch, okZh, okEn, errZh = '保存失败', errEn = 'Save failed') => {
    if (!hasRpc()) { flashPartial(); return; }
    const res = await desktopRpc.git.policy.set(patch, { timeoutMs: 5000 });
    if (res?.ok) {
      state.gitWorkflowStatus = res;
      rerender();
      flashToast(okZh, okEn);
    } else if (res?.error === 'policy_locked' || res?.retryable) {
      flashToast('策略文件正忙，请重试', 'Policy busy (locked), please retry', 'error');
    } else { flashToast(errZh, errEn, 'error'); }
  };

  const applyStudioSeg = async (key, val) => {
    const prev = getP();
    patchP({ [key]: val });
    const syncMap = { opusGateMode: 'opus', autoCompactMode: 'compact', anchorsMode: 'anchors' };
    const ns = syncMap[key];
    if (ns && prev[key] === 'off' && val !== 'off' && hasRpc()) {
      const res = await desktopRpc[ns].plugin.sync().catch(() => null);
      if (!res?.ok) { flashSyncFail(); return; }
    }
    flashLocal();
  };

  async function uploadAppearanceFile(file) {
    if (!file) return false;
    if (isNumeric(file.size) && file.size > MAX_AP_BYTES) {
      flashToast('图片超过 8 MB 限制', 'Image exceeds 8 MB limit', 'error');
      return false;
    }
    if (file.type ? !AP_MIME_RE.test(file.type) : Boolean(file.name && !AP_EXT_RE.test(file.name))) {
      flashToast('仅支持 PNG / JPG / WebP', 'PNG / JPG / WebP only', 'error');
      return false;
    }
    try {
      const dataUrl = await readFileDataUrl(file);
      const ext = (file.type || 'image/png').split('/')[1]?.replace('jpeg', 'jpg') || 'png';
      const res = await appearance?.uploadCustom?.(dataUrl, file.name || `clipboard.${ext}`);
      if (res?.ok) {
        state.appearanceCache = { ...(state.appearanceCache || {}), hasCustom: true, thumbs: { ...(state.appearanceCache?.thumbs || {}), custom: res.dataUrl || dataUrl } };
        rerender();
        flashToast('✓ 已上传自定义壁纸', '✓ Custom wallpaper uploaded');
        return true;
      }
      const big = res?.error === 'image_too_large';
      flashToast(big ? '图片超过 8 MB 限制' : '无效的图片格式', big ? 'Image exceeds 8 MB limit' : 'Unsupported image format', 'error');
    } catch { flashToast('读取图片失败', 'Failed to read image', 'error'); }
    return false;
  }

  bindEvent(root, 'pointerdown', () => { kbFocusGen += 1; });
  bindEvent(root, 'click', async (e) => {
    const kbCtx = activeKbClick;
    try {
      const target = e.target;
      if (!target?.closest) return;
      for (const [name, field, valid] of previewControls) {
        const control = nearest(target, '[' + name + ']');
        if (!control) continue;
        const value = attr(control, name);
        if (valid(value)) { state[field] = value; rerender(); }
        return;
      }
      const railBtn = nearest(target, '[data-ms-rail-cat]');
      if (railBtn) {
        const catId = attr(railBtn, 'data-ms-rail-cat');
        if (catId && isCallable(selectCategory)) selectCategory(catId);
        return;
      }
      const wpBtn = nearest(target, '[data-ms-wp]');
      if (wpBtn) {
        const id = attr(wpBtn, ATTR_MS_WP);
        if (id) { patchP({ appearanceWallpaper: id }); flashToast('✓ 已切换壁纸', '✓ Wallpaper updated'); }
        return;
      }
      const navBtn = nearest(target, '[data-ms-nav]');
      if (navBtn) { pushView(attr(navBtn, 'data-ms-nav')); return; }
      if (await handleRemoteSettingsClick(target, root, { state, renderActiveHost, flashToast })) return;
      if (await handleUpdateSettingsClick(target, { state, renderActiveHost, flashToast })) return;
      if (nearest(target, '[data-ms-codex-refresh]')) {
        loadCodexStatusIfNeeded(state, 'models-codex', rerender, { force: true });
        return;
      }
      const codexSeg = nearest(target, '[data-ms-codex-mode], [data-ms-codex-model], [data-ms-codex-effort]');
      if (codexSeg) {
        const form = captureCodexFormInputs(root, state);
        if (hasAttr(codexSeg, ATTR_MS_CODEX_MODE)) form.authMode = attr(codexSeg, ATTR_MS_CODEX_MODE) === 'api_key' ? 'api_key' : 'oauth';
        else if (hasAttr(codexSeg, ATTR_MS_CODEX_MODEL)) form.model = attr(codexSeg, ATTR_MS_CODEX_MODEL) || form.model;
        else form.reasoningEffort = attr(codexSeg, ATTR_MS_CODEX_EFFORT) || form.reasoningEffort;
        state.codexFormDirty = true;
        state.codexConfigMsg = null;
        rerender();
        restoreCodexApiKey(root, state);
        return;
      }
      const actionBtn = nearest(target, '[data-ms-action]');
      if (actionBtn) {
        const act = attr(actionBtn, 'data-ms-action');
        if (act === 'back') {
          if (qs('[data-ms-codex-input="apiKey"], [data-ms-gemini-input="apiKey"], [data-ms-remote-input="proxyToken"]')) clearSensitiveSettingsDrafts(state, root);
          popView();
        } else if (act === 'gemini-save' || act === 'gemini-test' || act === 'gemini-clear') {
          if (!hasRpc()) { flashPartial(); return; }
          const keyEl = qs(SEL_MS_GEMINI_INPUT_API_KEY);
          const modelEl = qs('[data-ms-gemini-input="planDigestModel"]');
          const baseEl = qs('[data-ms-gemini-input="baseUrl"]');
          const apiKey = keyEl ? trimText(keyEl.value || '') : trimText(state.geminiDraft?.apiKey || '');
          const planDigestModel = (modelEl ? trimText(modelEl.value || '') : trimText(state.geminiDraft?.planDigestModel || '')) || 'gemini-4-hydrogen';
          const baseUrl = baseEl ? trimText(baseEl.value || '') : trimText(state.geminiDraft?.baseUrl || '');
          if (act !== 'gemini-clear') {
            state.geminiDraft = { apiKey, planDigestModel, baseUrl };
          }
          state.geminiBusy = true;
          state.geminiNotice = '';
          rerender();
          if (act !== 'gemini-clear') restoreGeminiApiKey(root, state);
          let keepDraft = act !== 'gemini-clear';
          try {
            if (act === 'gemini-clear') {
              const res = await desktopRpc.project.suggestionsConfig.save({ clearApiKey: true });
              if (res?.ok) {
                state.geminiConfig = res;
                state.geminiDraft = null;
                state.geminiNoticeTone = 'ok';
                state.geminiNotice = isZhLangDoc() ? '已清除保存的 API Key' : 'Saved API key cleared';
                flashToast('✓ 已清除 API Key', '✓ API key cleared');
              } else {
                state.geminiNoticeTone = 'error';
                state.geminiNotice = String(res?.error || 'clear_failed');
              }
            } else if (act === 'gemini-save') {
              const res = await desktopRpc.project.suggestionsConfig.save({
                ...(apiKey ? { apiKey } : {}),
                planDigestModel,
                ...(baseUrl ? { baseUrl } : {}),
              });
              if (res?.ok) {
                state.geminiConfig = res;
                state.geminiDraft = null;
                keepDraft = false;
                state.geminiNoticeTone = 'ok';
                state.geminiNotice = isZhLangDoc() ? `已保存（${res.planDigestModel || planDigestModel}）` : `Saved (${res.planDigestModel || planDigestModel})`;
                flashToast('✓ 已保存 Gemini 配置', '✓ Gemini config saved');
              } else {
                state.geminiNoticeTone = 'error';
                state.geminiNotice = String(res?.error || 'save_failed');
                flashToast('保存失败', 'Save failed', 'error');
              }
            } else {
              const res = await desktopRpc.project.suggestionsConfig.test({
                ...(apiKey ? { apiKey } : {}),
                model: planDigestModel,
                ...(baseUrl ? { baseUrl } : {}),
              });
              if (res?.ok) {
                state.geminiNoticeTone = 'ok';
                state.geminiNotice = isZhLangDoc()
                  ? `连接成功 · ${res.model} (${res.latencyMs}ms)`
                  : `Connected · ${res.model} (${res.latencyMs}ms)`;
                flashToast('✓ Gemini API 连接成功', '✓ Gemini API connected');
              } else {
                state.geminiNoticeTone = 'error';
                state.geminiNotice = isZhLangDoc()
                  ? `连接失败：${res?.detail || res?.error || 'unknown'}`
                  : `Failed: ${res?.detail || res?.error || 'unknown'}`;
                flashToast('连接测试失败', 'Connection test failed', 'error');
              }
            }
          } finally {
            state.geminiBusy = false;
            rerender();
            if (keepDraft) restoreGeminiApiKey(root, state);
            else {
              const freshKey = qs(SEL_MS_GEMINI_INPUT_API_KEY);
              if (freshKey) freshKey.value = '';
            }
          }
        } else if (act === 'appearance-upload' || act === 'import') {
          const inp = qs(act === 'import' ? '[data-ms-file-input]' : 'input[data-ms-ap-file]');
          if (inp) { inp.value = ''; inp.click(); }
        } else if (act === 'appearance-clear-custom') {
          const res = await appearance?.clearCustom?.();
          if (res?.ok) {
            if (state.appearanceCache) { delete state.appearanceCache.thumbs?.custom; state.appearanceCache.hasCustom = false; }
            if (getP().appearanceWallpaper === 'custom') patchP({ appearanceWallpaper: 'none' }, { immediate: true });
            rerender();
            flashToast('✓ 已清除自定义壁纸', '✓ Custom wallpaper removed');
          } else flashToast('清除自定义壁纸失败', 'Failed to clear custom wallpaper', 'error');
        } else if (act === 'appearance-reset') {
          appearance?.resetAppearance?.();
          rerender();
          flashToast('✓ 已恢复默认外观', '✓ Appearance reset to default');
        } else if (act === 'toggle-review-guardrails') {
          state.reviewGuardrailsOpen = !state.reviewGuardrailsOpen;
          rerender();
        } else if (act === 'open-mcp-servers') {
          if (isCallable(openMcpServers)) openMcpServers();
          else doc?.querySelector?.('[data-testid="plugins-button"], a[href^="/customizations"]')?.click?.();
        } else if (act === 'close-drawer') { clearSensitiveSettingsDrafts(state, root); closeDrawer({ restore: true }); } else if (act === 'export') {
          const url = URL.createObjectURL(new Blob([JSON.stringify(studioPrefs.exportConfig(), null, 2) + '\n'], { type: 'application/json' }));
          const a = newElement('a');
          a.href = url;
          a.download = `agy-studio-config-${new Date().toISOString().slice(0, 10)}.json`;
          appendNode(document.body, a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          flashToast('✓ 已导出配置 JSON', '✓ Exported JSON');
        } else if (act === 'reset-arm' || act === 'reset-cancel') {
          state.resetArmed = act === 'reset-arm' ? !state.resetArmed : false;
          rerender();
        } else if (act === 'reset-confirm') {
          state.resetArmed = false;
          const prev = getP(), res = await studioPrefs.resetAll(), after = getP();
          state.fxPreviewSelectedByModel = buildDefaultPreviewSelectionMap(after.defaultTierByFamily);
          const s = await syncChangedPlugins(prev, after, { includeRemovals: true });
          if (s.failed) flashSyncFail();
          else if (isWriteFailed(res)) flashPartial(); else flashToast('✓ 已恢复默认设置', '✓ Defaults restored');
        } else if (act === 'show-all-models') {
          patchP({ hiddenModels: [], customizeModelList: false });
          flashToast('✓ 已恢复全部显示', '✓ All models shown');
        } else if (act === 'reset-tiers') {
          state.fxPreviewSelectedByModel = buildDefaultPreviewSelectionMap({ 'Gemini 4 Neon': 'high' });
          patchP({ defaultTierByFamily: { 'Gemini 4 Neon': 'high' } });
          flashToast('✓ 已恢复推荐档位', '✓ Tier defaults restored');
        } else if (act === 'wf-sync' || act === 'wf-repair') {
          if (!hasRpc()) flashSyncFail();
          else {
            const res = await desktopRpc.git.plugin.sync();
            if (res?.ok) {
              const st = await desktopRpc.git.policy.get();
              if (st?.ok) state.gitWorkflowStatus = st;
              rerender();
              flashToast('✓ 已同步 Git 工作流插件', '✓ Git workflow plugin synced');
            } else flashSyncFail();
          }
        } else if (act === 'prune-git-workflow-stale') {
          await applyGitPolicy({ pruneStale: true }, '✓ 已清理失效项目策略', '✓ Pruned stale entries', '清理失败', 'Prune failed');
        } else if (act === 'codex-toggle-current-repo' || act === 'codex-add-repo') {
          const inp = act === 'codex-add-repo' ? qs('[data-ms-codex-repo-input]') : null;
          const repo = normalizeRepoAllowlistPath(inp ? inp.value : attr(actionBtn, 'data-ms-repo') || resolveActiveWorkspacePath());
          if (!repo || repo === '/' || /^[A-Za-z]:[\\/]?$/.test(repo)) {
            flashToast(inp ? '请输入有效仓库路径' : '未检测到有效工作区路径', inp ? 'Enter a valid repository path' : 'No valid workspace repo detected', 'error');
            return;
          }
          const cur = asList(getP().codexRelayAllowedRepos);
          const exists = cur.some((r) => isSameRepoAllowlistPath(r, repo));
          if (inp) {
            if (!exists) patchP({ codexRelayAllowedRepos: [...cur, repo] });
            inp.value = '';
            flashToast('✓ 已添加到白名单', '✓ Added to allowlist');
          } else {
            patchP({ codexRelayAllowedRepos: exists ? cur.filter((r) => !isSameRepoAllowlistPath(r, repo)) : [...cur, repo] });
            flashToast(exists ? '✓ 已移除当前仓库' : '✓ 已添加当前仓库', exists ? '✓ Removed current repo from allowlist' : '✓ Added current repo to allowlist');
          }
        } else if (act === 'codex-fill-saved-relay') {
          const form = captureCodexFormInputs(root, state);
          const savedUrl = trimText(state.codexStatus?.channel?.savedRelayBaseUrl);
          if (savedUrl) {
            form.baseUrl = savedUrl;
            form.baseUrlCleared = false;
            if (state.codexStatus?.channel?.savedRelayProviderId) form.providerId = state.codexStatus.channel.savedRelayProviderId;
            state.codexFormDirty = true;
            state.codexConfigMsg = null;
            rerender();
            restoreCodexApiKey(root, state);
          }
        } else if (act === 'codex-save-config') {
          if (!hasRpc()) { flashPartial(); return; }
          const isZh = isZhLangDoc(), form = captureCodexFormInputs(root, state), isValid = formGuard();
          const mutEpoch = (state._codexEpoch = (state._codexEpoch || 0) + 1);
          const payload = {
            authMode: form.authMode, model: form.model, reasoningEffort: form.reasoningEffort,
            ...(form.authMode === 'api_key' ? { ...(form.providerId ? { providerId: form.providerId } : {}), baseUrl: form.baseUrl, ...(form.apiKey ? { apiKey: form.apiKey } : {}) } : {}),
          };
          state.codexConfigSaving = true;
          rerender();
          let res = null;
          try { res = await desktopRpc.codex.config.save(payload, { timeoutMs: 10000 }); } finally { if (isValid()) state.codexConfigSaving = false; }
          form.apiKey = '';
          if (res?.ok && mutEpoch === state._codexEpoch) {
            state.codexLoading = false;
            state.codexStatus = res.status || null;
            if (!state.codexFormDirty) state.codexForm = res.status?.channel ? buildCodexFormDraft(res.status.channel) : null;
            emitWindowEvent(EVENT_CODEX_STATUS_UPDATED);
          }
          if (!isValid()) {
            if (res?.ok && mutEpoch === state._codexEpoch) {
              if (!state.codexFormDirty) rerender();
              if (!res.status) loadCodexStatusIfNeeded(state, 'models-codex', rerender, { force: true });
            }
            return;
          }
          const keyEl = qs(SEL_MS_CODEX_INPUT_API_KEY);
          if (keyEl) keyEl.value = '';
          if (res?.ok) {
            state.codexFormDirty = false;
            state.codexForm = null;
            state.codexConfigMsg = {
              tone: 'ok',
              text: res.needsOauthLogin
                ? (isZh ? '已切换 OAuth 模式，请点击登录完成授权' : 'Switched to OAuth; click sign-in to authorize')
                : (isZh ? '✓ 渠道配置已保存' : '✓ Channel config saved'),
            };
            rerender();
            flashToast('✓ 渠道配置已保存', '✓ Channel config saved');
            loadCodexStatusIfNeeded(state, 'models-codex', rerender, { force: true });
          } else {
            state.codexConfigMsg = { tone: 'err', text: formatCodexSaveError(res?.error, isZh) };
            rerender();
            flashToast('保存渠道配置失败', 'Failed to save channel config', 'error');
          }
        } else if (act === 'codex-oauth-login') {
          if (!hasRpc()) { flashPartial(); return; }
          const isZh = isZhLangDoc(), isValid = formGuard();
          state.codexLoginBusy = true;
          state.codexConfigMsg = { tone: 'muted', text: isZh ? '正在启动 OAuth 登录…' : 'Starting OAuth sign-in…' };
          rerender();
          let res = null;
          try { res = await desktopRpc.codex.login.start({}, { timeoutMs: 10000 }); } finally { if (isValid()) state.codexLoginBusy = false; }
          if (res?.ok && res.completed) {
            state._codexEpoch = (state._codexEpoch || 0) + 1;
            state.codexLoading = false;
            state.codexStatus = null;
            emitWindowEvent(EVENT_CODEX_STATUS_UPDATED);
            loadCodexStatusIfNeeded(state, 'models-codex', rerender, { force: true });
          }
          if (!isValid()) { if (res?.ok && res.completed && !state.codexFormDirty) rerender(); return; }
          if (res?.ok) {
            if (res.authUrl) state.codexLoginUrl = res.authUrl;
            state.codexConfigMsg = { tone: 'ok', text: isZh ? '请在浏览器完成授权后点击刷新' : 'Complete sign-in in browser, then click Refresh' };
            rerender();
            flashToast('✓ 已启动 OAuth 登录', '✓ OAuth sign-in started');
          } else {
            state.codexConfigMsg = { tone: 'err', text: res?.error === 'binary_missing' ? (isZh ? '未检测到 codex CLI，请先安装' : 'codex CLI not found; install it first') : (isZh ? '启动登录失败，请稍后重试' : 'Failed to start sign-in. Try again.') };
            rerender();
            flashToast('启动 OAuth 登录失败', 'OAuth sign-in failed', 'error');
          }
        } else if (act === 'codex-open-login-url' && hasRpc()) {
          if (state.codexLoginUrl && /^https:\/\//i.test(state.codexLoginUrl)) await desktopRpc.host.url.open({ url: state.codexLoginUrl });
        }
        return;
      }
      const rmRepoBtn = nearest(target, '[data-ms-codex-remove-repo]');
      if (rmRepoBtn) {
        const repo = attr(rmRepoBtn, 'data-ms-codex-remove-repo') || '';
        const cur = asList(getP().codexRelayAllowedRepos);
        patchP({ codexRelayAllowedRepos: cur.filter((r) => !isSameRepoAllowlistPath(r, repo)) });
        flashToast('✓ 已从白名单移除', '✓ Removed from allowlist');
        return;
      }
      const wfProjBtn = nearest(target, '[data-ms-wf-proj-dir][data-ms-wf-proj-mode], [data-ms-wf-proj-dir][data-ms-wf-proj-remote-kill]');
      if (wfProjBtn) {
        const dirPath = attr(wfProjBtn, 'data-ms-wf-proj-dir') || '';
        if (!dirPath) return;
        const rk = attr(wfProjBtn, ATTR_MS_WF_PROJ_REMOTE_KILL);
        await applyGitPolicy(
          rk ? { dirPath, gatesPatch: { remoteKill: rk } } : { dirPath, mode: attr(wfProjBtn, ATTR_MS_WF_PROJ_MODE) || 'default' },
          rk ? '✓ 已更新远端清理策略' : '✓ 已更新项目护栏', rk ? '✓ Remote cleanup policy saved' : '✓ Project workflow saved',
          '更新失败', 'Update failed'
        );
        return;
      }
      const swBtn = nearest(target, '[data-ms-kind][data-ms-key]');
      if (swBtn) {
        const kind = attr(swBtn, 'data-ms-kind'), key = attr(swBtn, 'data-ms-key');
        const nextVal = attr(swBtn, ATTR_ARIA_CHECKED) !== 'true';
        if (kind === 'studio') {
          patchP({ [key]: nextVal });
          if (key === 'fleetDelegationEnabled') {
            if (!hasRpc()) flashLocal();
            else if ((await syncFleet(nextVal))?.ok) {
              flashToast(nextVal ? '✓ 已启用自动委派子任务' : '✓ 已关闭自动委派子任务，重启后完全生效', nextVal ? '✓ Automatic task delegation enabled' : '✓ Automatic task delegation disabled. Restart to apply fully.');
            } else flashSyncFail();
          } else if (key === 'fastIoRulesEnabled') {
            if (!hasRpc()) flashLocal();
            else if (isFastIoOk(await syncFastIo(nextVal), nextVal)) {
              flashToast(nextVal ? '已启用通用行为准则，新对话生效' : '已关闭通用行为准则，重启后完全生效', nextVal ? 'General agent conduct enabled for new chats' : 'General agent conduct disabled. Restart to apply fully.');
            } else flashSyncFail();
          } else if (key === 'conversationMemoryEnabled') {
            if (nextVal && hasRpc()) {
              const syncRes = await desktopRpc.anchors?.plugin?.sync?.().catch(() => null);
              if (!syncRes?.ok) { flashSyncFail(); return; }
            }
            flashLocal();
          } else flashLocal();
        } else if (kind === 'base') { studioPrefs.setBaseModule(key, nextVal); flashLocal(); } else if (kind === 'opus-cp') {
          patchP({ opusGateCheckpoints: { plan: true, risk: true, stop: true, ...(getP().opusGateCheckpoints || {}), [key]: nextVal } });
          flashLocal();
        } else if (kind === 'ac-trigger') {
          const cur = getP();
          const patch = {
            autoCompactTriggers: { longTimer: true, modelRequest: true, highWater: false, ...(cur.autoCompactTriggers || {}), [key]: nextVal },
          };
          if (
            nextVal &&
            (key === 'longTimer' || key === 'highWater') &&
            (cur.autoCompactHighWaterPct ?? 0) <= 0 &&
            (cur.autoCompactHighWaterTokens ?? 0) < 120000
          ) {
            patch.autoCompactHighWaterPct = 80;
            patch.autoCompactThresholdPct = 80;
          }
          patchP(patch);
          flashLocal();
        } else if (kind === 'wf-global') { await applyGitPolicy({ [key]: nextVal }, '✓ 已保存', '✓ Saved'); }
        return;
      }
      const segBtn = nearest(target, '[data-ms-seg-kind]');
      if (segBtn) {
        const kind = attr(segBtn, ATTR_MS_SEG_KIND), key = attr(segBtn, ATTR_MS_SEG_KEY);
        const val = attr(segBtn, ATTR_MS_SEG_VAL);
        if (kind === 'wf-global') { await applyGitPolicy({ [key]: val }, '✓ 已保存', '✓ Saved'); } else if (kind === 'studio') { await applyStudioSeg(key, val); } else if (kind === 'studio-num') {
          const n = Number(val);
          if (isFiniteNumber(n)) {
            if (key === 'autoCompactHighWaterPct') patchP({ autoCompactHighWaterPct: n, autoCompactThresholdPct: n, autoCompactHighWaterTokens: 0 });
            else patchP({ [key]: n });
            flashLocal();
          }
        } else if (kind === 'cjk') { studioPrefs.setCjkScale(val); flashLocal(); } else if (kind === 'step') {
          const res = await studioPrefs.setStepStreamMode(val);
          const vFail = val === 'verbose' && isCallable(studioPrefs.getStepStreamMode) && studioPrefs.getStepStreamMode() !== 'verbose';
          if (isWriteFailed(res) || vFail) flashPartial(); else flashLocal();
        } else if (kind === 'tier') {
          const curMap = { ...(getP().defaultTierByFamily || {}), [key]: val };
          const grp = PREVIEW_SAMPLE_GROUPS[key];
          const hit = grp?.items.find((it) => it.tier.toLowerCase() === String(val).toLowerCase());
          if (hit) state.fxPreviewSelectedByModel[key] = hit.label;
          patchP({ defaultTierByFamily: curMap });
          flashLocal();
        }
        return;
      }
      const hideRow = nearest(target, '[data-ms-hide-model]');
      if (hideRow) {
        const name = attr(hideRow, 'data-ms-hide-model');
        if (!name) return;
        const cur = getP(), set = new Set(cur.hiddenModels || []), willHide = !set.has(name);
        willHide ? set.add(name) : set.delete(name);
        patchP({ customizeModelList: willHide ? true : cur.customizeModelList, hiddenModels: Array.from(set) });
        flashLocal();
      }
    } finally { if (kbCtx) scheduleKbFocus(kbCtx.gen, kbCtx.sel); }
  });

  bindEvent(root, 'input', (e) => {
    const target = e.target;
    if (target?.matches?.('input[data-ms-ap-range]')) {
      const key = attr(target, 'data-ms-ap-range'), numVal = Number(target.value);
      if (key && isFiniteNumber(numVal)) {
        const valEl = qs(`[data-ms-ap-val="${key}"]`);
        if (valEl) valEl.textContent = `${Math.round(numVal)}${attr(target, 'data-ms-ap-unit') || ''}`;
        appearance?.previewRange?.(key, numVal);
        const pv = qs('[data-ap-preview]');
        if (pv?.style) setAppearanceRangeVar(pv, key, numVal, '--agy-ap-pv-');
      }
      return;
    }
    if (handleRemoteSettingsInput(target, root, { state })) return;
    if (!target?.matches?.('[data-ms-codex-input]')) return;
    const key = attr(target, 'data-ms-codex-input'), form = ensureCodexForm(state);
    if (key === 'baseUrl') { form.baseUrl = target.value.trim(); form.baseUrlCleared = !form.baseUrl; }
    else if (key === 'apiKey') form.apiKey = target.value;
    state.codexFormDirty = true;
  });

  bindEvent(root, 'keydown', (e) => {
    if (e.key === 'Tab') { kbFocusGen += 1; return; }
    if (e.key === 'Enter' && e.target?.matches?.('[data-ms-codex-repo-input]')) {
      e.preventDefault();
      qs('[data-ms-action="codex-add-repo"]')?.click();
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const isTab = TAB_NAV_KEYS.has(e.key) && Boolean(nearest(e.target, '[role="tab"]'));
    const role = isTab ? 'tab' : RADIO_NAV_KEYS.has(e.key) ? 'radio' : '';
    if (!role) return;
    const item = e.target?.closest?.(`[role="${role}"]`);
    const group = item?.closest?.(isTab ? '[role="tablist"]' : '[role="radiogroup"]');
    if (!item || !group || !root.contains(group)) return;
    const items = Array.from(findAll(group, `[role="${role}"]`)).filter((el) => !el.disabled && !el.hidden);
    const curIdx = items.indexOf(item);
    if (curIdx < 0 || items.length < 2) return;
    const nextEl = items[stepNavIndex(e.key, curIdx, items.length, !isTab)];
    if (!nextEl) return;
    e.preventDefault();
    const stateAttr = isTab ? 'aria-selected' : ATTR_ARIA_CHECKED;
    if (nextEl === item && attr(item, stateAttr) === 'true') { item.focus?.(); return; }
    const liveSel = buildRadioFocusSelector(nextEl), gen = ++kbFocusGen;
    if (!isTab && hasAttr(nextEl, ATTR_MS_WP)) {
      const wpId = attr(nextEl, ATTR_MS_WP);
      if (wpId) { patchP({ appearanceWallpaper: wpId }); flashToast('✓ 已切换壁纸', '✓ Wallpaper updated'); }
    } else if (!isTab && attr(nextEl, ATTR_MS_SEG_KIND) === 'studio') {
      const k = attr(nextEl, ATTR_MS_SEG_KEY), v = attr(nextEl, ATTR_MS_SEG_VAL);
      if (k && v !== null) applyStudioSeg(k, v).finally(() => scheduleKbFocus(gen, liveSel));
    } else {
      activeKbClick = { gen, sel: liveSel };
      try { nextEl.click(); } finally { activeKbClick = null; }
    }
    if (nextEl.isConnected) {
      for (const el of items) {
        const on = el === nextEl;
        writeAttr(el, stateAttr, on ? 'true' : 'false');
        if (hasAttr(el, 'tabindex')) el.tabIndex = on ? 0 : -1;
      }
      nextEl.focus?.();
    } else if (liveSel) { scheduleKbFocus(gen, liveSel); }
  });

  bindEvent(root, 'dragenter', (e) => {
    const z = nearest(e.target, AP_DROP_SELECTOR);
    if (!z) return;
    e.preventDefault();
    clearDropZones(z);
    z.classList.add(UI_AGY_AP_DROP_ACTIVE);
  });
  bindEvent(root, 'dragover', (e) => {
    const z = nearest(e.target, AP_DROP_SELECTOR);
    if (!z) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    if (!z.classList.contains(UI_AGY_AP_DROP_ACTIVE)) { clearDropZones(z); z.classList.add(UI_AGY_AP_DROP_ACTIVE); }
  });
  bindEvent(root, 'dragleave', (e) => {
    const z = nearest(e.target, AP_DROP_SELECTOR);
    if (z && (!e.relatedTarget || !z.contains(e.relatedTarget))) z.classList.remove(UI_AGY_AP_DROP_ACTIVE);
  });
  bindEvent(root, 'dragend', () => clearDropZones());
  bindEvent(root, 'drop', async (e) => {
    const z = nearest(e.target, AP_DROP_SELECTOR);
    if (!z) return;
    e.preventDefault();
    clearDropZones();
    const f = extractTransferFile(e.dataTransfer);
    if (!f) flashToast('仅支持 PNG / JPG / WebP', 'PNG / JPG / WebP only', 'error'); else await uploadAppearanceFile(f);
  });

  const onDocPaste = async (e) => {
    if (root.isConnected) everConnected = true; else if (everConnected) { dispose(); return; }
    if (e.defaultPrevented || e.__agyApPasteHandled || !isAppearanceViewActive(root)) return;
    if (isEditableTarget(e.target) || isEditableTarget(doc?.activeElement)) return;
    const f = extractTransferFile(e.clipboardData, { imageOnly: true });
    if (!f) return;
    e.__agyApPasteHandled = true;
    e.preventDefault();
    await uploadAppearanceFile(f);
  };
  bindEvent(doc, 'paste', onDocPaste, true);

  function dispose() {
    if (rootDisposed) return;
    rootDisposed = true;
    if (state._eventsRootGen === rootGen) state._eventsRootGen += 1;
    unbindEvent(doc, 'paste', onDocPaste, true);
    stopRemotePairingTimer(state);
    clearSensitiveSettingsDrafts(state, root);
    clearDropZones();
    delete root.__agyMsDispose;
  }
  root.__agyMsDispose = dispose;
  bindEvent(root, 'change', async (e) => {
    const target = e.target;
    if (!target) return;
    if (target.matches?.('select[data-ms-host]')) {
      const hostKey = readAttr(target, ATTR_MS_HOST), numVal = Number(target.value);
      if (hostKey && isFiniteNumber(numVal)) {
        if (isWriteFailed(await studioPrefs.setHostPref(hostKey, numVal))) { renderActiveHost(true); flashPartial(); } else flashToast('✓ 已同步宿主配置', '✓ Host preference saved');
      }
      return;
    }
    if (target.matches?.('select[data-ms-studio-select]')) {
      const key = readAttr(target, 'data-ms-studio-select');
      if (key) { studioPrefs.patch({ [key]: String(target.value ?? '') }); flashLocal(); }
      return;
    }
    if (target.matches?.('input[data-ms-ap-range]')) {
      const key = readAttr(target, 'data-ms-ap-range'), numVal = Number(target.value);
      if (key && isFiniteNumber(numVal)) { studioPrefs.patch({ [key]: Math.round(numVal) }); flashLocal(); }
      return;
    }
    if (target.matches?.('input[data-ms-ap-file]')) { await uploadAppearanceFile(target.files?.[0]); return; }
    if (target.matches?.('input[data-ms-file-input]')) {
      const file = target.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text()), prev = studioPrefs.get();
        const res = await studioPrefs.importConfig(parsed);
        if (res?.ok) {
          const after = studioPrefs.get();
          state.fxPreviewSelectedByModel = buildDefaultPreviewSelectionMap(after.defaultTierByFamily);
          renderActiveHost(true);
          const s = await syncChangedPlugins(prev, after, { includeRemovals: true });
          if (s.failed) flashSyncFail();
          else if (isWriteFailed(res)) flashPartial(); else flashToast('✓ 已导入配置', '✓ Config imported');
        } else flashToast('配置格式无效', 'Invalid config JSON', 'error');
      } catch { flashToast('读取配置文件失败', 'Failed to read JSON file', 'error'); }
    }
  });
  return dispose;
}
