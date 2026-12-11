/**
 * 12 Independent Real-Chrome UI E2E Scenarios for AGY Studio VitePress Docs Site
 * (`scripts/ui-e2e/docs-scenarios.mjs`).
 * Covers EN/ZH home pages (light/dark, desktop/mobile), Getting Started guides,
 * Desktop Cockpit overview, Remote Control EN/ZH, Workflows Verify & Land,
 * Reference CLI/Prefs wide tables, mobile nav drawer, and Local Search modal.
 */
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '');
}

function buildDocsUrl(baseUrl, routePath) {
  const root = normalizeBaseUrl(baseUrl);
  const rel = String(routePath || '/');
  return rel.startsWith('/') ? `${root}${rel}` : `${root}/${rel}`;
}

function mapAuditFindings(auditRes, tag = '') {
  const list = Array.isArray(auditRes?.findings)
    ? auditRes.findings
    : Array.isArray(auditRes?.issues)
      ? auditRes.issues
      : [];
  return list.map((it) => ({
    severity: it?.severity || 'warning',
    code: it?.code || it?.check || 'audit_issue',
    selector: it?.selector || '',
    message: tag ? `[${tag}] ${it?.message || ''}` : String(it?.message || ''),
    detail: it?.detail || it?.details || null,
  }));
}

async function snapPng(page, screenshotDir, name, screenshots) {
  const filePath = path.join(screenshotDir, `${name}.png`);
  await page.screenshot(filePath);
  screenshots.push(filePath);
  return filePath;
}

/**
 * Waits until VitePress hydration finishes, webfonts settle, and visible images complete loading.
 */
async function waitForDocsSettled(page, waitSelector = '#app .Layout') {
  await page.waitForFn(
    (sel) => {
      if (document.readyState !== 'complete') return false;
      const app = document.getElementById('app');
      if (!app || !document.querySelector(sel)) return false;
      // VitePress attaches __vue_app__ onto #app once hydration completes.
      if (!app.__vue_app__ && !document.querySelector('.VPNavBar')) return false;
      const imgs = Array.from(document.querySelectorAll('img')).filter((img) => {
        const cs = getComputedStyle(img);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        if (img.loading === 'lazy') return false;
        return true;
      });
      return imgs.every((img) => img.complete);
    },
    { timeoutMs: 12_000, args: [waitSelector] }
  );

  await page.evalFn(async () => {
    // Trigger decode on any eager/visible images so naturalWidth is guaranteed settled.
    const imgs = Array.from(document.querySelectorAll('img')).filter((img) => {
      const cs = getComputedStyle(img);
      return cs.display !== 'none' && cs.visibility !== 'hidden';
    });
    await Promise.allSettled(
      imgs.map(async (img) => {
        if (!img.complete) {
          await new Promise((resolve) => {
            const done = () => resolve();
            img.addEventListener('load', done, { once: true });
            img.addEventListener('error', done, { once: true });
            setTimeout(done, 2500);
          });
        }
        if (typeof img.decode === 'function' && img.naturalWidth > 0) {
          try {
            await img.decode();
          } catch {}
        }
      })
    );
    if (document.fonts && document.fonts.ready) {
      try {
        await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2000))]);
      } catch {}
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });

  await sleep(160);
}

/**
 * Opens a VitePress docs route and enforces the desired theme ('light' | 'dark').
 * Remember `docs-site/.vitepress/config.mjs` sets `appearance: 'dark'`, so initial load
 * starts in dark mode unless `vitepress-theme-appearance` is switched.
 */
