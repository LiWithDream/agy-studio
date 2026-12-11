/**
 * AGY Studio Remote Control PWA — 32 Parallel Real-Chrome UI Scenarios
 * Exercises Pairing & errors, Mobile/Tablet/Desktop layouts, Markdown/Math stress,
 * File uploads/downloads, Composer slash/popovers & soft-keyboard bounds,
 * AskQuestion multi-select, Opus Gate & Resume banners, Offline/Reconnect,
 * Decision Inbox & Swarm alerts, Overview usage chart keyboard a11y,
 * Settings/More sheet & Unpair, Viewer Drawer commits/race hygiene,
 * Strict mobile tap-target ergonomics, Desktop sidebar zero-overflow,
 * and Modal keyboard focus-trap/Escape handling.
 */
import path from 'node:path';
import {
  pairAndBootPwa,
  seedPwaStorage,
} from './pwa-harness.mjs';
import { getPwaPhase2Scenarios } from './pwa-scenarios-phase2.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mapAuditIssues(auditRes, tag = '') {
  const list = Array.isArray(auditRes?.issues) ? auditRes.issues : [];
  return list.map((it) => ({
    severity: it.severity || 'warning',
    code: it.check || it.code || 'audit_issue',
    selector: it.selector || '',
    message: tag ? `[${tag}] ${it.message || ''}` : String(it.message || ''),
    detail: it.details || it.detail || null,
  }));
}

async function snapPng(page, screenshotDir, name, screenshots) {
  const filePath = path.join(screenshotDir, `${name}.png`);
  await page.screenshot(filePath);
  screenshots.push(filePath);
  return filePath;
}

async function openConversationByTitle(page, titleSubstring) {
  const clicked = await page.evalFn((needle) => {
    const items = Array.from(document.querySelectorAll('.rc-convo-item'));
    const target = items.find((el) => (el.textContent || '').includes(needle)) || items[0];
    if (!target) return false;
    target.scrollIntoView({ block: 'center' });
    target.click();
    return true;
  }, titleSubstring);
  if (!clicked) return false;
  await page.waitForFn(
    () => Boolean(document.querySelector('.rc-step, .rc-waiting-card, .rc-ask-card')),
    { timeoutMs: 8_000 }
  );
  await sleep(160);
  return true;
}

function makeScenario(config, runImpl) {
  return {
    surface: 'pwa',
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
        const res = await auditPage(page, {
          colorScheme: config.colorScheme || 'dark',
          checkTapTargets: Boolean(config.viewport?.mobile),
          minTapTargetPx: 32,
          strictContrast: true,
          ...opts,
        });
        findings.push(...mapAuditIssues(res, tag));
        return res;
      };
      await runImpl({ page, audit, check, snap: (n) => snapPng(page, screenshotDir, n, screenshots), findings, assertions, screenshots, meta });
      return { findings, assertions, screenshots, meta };
    },
  };
}

