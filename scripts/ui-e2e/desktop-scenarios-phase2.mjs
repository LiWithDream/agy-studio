/**
 * Phase-2 Real-Chrome UI E2E Scenarios (#25-#40) for AGY Studio Desktop Injected UI
 * (`scripts/ui-e2e/desktop-scenarios-phase2.mjs`).
 * Covers Appearance Studio v2 L3/True Glass/Win32/Browser-Hole/Accent Contrast,
 * Settings L3 subviews (Opus Gate, Codex, Auto-Compact, Git Workflow, Remote & Update),
 * Native Settings Host, Expanded Lineage Charter Card, Autonomy Opus Gate/Auto-Compact/
 * Resume/Verify-Land signals, Quota Popover, Shadow DOM Capsule Picker, and Narrow Split.
 */
export function getDesktopPhase2Scenarios(
  baseUrl,
  { sleep, openHarness, snap, mkAssert, finishScenario, makeScenario }
) {
  return [
    // 25. Appearance Studio L3 Panel (Light)
    makeScenario(
      'desktop-appearance-studio-l3-light',
      'Appearance Studio L3 Panel: Preview, Wallpaper Tiles, Sliders, Accent & Radius (Light)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['appearance', 'settings', 'l3', 'light'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal' }, '#agy-maga-settings-trigger');
        await page.click('#agy-maga-settings-trigger');
        await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 5000 });
        await page.click('#agy-maga-settings-drawer [data-ms-nav="appearance"]');
        await page.waitForSelector('#agy-maga-settings-drawer [data-ms-nav="appearance-studio"]', { timeoutMs: 5000 });
        await page.click('#agy-maga-settings-drawer [data-ms-nav="appearance-studio"]');
        await page.waitForSelector('#agy-maga-settings-drawer .agy-ap-preview', { timeoutMs: 5000 });
        await page.waitForFn(
          'Array.from(document.querySelectorAll("#agy-maga-settings-drawer .agy-ap-tile-img")).filter((i) => i.complete && i.naturalWidth > 0).length >= 10',
          { timeoutMs: 6000 }
        );
        await sleep(160);

        // Select wallpaper preset wp-01, tune sliders sequentially, switch accent & radius
        await page.click('#agy-maga-settings-drawer [data-ms-wp="wp-01"]');
        await sleep(180);
        for (const [key, val] of [
          ['appearanceWallpaperOpacity', 52],
          ['appearanceWallpaperBlur', 12],
          ['appearanceWallpaperDim', 40],
        ]) {
          await page.eval(`(() => {
            const el = document.querySelector('#agy-maga-settings-drawer input[data-ms-ap-range=${JSON.stringify(key)}]');
            if (!el) return;
            el.value = ${JSON.stringify(String(val))};
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await sleep(110);
        }
        await sleep(80);
        await page.click('#agy-maga-settings-drawer [data-ms-seg-key="appearanceAccent"][data-ms-seg-val="terracotta"]');
        await sleep(120);
        await page.click('#agy-maga-settings-drawer [data-ms-seg-key="appearanceRadiusScale"][data-ms-seg-val="rounded"]');
        await sleep(180);

        const info = await page.eval(`(() => {
          const root = document.documentElement;
          const tiles = Array.from(document.querySelectorAll('#agy-maga-settings-drawer .agy-ap-tile'));
          const imgs = Array.from(document.querySelectorAll('#agy-maga-settings-drawer .agy-ap-tile-img'));
          const loadedImgs = imgs.filter((i) => i.complete && i.naturalWidth > 0).length;
          const pvImg = document.querySelector('#agy-maga-settings-drawer .agy-ap-preview-img');
          const bgImg = document.getElementById('agy-appearance-bg-img');
          return {
            hasPreview: Boolean(document.querySelector('#agy-maga-settings-drawer .agy-ap-preview')),
            tileCount: tiles.length,
            presetImgCount: imgs.length,
            loadedImgs,
            previewImgLoaded: Boolean(pvImg && pvImg.complete && pvImg.naturalWidth > 0),
            bgImgLoaded: Boolean(bgImg && bgImg.complete && bgImg.naturalWidth > 0),
            wallpaperAttr: root.getAttribute('data-agy-wallpaper'),
            accentAttr: root.getAttribute('data-agy-accent'),
            radiusAttr: root.getAttribute('data-agy-radius'),
            opVal: document.querySelector('[data-ms-ap-val="appearanceWallpaperOpacity"]')?.textContent || '',
            blurVal: document.querySelector('[data-ms-ap-val="appearanceWallpaperBlur"]')?.textContent || '',
            dimVal: document.querySelector('[data-ms-ap-val="appearanceWallpaperDim"]')?.textContent || '',
          };
        })()`);
        await snap(page, screenshotDir, 'appearance-studio-l3-light', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });
        const assertions = [
          mkAssert('appearance preview card mounted', info.hasPreview, { selector: '.agy-ap-preview', detail: info }),
          mkAssert('all 11 wallpaper tiles mounted and 10 preset thumbnails loaded', info.tileCount >= 11 && info.loadedImgs >= 10, { selector: '.agy-ap-grid', detail: info }),
          mkAssert('preview and background wallpaper images loaded cleanly', info.previewImgLoaded && info.bgImgLoaded, { selector: '#agy-appearance-bg-img', detail: info }),
          mkAssert('wallpaper, accent, and radius root tokens applied', info.wallpaperAttr === 'on' && info.accentAttr === 'terracotta' && info.radiusAttr === 'rounded', { selector: 'html', detail: info }),
          mkAssert('slider calibration values reflected in UI', info.opVal === '52%' && info.blurVal === '12px' && info.dimVal === '40%', { selector: '.agy-ap-slider-val', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 26. Appearance True Glass — Light (Single-Layer Glass + Settings Header Translucency)
    makeScenario(
      'desktop-appearance-true-glass-light',
      'Appearance Studio True Glass Single-Layer Alpha/Blur & Drawer Header Translucency (Light)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['appearance', 'glass', 'light'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal', wallpaper: 'wp-01' }, '#agy-appearance-bg-img');
        await page.waitForFn(
          'document.documentElement.getAttribute("data-agy-wallpaper") === "on" && Boolean(document.getElementById("agy-appearance-bg-img")?.naturalWidth > 0)',
          { timeoutMs: 8000 }
        );
        await sleep(200);

        const glassShell = await page.eval(`(() => {
          const alphaOf = (bg) => {
            const s = String(bg || '').trim().toLowerCase();
            if (!s || s === 'transparent') return 0;
            const m = s.match(/^rgba?\\(([^)]+)\\)$/);
            if (!m) return 1;
            const parts = m[1].includes(',') ? m[1].split(',').map((x) => x.trim()) : m[1].split('/');
            if (m[1].includes(',')) return parts.length === 4 ? parseFloat(parts[3]) : 1;
            return parts.length === 2 ? parseFloat(parts[1]) : 1;
          };
          const bfOf = (el) => {
            if (!el) return 'none';
            const cs = getComputedStyle(el);
            return cs.backdropFilter || cs.webkitBackdropFilter || 'none';
          };
          const bgEl = document.getElementById('agy-appearance-bg');
          const bgImg = document.getElementById('agy-appearance-bg-img');
          const outerSb = document.querySelector('.host-left-sidebar.bg-sidebar');
          const nestedSb = document.querySelector('.host-left-sidebar.bg-sidebar .bg-sidebar');
          const ovOuter = document.querySelector('[data-testid="overview-panel-host-sibling"]');
          const ovInner = document.querySelector('[data-testid="overview-panel"]');
          return {
            bgDisplay: bgEl ? getComputedStyle(bgEl).display : '',
            bgImgNaturalW: bgImg ? bgImg.naturalWidth : 0,
            outerSbBg: outerSb ? getComputedStyle(outerSb).backgroundColor : '',
            outerSbAlpha: outerSb ? alphaOf(getComputedStyle(outerSb).backgroundColor) : -1,
            outerSbBackdrop: bfOf(outerSb),
            nestedSbBg: nestedSb ? getComputedStyle(nestedSb).backgroundColor : '',
            nestedSbAlpha: nestedSb ? alphaOf(getComputedStyle(nestedSb).backgroundColor) : -1,
            nestedSbBackdrop: bfOf(nestedSb),
            ovOuterBg: ovOuter ? getComputedStyle(ovOuter).backgroundColor : '',
            ovOuterAlpha: ovOuter ? alphaOf(getComputedStyle(ovOuter).backgroundColor) : -1,
            ovOuterBackdrop: bfOf(ovOuter),
            ovInnerEnhanced: ovInner?.getAttribute('data-ag-ov-enhanced') || '',
            ovInnerBg: ovInner ? getComputedStyle(ovInner).backgroundColor : '',
            ovInnerAlpha: ovInner ? alphaOf(getComputedStyle(ovInner).backgroundColor) : -1,
            ovInnerBackdrop: bfOf(ovInner),
          };
        })()`);
        await snap(page, screenshotDir, 'appearance-true-glass-light-shell', screenshots);
        const shellAudit = await auditPage(page);

        await page.click('#agy-maga-settings-trigger');
        await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 5000 });
        await sleep(200);

        const drawerGlass = await page.eval(`(() => {
          const alphaOf = (bg) => {
            const s = String(bg || '').trim().toLowerCase();
            if (!s || s === 'transparent') return 0;
            const m = s.match(/^rgba?\\(([^)]+)\\)$/);
            if (!m) return 1;
            const parts = m[1].includes(',') ? m[1].split(',').map((x) => x.trim()) : m[1].split('/');
            if (m[1].includes(',')) return parts.length === 4 ? parseFloat(parts[3]) : 1;
            return parts.length === 2 ? parseFloat(parts[1]) : 1;
          };
          const drawer = document.getElementById('agy-maga-settings-drawer');
          const hdr = drawer?.querySelector('.agy-ms-header');
          return {
            drawerBg: drawer ? getComputedStyle(drawer).backgroundColor : '',
            drawerAlpha: drawer ? alphaOf(getComputedStyle(drawer).backgroundColor) : -1,
            drawerBackdrop: drawer ? (getComputedStyle(drawer).backdropFilter || getComputedStyle(drawer).webkitBackdropFilter || 'none') : 'none',
            headerBg: hdr ? getComputedStyle(hdr).backgroundColor : '',
            headerAlpha: hdr ? alphaOf(getComputedStyle(hdr).backgroundColor) : -1,
          };
        })()`);
        await snap(page, screenshotDir, 'appearance-true-glass-light-drawer', screenshots);
        const drawerAudit = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });
        const meta = { ...glassShell, ...drawerGlass };
        const assertions = [
          mkAssert('wallpaper layer visible and image loaded', glassShell.bgDisplay === 'block' && glassShell.bgImgNaturalW > 0, { selector: '#agy-appearance-bg-img', detail: meta }),
          mkAssert('outer sidebar has single-layer translucent glass and blur', glassShell.outerSbAlpha > 0 && glassShell.outerSbAlpha < 1 && glassShell.outerSbBackdrop !== 'none', { selector: '.host-left-sidebar.bg-sidebar', detail: meta }),
          mkAssert('nested .bg-sidebar has backdropFilter none and transparent bg', glassShell.nestedSbBackdrop === 'none' && glassShell.nestedSbAlpha === 0, { code: 'nested_sidebar_glass_stacking', selector: '.bg-sidebar .bg-sidebar', detail: meta }),
          mkAssert('outer overview host-sibling has translucent glass and blur', glassShell.ovOuterAlpha > 0 && glassShell.ovOuterAlpha < 1 && glassShell.ovOuterBackdrop !== 'none', { selector: '[data-testid="overview-panel-host-sibling"]', detail: meta }),
          mkAssert('inner overview panel has backdropFilter none and transparent bg', glassShell.ovInnerBackdrop === 'none' && glassShell.ovInnerAlpha === 0, { code: 'nested_overview_glass_stacking', selector: '[data-testid="overview-panel"]', detail: meta }),
          mkAssert('settings drawer .agy-ms-header preserves translucency (alpha < 1)', drawerGlass.headerAlpha < 1, { code: 'settings_drawer_header_opaque_glass', selector: '#agy-maga-settings-drawer .agy-ms-header', detail: meta }),
        ];
        return finishScenario({ findings: [...(shellAudit?.findings || []), ...(drawerAudit?.findings || [])] }, assertions, screenshots, [], meta);
      }
    ),

    // 27. Appearance True Glass — Dark (html.dark vs data-ag-theme-mode="dark" + Code Block Readability)
    makeScenario(
      'desktop-appearance-true-glass-dark',
      'Appearance Studio True Glass Dark Tokens (html.dark vs data-ag-theme-mode) & Code Readability',
      { width: 1440, height: 900, colorScheme: 'dark', tags: ['appearance', 'glass', 'dark'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'normal', wallpaper: 'wp-01', themeAttr: 'both' }, '#agy-appearance-bg-img');
        await page.waitForFn(
          'document.documentElement.getAttribute("data-agy-wallpaper") === "on" && Boolean(document.getElementById("agy-appearance-bg-img")?.naturalWidth > 0)',
          { timeoutMs: 8000 }
        );
        await sleep(200);

        const darkAudit = await auditPage(page);
        await snap(page, screenshotDir, 'appearance-true-glass-dark', screenshots);

        const checkDarkTokens = `(() => {
          const cs = getComputedStyle(document.documentElement);
          const pre = document.querySelector('[data-markdown-root] pre');
          const sb = document.querySelector('.host-left-sidebar.bg-sidebar');
          const nestedSb = document.querySelector('.host-left-sidebar.bg-sidebar .bg-sidebar');
          return {
            wpBase: cs.getPropertyValue('--agy-wp-base').trim(),
            wpBg: cs.getPropertyValue('--agy-wp-bg').trim(),
            wpCode: cs.getPropertyValue('--agy-wp-code').trim(),
            preBg: pre ? getComputedStyle(pre).backgroundColor : '',
            preColor: pre ? getComputedStyle(pre).color : '',
            sbBg: sb ? getComputedStyle(sb).backgroundColor : '',
            nestedSbBackdrop: nestedSb ? (getComputedStyle(nestedSb).backdropFilter || 'none') : 'none',
          };
        })()`;
        const bothTokens = await page.eval(checkDarkTokens);

        // Verify html.dark ONLY (without data-ag-theme-mode="dark") resolves dark glass tokens
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'normal', wallpaper: 'wp-01', themeAttr: 'class' }, '#agy-appearance-bg-img');
        await page.waitForFn('document.documentElement.getAttribute("data-agy-wallpaper") === "on"', { timeoutMs: 6000 });
        await sleep(140);
        const classOnlyTokens = await page.eval(checkDarkTokens);

        // Verify data-ag-theme-mode="dark" ONLY (without .dark class) resolves dark glass tokens
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'normal', wallpaper: 'wp-01', themeAttr: 'attr' }, '#agy-appearance-bg-img');
        await page.waitForFn('document.documentElement.getAttribute("data-agy-wallpaper") === "on"', { timeoutMs: 6000 });
        await sleep(140);
        const attrOnlyTokens = await page.eval(checkDarkTokens);

        const isDarkRgb = (s) => {
          const m = String(s || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
          return Boolean(m && Number(m[1]) < 60 && Number(m[2]) < 60 && Number(m[3]) < 60);
        };
        const isLightRgb = (s) => {
          const m = String(s || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
          return Boolean(m && Number(m[1]) > 180 && Number(m[2]) > 180 && Number(m[3]) > 180);
        };
        const meta = { bothTokens, classOnlyTokens, attrOnlyTokens };
        const assertions = [
          mkAssert('dark glass active with both class and theme attribute', isDarkRgb(bothTokens.sbBg) && bothTokens.nestedSbBackdrop === 'none', { selector: 'html', detail: meta }),
          mkAssert('code block retains dark readable surface over glass', isDarkRgb(bothTokens.preBg) && isLightRgb(bothTokens.preColor), { selector: '[data-markdown-root] pre', detail: meta }),
          mkAssert('html.dark alone activates dark glass tokens', isDarkRgb(classOnlyTokens.sbBg) && isDarkRgb(classOnlyTokens.preBg), { code: 'dark_glass_class_only_mismatch', selector: 'html.dark', detail: meta }),
          mkAssert('data-ag-theme-mode="dark" alone activates dark glass tokens', isDarkRgb(attrOnlyTokens.sbBg) && isDarkRgb(attrOnlyTokens.preBg), { code: 'dark_glass_attr_only_mismatch', selector: 'html[data-ag-theme-mode="dark"]', detail: meta }),
        ];
        return finishScenario(darkAudit, assertions, screenshots, [], meta);
      }
    ),

    // 28. Appearance Win32 True Glass — Zero backdrop-filter (I13 GPU Parity)
    makeScenario(
      'desktop-appearance-win32-true-glass',
      'Appearance Win32 True Glass: Zero backdrop-filter Anywhere (I13 Parity) & Readability',
      { width: 1280, height: 800, colorScheme: 'dark', tags: ['appearance', 'win32', 'glass', 'i13'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'win32', theme: 'dark', lang: 'zh', profile: 'normal', wallpaper: 'wp-02' }, '#agy-maga-settings-trigger');
        await page.waitForFn(
          'document.documentElement.getAttribute("data-agy-wallpaper") === "on" && Boolean(document.getElementById("agy-appearance-bg-img")?.naturalWidth > 0)',
          { timeoutMs: 8000 }
        );
        await page.click('#agy-maga-settings-trigger');
        await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 5000 });
        await sleep(200);

        const info = await page.eval(`(() => {
          const hits = [];
          for (const el of document.querySelectorAll('*')) {
            const cs = getComputedStyle(el);
            const bf = cs.backdropFilter || 'none';
            const wbf = cs.webkitBackdropFilter || 'none';
            if ((bf && bf !== 'none') || (wbf && wbf !== 'none')) {
              hits.push({
                tag: el.tagName,
                id: el.id || '',
                cls: String(el.className || '').slice(0, 60),
                backdropFilter: bf,
                webkitBackdropFilter: wbf,
              });
            }
          }
          return {
            platform: document.documentElement.getAttribute('data-agy-platform'),
            perf: document.documentElement.getAttribute('data-agy-perf'),
            wallpaper: document.documentElement.getAttribute('data-agy-wallpaper'),
            bgImgNaturalW: document.getElementById('agy-appearance-bg-img')?.naturalWidth || 0,
            backdropFilterHits: hits,
          };
        })()`);
        await snap(page, screenshotDir, 'appearance-win32-true-glass', screenshots);
        const audit = await auditPage(page, { checkWin32LiteAnimations: true });
        const assertions = [
          mkAssert('win32 platform and wallpaper active', info.platform === 'win32' && info.wallpaper === 'on' && info.bgImgNaturalW > 0, { selector: 'html', detail: info }),
          mkAssert('zero elements use backdrop-filter on win32 (I13 parity)', info.backdropFilterHits.length === 0, { code: 'win32_backdrop_filter_violation', selector: '*', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 29. Appearance Browser-Hole Guard
    makeScenario(
      'desktop-appearance-browser-hole-guard',
      'Appearance Browser-Hole Guard: Wallpaper Opacity 0 & Opaque Structural Shells',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['appearance', 'browser-hole', 'guard'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal', wallpaper: 'wp-01', browserHole: '1' }, '#agy-appearance-bg-img');
        await page.waitForFn('document.documentElement.getAttribute("data-agy-wallpaper") === "on"', { timeoutMs: 8000 });
        await sleep(180);

        const info = await page.eval(`(() => {
          const alphaOf = (bg) => {
            const s = String(bg || '').trim().toLowerCase();
            if (!s || s === 'transparent') return 0;
            const m = s.match(/^rgba?\\(([^)]+)\\)$/);
            if (!m) return 1;
            const parts = m[1].includes(',') ? m[1].split(',').map((x) => x.trim()) : m[1].split('/');
            if (m[1].includes(',')) return parts.length === 4 ? parseFloat(parts[3]) : 1;
            return parts.length === 2 ? parseFloat(parts[1]) : 1;
          };
          const bg = document.getElementById('agy-appearance-bg');
          const shell = document.querySelector('.agy-shell');
          const inset = document.querySelector('.agy-inset-shell');
          const rootEl = document.getElementById('root');
          return {
            hasHoleAttr: document.body.getAttribute('data-has-browser-hole'),
            bgOpacity: bg ? getComputedStyle(bg).opacity : '',
            rootAlpha: rootEl ? alphaOf(getComputedStyle(rootEl).backgroundColor) : -1,
            shellBg: shell ? getComputedStyle(shell).backgroundColor : '',
            shellAlpha: shell ? alphaOf(getComputedStyle(shell).backgroundColor) : -1,
            insetBg: inset ? getComputedStyle(inset).backgroundColor : '',
            insetAlpha: inset ? alphaOf(getComputedStyle(inset).backgroundColor) : -1,
          };
        })()`);
        await snap(page, screenshotDir, 'appearance-browser-hole-guard', screenshots);
        const audit = await auditPage(page);
        const assertions = [
          mkAssert('body has data-has-browser-hole="true"', info.hasHoleAttr === 'true', { selector: 'body', detail: info }),
          mkAssert('#agy-appearance-bg opacity is 0 over browser hole', Number(info.bgOpacity) === 0, { code: 'browser_hole_wallpaper_visible', selector: '#agy-appearance-bg', detail: info }),
          mkAssert('structural shells remain opaque over browser hole', info.rootAlpha >= 0.99 && info.shellAlpha >= 0.99 && info.insetAlpha >= 0.99, { code: 'browser_hole_shell_transparent', selector: '.agy-shell', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 30. Appearance Accent Contrast Sweep (Light & Dark)
    makeScenario(
      'desktop-appearance-accent-contrast-sweep',
      'Appearance Accent Preset Contrast Sweep Across Light & Dark (7 Presets · WCAG AA)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['appearance', 'accent', 'contrast'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        const presets = ['default', 'terracotta', 'indigo', 'emerald', 'rose', 'amber', 'mono'];
        const results = [];
        const allFindings = [];

        for (const theme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme: theme });
          await openHarness(page, baseUrl, { platform: 'darwin', theme, lang: 'zh', profile: 'normal' }, '#agy-maga-settings-trigger');
          await page.click('#agy-maga-settings-trigger');
          await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 5000 });
          await page.click('#agy-maga-settings-drawer [data-ms-action="update-check"]').catch(() => {});
          await page.waitForSelector('#agy-maga-settings-drawer .agy-ms-btn.is-primary', { timeoutMs: 4000 }).catch(() => {});
          await page.click('#agy-maga-settings-drawer [data-ms-nav="appearance"]');
          await page.waitForSelector('#agy-maga-settings-drawer [data-ms-nav="appearance-studio"]', { timeoutMs: 5000 });
          await page.click('#agy-maga-settings-drawer [data-ms-nav="appearance-studio"]');
          await page.waitForSelector('#agy-maga-settings-drawer .agy-ap-swatches', { timeoutMs: 5000 });

          for (const preset of presets) {
            await page.click(`#agy-maga-settings-drawer [data-ms-seg-key="appearanceAccent"][data-ms-seg-val="${preset}"]`);
            await sleep(80);
            const sample = await page.eval(`(() => {
              const parseRgb = (str) => {
                const m = String(str || '').match(/rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)/i);
                return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
              };
              const lum = (rgb) => {
                const c = rgb.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); });
                return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
              };
              const ratio = (a, b) => {
                if (!a || !b) return 0;
                const la = lum(a), lb = lum(b);
                return Math.round(((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)) * 100) / 100;
              };
              const pill = document.querySelector('#agy-maga-settings-drawer .agy-ap-preview-pill');
              const ov = document.querySelector('[data-testid="overview-panel"]');
              const pillCs = pill ? getComputedStyle(pill) : null;
              const rootCs = getComputedStyle(document.documentElement);
              const pillFg = pillCs ? pillCs.color : '';
              const pillBg = pillCs ? pillCs.backgroundColor : '';
              return {
                theme: ${JSON.stringify(theme)},
                preset: ${JSON.stringify(preset)},
                accentAttr: document.documentElement.getAttribute('data-agy-accent') || '',
                accentToken: rootCs.getPropertyValue('--agy-accent').trim(),
                primaryToken: rootCs.getPropertyValue('--primary').trim(),
                ovBlueToken: ov ? getComputedStyle(ov).getPropertyValue('--ag-ov-blue').trim() : '',
                pillFg,
                pillBg,
                pillContrast: ratio(parseRgb(pillFg), parseRgb(pillBg)),
              };
            })()`);
            results.push(sample);
          }

          await snap(page, screenshotDir, `appearance-accent-sweep-${theme}`, screenshots);
          const a = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });
          allFindings.push(...(a?.findings || []));
        }

        const brokenTokens = results.filter((r) => !r.accentToken || !r.primaryToken || !r.ovBlueToken);
        const lowContrastPills = results.filter((r) => r.pillContrast < 4.5);
        const lowContrastSummary = lowContrastPills
          .map((r) => `${r.theme}/${r.preset} ${r.pillContrast}:1 (${r.pillFg} on ${r.pillBg})`)
          .join('; ');
        const assertions = [
          mkAssert('swept all 7 accent presets across Light and Dark (14 samples)', results.length === 14, { selector: '.agy-ap-swatches', detail: { count: results.length } }),
          mkAssert('no broken accent/primary/overview CSS tokens across presets', brokenTokens.length === 0, {
            code: 'accent_token_broken',
            selector: 'html',
            message: brokenTokens.length ? `broken accent tokens: ${brokenTokens.map((r) => `${r.theme}/${r.preset}`).join(', ')}` : 'no broken accent/primary/overview CSS tokens across presets',
            detail: { brokenTokens },
          }),
          mkAssert('all accent preview pills meet WCAG AA 4.5:1 contrast across Light and Dark', lowContrastPills.length === 0, {
            code: 'accent_pill_low_contrast',
            selector: '.agy-ap-preview-pill',
            message: lowContrastPills.length
              ? `accent preview pills below 4.5:1: ${lowContrastSummary}`
              : 'all accent preview pills meet WCAG AA 4.5:1 contrast across Light and Dark',
            detail: { lowContrastPills, results },
          }),
        ];
        return finishScenario({ findings: allFindings }, assertions, screenshots, [], { results });
      }
    ),

    // 31. Settings L3 — Opus Gate & Codex Subviews (Dark)
    makeScenario(
      'desktop-settings-l3-opus-codex-dark',
      'Settings L3 Opus Gate Checkpoints & GPT/Codex Channel Subviews (Dark)',
      { width: 1440, height: 900, colorScheme: 'dark', tags: ['settings', 'l3', 'opus-gate', 'codex', 'dark'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'normal' }, '#agy-maga-settings-trigger');
        await page.click('#agy-maga-settings-trigger');
        await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 5000 });
        await page.click('#agy-maga-settings-drawer [data-ms-nav="models"]');
        await page.waitForSelector('#agy-maga-settings-drawer [data-ms-nav="models-opus-gate"]', { timeoutMs: 5000 });

        await page.click('#agy-maga-settings-drawer [data-ms-nav="models-opus-gate"]');
        await page.waitForSelector('#agy-maga-settings-drawer [data-ms-kind="opus-cp"]', { timeoutMs: 5000 });
        await sleep(160);
        const beforeToggle = await page.eval('document.querySelector("#agy-maga-settings-drawer [data-ms-kind=\\"opus-cp\\"][data-ms-key=\\"plan\\"]")?.getAttribute("aria-checked")');
        await page.click('#agy-maga-settings-drawer [data-ms-kind="opus-cp"][data-ms-key="plan"]');
        await sleep(120);
        const opusInfo = await page.eval(`(() => ({
          checkpointSwitches: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-kind="opus-cp"]').length,
          afterToggle: document.querySelector('#agy-maga-settings-drawer [data-ms-kind="opus-cp"][data-ms-key="plan"]')?.getAttribute('aria-checked'),
          floorSegments: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-seg-key="opusGateMinQuota5hPct"]').length,
          hasSyncBtn: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-action="sync-opus-plugin"]')),
        }))()`);
        await snap(page, screenshotDir, 'settings-l3-opus-gate-dark', screenshots);
        const a1 = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });

        await page.click('#agy-maga-settings-drawer [data-ms-action="back"]');
        await page.waitForSelector('#agy-maga-settings-drawer [data-ms-nav="models-codex"]', { timeoutMs: 5000 });
        await page.click('#agy-maga-settings-drawer [data-ms-nav="models-codex"]');
        await page.waitForSelector('#agy-maga-settings-drawer [data-ms-codex-channel="1"]', { timeoutMs: 5000 });
        await sleep(180);
        await page.click('#agy-maga-settings-drawer [data-ms-codex-mode="api_key"]');
        await sleep(160);
        const codexInfo = await page.eval(`(() => ({
          statusBadge: document.querySelector('#agy-maga-settings-drawer [data-ms-codex-status="1"] .agy-ms-remote-pill')?.textContent?.trim() || '',
          hasBaseUrlInput: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-codex-input="baseUrl"]')),
          hasApiKeyInput: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-codex-input="apiKey"]')),
          effortBtns: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-codex-effort]').length,
          hasSaveBtn: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-action="codex-save-config"]')),
        }))()`);
        await snap(page, screenshotDir, 'settings-l3-codex-dark', screenshots);
        const a2 = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });

        const meta = { beforeToggle, opusInfo, codexInfo };
        const assertions = [
          mkAssert('opus gate L3 renders 4 checkpoints and toggles interactively', opusInfo.checkpointSwitches === 4 && opusInfo.afterToggle !== beforeToggle, { selector: '[data-ms-kind="opus-cp"]', detail: meta }),
          mkAssert('opus gate quota floor controls and plugin sync present', opusInfo.floorSegments >= 4 && opusInfo.hasSyncBtn, { selector: '[data-ms-seg-key="opusGateMinQuota5hPct"]', detail: meta }),
          mkAssert('codex L3 renders status badge and switches cleanly to API Key relay form', Boolean(codexInfo.statusBadge) && codexInfo.hasBaseUrlInput && codexInfo.hasApiKeyInput && codexInfo.effortBtns === 4 && codexInfo.hasSaveBtn, { selector: '[data-ms-codex-channel="1"]', detail: meta }),
        ];
        return finishScenario({ findings: [...(a1?.findings || []), ...(a2?.findings || [])] }, assertions, screenshots, [], meta);
      }
    ),

    // 32. Settings L3 — Auto-Compact & Git Workflow Subviews (Light)
    makeScenario(
      'desktop-settings-l3-autocompact-git-light',
      'Settings L3 Auto-Compact & Git Parallel Workflow Subviews (Light)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['settings', 'l3', 'auto-compact', 'git-workflow', 'light'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal' }, '#agy-maga-settings-trigger');
        await page.click('#agy-maga-settings-trigger');
        await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 5000 });

        await page.click('#agy-maga-settings-drawer [data-ms-nav="stream"]');
        await page.waitForSelector('#agy-maga-settings-drawer [data-ms-nav="stream-auto-compact"]', { timeoutMs: 5000 });
        await page.click('#agy-maga-settings-drawer [data-ms-nav="stream-auto-compact"]');
        await page.waitForSelector('#agy-maga-settings-drawer [data-ms-kind="ac-trigger"]', { timeoutMs: 5000 });
        await sleep(160);
        const acInfo = await page.eval(`(() => ({
          triggerSwitches: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-kind="ac-trigger"]').length,
          modeBtns: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-seg-key="autoCompactMode"]').length,
          tokenCapBtns: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-seg-key="autoCompactHighWaterTokens"]').length,
          hasCompactNow: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-action="trigger-compact-now"]')),
        }))()`);
        await snap(page, screenshotDir, 'settings-l3-autocompact-light', screenshots);
        const a1 = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });

        await page.click('#agy-maga-settings-drawer [data-ms-action="back"]');
        await sleep(120);
        await page.click('#agy-maga-settings-drawer [data-ms-action="back"]');
        await page.waitForSelector('#agy-maga-settings-drawer [data-ms-nav="workspace"]', { timeoutMs: 5000 });
        await page.click('#agy-maga-settings-drawer [data-ms-nav="workspace"]');
        await page.waitForSelector('#agy-maga-settings-drawer [data-ms-nav="workspace-git-workflow"]', { timeoutMs: 5000 });
        await page.click('#agy-maga-settings-drawer [data-ms-nav="workspace-git-workflow"]');
        await page.waitForSelector('#agy-maga-settings-drawer .agy-ms-wf-proj-row', { timeoutMs: 5000 });
        await sleep(180);
        const gitInfo = await page.eval(`(() => ({
          globalSegs: document.querySelectorAll('#agy-maga-settings-drawer [data-ms-seg-kind="wf-global"]').length,
          projectRows: document.querySelectorAll('#agy-maga-settings-drawer .agy-ms-wf-proj-row').length,
          eventRows: document.querySelectorAll('#agy-maga-settings-drawer .agy-ms-wf-event-row').length,
          hasSyncBtn: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-action="sync-git-workflow-plugin"]')),
        }))()`);
        await snap(page, screenshotDir, 'settings-l3-git-workflow-light', screenshots);
        const a2 = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });

        const meta = { acInfo, gitInfo };
        const assertions = [
          mkAssert('auto-compact L3 renders trigger switches, mode segments and token cap controls', acInfo.triggerSwitches === 3 && acInfo.modeBtns === 3 && acInfo.tokenCapBtns >= 5 && acInfo.hasCompactNow, { selector: '[data-ms-kind="ac-trigger"]', detail: meta }),
          mkAssert('git workflow L3 renders global policy, project tiers and recent block events', gitInfo.globalSegs >= 3 && gitInfo.projectRows >= 2 && gitInfo.eventRows >= 1 && gitInfo.hasSyncBtn, { selector: '.agy-ms-wf-proj-row', detail: meta }),
        ];
        return finishScenario({ findings: [...(a1?.findings || []), ...(a2?.findings || [])] }, assertions, screenshots, [], meta);
      }
    ),

    // 33. Settings L3 — Remote Control & Update Banner (Dark)
    makeScenario(
      'desktop-settings-l3-remote-update-dark',
      'Settings Update Banner + Remote Control QR/Tunnel/Device Rows (Dark)',
      { width: 1440, height: 900, colorScheme: 'dark', tags: ['settings', 'remote', 'update', 'dark'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'normal' }, '#agy-maga-settings-trigger');
        await page.click('#agy-maga-settings-trigger');
        await page.waitForSelector('#agy-maga-settings-drawer[data-open="1"]', { timeoutMs: 5000 });
        await page.waitForSelector('#agy-maga-settings-drawer [data-ms-action="update-check"]', { timeoutMs: 5000 });
        await page.click('#agy-maga-settings-drawer [data-ms-action="update-check"]');
        await page.waitForSelector('#agy-maga-settings-drawer .agy-ms-upd-panel', { timeoutMs: 5000 });
        await sleep(180);

        const updInfo = await page.eval(`(() => ({
          hasPanel: Boolean(document.querySelector('#agy-maga-settings-drawer .agy-ms-upd-panel')),
          title: document.querySelector('#agy-maga-settings-drawer .agy-ms-upd-status-title')?.textContent?.trim() || '',
          notesCount: document.querySelectorAll('#agy-maga-settings-drawer .agy-ms-upd-notes li').length,
          hasPrimaryUpdateBtn: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-action="update-arm"]')),
        }))()`);
        await snap(page, screenshotDir, 'settings-update-banner-dark', screenshots);
        const a1 = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });

        await page.click('#agy-maga-settings-drawer [data-ms-nav="remote"]');
        await page.waitForSelector('#agy-maga-settings-drawer .agy-ms-remote-dev-row', { timeoutMs: 5000 });
        await page.click('#agy-maga-settings-drawer [data-ms-remote-transport="cloudflare-access"]');
        await sleep(140);
        await page.click('#agy-maga-settings-drawer [data-ms-remote-action="pair"]');
        await page.waitForSelector('#agy-maga-settings-drawer .agy-ms-remote-qr-box svg', { timeoutMs: 5000 });
        await sleep(180);

        const remoteInfo = await page.eval(`(() => ({
          statusTone: document.querySelector('#agy-maga-settings-drawer .agy-ms-remote-pill')?.getAttribute('data-tone') || '',
          hasTunnelStatus: Boolean(document.querySelector('#agy-maga-settings-drawer [data-ms-remote-tunnel-status]')),
          hasQrSvg: Boolean(document.querySelector('#agy-maga-settings-drawer .agy-ms-remote-qr-box svg')),
          qrCode: document.querySelector('#agy-maga-settings-drawer .agy-ms-remote-qr-code')?.textContent?.trim() || '',
          deviceRows: document.querySelectorAll('#agy-maga-settings-drawer .agy-ms-remote-dev-row').length,
        }))()`);
        await snap(page, screenshotDir, 'settings-l2-remote-dark', screenshots);
        const a2 = await auditPage(page, { scopeSelector: '#agy-maga-settings-drawer' });

        const meta = { updInfo, remoteInfo };
        const assertions = [
          mkAssert('update banner displays release notes and one-click update button', updInfo.hasPanel && updInfo.notesCount >= 2 && updInfo.hasPrimaryUpdateBtn, { selector: '.agy-ms-upd-panel', detail: meta }),
          mkAssert('remote control renders tunnel status, SVG QR pairing, and paired devices', remoteInfo.statusTone === 'ok' && remoteInfo.hasTunnelStatus && remoteInfo.hasQrSvg && Boolean(remoteInfo.qrCode) && remoteInfo.deviceRows >= 2, { selector: '.agy-ms-remote-qr-stage', detail: meta }),
        ];
        return finishScenario({ findings: [...(a1?.findings || []), ...(a2?.findings || [])] }, assertions, screenshots, [], meta);
      }
    ),

    // 34. Native Settings Host Mount (Light)
    makeScenario(
      'desktop-native-settings-view-light',
      'Native Antigravity Settings Embedded Studio Settings Mount (Light)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['settings', 'native-host', 'light'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal', view: 'settings' }, '[data-testid="settings-nav-item-ClaudeUX"]');
        await page.click('[data-testid="settings-nav-item-ClaudeUX"]');
        await page.waitForSelector('#ag-claude-ux-settings-panel #agy-maga-settings-root.is-page', { timeoutMs: 5000 });
        await sleep(200);

        const l1Info = await page.eval(`(() => {
          const panel = document.getElementById('ag-claude-ux-settings-panel');
          const root = panel?.querySelector('#agy-maga-settings-root');
          return {
            navLabel: document.querySelector('#ag-claude-ux-settings-nav button span')?.textContent?.trim() || '',
            isPageMode: Boolean(root && root.classList.contains('is-page')),
            hasDrawerCloseBtn: Boolean(root?.querySelector('.agy-ms-close')),
            drawerOpen: Boolean(document.querySelector('#agy-maga-settings-drawer[data-open="1"]')),
            catCount: root ? root.querySelectorAll('.agy-ms-cat').length : 0,
          };
        })()`);
        await snap(page, screenshotDir, 'native-settings-view-light', screenshots);
        const a1 = await auditPage(page, { scopeSelector: '.host-settings-dialog' });

        await page.click('#ag-claude-ux-settings-panel [data-ms-nav="appearance"]');
        await page.waitForSelector('#ag-claude-ux-settings-panel [data-ms-nav="appearance-studio"]', { timeoutMs: 4000 });
        await page.click('#ag-claude-ux-settings-panel [data-ms-nav="appearance-studio"]');
        await page.waitForSelector('#ag-claude-ux-settings-panel .agy-ap-preview', { timeoutMs: 4000 });
        await sleep(160);
        const hasEmbeddedAppearance = await page.eval('Boolean(document.querySelector("#ag-claude-ux-settings-panel .agy-ap-preview"))');
        const a2 = await auditPage(page, { scopeSelector: '.host-settings-dialog' });

        const meta = { ...l1Info, hasEmbeddedAppearance };
        const assertions = [
          mkAssert('native settings nav item mounted and relabeled to AGY Studio', l1Info.navLabel === 'AGY Studio', { selector: '#ag-claude-ux-settings-nav', detail: meta }),
          mkAssert('embedded settings renders in is-page mode without drawer chrome collision', l1Info.isPageMode && !l1Info.hasDrawerCloseBtn && !l1Info.drawerOpen && l1Info.catCount === 5, { selector: '#ag-claude-ux-settings-panel #agy-maga-settings-root', detail: meta }),
          mkAssert('drill-down inside native embedded settings works cleanly', hasEmbeddedAppearance, { selector: '#ag-claude-ux-settings-panel .agy-ap-preview', detail: meta }),
        ];
        return finishScenario({ findings: [...(a1?.findings || []), ...(a2?.findings || [])] }, assertions, screenshots, [], meta);
      }
    ),

    // 35. Expanded Lineage Charter Card & Compaction Anchor Badge
    makeScenario(
      'desktop-anchors-pill-and-charter-expanded',
      'Expanded Lineage Charter Card (Vetoes, Dead-Ends, Quant Anchors, Pitfall Radar) & Generation Badge',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['anchors', 'charter', 'lineage', 'pitfall-radar'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'stress' }, '#agy-handoff-lineage-bar .agy-hlb-expand');
        await page.click('#agy-handoff-lineage-bar .agy-hlb-expand');
        await page.waitForSelector('#agy-handoff-lineage-bar .agy-hlb-drawer:not([hidden])', { timeoutMs: 5000 });
        await page.waitForSelector('#agy-handoff-lineage-bar .agy-hlb-sec-anchors:not([hidden])', { timeoutMs: 5000 });
        await sleep(220);

        const info = await page.eval(`(() => {
          const bar = document.getElementById('agy-handoff-lineage-bar');
          const drawer = bar?.querySelector('.agy-hlb-drawer');
          return {
            expandedAttr: bar?.getAttribute('data-expanded') || '',
            drawerVisible: Boolean(drawer && !drawer.hidden),
            drawerOverflowX: drawer ? drawer.scrollWidth > drawer.clientWidth + 2 : false,
            hasReceiptSec: Boolean(bar?.querySelector('.agy-hlb-sec-receipt:not([hidden])')),
            hasAnchorsSec: Boolean(bar?.querySelector('.agy-hlb-sec-anchors:not([hidden])')),
            vetoBadges: bar ? bar.querySelectorAll('.agy-hlb-sec-anchors .agy-hlb-kind-badge--veto').length : 0,
            deadBadges: bar ? bar.querySelectorAll('.agy-hlb-sec-anchors .agy-hlb-kind-badge--dead').length : 0,
            quantBadges: bar ? bar.querySelectorAll('.agy-hlb-sec-anchors .agy-hlb-kind-badge--quant').length : 0,
            hasPitfallsSec: Boolean(bar?.querySelector('.agy-hlb-sec-pitfalls:not([hidden])')),
            escortBtns: bar ? bar.querySelectorAll('.agy-hlb-sec-pitfalls .agy-hlb-radar-btn').length : 0,
            hasHopsSec: Boolean(bar?.querySelector('.agy-hlb-sec-hops:not([hidden])')),
            genBadgeText: document.querySelector('#ag-claude-ctx-ring .agy-ctx-gen-badge')?.textContent?.trim() || '',
            legacyAnchorsPillRemoved: !document.getElementById('agy-anchors-pill'),
          };
        })()`);
        await snap(page, screenshotDir, 'anchors-charter-expanded', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#agy-handoff-lineage-bar' });
        const assertions = [
          mkAssert('charter drawer expanded with zero horizontal overflow', info.expandedAttr === '1' && info.drawerVisible && !info.drawerOverflowX, { selector: '#agy-handoff-lineage-bar .agy-hlb-drawer', detail: info }),
          mkAssert('veto, dead-end, and quant anchor hard facts all rendered', info.hasReceiptSec && info.hasAnchorsSec && info.vetoBadges >= 1 && info.deadBadges >= 1 && info.quantBadges >= 1, { selector: '.agy-hlb-sec-anchors', detail: info }),
          mkAssert('pitfall radar section with escort buttons and lineage hops rendered', info.hasPitfallsSec && info.escortBtns >= 2 && info.hasHopsSec, { selector: '.agy-hlb-sec-pitfalls', detail: info }),
          mkAssert('compaction generation badge shown on context ring and legacy pill retired', /^G\d+/.test(info.genBadgeText) && info.legacyAnchorsPillRemoved, { selector: '#ag-claude-ctx-ring .agy-ctx-gen-badge', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 36. Opus Gate & Auto-Compact Dock Pills & Popover (Light & Dark)
    makeScenario(
      'desktop-opus-gate-and-autocompact-pills',
      'Opus Gate & Auto-Compact Signals in Unified Autonomy Capsule & Menu (Light & Dark)',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['opus-gate', 'auto-compact', 'autonomy', 'popover'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        const allFindings = [];

        // Light: pending Opus Gate review + armed Auto-Compact
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal', opusGate: 'pending', autoCompact: 'armed' }, '#agy-autonomy-pill[data-state="review"]');
        await page.click('#agy-autonomy-pill .agy-auto-main');
        await page.waitForSelector('#agy-autonomy-menu[data-open="true"]', { timeoutMs: 4000 });
        await sleep(160);
        const lightInfo = await page.eval(`(() => {
          const pill = document.getElementById('agy-autonomy-pill');
          const menu = document.getElementById('agy-autonomy-menu');
          const mr = menu ? menu.getBoundingClientRect() : null;
          return {
            pillState: pill?.getAttribute('data-state') || '',
            badge: pill?.querySelector('.agy-auto-badge')?.textContent?.trim() || '',
            hasReviewCard: Boolean(menu?.querySelector('.agy-am-card.is-review')),
            hasCompactCard: Boolean(menu?.querySelector('.agy-am-card.is-compact')),
            inViewport: Boolean(mr && mr.left >= 0 && mr.right <= window.innerWidth && mr.top >= 0 && mr.bottom <= window.innerHeight),
          };
        })()`);
        await snap(page, screenshotDir, 'opus-gate-autocompact-light', screenshots);
        const aLight = await auditPage(page, { scopeSelector: '#agy-autonomy-menu' });
        allFindings.push(...(aLight?.findings || []));

        // Dark: manual Opus Gate + armed Auto-Compact
        await page.emulateMedia({ colorScheme: 'dark' });
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'normal', opusGate: 'manual', autoCompact: 'armed' }, '#agy-autonomy-pill[data-state="compact"]');
        await page.click('#agy-autonomy-pill .agy-auto-main');
        await page.waitForSelector('#agy-autonomy-menu[data-open="true"]', { timeoutMs: 4000 });
        await sleep(160);
        const darkInfo = await page.eval(`(() => {
          const pill = document.getElementById('agy-autonomy-pill');
          const menu = document.getElementById('agy-autonomy-menu');
          const mr = menu ? menu.getBoundingClientRect() : null;
          return {
            pillState: pill?.getAttribute('data-state') || '',
            hasCompactCard: Boolean(menu?.querySelector('.agy-am-card.is-compact')),
            hasManualReviewBtn: Boolean(menu?.querySelector('[data-agy-auto-action="manual-review"]:not([hidden])')),
            inViewport: Boolean(mr && mr.left >= 0 && mr.right <= window.innerWidth && mr.top >= 0 && mr.bottom <= window.innerHeight),
          };
        })()`);
        await snap(page, screenshotDir, 'opus-gate-autocompact-dark', screenshots);
        const aDark = await auditPage(page, { scopeSelector: '#agy-autonomy-menu' });
        allFindings.push(...(aDark?.findings || []));

        const meta = { lightInfo, darkInfo };
        const assertions = [
          mkAssert('light mode surfaces pending Opus Gate pill + Review and Compact action cards inside viewport', lightInfo.pillState === 'review' && lightInfo.hasReviewCard && lightInfo.hasCompactCard && lightInfo.inViewport, { selector: '#agy-autonomy-menu', detail: meta }),
          mkAssert('dark mode surfaces armed Auto-Compact card and manual Review trigger inside viewport', darkInfo.hasCompactCard && darkInfo.hasManualReviewBtn && darkInfo.inViewport, { selector: '#agy-autonomy-menu', detail: meta }),
        ];
        return finishScenario({ findings: allFindings }, assertions, screenshots, [], meta);
      }
    ),

    // 37. Quota Popover — Light & Dark
    makeScenario(
      'desktop-quota-popover-light-dark',
      'Footer Context Ring Quota Popover: Multi-Model Tabs, Bars & Reset Timers (Light & Dark)',
      { width: 1280, height: 800, colorScheme: 'light', tags: ['quota', 'popover', 'light', 'dark'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        const allFindings = [];
        const snapResults = {};

        for (const [theme, profile] of [['light', 'normal'], ['dark', 'stress']]) {
          await page.emulateMedia({ colorScheme: theme });
          await openHarness(page, baseUrl, { platform: 'darwin', theme, lang: 'zh', profile }, '#ag-claude-ctx-ring');
          await page.click('#ag-claude-ctx-ring');
          await page.waitForSelector('#ag-claude-quota-popover[data-open="true"]', { timeoutMs: 5000 });
          await sleep(160);

          // Click Claude tab to verify multi-model switching
          await page.click('#ag-claude-quota-popover [data-ag-quota-tab="1"]').catch(() => {});
          await sleep(100);
          const info = await page.eval(`(() => {
            const pop = document.getElementById('ag-claude-quota-popover');
            const pr = pop ? pop.getBoundingClientRect() : null;
            return {
              isOpen: pop?.getAttribute('data-open') === 'true',
              tabCount: pop ? pop.querySelectorAll('.ag-qp-tab').length : 0,
              activeTab: pop?.querySelector('.ag-qp-tab[data-active="true"]')?.textContent?.trim() || '',
              barCount: pop ? pop.querySelectorAll('.ag-qp-fill').length : 0,
              resetTexts: pop ? Array.from(pop.querySelectorAll('.ag-qp-reset')).map((e) => e.textContent.trim()).filter(Boolean) : [],
              hasCompactBtn: Boolean(pop?.querySelector('[data-ag-qp-compact]')),
              inViewport: Boolean(pr && pr.left >= 0 && pr.right <= window.innerWidth && pr.top >= 0 && pr.bottom <= window.innerHeight),
            };
          })()`);
          snapResults[theme] = info;
          await snap(page, screenshotDir, `quota-popover-${theme}`, screenshots);
          const a = await auditPage(page, { scopeSelector: '#ag-claude-quota-popover' });
          allFindings.push(...(a?.findings || []));
        }

        const assertions = [
          mkAssert('light quota popover opens with 3 model tabs, bars, reset timers inside viewport', snapResults.light.isOpen && snapResults.light.tabCount >= 3 && snapResults.light.barCount >= 3 && snapResults.light.resetTexts.length >= 2 && snapResults.light.inViewport, { selector: '#ag-claude-quota-popover', detail: snapResults }),
          mkAssert('dark stress quota popover opens cleanly inside viewport', snapResults.dark.isOpen && snapResults.dark.tabCount >= 3 && snapResults.dark.barCount >= 3 && snapResults.dark.hasCompactBtn && snapResults.dark.inViewport, { selector: '#ag-claude-quota-popover', detail: snapResults }),
        ];
        return finishScenario({ findings: allFindings }, assertions, screenshots, [], snapResults);
      }
    ),

    // 38. Capsule Picker Shadow DOM Popup
    makeScenario(
      'desktop-capsule-picker-popup',
      'Shadow DOM Model/Effort Capsule Picker Popup: Open, Keyboard Nav & Viewport Clamping',
      { width: 1280, height: 800, colorScheme: 'dark', tags: ['capsule-picker', 'shadow-dom', 'keyboard'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(page, baseUrl, { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'normal' }, '#agy-capsule-picker-host');
        await page.waitForFn(
          'Boolean(document.getElementById("agy-capsule-picker-host")?.shadowRoot?.querySelector("button.dk-pill[data-el=\\"modelPicker\\"]"))',
          { timeoutMs: 8000 }
        );
        await sleep(160);

        await page.eval(`(() => {
          const btn = document.getElementById('agy-capsule-picker-host')?.shadowRoot?.querySelector('button.dk-pill[data-el="modelPicker"]');
          if (btn) btn.click();
        })()`);
        await page.waitForFn(
          'Boolean(document.getElementById("agy-capsule-picker-host")?.shadowRoot?.querySelector(".dk-model-options:popover-open"))',
          { timeoutMs: 5000 }
        );
        await sleep(180);

        // Keyboard focus & ArrowDown navigation inside shadow popover
        await page.eval(`(() => {
          const sr = document.getElementById('agy-capsule-picker-host')?.shadowRoot;
          const firstRow = sr?.querySelector('.dk-model-options .dk-model-row');
          if (firstRow) firstRow.focus();
        })()`);
        await page.pressKey('ArrowDown');
        await sleep(120);

        const openInfo = await page.eval(`(() => {
          const sr = document.getElementById('agy-capsule-picker-host')?.shadowRoot;
          const panel = sr?.querySelector('.dk-model-options');
          const rows = sr ? Array.from(sr.querySelectorAll('.dk-model-options .dk-model-row')) : [];
          const active = sr?.activeElement;
          const pr = panel ? panel.getBoundingClientRect() : null;
          return {
            isOpen: Boolean(panel?.matches?.(':popover-open')),
            rowCount: rows.length,
            focusedRowText: active?.textContent?.trim() || '',
            focusedIdx: active ? rows.indexOf(active) : -1,
            hasEffortBar: Boolean(sr?.querySelector('.agy-effort')),
            inViewport: Boolean(pr && pr.width > 120 && pr.height > 60 && pr.left >= 0 && pr.right <= window.innerWidth && pr.top >= 0 && pr.bottom <= window.innerHeight),
            rect: pr ? { left: Math.round(pr.left), top: Math.round(pr.top), width: Math.round(pr.width), height: Math.round(pr.height) } : null,
          };
        })()`);
        await snap(page, screenshotDir, 'capsule-picker-popup', screenshots);
        const audit = await auditPage(page);

        await page.pressKey('Escape');
        await sleep(140);
        const closedAfterEsc = await page.eval(
          '!document.getElementById("agy-capsule-picker-host")?.shadowRoot?.querySelector(".dk-model-options:popover-open")'
        );

        const assertions = [
          mkAssert('shadow DOM capsule picker popup opened with 4+ model families', openInfo.isOpen && openInfo.rowCount >= 4, { selector: '#agy-capsule-picker-host', detail: openInfo }),
          mkAssert('keyboard ArrowDown moves focus across model rows', openInfo.focusedIdx >= 1, { selector: '.dk-model-row', detail: openInfo }),
          mkAssert('capsule picker popup clamped within viewport bounds', openInfo.inViewport, { selector: '.dk-model-options', detail: openInfo }),
          mkAssert('Escape closes capsule picker cleanly', closedAfterEsc, { selector: '.dk-model-options' }),
        ];
        return finishScenario(audit, assertions, screenshots, [], { ...openInfo, closedAfterEsc });
      }
    ),

    // 39. Resume Banner & Verify-Land Signal
    makeScenario(
      'desktop-resume-banner-and-verify-land',
      'Interrupted Task Resume Signal & Worktree Verify-Land Signal Cards + Topbar Hit Areas',
      { width: 1440, height: 900, colorScheme: 'light', tags: ['resume', 'verify-land', 'autonomy', 'topbar'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(
          page,
          baseUrl,
          { platform: 'darwin', theme: 'light', lang: 'zh', profile: 'normal', resumeBanner: '1', verifyLand: '1' },
          '#agy-autonomy-pill[data-state="resume"] .agy-auto-badge:not([hidden])'
        );
        await page.waitForSelector('#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]', { timeoutMs: 5000 });
        await page.click('#agy-autonomy-pill .agy-auto-main');
        await page.waitForSelector('#agy-autonomy-menu[data-open="true"]', { timeoutMs: 5000 });
        await sleep(180);

        const info = await page.eval(`(() => {
          const pill = document.getElementById('agy-autonomy-pill');
          const menu = document.getElementById('agy-autonomy-menu');
          const resumeBtn = menu?.querySelector('[data-agy-auto-action="resume"]');
          const landBtn = menu?.querySelector('[data-agy-auto-action="open-verify-land"]');
          const topbarWtBtn = document.querySelector('#agy-conv-project-bar [data-ag-cpb-act="open-wt-menu"]');
          const rectOf = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { w: Math.round(r.width), h: Math.round(r.height) };
          };
          return {
            pillState: pill?.getAttribute('data-state') || '',
            pillBadge: pill?.querySelector('.agy-auto-badge')?.textContent?.trim() || '',
            hasResumeCard: Boolean(resumeBtn),
            hasVerifyLandCard: Boolean(landBtn),
            resumeBtnRect: rectOf(resumeBtn),
            landBtnRect: rectOf(landBtn),
            topbarWtRect: rectOf(topbarWtBtn),
          };
        })()`);
        await snap(page, screenshotDir, 'resume-banner-and-verify-land', screenshots);
        const audit = await auditPage(page, { scopeSelector: '#agy-autonomy-menu' });
        const assertions = [
          mkAssert('autonomy pill enters resume priority state with stacked badge', info.pillState === 'resume' && info.pillBadge.startsWith('+'), { selector: '#agy-autonomy-pill', detail: info }),
          mkAssert('autonomy menu renders both Resume and Verify & Land action cards', info.hasResumeCard && info.hasVerifyLandCard, { selector: '#agy-autonomy-menu', detail: info }),
          mkAssert('action buttons and topbar worktree button have healthy hit areas', Boolean(info.resumeBtnRect && info.resumeBtnRect.w >= 44 && info.resumeBtnRect.h >= 24 && info.landBtnRect && info.landBtnRect.w >= 44 && info.landBtnRect.h >= 24 && info.topbarWtRect && info.topbarWtRect.h >= 20), { selector: '#agy-autonomy-menu .agy-am-btn', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),

    // 40. Narrow Split Lineage Bar + Radar + Composer Footer (900x700 Dark Stress)
    makeScenario(
      'desktop-narrow-split-lineage-composer',
      'Narrow Split Pane (900x700): Lineage Bar Clipping, Radar Text Width & Send Button Wrapping Guard',
      { width: 900, height: 700, colorScheme: 'dark', tags: ['narrow-split', 'lineage', 'radar', 'composer', 'stress'] },
      async ({ page, auditPage, screenshotDir }) => {
        const screenshots = [];
        await openHarness(
          page,
          baseUrl,
          { platform: 'darwin', theme: 'dark', lang: 'zh', profile: 'stress', subagents: '1', overview: '1', narrowSplit: '1' },
          '#agy-handoff-lineage-bar .agy-hlb-radar-bar'
        );
        await page.waitForSelector('#agy-conv-project-bar', { timeoutMs: 5000 }).catch(() => {});
        await sleep(220);

        const info = await page.eval(`(() => {
          const bar = document.getElementById('agy-handoff-lineage-bar');
          const barRect = bar && !bar.hidden ? bar.getBoundingClientRect() : null;
          const clippedButtons = [];
          if (bar && barRect) {
            for (const btn of bar.querySelectorAll('button')) {
              if (btn.hidden || getComputedStyle(btn).display === 'none') continue;
              const r = btn.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) continue;
              if (r.right > barRect.right + 1) {
                clippedButtons.push({
                  cls: btn.className,
                  text: btn.textContent.trim(),
                  btnRight: Math.round(r.right * 10) / 10,
                  barRight: Math.round(barRect.right * 10) / 10,
                });
              }
            }
          }
          const radarBar = bar?.querySelector('.agy-hlb-radar-bar');
          const radarText = bar?.querySelector('.agy-hlb-radar-text');
          const radarRect = radarText && radarBar && !radarBar.hidden ? radarText.getBoundingClientRect() : null;
          const sendBtn = document.querySelector('#antigravity\\\\.agentSidePanelInputBox button[data-testid="input-send-button"]');
          const sendRect = sendBtn ? sendBtn.getBoundingClientRect() : null;
          const mainBody = document.querySelector('[data-main-content-body]');
          const mainRect = mainBody ? mainBody.getBoundingClientRect() : null;
          return {
            mainColW: mainRect ? Math.round(mainRect.width) : 0,
            hasConvBar: Boolean(document.getElementById('agy-conv-project-bar')),
            hasLineageBar: Boolean(barRect && barRect.width > 0),
            hasRadarBar: Boolean(radarBar && !radarBar.hidden),
            radarTextWidth: radarRect ? Math.round(radarRect.width * 10) / 10 : 0,
            clippedButtons,
            sendBtnText: sendBtn?.textContent?.trim() || '',
            sendBtnHeight: sendRect ? Math.round(sendRect.height * 10) / 10 : 0,
            sendBtnScrollHeight: sendBtn ? Math.round(sendBtn.scrollHeight * 10) / 10 : 0,
            sendBtnWidth: sendRect ? Math.round(sendRect.width * 10) / 10 : 0,
          };
        })()`);
        await snap(page, screenshotDir, 'narrow-split-lineage-composer', screenshots);
        const audit = await auditPage(page, { scopeSelector: '[data-main-content-body]' });
        const assertions = [
          mkAssert('narrow split main column, project bar, lineage bar, and radar bar mounted', info.hasLineageBar && info.hasRadarBar && info.hasConvBar && info.mainColW > 0 && info.mainColW <= 340, { selector: '#agy-handoff-lineage-bar', detail: info }),
          mkAssert('no buttons clipped past #agy-handoff-lineage-bar right edge', info.clippedButtons.length === 0, { code: 'lineage_button_clipped_right', selector: '#agy-handoff-lineage-bar button', detail: info }),
          mkAssert('radar text not crushed <= 28px wide', info.radarTextWidth > 28, { code: 'radar_text_crushed', selector: '#agy-handoff-lineage-bar .agy-hlb-radar-text', detail: info }),
          mkAssert('"发送" button does not wrap vertically', info.sendBtnHeight > 0 && info.sendBtnHeight <= 34 && info.sendBtnScrollHeight <= info.sendBtnHeight + 2, { code: 'send_button_vertical_wrap', selector: 'button[data-testid="input-send-button"]', detail: info }),
        ];
        return finishScenario(audit, assertions, screenshots, [], info);
      }
    ),
  ];
}
