import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectEffectiveConfig, loadStudioPrefs, saveStudioPrefs, saveStudioPrefsAsync, saveUiPrefs, saveUiPrefsAsync } from '../../core/daemon/prefs-bundle.mjs';
import { readRemoteStudioPrefs } from '../../core/daemon/remote/studio-bridge.mjs';
import { DEFAULT_STUDIO_PREFS } from '../../studio/shared/prefs-schema.mjs';
import { makeTempDir } from '../helpers/tmp.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GW_DIR = path.join(REPO, 'remote', 'gateway');
const qrMod = await import(pathToFileURL(path.join(REPO, 'desktop', 'modules', 'settings', 'qr-svg.mjs')).href);
const rpcMod = await import(pathToFileURL(path.join(REPO, 'core', 'daemon', 'remote', 'settings-rpc.mjs')).href);
const remViewMod = await import(pathToFileURL(path.join(REPO, 'desktop', 'modules', 'settings', 'remote-view.mjs')).href);
const remEventsMod = await import(pathToFileURL(path.join(REPO, 'desktop', 'modules', 'settings', 'remote-events.mjs')).href);
const viewsMod = await import(pathToFileURL(path.join(REPO, 'desktop', 'modules', 'settings', 'views.mjs')).href);
const gwConfigMod = await import(pathToFileURL(path.join(GW_DIR, 'config.mjs')).href);
const authMod = await import(pathToFileURL(path.join(GW_DIR, 'auth.mjs')).href);

function assertValidFormatBits(modules) {
  const size = modules.length;
  const copy1Coords = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]];
  const copy2Coords = [[8, size - 1], [8, size - 2], [8, size - 3], [8, size - 4],
    [8, size - 5], [8, size - 6], [8, size - 7], [8, size - 8],
    [size - 7, 8], [size - 6, 8], [size - 5, 8], [size - 4, 8],
    [size - 3, 8], [size - 2, 8], [size - 1, 8],
  ];
  let b1 = 0, b2 = 0;
  for (let i = 0; i < 15; i++) {
    if (modules[copy1Coords[i][0]][copy1Coords[i][1]]) b1 |= 1 << i;
    if (modules[copy2Coords[i][0]][copy2Coords[i][1]]) b2 |= 1 << i;
  }
  assert.equal(b1, b2, 'Format info copy 1 and copy 2 must match');
  const unmasked = b1 ^ 0x5412; assert.equal(unmasked >>> 13, 0b01, 'ECC level bits must encode Level L (01)'); let rem = unmasked;
  for (let bit = 14; bit >= 10; bit--) { if ((rem >>> bit) & 1) rem ^= 0x537 << (bit - 10); }
  assert.equal(rem, 0, 'BCH(15,5) format syndrome must be 0');
}

function assertFinderAt(modules, top, left) {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const border = r === 0 || r === 6 || c === 0 || c === 6, center = r >= 2 && r <= 4 && c >= 2 && c <= 4;
      assert.equal(modules[top + r][left + c], border || center, `finder mismatch at (${top + r},${left + c})`);
    } }
}

function prefsPaths(t) {
  const dir = makeTempDir('agy-prefs-v3-', t);
  return { dir, studioPrefsFile: path.join(dir, 'studio-prefs.json'), uiPrefsFile: path.join(dir, 'ui-prefs.json') };
}

test('Phase 3 qr-svg encodes V1..V10 Level L matrices, dark module, finders & crisp inline SVG', () => {
  const v1 = qrMod.encodeQrMatrix('HELLO WORLD'); assert.deepEqual([v1.version, v1.size, v1.modules.length], [1, 21, 21]); assertFinderAt(v1.modules, 0, 0);
  assertFinderAt(v1.modules, 0, 14); assertFinderAt(v1.modules, 14, 0); assertValidFormatBits(v1.modules);
  assert.equal(v1.modules[21 - 8][8], true, 'ISO 18004 dark module at (size-8, 8)');
  const cfUrl = 'https://agy.example.com/#pair=0123456789ABCDEF', vCf = qrMod.encodeQrMatrix(cfUrl);
  assert.ok(vCf.version >= 3 && vCf.version <= 5); assert.equal(vCf.size, 4 * vCf.version + 17);
  assertFinderAt(vCf.modules, 0, 0); assertFinderAt(vCf.modules, 0, vCf.size - 7); assertFinderAt(vCf.modules, vCf.size - 7, 0);
  assertValidFormatBits(vCf.modules);
  const v8 = qrMod.encodeQrMatrix('x'.repeat(160)); assert.deepEqual([v8.version, v8.size, v8.modules[49 - 8][8]], [8, 49, true]);
  assertValidFormatBits(v8.modules);
  const v10 = qrMod.encodeQrMatrix('y'.repeat(271)); assert.deepEqual([v10.version, v10.size, v10.modules[57 - 8][8]], [10, 57, true]);
  assertValidFormatBits(v10.modules);
  const svg = qrMod.renderQrSvg(cfUrl, { sizePx: 180, quietZone: 4 });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+" width="180" height="180"/);
  assert.ok(svg.includes('shape-rendering="crispEdges"')); assert.ok(svg.includes('<rect width=')); assert.ok(svg.includes('<path d="M'));
  assert.throws(() => qrMod.encodeQrMatrix(''), /qr_empty_input/); assert.throws(() => qrMod.encodeQrMatrix('z'.repeat(272)), /qr_input_too_long/);
});

