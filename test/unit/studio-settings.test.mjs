import { withDomGlobals } from '../helpers/dom.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createStudioPrefsRuntime } from '../../desktop/modules/studio-prefs.mjs';
import { createSettingsHostModule, createStudioSettingsRuntime } from '../../desktop/modules/studio-settings.mjs';
import { handleRemoteSettingsClick, handleRemoteSettingsInput, stopRemotePairingTimer } from '../../desktop/modules/settings/remote-events.mjs';
import { renderL2Remote } from '../../desktop/modules/settings/remote-view.mjs';
import { handleUpdateSettingsClick, loadStudioVersionInfoIfNeeded, startUpdateStatusPolling, stopUpdateStatusPolling } from '../../desktop/modules/settings/update-events.mjs';
import { LEGACY_VIEW_ALIASES, SETTINGS_CATEGORIES, SETTINGS_VIEWS, resolveCanonicalView } from '../../desktop/modules/settings/nav-registry.mjs';
import { renderL1, renderSettingsRail, renderSettingsViewBody } from '../../desktop/modules/settings/views.mjs';
import { renderL2Automation } from '../../desktop/modules/settings/views-autonomy.mjs';
import { renderL2Chat } from '../../desktop/modules/settings/views-chat.mjs';
import { renderL2Models, renderL3ModelsCatalog } from '../../desktop/modules/settings/views-models.mjs';
import { renderL2Rules, renderL3GitWorkflow } from '../../desktop/modules/settings/views-rules.mjs';
import { DEFAULT_STUDIO_PREFS } from '../../studio/shared/prefs-schema.mjs';

function withDom(t, html, { url = 'http://127.0.0.1/c/conv-settings-1', rpc = async () => ({ ok: true }) } = {}) {
  const { window } = new JSDOM(html, { url }); const { navigator, MouseEvent, KeyboardEvent } = window;
  withDomGlobals(t, { window, navigator, MouseEvent, KeyboardEvent }); window.__agProjectCall = rpc; t.after(() => window.close());
  return { window, doc: window.document };
}
const panelHtml = '<!doctype html><html data-ag-ux-lang="en"><body><div id="ag-claude-ux-settings-panel"></div></body></html>';

function escapeFrom(el) { el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); }

function openPanel(rt, doc, section, view) {
  rt.sync(); const panel = doc.getElementById('ag-claude-ux-settings-panel'); rt.pushView(section); rt.pushView(view);
  return { panel, find: selector => panel.querySelector(selector) };
}

function settingsRuntime() {
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  return { studioPrefs, rt: createStudioSettingsRuntime({ studioPrefs }) };
}
const flush = async (n = 6) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };

test('Dual-host isolation, single active root, dynamic breadcrumbs, inert drawer, credential wipe & export/brand hygiene', async t => {
  const env = withDom(t, `<!doctype html><html data-ag-ux-lang="en"><body> <div data-testid="overview-panel"><div><button type="button" data-testid="overview-panel-customize-trigger">C</button></div></div>
    <div id="ag-claude-ux-settings-nav"><button type="button"><span>Old</span></button></div> <div id="ag-claude-ux-settings-panel"></div> <button id="prev-focus-btn" type="button">Prev</button> </body></html>`, { rpc: async action => {
    if (action === 'codex.status') {
      return { ok: true, codexAvailable: true, installed: true, authenticated: false, channel: { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'high', baseUrl: 'https://relay.example.com/v1', hasApiKeyCredential: false } };
    }
    return { ok: true };
  } });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime(); const prevCreateObjUrl = URL.createObjectURL; const prevRevokeObjUrl = URL.revokeObjectURL;
  const downloaded = []; const origAnchorClick = env.window.HTMLAnchorElement.prototype.click;
  try {
    rt.sync(); const panel = doc.getElementById('ag-claude-ux-settings-panel'); const find = selector => panel.querySelector(selector);
    assert.equal(doc.querySelectorAll('#agy-maga-settings-root').length, 1); assert.ok(find('#agy-maga-settings-root.is-page'));
    assert.equal(doc.querySelector('#ag-claude-ux-settings-nav button span')?.textContent, 'AGY Studio');
    assert.equal(find('.agy-ms-title')?.textContent, 'Chat & Interface');
    find('[data-ms-rail-cat="models"]').click(); await flush();
    assert.equal(find('.agy-ms-title')?.textContent, 'Models & Tools');
    find('[data-ms-rail-cat="chat"]').click(); await flush();
    assert.equal(find('.agy-ms-title')?.textContent, 'Chat & Interface');
    const prevBtn = doc.getElementById('prev-focus-btn'); prevBtn.focus(); rt.openDrawer(); const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(doc.querySelectorAll('#agy-maga-settings-root').length, 1, 'only one settings root may exist across drawer and page');
    assert.equal(find('#agy-maga-settings-root'), null, 'page root unmounted while drawer is open'); assert.equal(drawer.getAttribute('role'), 'dialog');
    assert.equal(drawer.getAttribute('aria-label'), 'AGY Studio Settings'); assert.equal(drawer.hasAttribute('aria-hidden'), false);
    assert.equal(drawer.hasAttribute('inert'), false); assert.equal(drawer.inert, false); const toast = drawer.querySelector('.agy-ms-toast');
    assert.equal(toast?.getAttribute('role'), 'status'); assert.equal(toast?.getAttribute('aria-live'), 'polite');
    const l1Navs = Array.from(drawer.querySelectorAll('.agy-ms-cat[data-ms-nav]')).map(el => el.getAttribute('data-ms-nav'));
    assert.deepEqual(l1Navs, ['chat', 'models', 'automation', 'rules', 'appearance', 'remote', 'system'], 'L1 renders all 7 canonical categories in order');
    assert.equal(drawer.querySelectorAll('[data-ms-profile]').length, 0);
    URL.createObjectURL = () => 'blob:test-export'; URL.revokeObjectURL = () => {};
    env.window.HTMLAnchorElement.prototype.click = function clickSpy() { downloaded.push(this.download); };
    drawer.querySelector('[data-ms-nav="system"]').click(); await flush();
    drawer.querySelector('[data-ms-action="export"]').click(); await flush(); assert.equal(downloaded.length, 1);
    assert.match(downloaded[0], /^agy-studio-config-\d{4}-\d{2}-\d{2}\.json$/);
    drawer.querySelector('[data-ms-action="back"]').click(); await flush();
    drawer.querySelector('[data-ms-nav="automation"]').click(); await flush();
    drawer.querySelector('[data-ms-action="toggle-review-guardrails"]').click(); await flush();
    assert.equal(drawer.querySelector('[data-ms-seg-key="commandGuardMode"]'), null, 'commandGuardMode lives only in rules');
    drawer.querySelector('[data-ms-action="back"]').click(); await flush();
    drawer.querySelector('[data-ms-nav="models"]').click(); await flush();
    drawer.querySelector('[data-ms-nav="models-catalog"]').click(); await flush();
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Model Catalog');
    assert.equal(drawer.querySelector('.agy-ms-crumb')?.textContent, 'AGY Studio Settings / Models & Tools');
    drawer.querySelector('[data-ms-action="back"]').click(); await flush();
    drawer.querySelector('[data-ms-nav="models-codex"]').click(); await flush();
    const keyInp = drawer.querySelector('[data-ms-codex-input="apiKey"]');
    assert.ok(keyInp, 'apiKey input renders in models-codex api_key mode');
    keyInp.value = 'test-transient-draft-999';
    keyInp.dispatchEvent(new env.window.Event('input', { bubbles: true })); keyInp.focus(); rt.closeDrawer({ restore: true });
    assert.equal(drawer.getAttribute('aria-hidden'), 'true'); assert.equal(drawer.hasAttribute('inert'), true); assert.equal(drawer.inert, true);
    assert.equal(doc.activeElement, prevBtn, 'closing drawer restores focus out of inert drawer'); assert.equal(doc.querySelectorAll('#agy-maga-settings-root').length, 1);
    assert.ok(find('#agy-maga-settings-root')); assert.equal(find('.agy-ms-title')?.textContent, 'Chat & Interface'); rt.openDrawer();
    rt.pushView('models'); rt.pushView('models-codex'); await flush();
    assert.equal(drawer.querySelector('[data-ms-codex-input="apiKey"]')?.value, '', 'transient API key draft must be cleared on drawer close');
  } finally {
    URL.createObjectURL = prevCreateObjUrl; URL.revokeObjectURL = prevRevokeObjUrl; env.window.HTMLAnchorElement.prototype.click = origAnchorClick; rt.dispose();
    studioPrefs.dispose();
  }
});