async function openDocsPage(page, baseUrl, routePath, { theme = 'dark', waitSelector = '#app .Layout', exerciseToggle = false } = {}) {
  const url = buildDocsUrl(baseUrl, routePath);
  const wantDark = theme === 'dark';

  await page.goto(url, { waitAfterLoadMs: 150 });
  await waitForDocsSettled(page, waitSelector);

  const checkDark = () => page.evalFn(() => document.documentElement.classList.contains('dark'));
  const hasVisibleSwitch = () =>
    page.evalFn(() => {
      const btn = document.querySelector('.VPNavBar .VPSwitchAppearance');
      if (!btn) return false;
      const cs = getComputedStyle(btn);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });

  let isDark = await checkDark();

  if (exerciseToggle && (await hasVisibleSwitch())) {
    // Exercise the real VitePress appearance switch through a full round-trip if already in target theme.
    if (isDark === wantDark) {
      await page.click('.VPNavBar .VPSwitchAppearance');
      await page.waitForFn((expected) => document.documentElement.classList.contains('dark') === expected, {
        timeoutMs: 3000,
        args: [!wantDark],
      });
      await sleep(120);
      isDark = await checkDark();
    }
  }

  if (isDark !== wantDark) {
    if (await hasVisibleSwitch()) {
      await page.click('.VPNavBar .VPSwitchAppearance');
      await page.waitForFn((expected) => document.documentElement.classList.contains('dark') === expected, {
        timeoutMs: 3000,
        args: [wantDark],
      });
      await sleep(160);
      isDark = await checkDark();
    }

    if (isDark !== wantDark) {
      // Mobile viewports hide the desktop navbar switch inside the nav drawer; persist VitePress key & reload.
      await page.evalFn((mode) => {
        try {
          localStorage.setItem('vitepress-theme-appearance', mode);
        } catch {}
      }, wantDark ? 'dark' : 'light');
      await page.goto(url, { waitAfterLoadMs: 150 });
      await waitForDocsSettled(page, waitSelector);
      isDark = await checkDark();
    }
  }

  return { url, isDark };
}

/**
 * Inspects core VitePress page health: images, heading anchors, code blocks, tables, and overflow.
 */
async function inspectDocsPage(page) {
  return page.evalFn(() => {
    const html = document.documentElement;
    const imgs = Array.from(document.querySelectorAll('img')).filter((img) => {
      const cs = getComputedStyle(img);
      return cs.display !== 'none' && cs.visibility !== 'hidden';
    });
    const brokenImgs = imgs
      .filter((img) => !img.complete || img.naturalWidth === 0)
      .map((img) => img.getAttribute('src') || img.currentSrc || '<img without src>');

    const docRoot = document.querySelector('.vp-doc');
    const headingAnchors = docRoot ? Array.from(docRoot.querySelectorAll('a.header-anchor')) : [];
    const missingHeadingTargets = headingAnchors
      .map((a) => String(a.getAttribute('href') || ''))
      .filter((href) => href.startsWith('#') && href.length > 1)
      .filter((href) => {
        try {
          const id = decodeURIComponent(href.slice(1));
          return !document.getElementById(id);
        } catch {
          return true;
        }
      });

    const codeBlocks = Array.from(document.querySelectorAll('div[class*="language-"]'));
    const copyButtons = codeBlocks.filter((b) => Boolean(b.querySelector('button.copy'))).length;
    const leakingCodeBlocks = codeBlocks
      .filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.right > window.innerWidth + 2;
      })
      .map((b) => b.className);

    const tables = docRoot ? Array.from(docRoot.querySelectorAll('table')) : [];
    const leakingTables = tables
      .filter((t) => {
        const r = t.getBoundingClientRect();
        const cs = getComputedStyle(t);
        const overflowContained = cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cs.display === 'block';
        if (overflowContained && r.right <= window.innerWidth + 2) return false;
        return r.width > 0 && r.right > window.innerWidth + 2;
      })
      .map((t, idx) => `table[${idx}]: right=${Math.round(t.getBoundingClientRect().right)} > ${window.innerWidth}`);

    const navLinks = Array.from(document.querySelectorAll('.VPNavBar a[href], .VPNavBarMenu a[href]'));
    const featureCards = Array.from(document.querySelectorAll('.VPFeatures .VPFeature'));
    const tourCards = Array.from(document.querySelectorAll('.agy-tour-card'));

    return {
      lang: html.getAttribute('lang') || '',
      isDark: html.classList.contains('dark'),
      title: document.title || '',
      innerWidth: window.innerWidth,
      scrollWidth: Math.max(html.scrollWidth, document.body ? document.body.scrollWidth : 0),
      hasNavBar: Boolean(document.querySelector('.VPNavBar')),
      hasHero: Boolean(document.querySelector('.VPHero')),
      hasSidebar: Boolean(document.querySelector('.VPSidebar')),
      hasDoc: Boolean(docRoot),
      navLinkCount: navLinks.length,
      featureCardCount: featureCards.length,
      tourCardCount: tourCards.length,
      imgCount: imgs.length,
      brokenImgCount: brokenImgs.length,
      brokenImgs,
      headingAnchorCount: headingAnchors.length,
      missingHeadingTargets,
      codeBlockCount: codeBlocks.length,
      copyButtonCount: copyButtons,
      leakingCodeBlocks,
      tableCount: tables.length,
      leakingTables,
      h1Text: String(document.querySelector('h1')?.textContent || '').trim(),
      bodyTextSample: String(document.body?.innerText || '').trim().slice(0, 180),
    };
  });
}

