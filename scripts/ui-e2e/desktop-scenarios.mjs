/**
 * 40 Independent Real-Chrome UI E2E Scenarios for AGY Studio Desktop Injected UI
 * (`scripts/ui-e2e/desktop-scenarios.mjs`).
 * Covers Overview Usage & Digest, Settings Drawer L1/L2/L3 tabs/stacking/Win32 lite,
 * Native Settings Host, Appearance Studio v2 True Glass (Light/Dark/Win32/Browser-Hole/Accents),
 * Autonomy Pill & Menu (Opus Gate, Auto-Compact, Resume, Verify & Land), Footer Capsules &
 * Shadow DOM Capsule Picker, Quota Popover, Subagent Split, Topbar Worktree Menu,
 * Handoff Lineage + Expanded Charter Card + Narrow Split, Projects Grid/Detail/Empty,
 * Inline Undo Edit, and Sidebar Stress.
 */
import path from 'node:path';
import { getDesktopPhase2Scenarios } from './desktop-scenarios-phase2.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function harnessUrl(baseUrl, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  return `${baseUrl}/harness?${qs.toString()}`;
}

async function openHarness(page, baseUrl, params, waitSelector = null) {
  await page.goto(harnessUrl(baseUrl, params));
  await page.waitForFn(
    'Boolean(window.__ag_custom_js_mounted && typeof window.__agyStudioDispose === "function")',
    { timeoutMs: 12000 }
  );
  if (waitSelector) {
    await page.waitForSelector(waitSelector, { timeoutMs: 8000 }).catch(() => null);
  }
  await sleep(220);
}

async function snap(page, screenshotDir, name, screenshots) {
  const filePath = path.join(screenshotDir, `${name}.png`);
  await page.screenshot(filePath);
  screenshots.push(filePath);
  return filePath;
}

function mkAssert(name, ok, { code = 'assertion_failed', selector = '', message = '', detail = null } = {}) {
  return { name, ok: Boolean(ok), code, selector, message: message || name, detail };
}

function finishScenario(audit, assertions, screenshots, extraFindings = [], meta = null) {
  const findings = [...(Array.isArray(audit?.findings) ? audit.findings : []), ...extraFindings];
  const hasError = findings.some((f) => f?.severity === 'error') || assertions.some((a) => !a.ok);
  return {
    ok: !hasError,
    findings,
    assertions,
    screenshots,
    meta,
  };
}

function makeScenario(id, title, { width, height, colorScheme = 'light', tags = [] }, run) {
  return {
    id,
    surface: 'desktop',
    title,
    viewport: { width, height, deviceScaleFactor: 2, mobile: false },
    colorScheme,
    tags,
    run,
  };
}