test('Phase 3 settings-rpc manages config, Cloudflare/Tailscale fail-closed validation, pairing, devices & diagnostics hermetically', async (t) => {
  const tmpRoot = makeTempDir('maga-rem-p3rpc-', t), remoteDir = path.join(tmpRoot, 'remote'), fakeDist = path.join(tmpRoot, 'pwa-dist');
  fs.mkdirSync(fakeDist, { recursive: true }); fs.writeFileSync(path.join(fakeDist, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(fakeDist, 'app.js'), '// built');
  let reconcileCalls = 0;
  const opts = { remoteDir, pwaDistDir: fakeDist, hostCount: 1, onConfigChanged: () => { reconcileCalls += 1; },
    checkBinary: async (bin) => bin === 'cloudflared',
  };
  const st0 = await rpcMod.getRemoteControlStatus(opts);
  assert.deepEqual([st0.ok, st0.configured, st0.config.enabled, st0.config.transport], [true, false, false, 'loopback']);
  assert.deepEqual([st0.pwaBuilt, st0.hostAttached], [true, true]);
  assert.equal(
    (await rpcMod.saveRemoteControlConfig({ enabled: true, transport: 'cloudflare-access', cfAccessTeamDomain: '', cfAccessAud: '' }, opts)).error,
    'missing_cf_access_config');
  assert.equal(
    (await rpcMod.saveRemoteControlConfig({ enabled: true, transport: 'tailscale-serve', tailscaleAllowedUsers: '' }, opts)).error,
    'missing_tailscale_allowlist');
  assert.equal((await rpcMod.saveRemoteControlConfig({ port: 80 }, opts)).error, 'invalid_port');
  assert.equal((await rpcMod.saveRemoteControlConfig({ allowedHosts: ['*'] }, opts)).error, 'wildcard_forbidden');
  assert.equal((await rpcMod.saveRemoteControlConfig({ publicUrl: 'http://insecure.example.com' }, opts)).error, 'public_url_must_be_https');
  const saved = await rpcMod.saveRemoteControlConfig({
      enabled: true, port: 18792, transport: 'cloudflare-access', publicUrl: 'https://Agy.Example.com/',
      cfAccessTeamDomain: 'https://MyTeam.cloudflareaccess.com/',
      cfAccessAud: 'aud-tag-1234',
    }, opts);
  assert.deepEqual([saved.ok, saved.saved, reconcileCalls, saved.config.enabled], [true, true, 1, true]);
  assert.deepEqual([saved.config.port, saved.config.cfAccessTeamDomain, saved.config.cfAccessAud], [18792, 'myteam.cloudflareaccess.com', 'aud-tag-1234']);
  assert.ok(saved.config.allowedHosts.includes('agy.example.com'));
  assert.ok(saved.config.allowedOrigins.includes('https://agy.example.com'));
  assert.equal(saved.publicBaseUrl, 'https://agy.example.com');
  if (gwConfigMod.isPosixPermsEnforced()) { const cfgMode = fs.lstatSync(path.join(remoteDir, 'config.json')).mode & 0o777; assert.equal(cfgMode, 0o600); }
  const pair = await rpcMod.createRemotePairing({ role: 'steer', ttlSec: 180 }, opts); assert.equal(pair.ok, true); assert.match(pair.code, /^[0-9A-F]{16}$/);
  assert.deepEqual([pair.role, pair.pairingUrl], ['steer', `https://agy.example.com/#pair=${pair.code}`]);
  assert.equal(pair.localUrl, `http://127.0.0.1:18792/#pair=${pair.code}`);
  if (gwConfigMod.isPosixPermsEnforced()) { assert.equal(fs.lstatSync(path.join(remoteDir, 'pairing.json')).mode & 0o777, 0o600); }
  assert.equal(fs.existsSync(path.join(remoteDir, 'pairing.json')), true);
  const cleared = await rpcMod.createRemotePairing({ clear: true }, { remoteDir });
  assert.deepEqual([cleared, fs.existsSync(path.join(remoteDir, 'pairing.json'))], [{ ok: true, cleared: true }, false]);
  const clearedAgain = await rpcMod.handleRemoteSettingsRpc('remote.pairing.create', { clear: true }, { remoteDir });
  assert.deepEqual(clearedAgain, { ok: true, cleared: true });
  gwConfigMod.writeDevices([{
        deviceId: 'dev-1', name: 'iPhone 16 Pro', role: 'steer', publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'a', y: 'b' }, createdAt: 1000,
        revokedAt: null }],
    { remoteDir });
  const demoted = await rpcMod.updateRemoteDeviceRole({ deviceId: 'dev-1', role: 'observe' }, opts);
  assert.deepEqual([demoted.ok, demoted.devices[0].role], [true, 'observe']);
  const revoked = await rpcMod.revokeRemoteDevice({ deviceId: 'dev-1' }, opts);
  assert.deepEqual([revoked.ok, revoked.activeDeviceCount, revoked.revokedDeviceCount], [true, 0, 1]);
  const errRev = await rpcMod.updateRemoteDeviceRole({ deviceId: 'dev-1', role: 'steer' }, opts);
  assert.deepEqual([errRev.ok, errRev.error], [false, 'device_revoked']);
  const diag = await rpcMod.runRemoteDiagnostics(opts); assert.deepEqual([diag.binaries.cloudflared, diag.binaries.tailscale], [true, false]);
});