test('Flattened 7-category rail/drawer navigation, legacy route aliases, and zero duplicate entry points', async t => {
  const env = withDom(t, panelHtml, {
    rpc: async action => {
      if (action === 'codex.status') {
        return { ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' } };
      }
      if (action === 'git.policy.get') return { ok: true, guardActive: true, policy: { defaultMode: 'observe', blockForcePushProtected: true, blockPushTags: false }, projectsSummary: [], staleProjects: [], recentEvents: [] };
      if (action === 'remote.status.get') return { ok: true, config: { enabled: false, port: 18791, transport: 'loopback', allowedHosts: ['127.0.0.1'], allowedOrigins: [] }, gateway: { running: false, port: 18791, healthStatus: 'off' }, devices: [] };
      if (action === 'studio.update.status') return { ok: true, local: { version: '2.7.0' }, status: { inProgress: false } };
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    // Legacy route aliasing unit checks
    const expectedAliases = {
      workspace: 'chat', stream: 'chat', 'stream-auto-compact': 'automation', 'models-opus-gate': 'automation',
      'models-theme': 'models', 'models-tiers': 'models-catalog', 'models-hidden': 'models-catalog',
      'workspace-git-workflow': 'rules-git-repos', 'appearance-studio': 'appearance-wallpaper',
    };
    assert.deepEqual(LEGACY_VIEW_ALIASES, expectedAliases);
    for (const [legacy, canonical] of Object.entries(expectedAliases)) {
      assert.equal(resolveCanonicalView(legacy), canonical, `${legacy} aliases to ${canonical}`);
    }
    assert.equal(resolveCanonicalView('workspace-ai-suggestions'), 'l1');
    assert.equal(resolveCanonicalView('workspace-ai-suggestions', 'chat'), 'chat');

    // Page rail mode: all 7 categories + L3 drill + rail switch reset
    rt.sync(); const panel = doc.getElementById('ag-claude-ux-settings-panel'); const find = s => panel.querySelector(s);
    const root = find('#agy-maga-settings-root.is-page'); assert.ok(root);
    assert.ok(find('.agy-ms-rail'));
    assert.ok(find('.agy-ms-rail-btn.is-active[data-ms-rail-cat="chat"]'));
    assert.ok(find('.agy-ms-rail-btn[data-ms-rail-cat="chat"] .agy-ms-rail-lbl'));
    assert.equal(find('[data-ms-rail-cat="chat"]')?.hasAttribute('data-ms-nav'), false);
    assert.equal(find('[data-ms-rail-cat="chat"]')?.getAttribute('aria-current'), 'page');
    const pageAssertions = [
      ['chat', 'Chat & Interface', '[data-ms-key="hideThinkingProse"]'],
      ['models', 'Models & Tools', '[data-ms-key="modelEffortPicker"]'],
      ['automation', 'Workflow & Automation', '[data-ms-action="toggle-review-guardrails"]'],
      ['rules', 'Safety & Behavior', '[data-ms-seg-key="commandGuardMode"]'],
      ['appearance', 'Appearance & Language', '[data-ms-seg-key="appearanceAccent"]'],
      ['remote', 'Remote Control', '[data-ms-remote-toggle="enabled"]'],
      ['system', 'General & Updates', '[data-ms-action="export"]'],
    ];
    for (const [catId, title, marker] of pageAssertions) {
      find(`[data-ms-rail-cat="${catId}"]`).click(); await flush();
      assert.equal(find('.agy-ms-title')?.textContent, title);
      assert.equal(find('[data-ms-rail-cat][aria-current="page"]')?.getAttribute('data-ms-rail-cat'), catId);
      assert.equal(find('[data-ms-action="back"]'), null, `page L2 ${catId} has no back button`);
      assert.ok(find(marker), `page L2 ${catId} renders ${marker}`);
    }
    // Drill to L3 in page mode, then back, then click rail to replace pane cleanly
    find('[data-ms-rail-cat="models"]').click(); await flush();
    find('[data-ms-nav="models-catalog"]').click(); await flush();
    assert.equal(find('.agy-ms-title')?.textContent, 'Model Catalog');
    assert.ok(find('[data-ms-action="back"]'));
    assert.equal(find('[data-ms-rail-cat="models"]')?.classList.contains('is-active'), true);
    find('[data-ms-rail-cat="rules"]').click(); await flush();
    assert.equal(find('.agy-ms-title')?.textContent, 'Safety & Behavior');
    assert.equal(find('[data-ms-action="back"]'), null, 'rail click from L3 resets stack cleanly');

    // Drawer stack mode: l1 -> category -> L3 -> Back + legacy runtime routing
    rt.openDrawer(); const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.ok(drawer.querySelector('#agy-maga-settings-root.is-drawer'));
    assert.equal(drawer.querySelector('.agy-ms-rail'), null);
    drawer.querySelector('[data-ms-nav="models"]').click(); await flush();
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Models & Tools');
    drawer.querySelector('[data-ms-nav="models-catalog"]').click(); await flush();
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Model Catalog');
    drawer.querySelector('[data-ms-action="back"]').click(); await flush();
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Models & Tools');
    drawer.querySelector('[data-ms-action="back"]').click(); await flush();
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'AGY Studio Settings');
    rt.openDrawer('models-opus-gate'); await flush();
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Workflow & Automation');
    rt.closeDrawer({ immediate: true }); await flush();
    rt.openDrawer('workspace-ai-suggestions'); await flush();
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'AGY Studio Settings');
    rt.closeDrawer({ immediate: true }); await flush();

    // Zero duplicate entry points across every canonical view
    const allViews = ['l1', ...SETTINGS_CATEGORIES.map(c => c.id), ...Object.keys(SETTINGS_VIEWS).filter(k => SETTINGS_VIEWS[k].level === 3)];
    const commandGuardViews = []; const effortPickerViews = [];
    const host = doc.createElement('div');
    for (const viewName of allViews) {
      host.replaceChildren(renderSettingsViewBody(viewName, {
        p: { ...studioPrefs.get(), autoCompactMode: 'semi' },
        base: { modules: {} },
        catalog: { families: [], executors: [] },
        state: { reviewGuardrailsOpen: true, remoteStatus: { ok: true, config: { enabled: false, port: 18791, transport: 'loopback', allowedHosts: ['127.0.0.1'], allowedOrigins: [] }, gateway: { running: false, healthStatus: 'off' }, devices: [] } },
        viewCtx: { studioPrefs, state: { reviewGuardrailsOpen: true }, L: (_zh, en) => en, doc },
      }));
      if (host.querySelector('[data-ms-seg-key="commandGuardMode"]')) commandGuardViews.push(viewName);
      if (host.querySelector('[data-ms-key="modelEffortPicker"]')) effortPickerViews.push(viewName);
      assert.equal(host.querySelector('[data-ms-seg-key="autoCompactMinWaitSec"]'), null, `${viewName} must not render autoCompactMinWaitSec`);
      assert.equal(host.querySelector('[data-ms-kind="ac-trigger"][data-ms-key="modelRequest"]'), null, `${viewName} must not render modelRequest`);
      for (const retiredAction of ['sync-opus-plugin', 'sync-auto-compact-plugin', 'trigger-opus-gate', 'trigger-compact-now', 'toggle-autonomy-advanced', 'reset-autonomy-profile']) {
        assert.equal(host.querySelector(`[data-ms-action="${retiredAction}"]`), null, `${viewName} must not render retired ${retiredAction}`);
      }
      assert.equal(host.querySelector('[data-ms-profile]'), null, `${viewName} must not render legacy profile cards`);
    }
    assert.deepEqual(commandGuardViews, ['rules']);
    assert.deepEqual(effortPickerViews, ['models']);
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Toasts fail honestly on sync errors, keyboard radio arrows restore focus, and Back wipes Codex API key draft', async t => {
  let failSyncs = true;
  const env = withDom(t, panelHtml, {
    rpc: async action => {
      if (action === 'codex.status') {
        return { ok: true, codexAvailable: true, installed: true, authenticated: false, channel: { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'high', baseUrl: '', hasApiKeyCredential: false } };
      }
      if (action === 'studio.fastIo.sync' || action === 'opus.plugin.sync' || action === 'fleet.plugin.sync') {
        return failSyncs ? { ok: false, error: 'sync_failed' } : { ok: true, installed: true };
      }
      return { ok: true };
    }
  });
  const { doc } = env;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { autonomyProfile: 'solo', opusGateMode: 'off', motionLevel: 'off', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  try {
    rt.sync(); const panel = doc.getElementById('ag-claude-ux-settings-panel'); const find = selector => panel.querySelector(selector);
    rt.selectCategory('rules'); await flush();
    find('[data-ms-kind="studio"][data-ms-key="fastIoRulesEnabled"]').click(); await flush();
    assert.equal(find('.agy-ms-toast')?.getAttribute('data-tone'), 'error');
    assert.match(find('.agy-ms-toast')?.textContent || '', /Plugin sync failed/);

    rt.selectCategory('chat'); await flush();
    find('[data-ms-seg-kind="step"][data-ms-seg-val="verbose"]').click(); await flush();
    assert.equal(find('.agy-ms-toast')?.getAttribute('data-tone'), 'error');
    assert.match(find('.agy-ms-toast')?.textContent || '', /Some settings could not be applied/);

    failSyncs = false;
    rt.selectCategory('automation'); await flush();
    const offRadio = find('[data-ms-seg-key="opusGateMode"][data-ms-seg-val="off"]'); offRadio.focus();
    offRadio.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); await flush();
    assert.equal(studioPrefs.get().opusGateMode, 'on');
    assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'on', 'ArrowRight restores focus on segmented studio radio');

    rt.selectCategory('rules'); await flush();
    const guardCat = find('[data-ms-seg-key="commandGuardMode"][data-ms-seg-val="catastrophic"]'); guardCat.focus();
    guardCat.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); await flush();
    assert.equal(studioPrefs.get().commandGuardMode, 'strict');
    assert.equal(doc.activeElement?.getAttribute('data-ms-seg-val'), 'strict', 'ArrowRight restores focus on commandGuardMode radio');

    rt.selectCategory('models'); await flush();
    rt.pushView('models-codex'); await flush();
    const keyInp = find('[data-ms-codex-input="apiKey"]');
    keyInp.value = 'test-draft-wipe-back';
    keyInp.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    find('[data-ms-action="back"]').click(); await flush();
    rt.pushView('models-codex'); await flush();
    assert.equal(find('[data-ms-codex-input="apiKey"]')?.value, '', 'navigating back wipes sensitive Codex API key draft');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Remote settings isolates save payloads, renders failed diagnostics honestly, invalidates QR on role/TTL/expiry, and uses disclosure blocks', async t => {
  const savedConfigs = []; let diagMode = 'throw'; let pairingResp = null;
  const env = withDom(t, '<!doctype html><html><body><div id="rem-root"></div></body></html>', {
    rpc: async (action, payload) => {
      if (action === 'remote.config.save') {
        savedConfigs.push(JSON.parse(JSON.stringify(payload)));
        return { ok: true, config: { ...baseStatus.config, ...payload }, gateway: baseStatus.gateway, hostCount: 1, activeDeviceCount: 0, devices: [] };
      }
      if (action === 'remote.diagnostics.run') {
        if (diagMode === 'throw') throw new Error('daemon_down');
        if (diagMode === 'fail-no-items') return { ok: false, error: 'bridge_timeout' };
        return { ok: true, items: [{ level: 'info', message: 'Gateway healthy' }] };
      }
      if (action === 'remote.pairing.create') return pairingResp;
      return { ok: true };
    }
  });
  const baseStatus = {
    ok: true,
    config: { enabled: false, port: 18791, transport: 'loopback', allowedHosts: ['127.0.0.1', 'localhost'], allowedOrigins: [], allowLocalPairingWithoutEdge: true, androidIncludeUaTag: false, androidUaTag: '' },
    gateway: { running: false, port: 18791, healthStatus: 'off' }, hostCount: 1, activeDeviceCount: 0, devices: []
  };
  const { doc } = env; const root = doc.getElementById('rem-root');
  const state = { remoteStatus: JSON.parse(JSON.stringify(baseStatus)), remotePairRole: 'observe', remotePairTtl: 120 }; const toasts = []; const L = (_zh, en) => en;
  const render = () => { root.replaceChildren(renderL2Remote(state, { L, doc })); };
  const ctx = { state, renderActiveHost: () => render(), flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }) };
  try {
    render(); assert.ok(root.querySelector('details.agy-ms-disclosure'), 'Android APK options render in a details.agy-ms-disclosure block');
    const portInp = root.querySelector('[data-ms-remote-input="port"]'); portInp.value = '19999'; handleRemoteSettingsInput(portInp, root, ctx);
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-toggle="enabled"]'), root, ctx);
    assert.deepEqual(savedConfigs.at(-1), { enabled: true }, 'gateway toggle must NOT commit unsaved port');
    assert.equal(root.querySelector('[data-ms-remote-input="port"]')?.value, '19999', 'unsaved port draft survives gateway toggle re-render'); diagMode = 'throw';
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="diagnose"]'), root, ctx); assert.equal(toasts.at(-1).tone, 'error');
    assert.ok(root.querySelector('.agy-ms-remote-diag-item[data-level="error"]'));
    assert.doesNotMatch(root.textContent || '', /All gateway config, permission, and build checks passed/); diagMode = 'fail-no-items';
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="diagnose"]'), root, ctx);
    assert.ok(root.querySelector('.agy-ms-remote-diag-item[data-level="error"]'));
    assert.doesNotMatch(root.textContent || '', /All gateway config, permission, and build checks passed/); diagMode = 'ok';
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="diagnose"]'), root, ctx);
    assert.ok(root.querySelector('details.agy-ms-disclosure summary')?.textContent?.includes('Diagnostics passed'));
    pairingResp = { ok: true, code: 'PAIR-1111', pairingUrl: 'http://127.0.0.1:18791/#pair=AAA', role: 'observe', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'), 'active pairing renders QR SVG');
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="steer"]'), root, ctx);
    assert.equal(state.remotePairing, null, 'changing pair role invalidates existing QR'); assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);
    pairingResp = { ok: true, code: 'PAIR-2222', pairingUrl: 'http://127.0.0.1:18791/#pair=BBB', role: 'steer', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'));
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-ttl="300"]'), root, ctx);
    assert.equal(state.remotePairing, null, 'changing pair TTL invalidates existing QR'); assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);
    state.remotePairing = { ok: true, code: 'PAIR-OLD', pairingUrl: 'http://127.0.0.1:18791/#pair=OLD', role: 'steer', expiresAt: Date.now() - 1000 }; render();
    assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null, 'expired pairing must not render QR SVG'); assert.match(root.textContent || '', /Pairing QR expired/);
    const copyUrlBtn = doc.createElement('button'); copyUrlBtn.setAttribute('data-ms-remote-action', 'copy-pair-url');
    await handleRemoteSettingsClick(copyUrlBtn, root, ctx); assert.equal(toasts.at(-1).tone, 'error'); assert.match(toasts.at(-1).text, /expired/i);
  } finally { stopRemotePairingTimer(state); }
});

