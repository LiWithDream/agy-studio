/**
 * Cold-boot Mendel flag recovery runtime.
 * Detects fresh loopback cold-boots where FeatureManager customFlags arrived empty,
 * probes GetMendelFlags on a bounded non-starving schedule, and reloads once when idle.
 */
export const COLD_MENDEL_HEALED_KEY = 'agy_cold_mendel_healed';

const PROBE_DELAYS_MS = [2500, 5000, 8500, 13000];
const FRESH_BOOT_WINDOW_MS = 30000;
const MAX_FIBER_SCAN = 1500;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;
const MENDEL_ENDPOINT = '/exa.language_server_pb.LanguageServerService/GetMendelFlags';
const TARGET_FLAGS = new Set(['enable-sidebar-redesign', 'enable-plugins']);
const SEL_NATIVE_NAV = '[data-testid="automations-button"], [data-testid="plugins-button"]';
const SEL_BUSY_UI =
  '[role="dialog"]:not([aria-hidden="true"]), #agy-maga-settings-drawer[data-open="true"], ' +
  '#agy-maga-settings-drawer[data-open="1"], #ag-claude-projects-view[data-open="true"], ' +
  'button[data-testid="input-cancel-button"]';
const SEL_PICKER_HOSTS = '#agy-capsule-picker-host, [data-agy-capsule-host="1"], [data-agy-picker-host="1"]';