test('Phase 3 desktop Settings UI: L1 card, L2 Remote Control view, QR SVG, XSS escaping & interactive RPC events', async () => {
  const { JSDOM } = await import('jsdom'), dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/' });
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window'), prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    globalThis.window = dom.window; globalThis.document = dom.window.document;
    const rpcCalls = [];
    let mockStatus = { ok: true, configured: true,
      config: { enabled: true, port: 18791, transport: 'cloudflare-access', allowedHosts: ['127.0.0.1', 'localhost', 'agy.example.com'],
        allowedOrigins: ['https://agy.example.com'],
        cfAccessTeamDomain: 'team.cloudflareaccess.com', cfAccessAud: 'aud-xyz', tailscaleAllowedUsers: [], allowLocalPairingWithoutEdge: true,
      }, publicBaseUrl: 'https://agy.example.com',
      gateway: { running: true, pid: 12345, port: 18791, healthStatus: 'edge_auth_required' }, hostAttached: true, hostCount: 1,
      gatewayFingerprint: 'abcdef1234567890abcdef1234567890', pwaBuilt: true,
      devices: [{ deviceId: 'd-xss', name: '<img src=x onerror=alert(1)>', role: 'steer', lastSeenAt: Date.now(), revokedAt: null }], activeDeviceCount: 1,
      revokedDeviceCount: 0, diagnostics: { ok: true, items: [] },
    };
    dom.window.__agProjectCall = async (action, payload) => {
      rpcCalls.push({ action, payload });
      if (action === 'remote.status.get') return mockStatus;
      if (action === 'remote.pairing.create') {
        return { ok: true, code: 'AABBCCDDEEFF0011', role: payload.role, ttlSec: payload.ttlSec, expiresAt: Date.now() + 120_000,
          pairingUrl: 'https://agy.example.com/#pair=AABBCCDDEEFF0011',
          localUrl: 'http://127.0.0.1:18791/#pair=AABBCCDDEEFF0011',
        };
      }
      if (action === 'remote.config.save') {
        mockStatus = { ...mockStatus, config: { ...mockStatus.config, ...payload } }; return { ...mockStatus, saved: true };
      }
      if (action === 'remote.device.revoke') { mockStatus = { ...mockStatus, devices: [], activeDeviceCount: 0, revokedDeviceCount: 1 }; return mockStatus; }
      if (action === 'remote.diagnostics.run') { return { ok: true, items: [], binaries: { cloudflared: true, tailscale: false } }; }
      return { ok: false };
    };
    const L = (zh, en) => en;
    const state = {
      remoteStatus: mockStatus, remoteLoading: false, remotePairing: null, remoteDiagnostics: null, remoteDraft: null, remotePairRole: 'observe',
      remotePairTtl: 120, resetArmed: false,
    };
    const l1Host = dom.window.document.createElement('div');
    l1Host.appendChild(
      viewsMod.renderL1(
        { customizeModelList: false, hiddenModels: [], hideThinkingProse: false, overviewUsageEnabled: true, motionLevel: 'full' },
        { modules: { i18n: false, claudeUxHideSidebarProjects: false }, cjkFontScale: '95' },
        { executors: [] },
        { studioPrefs: { getHostPref: () => 0, getStepStreamMode: () => 'compact' }, state, L }
      ));
    assert.ok(l1Host.querySelector('[data-ms-nav="remote"]')); assert.ok((l1Host.textContent || '').includes('Remote Control'));
    const root = dom.window.document.getElementById('root');
    const rerender = () => { root.replaceChildren(remViewMod.renderL2Remote(state, { L })); };
    rerender(); assert.equal(root.querySelector('img'), null, 'device name must never parse as HTML');
    assert.equal(root.innerHTML.includes('<img src=x'), false, 'device name HTML must be escaped');
    assert.ok(root.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.equal(root.querySelector('[data-ms-remote-input="publicUrl"]')?.value, 'https://agy.example.com');
    const pairBtn = root.querySelector('[data-ms-remote-action="pair"]'), toasts = [];
    const handledPair = await remEventsMod.handleRemoteSettingsClick(pairBtn, root, { state, renderActiveHost: rerender, flashToast: (zh, en, tone = 'ok') => toasts.push({ zh, en, tone }) });
    assert.equal(handledPair, true); assert.ok(rpcCalls.at(-1).action === 'remote.pairing.create');
    assert.equal(root.querySelector('.agy-ms-remote-qr-box svg') !== null, true, 'should render local QR SVG inside box');
    assert.ok(root.textContent.includes('AABBCCDDEEFF0011'));
    state.remotePairing = { ...state.remotePairing, expiresAt: Date.now() - 5000 }; rerender();
    assert.equal(root.querySelector('.agy-ms-remote-qr-box svg'), null, 'expired pairing must omit QR SVG');
    assert.ok(root.textContent.includes('Pairing QR expired'));
    state.remotePairing = null; rerender();
    const revBtn = root.querySelector('[data-ms-remote-revoke="d-xss"]');
    const handledRev = await remEventsMod.handleRemoteSettingsClick(revBtn, root, { state, renderActiveHost: rerender, flashToast: (zh, en, tone = 'ok') => toasts.push({ zh, en, tone }) });
    assert.deepEqual([handledRev, rpcCalls.at(-1)], [true, { action: 'remote.device.revoke', payload: { deviceId: 'd-xss' } }]);
    assert.equal(root.querySelectorAll('.agy-ms-remote-dev-row').length, 0);
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin); else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete globalThis.document;
    dom.window.close();
  } });