test('Update polling tolerates bounded bridge drops, times out cleanly, guards duplicate starts, and enforces monotonic poll generations', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const toasts = []; let pollCalls = 0; const state1 = { updateJob: { inProgress: true, phase: 'restarting' }, updateDisconnectCount: 0 };
    startUpdateStatusPolling(state1, {
      pollIntervalMs: 50, maxDisconnectTicks: 3, flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }), renderActiveHost: () => {},
      callRpc: async () => {
        pollCalls += 1;
        if (pollCalls <= 2) return { ok: false, error: 'bridge_down' };
        return { ok: true, local: { version: '2.7.0' }, status: { inProgress: false, phase: 'succeeded', toVersion: '2.7.0' } };
      }
    });
    t.mock.timers.tick(55); await flush(); assert.equal(state1.updateDisconnectCount, 1); assert.equal(state1.updatePollActive, true); t.mock.timers.tick(55); await flush();
    assert.equal(state1.updateDisconnectCount, 2); t.mock.timers.tick(55); await flush(); assert.equal(state1.updateDisconnectCount, 0);
    assert.equal(state1.updatePollActive, false); assert.equal(state1.updateJob.phase, 'succeeded'); assert.match(toasts.at(-1).text, /updated/i); const toasts2 = [];
    const state2 = { updateJob: { inProgress: true, phase: 'restarting' }, updateDisconnectCount: 0 };
    startUpdateStatusPolling(state2, {
      pollIntervalMs: 50, maxDisconnectTicks: 2, flashToast: (_zh, en, tone = 'ok') => toasts2.push({ text: en, tone }), renderActiveHost: () => {}, callRpc: async () => ({ ok: false, error: 'bridge_down' })
    });
    for (let i = 0; i < 3; i += 1) { t.mock.timers.tick(55); await flush(); }
    assert.equal(state2.updatePollActive, false); assert.equal(state2.updateJob.phase, 'failed'); assert.equal(state2.updateJob.error, 'reconnect_timeout');
    assert.equal(toasts2.at(-1).tone, 'error'); let staleResolve = null; const state3 = { updateJob: { inProgress: true, phase: 'downloading' } };
    startUpdateStatusPolling(state3, { pollIntervalMs: 50, maxDisconnectTicks: 2, renderActiveHost: () => {}, callRpc: () => new Promise(resolve => { staleResolve = resolve; }) });
    t.mock.timers.tick(55); await flush(2); assert.ok(staleResolve, 'poll tick RPC started'); stopUpdateStatusPolling(state3);
    staleResolve({ ok: true, local: { version: '9.9.9' }, status: { inProgress: false, phase: 'succeeded' } }); await flush();
    assert.equal(state3.updateVersionInfo, undefined, 'stopped generation must ignore stale tick result'); assert.equal(state3.updatePollActive, false); let startCalls = 0;
    let startResolve = null; const state4 = { updateArmed: true }; const fakeBtn = { closest: () => ({ getAttribute: () => 'update-confirm' }) };
    const opts = {
      state: state4, renderActiveHost: () => {}, flashToast: () => {},
      callRpc: action => {
        if (action === 'studio.update.start') { startCalls += 1; return new Promise(resolve => { startResolve = resolve; }); }
        return Promise.resolve({ ok: true, local: { version: '2.6.0' }, status: { inProgress: true, phase: 'downloading' } });
      }
    };
    const p1 = handleUpdateSettingsClick(fakeBtn, opts); const p2 = handleUpdateSettingsClick(fakeBtn, opts); await p2;
    assert.equal(startCalls, 1, 'duplicate update-confirm while starting must be ignored');
    startResolve({ ok: true, started: true, status: { inProgress: true, phase: 'downloading' } }); await p1; const genAfterStart = state4.updatePollGen;
    loadStudioVersionInfoIfNeeded(state4, 'l1', () => {}, opts.callRpc); await flush();
    assert.equal(state4.updatePollGen, genAfterStart, 'version load must not restart active polling'); stopUpdateStatusPolling(state4);
  } finally { t.mock.timers.reset(); }
});

