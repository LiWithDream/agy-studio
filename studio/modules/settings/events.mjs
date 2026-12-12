/**
 * Delegated DOM Click & Change Event Wiring for MAGA Unified Settings Root.
 */
import { resolveActiveWorkspacePath } from '../../core/env.mjs';
import { isSameRepoAllowlistPath, normalizeRepoAllowlistPath } from '../../shared/prefs-schema.mjs';
import { desktopRpc } from '../../shared/rpc-client.mjs';
import { setAppearanceRangeVar } from '../appearance.mjs';
import { PREVIEW_SAMPLE_GROUPS, buildDefaultPreviewSelectionMap } from './constants.mjs';
import { handleRemoteSettingsClick, loadRemoteControlStatusIfNeeded } from './remote-events.mjs';
import {
  handleUpdateSettingsClick,
  loadStudioVersionInfoIfNeeded,
  stopUpdateStatusPolling,
} from './update-events.mjs';

export { loadRemoteControlStatusIfNeeded, loadStudioVersionInfoIfNeeded, stopUpdateStatusPolling };

const MAX_AP_BYTES = 8 * 1024 * 1024;
const AP_MIME_RE = /^image\/(?:png|jpe?g|webp)$/i;
const AP_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const AP_DROP_SELECTOR = '.agy-ap-preview, .agy-ap-grid';
const RADIO_NAV_KEYS = new Set(['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']);

function readFileDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('read_failed'));
    reader.readAsDataURL(file);
  });
}