test('Android APK custom UA tag defaults to disabled and honors Settings config & CLI overrides', async (t) => {
  const { resolveAndroidBuildParams } = await import(pathToFileURL(path.join(REPO, 'scripts', 'build-android-apk.mjs')).href);
  const tmpDir = makeTempDir('agy-android-ua-', t), remoteDir = path.join(tmpDir, 'remote'), pwaDistDir = path.join(tmpDir, 'pwa-dist');
  fs.mkdirSync(pwaDistDir, { recursive: true }); fs.writeFileSync(path.join(pwaDistDir, 'index.html'), '<!doctype html>', 'utf8');
  fs.writeFileSync(path.join(pwaDistDir, 'app.js'), '// ok', 'utf8');
  const st0 = await rpcMod.getRemoteControlStatus({ remoteDir, pwaDistDir, probeHealth: async () => 'stopped' });
  assert.deepEqual([st0.config.androidIncludeUaTag, st0.config.androidUaTag], [false, '']);
  const p0 = resolveAndroidBuildParams({ config: {}, env: {}, argv: [] }); assert.deepEqual([p0.includeUaTag, p0.uaTag], [false, '']);
  const miss = await rpcMod.saveRemoteControlConfig({ androidIncludeUaTag: true, androidUaTag: '' }, { remoteDir, pwaDistDir, onConfigChanged: () => {} });
  assert.deepEqual([miss.ok, miss.error], [false, 'missing_android_ua_tag']);
  const bad = await rpcMod.saveRemoteControlConfig({ androidIncludeUaTag: true, androidUaTag: 'bad tag!' }, { remoteDir, pwaDistDir, onConfigChanged: () => {} });
  assert.deepEqual([bad.ok, bad.error], [false, 'invalid_android_ua_tag']);
  const saved = await rpcMod.saveRemoteControlConfig(
    { androidIncludeUaTag: true, androidUaTag: 'AGYRemote/test-tag-1234' },
    { remoteDir, pwaDistDir, onConfigChanged: () => {} });
  assert.deepEqual([saved.ok, saved.config.androidIncludeUaTag, saved.config.androidUaTag], [true, true, 'AGYRemote/test-tag-1234']);
  const cfgOn = { androidBuild: { includeUaTag: true, uaTag: 'AGYRemote/test-tag-1234' }, allowedOrigins: ['https://agy.example.com'] };
  const pOn = resolveAndroidBuildParams({ config: cfgOn, env: {}, argv: [] });
  assert.deepEqual([pOn.includeUaTag, pOn.uaTag, pOn.serverUrl], [true, 'AGYRemote/test-tag-1234', 'https://agy.example.com']);
  const pNoFlag = resolveAndroidBuildParams({ config: cfgOn, env: {}, argv: ['--no-ua'] }); assert.deepEqual([pNoFlag.includeUaTag, pNoFlag.uaTag], [false, '']);
  const cfgOff = { androidBuild: { includeUaTag: false, uaTag: 'AGYRemote/test-tag-1234' } };
  const pOff = resolveAndroidBuildParams({ config: cfgOff, env: {}, argv: [] }); assert.deepEqual([pOff.includeUaTag, pOff.uaTag], [false, '']);
  const { JSDOM } = await import('jsdom'), viewDom = new JSDOM('<!doctype html><html><body></body></html>'), viewDoc = viewDom.window.document;
  try {
    const mountRemote = (remoteStatus) => {
      const box = viewDoc.createElement('div'); box.appendChild(remViewMod.renderL2Remote({ remoteStatus }, { L: (zh) => zh, doc: viewDoc })); return box;
    };
    const boxOff = mountRemote(st0); assert.ok(boxOff.querySelector('[data-ms-key="androidIncludeUaTag"]'));
    assert.equal(boxOff.querySelector('[data-ms-remote-input="androidUaTag"]'), null);
    const boxOn = mountRemote(saved); assert.equal(boxOn.querySelector('[data-ms-remote-input="androidUaTag"]')?.value, 'AGYRemote/test-tag-1234');
    const tok = 'a'.repeat(64);
    const localProxy = await rpcMod.saveRemoteControlConfig(
      { transport: 'trusted-proxy', publicUrl: 'https://agy.example.com:8443', proxyLocation: 'local', proxyToken: tok },
      { remoteDir, pwaDistDir, onConfigChanged: () => {}, detectedLanIps: ['fd00::20'] });
    assert.deepEqual([localProxy.ok, localProxy.config.proxyListenIp, localProxy.config.proxyPeerIp], [true, '127.0.0.1', '127.0.0.1']);
    const boxLocal = mountRemote(localProxy);
    assert.equal(boxLocal.querySelector('[data-ms-remote-input="proxyListenIp"]'), null, 'local mode hides LAN IP fields');
    assert.ok((boxLocal.textContent || '').includes('http://127.0.0.1:18791'));
    const lanProxy = await rpcMod.saveRemoteControlConfig(
      { transport: 'trusted-proxy', publicUrl: 'https://agy.example.com:8443', proxyLocation: 'lan', proxyListenIp: '', proxyPeerIp: 'fd00::30' },
      { remoteDir, pwaDistDir, onConfigChanged: () => {}, detectedLanIps: ['fd00::20'] });
    assert.equal(lanProxy.ok, true); assert.equal(lanProxy.config.proxyListenIp, 'fd00::20', 'blank listenIp auto-fills detected host IP');
    assert.equal(lanProxy.config.proxyPeerIp, 'fd00::30');
    const boxLan = mountRemote(lanProxy); assert.ok(boxLan.querySelector('[data-ms-remote-input="proxyListenIp"]'), 'LAN mode reveals LAN IP fields');
  } finally { viewDom.window.close(); }
});