test('Automation collapsible guardrails, 2-trigger Auto-Compact, Models preview/MCP & merged L3 models-catalog', async t => {
  const dom = new JSDOM(panelHtml, { url: 'http://127.0.0.1/c/conv-wave1-views' });
  const { window } = dom; const doc = window.document;
  withDomGlobals(t, { window, navigator: window.navigator, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent });
  t.after(() => window.close());
  const L = (_zh, en) => en;
  const Lzh = zh => zh;
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'off', updatedAt: 1 } });
  const openMcpCalls = [];
  const rt = createStudioSettingsRuntime({
    studioPrefs,
    runtime: {
      FEAT: {},
      L,
      state: { disposed: false },
      setLeafText: () => {},
      scheduleSync: () => {},
      customizations: { openCustomizationsCategory: cat => openMcpCalls.push(cat) },
    },
  });
  try {
    // 1. Collapsible Review guardrails (collapsed by default -> inline expand) + Custom badges
    const collapsedHost = doc.createElement('div');
    collapsedHost.appendChild(renderL2Automation({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus' }, { state: { reviewGuardrailsOpen: false }, L, doc }));
    const toggleBtn = collapsedHost.querySelector('[data-ms-action="toggle-review-guardrails"]');
    assert.ok(toggleBtn);
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(collapsedHost.querySelector('[data-ms-guardrails-body="1"]'), null);
    assert.match(toggleBtn.textContent || '', /3\/3 triggers · 2\/chat/);

    const collapsedZhHost = doc.createElement('div');
    collapsedZhHost.appendChild(renderL2Automation({ ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus' }, { state: { reviewGuardrailsOpen: false }, L: Lzh, doc }));
    assert.match(collapsedZhHost.querySelector('[data-ms-action="toggle-review-guardrails"]')?.textContent || '', /3\/3 触发 · 2次\/对话/);

    const expandedHost = doc.createElement('div');
    expandedHost.appendChild(renderL2Automation({
      ...DEFAULT_STUDIO_PREFS, opusGateModel: 'opus', opusGateMaxAutoPerSession: 5,
      autoCompactHighWaterPct: 72, autoCompactTriggers: { longTimer: true, modelRequest: false, highWater: true },
    }, { state: { reviewGuardrailsOpen: true }, L, doc }));
    const guardBody = expandedHost.querySelector('[data-ms-guardrails-body="1"]');
    assert.ok(guardBody);
    assert.deepEqual(Array.from(guardBody.querySelectorAll('[data-ms-kind="opus-cp"]')).map(el => el.getAttribute('data-ms-key')), ['plan', 'risk', 'stop']);
    assert.equal(guardBody.querySelector('[data-ms-seg-key="opusGateMinQuota5hPct"]'), null);
    assert.equal(guardBody.querySelector('[data-ms-seg-key="opusGateMinQuotaWeeklyPct"]'), null);
    assert.equal(guardBody.querySelector('[data-ms-seg-key="opusGateMaxAutoPerSession"][data-ms-seg-val="5"]')?.textContent, 'Custom (5)');

    // 2-trigger Auto-Compact: 65/70/75/80/85% + Custom(72%), only longTimer & highWater
    const hwVals = Array.from(expandedHost.querySelectorAll('[data-ms-seg-key="autoCompactHighWaterPct"]')).map(el => el.getAttribute('data-ms-seg-val'));
    assert.deepEqual(hwVals, ['65', '70', '75', '80', '85', '72']);
    assert.equal(expandedHost.querySelector('[data-ms-seg-key="autoCompactHighWaterPct"][data-ms-seg-val="72"]')?.textContent, 'Custom (72%)');
    assert.deepEqual(Array.from(expandedHost.querySelectorAll('[data-ms-kind="ac-trigger"]')).map(el => el.getAttribute('data-ms-key')), ['longTimer', 'highWater']);
    assert.equal(expandedHost.querySelector('[data-ms-seg-key="autoCompactMinWaitSec"]'), null);
    assert.equal(expandedHost.querySelector('[data-ms-seg-key="autoCompactThresholdPct"]'), null);
    assert.equal(expandedHost.querySelector('[data-ms-seg-key="autoCompactHighWaterTokens"]'), null);

    // Runtime interactions on Automation, Models & Models-Catalog
    rt.sync(); const panel = doc.getElementById('ag-claude-ux-settings-panel'); const find = s => panel.querySelector(s);
    rt.selectCategory('automation'); await flush();
    assert.equal(find('[data-ms-action="toggle-review-guardrails"]')?.getAttribute('aria-expanded'), 'false');
    find('[data-ms-action="toggle-review-guardrails"]').click(); await flush();
    assert.equal(find('[data-ms-action="toggle-review-guardrails"]')?.getAttribute('aria-expanded'), 'true');
    find('[data-ms-kind="opus-cp"][data-ms-key="plan"]').click(); await flush();
    assert.equal(studioPrefs.get().opusGateCheckpoints.plan, false);
    assert.match(find('[data-ms-action="toggle-review-guardrails"]')?.textContent || '', /2\/3 triggers/);
    find('[data-ms-seg-key="autoCompactHighWaterPct"][data-ms-seg-val="75"]').click(); await flush();
    assert.equal(studioPrefs.get().autoCompactHighWaterPct, 75);
    assert.equal(studioPrefs.get().autoCompactThresholdPct, 75, 'thresholdPct syncs with unified autoCompactHighWaterPct');
    studioPrefs.patch({ autoCompactHighWaterTokens: 300000 });
    find('[data-ms-seg-key="autoCompactHighWaterPct"][data-ms-seg-val="85"]').click(); await flush();
    assert.equal(studioPrefs.get().autoCompactHighWaterPct, 85);
    assert.equal(studioPrefs.get().autoCompactThresholdPct, 85);
    assert.equal(studioPrefs.get().autoCompactHighWaterTokens, 0, 'selecting percentage clears hidden legacy token limit');
    find('[data-ms-kind="ac-trigger"][data-ms-key="highWater"]').click(); await flush();
    assert.equal(studioPrefs.get().autoCompactTriggers.highWater, false);

    // Models L2: inline effort preview, simplified effortTheme, open-mcp-servers
    const modelsHost = doc.createElement('div');
    modelsHost.appendChild(renderL2Models(studioPrefs.get(), { families: [], executors: [] }, {
      studioPrefs, state: {}, L, doc,
      renderCapsulePreview: (_p, d) => Object.assign((d || doc).createElement('div'), { className: 'agy-ms-inline-preview' }),
    }));
    assert.ok(modelsHost.querySelector('.agy-ms-inline-preview'));
    assert.deepEqual(
      Array.from(modelsHost.querySelectorAll('[data-ms-seg-key="effortTheme"]')).map(el => el.getAttribute('data-ms-seg-val')),
      ['auto', 'gemini', 'claude', 'codex']
    );
    rt.openDrawer('models'); await flush();
    doc.querySelector('#agy-maga-settings-drawer [data-ms-action="open-mcp-servers"]').click(); await flush();
    assert.deepEqual(openMcpCalls, ['mcp']);
    assert.equal(rt.isDrawerOpen(), false, 'open-mcp-servers closes drawer before opening Customizations -> MCP');

    // Merged L3 models-catalog: tiers + hidden models on one page
    const sampleCatalog = {
      families: [
        { name: 'Gemini 4 Neon', displayName: 'Gemini 4 Neon', isMultiTier: true, items: [{ tier: 'low' }, { tier: 'medium' }, { tier: 'high' }] },
        { name: 'Claude Opus 5.5', displayName: 'Claude Opus 5.5', isMultiTier: false, items: [{ tier: 'medium' }] },
      ],
      executors: [],
    };
    const catHost = doc.createElement('div');
    catHost.appendChild(renderL3ModelsCatalog({ ...DEFAULT_STUDIO_PREFS, customizeModelList: true, hiddenModels: ['Claude Opus 5.5'] }, sampleCatalog, { L, doc }));
    assert.ok(catHost.querySelector('[data-ms-seg-kind="tier"][data-ms-seg-key="Gemini 4 Neon"][data-ms-seg-val="high"]'));
    assert.ok(catHost.querySelector('[data-ms-action="reset-tiers"]'));
    assert.ok(catHost.querySelector('[data-ms-key="customizeModelList"]'));
    assert.equal(catHost.querySelector('[data-ms-hide-model="Claude Opus 5.5"]')?.getAttribute('aria-pressed'), 'true');
    assert.ok(catHost.querySelector('[data-ms-action="show-all-models"]'));

    // Runtime interactions on models-catalog (hide-model + show-all-models + customizeModelList)
    rt.selectCategory('models'); await flush();
    rt.pushView('models-catalog'); await flush();
    find('[data-ms-kind="studio"][data-ms-key="customizeModelList"]').click(); await flush();
    assert.equal(studioPrefs.get().customizeModelList, true);
    find('[data-ms-action="show-all-models"]').click(); await flush();
    assert.equal(studioPrefs.get().customizeModelList, false);
    assert.deepEqual(studioPrefs.get().hiddenModels, []);
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Safety & Behavior view (renderL2Rules) renders clean global switches & Git defaults without per-project docs', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>'); const doc = dom.window.document;
  try {
    const enHost = doc.createElement('div');
    enHost.appendChild(renderL2Rules({ ...DEFAULT_STUDIO_PREFS, conversationMemoryEnabled: true, fastIoRulesEnabled: true }, { state: {}, L: (_zh, en) => en, doc }));
    assert.equal(enHost.querySelector('[data-ms-key="conversationMemoryEnabled"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(enHost.querySelector('[data-ms-key="fastIoRulesEnabled"]')?.getAttribute('aria-checked'), 'true');
    assert.ok(enHost.querySelector('[data-ms-seg-key="commandGuardMode"][data-ms-seg-val="catastrophic"]'));
    assert.ok(enHost.querySelector('[data-ms-seg-key="defaultMode"][data-ms-seg-val="observe"]'));
    assert.ok(enHost.querySelector('[data-ms-kind="wf-global"][data-ms-key="blockForcePushProtected"]'));
    assert.ok(enHost.querySelector('[data-ms-kind="wf-global"][data-ms-key="blockPushTags"]'));
    assert.ok(enHost.querySelector('[data-ms-nav="rules-git-repos"]'));
    // Project-specific docs, memory lists & locks belong to the Project Page, never generic Settings.
    assert.equal(enHost.querySelector('[data-ms-gl-locks]'), null);
    assert.equal(enHost.querySelector('[data-ms-gl-git-block]'), null);

    const zhHost = doc.createElement('div');
    zhHost.appendChild(renderL2Rules({ ...DEFAULT_STUDIO_PREFS, conversationMemoryEnabled: false, fastIoRulesEnabled: false }, { state: {}, L: zh => zh, doc }));
    assert.match(zhHost.textContent || '', /通用行为与记忆/);
    assert.match(zhHost.textContent || '', /对话记忆/);
    assert.match(zhHost.textContent || '', /通用行为准则/);
    assert.match(zhHost.textContent || '', /命令与 Git 安全/);
    assert.equal(zhHost.querySelector('[data-ms-key="fastIoRulesEnabled"]')?.getAttribute('aria-checked'), 'false');

    const dedicatedL3Host = doc.createElement('div');
    dedicatedL3Host.appendChild(renderL3GitWorkflow({
      gitWorkflowStatus: { guardActive: true, policy: { defaultMode: 'observe', projects: {} }, projectsSummary: [{ name: 'demo-repo', dirPath: '/tmp/demo-repo', mode: 'protect-main', gates: { remoteKill: 'dedicated' } }] },
    }, { L: (_zh, en) => en, doc }));
    assert.equal(dedicatedL3Host.querySelector('[data-ms-wf-proj-remote-kill="dedicated"]')?.getAttribute('aria-checked'), 'true');
  } finally { dom.window.close(); }
});

test('Safety & Behavior drawer runtime toggles global memory & conduct switches without loading per-project guidelines', async t => {
  const rpcCalls = [];
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'studio.fastIo.sync') return { ok: true, installed: payload?.enabled !== false && payload?.remove !== true };
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.openDrawer('rules'); await flush(10); const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Safety & Behavior');
    assert.equal(drawer.querySelector('.agy-ms-crumb')?.textContent, 'AGY Studio Settings');
    assert.equal(rpcCalls.some(c => c.action === 'studio.guidelines.get'), false, 'generic Settings must not fetch per-project guidelines');
    drawer.querySelector('[data-ms-kind="studio"][data-ms-key="conversationMemoryEnabled"]').click(); await flush();
    assert.equal(studioPrefs.get().conversationMemoryEnabled, false);
    drawer.querySelector('[data-ms-kind="studio"][data-ms-key="conversationMemoryEnabled"]').click(); await flush();
    assert.equal(studioPrefs.get().conversationMemoryEnabled, true);
    assert.ok(rpcCalls.some(c => c.action === 'anchors.plugin.sync'));
    rt.pushView('models'); await flush();
    assert.equal(drawer.querySelector('.agy-ms-title')?.textContent, 'Models & Tools');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Native settings host removal and recreation disposes stale root and wipes transient API credentials', async t => {
  const mountNativeSettingsHost = doc => {
    const splitRoot = doc.createElement('div'); splitRoot.setAttribute('data-split-root', 'true'); const sidebar = doc.createElement('div');
    sidebar.setAttribute('data-testid', 'settings-sidebar'); const itemWrap = doc.createElement('div'); const anchorBtn = doc.createElement('button');
    anchorBtn.type = 'button'; anchorBtn.setAttribute('data-testid', 'settings-nav-item-Appearance'); anchorBtn.textContent = 'Appearance'; itemWrap.appendChild(anchorBtn);
    sidebar.appendChild(itemWrap); const rightOuter = doc.createElement('div'); const rightContent = doc.createElement('div'); rightOuter.appendChild(rightContent);
    splitRoot.append(sidebar, rightOuter); doc.body.appendChild(splitRoot);
  };
  const env = withDom(t, '<!doctype html><html data-ag-ux-lang="en"><body></body></html>', { rpc: async action => {
    if (action === 'codex.status') {
      return { ok: true, codexAvailable: true, installed: true, authenticated: false, channel: { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'high', baseUrl: 'https://relay.example.com/v1', hasApiKeyCredential: false } };
    }
    return { ok: true };
  } });
  const { doc } = env; const prevRafDesc = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  globalThis.requestAnimationFrame = cb => { cb(); return 0; }; const { studioPrefs, rt } = settingsRuntime();
  const settingsHost = createSettingsHostModule({ FEAT: { i18n: false }, L: (_zh, en) => en, state: { disposed: false }, syncAttrTargetSet: () => {}, setLeafText: (el, s) => { if (el) el.textContent = String(s); }, scheduleSync: () => rt.sync() });
  try {
    mountNativeSettingsHost(doc); settingsHost.reconcileSettingsPanel(); rt.sync();
    doc.querySelector('#ag-claude-ux-settings-nav [data-testid="settings-nav-item-ClaudeUX"]').click(); rt.sync(); await flush();
    const oldPanel = doc.getElementById('ag-claude-ux-settings-panel'); const oldRoot = oldPanel?.querySelector('#agy-maga-settings-root');
    assert.ok(oldRoot, 'embedded native settings root must mount'); assert.equal(typeof oldRoot.__agyMsDispose, 'function'); let disposeCalls = 0;
    const origDispose = oldRoot.__agyMsDispose; oldRoot.__agyMsDispose = () => { disposeCalls += 1; origDispose(); }; rt.selectCategory('models');
    rt.pushView('models-codex'); await flush(); const oldKeyInput = oldRoot.querySelector('[data-ms-codex-input="apiKey"]');
    assert.ok(oldKeyInput, 'models-codex apiKey input must exist'); oldKeyInput.value = 'test-unsaved-native-draft-123';
    oldKeyInput.dispatchEvent(new env.window.Event('input', { bubbles: true })); assert.equal(oldKeyInput.value, 'test-unsaved-native-draft-123');
    doc.body.replaceChildren(); settingsHost.reconcileSettingsPanel(); rt.sync(); await flush();
    assert.equal(disposeCalls, 1, 'old root __agyMsDispose must be called on native host removal');
    assert.equal(oldRoot.__agyMsDispose, null, 'old root __agyMsDispose must be cleared after disposal');
    assert.equal(oldKeyInput.value, '', 'old detached apiKey input value must be wiped'); mountNativeSettingsHost(doc); settingsHost.reconcileSettingsPanel();
    doc.querySelector('#ag-claude-ux-settings-nav [data-testid="settings-nav-item-ClaudeUX"]').click(); rt.sync(); await flush();
    const newPanel = doc.getElementById('ag-claude-ux-settings-panel'); const newRoot = newPanel?.querySelector('#agy-maga-settings-root');
    assert.ok(newRoot && newRoot !== oldRoot, 'recreated native host must mount a fresh settings root');
    const newKeyInput = newRoot.querySelector('[data-ms-codex-input="apiKey"]');
    assert.ok(newKeyInput && newKeyInput !== oldKeyInput, 'recreated models-codex apiKey input must mount');
    assert.equal(newKeyInput.value, '', 'no plaintext API key may leak across close/reopen');
  } finally {
    if (prevRafDesc) Object.defineProperty(globalThis, 'requestAnimationFrame', prevRafDesc); else delete globalThis.requestAnimationFrame;
    settingsHost.detachSettingsPanel(); rt.dispose(); studioPrefs.dispose();
  }
});

test('Delayed remote pairing RPC after role/TTL switch is discarded and revokes superseded daemon pairing code', async t => {
  const pairingCalls = []; let resolveDelayedPair = null;
  const env = withDom(t, '<!doctype html><html><body><div id="rem-root"></div></body></html>', { rpc: async (action, payload) => {
    if (action === 'remote.pairing.create') {
      pairingCalls.push(JSON.parse(JSON.stringify(payload || {})));
      if (payload?.clear === true) return { ok: true, cleared: true };
      return new Promise(resolve => { resolveDelayedPair = resolve; });
    }
    return { ok: true };
  } });
  const { doc } = env; const root = doc.getElementById('rem-root');
  const state = {
    remoteStatus: {
      ok: true,
      config: { enabled: true, port: 18791, transport: 'loopback', allowedHosts: ['127.0.0.1', 'localhost'], allowedOrigins: [], allowLocalPairingWithoutEdge: true, androidIncludeUaTag: false, androidUaTag: '' },
      gateway: { running: true, port: 18791, healthStatus: 'ok' }, hostCount: 1, activeDeviceCount: 0, devices: []
    },
    remotePairRole: 'steer', remotePairTtl: 120, remotePairing: null
  };
  const toasts = []; const L = (_zh, en) => en; const render = () => { root.replaceChildren(renderL2Remote(state, { L, doc })); };
  const ctx = { state, renderActiveHost: () => render(), flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }) };
  try {
    render(); const pairPromise = handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairPending, true);
    assert.equal(pairingCalls.length, 1); assert.deepEqual(pairingCalls[0], { role: 'steer', ttlSec: 120 }); assert.equal(typeof resolveDelayedPair, 'function');
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="observe"]'), root, ctx);
    assert.equal(state.remotePairRole, 'observe');
    assert.equal(state.remotePairPending, false);
    assert.equal(state.remotePairing, null);
    assert.deepEqual(pairingCalls.at(-1), { clear: true }, 'switching role while pairing is pending revokes daemon code'); const callsBeforeResolve = pairingCalls.length;
    resolveDelayedPair({ ok: true, role: 'steer', code: 'DUMMY', pairingUrl: 'http://127.0.0.1:18791/#pair=DUMMY', expiresAt: Date.now() + 120_000 }); await pairPromise;
    await flush(); assert.equal(state.remotePairing, null, 'superseded delayed pairing response must keep state.remotePairing null');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box svg'), null, 'superseded delayed pairing must render no QR SVG');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);
    assert.equal(pairingCalls.length, callsBeforeResolve + 1, 'late ok pairing response must immediately send scoped { clear: true, code }');
    assert.deepEqual(pairingCalls.at(-1), { clear: true, code: 'DUMMY' }); assert.equal(toasts.length, 0, 'superseded pairing must not flash a ready toast');
    resolveDelayedPair = null; const ttlPairPromise = handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx);
    assert.deepEqual(pairingCalls.at(-1), { role: 'observe', ttlSec: 120 });
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-ttl="300"]'), root, ctx); assert.equal(state.remotePairTtl, 300);
    assert.deepEqual(pairingCalls.at(-1), { clear: true }); const callsBeforeTtlResolve = pairingCalls.length;
    resolveDelayedPair({ ok: true, role: 'observe', code: 'DUMMY-TTL', pairingUrl: 'http://127.0.0.1:18791/#pair=DUMMY-TTL', expiresAt: Date.now() + 120_000 });
    await ttlPairPromise; await flush(); assert.equal(state.remotePairing, null, 'TTL-superseded delayed pairing must stay null');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box svg'), null); assert.equal(pairingCalls.length, callsBeforeTtlResolve + 1);
    assert.deepEqual(pairingCalls.at(-1), { clear: true, code: 'DUMMY-TTL' });
  } finally { stopRemotePairingTimer(state); }
});