export function getDesktopScenarios(baseUrl) {
  return [
    // 1. Overview Usage — Light Normal
    makeScenario(
      'desktop-overview-usage-light-normal',
      'Overview Usage Card (Light · Normal)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['overview', 'usage', 'light'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal' }, '#agy-ov-usage-card .agy-usage-models');
        const info = await page.eval(`(() => {
          const card = document.getElementById('agy-ov-usage-card');
          const breakdown = card?.querySelector('.agy-usage-breakdown');
          const models = card?.querySelector('.agy-usage-models');
          const tabs = card ? Array.from(card.querySelectorAll('[data-agy-usage-period]')) : [];
          const ovPanel = document.querySelector('[data-testid="overview-panel"]');
          const undefinedHits = ovPanel
            ? Array.from(ovPanel.querySelectorAll('*'))
                .filter((el) => el.children.length === 0 && String(el.textContent || '').includes('undefined'))
                .map((el) => String(el.textContent || '').trim().slice(0, 80))
            : [];
          return {
            hasCard: Boolean(card),
            hasBreakdown: Boolean(breakdown),
            breakdownScrollW: breakdown ? breakdown.scrollWidth : 0,
            breakdownClientW: breakdown ? breakdown.clientWidth : 0,
            modelsScrollW: models ? models.scrollWidth : 0,
            modelsClientW: models ? models.clientWidth : 0,
            modelRows: models ? models.querySelectorAll('.agy-usage-model-row').length : 0,
            periodTabCount: tabs.length,
            hasLiteralUndefined: Boolean((ovPanel?.textContent || '').includes('undefined') || undefinedHits.length > 0),
            undefinedHits,
          };
        })()`);
        if (info.periodTabCount >= 2) {
          await page.click('#agy-ov-usage-card [data-agy-usage-period="week"]').catch(() => {});
          await sleep(120);
          await page.click('#agy-ov-usage-card [data-agy-usage-period="day"]').catch(() => {});
          await sleep(120);
        }
        await snap(page, screenshotDir, 'overview-usage-light-normal', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#agy-ov-usage-card' });
        const assertions = [
          mkAssert('usage card mounted', info.hasCard, { selector: '#agy-ov-usage-card' }),
          mkAssert('usage breakdown rendered', info.hasBreakdown, { selector: '.agy-usage-breakdown' }),
          mkAssert('usage breakdown has no horizontal overflow', info.breakdownScrollW <= info.breakdownClientW + 2, { code: 'usage_breakdown_overflow', selector: '.agy-usage-breakdown', detail: info }),
          mkAssert('usage models list has no horizontal overflow', info.modelsScrollW <= info.modelsClientW + 2, { code: 'usage_models_overflow', selector: '.agy-usage-models', detail: info }),
          mkAssert('overview panel renders zero literal undefined strings', !info.hasLiteralUndefined, { code: 'overview_literal_undefined', selector: '[data-testid="overview-panel"]', detail: info }),
          mkAssert('3 model rows rendered', info.modelRows >= 3, { selector: '.agy-usage-models', detail: info }),
          mkAssert('period tabs present', info.periodTabCount >= 3, { selector: '[data-agy-usage-period]', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 2. Overview Usage — Dark Stress
    makeScenario(
      'desktop-overview-usage-dark-stress',
      'Overview Usage Card (Dark · Stress · Overflow & Share-Pill Contrast)',
      { width: 1440, height: 900, colorScheme: 'dark', tags: ['overview', 'usage', 'dark', 'stress'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'stress' }, '#agy-ov-usage-card .agy-usage-models');
        const metrics = await page.eval(`(() => {
          const models = document.querySelector('#agy-ov-usage-card .agy-usage-models');
          const breakdown = document.querySelector('#agy-ov-usage-card .agy-usage-breakdown');
          const pill = document.querySelector('#agy-ov-usage-card .agy-usage-share-pill');
          const ovPanel = document.querySelector('[data-testid="overview-panel"]');
          const undefinedHits = ovPanel
            ? Array.from(ovPanel.querySelectorAll('*'))
                .filter((el) => el.children.length === 0 && String(el.textContent || '').includes('undefined'))
                .map((el) => String(el.textContent || '').trim().slice(0, 80))
            : [];
          return {
            modelsScrollW: models ? models.scrollWidth : 0,
            modelsClientW: models ? models.clientWidth : 0,
            breakdownScrollW: breakdown ? breakdown.scrollWidth : 0,
            breakdownClientW: breakdown ? breakdown.clientWidth : 0,
            sharePillColor: pill ? getComputedStyle(pill).color : '',
            rowCount: models ? models.querySelectorAll('.agy-usage-model-row').length : 0,
            hasLiteralUndefined: Boolean((ovPanel?.textContent || '').includes('undefined') || undefinedHits.length > 0),
            undefinedHits,
          };
        })()`);
        await snap(page, screenshotDir, 'overview-usage-dark-stress', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#agy-ov-usage-card' });
        const assertions = [
          mkAssert('stress model rows rendered', metrics.rowCount >= 5, { selector: '.agy-usage-models', detail: metrics }),
          mkAssert('usage breakdown has no horizontal overflow', metrics.breakdownScrollW <= metrics.breakdownClientW + 2, { code: 'usage_breakdown_overflow', selector: '.agy-usage-breakdown', detail: metrics }),
          mkAssert('usage models list has no horizontal overflow', metrics.modelsScrollW <= metrics.modelsClientW + 2, { code: 'usage_models_overflow', selector: '.agy-usage-models', detail: metrics }),
          mkAssert('overview panel renders zero literal undefined strings', !metrics.hasLiteralUndefined, { code: 'overview_literal_undefined', selector: '[data-testid="overview-panel"]', detail: metrics }),
        ];
        return finishScenario(audit, assertions, screenshots, [], metrics);
      }
    ),

    // 3. Overview Usage — Compact 960px
    makeScenario(
      'desktop-overview-usage-compact-960',
      'Overview Usage Card (960x700 Compact · Light Stress)',
      { width: 960, height: 700, colorScheme: 'light', tags: ['overview', 'usage', 'compact'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'en', profile: 'stress' }, '#agy-ov-usage-card .agy-usage-models');
        const info = await page.eval(`(() => {
          const models = document.querySelector('#agy-ov-usage-card .agy-usage-models');
          const breakdown = document.querySelector('#agy-ov-usage-card .agy-usage-breakdown');
          const ovPanel = document.querySelector('[data-testid="overview-panel"]');
          const undefinedHits = ovPanel
            ? Array.from(ovPanel.querySelectorAll('*'))
                .filter((el) => el.children.length === 0 && String(el.textContent || '').includes('undefined'))
                .map((el) => String(el.textContent || '').trim().slice(0, 80))
            : [];
          return {
            exists: Boolean(models),
            breakdownScrollW: breakdown ? breakdown.scrollWidth : 0,
            breakdownClientW: breakdown ? breakdown.clientWidth : 0,
            modelsScrollW: models ? models.scrollWidth : 0,
            modelsClientW: models ? models.clientWidth : 0,
            hasLiteralUndefined: Boolean((ovPanel?.textContent || '').includes('undefined') || undefinedHits.length > 0),
            undefinedHits,
          };
        })()`);
        await snap(page, screenshotDir, 'overview-usage-compact-960', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#agy-ov-usage-card' });
        const assertions = [
          mkAssert('compact usage card mounted', info.exists, { selector: '#agy-ov-usage-card', detail: info }),
          mkAssert('usage breakdown has no horizontal overflow', info.breakdownScrollW <= info.breakdownClientW + 2, { code: 'usage_breakdown_overflow', selector: '.agy-usage-breakdown', detail: info }),
          mkAssert('usage models list has no horizontal overflow', info.modelsScrollW <= info.modelsClientW + 2, { code: 'usage_models_overflow', selector: '.agy-usage-models', detail: info }),
          mkAssert('overview panel renders zero literal undefined strings', !info.hasLiteralUndefined, { code: 'overview_literal_undefined', selector: '[data-testid="overview-panel"]', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 4. Overview Digest — Light Stress
    makeScenario(
      'desktop-overview-digest-light-stress',
      'Overview Workspace Hygiene Digest (Light · Stress · 12 Items)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['overview', 'digest', 'stress'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'stress' }, '#agy-ov-digest-card');
        const info = await page.eval(`(() => {
          const card = document.getElementById('agy-ov-digest-card');
          const rows = card ? Array.from(card.querySelectorAll('.agy-digest-row, .agy-digest-item')) : [];
          const titledRows = rows.filter((r) => r.getAttribute('title') || r.querySelector('[title]')).length;
          return {
            hasCard: Boolean(card),
            sections: card ? card.querySelectorAll('.agy-digest-sec').length : 0,
            rows: rows.length,
            titledRows,
            dismissBtns: card ? card.querySelectorAll('[data-agy-digest-dismiss], .agy-digest-dismiss').length : 0,
          };
        })()`);
        await snap(page, screenshotDir, 'overview-digest-light-stress', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#agy-ov-digest-card' });
        const assertions = [
          mkAssert('digest card mounted', info.hasCard, { selector: '#agy-ov-digest-card', detail: info }),
          mkAssert('digest sections rendered', info.sections >= 2, { selector: '#agy-ov-digest-card .agy-digest-sec', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 5. Overview Empty Cold Start
    makeScenario(
      'desktop-overview-empty-cold',
      'Overview Cold-Start Empty State (1280x800 Light)',
      { width: 1280, height: 800, colorScheme: 'light', tags: ['overview', 'empty', 'cold-start'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'empty' }, '#agy-ov-usage-card');
        const info = await page.eval(`(() => ({
          hasUsage: Boolean(document.getElementById('agy-ov-usage-card')),
          hasDigest: Boolean(document.getElementById('agy-ov-digest-card')),
          hasMainSubPill: Boolean(document.getElementById('agy-main-subagent-pill')),
        }))()`);
        await snap(page, screenshotDir, 'overview-empty-cold', screenshots);
        const audit = await auditPage(page);
        const assertions = [
          mkAssert('usage card mounted on cold start', info.hasUsage, { selector: '#agy-ov-usage-card' }),
          mkAssert('digest card hidden/absent when empty', !info.hasDigest, { selector: '#agy-ov-digest-card' }),
          mkAssert('subagent pill hidden when zero active subagents', !info.hasMainSubPill, { selector: '#agy-main-subagent-pill' }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 6. Settings Drawer — Light Tabs & Escape Close
    makeScenario(
      'desktop-settings-drawer-light-tabs',
      'Settings Drawer All L1/L2 Tabs & Escape Symmetry (Light)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['settings', 'drawer', 'light'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal' }, '#agy-maga-settings-trigger');
        await page.click('#agy-maga-settings-trigger');
        await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 5000 });
        await sleep(180);
        await snap(page, screenshotDir, 'settings-drawer-l1', screenshots);

        const tabFindings = [];
        const l1Audit = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });
        tabFindings.push(...(l1Audit?.findings || []));

        const tabs = ['models', 'stream', 'workspace', 'remote', 'appearance'];
        const visited = [];
        for (const tabId of tabs) {
          const btnSel = `#agy-maga-settings-drawer [data-ms-nav="${tabId}"]`;
          const exists = await page.eval(`Boolean(document.querySelector(${JSON.stringify(btnSel)}))`);
          if (!exists) continue;
          await page.click(btnSel);
          await sleep(180);
          visited.push(tabId);
          await snap(page, screenshotDir, `settings-drawer-${tabId}`, screenshots);
          const tabAudit = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });
          tabFindings.push(...(tabAudit?.findings || []));
          await page.pressKey('Escape');
          await sleep(150);
        }

        // Escape on L1 closes drawer
        await page.pressKey('Escape');
        await sleep(240);
        const closed = await page.eval('!document.querySelector("#agy-maga-settings-drawer[data-open=\\"1\\"]")');
        const assertions = [
          mkAssert('visited all 5 settings L2 categories', visited.length === 5, { selector: '#agy-maga-settings-drawer', detail: { visited } }),
          mkAssert('Escape closes settings drawer cleanly', closed, { selector: '#agy-maga-settings-drawer' }),
        ];
        return finishScenario({ findings: tabFindings }, assertions, screenshots, [], { visited, closed });
      }
    ),

    // 7. Settings Drawer — Dark Compact
    makeScenario(
      'desktop-settings-drawer-dark-compact',
      'Settings Drawer Compact 960x680 (Dark · Stress)',
      { width: 960, height: 680, colorScheme: 'dark', tags: ['settings', 'drawer', 'dark', 'compact'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'stress' }, '#agy-maga-settings-trigger');
        await page.click('#agy-maga-settings-trigger');
        await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 5000 });
        await sleep(160);
        // Open advanced overrides & models-theme to inspect 3-col grid & studio split
        await page.click('#agy-maga-settings-drawer [data-ms-action="toggle-autonomy-advanced"]').catch(() => {});
        await sleep(140);
        await snap(page, screenshotDir, 'settings-drawer-dark-l1-adv', screenshots);
        const a1 = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });

        await page.click('#agy-maga-settings-drawer [data-ms-nav="models"]').catch(() => {});
        await sleep(140);
        await page.click('#agy-maga-settings-drawer [data-ms-nav="models-theme"]').catch(() => {});
        await sleep(180);
        await snap(page, screenshotDir, 'settings-drawer-dark-theme-split', screenshots);
        const a2 = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });
        const hasSplit = await page.eval('Boolean(document.querySelector("#agy-maga-settings-drawer .agy-ms-studio-split"))');
        return finishScenario(
          { findings: [...(a1?.findings || []), ...(a2?.findings || [])] },
          [mkAssert('settings theme studio split mounted', hasSplit, { selector: '.agy-ms-studio-split' })],
          screenshots
        );
      }
    ),

    // 8. Settings Drawer Z-Index Stacking vs Popovers
    makeScenario(
      'desktop-settings-zindex-stacking',
      'Settings Drawer Z-Index Stacking vs Autonomy Menu Overlay',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['settings', 'zindex', 'stacking'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal' }, '#agy-autonomy-pill');
        await page.click('#agy-autonomy-pill .agy-auto-main');
        const menuOpenedBefore = Boolean(
          await page.waitForSelector('#agy-autonomy-menu[data-open="true"]', { timeoutMs: 4000 }).catch(() => false)
        );
        await sleep(120);
        await page.click('#agy-maga-settings-trigger');
        await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 4000 });
        await sleep(180);
        const zInfo = await page.eval(`(() => {
          const drawer = document.getElementById('agy-maga-settings-drawer');
          const menu = document.getElementById('agy-autonomy-menu');
          const dZ = drawer ? Number(getComputedStyle(drawer).zIndex || 0) : 0;
          const mZ = menu ? Number(getComputedStyle(menu).zIndex || 0) : 0;
          const dRect = drawer ? drawer.getBoundingClientRect() : null;
          let topElAtDrawerCenter = '';
          let drawerIsTopmost = false;
          if (dRect && dRect.width > 0 && dRect.height > 0) {
            const hits = document.elementsFromPoint(dRect.left + dRect.width / 2, dRect.top + dRect.height / 2);
            const hit = hits[0] || null;
            topElAtDrawerCenter = hit ? (hit.id || hit.className || hit.tagName) : '';
            drawerIsTopmost = Boolean(hit && drawer && (hit === drawer || drawer.contains(hit)));
          }
          const menuDataOpen = menu ? menu.getAttribute('data-open') : null;
          return {
            dZ,
            mZ,
            menuDataOpen,
            menuDismissed: menuDataOpen !== 'true' && menuDataOpen !== '1',
            topElAtDrawerCenter,
            drawerIsTopmost,
          };
        })()`);
        await snap(page, screenshotDir, 'settings-zindex-stacking', screenshots);
        const audit = await auditPage(page);
        const assertions = [
          mkAssert('autonomy menu opened before settings trigger', menuOpenedBefore, { selector: '#agy-autonomy-menu', detail: zInfo }),
          mkAssert('settings drawer opened', zInfo.dZ > 0, { selector: '#agy-maga-settings-drawer', detail: zInfo }),
          mkAssert('autonomy menu dismissed when settings drawer opens', zInfo.menuDismissed, { code: 'popover_not_dismissed', selector: '#agy-autonomy-menu', detail: zInfo }),
          mkAssert('settings drawer is topmost and unoccluded', zInfo.drawerIsTopmost, { code: 'drawer_occluded', selector: '#agy-maga-settings-drawer', detail: zInfo }),
        ];
        return finishScenario(audit, assertions, screenshots, [], { menuOpenedBefore, ...zInfo });
      }
    ),

    // 9. Settings Win32 Lite Offset
    makeScenario(
      'desktop-settings-win32-lite',
      'Settings Drawer Win32 30px Titlebar Offset & perf="lite" (Dark)',
      { width: 1280, height: 800, colorScheme: 'dark', tags: ['settings', 'win32', 'dark'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'win32', theme: 'dark', lang: 'zh', profile: 'normal' }, '#agy-maga-settings-trigger');
        await page.click('#agy-maga-settings-trigger');
        await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 4000 });
        await sleep(180);
        const info = await page.eval(`(() => {
          const root = document.documentElement;
          const drawer = document.getElementById('agy-maga-settings-drawer');
          const dRect = drawer ? drawer.getBoundingClientRect() : null;
          return {
            platform: root.getAttribute('data-agy-platform'),
            perf: root.getAttribute('data-agy-perf'),
            drawerTopVar: drawer ? drawer.style.getPropertyValue('--agy-drawer-top') : '',
            drawerTopPx: dRect ? Math.round(dRect.top) : 0,
          };
        })()`);
        await snap(page, screenshotDir, 'settings-win32-lite', screenshots);
        const audit = await auditPage(page, { checkWin32LiteAnimations: true });
        const assertions = [
          mkAssert('win32 sets data-agy-perf="lite"', info.perf === 'lite', { selector: 'html', detail: info }),
          mkAssert('settings drawer clears 30px win32 topbar', info.drawerTopPx >= 48, { selector: '#agy-maga-settings-drawer', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 10. Autonomy Pill & Menu — Light Normal
    makeScenario(
      'desktop-autonomy-pill-menu-light',
      'Autonomy Pill & Action Popover Menu (Light · Normal)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['autonomy', 'popover', 'light'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal' }, '#agy-autonomy-pill');
        await page.click('#agy-autonomy-pill .agy-auto-main');
        await page.waitForSelector('#agy-autonomy-menu[data-open="true"]', { timeoutMs: 4000 });
        await sleep(160);
        const info = await page.eval(`(() => {
          const pill = document.getElementById('agy-autonomy-pill');
          const menu = document.getElementById('agy-autonomy-menu');
          const mRect = menu ? menu.getBoundingClientRect() : null;
          const dismiss = pill?.querySelector('.agy-auto-dismiss');
          return {
            hasPill: Boolean(pill),
            menuOpen: menu?.getAttribute('data-open') === 'true',
            inViewport: Boolean(mRect && mRect.left >= 0 && mRect.right <= window.innerWidth && mRect.top >= 0 && mRect.bottom <= window.innerHeight),
            dismissVisible: Boolean(dismiss && !dismiss.hidden),
            focusSections: menu ? menu.querySelectorAll('.agy-am-sec.is-focus').length : 0,
          };
        })()`);
        await snap(page, screenshotDir, 'autonomy-pill-menu-light', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#agy-autonomy-menu' });
        const assertions = [
          mkAssert('autonomy pill rendered', info.hasPill, { selector: '#agy-autonomy-pill' }),
          mkAssert('autonomy menu opens inside viewport', info.menuOpen && info.inViewport, { selector: '#agy-autonomy-menu', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 11. Autonomy Pill Tight Stress Clipping
    makeScenario(
      'desktop-autonomy-pill-tight-stress',
      'Autonomy Pill Tight Width Clipping (960x680 Dark · Stress)',
      { width: 960, height: 680, colorScheme: 'dark', tags: ['autonomy', 'tight', 'stress'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'en', profile: 'stress' }, '#agy-autonomy-pill');
        const info = await page.eval(`(() => {
          const pill = document.getElementById('agy-autonomy-pill');
          const main = pill?.querySelector('.agy-auto-main');
          const dismiss = pill?.querySelector('.agy-auto-dismiss');
          const badge = pill?.querySelector('.agy-auto-badge');
          const pr = pill?.getBoundingClientRect();
          const dr = dismiss && !dismiss.hidden ? dismiss.getBoundingClientRect() : null;
          return {
            pillW: pr ? Math.round(pr.width) : 0,
            pillScrollW: pill ? pill.scrollWidth : 0,
            mainScrollW: main ? main.scrollWidth : 0,
            mainClientW: main ? main.clientWidth : 0,
            dismissW: dr ? Math.round(dr.width) : 0,
            dismissClipped: Boolean(pr && dr && dr.right > pr.right + 1),
            badgeVisible: Boolean(badge && !badge.hidden),
          };
        })()`);
        await snap(page, screenshotDir, 'autonomy-pill-tight-stress', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#agy-autonomy-pill' });
        return finishScenario(audit, [mkAssert('autonomy pill rendered in stress mode', info.pillW > 0, { selector: '#agy-autonomy-pill', detail: info })], screenshots, [], info);
      }
    ),

    // 12. Footer Capsules Darwin Stress
    makeScenario(
      'desktop-footer-capsules-darwin-stress',
      'Unified Footer Capsules & Critical Context Ring (Darwin Dark · Stress)',
      { width: 1280, height: 800, colorScheme: 'dark', tags: ['footer', 'capsules', 'stress'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'stress' }, '.agy-composer-footer');
        const info = await page.eval(`(() => ({
          hasFooter: Boolean(document.querySelector('.agy-composer-footer')),
          hasSpeedPill: Boolean(document.getElementById('ag-live-metrics-pill')),
          ctxTier: document.getElementById('ag-claude-ctx-ring')?.getAttribute('data-agy-ctx-tier') || '',
          hasPickerHost: Boolean(document.getElementById('agy-capsule-picker-host') || document.querySelector('[data-agy-picker-host]')),
          hasAutoPill: Boolean(document.getElementById('agy-autonomy-pill')),
        }))()`);
        await snap(page, screenshotDir, 'footer-capsules-darwin-stress', screenshots);
        const audit = await auditPage(page, { scopeSelector: '.agy-composer-footer' });
        const assertions = [
          mkAssert('footer mounted', info.hasFooter, { selector: '.agy-composer-footer' }),
          mkAssert('context ring at crit tier', info.ctxTier === 'crit', { selector: '#ag-claude-ctx-ring', detail: info }),
          mkAssert('live metrics pill present', info.hasSpeedPill, { selector: '#ag-live-metrics-pill' }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 13. Footer Win32 Perf-Lite Animations Check
    makeScenario(
      'desktop-footer-win32-perf-lite',
      'Footer & Subagent Dots Under Win32 perf="lite" (Infinite Animation Check)',
      { width: 1280, height: 800, colorScheme: 'light', tags: ['footer', 'win32', 'perf-lite', 'animations'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'win32', theme: 'light', lang: 'zh', profile: 'stress', subagents: '1' }, '.agy-composer-footer');
        await snap(page, screenshotDir, 'footer-win32-perf-lite', screenshots);
        const audit = await auditPage(page, { checkWin32LiteAnimations: true });
        const perfAttr = await page.eval('document.documentElement.getAttribute("data-agy-perf")');
        return finishScenario(audit, [mkAssert('win32 perf=lite active', perfAttr === 'lite', { selector: 'html' })], screenshots, [], { perfAttr });
      }
    ),

    // 14. Subagent Pill & Menu — Narrow Split
    makeScenario(
      'desktop-subagent-pill-menu-narrow',
      'Subagent Pill, Selector Menu & Split Footer Pills (960x700 Dark · Stress)',
      { width: 960, height: 700, colorScheme: 'dark', tags: ['subagent', 'narrow', 'stress'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'stress', subagents: '1' }, '#agy-main-subagent-pill');
        const hasPill = await page.eval('Boolean(document.getElementById("agy-main-subagent-pill"))');
        if (hasPill) {
          await page.click('#agy-main-subagent-pill');
          await page.waitForSelector('#agy-subagent-menu[data-open="1"]', { timeoutMs: 4000 }).catch(() => {});
          await sleep(160);
        }
        const info = await page.eval(`(() => {
          const menu = document.getElementById('agy-subagent-menu');
          const r = menu ? menu.getBoundingClientRect() : null;
          const subPills = document.querySelectorAll('[data-testid="subagent-tab-composer"] [data-agy-sub-pill]').length;
          return {
            hasPill: Boolean(document.getElementById('agy-main-subagent-pill')),
            menuOpen: menu?.getAttribute('data-open') === '1',
            menuInBounds: Boolean(r && r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight),
            subPills,
          };
        })()`);
        await snap(page, screenshotDir, 'subagent-pill-menu-narrow', screenshots);
        const audit = await auditPage(page);
        const assertions = [
          mkAssert('main subagent pill rendered', info.hasPill, { selector: '#agy-main-subagent-pill', detail: info }),
          mkAssert('subagent menu opens cleanly', info.menuOpen, { selector: '#agy-subagent-menu', detail: info }),
          mkAssert('subagent footer pills rendered in aux composer', info.subPills >= 2, { selector: '[data-agy-sub-pill]', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 15. Topbar Worktree — Darwin Narrow (760px)
    makeScenario(
      'desktop-topbar-worktree-darwin-narrow',
      'Topbar Project Bar & Worktree Menu at 760px Narrow Width (Light · Stress)',
      { width: 760, height: 700, colorScheme: 'light', tags: ['topbar', 'worktree', 'narrow'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'stress', overview: '0' }, '#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]');
        await page.click('#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]');
        await page.waitForSelector('#agy-wt-menu', { timeoutMs: 4000 });
        await sleep(180);
        const info = await page.eval(`(() => {
          const bar = document.getElementById('agy-conv-project-bar');
          const menu = document.getElementById('agy-wt-menu');
          const mr = menu ? menu.getBoundingClientRect() : null;
          return {
            hasBar: Boolean(bar),
            hasMenu: Boolean(menu),
            menuW: mr ? Math.round(mr.width) : 0,
            menuH: mr ? Math.round(mr.height) : 0,
            menuInViewport: Boolean(mr && mr.left >= 0 && mr.right <= window.innerWidth && mr.bottom <= window.innerHeight),
          };
        })()`);
        await snap(page, screenshotDir, 'topbar-worktree-darwin-narrow', screenshots);
        const audit = await auditPage(page);
        const assertions = [
          mkAssert('conversation project topbar mounted', info.hasBar, { selector: '#agy-conv-project-bar' }),
          mkAssert('worktree menu opened', info.hasMenu, { selector: '#agy-wt-menu', detail: info }),
          mkAssert('worktree menu stays within 760px viewport', info.menuInViewport, { selector: '#agy-wt-menu', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 16. Topbar Worktree — Win32
    makeScenario(
      'desktop-topbar-worktree-win32',
      'Topbar Worktree Menu Win32 Titlebar Clearance & Height Clamp (1024x700 Dark)',
      { width: 1024, height: 700, colorScheme: 'dark', tags: ['topbar', 'worktree', 'win32'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'win32', theme: 'dark', lang: 'zh', profile: 'stress' }, '#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]');
        await page.click('#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]');
        await page.waitForSelector('#agy-wt-menu', { timeoutMs: 4000 });
        await sleep(180);
        const info = await page.eval(`(() => {
          const menu = document.getElementById('agy-wt-menu');
          const mr = menu ? menu.getBoundingClientRect() : null;
          return {
            hasMenu: Boolean(menu),
            top: mr ? Math.round(mr.top) : 0,
            bottom: mr ? Math.round(mr.bottom) : 0,
            vh: window.innerHeight,
          };
        })()`);
        await snap(page, screenshotDir, 'topbar-worktree-win32', screenshots);
        const audit = await auditPage(page, { checkWin32LiteAnimations: true });
        return finishScenario(
          audit,
          [
            mkAssert('win32 worktree menu opened', info.hasMenu, { selector: '#agy-wt-menu', detail: info }),
            mkAssert('win32 worktree menu clears 30px titlebar', info.top >= 30, { selector: '#agy-wt-menu', detail: info }),
          ],
          screenshots,
          [],
          info
        );
      }
    ),

    // 17. Handoff Lineage & Step Plan Stacked
    makeScenario(
      'desktop-lineage-and-step-plan-stacked',
      'Stacked Handoff Lineage Bar + Step Plan Bar Width Alignment (1280x800 Light)',
      { width: 1280, height: 800, colorScheme: 'light', tags: ['lineage', 'step-plan', 'composer-top'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'stress' }, '#agy-handoff-lineage-bar');
        await page.waitForSelector('#agy-step-plan-bar', { timeoutMs: 4000 }).catch(() => {});
        await sleep(160);
        const info = await page.eval(`(() => {
          const lb = document.getElementById('agy-handoff-lineage-bar');
          const sp = document.getElementById('agy-step-plan-bar');
          const chips = lb?.querySelector('.agy-hlb-chips');
          const actions = lb?.querySelector('.agy-hlb-actions');
          const lr = lb && !lb.hidden ? lb.getBoundingClientRect() : null;
          const sr = sp && !sp.hidden ? sp.getBoundingClientRect() : null;
          const cr = chips && !chips.hidden ? chips.getBoundingClientRect() : null;
          const ar = actions && !actions.hidden ? actions.getBoundingClientRect() : null;
          const chipsVisible = Boolean(cr && cr.width > 0 && cr.height > 0);
          const actionsVisible = Boolean(ar && ar.width > 0 && ar.height > 0);
          const sameRow = Boolean(chipsVisible && actionsVisible && ar.top < cr.bottom - 1 && cr.top < ar.bottom - 1);
          const actionsClearChips = !chipsVisible || !actionsVisible || !sameRow || ar.left >= cr.right - 1;
          const widthDelta = lr && sr ? Math.abs(lr.width - sr.width) : -1;
          return {
            lineageVisible: Boolean(lr && lr.height > 0),
            stepPlanVisible: Boolean(sr && sr.height > 0),
            lineageW: lr ? Math.round(lr.width * 10) / 10 : 0,
            stepPlanW: sr ? Math.round(sr.width * 10) / 10 : 0,
            widthDelta: widthDelta >= 0 ? Math.round(widthDelta * 10) / 10 : -1,
            chipsRight: cr ? Math.round(cr.right * 10) / 10 : 0,
            actionsLeft: ar ? Math.round(ar.left * 10) / 10 : 0,
            actionsClearChips,
          };
        })()`);
        await snap(page, screenshotDir, 'lineage-and-step-plan-stacked', screenshots);
        const audit = await auditPage(page);
        const assertions = [
          mkAssert('handoff lineage bar visible', info.lineageVisible, { selector: '#agy-handoff-lineage-bar', detail: info }),
          mkAssert('step plan bar visible simultaneously', info.stepPlanVisible, { selector: '#agy-step-plan-bar', detail: info }),
          mkAssert('lineage actions do not overlap chips', info.actionsClearChips, { code: 'lineage_actions_overlap_chips', selector: '#agy-handoff-lineage-bar .agy-hlb-actions', detail: info }),
          mkAssert('lineage bar and step plan bar widths aligned within 2px', info.widthDelta >= 0 && info.widthDelta <= 2, { code: 'lineage_step_plan_width_mismatch', selector: '#agy-handoff-lineage-bar', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 18. Handoff Lineage Bar — Narrow Dark
    makeScenario(
      'desktop-lineage-narrow-dark',
      'Handoff Lineage Bar Top Row Overflow in Narrow Split Pane (900x700 Dark)',
      { width: 900, height: 700, colorScheme: 'dark', tags: ['lineage', 'narrow', 'dark', 'stress'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'stress', subagents: '1' }, '#agy-handoff-lineage-bar');
        await page.waitForSelector('#agy-step-plan-bar', { timeoutMs: 4000 }).catch(() => {});
        await sleep(160);
        const info = await page.eval(`(() => {
          const lb = document.getElementById('agy-handoff-lineage-bar');
          const sp = document.getElementById('agy-step-plan-bar');
          const top = lb?.querySelector('.agy-hlb-top');
          const chips = lb?.querySelector('.agy-hlb-chips');
          const actions = lb?.querySelector('.agy-hlb-actions');
          const lr = lb && !lb.hidden ? lb.getBoundingClientRect() : null;
          const sr = sp && !sp.hidden ? sp.getBoundingClientRect() : null;
          const cr = chips && !chips.hidden ? chips.getBoundingClientRect() : null;
          const ar = actions && !actions.hidden ? actions.getBoundingClientRect() : null;
          const chipsVisible = Boolean(cr && cr.width > 0 && cr.height > 0);
          const actionsVisible = Boolean(ar && ar.width > 0 && ar.height > 0);
          const sameRow = Boolean(chipsVisible && actionsVisible && ar.top < cr.bottom - 1 && cr.top < ar.bottom - 1);
          const actionsClearChips = !chipsVisible || !actionsVisible || !sameRow || ar.left >= cr.right - 1;
          const widthDelta = lr && sr ? Math.abs(lr.width - sr.width) : -1;
          return {
            hasTop: Boolean(top),
            scrollW: top ? top.scrollWidth : 0,
            clientW: top ? top.clientWidth : 0,
            lineageW: lr ? Math.round(lr.width * 10) / 10 : 0,
            stepPlanW: sr ? Math.round(sr.width * 10) / 10 : 0,
            widthDelta: widthDelta >= 0 ? Math.round(widthDelta * 10) / 10 : -1,
            chipsRight: cr ? Math.round(cr.right * 10) / 10 : 0,
            actionsLeft: ar ? Math.round(ar.left * 10) / 10 : 0,
            actionsClearChips,
          };
        })()`);
        await snap(page, screenshotDir, 'lineage-narrow-dark', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#agy-handoff-lineage-bar' });
        const assertions = [
          mkAssert('lineage bar rendered in narrow split pane', info.hasTop, { selector: '#agy-handoff-lineage-bar', detail: info }),
          mkAssert('lineage actions do not overlap chips in narrow split pane', info.actionsClearChips, { code: 'lineage_actions_overlap_chips', selector: '#agy-handoff-lineage-bar .agy-hlb-actions', detail: info }),
          mkAssert('lineage bar and step plan bar widths aligned within 2px', info.widthDelta >= 0 && info.widthDelta <= 2, { code: 'lineage_step_plan_width_mismatch', selector: '#agy-handoff-lineage-bar', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 19. Projects Grid — Light Normal
    makeScenario(
      'desktop-projects-grid-light-normal',
      'Projects Full-Page Grid View (1440x900 Light · Normal)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['projects', 'grid', 'light'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal', view: 'projects' }, '#ag-claude-projects-view[data-open="true"]');
        await sleep(220);
        const info = await page.eval(`(() => {
          const view = document.getElementById('ag-claude-projects-view');
          return {
            isOpen: view?.getAttribute('data-open') === 'true',
            cardCount: view ? view.querySelectorAll('.ag-proj-card').length : 0,
            hasSearch: Boolean(view?.querySelector('#ag-proj-search, input[type="search"], input[data-ag-proj-search]')),
          };
        })()`);
        await snap(page, screenshotDir, 'projects-grid-light-normal', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#ag-claude-projects-view' });
        const assertions = [
          mkAssert('projects view opened', info.isOpen, { selector: '#ag-claude-projects-view' }),
          mkAssert('project grid cards rendered', info.cardCount >= 4, { selector: '.ag-proj-card', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 20. Projects Grid — Win32 Dark Stress (15 Projects)
    makeScenario(
      'desktop-projects-grid-win32-dark-stress',
      'Projects Grid Win32 --ag-proj-top Clearance & 15 Long Projects (Dark · Stress)',
      { width: 1280, height: 800, colorScheme: 'dark', tags: ['projects', 'grid', 'win32', 'stress'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'win32', theme: 'dark', lang: 'zh', profile: 'stress', view: 'projects' }, '#ag-claude-projects-view[data-open="true"]');
        await sleep(240);
        const info = await page.eval(`(() => {
          const view = document.getElementById('ag-claude-projects-view');
          const vr = view ? view.getBoundingClientRect() : null;
          return {
            isOpen: view?.getAttribute('data-open') === 'true',
            topPx: vr ? Math.round(vr.top) : 0,
            cardCount: view ? view.querySelectorAll('.ag-proj-card').length : 0,
          };
        })()`);
        await snap(page, screenshotDir, 'projects-grid-win32-dark-stress', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#ag-claude-projects-view', checkWin32LiteAnimations: true });
        const assertions = [
          mkAssert('win32 projects view clears 30px topbar', info.topPx >= 28, { selector: '#ag-claude-projects-view', detail: info }),
          mkAssert('15 stress project cards rendered', info.cardCount >= 15, { selector: '.ag-proj-card', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 21. Projects Detail Cockpit & Composer
    makeScenario(
      'desktop-projects-detail-composer',
      'Project Detail View: Usage Card, Chat Rows & Composer (Light · Normal)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['projects', 'detail', 'usage'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal', view: 'projects' }, '#ag-claude-projects-view[data-open="true"] .ag-proj-card');
        await page.click('#ag-claude-projects-view .ag-proj-card');
        await page.waitForSelector('#agy-pd-usage-card, #ag-pd-composer-input', { timeoutMs: 5000 }).catch(() => {});
        await sleep(260);
        const info = await page.eval(`(() => ({
          hasUsageCard: Boolean(document.getElementById('agy-pd-usage-card')),
          hasComposer: Boolean(document.getElementById('ag-pd-composer-input')),
          chatRows: document.querySelectorAll('#ag-claude-projects-view .ag-pd-chat-row').length,
        }))()`);
        await snap(page, screenshotDir, 'projects-detail-composer', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#ag-claude-projects-view' });
        const assertions = [
          mkAssert('project detail usage card rendered', info.hasUsageCard, { selector: '#agy-pd-usage-card', detail: info }),
          mkAssert('project detail composer rendered', info.hasComposer, { selector: '#ag-pd-composer-input', detail: info }),
          mkAssert('project detail chat rows rendered', info.chatRows >= 1, { selector: '.ag-pd-chat-row', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 22. Projects Empty Cold Start
    makeScenario(
      'desktop-projects-empty-cold',
      'Projects Grid Cold-Start Empty State (1280x800 Light)',
      { width: 1280, height: 800, colorScheme: 'light', tags: ['projects', 'empty', 'cold-start'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'empty', view: 'projects' }, '#ag-claude-projects-view[data-open="true"]');
        await sleep(200);
        const info = await page.eval(`(() => ({
          isOpen: document.getElementById('ag-claude-projects-view')?.getAttribute('data-open') === 'true',
          cardCount: document.querySelectorAll('#ag-claude-projects-view .ag-proj-card').length,
        }))()`);
        await snap(page, screenshotDir, 'projects-empty-cold', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#ag-claude-projects-view' });
        const assertions = [
          mkAssert('empty projects view opens cleanly', info.isOpen, { selector: '#ag-claude-projects-view' }),
          mkAssert('zero project cards in empty profile', info.cardCount === 0, { selector: '.ag-proj-card', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 23. Inline Undo & Edit
    makeScenario(
      'desktop-inline-undo-edit',
      'Inline Undo & Edit Bubble, File Revert Chips & ESC Cancel (Light · Normal)',
      { width: 1280, height: 800, colorScheme: 'light', tags: ['inline-undo', 'editor', 'chat'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal' }, 'button[data-testid="revert-button"]');
        await page.click('button[data-testid="revert-button"]');
        await page.waitForSelector('.ag-claude-inline-editor', { timeoutMs: 5000 }).catch(() => {});
        await sleep(220);
        const openInfo = await page.eval(`(() => ({
          hasEditor: Boolean(document.querySelector('.ag-claude-inline-editor')),
          hasTextarea: Boolean(document.querySelector('.ag-claude-inline-textarea')),
          fileChips: document.querySelectorAll('.ag-claude-inline-file-chip').length,
        }))()`);
        await snap(page, screenshotDir, 'inline-undo-edit-open', screenshots);
        const audit = await auditPage(page, { scopeSelector: '.ag-claude-inline-editor' });
        await page.pressKey('Escape');
        await sleep(160);
        const closedAfterEsc = await page.eval('!document.querySelector(".ag-claude-inline-editor")');
        const assertions = [
          mkAssert('inline undo editor opened', openInfo.hasEditor && openInfo.hasTextarea, { selector: '.ag-claude-inline-editor', detail: openInfo }),
          mkAssert('file revert preview chips rendered', openInfo.fileChips >= 3, { selector: '.ag-claude-inline-file-chip', detail: openInfo }),
          mkAssert('Escape cancels inline edit and restores bubble', closedAfterEsc, { selector: '.ag-claude-inline-editor' }),
        ];
        return finishScenario(audit, assertions, screenshots, [], { ...openInfo, closedAfterEsc });
      }
    ),

    // 24. Sidebar Recents, Projects & Shortcut Badges — Dark Stress
    makeScenario(
      'desktop-sidebar-recents-projects-stress',
      'Sidebar Pinned, Recents, Smart-Cap Projects & Shortcut Badges (Dark · Stress)',
      { width: 1280, height: 800, colorScheme: 'dark', tags: ['sidebar', 'recents', 'projects', 'stress'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'stress' }, '#ag-claude-recent-section');
        await sleep(200);
        const info = await page.eval(`(() => ({
          hasRecents: Boolean(document.getElementById('ag-claude-recent-section')),
          recentRows: document.querySelectorAll('#ag-claude-recent-section .ag-recent-row').length,
          hasSidebarProjects: Boolean(document.getElementById('ag-claude-sidebar-projects')),
          sbpRows: document.querySelectorAll('#ag-claude-sidebar-projects .ag-sbp-row').length,
          shortcutBadges: document.querySelectorAll('.agy-row-shortcut-badge').length,
        }))()`);
        await snap(page, screenshotDir, 'sidebar-recents-projects-stress', screenshots);
        const audit = await auditPage(page, { scopeSelector: '.host-left-sidebar' });
        const assertions = [
          mkAssert('recents section rendered', info.hasRecents && info.recentRows >= 2, { selector: '#ag-claude-recent-section', detail: info }),
          mkAssert('smart-cap sidebar projects rendered', info.hasSidebarProjects && info.sbpRows >= 2, { selector: '#ag-claude-sidebar-projects', detail: info }),
          mkAssert('shortcut badges present on pinned rows', info.shortcutBadges >= 2, { selector: '.agy-row-shortcut-badge', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    ...getDesktopPhase2Scenarios(baseUrl, {
      sleep,
      openHarness,
      snap,
      mkAssert,
      finishScenario,
      makeScenario,
    }),
  ];
}