test('only studio-prefs.json supplies preferences and only daemon options gate injection', async (t) => {
  const paths = prefsPaths(t), config = path.join(paths.dir, 'user', 'config.json'), options = path.join(paths.dir, 'daemon-options.json');
  fs.mkdirSync(path.dirname(config));
  const unrelated = JSON.stringify({ enabled: false, modules: { i18n: true }, cjkFontScale: '100', updatedAt: Date.now() + 60000 });
  for (const file of [paths.uiPrefsFile, config]) fs.writeFileSync(file, unrelated);
  const fresh = loadStudioPrefs(paths);
  assert.deepEqual([fresh.schemaVersion, fresh.freshDiskDefault, fresh.enabled, fresh.uiModules], [3, true, true, DEFAULT_STUDIO_PREFS.uiModules]);
  assert.deepEqual([fresh.cjkFontScale, fs.existsSync(paths.studioPrefsFile)], ['95', false]);
  const first = await saveStudioPrefsAsync({ motionLevel: 'off', syncedConfigSha: 'ignored', syncedConfigModules: {} }, paths); assert.equal(first.ok, true);
  assert.equal(first.prefs.installEpoch, fresh.installEpoch);
  assert.equal((await saveUiPrefsAsync({ modules: { customCss: false }, cjkFontScale: '94.5' }, paths)).ok, true);
  const future = new Date(Date.now() + 60000); fs.utimesSync(config, future, future); const disk = JSON.parse(fs.readFileSync(paths.studioPrefsFile, 'utf8'));
  assert.deepEqual([loadStudioPrefs(paths), 'syncedConfigSha' in disk, 'syncedConfigModules' in disk], [disk, false, false]);
  assert.deepEqual(['freshDiskDefault' in disk, disk.motionLevel, disk.uiModules.i18n, disk.cjkFontScale], [false, 'off', false, '94.5']);
  assert.equal(inspectEffectiveConfig(paths).enabled, true);
  for (const gate of [{ paused: true }, { safeMode: { active: true } }]) {
    fs.writeFileSync(options, JSON.stringify(gate));
    const effective = inspectEffectiveConfig(paths);
    assert.deepEqual([effective.enabled, effective.configEnabled, effective.effectiveModules.customCss], [false, true, false]);
    assert.deepEqual([saveStudioPrefs({ enabled: true }, paths).ok, JSON.parse(fs.readFileSync(options, 'utf8'))], [true, gate]);
  }
  for (const file of [paths.uiPrefsFile, config]) assert.equal(fs.readFileSync(file, 'utf8'), unrelated);
  assert.equal(fs.readdirSync(paths.dir).filter((name) => name.startsWith('ui-prefs.')).length, 1);
});