test('Remote save-config & gateway toggle revoke active pairing, and delayed steer response preserves replacement observe QR', async t => {
  const pairingCalls = []; const savedConfigs = []; const pendingPairResolvers = []; let nextImmediatePair = null;
  let remoteCfg = { enabled: true, port: 18791, transport: 'loopback', allowedHosts: ['127.0.0.1', 'localhost'], allowedOrigins: [], allowLocalPairingWithoutEdge: true, androidIncludeUaTag: false, androidUaTag: '' };
  const env = withDom(t, '<!doctype html><html><body><div id="rem-root"></div></body></html>', {
    rpc: async (action, payload) => {
      if (action === 'remote.config.save') {
        savedConfigs.push(JSON.parse(JSON.stringify(payload || {}))); remoteCfg = { ...remoteCfg, ...(payload || {}) };
        return { ok: true, config: { ...remoteCfg }, gateway: { running: remoteCfg.enabled, port: remoteCfg.port, healthStatus: remoteCfg.enabled ? 'ok' : 'off' }, hostCount: 1, activeDeviceCount: 0, devices: [] };
      }
      if (action === 'remote.pairing.create') {
        pairingCalls.push(JSON.parse(JSON.stringify(payload || {})));
        if (payload?.clear === true) return { ok: true, cleared: true };
        if (nextImmediatePair) { const resp = nextImmediatePair; nextImmediatePair = null; return resp; }
        return new Promise(resolve => { pendingPairResolvers.push(resolve); });
      }
      return { ok: true };
    }
  });
  const { doc } = env; const root = doc.getElementById('rem-root');
  const state = {
    remoteStatus: { ok: true, config: { ...remoteCfg }, gateway: { running: true, port: 18791, healthStatus: 'ok' }, hostCount: 1, activeDeviceCount: 0, devices: [] }, remotePairRole: 'steer',
    remotePairTtl: 120, remotePairing: null
  };
  const toasts = []; const L = (_zh, en) => en; const render = () => { root.replaceChildren(renderL2Remote(state, { L, doc })); };
  const ctx = { state, renderActiveHost: () => render(), flashToast: (_zh, en, tone = 'ok') => toasts.push({ text: en, tone }) };
  try {
    render();
    nextImmediatePair = { ok: true, role: 'steer', code: 'STEER-SAVE', pairingUrl: 'http://127.0.0.1:18791/#pair=STEER-SAVE', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairing?.code, 'STEER-SAVE');
    assert.ok(root.querySelector('.agy-ms-remote-qr-box svg')); const pairCallsBeforeSave = pairingCalls.length;
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="save-config"]'), root, ctx); await flush(); assert.equal(savedConfigs.length, 1);
    assert.equal(state.remotePairing, null, 'save-config must clear active pairing'); assert.equal(root.querySelector('.agy-ms-remote-qr-box'), null);
    assert.equal(pairingCalls.length, pairCallsBeforeSave + 1, 'save-config must revoke active daemon pairing'); assert.deepEqual(pairingCalls.at(-1), { clear: true });
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="observe"]'), root, ctx); assert.equal(state.remotePairRole, 'observe');
    assert.equal(state.remotePairing, null);
    nextImmediatePair = { ok: true, role: 'observe', code: 'OBS-TOGGLE-OFF', pairingUrl: 'http://127.0.0.1:18791/#pair=OBS-TOGGLE-OFF', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairing?.code, 'OBS-TOGGLE-OFF');
    const pairCallsBeforeOff = pairingCalls.length; await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-toggle="enabled"]'), root, ctx); await flush();
    assert.equal(state.remoteStatus.config.enabled, false); assert.equal(state.remotePairing, null, 'toggling gateway off must clear active pairing');
    assert.equal(pairingCalls.length, pairCallsBeforeOff + 1); assert.deepEqual(pairingCalls.at(-1), { clear: true });
    nextImmediatePair = { ok: true, role: 'observe', code: 'OBS-TOGGLE-ON', pairingUrl: 'http://127.0.0.1:18791/#pair=OBS-TOGGLE-ON', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairing?.code, 'OBS-TOGGLE-ON');
    const pairCallsBeforeOn = pairingCalls.length; await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-toggle="enabled"]'), root, ctx); await flush();
    assert.equal(state.remoteStatus.config.enabled, true); assert.equal(state.remotePairing, null, 'toggling gateway on must clear active pairing');
    assert.equal(pairingCalls.length, pairCallsBeforeOn + 1); assert.deepEqual(pairingCalls.at(-1), { clear: true });
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="steer"]'), root, ctx);
    const delayedSteerPromise = handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairPending, true);
    assert.equal(pendingPairResolvers.length, 1); const resolveSteerOld = pendingPairResolvers.shift();
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-pair-role="observe"]'), root, ctx); assert.equal(state.remotePairRole, 'observe');
    assert.deepEqual(pairingCalls.at(-1), { clear: true });
    nextImmediatePair = { ok: true, role: 'observe', code: 'OBS_NEW', pairingUrl: 'http://127.0.0.1:18791/#pair=OBS_NEW', expiresAt: Date.now() + 120_000 };
    await handleRemoteSettingsClick(root.querySelector('[data-ms-remote-action="pair"]'), root, ctx); assert.equal(state.remotePairing?.code, 'OBS_NEW');
    assert.equal(root.querySelector('.agy-ms-remote-qr-code')?.textContent, 'OBS_NEW'); assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'));
    const callsBeforeSteerResolves = pairingCalls.length;
    resolveSteerOld({ ok: true, role: 'steer', code: 'STEER_OLD', pairingUrl: 'http://127.0.0.1:18791/#pair=STEER_OLD', expiresAt: Date.now() + 120_000 });
    await delayedSteerPromise; await flush(); assert.equal(state.remotePairing?.code, 'OBS_NEW', 'replacement observe QR must remain active in state');
    assert.equal(state.remotePairing?.role, 'observe'); assert.ok(root.querySelector('.agy-ms-remote-qr-box svg'), 'replacement observe QR SVG must remain rendered');
    assert.equal(root.querySelector('.agy-ms-remote-qr-code')?.textContent, 'OBS_NEW'); assert.equal(pairingCalls.length, callsBeforeSteerResolves + 1);
    assert.deepEqual(pairingCalls.at(-1), { clear: true, code: 'STEER_OLD' }, 'late stale revocation must be scoped to STEER_OLD');
  } finally { stopRemotePairingTimer(state); }
});