function cssEscapeAttr(val) {
  return String(val).replace(/["\\]/g, '\\$&');
}

function buildRadioFocusSelector(el) {
  if (!el?.getAttribute) return '';
  const wp = el.getAttribute('data-ms-wp');
  if (wp) return `[data-ms-wp="${cssEscapeAttr(wp)}"]`;
  const segKey = el.getAttribute('data-ms-seg-key');
  const segVal = el.getAttribute('data-ms-seg-val');
  if (segKey && segVal !== null) {
    return `[data-ms-seg-key="${cssEscapeAttr(segKey)}"][data-ms-seg-val="${cssEscapeAttr(segVal)}"]`;
  }
  return '';
}

function isEditableTarget(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const t = String(el.type || 'text').toLowerCase();
    return !['range', 'button', 'checkbox', 'radio', 'file', 'submit', 'reset'].includes(t);
  }
  return Boolean(el.closest?.('[contenteditable="true"], [contenteditable=""], [role="textbox"]'));
}

function isAppearanceViewActive(root) {
  if (!root || !root.isConnected || !root.querySelector?.('[data-ap-preview]')) return false;
  const drawer = root.closest?.('#agy-maga-settings-drawer');
  if (drawer && drawer.getAttribute('data-open') !== '1') return false;
  const panel = root.closest?.('#ag-claude-ux-settings-panel');
  if (panel && panel.hidden) return false;
  return true;
}

function extractTransferFile(transfer, { imageOnly = false } = {}) {
  if (!transfer) return null;
  const files = [];
  if (transfer.files?.length) {
    for (let i = 0; i < transfer.files.length; i += 1) {
      if (transfer.files[i]) files.push(transfer.files[i]);
    }
  }
  if (!files.length && transfer.items?.length) {
    for (let i = 0; i < transfer.items.length; i += 1) {
      const item = transfer.items[i];
      if (item?.kind === 'file' && typeof item.getAsFile === 'function') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (!files.length) return null;
  const supported = files.find((f) => (f.type ? AP_MIME_RE.test(f.type) : AP_EXT_RE.test(f.name || '')));
  if (supported) return supported;
  if (imageOnly) {
    return files.find((f) => /^image\//i.test(f.type || '') || /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i.test(f.name || '')) || null;
  }
  return files[0];
}

export function loadAppearancePresetsIfNeeded(state, viewName, appearance, onLoaded) {
  if (!state || viewName !== 'appearance-studio' || state.appearanceLoading || !appearance?.loadAllPresets) return;
  const cached = appearance.getCacheState?.();
  if (cached?.loaded || cached?.loading) return;
  state.appearanceLoading = true;
  appearance.loadAllPresets().then((next) => {
    state.appearanceLoading = false;
    if (next) {
      state.appearanceCache = next;
      onLoaded?.();
    }
  });
}

export function loadAiSuggestionsConfigIfNeeded(state, viewName, onLoaded) {
  if (!state || (viewName !== 'workspace' && viewName !== 'workspace-ai-suggestions')) return;
  if (state.aiSuggestionsCfg || state.aiSuggestionsLoading) return;
  if (!desktopRpc.isAvailable()) return;
  state.aiSuggestionsLoading = true;
  desktopRpc.project.suggestionsConfig
    .get()
    .then((res) => {
      state.aiSuggestionsLoading = false;
      if (res && res.ok) {
        state.aiSuggestionsCfg = res;
        onLoaded?.();
      }
    });
}

export function loadGitWorkflowStatusIfNeeded(state, viewName, onLoaded) {
  if (!state || (viewName !== 'workspace' && viewName !== 'workspace-git-workflow')) return;
  if (state.gitWorkflowStatus || state.gitWorkflowLoading) return;
  if (!desktopRpc.isAvailable()) return;
  state.gitWorkflowLoading = true;
  desktopRpc.git.policy
    .get()
    .then((res) => {
      state.gitWorkflowLoading = false;
      if (res && res.ok) {
        state.gitWorkflowStatus = res;
        onLoaded?.();
      }
    });
}

function buildCodexFormDraft(ch) {
  if (!ch || typeof ch !== 'object') return null;
  const pid = ch.providerId && ch.providerId !== 'openai' ? ch.providerId : ch.savedRelayProviderId || 'custom_relay';
  return {
    authMode: ch.authMode === 'api_key' ? 'api_key' : 'oauth',
    model: ch.model || 'gpt-6.2-sol',
    reasoningEffort: ch.reasoningEffort || 'high',
    providerId: pid,
    baseUrl: ch.baseUrl || '',
    apiKey: '',
  };
}

function ensureCodexForm(state) {
  if (!state.codexForm) {
    const ch = state.codexStatus?.channel;
    state.codexForm = buildCodexFormDraft(ch) || {
      authMode: state.codexStatus?.isThirdPartyRelay ? 'api_key' : 'oauth',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      providerId: 'custom_relay',
      baseUrl: state.codexStatus?.transport?.baseUrl || '',
      apiKey: '',
    };
  }
  return state.codexForm;
}

function captureCodexFormInputs(root, state) {
  const form = ensureCodexForm(state);
  const baseInput = root.querySelector('[data-ms-codex-input="baseUrl"]');
  const keyInput = root.querySelector('[data-ms-codex-input="apiKey"]');
  if (baseInput) {
    form.baseUrl = baseInput.value.trim();
    form.baseUrlCleared = !form.baseUrl;
  }
  if (keyInput) {
    form.apiKey = keyInput.value;
  }
  return form;
}

function emitWindowEvent(name) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  const Ctor = typeof window.CustomEvent === 'function' ? window.CustomEvent : typeof CustomEvent === 'function' ? CustomEvent : null;
  if (Ctor) window.dispatchEvent(new Ctor(name));
}

function isZhLangDoc() {
  return /^zh/i.test(String(document.documentElement?.getAttribute?.('data-ag-ux-lang') || ''));
}

function formatCodexSaveError(errCode, isZh) {
  const table = {
    api_key_required: ['请先输入 API Key（尚无已保存的 Key 槽位）', 'Enter an API Key first (no saved key slot found)'],
    invalid_base_url: ['Base URL 无效（仅支持 https:// 或本机 http://localhost）', 'Invalid Base URL (requires https:// or local http://localhost)'],
    invalid_api_key: ['API Key 格式无效（不可包含换行或空格）', 'Invalid API Key format (no whitespace or control chars)'],
    invalid_model: ['模型名称格式无效', 'Invalid model name'],
    invalid_provider_id: ['Provider ID 格式无效', 'Invalid provider ID'],
    env_base_url_override: ['检测到环境变量 OPENAI_BASE_URL 覆盖了官方通道，请先取消该环境变量', 'Environment OPENAI_BASE_URL overrides official transport; unset it first'],
    unsupported_inline_provider_toml: ['config.toml 内联 provider 块格式不受支持，请检查语法', 'Unsupported inline provider block syntax in config.toml'],
  };
  const hit = table[errCode];
  return hit ? (isZh ? hit[0] : hit[1]) : (isZh ? `保存失败：${errCode || 'save_failed'}` : `Save failed: ${errCode || 'save_failed'}`);
}

export function loadCodexStatusIfNeeded(state, viewName, onLoaded, { force = false } = {}) {
  if (!state || (viewName !== 'models' && viewName !== 'models-codex')) return;
  if (!force && (state.codexStatus || state.codexLoading)) return;
  if (!desktopRpc.isAvailable()) return;
  state.codexLoading = true;
  const seq = (state._codexSeq = (state._codexSeq || 0) + 1);
  desktopRpc.codex
    .status({ includeQuota: true, forceRefresh: force }, { timeoutMs: 15000 })
    .then((res) => {
      if (seq !== state._codexSeq) return;
      state.codexLoading = false;
      if (res && res.ok) {
        state.codexStatus = res;
        if (!state.codexFormDirty && res.channel) {
          state.codexForm = buildCodexFormDraft(res.channel);
        }
        onLoaded?.();
      }
    });
}

function readAiSuggestionsInputs(root) {
  const apiKey = root.querySelector('[data-ms-ai-input="apiKey"]')?.value?.trim() || '';
  const model = root.querySelector('[data-ms-ai-input="model"]')?.value?.trim() || '';
  const baseUrl = root.querySelector('[data-ms-ai-input="baseUrl"]')?.value?.trim() || '';
  return { apiKey, model, baseUrl };
}

function syncFleetPluginByPref(enabled) {
  if (!desktopRpc.isAvailable()) return Promise.resolve(null);
  return desktopRpc.fleet.plugin.sync({ remove: enabled === false }, { timeoutMs: 5000 }).catch(() => null);
}

function syncAutonomyPluginsIfActivated(prev, after) {
  if (!desktopRpc.isAvailable()) return;
  if (prev?.opusGateMode === 'off' && after?.opusGateMode !== 'off') {
    desktopRpc.opus.plugin.sync();
  }
  if (prev?.autoCompactMode === 'off' && after?.autoCompactMode !== 'off') {
    desktopRpc.compact.plugin.sync();
  }
  if (prev?.anchorsMode === 'off' && after?.anchorsMode !== 'off') {
    desktopRpc.anchors.plugin.sync();
  }
  if (prev?.autonomyProfile === 'solo' && after?.autonomyProfile !== 'solo' && after?.fleetDelegationEnabled !== false) {
    desktopRpc.fleet.plugin.sync();
  }
}

export function bindSettingsRootEvents(root, {
  studioPrefs,
  state,
  appearance,
  pushView,
  popView,
  closeDrawer,
  renderActiveHost,
  flashToast,
}) {
  if (!root || root.__agyMsBound) return root?.__agyMsDispose;
  root.__agyMsBound = true;

  const doc = root.ownerDocument || (typeof document === 'object' ? document : null);
  let everConnected = Boolean(root.isConnected);

  const clearDropZones = (except = null) => {
    for (const z of root.querySelectorAll('.agy-ap-drop-active')) {
      if (z !== except) z.classList.remove('agy-ap-drop-active');
    }
  };

  const applyStudioSeg = (key, val) => {
    const prevMode = studioPrefs.get().opusGateMode;
    const prevAcMode = studioPrefs.get().autoCompactMode;
    const prevAnchorsMode = studioPrefs.get().anchorsMode;
    studioPrefs.patch({ [key]: val });
    if (key === 'opusGateMode' && prevMode === 'off' && val !== 'off' && desktopRpc.isAvailable()) {
      desktopRpc.opus.plugin.sync();
    }
    if (key === 'autoCompactMode' && prevAcMode === 'off' && val !== 'off' && desktopRpc.isAvailable()) {
      desktopRpc.compact.plugin.sync();
    }
    if (key === 'anchorsMode' && prevAnchorsMode === 'off' && val !== 'off' && desktopRpc.isAvailable()) {
      desktopRpc.anchors.plugin.sync();
    }
    flashToast('✓ 已保存', '✓ Saved');
  };

  async function uploadAppearanceFile(file) {
    if (!file) return false;
    if (typeof file.size === 'number' && file.size > MAX_AP_BYTES) {
      flashToast('图片超过 8 MB 限制', 'Image exceeds 8 MB limit', 'error');
      return false;
    }
    const badType = file.type ? !AP_MIME_RE.test(file.type) : Boolean(file.name && !AP_EXT_RE.test(file.name));
    if (badType) {
      flashToast('仅支持 PNG / JPG / WebP', 'PNG / JPG / WebP only', 'error');
      return false;
    }
    try {
      const dataUrl = await readFileDataUrl(file);
      const ext = (file.type || 'image/png').split('/')[1]?.replace('jpeg', 'jpg') || 'png';
      const res = await appearance?.uploadCustom?.(dataUrl, file.name || `clipboard.${ext}`);
      if (res?.ok) {
        state.appearanceCache = {
          ...(state.appearanceCache || {}),
          hasCustom: true,
          thumbs: { ...(state.appearanceCache?.thumbs || {}), custom: res.dataUrl || dataUrl },
        };
        renderActiveHost(true);
        flashToast('✓ 已上传自定义壁纸', '✓ Custom wallpaper uploaded');
        return true;
      }
      const tooBig = res?.error === 'image_too_large';
      flashToast(tooBig ? '图片超过 8 MB 限制' : '无效的图片格式', tooBig ? 'Image exceeds 8 MB limit' : 'Unsupported image format', 'error');
      return false;
    } catch {
      flashToast('读取图片失败', 'Failed to read image', 'error');
      return false;
    }
  }

  root.addEventListener('click', async (e) => {
    const target = e.target;
    if (!target || !target.closest) return;

    const fxBtn = target.closest('[data-ms-fx-model]');
    if (fxBtn) {
      const nextModel = fxBtn.getAttribute('data-ms-fx-model');
      if (nextModel && PREVIEW_SAMPLE_GROUPS[nextModel]) {
        state.fxPreviewModel = nextModel;
        renderActiveHost(true);
      }
      return;
    }

    const studioTabBtn = target.closest('[data-ms-studio-tab]');
    if (studioTabBtn) {
      const nextTab = studioTabBtn.getAttribute('data-ms-studio-tab');
      if (nextTab === 'capsule' || nextTab === 'slider' || nextTab === 'orch') {
        state.fxStudioTab = nextTab;
        renderActiveHost(true);
      }
      return;
    }

    const profileBtn = target.closest('[data-ms-profile]');
    if (profileBtn) {
      const nextProfile = profileBtn.getAttribute('data-ms-profile');
      if (nextProfile === 'solo' || nextProfile === 'guarded' || nextProfile === 'fleet') {
        const prev = studioPrefs.get();
        if (typeof studioPrefs.applyAutonomyProfile === 'function') {
          studioPrefs.applyAutonomyProfile(nextProfile);
        } else {
          studioPrefs.patch({ autonomyProfile: nextProfile });
        }
        const after = studioPrefs.get();
        syncAutonomyPluginsIfActivated(prev, after);
        const toastNames = {
          solo: ['✓ 已切换至 Solo · 专注', '✓ Switched to Solo'],
          guarded: ['✓ 已切换至 Guarded · 护航', '✓ Switched to Guarded'],
          fleet: ['✓ 已切换至 Fleet · 舰队', '✓ Switched to Fleet'],
        };
        const [zhMsg, enMsg] = toastNames[nextProfile];
        flashToast(zhMsg, enMsg);
      }
      return;
    }

    const wpBtn = target.closest('[data-ms-wp]');
    if (wpBtn) {
      const wpId = wpBtn.getAttribute('data-ms-wp');
      if (wpId) {
        studioPrefs.patch({ appearanceWallpaper: wpId });
        flashToast('✓ 已切换壁纸', '✓ Wallpaper updated');
      }
      return;
    }

    const navBtn = target.closest('[data-ms-nav]');
    if (navBtn) {
      pushView(navBtn.getAttribute('data-ms-nav'));
      return;
    }

    if (await handleRemoteSettingsClick(target, root, { state, renderActiveHost, flashToast })) {
      return;
    }
    if (await handleUpdateSettingsClick(target, { state, renderActiveHost, flashToast })) {
      return;
    }

    const codexRefreshBtn = target.closest('[data-ms-codex-refresh]');
    if (codexRefreshBtn) {
      loadCodexStatusIfNeeded(state, 'models-codex', () => renderActiveHost(true), { force: true });
      return;
    }

    const codexModeBtn = target.closest('[data-ms-codex-mode]');
    if (codexModeBtn) {
      const nextMode = codexModeBtn.getAttribute('data-ms-codex-mode') === 'api_key' ? 'api_key' : 'oauth';
      const form = captureCodexFormInputs(root, state);
      form.authMode = nextMode;
      state.codexFormDirty = true;
      state.codexConfigMsg = null;
      renderActiveHost(true);
      return;
    }

    const codexModelBtn = target.closest('[data-ms-codex-model]');
    if (codexModelBtn) {
      const nextModel = codexModelBtn.getAttribute('data-ms-codex-model') || '';
      if (nextModel) {
        const form = captureCodexFormInputs(root, state);
        form.model = nextModel;
        state.codexFormDirty = true;
        state.codexConfigMsg = null;
        renderActiveHost(true);
      }
      return;
    }

    const codexEffortBtn = target.closest('[data-ms-codex-effort]');
    if (codexEffortBtn) {
      const nextEffort = codexEffortBtn.getAttribute('data-ms-codex-effort') || '';
      if (nextEffort) {
        const form = captureCodexFormInputs(root, state);
        form.reasoningEffort = nextEffort;
        state.codexFormDirty = true;
        state.codexConfigMsg = null;
        renderActiveHost(true);
      }
      return;
    }

    const actionBtn = target.closest('[data-ms-action]');
    if (actionBtn) {
      const act = actionBtn.getAttribute('data-ms-action');
      if (act === 'back') {
        popView();
      } else if (act === 'appearance-upload') {
        const input = root.querySelector('input[data-ms-ap-file]');
        if (input) {
          input.value = '';
          input.click();
        }
      } else if (act === 'appearance-clear-custom') {
        const res = await appearance?.clearCustom?.();
        if (res?.ok) {
          if (state.appearanceCache) {
            delete state.appearanceCache.thumbs?.custom;
            state.appearanceCache.hasCustom = false;
          }
          if (studioPrefs.get().appearanceWallpaper === 'custom') studioPrefs.patch({ appearanceWallpaper: 'none' }, { immediate: true });
          renderActiveHost(true);
          flashToast('✓ 已清除自定义壁纸', '✓ Custom wallpaper removed');
        } else {
          flashToast('清除自定义壁纸失败', 'Failed to clear custom wallpaper', 'error');
        }
      } else if (act === 'appearance-reset') {
        appearance?.resetAppearance?.();
        renderActiveHost(true);
        flashToast('✓ 已恢复默认外观', '✓ Appearance reset to default');
      } else if (act === 'toggle-autonomy-advanced') {
        state.autonomyAdvancedOpen = !state.autonomyAdvancedOpen;
        renderActiveHost(true);
      } else if (act === 'reset-autonomy-profile') {
        const prev = studioPrefs.get();
        if (typeof studioPrefs.resetAutonomyProfile === 'function') {
          studioPrefs.resetAutonomyProfile();
        }
        syncAutonomyPluginsIfActivated(prev, studioPrefs.get());
        flashToast('✓ 已还原档位预设', '✓ Preset restored');
      } else if (act === 'close-drawer') {
        closeDrawer({ restore: true });
      } else if (act === 'export') {
        const payload = studioPrefs.exportConfig();
        const jsonText = JSON.stringify(payload, null, 2) + '\n';
        const blob = new Blob([jsonText], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `maga-config-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        flashToast('✓ 已导出配置 JSON', '✓ Exported JSON');
      } else if (act === 'import') {
        const input = root.querySelector('[data-ms-file-input]');
        if (input) {
          input.value = '';
          input.click();
        }
      } else if (act === 'reset-arm') {
        state.resetArmed = !state.resetArmed;
        renderActiveHost(true);
      } else if (act === 'reset-cancel') {
        state.resetArmed = false;
        renderActiveHost(true);
      } else if (act === 'reset-confirm') {
        state.resetArmed = false;
        const prevFleet = studioPrefs.get().fleetDelegationEnabled !== false;
        await studioPrefs.resetAll();
        const afterFleet = studioPrefs.get().fleetDelegationEnabled !== false;
        if (prevFleet !== afterFleet) syncFleetPluginByPref(afterFleet);
        state.fxPreviewSelectedByModel = buildDefaultPreviewSelectionMap(studioPrefs.get().defaultTierByFamily);
        flashToast('✓ 已恢复默认设置', '✓ Defaults restored');
      } else if (act === 'show-all-models') {
        studioPrefs.patch({ hiddenModels: [], customizeModelList: false });
        flashToast('✓ 已恢复全部显示', '✓ All models shown');
      } else if (act === 'reset-tiers') {
        state.fxPreviewSelectedByModel = buildDefaultPreviewSelectionMap({ 'Gemini 4 Neon': 'high' });
        studioPrefs.patch({ defaultTierByFamily: { 'Gemini 4 Neon': 'high' } });
        flashToast('✓ 已恢复推荐档位', '✓ Tier defaults restored');
      } else if (act === 'sync-opus-plugin') {
        if (desktopRpc.isAvailable()) {
          const res = await desktopRpc.opus.plugin.sync();
          if (res?.ok) flashToast('✓ 已同步审查关卡插件', '✓ Review Gate plugin synced');
          else flashToast('同步插件失败', 'Plugin sync failed', 'error');
        }
      } else if (act === 'trigger-opus-gate') {
        closeDrawer({ restore: false });
        if (typeof window.__agyOpusGateTrigger === 'function') {
          window.__agyOpusGateTrigger('manual');
        }
      } else if (act === 'sync-auto-compact-plugin') {
        if (desktopRpc.isAvailable()) {
          const res = await desktopRpc.compact.plugin.sync();
          if (res?.ok) flashToast('✓ 已同步 Auto-Compact 插件', '✓ Auto-Compact plugin synced');
          else flashToast('同步插件失败', 'Plugin sync failed', 'error');
        }
      } else if (act === 'sync-git-workflow-plugin') {
        if (desktopRpc.isAvailable()) {
          const res = await desktopRpc.git.plugin.sync();
          if (res?.ok) {
            const st = await desktopRpc.git.policy.get();
            if (st?.ok) state.gitWorkflowStatus = st;
            renderActiveHost(true);
            flashToast('✓ 已同步 Git 工作流插件', '✓ Git Workflow plugin synced');
          } else {
            flashToast('同步插件失败', 'Plugin sync failed', 'error');
          }
        }
      } else if (act === 'prune-git-workflow-stale') {
        if (desktopRpc.isAvailable()) {
          const res = await desktopRpc.git.policy.set({ pruneStale: true }, { timeoutMs: 5000 });
          if (res?.ok) {
            state.gitWorkflowStatus = res;
            renderActiveHost(true);
            flashToast('✓ 已清理失效项目策略', '✓ Pruned stale entries');
          } else if (res?.error === 'policy_locked' || res?.retryable) {
            flashToast('策略文件正忙，请重试', 'Policy busy (locked), please retry', 'error');
          } else {
            flashToast('清理失败', 'Prune failed', 'error');
          }
        }
      } else if (act === 'trigger-compact-now') {
        closeDrawer({ restore: false });
        const fn = window.__agClaudeUxBridge?.triggerConversationCompact;
        if (typeof fn === 'function') {
          const ok = await Promise.resolve(fn()).catch(() => false);
          if (!ok) flashToast('当前会话暂不可压缩', 'Cannot compact right now', 'error');
        }
      } else if (act === 'codex-toggle-current-repo') {
        const targetRepo = normalizeRepoAllowlistPath(
          actionBtn.getAttribute('data-ms-repo') || resolveActiveWorkspacePath()
        );
        if (!targetRepo || targetRepo === '/' || /^[A-Za-z]:[\\/]?$/.test(targetRepo)) {
          flashToast('未检测到有效工作区路径', 'No valid workspace repo detected', 'error');
          return;
        }
        const curList = Array.isArray(studioPrefs.get().codexRelayAllowedRepos)
          ? studioPrefs.get().codexRelayAllowedRepos
          : [];
        const exists = curList.some((r) => isSameRepoAllowlistPath(r, targetRepo));
        const nextList = exists
          ? curList.filter((r) => !isSameRepoAllowlistPath(r, targetRepo))
          : [...curList, targetRepo];
        studioPrefs.patch({ codexRelayAllowedRepos: nextList });
        flashToast(
          exists ? '✓ 已从白名单移除当前仓库' : '✓ 已将当前仓库加入白名单',
          exists ? '✓ Removed current repo from allowlist' : '✓ Added current repo to allowlist'
        );
      } else if (act === 'codex-add-repo') {
        const input = root.querySelector('[data-ms-codex-repo-input]');
        const targetRepo = normalizeRepoAllowlistPath(input?.value || '');
        if (!targetRepo || targetRepo === '/' || /^[A-Za-z]:[\\/]?$/.test(targetRepo)) {
          flashToast('请输入有效的仓库目录路径', 'Enter a valid repository path', 'error');
          return;
        }
        const curList = Array.isArray(studioPrefs.get().codexRelayAllowedRepos)
          ? studioPrefs.get().codexRelayAllowedRepos
          : [];
        if (!curList.some((r) => isSameRepoAllowlistPath(r, targetRepo))) {
          studioPrefs.patch({ codexRelayAllowedRepos: [...curList, targetRepo] });
        }
        if (input) input.value = '';
        flashToast('✓ 已添加到白名单', '✓ Added to allowlist');
      } else if (act === 'codex-fill-saved-relay') {
        const form = captureCodexFormInputs(root, state);
        const savedUrl = String(state.codexStatus?.channel?.savedRelayBaseUrl || '').trim();
        if (savedUrl) {
          form.baseUrl = savedUrl;
          form.baseUrlCleared = false;
          if (state.codexStatus?.channel?.savedRelayProviderId) {
            form.providerId = state.codexStatus.channel.savedRelayProviderId;
          }
          state.codexFormDirty = true;
          state.codexConfigMsg = null;
          renderActiveHost(true);
        }
      } else if (act === 'codex-save-config' && desktopRpc.isAvailable()) {
        const isZh = isZhLangDoc();
        const form = captureCodexFormInputs(root, state);
        const payload = {
          authMode: form.authMode,
          model: form.model,
          reasoningEffort: form.reasoningEffort,
          ...(form.authMode === 'api_key'
            ? {
                ...(form.providerId ? { providerId: form.providerId } : {}),
                baseUrl: form.baseUrl,
                ...(form.apiKey ? { apiKey: form.apiKey } : {}),
              }
            : {}),
        };
        state.codexConfigSaving = true;
        renderActiveHost(true);
        const res = await desktopRpc.codex.config.save(payload, { timeoutMs: 10000 });
        state.codexConfigSaving = false;
        const keyInput = root.querySelector('[data-ms-codex-input="apiKey"]');
        if (keyInput) keyInput.value = '';
        form.apiKey = '';
        if (res?.ok) {
          state.codexFormDirty = false;
          if (res.status) {
            state.codexStatus = res.status;
            if (res.status.channel) state.codexForm = buildCodexFormDraft(res.status.channel);
          }
          state.codexConfigMsg = {
            tone: 'ok',
            text: res.needsOauthLogin
              ? (isZh ? '已切换官方 OAuth 模式，请点击「官方 OAuth 登录」完成授权' : 'Switched to Official OAuth; click Official OAuth Login to authorize')
              : (isZh ? '✓ 渠道配置已保存' : '✓ Channel config saved'),
          };
          renderActiveHost(true);
          flashToast('✓ 渠道配置已保存', '✓ Channel config saved');
          loadCodexStatusIfNeeded(state, 'models-codex', () => renderActiveHost(true), { force: true });
          emitWindowEvent('agy:codex-status-updated');
        } else {
          state.codexConfigMsg = { tone: 'err', text: formatCodexSaveError(res?.error, isZh) };
          renderActiveHost(true);
          flashToast('保存渠道配置失败', 'Failed to save channel config', 'error');
        }
      } else if (act === 'codex-oauth-login' && desktopRpc.isAvailable()) {
        const isZh = isZhLangDoc();
        state.codexLoginBusy = true;
        state.codexConfigMsg = { tone: 'muted', text: isZh ? '正在启动官方 OAuth 登录…' : 'Starting Official OAuth login…' };
        renderActiveHost(true);
        const res = await desktopRpc.codex.login.start({}, { timeoutMs: 10000 });
        state.codexLoginBusy = false;
        if (res?.ok) {
          if (res.authUrl) state.codexLoginUrl = res.authUrl;
          state.codexConfigMsg = {
            tone: 'ok',
            text: res.alreadyRunning
              ? (isZh ? 'OAuth 登录正在进行，请在浏览器完成授权后点击刷新' : 'OAuth login already running; finish in browser then click Refresh')
              : (isZh ? '已启动官方 OAuth 登录，请在浏览器完成授权后点击上方「刷新」' : 'Official OAuth login started; complete sign-in in browser then click Refresh'),
          };
          renderActiveHost(true);
          flashToast('✓ 已启动官方 OAuth 登录', '✓ Official OAuth login started');
          if (res.completed) {
            loadCodexStatusIfNeeded(state, 'models-codex', () => renderActiveHost(true), { force: true });
            emitWindowEvent('agy:codex-status-updated');
          }
        } else {
          state.codexConfigMsg = {
            tone: 'err',
            text:
              res?.error === 'binary_missing'
                ? (isZh ? '未检测到 codex CLI，请先安装后再登录' : 'codex CLI not found; install it before signing in')
                : (isZh ? `启动登录失败：${res?.error || 'login_failed'}` : `Login failed: ${res?.error || 'login_failed'}`),
          };
          renderActiveHost(true);
          flashToast('启动 OAuth 登录失败', 'OAuth login failed', 'error');
        }
      } else if (act === 'codex-open-login-url' && desktopRpc.isAvailable()) {
        if (state.codexLoginUrl && /^https:\/\//i.test(state.codexLoginUrl)) {
          await desktopRpc.host.url.open({ url: state.codexLoginUrl });
        }
      } else if (act === 'ai-sugg-save' && desktopRpc.isAvailable()) {
        const { apiKey, model, baseUrl } = readAiSuggestionsInputs(root);
        const res = await desktopRpc.project.suggestionsConfig.save({ apiKey, model, baseUrl });
        if (res?.ok) {
          state.aiSuggestionsCfg = res;
          state.aiSuggestionsTestStatus = null;
          renderActiveHost(true);
          flashToast('✓ 已保存 API 配置', '✓ API config saved');
        } else {
          flashToast('保存配置失败', 'Failed to save config', 'error');
        }
      } else if (act === 'ai-sugg-clear-key' && desktopRpc.isAvailable()) {
        const res = await desktopRpc.project.suggestionsConfig.save({ clearApiKey: true });
        if (res?.ok) {
          state.aiSuggestionsCfg = res;
          state.aiSuggestionsTestStatus = null;
          renderActiveHost(true);
          flashToast('✓ 已清除 API Key', '✓ API key cleared');
        } else {
          flashToast('清除失败', 'Failed to clear key', 'error');
        }
      } else if (act === 'ai-sugg-test' && desktopRpc.isAvailable()) {
        const { apiKey, model, baseUrl } = readAiSuggestionsInputs(root);
        const isZh = document.documentElement?.getAttribute?.('data-ag-ux-lang') === 'zh';
        state.aiSuggestionsTestStatus = {
          busy: true,
          ok: false,
          message: isZh ? '正在测试连接…' : 'Testing connection…',
        };
        renderActiveHost(true);
        const res = await desktopRpc.project.suggestionsConfig.test({ apiKey, model, baseUrl });
        if (res?.ok) {
          state.aiSuggestionsTestStatus = {
            busy: false,
            ok: true,
            message: isZh
              ? `✓ 连接成功 (${res.model} · ${res.latencyMs || 0}ms)`
              : `✓ Connected (${res.model} · ${res.latencyMs || 0}ms)`,
          };
          flashToast('✓ 连接测试成功', '✓ Connection ok');
        } else {
          const errCode = res?.error || 'request_failed';
          state.aiSuggestionsTestStatus = {
            busy: false,
            ok: false,
            message: isZh ? `连接失败：${errCode}` : `Connection failed: ${errCode}`,
          };
          flashToast('连接测试失败', 'Connection failed', 'error');
        }
        renderActiveHost(true);
      }
      return;
    }

    const rmCodexRepoBtn = target.closest('[data-ms-codex-remove-repo]');
    if (rmCodexRepoBtn) {
      const targetRepo = rmCodexRepoBtn.getAttribute('data-ms-codex-remove-repo') || '';
      const curList = Array.isArray(studioPrefs.get().codexRelayAllowedRepos)
        ? studioPrefs.get().codexRelayAllowedRepos
        : [];
      studioPrefs.patch({
        codexRelayAllowedRepos: curList.filter((r) => !isSameRepoAllowlistPath(r, targetRepo)),
      });
      flashToast('✓ 已从白名单移除', '✓ Removed from allowlist');
      return;
    }

    const wfProjBtn = target.closest('[data-ms-wf-proj-dir][data-ms-wf-proj-mode], [data-ms-wf-proj-dir][data-ms-wf-proj-remote-kill]');
    if (wfProjBtn && desktopRpc.isAvailable()) {
      const dirPath = wfProjBtn.getAttribute('data-ms-wf-proj-dir') || '';
      if (!dirPath) return;
      const remoteKill = wfProjBtn.getAttribute('data-ms-wf-proj-remote-kill');
      const patch = remoteKill
        ? { dirPath, gatesPatch: { remoteKill } }
        : { dirPath, mode: wfProjBtn.getAttribute('data-ms-wf-proj-mode') || 'default' };
      const res = await desktopRpc.git.policy.set(patch, { timeoutMs: 5000 });
      if (res?.ok) {
        state.gitWorkflowStatus = res;
        renderActiveHost(true);
        flashToast(
          remoteKill ? '✓ 已更新远端清理策略' : '✓ 已更新项目护栏',
          remoteKill ? '✓ Remote cleanup policy saved' : '✓ Project workflow saved'
        );
      } else if (res?.error === 'policy_locked' || res?.retryable) {
        flashToast('策略文件正忙，请重试', 'Policy busy (locked), please retry', 'error');
      } else {
        flashToast(
          remoteKill ? '更新远端清理策略失败' : '更新项目护栏失败',
          'Update failed',
          'error'
        );
      }
      return;
    }

    const aiPresetBtn = target.closest('[data-ms-ai-model-preset]');
    if (aiPresetBtn && desktopRpc.isAvailable()) {
      const presetModel = aiPresetBtn.getAttribute('data-ms-ai-model-preset') || '';
      const modelInput = root.querySelector('[data-ms-ai-input="model"]');
      if (modelInput && presetModel) modelInput.value = presetModel;
      const res = await desktopRpc.project.suggestionsConfig.save({ model: presetModel });
      if (res?.ok) {
        state.aiSuggestionsCfg = res;
        state.aiSuggestionsTestStatus = null;
        renderActiveHost(true);
        flashToast('✓ 已切换模型', '✓ Model updated');
      }
      return;
    }

    const swBtn = target.closest('[data-ms-kind][data-ms-key]');
    if (swBtn) {
      const kind = swBtn.getAttribute('data-ms-kind');
      const key = swBtn.getAttribute('data-ms-key');
      const nextVal = swBtn.getAttribute('aria-checked') !== 'true';
      if (kind === 'studio') {
        studioPrefs.patch({ [key]: nextVal });
        if (key === 'fleetDelegationEnabled' && desktopRpc.isAvailable()) {
          const res = await syncFleetPluginByPref(nextVal);
          if (res?.ok) {
            flashToast(
              nextVal ? '✓ 已开启自动派发子 Agent（插件已同步）' : '✓ 已关闭自动派发子 Agent（已立即生效，重启后移除静态规则）',
              nextVal ? '✓ Auto subagent delegation enabled (plugin synced)' : '✓ Auto subagent delegation disabled (active now; restart clears static rules)'
            );
          } else {
            flashToast('✓ 已保存（插件同步稍后重试）', '✓ Saved (plugin sync pending)');
          }
        } else {
          flashToast('✓ 已保存', '✓ Saved');
        }
      } else if (kind === 'base') {
        studioPrefs.setBaseModule(key, nextVal);
        flashToast('✓ 已保存', '✓ Saved');
      } else if (kind === 'opus-cp') {
        const curCp = Object.assign({ plan: true, risk: true, debug: true, stop: true }, studioPrefs.get().opusGateCheckpoints || {});
        curCp[key] = nextVal;
        studioPrefs.patch({ opusGateCheckpoints: curCp });
        flashToast('✓ 已保存', '✓ Saved');
      } else if (kind === 'ac-trigger') {
        const curTr = Object.assign({ longTimer: true, modelRequest: true, highWater: false }, studioPrefs.get().autoCompactTriggers || {});
        curTr[key] = nextVal;
        studioPrefs.patch({ autoCompactTriggers: curTr });
        flashToast('✓ 已保存', '✓ Saved');
      } else if (kind === 'ai-sugg' && desktopRpc.isAvailable()) {
        const res = await desktopRpc.project.suggestionsConfig.save({ [key]: nextVal });
        if (res?.ok) {
          state.aiSuggestionsCfg = res;
          renderActiveHost(true);
          flashToast('✓ 已保存', '✓ Saved');
        }
      } else if (kind === 'wf-global' && desktopRpc.isAvailable()) {
        const res = await desktopRpc.git.policy.set({ [key]: nextVal }, { timeoutMs: 5000 });
        if (res?.ok) {
          state.gitWorkflowStatus = res;
          renderActiveHost(true);
          flashToast('✓ 已保存', '✓ Saved');
        } else if (res?.error === 'policy_locked' || res?.retryable) {
          flashToast('策略文件正忙，请重试', 'Policy busy (locked), please retry', 'error');
        } else {
          flashToast('保存失败', 'Save failed', 'error');
        }
      }
      return;
    }

    const segBtn = target.closest('[data-ms-seg-kind]');
    if (segBtn) {
      const kind = segBtn.getAttribute('data-ms-seg-kind');
      const key = segBtn.getAttribute('data-ms-seg-key');
      const val = segBtn.getAttribute('data-ms-seg-val');
      if (kind === 'wf-global' && desktopRpc.isAvailable()) {
        const res = await desktopRpc.git.policy.set({ [key]: val }, { timeoutMs: 5000 });
        if (res?.ok) {
          state.gitWorkflowStatus = res;
          renderActiveHost(true);
          flashToast('✓ 已保存', '✓ Saved');
        } else if (res?.error === 'policy_locked' || res?.retryable) {
          flashToast('策略文件正忙，请重试', 'Policy busy (locked), please retry', 'error');
        } else {
          flashToast('保存失败', 'Save failed', 'error');
        }
        return;
      } else if (kind === 'studio') {
        applyStudioSeg(key, val);
      } else if (kind === 'studio-num') {
        const numVal = Number(val);
        if (Number.isFinite(numVal)) {
          studioPrefs.patch({ [key]: numVal });
          flashToast('✓ 已保存', '✓ Saved');
        }
      } else if (kind === 'cjk') {
        studioPrefs.setCjkScale(val);
        flashToast('✓ 已保存', '✓ Saved');
      } else if (kind === 'step') {
        await studioPrefs.setStepStreamMode(val);
        flashToast('✓ 已保存', '✓ Saved');
      } else if (kind === 'tier') {
        const curMap = Object.assign({}, studioPrefs.get().defaultTierByFamily || {});
        curMap[key] = val;
        if (PREVIEW_SAMPLE_GROUPS[key]) {
          const grp = PREVIEW_SAMPLE_GROUPS[key];
          const matched = grp.items.find((it) => it.tier.toLowerCase() === String(val).toLowerCase());
          if (matched) state.fxPreviewSelectedByModel[key] = matched.label;
        }
        studioPrefs.patch({ defaultTierByFamily: curMap });
        flashToast('✓ 已保存', '✓ Saved');
      }
      return;
    }

    const hideRow = target.closest('[data-ms-hide-model]');
    if (hideRow) {
      const name = hideRow.getAttribute('data-ms-hide-model');
      if (!name) return;
      const cur = studioPrefs.get();
      const set = new Set(cur.hiddenModels || []);
      const willHide = !set.has(name);
      if (willHide) set.add(name);
      else set.delete(name);
      studioPrefs.patch({
        customizeModelList: willHide ? true : cur.customizeModelList,
        hiddenModels: Array.from(set),
      });
      flashToast('✓ 已保存', '✓ Saved');
    }
  });

  root.addEventListener('input', (e) => {
    const target = e.target;
    if (target?.matches?.('input[data-ms-ap-range]')) {
      const key = target.getAttribute('data-ms-ap-range');
      const unit = target.getAttribute('data-ms-ap-unit') || '';
      const numVal = Number(target.value);
      if (key && Number.isFinite(numVal)) {
        const valEl = root.querySelector(`[data-ms-ap-val="${key}"]`);
        if (valEl) valEl.textContent = `${Math.round(numVal)}${unit}`;
        appearance?.previewRange?.(key, numVal);
        const pv = root.querySelector('[data-ap-preview]');
        if (pv?.style) setAppearanceRangeVar(pv, key, numVal, '--agy-ap-pv-');
      }
      return;
    }
    if (!target?.matches?.('[data-ms-codex-input]')) return;
    const key = target.getAttribute('data-ms-codex-input');
    const form = ensureCodexForm(state);
    if (key === 'baseUrl') {
      form.baseUrl = target.value.trim();
      form.baseUrlCleared = !form.baseUrl;
    } else if (key === 'apiKey') {
      form.apiKey = target.value;
    }
    state.codexFormDirty = true;
  });

  root.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target?.matches?.('[data-ms-codex-repo-input]')) {
      e.preventDefault();
      root.querySelector('[data-ms-action="codex-add-repo"]')?.click();
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey || !RADIO_NAV_KEYS.has(e.key)) return;
    const radio = e.target?.closest?.('[role="radio"]');
    const group = radio?.closest?.('[role="radiogroup"]');
    if (!radio || !group || !root.contains(group)) return;
    const radios = Array.from(group.querySelectorAll('[role="radio"]')).filter((el) => !el.disabled && !el.hidden);
    const curIdx = radios.indexOf(radio);
    if (curIdx < 0 || radios.length < 2) return;
    let nextIdx = curIdx;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = (curIdx + 1) % radios.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = (curIdx - 1 + radios.length) % radios.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = radios.length - 1;
    const nextRadio = radios[nextIdx];
    if (!nextRadio) return;
    e.preventDefault();
    if (nextRadio === radio && radio.getAttribute('aria-checked') === 'true') {
      radio.focus?.();
      return;
    }
    const liveSel = buildRadioFocusSelector(nextRadio);
    if (nextRadio.hasAttribute('data-ms-wp')) {
      const wpId = nextRadio.getAttribute('data-ms-wp');
      if (wpId) {
        studioPrefs.patch({ appearanceWallpaper: wpId });
        flashToast('✓ 已切换壁纸', '✓ Wallpaper updated');
      }
    } else if (nextRadio.getAttribute('data-ms-seg-kind') === 'studio') {
      const segKey = nextRadio.getAttribute('data-ms-seg-key');
      const segVal = nextRadio.getAttribute('data-ms-seg-val');
      if (segKey && segVal !== null) applyStudioSeg(segKey, segVal);
    } else {
      nextRadio.click();
    }
    if (nextRadio.isConnected) {
      for (const r of radios) {
        const active = r === nextRadio;
        r.setAttribute('aria-checked', active ? 'true' : 'false');
        if (r.hasAttribute('tabindex')) r.tabIndex = active ? 0 : -1;
      }
      nextRadio.focus?.();
    } else if (liveSel) {
      root.querySelector(liveSel)?.focus?.();
    }
  });

  root.addEventListener('dragenter', (e) => {
    const zone = e.target?.closest?.(AP_DROP_SELECTOR);
    if (!zone) return;
    e.preventDefault();
    clearDropZones(zone);
    zone.classList.add('agy-ap-drop-active');
  });

  root.addEventListener('dragover', (e) => {
    const zone = e.target?.closest?.(AP_DROP_SELECTOR);
    if (!zone) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    if (!zone.classList.contains('agy-ap-drop-active')) {
      clearDropZones(zone);
      zone.classList.add('agy-ap-drop-active');
    }
  });

  root.addEventListener('dragleave', (e) => {
    const zone = e.target?.closest?.(AP_DROP_SELECTOR);
    if (!zone) return;
    if (e.relatedTarget && zone.contains(e.relatedTarget)) return;
    zone.classList.remove('agy-ap-drop-active');
  });

  root.addEventListener('dragend', () => clearDropZones());

  root.addEventListener('drop', async (e) => {
    const zone = e.target?.closest?.(AP_DROP_SELECTOR);
    if (!zone) return;
    e.preventDefault();
    clearDropZones();
    const file = extractTransferFile(e.dataTransfer);
    if (!file) {
      flashToast('仅支持 PNG / JPG / WebP', 'PNG / JPG / WebP only', 'error');
      return;
    }
    await uploadAppearanceFile(file);
  });

  const onDocPaste = async (e) => {
    if (root.isConnected) everConnected = true;
    else if (everConnected) {
      dispose();
      return;
    }
    if (e.defaultPrevented || e.__agyApPasteHandled) return;
    if (!isAppearanceViewActive(root)) return;
    if (isEditableTarget(e.target) || isEditableTarget(doc?.activeElement)) return;
    const file = extractTransferFile(e.clipboardData, { imageOnly: true });
    if (!file) return;
    e.__agyApPasteHandled = true;
    e.preventDefault();
    await uploadAppearanceFile(file);
  };

  doc?.addEventListener?.('paste', onDocPaste, true);

  function dispose() {
    doc?.removeEventListener?.('paste', onDocPaste, true);
    clearDropZones();
    delete root.__agyMsDispose;
  }
  root.__agyMsDispose = dispose;

  root.addEventListener('change', async (e) => {
    const target = e.target;
    if (!target) return;
    if (target.matches?.('select[data-ms-host]')) {
      const hostKey = target.getAttribute('data-ms-host');
      const numVal = Number(target.value);
      if (hostKey && Number.isFinite(numVal)) {
        await studioPrefs.setHostPref(hostKey, numVal);
        flashToast('✓ 已同步宿主配置', '✓ Host preference saved');
      }
      return;
    }
    if (target.matches?.('input[data-ms-ap-range]')) {
      const key = target.getAttribute('data-ms-ap-range');
      const numVal = Number(target.value);
      if (key && Number.isFinite(numVal)) {
        studioPrefs.patch({ [key]: Math.round(numVal) });
        flashToast('✓ 已保存', '✓ Saved');
      }
      return;
    }
    if (target.matches?.('input[data-ms-ap-file]')) {
      await uploadAppearanceFile(target.files?.[0]);
      return;
    }
    if (target.matches?.('input[data-ms-file-input]')) {
      const file = target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const prevFleet = studioPrefs.get().fleetDelegationEnabled !== false;
        const res = await studioPrefs.importConfig(parsed);
        if (res.ok) {
          const afterFleet = studioPrefs.get().fleetDelegationEnabled !== false;
          if (prevFleet !== afterFleet) syncFleetPluginByPref(afterFleet);
          flashToast('✓ 已导入配置', '✓ Config imported');
        } else {
          flashToast('配置格式无效', 'Invalid config JSON', 'error');
        }
      } catch {
        flashToast('读取配置文件失败', 'Failed to read JSON file', 'error');
      }
    }
  });

  return dispose;
}