function defaultReadCustomFlags(doc) {
  if (!doc) return null;
  const rootEl = doc.getElementById?.('root');
  let start = null;
  for (const el of [rootEl, rootEl?.firstElementChild, doc.body?.firstElementChild, doc.body]) {
    if (!el) continue;
    const key = Object.keys(el).find((k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
    if (key && el[key]) { start = el[key]; break; }
  }
  if (!start) return null;
  const queue = [start], seen = new Set();
  for (let i = 0; i < queue.length && seen.size < MAX_FIBER_SCAN; i++) {
    const f = queue[i];
    if (!f || seen.has(f)) continue;
    seen.add(f);
    const flags = f.memoizedProps?.value?.runtimeEnvironment?.customFlags;
    if (Array.isArray(flags)) return flags;
    if (f.current) queue.push(f.current);
    if (f.child) queue.push(f.child);
    if (f.sibling) queue.push(f.sibling);
  }
  return null;
}

const SEL_COMPOSER_CONTAINERS = '[data-testid="agent-input-box"], #antigravity\\.agentSidePanelInputBox';
const SEL_EDITABLE_FIELDS = 'textarea, input, [contenteditable="true"], [data-lexical-editor="true"]';
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;

function readEditableText(el) {
  if (!el) return '';
  if (el.matches?.('textarea, input')) return String(el.value ?? '').replace(ZERO_WIDTH_RE, '').trim();
  return String(el.textContent ?? '').replace(ZERO_WIDTH_RE, '').trim();
}

function hasComposerDraft(doc) {
  for (const box of doc?.querySelectorAll?.(SEL_COMPOSER_CONTAINERS) || []) {
    if (box.matches?.(SEL_EDITABLE_FIELDS)) {
      if (readEditableText(box)) return true;
      continue;
    }
    for (const field of box.querySelectorAll?.(SEL_EDITABLE_FIELDS) || []) {
      if (readEditableText(field)) return true;
    }
  }
  const active = doc?.activeElement;
  if (active && active !== doc.body && active.matches?.(SEL_EDITABLE_FIELDS)) {
    return Boolean(readEditableText(active));
  }
  return false;
}

function hasOpenCapsulePopover(doc) {
  for (const host of doc?.querySelectorAll?.(SEL_PICKER_HOSTS) || []) {
    try {
      if (host.shadowRoot?.querySelector?.(':popover-open')) return true;
    } catch {}
  }
  return false;
}

const isUserBusy = (doc) => !doc || hasComposerDraft(doc) || hasOpenCapsulePopover(doc) || Boolean(doc.querySelector?.(SEL_BUSY_UI));

export function createColdBootHealRuntime({ studioPrefs, env = {} } = {}) {
  const win = env.windowObj ?? (typeof window !== 'undefined' ? window : null);
  const doc = env.documentObj ?? win?.document ?? (typeof document !== 'undefined' ? document : null);
  const fetchImpl = env.fetchFn ?? (typeof win?.fetch === 'function' ? win.fetch.bind(win) : (typeof fetch === 'function' ? fetch : null));
  const nowFn = env.nowFn ?? (() => win?.performance?.now?.() ?? 0);
  const setTimer = env.setTimeoutFn ?? ((fn, ms) => (win?.setTimeout ?? setTimeout)(fn, ms));
  const clearTimer = env.clearTimeoutFn ?? ((id) => (win?.clearTimeout ?? clearTimeout)(id));
  const reloadFn = env.reloadFn ?? (() => win?.location?.reload?.());
  const readCustomFlagsFn = env.readCustomFlagsFn ?? (() => defaultReadCustomFlags(doc));

  let disposed = false, done = false, inFlight = false, timerId = null, attemptIdx = 0;

  const isEnabled = () => studioPrefs?.get?.()?.uiModules?.coldBootHealer !== false;
  const hasNativeNav = () => Boolean(doc?.querySelector?.(SEL_NATIVE_NAV));
  const cancelTimer = () => { if (timerId !== null) { clearTimer(timerId); timerId = null; } };
  const readHealed = () => { try { return win?.sessionStorage?.getItem?.(COLD_MENDEL_HEALED_KEY) === '1'; } catch { return true; } };
  const markHealed = () => { try { win.sessionStorage.setItem(COLD_MENDEL_HEALED_KEY, '1'); return true; } catch { return false; } };

  async function probeMendelActive() {
    let csrf = '';
    try { csrf = win?.__APP_CONFIG__?.csrfToken || win?.localStorage?.getItem?.('agy_session_csrf_token') || ''; } catch {}
    const res = await fetchImpl(MENDEL_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-codeium-csrf-token': csrf, 'connect-protocol-version': '1' },
      body: '{}',
    });
    if (!res?.ok) return false;
    const exps = (await res.json())?.experimentConfig?.experiments;
    return Array.isArray(exps) && exps.some((e) => e && !e.disabled && TARGET_FLAGS.has(e.keyString));
  }

  function scheduleNext() {
    if (disposed || done || timerId !== null || inFlight) return;
    if (attemptIdx >= PROBE_DELAYS_MS.length) { done = true; return; }
    timerId = setTimer(() => { timerId = null; void runProbe(); }, PROBE_DELAYS_MS[attemptIdx++]);
  }

  async function runProbe() {
    if (disposed || done) return;
    if (!isEnabled()) { cancelTimer(); return; }
    if (readHealed() || hasNativeNav()) { done = true; cancelTimer(); return; }
    inFlight = true;
    let active = false;
    try { active = await probeMendelActive(); } catch { active = false; } finally { inFlight = false; }
    if (disposed || done || !isEnabled()) return;
    if (readHealed() || hasNativeNav()) { done = true; cancelTimer(); return; }
    if (active && !isUserBusy(doc)) {
      done = true;
      cancelTimer();
      if (markHealed()) reloadFn();
      return;
    }
    scheduleNext();
  }

  function read() {
    if (disposed || done) return { action: 'noop' };
    if (!isEnabled()) return { action: 'cancel' };
    if (!win || !doc || !fetchImpl || readHealed() || !LOOPBACK_ORIGIN_RE.test(win.location?.origin || '') || hasNativeNav()) {
      return { action: 'done' };
    }
    if (timerId !== null || inFlight) return { action: 'noop' };
    if (attemptIdx >= PROBE_DELAYS_MS.length || nowFn() >= FRESH_BOOT_WINDOW_MS) return { action: 'done' };
    if (!doc.querySelector?.('[data-testid="sidebar-navigation-items"]')) return { action: 'noop' };
    const flags = readCustomFlagsFn();
    return Array.isArray(flags) && flags.length === 0 ? { action: 'schedule' } : { action: 'noop' };
  }

  function write(_snapshot, plan) {
    const p = plan ?? read();
    if (!p || p.action === 'noop') return;
    if (p.action === 'cancel') cancelTimer();
    else if (p.action === 'done') { done = true; cancelTimer(); }
    else if (p.action === 'schedule') scheduleNext();
  }

  function dispose() { disposed = true; done = true; cancelTimer(); }

  return { topics: ['sidebar', 'route'], read, write, dispose };
}