test('Removing native panel before openDrawer, Escape popView, and stale codex-save-config across panel replacement wipe secrets & stay isolated', async t => {
  let resolveOldSave = null;
  const env = withDom(t, panelHtml, {
    rpc: async action => {
      if (action === 'codex.status') {
        return { ok: true, codexAvailable: true, installed: true, authenticated: false, channel: { authMode: 'api_key', model: 'gpt-6.2-sol', reasoningEffort: 'high', baseUrl: 'https://relay.example.com/v1', hasApiKeyCredential: false } };
      }
      if (action === 'codex.config.save') { return new Promise(resolve => { resolveOldSave = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.sync(); const oldPanel = doc.getElementById('ag-claude-ux-settings-panel'); const oldRoot = oldPanel.querySelector('#agy-maga-settings-root'); assert.ok(oldRoot);
    let disposeCalls = 0; const origDispose = oldRoot.__agyMsDispose; oldRoot.__agyMsDispose = () => { disposeCalls += 1; origDispose(); };
    rt.selectCategory('models'); rt.pushView('models-codex'); await flush();
    const oldKeyInput = oldRoot.querySelector('[data-ms-codex-input="apiKey"]');
    oldKeyInput.value = 'test-removed-before-drawer'; oldKeyInput.dispatchEvent(new env.window.Event('input', { bubbles: true })); oldPanel.remove(); rt.openDrawer();
    await flush(); assert.equal(disposeCalls, 1, 'openDrawer must dispose stale mountedPageRoot even without rt.sync()'); assert.equal(oldRoot.__agyMsDispose, null);
    assert.equal(oldKeyInput.value, '', 'detached apiKey input must be wiped by openDrawer()'); const drawer = doc.getElementById('agy-maga-settings-drawer');
    rt.pushView('models'); rt.pushView('models-codex'); await flush(); const drawerKeyInput = drawer.querySelector('[data-ms-codex-input="apiKey"]');
    assert.equal(drawerKeyInput?.value, '', 'drawer models-codex apiKey input must start empty'); drawerKeyInput.value = 'test-escape-draft';
    drawerKeyInput.dispatchEvent(new env.window.Event('input', { bubbles: true })); escapeFrom(drawerKeyInput); await flush();
    assert.equal(rt.isDrawerOpen(), true, 'Escape on nested drawer view pops view instead of closing drawer'); rt.pushView('models-codex'); await flush();
    assert.equal(drawer.querySelector('[data-ms-codex-input="apiKey"]')?.value, '', 'Escape from models-codex must wipe draft'); rt.closeDrawer({ restore: false });
    await flush(); const panelA = doc.createElement('div'); panelA.id = 'ag-claude-ux-settings-panel'; doc.body.appendChild(panelA); rt.sync(); await flush();
    const keyInputA = panelA.querySelector('[data-ms-codex-input="apiKey"]'); assert.ok(keyInputA, 'page stack resumes on models-codex');
    keyInputA.value = 'test-inflight-old'; keyInputA.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    panelA.querySelector('[data-ms-action="codex-save-config"]').click(); await flush(); assert.equal(typeof resolveOldSave, 'function');
    assert.equal(panelA.querySelector('[data-ms-action="codex-save-config"]')?.disabled, true); const activeKeyInputA = panelA.querySelector('[data-ms-codex-input="apiKey"]');
    assert.equal(activeKeyInputA?.value, 'test-inflight-old'); panelA.remove(); const panelB = doc.createElement('div'); panelB.id = 'ag-claude-ux-settings-panel';
    doc.body.appendChild(panelB); rt.sync(); await flush(); assert.equal(activeKeyInputA.value, '', 'old detached apiKey input must be wiped on panel replacement');
    const saveBtnB = panelB.querySelector('[data-ms-action="codex-save-config"]'); assert.ok(saveBtnB);
    assert.equal(saveBtnB.disabled, false, 'replacement panel Save button must be enabled');
    const keyInputB = panelB.querySelector('[data-ms-codex-input="apiKey"]'); keyInputB.value = 'test-new-draft';
    keyInputB.dispatchEvent(new env.window.Event('input', { bubbles: true })); resolveOldSave({ ok: false, error: 'invalid_api_key' }); await flush();
    assert.equal(activeKeyInputA.value, '', 'old detached input must stay empty after stale save resolves');
    assert.equal(panelB.querySelector('[data-ms-codex-input="apiKey"]')?.value, 'test-new-draft', 'replacement panel draft must stay intact');
    assert.equal(panelB.querySelector('[data-ms-action="codex-save-config"]')?.disabled, false);
    assert.equal(panelB.querySelector('[data-ms-codex-msg]'), null, 'stale save result must not leak into replacement status line');
    const toastB = panelB.querySelector('.agy-ms-toast'); assert.notEqual(toastB?.getAttribute('data-visible'), '1', 'stale save toast must not leak');
    assert.equal(toastB?.textContent || '', '');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('In-flight codex-save-config reconciles into state.codexStatus after Escape so reopening models-codex shows saved model', async t => {
  const savePayloads = []; let resolveSave = null; let statusCalls = 0;
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      if (action === 'codex.status') {
        statusCalls += 1;
        return { ok: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' } };
      }
      if (action === 'codex.config.save') { savePayloads.push(JSON.parse(JSON.stringify(payload || {}))); return new Promise(resolve => { resolveSave = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    const { panel, find } = openPanel(rt, doc, 'models', 'models-codex'); await flush();
    assert.equal(find('[data-ms-codex-model="gpt-6.2-sol"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'false'); find('[data-ms-codex-model="gpt-6.2-astra"]').click(); await flush();
    assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true'); find('[data-ms-action="codex-save-config"]').click(); await flush();
    assert.equal(savePayloads.length, 1); assert.equal(savePayloads[0].model, 'gpt-6.2-astra'); assert.equal(typeof resolveSave, 'function');
    const astraBtn = find('[data-ms-codex-model="gpt-6.2-astra"]'); escapeFrom(astraBtn); await flush();
    assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]'), null, 'Escape must pop models-codex');
    resolveSave({ ok: true, status: { ok: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-astra', reasoningEffort: 'high' } } });
    await flush(); rt.pushView('models-codex'); await flush(); assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(find('[data-ms-codex-model="gpt-6.2-sol"]')?.getAttribute('aria-checked'), 'false');
    assert.equal(statusCalls, 1, 'reopening models-codex should use reconciled status without refetching stale status');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});



test('Saving Codex model during delayed initial codex.status does not leave Refresh disabled or overwrite saved model', async t => {
  const savePayloads = []; let resolveInitialStatus = null; let resolveSave = null; let statusCalls = 0;
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      if (action === 'codex.status') { statusCalls += 1; return new Promise(resolve => { resolveInitialStatus = resolve; }); }
      if (action === 'codex.config.save') { savePayloads.push(JSON.parse(JSON.stringify(payload || {}))); return new Promise(resolve => { resolveSave = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.sync(); rt.selectCategory('models'); await flush();
    const find = s => doc.getElementById('ag-claude-ux-settings-panel').querySelector(s);
    assert.equal(statusCalls, 1); assert.equal(typeof resolveInitialStatus, 'function');
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, true, 'Refresh starts disabled while initial codex.status is pending');
    rt.pushView('models-codex'); await flush();
    find('[data-ms-codex-model="gpt-6.2-astra"]').click(); await flush(); find('[data-ms-action="codex-save-config"]').click(); await flush();
    assert.equal(savePayloads.length, 1); assert.equal(savePayloads[0].model, 'gpt-6.2-astra'); assert.equal(typeof resolveSave, 'function');
    const astraBtn = find('[data-ms-codex-model="gpt-6.2-astra"]'); escapeFrom(astraBtn); await flush(); assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]'), null);
    resolveSave({ ok: true, status: { ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-astra', reasoningEffort: 'high' } } });
    await flush();
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, false, 'save reconciliation must clear codexLoading even before old status settles');
    resolveInitialStatus({ ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' } });
    await flush();
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, false, 'Refresh must not remain permanently disabled');
    rt.pushView('models-codex'); await flush();
    assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true');
    assert.equal(find('[data-ms-codex-model="gpt-6.2-sol"]')?.getAttribute('aria-checked'), 'false');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Failed codex-save-config during delayed initial codex.status fences stale status and re-enables Refresh on models view', async t => {
  const savePayloads = []; let resolveInitialStatus = null; let resolveSave = null; let statusCalls = 0;
  const env = withDom(t, panelHtml, {
    rpc: async (action, payload) => {
      if (action === 'codex.status') {
        statusCalls += 1;
        if (statusCalls === 1) return new Promise(resolve => { resolveInitialStatus = resolve; });
        return { ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' } };
      }
      if (action === 'codex.config.save') { savePayloads.push(JSON.parse(JSON.stringify(payload || {}))); return new Promise(resolve => { resolveSave = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.sync(); rt.selectCategory('models'); await flush();
    const find = s => doc.getElementById('ag-claude-ux-settings-panel').querySelector(s);
    assert.equal(statusCalls, 1); assert.equal(typeof resolveInitialStatus, 'function');
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, true, 'Refresh starts disabled while initial codex.status is pending');
    rt.pushView('models-codex'); await flush();
    find('[data-ms-codex-model="gpt-6.2-astra"]').click(); await flush(); find('[data-ms-action="codex-save-config"]').click(); await flush();
    assert.equal(savePayloads.length, 1); assert.equal(savePayloads[0].model, 'gpt-6.2-astra'); assert.equal(typeof resolveSave, 'function');
    resolveSave({ ok: false, error: 'rpc_call_failed' }); await flush(); assert.equal(find('.agy-ms-toast')?.getAttribute('data-tone'), 'error');
    resolveInitialStatus({ ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' } });
    await flush();
    assert.equal(statusCalls, 1);
    assert.equal(find('[data-ms-codex-model="gpt-6.2-astra"]')?.getAttribute('aria-checked'), 'true', 'stale initial codex.status must not overwrite dirty model selection');
    rt.popView(); await flush();
    assert.equal(statusCalls, 2, 'returning to models after fenced initial status fetches fresh status');
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, false, 'Refresh must be enabled once status settles');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Completed codex-oauth-login after Escape fences delayed pre-login codex.status and clears obsolete login message', async t => {
  let resolveFirstStatus = null; let resolveLogin = null; let statusCalls = 0;
  const env = withDom(t, panelHtml, {
    rpc: async action => {
      if (action === 'codex.status') {
        statusCalls += 1;
        if (statusCalls === 1) { return new Promise(resolve => { resolveFirstStatus = resolve; }); }
        return { ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high', hasOauthCredential: true } };
      }
      if (action === 'codex.login.start') { return new Promise(resolve => { resolveLogin = resolve; }); }
      return { ok: true };
    }
  });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    const { panel, find } = openPanel(rt, doc, 'models', 'models-codex'); await flush(); assert.equal(statusCalls, 1); assert.equal(typeof resolveFirstStatus, 'function');
    assert.equal(find('[data-ms-codex-oauth-status]')?.getAttribute('data-ms-codex-oauth-status'), 'pending'); find('[data-ms-action="codex-oauth-login"]').click();
    await flush(); assert.equal(typeof resolveLogin, 'function'); assert.match(find('[data-ms-codex-msg]')?.textContent || '', /Starting OAuth sign-in/);
    const loginBtn = find('[data-ms-action="codex-oauth-login"]'); escapeFrom(loginBtn); await flush(); assert.equal(find('[data-ms-action="codex-oauth-login"]'), null);
    resolveLogin({ ok: true, completed: true }); await flush(); assert.equal(statusCalls, 2, 'completed OAuth login must trigger a fresh codex.status fetch');
    resolveFirstStatus({ ok: true, codexAvailable: true, installed: true, authenticated: false, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high', hasOauthCredential: false } });
    await flush();
    assert.equal(find('[data-ms-codex-refresh]')?.disabled, false);
    rt.pushView('models-codex'); await flush(); assert.equal(find('[data-ms-codex-oauth-status]')?.getAttribute('data-ms-codex-oauth-status'), 'ready');
    assert.match(find('[data-ms-codex-oauth-status]')?.textContent || '', /Ready/);
    assert.equal(find('[data-ms-action="codex-oauth-login"]')?.disabled, false);
    assert.equal(find('[data-ms-codex-msg]'), null, 'obsolete OAuth login progress message must be cleared');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Delayed codex.status started on embedded page re-renders active drawer and re-enables Refresh when it settles', async t => {
  let resolveStatus = null; let statusCalls = 0;
  const env = withDom(t, panelHtml, { rpc: async action => { if (action === 'codex.status') { statusCalls += 1; return new Promise(resolve => { resolveStatus = resolve; }); } return { ok: true }; } });
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.sync(); rt.pushView('models'); await flush(); assert.equal(statusCalls, 1); assert.equal(typeof resolveStatus, 'function');
    rt.openDrawer('models'); await flush(); const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(statusCalls, 1, 'drawer should reuse the in-flight codex.status request');
    assert.equal(drawer.querySelector('[data-ms-codex-refresh]')?.disabled, true, 'drawer Refresh must start disabled while status is pending');
    resolveStatus({ ok: true, codexAvailable: true, installed: true, authenticated: true, channel: { authMode: 'oauth', model: 'gpt-6.2-sol', reasoningEffort: 'high' } });
    await flush();
    assert.equal(drawer.querySelector('[data-ms-codex-refresh]')?.disabled, false, 'drawer Refresh must re-enable automatically when page-started codex.status resolves');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Sidebar Studio entry mounts once after Extensions group, omits Overview gear, toggles drawer & restores focus', async t => {
  const emptyEnv = withDom(t, '<!doctype html><html data-ag-ux-lang="en"><body><div data-testid="overview-panel"><div><button type="button" data-testid="overview-panel-customize-trigger">C</button></div></div></body></html>');
  const { studioPrefs: emptyPrefs, rt: emptyRt } = settingsRuntime();
  try {
    emptyRt.sync();
    assert.equal(emptyEnv.doc.getElementById('agy-studio-sidebar-entry'), null, 'does not mount when sidebar nav anchor is absent');
    assert.equal(emptyEnv.doc.getElementById('agy-maga-settings-trigger'), null, 'retired overview gear never mounts');
  } finally { emptyRt.dispose(); emptyPrefs.dispose(); }

  const env = withDom(t, `<!doctype html><html data-ag-ux-lang="en"><body>
    <aside class="bg-sidebar"><div data-testid="sidebar-navigation-items" class="flex flex-col gap-1">
      <a data-testid="new-conversation-button" href="/">New</a>
      <button type="button" data-testid="automations-button" class="agy-button bg-sidebar-secondary hover:bg-sidebar-muted">Automations</button>
      <div class="group"><a data-testid="plugins-button" href="/customizations">Plugins</a></div>
      <div data-testid="plugin-global-item">Native UI Plugin</div>
    </div></aside>
    <div data-testid="overview-panel"><div><button type="button" data-testid="overview-panel-customize-trigger">C</button></div></div>
  </body></html>`);
  const { doc } = env; const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.sync(); rt.sync();
    const entries = doc.querySelectorAll('#agy-studio-sidebar-entry');
    assert.equal(entries.length, 1, 'double reconcile must remain strictly idempotent');
    const btn = entries[0];
    const navList = doc.querySelector('[data-testid="sidebar-navigation-items"]');
    assert.equal(navList.lastElementChild, btn, 'mounts after entire Extensions group including expanded plugin items');
    assert.equal(btn.getAttribute('data-maga-own'), '1');
    assert.equal(btn.getAttribute('data-ag-i18n-ignore'), '1');
    assert.equal(btn.classList.contains('bg-sidebar-secondary'), false, 'strips transient active class copied from automations button');
    assert.equal(btn.querySelector('.agy-studio-nav-label')?.textContent, 'AGY Studio');
    assert.equal(doc.getElementById('agy-maga-settings-trigger'), null, 'overview gear stays removed');

    btn.focus(); btn.click();
    assert.equal(rt.isDrawerOpen(), true);
    assert.equal(btn.getAttribute('data-active'), 'true');
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    // Host dynamically inserts another native plugin item while button is focused -> repositioning preserves focus
    const extraPlugin = doc.createElement('div'); extraPlugin.setAttribute('data-testid', 'plugin-global-item-2');
    navList.appendChild(extraPlugin);
    rt.sync();
    assert.equal(navList.lastElementChild, btn, 're-anchors after dynamically added native plugin item');
    assert.equal(doc.activeElement, btn, 'repositioning preserves focus on the sidebar button');
    // Second document capture Escape listener (like Projects overlay) must see e.defaultPrevented = true
    let downstreamEscapePrevented = false;
    const onLaterEscape = (ev) => { if (ev.key === 'Escape') downstreamEscapePrevented = ev.defaultPrevented; };
    doc.addEventListener('keydown', onLaterEscape, true);
    const drawerClose = doc.querySelector('#agy-maga-settings-drawer [data-ms-action="close-drawer"]');
    assert.ok(drawerClose); drawerClose.focus();
    escapeFrom(drawerClose);
    doc.removeEventListener('keydown', onLaterEscape, true);
    assert.equal(downstreamEscapePrevented, true, 'Escape consumed by drawer marks defaultPrevented for underlying views');
    assert.equal(rt.isDrawerOpen(), false);
    assert.equal(btn.getAttribute('data-active'), 'false');
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, btn, 'Escape closes drawer and returns focus to sidebar entry');

    // Fallback when [data-testid="sidebar-navigation-items"] is absent: insert directly after wrapped plugins link
    const legacy = doc.createElement('div');
    const legacyAuto = doc.createElement('button'); legacyAuto.setAttribute('data-testid', 'automations-button'); legacyAuto.className = 'agy-button';
    const legacyWrap = doc.createElement('div'); const legacyLink = doc.createElement('a'); legacyLink.setAttribute('href', '/customizations'); legacyWrap.appendChild(legacyLink);
    const legacyList = doc.createElement('div'); legacyList.setAttribute('data-testid', 'conversation-list-sidebar');
    legacy.append(legacyAuto, legacyWrap, legacyList);
    navList.parentElement.replaceWith(legacy);
    rt.sync();
    const moved = doc.getElementById('agy-studio-sidebar-entry');
    assert.equal(moved?.previousElementSibling, legacyWrap, 'fallback anchors right after plugins wrapper and above conversation list');
    assert.equal(moved?.nextElementSibling, legacyList);
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Cold-start sidebar with only raised new-conversation-button mounts flat #agy-studio-sidebar-entry', async t => {
  const env = withDom(t, `<!doctype html><html data-ag-ux-lang="en"><body>
    <aside class="bg-sidebar"><div data-testid="sidebar-navigation-items" class="flex flex-col gap-1">
      <a data-testid="new-conversation-button" href="/" class="agy-sidebar-raised bg-background shadow-sm ring-1 ring-inset ring-border hover:bg-card">New</a>
    </div></aside>
  </body></html>`);
  const { doc } = env;
  const { studioPrefs, rt } = settingsRuntime();
  try {
    rt.sync();
    const btn = doc.getElementById('agy-studio-sidebar-entry');
    assert.ok(btn, 'mounts sidebar entry even when only new-conversation-button is present');
    assert.equal(btn.classList.contains('bg-transparent'), true);
    for (const forbidden of ['agy-sidebar-raised', 'ring-1', 'ring-border', 'shadow-sm', 'bg-background']) {
      assert.equal(btn.classList.contains(forbidden), false, `must not inherit ${forbidden}`);
    }
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Settings drawer docks main content card on wide viewports, falls back to overlay when narrow, and un-docks immediately on close', async t => {
  const hostCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'host-overrides.css'), 'utf8');
  const settingsCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'studio-settings.css'), 'utf8');
  const nativeSheetCss = '.agy-sheet[data-sheet-inset] [data-main-content-body] { margin: 0 8px 8px 0; }';
  const roCallbacks = [];
  let roDisconnected = 0;
  const prevRo = globalThis.ResizeObserver;
  class FakeResizeObserver {
    constructor(cb) { this.cb = cb; roCallbacks.push(cb); }
    observe() {}
    disconnect() { roDisconnected += 1; }
  }
  globalThis.ResizeObserver = FakeResizeObserver;
  t.after(() => { if (prevRo === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = prevRo; });
  const env = withDom(t, `<!doctype html><html data-ag-ux-lang="en"><head><style>${nativeSheetCss}\n${settingsCss}\n${hostCss}</style></head><body>
    <div class="agy-sheet" data-sheet-inset="true"><div data-testid="aux-pane-split"><div data-main-content-body="true"><div data-testid="overview-panel-host" data-agy-panel-handoff="aux-to-ov-closing" style="--agy-hold-ov-gutter:336px"><div class="flex-1"><main data-testid="conversation-view" data-overview-gutter-reserve="true" style="padding-right:336px"></main></div></div></div></div></div>
  </body></html>`);
  const { doc, window } = env;
  const split = doc.querySelector('[data-testid="aux-pane-split"]');
  const mainBody = doc.querySelector('[data-main-content-body]');
  const host = doc.querySelector('[data-testid="overview-panel-host"]');
  const conv = doc.querySelector('[data-testid="conversation-view"]');
  let splitWidth = 1150;
  split.getBoundingClientRect = () => ({ left: 290, top: 0, right: 290 + splitWidth, bottom: 900, width: splitWidth, height: 900 });
  mainBody.getBoundingClientRect = () => ({ left: 290, top: 40, right: 290 + splitWidth, bottom: 892, width: splitWidth, height: 852 });
  host.getBoundingClientRect = () => ({ left: 290, top: 40, right: 290 + splitWidth, bottom: 892, width: splitWidth, height: 852 });
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'full', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  try {
    rt.openDrawer();
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-dock'), '1', 'docks beside main pane when available width >= 920px');
    assert.equal(drawer.style.getPropertyValue('--agy-drawer-dock-top'), '40px', 'aligns docked drawer top flush with main content card');
    assert.equal(drawer.style.getPropertyValue('--agy-drawer-top'), '48px', 'preserves standard overlay drawer top inset');
    assert.equal(window.getComputedStyle(mainBody).marginRight, '460px', 'dock margin-right outranks native .agy-sheet[data-sheet-inset] margin shorthand');
    assert.equal(window.getComputedStyle(conv).paddingRight, '0px', 'dock padding reset outranks Overview gutter & Aux-to-Overview handoff selectors');
    assert.equal(roCallbacks.length, 1, 'attaches ResizeObserver while drawer is open');

    // Sidebar-only width change (without window resize) triggers ResizeObserver and falls back to overlay
    splitWidth = 860;
    roCallbacks[0]();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-dock'), null, 'ResizeObserver drops dock when sidebar expands and workspace shrinks below 920px');

    // Collapsing sidebar (without window resize) re-engages dock
    splitWidth = 1020;
    roCallbacks[0]();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-dock'), '1', 'ResizeObserver re-docks when sidebar collapses and workspace widens');

    // Closing drawer with motion=full drops body dock immediately while preserving drawer[data-dock] during slide-out
    rt.closeDrawer({ restore: true });
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-dock'), null, 'un-docks body push immediately when close begins');
    assert.equal(drawer.getAttribute('data-dock'), '1', 'preserves drawer docked geometry during 500ms slide-out so top/shadow never jump');
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-open'), '1', 'keeps transition scope alive until slide-out finishes');
    assert.ok(roDisconnected >= 1, 'disconnects ResizeObserver on close');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Unified sidebar motion aligns Settings drawer, Overview panel, and Aux sidebars on 500ms expo-out without double-bounce', async t => {
  const tokensCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', '00-tokens.css'), 'utf8');
  const overviewCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'overview-usage.css'), 'utf8');
  const footerCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'footer-capsules.css'), 'utf8');
  const hostCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'host-overrides.css'), 'utf8');
  const settingsCss = fs.readFileSync(path.join(process.cwd(), 'studio', 'styles', 'studio-settings.css'), 'utf8');
  assert.match(tokensCss, /--agy-motion-panel-duration:\s*500ms;/, 'defines 500ms native-matched sidebar duration token');
  assert.doesNotMatch(footerCss, /@keyframes\s+agyAuxReveal/, 'removes mismatched 280ms aux reveal override');
  assert.doesNotMatch(hostCss, /opacity:\s*0\.45\s*!important/, 'removes mismatched 200ms aux closing dim');
  assert.doesNotMatch(hostCss, /transition-duration:\s*220ms\s*!important/, 'leaves docked conversation-view on native 500ms duration');

  const nativeOvCss = '.animate-overview-panel { transition: opacity 400ms cubic-bezier(0.16, 1, 0.3, 1), transform 400ms cubic-bezier(0.16, 1, 0.3, 1); } .animate-overview-panel[data-starting-style] { opacity: 0; transform: translateY(-8px) scale(0.95); }';
  const env = withDom(t, `<!doctype html><html data-ag-ux-lang="en"><head><style>${nativeOvCss}\n${tokensCss}\n${overviewCss}\n${settingsCss}\n${hostCss}</style></head><body>
    <button data-testid="toggle-overview-panel" aria-pressed="true"></button>
    <div class="agy-sheet" data-sheet-inset="true"><div data-testid="aux-pane-split"><div data-main-content-body="true"><div data-testid="overview-panel-host"><div class="flex-1"><main data-testid="conversation-view"></main></div><div class="animate-overview-panel" data-starting-style=""></div></div></div></div></div>
  </body></html>`, { url: 'http://127.0.0.1/c/conv-motion' });
  const { doc, window } = env;
  const ovBtn = doc.querySelector('[data-testid="toggle-overview-panel"]');
  let ovClicks = 0;
  ovBtn.addEventListener('click', () => {
    ovClicks += 1;
    ovBtn.setAttribute('aria-pressed', ovBtn.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
  });
  const ovPanel = doc.querySelector('.animate-overview-panel');
  const ovStyle = window.getComputedStyle(ovPanel);
  assert.match(ovStyle.transform, /^translate3d\(calc\(100% \+ 24px\),\s*0(?:px)?,\s*0(?:px)?\)$/, 'Overview enters horizontally from right edge instead of top-right scale drop');
  assert.equal(ovStyle.opacity, '1', 'Inset Overview stays opaque while sliding cleanly from clipped card edge');

  const split = doc.querySelector('[data-testid="aux-pane-split"]');
  const mainBody = doc.querySelector('[data-main-content-body]');
  split.getBoundingClientRect = () => ({ left: 290, top: 0, right: 1440, bottom: 900, width: 1150, height: 900 });
  mainBody.getBoundingClientRect = () => ({ left: 290, top: 40, right: 1432, bottom: 892, width: 1142, height: 852 });
  const studioPrefs = createStudioPrefsRuntime({ initialPrefs: { motionLevel: 'reduced', updatedAt: 1 } });
  const rt = createStudioSettingsRuntime({ studioPrefs });
  try {
    rt.openDrawer();
    const drawer = doc.getElementById('agy-maga-settings-drawer');
    assert.equal(drawer.getAttribute('data-open'), '1', 'opens synchronously on same frame as dock push');
    assert.equal(drawer.getAttribute('data-dock'), '1', 'marks drawer docked');
    assert.equal(ovClicks, 1, 'closes Overview on drawer open');

    // Closing restores Overview at t=0 in lockstep (no double-bounce delay) and keeps root mounted during 160ms reduced slide
    rt.closeDrawer({ restore: true });
    assert.equal(ovClicks, 2, 'restores Overview synchronously at t=0 so main card and chat reserve move monotonically');
    assert.ok(drawer.querySelector('#agy-maga-settings-root'), 'keeps drawer content mounted while sliding out');
    assert.equal(drawer.getAttribute('data-dock'), '1', 'keeps drawer docked geometry during close slide');
    await new Promise(r => setTimeout(r, 210));
    assert.equal(drawer.querySelector('#agy-maga-settings-root'), null, 'unmounts drawer root after reduced 160ms close transition');
    assert.equal(drawer.getAttribute('data-dock'), null, 'clears drawer dock attr after close completes');
    assert.equal(doc.body.getAttribute('data-agy-maga-settings-open'), null, 'clears open attr after close completes');

    // Immediate close (e.g., route switch) disables transition before unmounting so no empty box slides over destination
    rt.openDrawer();
    assert.equal(drawer.getAttribute('data-instant'), null, 'clears instant flag on reopen so normal transition runs');
    rt.closeDrawer({ restore: false, immediate: true });
    assert.equal(drawer.getAttribute('data-instant'), '1', 'marks drawer instant on immediate close to prevent empty-shell slide');
    assert.equal(window.getComputedStyle(drawer).transition, 'none', 'immediate close disables drawer transition');
    assert.equal(drawer.querySelector('#agy-maga-settings-root'), null, 'unmounts drawer root synchronously on immediate close');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});

test('Models L2 renders scoped new-chat model selects with defaults, Follow host preservation, custom fallback, and change patching', async t => {
  const env = withDom(t, panelHtml, { url: 'http://127.0.0.1/c/conv-scoped-models' });
  const { doc, window } = env;
  const L = (_zh, en) => en;
  const { studioPrefs, rt } = settingsRuntime();
  try {
    const catalog = {
      planners: [
        { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 101 },
        { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', value: 102 },
      ],
      families: [
        {
          name: 'Gemini 4 Hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          items: [{ label: 'Gemini 4 Hydrogen (High)', tier: 'high', value: 201, modelId: 'gemini-4-hydrogen-high' }],
        },
        {
          name: 'Gemini 4 Neon',
          displayName: 'Gemini 4 Neon',
          items: [{ label: 'Gemini 4 Neon (High)', tier: 'high', value: 202, modelId: 'gemini-4-neon-high' }],
        },
      ],
      executors: [],
    };

    // 1. Undefined prefs fall back to DEFAULT_STUDIO_PREFS and format (XHigh) -> (Extra)
    const defaultHost = doc.createElement('div');
    defaultHost.appendChild(renderL2Models({}, catalog, { studioPrefs, state: {}, L, doc }));
    const projSel = defaultHost.querySelector('select[data-ms-studio-select="newChatProjectModel"]');
    const standSel = defaultHost.querySelector('select[data-ms-studio-select="newChatStandaloneModel"]');
    assert.ok(projSel && standSel, 'renders both scoped new-chat model selects');
    assert.equal(projSel.value, 'orchestrator:gemini-4-neon-xhigh');
    assert.equal(standSel.value, 'gemini-4-hydrogen-high');
    assert.equal(projSel.querySelector('option[value=""]')?.textContent, 'Follow host (off)');
    assert.equal(standSel.querySelector('option[value=""]')?.textContent, 'Follow host (off)');
    assert.equal(
      projSel.querySelector('option[value="orchestrator:gemini-4-neon-xhigh"]')?.textContent,
      'Orchestrator · Gemini 4 Neon (Extra)'
    );

    // 2. Explicit empty string preserves Follow host ('') and unlisted values get a fallback option
    const customHost = doc.createElement('div');
    customHost.appendChild(renderL2Models(
      { newChatProjectModel: '', newChatStandaloneModel: 'orchestrator:custom-planner-v9' },
      { planners: [], families: [], executors: [] },
      { studioPrefs, state: {}, L, doc }
    ));
    const emptyProjSel = customHost.querySelector('select[data-ms-studio-select="newChatProjectModel"]');
    const fallbackStandSel = customHost.querySelector('select[data-ms-studio-select="newChatStandaloneModel"]');
    assert.equal(emptyProjSel.value, '', 'preserves explicit empty string as Follow host');
    assert.equal(fallbackStandSel.value, 'orchestrator:custom-planner-v9', 'preserves unlisted saved pref');
    assert.equal(
      fallbackStandSel.querySelector('option[value="orchestrator:custom-planner-v9"]')?.textContent,
      'Orchestrator · custom-planner-v9'
    );

    // 3. Firing change event patches studioPrefs cleanly (and re-rendered select reflects persisted value)
    rt.sync();
    rt.selectCategory('models');
    await flush();
    const getLiveProjSel = () => doc.querySelector('#ag-claude-ux-settings-panel select[data-ms-studio-select="newChatProjectModel"]');
    const liveProjSel = getLiveProjSel();
    assert.ok(liveProjSel, 'mounted models panel renders newChatProjectModel select');
    liveProjSel.value = '';
    liveProjSel.dispatchEvent(new window.Event('change', { bubbles: true }));
    await flush();
    assert.equal(studioPrefs.get().newChatProjectModel, '');
    const afterEmptySel = getLiveProjSel();
    assert.equal(afterEmptySel?.value, '');
    afterEmptySel.value = 'gemini-4-neon-high';
    afterEmptySel.dispatchEvent(new window.Event('change', { bubbles: true }));
    await flush();
    assert.equal(studioPrefs.get().newChatProjectModel, 'gemini-4-neon-high');
    assert.equal(getLiveProjSel()?.value, 'gemini-4-neon-high');
  } finally { rt.dispose(); studioPrefs.dispose(); }
});