test('saveUiPrefs merges into v3 preferences and serves the existing Desktop and Remote readers', (t) => {
  const paths = prefsPaths(t), userDir = path.join(paths.dir, 'user'); fs.mkdirSync(userDir);
  fs.writeFileSync(path.join(userDir, 'config.json'), JSON.stringify({ modules: { claudeUxProjects: false } }));
  const studio = saveStudioPrefs({ motionLevel: 'off', sidebarProjectCapEnabled: true }, paths); assert.equal(studio.ok, true);
  assert.equal(studio.prefs.sidebarProjectCapEnabled, false);
  const first = saveUiPrefs({
    modules: { claudeUxHideSidebarProjects: true, claudeUxCodeFold: false, invalid: false }, cjkFontScale: '100', uiState: { recentCollapsed: true },
  }, paths);
  assert.equal(first.modules.claudeUxHideSidebarProjects, false);
  const next = saveUiPrefs({ modules: { i18n: true }, uiState: { unifiedRecentCollapsed: false } }, paths); assert.equal(next.ok, true);
  assert.ok(next.updatedAt > first.updatedAt);
  assert.deepEqual([next.modules.claudeUxCodeFold, next.modules.i18n, next.modules.claudeUxProjects], [false, true, true]);
  assert.deepEqual([Object.hasOwn(next.modules, 'invalid'), next.cjkFontScale], [false, '100']);
  assert.deepEqual(next.uiState, { recentCollapsed: true }, 'retain compact Recents state and discard the retired unified flag');
  assert.equal(fs.existsSync(paths.uiPrefsFile), false);
  const persisted = JSON.parse(fs.readFileSync(paths.studioPrefsFile, 'utf8')); assert.deepEqual([persisted.schemaVersion, persisted.motionLevel], [3, 'off']);
  assert.equal(persisted.updatedAt, studio.prefs.updatedAt);
  assert.deepEqual(persisted.uiModules, next.modules);
  assert.equal(persisted.sidebarProjectCapEnabled, false);
  const remote = readRemoteStudioPrefs({ stateDir: paths.dir });
  assert.deepEqual([remote.desktopSidebarListStyle, remote.sidebarProjectCapEnabled], ['project', false]);

  // Simulate a pre-upgrade profile at daemon startup, before any preference save.
  fs.writeFileSync(paths.studioPrefsFile, JSON.stringify({
    ...persisted, sidebarProjectCapEnabled: true, uiModules: { ...persisted.uiModules, claudeUxHideSidebarProjects: true },
  }));
  const bundleUrl = new URL('../../core/daemon/prefs-bundle.mjs', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { getActiveConfig, getCachedBootPayload, rebuildBundleIfNeeded } from ${JSON.stringify(bundleUrl)};
    rebuildBundleIfNeeded();
    console.log(JSON.stringify([getActiveConfig(), getCachedBootPayload().config]));
  `], { env: { ...process.env, ANTI_CLAUDE_STATE_DIR: paths.dir, ANTI_CLAUDE_USER_DIR: path.join(paths.dir, 'user') }, encoding: 'utf8' });
  for (const config of JSON.parse(output)) {
    assert.deepEqual([config.modules.claudeUxProjects, config.modules.claudeUxCodeFold, config.modules.claudeUxHideSidebarProjects], [true, false, false]);
    assert.deepEqual([config.cjkFontScale, config.uiState], ['100', next.uiState]);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(paths.studioPrefsFile, 'utf8')), persisted);
});

test('Remote reads sanitized v3 fields and drops unknown keys', (t) => {
  const paths = prefsPaths(t);
  for (const style of ['c-spark', 'nebula', 'beam', 'orb', 'c-matrix', 'c-louver']) {
    const { ok, prefs } = saveStudioPrefs({
      replace: true, prefs: { schemaVersion: 3, effortMotion: 'fast', orchestrator3dStyle: style, showEffortBar: false },
    }, paths);
    assert.deepEqual([ok, prefs.orchestrator3dStyle, Object.hasOwn(prefs, 'effortMotion')], [true, 'helix', false]);
    assert.equal(readRemoteStudioPrefs(paths).showEffortBar, false);
  } });

test('stale Studio replace snapshot never overwrites newer UI preferences', (t) => {
  const paths = prefsPaths(t); saveStudioPrefs({ showEffortBar: true, updatedAt: 1000 }, paths);
  const uiRes = saveUiPrefs({ modules: { claudeUxProjects: false }, cjkFontScale: '100', updatedAt: 5000 }, paths); assert.equal(uiRes.ok, true);
  const rep = saveStudioPrefs({
    replace: true, prefs: { showEffortBar: false, uiModules: { claudeUxProjects: true }, cjkFontScale: null, uiPrefsUpdatedAt: 1000 }, updatedAt: 2000,
  }, paths);
  assert.deepEqual([rep.ok, rep.prefs.showEffortBar, rep.prefs.uiModules.claudeUxProjects, rep.prefs.cjkFontScale], [true, false, false, '100']);
  assert.deepEqual(loadStudioPrefs(paths), rep.prefs);
});

test('loadStudioPrefs migrates legacy claudeUxRecentSection:false once while honoring explicit opt-out', (t) => {
  const paths = prefsPaths(t);
  fs.writeFileSync(paths.studioPrefsFile, JSON.stringify({
    schemaVersion: 3,
    uiModules: { claudeUxRecentSection: false, i18n: true },
    uiState: { recentCollapsed: false },
  }));
  const migrated = loadStudioPrefs(paths);
  assert.equal(migrated.uiModules.claudeUxRecentSection, true);
  assert.equal(migrated.uiState.recentSectionDefaultMigrated, true);
  const optedOut = saveUiPrefs({ modules: { claudeUxRecentSection: false } }, paths);
  assert.equal(optedOut.ok, true);
  assert.equal(optedOut.modules.claudeUxRecentSection, false);
  assert.equal(optedOut.uiState.recentSectionDefaultMigrated, true);
  assert.equal(loadStudioPrefs(paths).uiModules.claudeUxRecentSection, false);
});

test('Remote pairing epoch fencing, scoped revocation, and config/toggle invalidation work end-to-end on disk', async (t) => {
  const tmpDir = makeTempDir('agy-remote-pair-race-', t), remoteDir = path.join(tmpDir, 'remote'), pwaDistDir = path.join(tmpDir, 'pwa-dist');
  fs.mkdirSync(pwaDistDir, { recursive: true }); fs.writeFileSync(path.join(pwaDistDir, 'index.html'), '<!doctype html>', 'utf8');
  fs.writeFileSync(path.join(pwaDistDir, 'app.js'), '// built', 'utf8');
  gwConfigMod.writeGatewayPid({ remoteDir, port: 18791, pid: process.pid });
  const gwCmd = 'node remote/gateway/server.mjs';
  const baseOpts = { remoteDir, pwaDistDir, hostCount: 1, onConfigChanged: () => {}, fetchHealth: async () => 'ok', checkProcessCmd: async () => gwCmd };
  let markSteerEntered = null;
  const steerEntered = new Promise((resolve) => { markSteerEntered = resolve; });
  let releaseSteerCmd = null;
  const steerGate = new Promise((resolve) => { releaseSteerCmd = resolve; });
  const delayedSteerPromise = rpcMod.handleRemoteSettingsRpc('remote.pairing.create',
    { role: 'steer', ttlSec: 120 },
    { ...baseOpts, checkProcessCmd: async () => { markSteerEntered(); await steerGate; return gwCmd; } });
  await steerEntered; const obsReplacement = await rpcMod.createRemotePairing({ role: 'observe', ttlSec: 120 }, baseOpts);
  assert.deepEqual([obsReplacement.ok, obsReplacement.role], [true, 'observe']); assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, obsReplacement.code);
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.role, 'observe');
  releaseSteerCmd();
  const delayedSteerRes = await delayedSteerPromise; assert.deepEqual(delayedSteerRes, { ok: false, error: 'pairing_superseded', superseded: true });
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, obsReplacement.code, 'superseded steer must not overwrite replacement observe pairing');
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.role, 'observe');
  const steerFirst = await rpcMod.createRemotePairing({ role: 'steer', ttlSec: 120 }, baseOpts); assert.equal(steerFirst.ok, true);
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, steerFirst.code);
  const obsSecond = await rpcMod.createRemotePairing({ role: 'observe', ttlSec: 120 }, baseOpts); assert.equal(obsSecond.ok, true);
  assert.notEqual(obsSecond.code, steerFirst.code); assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, obsSecond.code);
  const staleClear = await rpcMod.handleRemoteSettingsRpc('remote.pairing.create', { clear: true, code: steerFirst.code }, baseOpts);
  assert.deepEqual(staleClear, { ok: true, cleared: false, matched: false });
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, obsSecond.code, 'mismatched scoped clear must preserve newer observe pairing');
  const matchingClear = await rpcMod.handleRemoteSettingsRpc('remote.pairing.create', { clear: true, code: obsSecond.code }, baseOpts);
  assert.deepEqual(matchingClear, { ok: true, cleared: true, matched: true });
  assert.equal(gwConfigMod.readPairing({ remoteDir }), null, 'matching scoped clear must remove pairing.json');
  const pairBeforeCfgSave = await rpcMod.createRemotePairing({ role: 'steer', ttlSec: 120 }, baseOpts); assert.equal(pairBeforeCfgSave.ok, true);
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, pairBeforeCfgSave.code);
  const cfgSaved = await rpcMod.saveRemoteControlConfig({ enabled: true, transport: 'loopback', port: 18799 }, baseOpts); assert.equal(cfgSaved.ok, true);
  assert.equal(gwConfigMod.readPairing({ remoteDir }), null, 'saving connection config must remove persisted pairing.json');
  const pairBeforeToggle = await rpcMod.createRemotePairing({ role: 'steer', ttlSec: 120 }, baseOpts); assert.equal(pairBeforeToggle.ok, true);
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, pairBeforeToggle.code);
  const toggledOff = await rpcMod.handleRemoteSettingsRpc('remote.config.save', { enabled: false }, baseOpts);
  assert.deepEqual([toggledOff.ok, toggledOff.config.enabled], [true, false]);
  assert.equal(gwConfigMod.readPairing({ remoteDir }), null, 'toggling gateway enabled:false must remove persisted pairing.json');
});

test('Gateway completePairing re-verifies pairing atomically after getHealth and rejects replaced or cleared codes', async (t) => {
  const tmpDir = makeTempDir('agy-remote-auth-race-', t), remoteDir = path.join(tmpDir, 'remote'), pairOpts = { remoteDir, checkProcessCmd: async () => '' };
  const publicKeyJwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  let onHealthEnter = null, healthGate = null;
  const armHealthGate = () => {
    let releaseHealth = null, enteredResolve = null;
    const entered = new Promise((resolve) => { enteredResolve = resolve; });
    healthGate = new Promise((resolve) => { releaseHealth = resolve; });
    onHealthEnter = () => enteredResolve(); return { entered, release: (val = { globalPreset: 2 }) => releaseHealth(val) };
  };
  const auth = authMod.createAuthManager({ remoteDir, getHealth: async () => { onHealthEnter?.(); return await healthGate; } });
  const steer = await rpcMod.createRemotePairing({ role: 'steer', ttlSec: 120 }, pairOpts); assert.equal(steer.ok, true);
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, steer.code);
  const gateA = armHealthGate();
  const pairPromiseA = auth.completePairing({ code: steer.code, deviceName: 'iPhone Steer Race', publicKeyJwk, turboAcknowledged: true }); await gateA.entered;
  const clearedA = await rpcMod.createRemotePairing({ clear: true }, pairOpts); assert.deepEqual(clearedA, { ok: true, cleared: true });
  const obs = await rpcMod.createRemotePairing({ role: 'observe', ttlSec: 120 }, pairOpts); assert.deepEqual([obs.ok, obs.role], [true, 'observe']);
  assert.notEqual(obs.code, steer.code);
  gateA.release({ globalPreset: 2 });
  const resA = await pairPromiseA;
  assert.deepEqual([resA, gwConfigMod.readDevices({ remoteDir })], [{ ok: false, status: 401, error: 'invalid_pairing_code' }, []]);
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, obs.code, 'replacement observe QR must survive intact');
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.role, 'observe');
  const gateB = armHealthGate();
  const pairPromiseB = auth.completePairing({ code: obs.code, deviceName: 'iPhone Clear Race', publicKeyJwk, turboAcknowledged: true }); await gateB.entered;
  const clearedB = await rpcMod.createRemotePairing({ clear: true }, pairOpts);
  assert.deepEqual([clearedB, gwConfigMod.readPairing({ remoteDir })], [{ ok: true, cleared: true }, null]);
  gateB.release({ globalPreset: 2 });
  const resB = await pairPromiseB;
  assert.deepEqual([resB, gwConfigMod.readDevices({ remoteDir })], [{ ok: false, status: 401, error: 'no_active_pairing' }, []]);
  assert.equal(gwConfigMod.readPairing({ remoteDir }), null);
});

test('Scoped matching clear of older pairing code does not supersede an in-flight newer createRemotePairing', async (t) => {
  const tmpDir = makeTempDir('agy-remote-scoped-clear-', t), remoteDir = path.join(tmpDir, 'remote');
  gwConfigMod.writeGatewayPid({ remoteDir, port: 18791, pid: process.pid });
  const gwCmd = 'node remote/gateway/server.mjs', baseOpts = { remoteDir, checkProcessCmd: async () => gwCmd };
  const pair1 = await rpcMod.createRemotePairing({ role: 'steer', ttlSec: 120 }, baseOpts); assert.equal(pair1.ok, true);
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, pair1.code);
  let markPair2Entered = null;
  const pair2Entered = new Promise((resolve) => { markPair2Entered = resolve; });
  let releasePair2Cmd = null;
  const pair2Gate = new Promise((resolve) => { releasePair2Cmd = resolve; });
  const pair2Promise = rpcMod.createRemotePairing(
    { role: 'observe', ttlSec: 120 },
    { ...baseOpts, checkProcessCmd: async () => { markPair2Entered(); await pair2Gate; return gwCmd; } });
  await pair2Entered; const scopedClear = await rpcMod.createRemotePairing({ clear: true, code: pair1.code }, baseOpts);
  assert.deepEqual([scopedClear, gwConfigMod.readPairing({ remoteDir })], [{ ok: true, cleared: true, matched: true }, null]);
  releasePair2Cmd();
  const pair2 = await pair2Promise; assert.equal(pair2.ok, true, 'matching scoped clear of older code must not supersede newer in-flight pairing');
  assert.notEqual(pair2.code, pair1.code); assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, pair2.code);
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.role, 'observe');
});

test('Pairing revocation and consumption fail closed when deleting pairing.json throws EBUSY', async (t) => {
  const tmpDir = makeTempDir('agy-remote-pair-ebusy-', t), remoteDir = path.join(tmpDir, 'remote'); let configChangedCalls = 0;
  const pairOpts = { remoteDir, checkProcessCmd: async () => '', onConfigChanged: () => { configChangedCalls += 1; } };
  const publicKeyJwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  const auth = authMod.createAuthManager({ remoteDir, getHealth: async () => ({ globalPreset: 2 }) });
  const initCfg = await rpcMod.saveRemoteControlConfig({ enabled: false }, pairOpts);
  assert.deepEqual([initCfg.ok, gwConfigMod.loadRemoteConfig({ remoteDir }).enabled], [true, false]);
  configChangedCalls = 0;
  const steer = await rpcMod.createRemotePairing({ role: 'steer', ttlSec: 120 }, pairOpts); assert.deepEqual([steer.ok, steer.role], [true, 'steer']);
  assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, steer.code);
  const pairingFile = path.resolve(gwConfigMod.getRemotePaths(remoteDir).pairingFile), realRmSync = fs.rmSync;
  fs.rmSync = function patchedRmSync(targetPath, ...args) {
    if (path.resolve(String(targetPath)) === pairingFile) { const err = new Error('EBUSY: resource busy or locked'); err.code = 'EBUSY'; throw err; }
    return realRmSync.call(fs, targetPath, ...args);
  };
  try {
    const clearRes = await rpcMod.createRemotePairing({ clear: true, code: steer.code }, pairOpts);
    assert.deepEqual([clearRes.ok, clearRes.cleared, clearRes.error], [false, false, 'EBUSY']);
    assert.equal(gwConfigMod.readPairing({ remoteDir })?.code, steer.code, 'pairing.json remains on disk after EBUSY');
    const firstAttempt = await auth.completePairing({ code: steer.code, deviceName: 'dev1', publicKeyJwk, turboAcknowledged: true });
    assert.deepEqual(firstAttempt, { ok: false, status: 500, error: 'pairing_consume_failed' });
    const secondAttempt = await auth.completePairing({ code: steer.code, deviceName: 'dev1', publicKeyJwk, turboAcknowledged: true });
    assert.deepEqual(secondAttempt, { ok: false, status: 500, error: 'pairing_consume_failed' });
    assert.equal(gwConfigMod.readDevices({ remoteDir }).length, 0, 'no device may be registered when pairing consumption fails');
    assert.equal(gwConfigMod.loadRemoteConfig({ remoteDir }).enabled, false);
    const cfgSaveRes = await rpcMod.saveRemoteControlConfig({ enabled: true }, pairOpts); assert.deepEqual([cfgSaveRes.ok, cfgSaveRes.error], [false, 'EBUSY']);
    assert.equal(gwConfigMod.loadRemoteConfig({ remoteDir }).enabled, false, 'EBUSY during pairing clear must leave previous enabled:false config intact');
    assert.equal(configChangedCalls, 0, 'EBUSY during pairing clear must not trigger gateway reconcile');
  } finally { fs.rmSync = realRmSync; }
});

test('Concurrent saveRemoteControlConfig calls serialize per configFile and preserve both enabled:false and port updates', async (t) => {
  const runCase = async (label, { contendPairingLock }) => {
    const tmpDir = makeTempDir(`agy-remote-cfg-race-${label}-`, t), remoteDir = path.join(tmpDir, 'remote');
    const opts = { remoteDir, checkProcessCmd: async () => '', onConfigChanged: () => {} };
    const seed = await rpcMod.saveRemoteControlConfig({ enabled: true, transport: 'loopback', port: 18791 }, opts);
    assert.deepEqual([seed.ok, gwConfigMod.loadRemoteConfig({ remoteDir }).enabled, gwConfigMod.loadRemoteConfig({ remoteDir }).port], [true, true, 18791]);
    let lockHolder = null;
    if (contendPairingLock) {
      let markAcquired = null;
      const acquired = new Promise((resolve) => { markAcquired = resolve; });
      lockHolder = gwConfigMod.withPairingLock(async () => { markAcquired(); await delay(60); }, { remoteDir });
      await acquired;
    }
    const [resDisable, resPort] = await Promise.all([
      rpcMod.saveRemoteControlConfig({ enabled: false }, opts), rpcMod.saveRemoteControlConfig({ transport: 'loopback', port: 18799 }, opts),
    ]);
    if (lockHolder) await lockHolder;
    assert.equal(resDisable.ok, true, `${label}: enabled:false save must return ok:true`);
    assert.equal(resPort.ok, true, `${label}: port update save must return ok:true`);
    const finalCfg = gwConfigMod.loadRemoteConfig({ remoteDir }); assert.equal(finalCfg.enabled, false, `${label}: final config must preserve enabled:false`);
    assert.equal(finalCfg.port, 18799, `${label}: final config must preserve port:18799`);
  };
  await runCase('plain', { contendPairingLock: false }); await runCase('contended', { contendPairingLock: true });
});