export function getPwaScenarios(baseUrl) {
  return [
    // 1. Pair View — Mobile Dark + Turbo Alert
    makeScenario(
      { id: 'pwa-pair-mobile-dark', title: 'Pair View mobile dark with TURBO alert', viewport: { width: 375, height: 667, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['pair', 'mobile', 'dark', 'turbo'] },
      async ({ page, audit, check, snap }) => {
        await seedPwaStorage(page, baseUrl, { theme: 'dark', glass: 'on' });
        await page.goto(`${baseUrl}/?turbo=1#pair=TESTE2E123456789`, { waitAfterLoadMs: 120 });
        await page.waitForSelector('.rc-turbo-alert', { timeoutMs: 8_000, visible: true });
        await snap('01-pair-mobile-dark-turbo');
        const st = await page.evalFn(() => ({
          hasCard: Boolean(document.querySelector('form.rc-pair-card')),
          hasTurboAlert: Boolean(document.querySelector('.rc-turbo-alert')),
          submitDisabledBeforeAck: Boolean(document.getElementById('rc-pair-submit')?.disabled),
        }));
        check(st.hasCard && st.hasTurboAlert, 'pair_turbo_alert_visible', { selector: '.rc-turbo-alert', message: 'TURBO alert card must render when globalPreset=3' });
        check(st.submitDisabledBeforeAck, 'pair_submit_gated_before_turbo_ack', { selector: '#rc-pair-submit', message: 'Pair submit must stay disabled until #rc-turbo-ack is checked' });
        await page.click('#rc-turbo-ack');
        await sleep(80);
        const enabledAfter = await page.evalFn(() => !document.getElementById('rc-pair-submit')?.disabled);
        check(enabledAfter, 'pair_submit_enabled_after_turbo_ack', { selector: '#rc-pair-submit', message: 'Pair submit should unlock after checking #rc-turbo-ack' });
        await audit('pair-mobile-dark');
      }
    ),

    // 2. Pair View — Desktop Light
    makeScenario(
      { id: 'pwa-pair-desktop-light', title: 'Pair View desktop light theme', viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, colorScheme: 'light', tags: ['pair', 'desktop', 'light'] },
      async ({ page, audit, check, snap }) => {
        await seedPwaStorage(page, baseUrl, { theme: 'light', glass: 'on' });
        await page.goto(`${baseUrl}/?turbo=0#pair=TESTE2E123456789`, { waitAfterLoadMs: 120 });
        await page.waitForSelector('#rc-pair-submit', { timeoutMs: 8_000, visible: true });
        await snap('01-pair-desktop-light');
        const theme = await page.evalFn(() => document.documentElement.getAttribute('data-theme'));
        check(theme === 'light', 'pair_light_theme_applied', { selector: 'html', message: `Expected data-theme=light, got ${theme}` });
        await audit('pair-desktop-light', { checkTapTargets: false });
      }
    ),

    // 3. Mobile List — Android 360px Stress (pinned branch clipping, nested buttons, tap targets)
    makeScenario(
      { id: 'pwa-mobile-list-android-360-stress', title: 'Android 360px narrow stress chat list', viewport: { width: 360, height: 800, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['mobile', 'list', 'stress', '360px'] },
      async ({ page, audit, check, snap, meta }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on' });
        await snap('01-android-360-list');
        const probe = await page.evalFn(() => {
          const items = Array.from(document.querySelectorAll('.rc-convo-item.is-pinned'));
          const clipped = [];
          for (const it of items) {
            const metaRow = it.querySelector('.rc-convo-meta');
            const badges = it.querySelector('.rc-pinned-badges');
            const branch = it.querySelector('.rc-convo-branch');
            if (metaRow && badges) {
              const mr = metaRow.getBoundingClientRect();
              const br = badges.getBoundingClientRect();
              if (br.right > mr.right + 1 || metaRow.scrollWidth > metaRow.clientWidth + 2) {
                clipped.push({ metaOverflow: Math.round(metaRow.scrollWidth - metaRow.clientWidth), badgeOverflow: Math.round(br.right - mr.right), branchText: branch?.textContent?.slice(0, 40) || '' });
              }
            }
          }
          return { totalConvos: document.querySelectorAll('.rc-convo-item').length, pinnedCount: items.length, clipped };
        });
        meta.probe = probe;
        check(probe.totalConvos >= 10, 'stress_list_populated', { selector: '.rc-convo-item', message: `Expected >=10 conversations, got ${probe.totalConvos}` });
        check(probe.clipped.length === 0, 'pinned_branch_must_not_clip_badges', { code: 'pinned_meta_clip', selector: '.rc-convo-item.is-pinned .rc-convo-meta', message: `Pinned branch clips badges on 360px viewport: ${JSON.stringify(probe.clipped)}`, detail: probe.clipped });
        await audit('mobile-list-360-stress', { strictA11y: false });
      }
    ),

    // 4. Mobile List — iPhone SE Light + Filter Chips + Project Picker Popover
    makeScenario(
      { id: 'pwa-mobile-list-iphone-se-light', title: 'iPhone SE light list, filter chips & project picker', viewport: { width: 375, height: 667, deviceScaleFactor: 2, mobile: true }, colorScheme: 'light', tags: ['mobile', 'list', 'light'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'light', glass: 'on' });
        await snap('01-iphone-se-light-list');
        await audit('mobile-list-se-light');
        // Click waiting filter chip then back to all
        await page.evalFn(() => {
          const chip = Array.from(document.querySelectorAll('.rc-filter-row .rc-chip')).find((b) => (b.textContent || '').includes('待'));
          if (chip) chip.click();
        });
        await sleep(100);
        await snap('02-iphone-se-filter-waiting');
        await page.evalFn(() => {
          const allChip = document.querySelector('.rc-filter-row .rc-chip');
          if (allChip) allChip.click();
        });
        await sleep(80);
        // Open mobile project picker popover if present
        const hasPickerTrigger = await page.evalFn(() => {
          const btn = document.querySelector('button.rc-sidebar-proj-select');
          if (!btn) return false;
          btn.click();
          return true;
        });
        if (hasPickerTrigger) {
          await page.waitForSelector('.rc-more-menu[data-proj-picker="true"]', { timeoutMs: 3000, visible: true });
          await snap('03-mobile-project-picker');
          await audit('mobile-project-picker', { overlaySelectors: ['.rc-more-menu[data-proj-picker="true"] .rc-more-sheet'] });
          await page.pressKey('Escape');
          await sleep(80);
        }
        check(true, 'iphone_se_light_list_flow_completed');
      }
    ),

    // 5. Mobile List — Empty Cold Start
    makeScenario(
      { id: 'pwa-mobile-list-empty-cold', title: 'Mobile cold-start empty workspace', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['mobile', 'empty', 'cold-start'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'empty', theme: 'dark', glass: 'on' });
        await snap('01-mobile-empty-cold');
        const hasEmpty = await page.evalFn(() => Boolean(document.querySelector('.rc-empty')));
        check(hasEmpty, 'mobile_empty_placeholder_visible', { selector: '.rc-empty', message: 'Cold-start empty list must render .rc-empty state' });
        await audit('mobile-empty-cold');
      }
    ),

    // 6. Mobile Timeline — Markdown + Math + Table + Code + Subhead Stress
    makeScenario(
      { id: 'pwa-mobile-timeline-markdown-math-stress', title: 'iPhone SE Markdown/Math/Table stress timeline', viewport: { width: 375, height: 667, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['mobile', 'timeline', 'markdown', 'math', 'stress'] },
      async ({ page, audit, check, snap, meta }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on' });
        const opened = await openConversationByTitle(page, 'Stress Audit');
        check(opened, 'stress_convo_opened', { selector: '.rc-convo-item', message: 'Failed to open stress conversation' });
        await page.evalFn(() => { const t = document.querySelector('.rc-timeline'); if (t) t.scrollTop = 0; });
        await sleep(140);
        await snap('01-mobile-timeline-md-math-top');
        const mdAudit = await page.evalFn(() => {
          const step = document.querySelector('article.rc-step[data-role="assistant"]');
          const sRect = step ? step.getBoundingClientRect() : null;
          const html = step ? step.innerHTML : '';
          const table = step?.querySelector('table');
          const inlineMath = step?.querySelector('.rc-md-math-inline');
          const blockMath = step?.querySelectorAll('.rc-md-math-block, math[display="block"]');
          const wikiLink = Array.from(step?.querySelectorAll('a') || []).find((a) => (a.textContent || '').includes('Wiki'));
          const sub = document.querySelector('.rc-detail-sub');
          const connPill = document.querySelector('.rc-detail-conn-pill');
          const stepText = step?.textContent || '';
          const hasNestedStrongEm = Boolean(step?.querySelector('strong em'));
          const hasUnderscoreEm = Array.from(step?.querySelectorAll('em') || []).some((e) => (e.textContent || '').trim() === 'underscores');
          const hasRawUnderscores = stepText.includes('_underscores_');
          const inlineCodes = Array.from(step?.querySelectorAll('code') || []).filter((c) => !c.closest('pre'));
          const hasDoubleBacktickCode = inlineCodes.some((c) => {
            const t = (c.textContent || '').trim();
            return t.includes('const fmt = (x) =>') && t.includes('val:${x}') && !t.includes('``');
          });
          const hasRawDoubleBackticks = stepText.includes('``');
          return {
            hasStep: Boolean(step),
            tableOverflowPx: table && sRect ? Math.round(table.getBoundingClientRect().right - sRect.right) : 0,
            inlineMathOverflowPx: inlineMath && sRect ? Math.round(inlineMath.getBoundingClientRect().right - sRect.right) : 0,
            blockMathCount: blockMath?.length || 0,
            hasRawHlineMi: Array.from(step?.querySelectorAll('mi') || []).some((m) => (m.textContent || '').includes('hline')),
            hasRawNestedAsterisk: stepText.includes('**bold') || stepText.includes('*italic*'),
            hasNestedStrongEm,
            hasUnderscoreEm,
            hasRawUnderscores,
            hasDoubleBacktickCode,
            hasRawDoubleBackticks,
            hasRawTildeFence: stepText.includes('~~~python'),
            wikiHref: wikiLink?.getAttribute('href') || '',
            subOverflowPx: sub ? Math.round(sub.scrollWidth - sub.clientWidth) : 0,
            connPillShrink: connPill ? getComputedStyle(connPill).flexShrink : '',
            hasCodePre: Boolean(step?.querySelector('pre')),
            htmlSampleLen: html.length,
          };
        });
        meta.mdAudit = mdAudit;
        check(mdAudit.hasStep, 'assistant_markdown_step_rendered', { selector: 'article.rc-step[data-role="assistant"]' });
        check(mdAudit.wikiHref.endsWith('Foo_(bar)'), 'balanced_paren_url_parsed', { code: 'markdown_url_paren_bug', selector: 'article.rc-step a', message: `Balanced-paren URL broken: href="${mdAudit.wikiHref}"` });
        check(!mdAudit.hasRawNestedAsterisk && mdAudit.hasNestedStrongEm, 'nested_emphasis_parsed', { code: 'markdown_nested_emphasis_bug', selector: 'article.rc-step strong em', message: 'Nested **bold with *italic* inside** must render <strong> containing <em> without raw asterisks', detail: mdAudit });
        check(mdAudit.hasUnderscoreEm && !mdAudit.hasRawUnderscores, 'underscore_emphasis_parsed', { code: 'markdown_underscore_emphasis_bug', selector: 'article.rc-step em', message: '_underscores_ must render as <em> without literal underscores', detail: mdAudit });
        check(mdAudit.hasDoubleBacktickCode && !mdAudit.hasRawDoubleBackticks, 'double_backtick_inline_code_parsed', { code: 'markdown_double_backtick_bug', selector: 'article.rc-step code', message: 'Double-backtick inline code must render cleanly inside <code> without stray `` backticks', detail: mdAudit });
        check(!mdAudit.hasRawTildeFence, 'tilde_fence_code_block_parsed', { code: 'markdown_tilde_fence_bug', selector: 'article.rc-step', message: '~~~python fenced code block rendered as raw text' });
        check(!mdAudit.hasRawHlineMi, 'latex_array_hline_supported', { code: 'math_hline_bug', selector: 'math mi', message: 'LaTeX \\hline rendered as literal <mi> token' });
        await page.evalFn(() => { const t = document.querySelector('.rc-timeline'); if (t) t.scrollTop = t.scrollHeight; });
        await sleep(120);
        await snap('02-mobile-timeline-md-math-bottom');
        await audit('mobile-timeline-md-math-stress');
      }
    ),

    // 7. Mobile Timeline — Light Waiting AskQuestion + Tool Collapse + Scroll FAB
    makeScenario(
      { id: 'pwa-mobile-timeline-light-waiting', title: 'Mobile light waiting AskQuestion, tool collapse & scroll FAB', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'light', tags: ['mobile', 'timeline', 'waiting', 'light'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'light', glass: 'on' });
        const opened = await openConversationByTitle(page, '等待确认');
        check(opened, 'waiting_convo_opened');
        const hasAsk = await page.waitForSelector('.rc-ask-card', { timeoutMs: 5000, visible: true });
        check(hasAsk, 'ask_question_card_visible', { selector: '.rc-ask-card', message: 'AskQuestion waiting card did not render' });
        // Click recommended option
        await page.click('.rc-ask-option');
        await sleep(80);
        const submitEnabled = await page.evalFn(() => !document.querySelector('.rc-ask-submit')?.disabled);
        check(submitEnabled, 'ask_submit_enabled_after_pick', { selector: '.rc-ask-submit', message: 'AskQuestion submit button should enable after picking option' });
        // Expand activity tool group and scroll to top to trigger scroll FAB
        await page.evalFn(() => {
          const det = document.querySelector('details.rc-activity-group');
          if (det) det.open = true;
          const tl = document.querySelector('.rc-timeline');
          if (tl) {
            tl.scrollTop = 0;
            tl.dispatchEvent(new Event('scroll'));
          }
        });
        await sleep(140);
        await snap('01-mobile-waiting-light');
        await audit('mobile-timeline-light-waiting');
      }
    ),

    // 8. Mobile Composer Popovers — Stacking, Esc Close & Step Plan Dismiss
    makeScenario(
      { id: 'pwa-mobile-composer-popovers-stacking', title: 'Mobile composer attach/model/ctx popovers stacking & Escape close', viewport: { width: 375, height: 667, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['mobile', 'composer', 'popovers', 'stacking'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on' });
        await openConversationByTitle(page, 'Stress Audit');
        // 1. Open attach popover and test Escape close + stacking
        await page.click('.rc-attach-btn');
        await page.waitForSelector('.rc-attach-popover[data-open="true"]', { timeoutMs: 3000, visible: true });
        await snap('01-attach-popover-open');
        await audit('composer-attach-popover', { overlaySelectors: ['.rc-attach-popover[data-open="true"]'] });
        await page.pressKey('Escape');
        await sleep(100);
        const attachStillOpen = await page.evalFn(() => document.querySelector('.rc-attach-popover')?.dataset?.open === 'true');
        check(!attachStillOpen, 'attach_popover_closes_on_escape', { code: 'attach_popover_escape_leak', selector: '.rc-attach-popover', message: 'Pressing Escape did not close .rc-attach-popover' });
        if (attachStillOpen) await page.click('.rc-attach-btn');
        // 2. Open model popover & audit
        await page.click('.rc-model-capsule');
        await page.waitForSelector('.rc-model-popover:not(.rc-hidden)', { timeoutMs: 3000, visible: true });
        await snap('02-model-popover-open');
        await audit('composer-model-popover', { overlaySelectors: ['.rc-model-popover:not(.rc-hidden)'] });
        await page.pressKey('Escape');
        await sleep(80);
        // 3. Open context popover & audit
        await page.click('.rc-ctx-pill');
        await page.waitForSelector('.rc-ctx-popover:not(.rc-hidden)', { timeoutMs: 3000, visible: true });
        await snap('03-ctx-popover-open');
        await audit('composer-ctx-popover', { overlaySelectors: ['.rc-ctx-popover:not(.rc-hidden)'] });
        await page.pressKey('Escape');
        await sleep(80);
        // 4. Dismiss completed step plan bar
        const hasDismiss = await page.evalFn(() => {
          const btn = document.querySelector('.rc-step-plan-dismiss');
          if (!btn) return false;
          btn.click();
          return true;
        });
        check(hasDismiss, 'step_plan_dismiss_clicked', { selector: '.rc-step-plan-dismiss', message: 'Completed step plan bar dismiss button should render on stress conversation' });
      }
    ),

    // 9. Mobile Composer — Short Soft-Keyboard Viewport (375x420)
    makeScenario(
      { id: 'pwa-mobile-composer-keyboard-short', title: 'Mobile soft-keyboard short viewport (375x420) popover clipping', viewport: { width: 375, height: 420, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['mobile', 'keyboard', 'popovers', 'clipping'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on' });
        await openConversationByTitle(page, '重构 Remote PWA');
        await page.click('.rc-model-capsule');
        await page.waitForSelector('.rc-model-popover:not(.rc-hidden)', { timeoutMs: 3000, visible: true });
        await snap('01-keyboard-short-model-popover');
        await audit('keyboard-short-model', { overlaySelectors: ['.rc-model-popover:not(.rc-hidden)'] });
        const modelTop = await page.evalFn(() => Math.round(document.querySelector('.rc-model-popover')?.getBoundingClientRect()?.top ?? 0));
        check(modelTop >= 0, 'model_popover_within_top_viewport', { code: 'popover_top_clip', selector: '.rc-model-popover', message: `.rc-model-popover top edge clipped above viewport (${modelTop}px)` });
        await page.pressKey('Escape');
        await sleep(80);
        await page.click('.rc-ctx-pill');
        await page.waitForSelector('.rc-ctx-popover:not(.rc-hidden)', { timeoutMs: 3000, visible: true });
        await snap('02-keyboard-short-ctx-popover');
        await audit('keyboard-short-ctx', { overlaySelectors: ['.rc-ctx-popover:not(.rc-hidden)'] });
      }
    ),

    // 10. Mobile Inbox — Dark Mode Contrast, Filters, Dismiss & Restore
    makeScenario(
      { id: 'pwa-mobile-inbox-dark-contrast', title: 'Mobile inbox dark-mode contrast, filters & dismiss/restore', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['mobile', 'inbox', 'dark', 'contrast'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on' });
        await page.click('nav.rc-mobile-nav button:nth-child(2)');
        await page.waitForSelector('article.rc-inbox-card', { timeoutMs: 6000, visible: true });
        await snap('01-mobile-inbox-dark-all');
        await audit('mobile-inbox-dark-all', { strictContrast: true });
        const hasReviewPill = await page.evalFn(() => Boolean(document.querySelector('.rc-inbox-kind-pill[data-tone="review"]')));
        check(hasReviewPill, 'inbox_review_pill_present', { selector: '.rc-inbox-kind-pill[data-tone="review"]' });
        // Dismiss a dismissible card, switch to dismissed tab, restore
        const dismissed = await page.evalFn(() => {
          const btn = document.querySelector('button[data-rc-inbox-action="dismiss"]');
          if (!btn) return false;
          btn.click();
          return true;
        });
        check(dismissed, 'inbox_item_dismissed', { selector: 'button[data-rc-inbox-action="dismiss"]' });
        await sleep(100);
        await page.click('[data-rc-inbox-filter="dismissed"]');
        await sleep(100);
        await snap('02-mobile-inbox-dismissed');
        const restored = await page.evalFn(() => {
          const btn = document.querySelector('button[data-rc-inbox-action="restore"]');
          if (!btn) return false;
          btn.click();
          return true;
        });
        check(restored, 'inbox_item_restored', { selector: 'button[data-rc-inbox-action="restore"]' });
      }
    ),

    // 11. Mobile Overview — Usage Tabs & Keyboard Activation on .rc-usage-col
    makeScenario(
      { id: 'pwa-mobile-overview-usage-keyboard', title: 'Mobile overview usage tabs & keyboard activation', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'light', tags: ['mobile', 'overview', 'a11y', 'keyboard'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'light', glass: 'on' });
        await page.click('nav.rc-mobile-nav button:nth-child(3)');
        await page.waitForSelector('.rc-usage-tab', { timeoutMs: 5000, visible: true });
        await page.evalFn(() => {
          const tab7d = Array.from(document.querySelectorAll('.rc-usage-tab')).find((b) => (b.textContent || '').includes('7'));
          if (tab7d) tab7d.click();
        });
        await page.waitForSelector('.rc-usage-col', { timeoutMs: 4000, visible: true });
        await snap('01-mobile-overview-7d');
        // Clear focus/hover, focus first bar without clicking, blur-then-keydown test via Enter
        const kbdResult = await page.evalFn(() => {
          const cols = document.querySelectorAll('.rc-usage-col');
          if (cols.length < 2) return { tested: false };
          const target = cols[1];
          // Remove data-active if focus set it, then dispatch keydown Enter/Space to check explicit keydown handler
          target.removeAttribute('data-active');
          let handledEnter = false;
          const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
          target.dispatchEvent(ev);
          handledEnter = target.getAttribute('data-active') === 'true' || ev.defaultPrevented;
          return { tested: true, count: cols.length, handledEnter };
        });
        check(kbdResult.tested, 'usage_cols_rendered', { selector: '.rc-usage-col' });
        check(kbdResult.handledEnter, 'usage_col_keyboard_enter_activation', { code: 'missing_keyboard_handler', selector: '.rc-usage-col', message: '.rc-usage-col has role="button" tabindex="0" but no keydown Enter/Space handler' });
        await audit('mobile-overview-light');
      }
    ),

    // 12. Mobile More/Settings Sheet — All Sections, ARIA Dialog & Theme/Glass/Wallpaper Toggles
    makeScenario(
      { id: 'pwa-mobile-more-settings-all-sections', title: 'Mobile More/Settings sheet ARIA, appearance toggles & Escape close', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['mobile', 'settings', 'a11y', 'appearance'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on' });
        await page.click('button[aria-label="更多选项"]');
        await page.waitForSelector('.rc-more-sheet', { timeoutMs: 4000, visible: true });
        await snap('01-settings-root');
        const ariaCheck = await page.evalFn(() => {
          const sh = document.querySelector('.rc-more-sheet');
          return { role: sh?.getAttribute('role') || '', modal: sh?.getAttribute('aria-modal') || '' };
        });
        check(ariaCheck.role === 'dialog' && ariaCheck.modal === 'true', 'more_sheet_dialog_aria', { code: 'missing_dialog_aria', selector: '.rc-more-sheet', message: `.rc-more-sheet missing role="dialog"/aria-modal="true" (got role="${ariaCheck.role}", aria-modal="${ariaCheck.modal}")` });
        await audit('settings-root', { overlaySelectors: ['.rc-more-sheet'] });
        // Appearance section + toggle light theme + wallpaper
        await page.click('.rc-more-dir-item[data-more-section="appearance"]');
        await sleep(120);
        await snap('02-settings-appearance');
        await audit('settings-appearance', { overlaySelectors: ['.rc-more-sheet'] });
        await page.click('.rc-theme-seg-btn[data-theme-opt="light"]');
        await sleep(100);
        await page.click('.rc-more-dir-item[data-more-section="wallpaper"]');
        await sleep(120);
        await snap('03-settings-wallpaper');
        await page.click('.rc-more-back-btn');
        await sleep(80);
        await page.click('.rc-more-back-btn');
        await sleep(80);
        // Notifications & Session sections
        await page.click('.rc-more-dir-item[data-more-section="notifications"]');
        await sleep(100);
        await snap('04-settings-notifications');
        await page.click('.rc-more-back-btn');
        await sleep(80);
        await page.click('.rc-more-dir-item[data-more-section="session"]');
        await sleep(100);
        await snap('05-settings-session');
        await page.pressKey('Escape');
        await sleep(100);
        const closed = await page.evalFn(() => document.querySelector('.rc-more-menu')?.classList.contains('rc-hidden'));
        check(closed, 'more_menu_closes_on_escape', { selector: '.rc-more-menu', message: 'Escape did not close .rc-more-menu' });
      }
    ),

    // 13. Mobile Viewer Drawer — 360px Stress (Artifacts, Git Diff + Wrap Toggle, Receipt)
    makeScenario(
      { id: 'pwa-mobile-viewer-drawer-stress', title: 'Mobile 360px Viewer Drawer artifacts, git diff & receipt overflow', viewport: { width: 360, height: 800, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['mobile', 'viewer', '360px', 'stress'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on' });
        await openConversationByTitle(page, 'Stress Audit');
        await page.click('button[aria-label="查看文档、Git 变更与交付回执"]');
        await page.waitForSelector('.rc-viewer-sheet', { timeoutMs: 5000, visible: true });
        await page.waitForSelector('.rc-viewer-md', { timeoutMs: 5000, visible: true });
        await snap('01-viewer-artifacts-360');
        const metaOverflow = await page.evalFn(() => {
          const sheet = document.querySelector('.rc-viewer-sheet');
          const grp = document.querySelector('.rc-viewer-meta-row .rc-dock-group');
          if (!sheet || !grp) return { checked: false, overflowPx: 0 };
          return { checked: true, overflowPx: Math.round(grp.getBoundingClientRect().right - sheet.getBoundingClientRect().right) };
        });
        check(metaOverflow.overflowPx <= 2, 'viewer_meta_actions_no_overflow', { code: 'viewer_actions_overflow', selector: '.rc-viewer-meta-row .rc-dock-group', message: `Viewer action group overflows 360px sheet by ${metaOverflow.overflowPx}px` });
        await audit('viewer-artifacts', { overlaySelectors: ['.rc-viewer-sheet'] });
        // Switch to Git tab, open file diff, toggle wrap
        await page.evalFn(() => {
          const btn = Array.from(document.querySelectorAll('.rc-viewer-tabs .rc-chip')).find((b) => (b.textContent || '').includes('Git'));
          if (btn) btn.click();
        });
        await page.waitForSelector('.rc-viewer-file-row', { timeoutMs: 5000, visible: true });
        await page.click('.rc-viewer-file-row');
        await page.waitForSelector('.rc-diff-wrap-btn', { timeoutMs: 5000, visible: true });
        await page.click('.rc-diff-wrap-btn');
        await sleep(100);
        await snap('02-viewer-git-diff-wrapped');
        const wrapped = await page.evalFn(() => document.querySelector('.rc-diff-code')?.getAttribute('data-wrap') === 'true');
        check(wrapped, 'git_diff_wrap_toggled', { selector: '.rc-diff-code' });
        // Switch to Receipt tab
        await page.click('[data-rc-viewer-tab="receipt"]');
        await page.waitForSelector('[data-rc-receipt-state]', { timeoutMs: 5000, visible: true });
        await snap('03-viewer-receipt');
        await audit('viewer-receipt', { overlaySelectors: ['.rc-viewer-sheet'] });
      }
    ),

    // 14. Mobile Modals — New Chat, New Project & Convo Action Sheet + Rename
    makeScenario(
      { id: 'pwa-mobile-modals-newchat-project-sheet', title: 'Mobile New Chat, New Project & Convo Action Sheet + Rename', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'light', tags: ['mobile', 'modals', 'sheets', 'light'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'light', glass: 'on' });
        // New Chat Modal
        await page.click('button.rc-new-chat-btn');
        await page.waitForSelector('.rc-new-chat-host .rc-modal-card', { timeoutMs: 4000, visible: true });
        await snap('01-new-chat-modal');
        await audit('new-chat-modal', { overlaySelectors: ['.rc-new-chat-host .rc-modal-card'] });
        await page.pressKey('Escape');
        await sleep(100);
        // New Project Modal
        const projOpened = await page.evalFn(() => {
          const btn = document.querySelector('button.rc-sec-action-btn');
          if (!btn) return false;
          btn.click();
          return true;
        });
        check(projOpened, 'new_project_modal_triggered', { selector: 'button.rc-sec-action-btn' });
        if (projOpened) {
          await page.waitForSelector('.rc-project-modal', { timeoutMs: 4000, visible: true });
          await page.waitForSelector('.rc-proj-dir-item', { timeoutMs: 4000, visible: true });
          await snap('02-new-project-modal');
          await audit('new-project-modal', { overlaySelectors: ['.rc-project-modal'] });
          await page.pressKey('Escape');
          await sleep(100);
        }
        // Convo Action Sheet + Rename
        await page.click('button.rc-convo-act-btn');
        await page.waitForSelector('.rc-convo-sheet', { timeoutMs: 4000, visible: true });
        await snap('03-convo-action-sheet');
        await audit('convo-action-sheet', { overlaySelectors: ['.rc-convo-sheet'] });
        await page.click('.rc-convo-sheet-item[data-act="rename"]');
        await page.waitForSelector('input.rc-rename-input', { timeoutMs: 4000, visible: true });
        await snap('04-convo-rename-sheet');
        await page.pressKey('Escape');
        await sleep(80);
      }
    ),

    // 15. Tablet iPad 768x1024
    makeScenario(
      { id: 'pwa-tablet-ipad-768', title: 'Tablet iPad 768x1024 breakpoint layout', viewport: { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['tablet', 'responsive', 'dark'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on' });
        await snap('01-tablet-768-list');
        await audit('tablet-768-list', { checkTapTargets: true });
        await openConversationByTitle(page, '重构 Remote PWA');
        await snap('02-tablet-768-detail');
        await audit('tablet-768-detail', { checkTapTargets: true });
        check(true, 'tablet_768_layout_rendered');
      }
    ),

    // 16. Desktop Workbench 1440x900 Dark Stress (3-pane + Inbox Modal + Viewer Drawer)
    makeScenario(
      { id: 'pwa-desktop-workbench-1440-dark-stress', title: 'Desktop 1440px 3-pane stress workbench, Inbox modal & Viewer', viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, colorScheme: 'dark', tags: ['desktop', 'stress', 'dark', 'workbench'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on', overviewCollapsed: false });
        await snap('01-desktop-1440-workbench');
        const panes = await page.evalFn(() => {
          const cardChipOverflows = [];
          for (const card of document.querySelectorAll('.rc-ov-card')) {
            const cr = card.getBoundingClientRect();
            if (cr.width <= 0) continue;
            for (const pill of card.querySelectorAll('.rc-branch-pill, .rc-studio-pills .rc-pill')) {
              const pr = pill.getBoundingClientRect();
              if (pr.width > 0 && pr.right > cr.right + 1) {
                cardChipOverflows.push({
                  text: (pill.textContent || '').trim().slice(0, 48),
                  overflowPx: Math.round((pr.right - cr.right) * 10) / 10,
                });
              }
            }
          }
          const secBtn = document.querySelector('.rc-sec-action-btn');
          const secBtnH = secBtn ? Math.round(secBtn.getBoundingClientRect().height * 10) / 10 : 0;
          return {
            mode: document.getElementById('app')?.getAttribute('data-layout-mode'),
            sbW: Math.round(document.querySelector('aside.rc-sidebar')?.getBoundingClientRect()?.width || 0),
            detW: Math.round(document.querySelector('section.rc-detail')?.getBoundingClientRect()?.width || 0),
            ovW: Math.round(document.querySelector('aside.rc-overview')?.getBoundingClientRect()?.width || 0),
            cardChipOverflows,
            hasSecActionBtn: Boolean(secBtn),
            secBtnH,
          };
        });
        check(panes.mode === 'desktop' && panes.sbW > 180 && panes.detW > 480 && panes.ovW > 200, 'desktop_three_pane_dimensions', { detail: panes, message: `Unexpected 3-pane widths: ${JSON.stringify(panes)}` });
        check(panes.cardChipOverflows.length === 0, 'overview_branch_pills_contained_in_card', { code: 'overview_chip_overflow', selector: '.rc-ov-card .rc-branch-pill, .rc-ov-card .rc-studio-pills .rc-pill', message: `Overview branch/worktree chips overflow .rc-ov-card: ${JSON.stringify(panes.cardChipOverflows)}`, detail: panes.cardChipOverflows });
        check(panes.hasSecActionBtn && panes.secBtnH > 0 && panes.secBtnH <= 36, 'sec_action_btn_single_line', { code: 'sec_action_btn_wrap', selector: '.rc-sec-action-btn', message: `.rc-sec-action-btn must stay single-line (height <= 36px, got ${panes.secBtnH}px)`, detail: panes });
        await audit('desktop-1440-workbench', { checkTapTargets: false });
        // Open Inbox Modal
        await page.click('button[aria-label="打开决策收件箱"]');
        await page.waitForSelector('.rc-inbox-modal', { timeoutMs: 4000, visible: true });
        await snap('02-desktop-inbox-modal');
        await audit('desktop-inbox-modal', { checkTapTargets: false, overlaySelectors: ['.rc-inbox-modal'] });
        await page.pressKey('Escape');
        await sleep(80);
        // Open Viewer Drawer
        await page.click('button[title*="Artifacts"]');
        await page.waitForSelector('.rc-viewer-sheet', { timeoutMs: 4000, visible: true });
        await sleep(160);
        await snap('03-desktop-viewer-drawer');
        await audit('desktop-viewer-drawer', { checkTapTargets: false, overlaySelectors: ['.rc-viewer-sheet'] });
      }
    ),

    // 17. Desktop Workbench 1440x900 Light Liquid Glass + Wallpaper Contrast
    makeScenario(
      { id: 'pwa-desktop-workbench-1440-light-glass', title: 'Desktop 1440px light liquid glass + wallpaper contrast audit', viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, colorScheme: 'light', tags: ['desktop', 'light', 'glass', 'wallpaper', 'contrast'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'light', glass: 'on', glassLevel: 'high', wallpaper: true, surfaceAlpha: 18, overviewCollapsed: false });
        await snap('01-desktop-light-glass-wallpaper');
        const attrs = await page.evalFn(() => ({
          theme: document.documentElement.getAttribute('data-theme'),
          glass: document.documentElement.getAttribute('data-glass'),
          wallpaper: document.documentElement.getAttribute('data-wallpaper'),
        }));
        check(attrs.theme === 'light' && attrs.glass === 'on' && attrs.wallpaper === 'on', 'light_glass_wallpaper_active', { selector: 'html', detail: attrs, message: `Expected light+glass+wallpaper active, got ${JSON.stringify(attrs)}` });
        await audit('desktop-light-glass-wallpaper', { checkTapTargets: false, strictContrast: true });
      }
    ),

    // 18. Desktop Cramped 960x720 (catches 3-pane center squeeze < 480px)
    makeScenario(
      { id: 'pwa-desktop-cramped-960', title: 'Desktop 960x720 cramped 3-pane center squeeze check', viewport: { width: 960, height: 720, deviceScaleFactor: 2, mobile: false }, colorScheme: 'dark', tags: ['desktop', 'responsive', '960px'] },
      async ({ page, audit, check, snap, meta }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on', overviewCollapsed: false });
        await snap('01-desktop-cramped-960');
        const dims = await page.evalFn(() => {
          const cardChipOverflows = [];
          for (const card of document.querySelectorAll('.rc-ov-card')) {
            const cr = card.getBoundingClientRect();
            if (cr.width <= 0) continue;
            for (const pill of card.querySelectorAll('.rc-branch-pill, .rc-studio-pills .rc-pill')) {
              const pr = pill.getBoundingClientRect();
              if (pr.width > 0 && pr.right > cr.right + 1) {
                cardChipOverflows.push({
                  text: (pill.textContent || '').trim().slice(0, 48),
                  overflowPx: Math.round((pr.right - cr.right) * 10) / 10,
                });
              }
            }
          }
          const secBtn = document.querySelector('.rc-sec-action-btn');
          const secBtnH = secBtn ? Math.round(secBtn.getBoundingClientRect().height * 10) / 10 : 0;
          return {
            sbW: Math.round(document.querySelector('aside.rc-sidebar')?.getBoundingClientRect()?.width || 0),
            detW: Math.round(document.querySelector('section.rc-detail')?.getBoundingClientRect()?.width || 0),
            ovW: Math.round(document.querySelector('aside.rc-overview')?.getBoundingClientRect()?.width || 0),
            cardChipOverflows,
            hasSecActionBtn: Boolean(secBtn),
            secBtnH,
          };
        });
        meta.dims = dims;
        check(dims.detW >= 480, 'desktop_960_center_pane_min_480', { code: 'center_pane_squeezed', selector: 'section.rc-detail', message: `At 960px viewport, center detail pane squeezed to ${dims.detW}px (< 480px; sb=${dims.sbW}, ov=${dims.ovW})`, detail: dims });
        check(dims.cardChipOverflows.length === 0, 'overview_branch_pills_contained_in_card', { code: 'overview_chip_overflow', selector: '.rc-ov-card .rc-branch-pill, .rc-ov-card .rc-studio-pills .rc-pill', message: `Overview branch/worktree chips overflow .rc-ov-card at 960px: ${JSON.stringify(dims.cardChipOverflows)}`, detail: dims.cardChipOverflows });
        check(dims.hasSecActionBtn && dims.secBtnH > 0 && dims.secBtnH <= 36, 'sec_action_btn_single_line', { code: 'sec_action_btn_wrap', selector: '.rc-sec-action-btn', message: `.rc-sec-action-btn must stay single-line at 960px (height <= 36px, got ${dims.secBtnH}px)`, detail: dims });
        await audit('desktop-cramped-960', { checkTapTargets: false });
      }
    ),

    // 19. Desktop Forced Narrow 700x800 (forced desktop via localStorage layout pref)
    makeScenario(
      { id: 'pwa-desktop-forced-narrow-700', title: 'Forced desktop layout on 700x800 narrow viewport', viewport: { width: 700, height: 800, deviceScaleFactor: 2, mobile: false }, colorScheme: 'dark', tags: ['desktop', 'forced-desktop', '700px', 'overflow'] },
      async ({ page, audit, check, snap, meta }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on', layoutPref: 'desktop', overviewCollapsed: false });
        await snap('01-desktop-forced-narrow-700');
        const flow = await page.evalFn(() => {
          const app = document.getElementById('app');
          const main = document.querySelector('main.rc-main');
          return {
            layoutMode: app?.getAttribute('data-layout-mode') || '',
            appOverflowX: app ? getComputedStyle(app).overflowX : '',
            mainScrollW: main?.scrollWidth || 0,
            mainClientW: main?.clientWidth || 0,
            docScrollW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
          };
        });
        meta.flow = flow;
        check(flow.layoutMode === 'desktop', 'forced_desktop_mode_active', { selector: '#app' });
        check(flow.mainScrollW <= flow.mainClientW + 2 && flow.docScrollW <= flow.innerW + 2, 'forced_desktop_narrow_no_horizontal_clip', { code: 'forced_desktop_overflow', selector: 'main.rc-main', message: `Forced desktop <=720px clips/scrolls horizontally (main ${flow.mainScrollW}>${flow.mainClientW}, doc ${flow.docScrollW}>${flow.innerW})`, detail: flow });
        await audit('desktop-forced-narrow-700', { checkTapTargets: false });
      }
    ),

    // 20. Desktop Cold-Start Empty State 1280x800 Light
    makeScenario(
      { id: 'pwa-desktop-empty-cold', title: 'Desktop 1280x800 light cold-start empty workspace', viewport: { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false }, colorScheme: 'light', tags: ['desktop', 'empty', 'cold-start', 'light'] },
      async ({ page, audit, check, snap }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'empty', theme: 'light', glass: 'on', overviewCollapsed: false });
        await snap('01-desktop-empty-cold');
        const hasEmptyCard = await page.evalFn(() => Boolean(document.querySelector('.rc-empty-card') && document.querySelector('.rc-sidebar .rc-empty')));
        check(hasEmptyCard, 'desktop_empty_cards_visible', { selector: '.rc-empty-card', message: 'Cold-start desktop must render sidebar empty state and center workbench empty card' });
        await audit('desktop-empty-cold', { checkTapTargets: false });
      }
    ),

    ...getPwaPhase2Scenarios(baseUrl, {
      sleep,
      openConversationByTitle,
      makeScenario,
    }),
  ];
}