function makeScenario(config, runImpl) {
  return {
    surface: 'docs',
    ...config,
    async run({ page, auditPage, screenshotDir }) {
      const findings = [];
      const assertions = [];
      const screenshots = [];
      const meta = {};

      const check = (ok, name, { code = 'assertion_failed', selector = '', message = '', detail = null } = {}) => {
        assertions.push({ ok: Boolean(ok), name, code, selector, message: message || name, detail });
      };

      const audit = async (tag, opts = {}) => {
        const extraIgnore = Array.isArray(opts.ignoreSelectors) ? opts.ignoreSelectors : [];
        const res = await auditPage(page, {
          colorScheme: config.colorScheme || 'dark',
          checkTapTargets: Boolean(config.viewport?.mobile),
          minTapTargetPx: 32,
          checkBrokenMedia: true,
          checkBrokenAnchors: true,
          checkUnlabelledControls: true,
          checkContrast: true,
          strictContrast: true,
          ...opts,
          ignoreSelectors: ['.visually-hidden', ...extraIgnore],
        });
        findings.push(...mapAuditFindings(res, tag));
        return res;
      };

      const capture = (name) => snapPng(page, screenshotDir, name, screenshots);

      await runImpl({ page, audit, check, capture, findings, assertions, screenshots, meta });
      const hasError = findings.some((f) => f?.severity === 'error') || assertions.some((a) => !a.ok);
      return { ok: !hasError, findings, assertions, screenshots, meta };
    },
  };
}

export function getDocsScenarios(baseUrl) {
  return [
    // 1. EN Home — Desktop Light (1440x900)
    makeScenario(
      {
        id: 'docs-en-home-desktop-light',
        title: 'Docs EN Home Desktop Light (1440x900)',
        viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false },
        colorScheme: 'light',
        tags: ['docs', 'en', 'home', 'desktop', 'light'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/', { theme: 'light', waitSelector: '.VPHero' });
        const info = await inspectDocsPage(page);
        Object.assign(meta, info);
        await capture('docs-en-home-desktop-light');
        await audit('en-home-desktop-light');

        check(!info.isDark, 'light_theme_active', { selector: 'html', message: 'Expected light mode (no html.dark)', detail: info });
        check(info.lang.toLowerCase().startsWith('en'), 'en_locale_lang', { selector: 'html', detail: info });
        check(info.hasNavBar && info.navLinkCount >= 5, 'navbar_links_rendered', { selector: '.VPNavBar', detail: info });
        check(info.hasHero, 'hero_rendered', { selector: '.VPHero', detail: info });
        check(info.featureCardCount >= 4, 'feature_cards_rendered', { selector: '.VPFeatures .VPFeature', detail: info });
        check(info.tourCardCount >= 3, 'tour_cards_rendered', { selector: '.agy-tour-card', detail: info });
        check(info.imgCount >= 6 && info.brokenImgCount === 0, 'all_home_images_loaded', {
          code: 'broken_media',
          selector: 'img',
          message: `Broken images: ${info.brokenImgs.join(', ')}`,
          detail: info,
        });
        check(info.scrollWidth <= info.innerWidth + 2, 'no_horizontal_overflow', {
          code: 'horizontal_page_overflow',
          selector: 'html',
          detail: info,
        });
      }
    ),

    // 2. EN Home — Desktop Dark (1440x900, toggle .VPSwitchAppearance)
    makeScenario(
      {
        id: 'docs-en-home-desktop-dark',
        title: 'Docs EN Home Desktop Dark & Appearance Toggle (1440x900)',
        viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false },
        colorScheme: 'dark',
        tags: ['docs', 'en', 'home', 'desktop', 'dark', 'theme-toggle'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/', { theme: 'dark', waitSelector: '.VPHero', exerciseToggle: true });
        const info = await inspectDocsPage(page);
        Object.assign(meta, info);
        await capture('docs-en-home-desktop-dark');
        await audit('en-home-desktop-dark');

        check(info.isDark, 'dark_theme_active', { selector: 'html', message: 'Expected html.dark after toggle', detail: info });
        check(info.hasHero, 'hero_rendered_dark', { selector: '.VPHero', detail: info });
        check(info.featureCardCount >= 4, 'feature_cards_rendered_dark', { selector: '.VPFeatures .VPFeature', detail: info });
        check(info.imgCount >= 6 && info.brokenImgCount === 0, 'all_home_dark_images_loaded', {
          code: 'broken_media',
          selector: 'img',
          message: `Broken images: ${info.brokenImgs.join(', ')}`,
          detail: info,
        });
        check(info.scrollWidth <= info.innerWidth + 2, 'no_horizontal_overflow', {
          code: 'horizontal_page_overflow',
          selector: 'html',
          detail: info,
        });
      }
    ),

    // 3. ZH Home — Desktop Light (1440x900)
    makeScenario(
      {
        id: 'docs-zh-home-desktop-light',
        title: 'Docs ZH Home Desktop Light (1440x900)',
        viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false },
        colorScheme: 'light',
        tags: ['docs', 'zh', 'home', 'desktop', 'light'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/zh/', { theme: 'light', waitSelector: '.VPHero' });
        const info = await inspectDocsPage(page);
        const hasCjk = /[\u4e00-\u9fff]/.test(info.bodyTextSample);
        Object.assign(meta, { ...info, hasCjk });
        await capture('docs-zh-home-desktop-light');
        await audit('zh-home-desktop-light');

        check(!info.isDark, 'zh_light_theme_active', { selector: 'html', detail: info });
        check(info.lang.toLowerCase().startsWith('zh'), 'zh_locale_lang', { selector: 'html', detail: info });
        check(hasCjk, 'zh_cjk_content_rendered', { selector: 'body', detail: { bodyTextSample: info.bodyTextSample } });
        check(info.hasHero && info.featureCardCount >= 4, 'zh_hero_and_features_rendered', { selector: '.VPFeatures', detail: info });
        check(info.tourCardCount >= 3, 'zh_tour_cards_rendered', { selector: '.agy-tour-card', detail: info });
        check(info.hasNavBar && info.navLinkCount >= 5, 'zh_navbar_links_rendered', { selector: '.VPNavBar', detail: info });
        check(info.imgCount >= 6 && info.brokenImgCount === 0, 'zh_home_images_loaded', {
          code: 'broken_media',
          selector: 'img',
          message: `Broken images: ${info.brokenImgs.join(', ')}`,
          detail: info,
        });
      }
    ),

    // 4. ZH Home — Mobile Dark (375x667) with mobile nav drawer open/close
    makeScenario(
      {
        id: 'docs-zh-home-mobile-dark',
        title: 'Docs ZH Home Mobile Dark & Nav Drawer (375x667)',
        viewport: { width: 375, height: 667, deviceScaleFactor: 2, mobile: true },
        colorScheme: 'dark',
        tags: ['docs', 'zh', 'home', 'mobile', 'dark', 'nav-drawer'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/zh/', { theme: 'dark', waitSelector: '.VPHero' });
        const initialInfo = await inspectDocsPage(page);
        await capture('docs-zh-home-mobile-dark');
        await audit('zh-home-mobile-dark');

        // Open mobile navigation drawer
        await page.click('button.VPNavBarHamburger');
        const drawerOpened = await page.waitForSelector('.VPNavScreen', { timeoutMs: 4000, visible: true });
        await sleep(220);
        const drawerInfo = await page.evalFn(() => {
          const scr = document.querySelector('.VPNavScreen');
          const r = scr ? scr.getBoundingClientRect() : null;
          const links = scr ? scr.querySelectorAll('a[href], button').length : 0;
          return {
            visible: Boolean(r && r.width > 0 && r.height > 0),
            inViewport: Boolean(r && r.left >= -1 && r.right <= window.innerWidth + 1),
            controls: links,
          };
        });
        await capture('docs-zh-home-mobile-dark-drawer');
        await audit('zh-home-mobile-dark-drawer', { overlaySelectors: ['.VPNavScreen'] });

        // Close mobile navigation drawer
        await page.click('button.VPNavBarHamburger');
        const drawerClosed = await page.waitForFn(
          () => {
            const scr = document.querySelector('.VPNavScreen');
            if (!scr) return true;
            const cs = getComputedStyle(scr);
            return cs.display === 'none' || cs.visibility === 'hidden' || scr.getBoundingClientRect().height === 0;
          },
          { timeoutMs: 4000 }
        );
        await sleep(160);

        Object.assign(meta, { ...initialInfo, drawerOpened, drawerInfo, drawerClosed });
        check(initialInfo.isDark, 'zh_mobile_dark_theme_active', { selector: 'html', detail: initialInfo });
        check(initialInfo.scrollWidth <= initialInfo.innerWidth + 2, 'zh_mobile_no_horizontal_overflow', {
          code: 'horizontal_page_overflow',
          selector: 'html',
          detail: initialInfo,
        });
        check(initialInfo.brokenImgCount === 0 && initialInfo.imgCount >= 4, 'zh_mobile_images_loaded', {
          code: 'broken_media',
          selector: 'img',
          detail: initialInfo,
        });
        check(drawerOpened && drawerInfo.visible && drawerInfo.controls >= 4, 'mobile_nav_drawer_opens', {
          selector: '.VPNavScreen',
          detail: drawerInfo,
        });
        check(drawerClosed, 'mobile_nav_drawer_closes_cleanly', { selector: '.VPNavScreen', detail: { drawerClosed } });
      }
    ),

    // 5. EN Getting Started — Desktop Light (1280x800)
    makeScenario(
      {
        id: 'docs-en-quick-start-desktop-light',
        title: 'Docs EN Getting Started Desktop Light (1280x800)',
        viewport: { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false },
        colorScheme: 'light',
        tags: ['docs', 'en', 'guide', 'getting-started', 'desktop', 'light'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/guide/getting-started', { theme: 'light', waitSelector: '.vp-doc' });
        const info = await inspectDocsPage(page);
        Object.assign(meta, info);
        await capture('docs-en-quick-start-desktop-light');
        await audit('en-quick-start-desktop-light');

        check(!info.isDark, 'guide_light_theme_active', { selector: 'html', detail: info });
        check(info.hasSidebar, 'guide_sidebar_rendered', { selector: '.VPSidebar', detail: info });
        check(info.hasDoc && info.h1Text.toLowerCase().includes('getting started'), 'guide_h1_rendered', {
          selector: '.vp-doc h1',
          detail: info,
        });
        check(info.codeBlockCount >= 5 && info.copyButtonCount >= 5, 'guide_code_blocks_and_copy_buttons', {
          selector: 'div[class*="language-"] button.copy',
          detail: info,
        });
        check(info.headingAnchorCount >= 3 && info.missingHeadingTargets.length === 0, 'guide_internal_anchors_valid', {
          code: 'broken_anchor',
          selector: '.vp-doc a.header-anchor',
          detail: info,
        });
        check(info.scrollWidth <= info.innerWidth + 2, 'guide_no_horizontal_overflow', {
          code: 'horizontal_page_overflow',
          selector: 'html',
          detail: info,
        });
      }
    ),

    // 6. ZH Getting Started — Mobile Light (375x667)
    makeScenario(
      {
        id: 'docs-zh-quick-start-mobile-light',
        title: 'Docs ZH Getting Started Mobile Light (375x667)',
        viewport: { width: 375, height: 667, deviceScaleFactor: 2, mobile: true },
        colorScheme: 'light',
        tags: ['docs', 'zh', 'guide', 'getting-started', 'mobile', 'light'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/zh/guide/getting-started', { theme: 'light', waitSelector: '.vp-doc' });
        const info = await inspectDocsPage(page);
        Object.assign(meta, info);
        await capture('docs-zh-quick-start-mobile-light');
        await audit('zh-quick-start-mobile-light');

        check(!info.isDark, 'zh_guide_mobile_light_active', { selector: 'html', detail: info });
        check(info.lang.toLowerCase().startsWith('zh'), 'zh_guide_locale_lang', { selector: 'html', detail: info });
        check(info.hasDoc && info.codeBlockCount >= 5, 'zh_guide_code_blocks_rendered', {
          selector: 'div[class*="language-"]',
          detail: info,
        });
        check(info.leakingCodeBlocks.length === 0, 'zh_guide_code_blocks_contained', {
          code: 'code_block_overflow',
          selector: 'div[class*="language-"]',
          detail: info,
        });
        check(info.scrollWidth <= info.innerWidth + 2, 'zh_guide_mobile_no_horizontal_overflow', {
          code: 'horizontal_page_overflow',
          selector: 'html',
          detail: info,
        });
      }
    ),

    // 7. EN Cockpit Overview — Desktop Dark (1440x900)
    makeScenario(
      {
        id: 'docs-en-cockpit-overview-dark',
        title: 'Docs EN Cockpit Overview Desktop Dark (1440x900)',
        viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false },
        colorScheme: 'dark',
        tags: ['docs', 'en', 'cockpit', 'desktop', 'dark'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/cockpit/overview-and-dock', { theme: 'dark', waitSelector: '.vp-doc' });
        const info = await inspectDocsPage(page);
        Object.assign(meta, info);
        await capture('docs-en-cockpit-overview-dark');
        await audit('en-cockpit-overview-dark');

        check(info.isDark, 'cockpit_dark_theme_active', { selector: 'html', detail: info });
        check(info.hasDoc && info.hasSidebar, 'cockpit_doc_and_sidebar_rendered', { selector: '.vp-doc', detail: info });
        check(info.imgCount >= 3 && info.brokenImgCount === 0, 'cockpit_screenshots_loaded', {
          code: 'broken_media',
          selector: '.vp-doc img',
          message: `Broken images: ${info.brokenImgs.join(', ')}`,
          detail: info,
        });
        check(info.leakingTables.length === 0, 'cockpit_tables_contained', { selector: '.vp-doc table', detail: info });
        check(info.scrollWidth <= info.innerWidth + 2, 'cockpit_no_horizontal_overflow', {
          code: 'horizontal_page_overflow',
          selector: 'html',
          detail: info,
        });
      }
    ),

    // 8. EN Remote Control — Mobile Dark (375x812)
    makeScenario(
      {
        id: 'docs-en-remote-control-mobile',
        title: 'Docs EN Remote Control Mobile Dark (375x812)',
        viewport: { width: 375, height: 812, deviceScaleFactor: 2, mobile: true },
        colorScheme: 'dark',
        tags: ['docs', 'en', 'remote', 'mobile', 'dark'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/remote/remote-control', { theme: 'dark', waitSelector: '.vp-doc' });
        const info = await inspectDocsPage(page);
        Object.assign(meta, info);
        await capture('docs-en-remote-control-mobile');
        await audit('en-remote-control-mobile');

        check(info.isDark, 'remote_mobile_dark_theme_active', { selector: 'html', detail: info });
        check(info.hasDoc, 'remote_mobile_doc_rendered', { selector: '.vp-doc', detail: info });
        check(info.imgCount >= 2 && info.brokenImgCount === 0, 'remote_mobile_images_loaded', {
          code: 'broken_media',
          selector: '.vp-doc img',
          message: `Broken images: ${info.brokenImgs.join(', ')}`,
          detail: info,
        });
        check(info.leakingCodeBlocks.length === 0, 'remote_mobile_code_blocks_contained', {
          code: 'code_block_overflow',
          selector: 'div[class*="language-"]',
          detail: info,
        });
        check(info.scrollWidth <= info.innerWidth + 2, 'remote_mobile_no_horizontal_overflow', {
          code: 'horizontal_page_overflow',
          selector: 'html',
          detail: info,
        });
      }
    ),

    // 9. EN Workflows (Verify & Land) — Desktop Light (1280x800)
    makeScenario(
      {
        id: 'docs-en-workflows-desktop-light',
        title: 'Docs EN Workflows Verify & Land Desktop Light (1280x800)',
        viewport: { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false },
        colorScheme: 'light',
        tags: ['docs', 'en', 'workflows', 'desktop', 'light'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/workflows/verify-and-land', { theme: 'light', waitSelector: '.vp-doc' });
        const info = await inspectDocsPage(page);
        Object.assign(meta, info);
        await capture('docs-en-workflows-desktop-light');
        await audit('en-workflows-desktop-light');

        check(!info.isDark, 'workflows_light_theme_active', { selector: 'html', detail: info });
        check(info.hasDoc && info.hasSidebar, 'workflows_doc_and_sidebar_rendered', { selector: '.vp-doc', detail: info });
        check(info.imgCount >= 2 && info.brokenImgCount === 0, 'workflows_images_loaded', {
          code: 'broken_media',
          selector: '.vp-doc img',
          message: `Broken images: ${info.brokenImgs.join(', ')}`,
          detail: info,
        });
        check(info.headingAnchorCount >= 3 && info.missingHeadingTargets.length === 0, 'workflows_heading_anchors_valid', {
          code: 'broken_anchor',
          selector: '.vp-doc a.header-anchor',
          detail: info,
        });
        check(info.scrollWidth <= info.innerWidth + 2, 'workflows_no_horizontal_overflow', {
          code: 'horizontal_page_overflow',
          selector: 'html',
          detail: info,
        });
      }
    ),

    // 10. EN Reference (CLI, Shortcuts & Prefs Schema) — Desktop Dark (1280x800)
    makeScenario(
      {
        id: 'docs-en-reference-desktop-dark',
        title: 'Docs EN Reference CLI & Prefs Tables Desktop Dark (1280x800)',
        viewport: { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false },
        colorScheme: 'dark',
        tags: ['docs', 'en', 'reference', 'tables', 'desktop', 'dark'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/reference/cli-shortcuts-and-prefs', { theme: 'dark', waitSelector: '.vp-doc table' });
        const info = await inspectDocsPage(page);
        Object.assign(meta, info);
        await capture('docs-en-reference-desktop-dark');
        await audit('en-reference-desktop-dark');

        check(info.isDark, 'reference_dark_theme_active', { selector: 'html', detail: info });
        check(info.hasDoc && info.tableCount >= 4, 'reference_wide_tables_rendered', {
          selector: '.vp-doc table',
          detail: info,
        });
        check(info.leakingTables.length === 0, 'reference_tables_scroll_contained', {
          code: 'table_overflow',
          selector: '.vp-doc table',
          message: `Leaking tables: ${info.leakingTables.join('; ')}`,
          detail: info,
        });
        check(info.headingAnchorCount >= 4 && info.missingHeadingTargets.length === 0, 'reference_anchors_valid', {
          code: 'broken_anchor',
          selector: '.vp-doc a.header-anchor',
          detail: info,
        });
        check(info.scrollWidth <= info.innerWidth + 2, 'reference_no_horizontal_overflow', {
          code: 'horizontal_page_overflow',
          selector: 'html',
          detail: info,
        });
      }
    ),

    // 11. ZH Remote Control — Desktop Light (1440x900)
    makeScenario(
      {
        id: 'docs-zh-remote-desktop-light',
        title: 'Docs ZH Remote Control Desktop Light (1440x900)',
        viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false },
        colorScheme: 'light',
        tags: ['docs', 'zh', 'remote', 'desktop', 'light'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/zh/remote/remote-control', { theme: 'light', waitSelector: '.vp-doc' });
        const info = await inspectDocsPage(page);
        const hasCjk = /[\u4e00-\u9fff]/.test(info.bodyTextSample);
        Object.assign(meta, { ...info, hasCjk });
        await capture('docs-zh-remote-desktop-light');
        await audit('zh-remote-desktop-light');

        check(!info.isDark, 'zh_remote_light_theme_active', { selector: 'html', detail: info });
        check(info.lang.toLowerCase().startsWith('zh') && hasCjk, 'zh_remote_cjk_rendered', { selector: 'html', detail: info });
        check(info.imgCount >= 2 && info.brokenImgCount === 0, 'zh_remote_images_loaded', {
          code: 'broken_media',
          selector: '.vp-doc img',
          message: `Broken images: ${info.brokenImgs.join(', ')}`,
          detail: info,
        });
        check(info.headingAnchorCount >= 2 && info.missingHeadingTargets.length === 0, 'zh_remote_anchors_valid', {
          code: 'broken_anchor',
          selector: '.vp-doc a.header-anchor',
          detail: info,
        });
        check(info.scrollWidth <= info.innerWidth + 2, 'zh_remote_no_horizontal_overflow', {
          code: 'horizontal_page_overflow',
          selector: 'html',
          detail: info,
        });
      }
    ),

    // 12. VitePress Local Search Modal — Desktop Dark (1440x900)
    makeScenario(
      {
        id: 'docs-local-search-modal-desktop',
        title: 'Docs Local Search Modal Query, Results & Escape Close (1440x900)',
        viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false },
        colorScheme: 'dark',
        tags: ['docs', 'search', 'modal', 'desktop', 'dark'],
      },
      async ({ page, audit, check, capture, meta }) => {
        await openDocsPage(page, baseUrl, '/', { theme: 'dark', waitSelector: '.VPNavBarSearch' });

        // Open VitePress local search modal
        await page.click('.VPNavBarSearch button.DocSearch-Button, .VPNavBarSearch button');
        const inputVisible = await page.waitForSelector('#localsearch-input, .VPLocalSearchBox .search-input', {
          timeoutMs: 5000,
          visible: true,
        });
        await sleep(160);

        await page.type('#localsearch-input, .VPLocalSearchBox .search-input', 'Remote');
        const hasResults = await page.waitForFn(
          () => {
            const box = document.querySelector('.VPLocalSearchBox');
            if (!box) return false;
            return box.querySelectorAll('.results [role="option"], .results a.result, .results li a').length > 0;
          },
          { timeoutMs: 6000 }
        );
        await sleep(180);

        const modalInfo = await page.evalFn(() => {
          const box = document.querySelector('.VPLocalSearchBox');
          const shell = box?.querySelector('.shell') || box;
          const r = shell ? shell.getBoundingClientRect() : null;
          const results = box
            ? Array.from(box.querySelectorAll('.results [role="option"], .results a.result, .results li a'))
            : [];
          let unoccluded = false;
          let topHit = '';
          if (r && r.width > 0 && r.height > 0) {
            const hits = document.elementsFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 120));
            const top = hits[0] || null;
            topHit = top ? top.id || top.className || top.tagName : '';
            unoccluded = Boolean(top && box && (top === box || box.contains(top)));
          }
          const inViewport = Boolean(
            r &&
              r.width > 0 &&
              r.height > 0 &&
              r.left >= -1 &&
              r.right <= window.innerWidth + 1 &&
              r.top >= -1 &&
              r.bottom <= window.innerHeight + 1
          );
          return {
            hasModal: Boolean(box),
            resultCount: results.length,
            sampleTitles: results.slice(0, 3).map((el) => String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)),
            inViewport,
            unoccluded,
            topHit,
            rect: r ? { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : null,
          };
        });

        await capture('docs-local-search-modal-results');
        await audit('local-search-modal-open', { overlaySelectors: ['.VPLocalSearchBox .shell'] });

        // Close with Escape
        await page.pressKey('Escape');
        const closedCleanly = await page.waitForFn(
          () => !document.querySelector('.VPLocalSearchBox'),
          { timeoutMs: 4000 }
        );
        await sleep(140);

        Object.assign(meta, { inputVisible, hasResults, modalInfo, closedCleanly });
        check(inputVisible && modalInfo.hasModal, 'local_search_modal_opens', {
          selector: '.VPLocalSearchBox',
          detail: modalInfo,
        });
        check(hasResults && modalInfo.resultCount >= 1, 'local_search_renders_results', {
          selector: '.VPLocalSearchBox .results',
          detail: modalInfo,
        });
        check(modalInfo.inViewport, 'local_search_modal_in_viewport', {
          code: 'overlay_clipped_viewport',
          selector: '.VPLocalSearchBox .shell',
          detail: modalInfo,
        });
        check(modalInfo.unoccluded, 'local_search_modal_unoccluded', {
          code: 'overlay_occluded',
          selector: '.VPLocalSearchBox .shell',
          detail: modalInfo,
        });
        check(closedCleanly, 'local_search_modal_closes_on_escape', {
          selector: '.VPLocalSearchBox',
          detail: { closedCleanly },
        });
      }
    ),
  ];
}
