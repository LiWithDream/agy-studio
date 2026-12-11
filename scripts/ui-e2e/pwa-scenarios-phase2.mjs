/**
 * AGY Studio Remote Control PWA — Phase-2 Real-Chrome UI Scenarios (#21-#32)
 * (`scripts/ui-e2e/pwa-scenarios-phase2.mjs`).
 * Exercises Pair error/fingerprint checks, File upload/download, Composer slash/mentions,
 * AskQuestion multi-select, Opus Gate & Resume dual banners, Offline/Reconnect,
 * Settings palette/wallpaper/unpair, Inbox swarm_alert actions, Viewer commits & race hygiene,
 * Strict 360px tap-target ergonomics, Desktop sidebar zero-overflow, and Modal focus-trap a11y.
 */
import {
  E2E_GATEWAY_FINGERPRINT,
  E2E_TINY_PNG_BASE64,
  pairAndBootPwa,
  seedPwaStorage,
} from './pwa-harness.mjs';

async function fetchRpcLog(baseUrl, { sessionTag = '', method = '', since = 0 } = {}) {
  const qs = new URLSearchParams();
  if (sessionTag) qs.set('sessionTag', sessionTag);
  if (method) qs.set('method', method);
  if (since) qs.set('since', String(since));
  const res = await fetch(`${baseUrl}/__e2e/rpc-log?${qs.toString()}`);
  const data = await res.json().catch(() => ({ ok: false, calls: [] }));
  return Array.isArray(data?.calls) ? data.calls : [];
}

async function waitForRpcCall(baseUrl, { sessionTag = '', method = '', since = 0, predicate = null, timeoutMs = 6_000 } = {}, sleep) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const calls = await fetchRpcLog(baseUrl, { sessionTag, method, since });
    const hit = predicate ? calls.find(predicate) : calls[calls.length - 1];
    if (hit) return hit;
    await sleep(80);
  }
  return null;
}

async function wsControl(baseUrl, payload) {
  const res = await fetch(`${baseUrl}/__e2e/ws-control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json().catch(() => ({ ok: false }));
}

async function measureVisibleTapTargets(page, selectors, minPx = 32) {
  return page.evalFn(
    (sels, threshold) => {
      const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
      const isHidden = (el) => {
        let cur = el;
        while (cur && cur.nodeType === 1) {
          if (cur.hidden || cur.hasAttribute('hidden')) return true;
          const cs = getComputedStyle(cur);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
          const op = parseFloat(cs.opacity || '1');
          if (Number.isFinite(op) && op <= 0) return true;
          cur = cur.parentElement;
        }
        return false;
      };
      const pseudoHitBox = (el, cs) => {
        if (String(cs.position || 'static').toLowerCase() === 'static') return null;
        let best = null;
        for (const pseudo of ['::before', '::after']) {
          const pcs = getComputedStyle(el, pseudo);
          const content = String(pcs.content || 'none').trim().toLowerCase();
          if (!content || content === 'none' || content === 'normal') continue;
          if (String(pcs.pointerEvents || '').toLowerCase() === 'none') continue;
          if (String(pcs.position || '').toLowerCase() !== 'absolute') continue;
          if (pcs.display === 'none' || pcs.visibility === 'hidden' || pcs.visibility === 'collapse') continue;
          let pw = parseFloat(pcs.width);
          let ph = parseFloat(pcs.height);
          if (!Number.isFinite(pw) || !Number.isFinite(ph) || pw <= 0 || ph <= 0) continue;
          if (pcs.boxSizing !== 'border-box') {
            pw += (parseFloat(pcs.paddingLeft) || 0) + (parseFloat(pcs.paddingRight) || 0)
              + (parseFloat(pcs.borderLeftWidth) || 0) + (parseFloat(pcs.borderRightWidth) || 0);
            ph += (parseFloat(pcs.paddingTop) || 0) + (parseFloat(pcs.paddingBottom) || 0)
              + (parseFloat(pcs.borderTopWidth) || 0) + (parseFloat(pcs.borderBottomWidth) || 0);
          }
          if (!best || Math.min(pw, ph) > Math.min(best.w, best.h)) best = { w: pw, h: ph };
        }
        return best;
      };
      const results = {};
      for (const sel of sels) {
        const nodes = Array.from(document.querySelectorAll(sel));
        const samples = [];
        for (const el of nodes) {
          if (isHidden(el)) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const cs = getComputedStyle(el);
          const pb = pseudoHitBox(el, cs);
          const effW = pb && pb.w >= threshold && pb.h >= threshold ? Math.max(r.width, pb.w) : r.width;
          const effH = pb && pb.w >= threshold && pb.h >= threshold ? Math.max(r.height, pb.h) : r.height;
          const minDim = Math.min(effW, effH);
          samples.push({
            width: round1(effW),
            height: round1(effH),
            minDim: round1(minDim),
            text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 32),
          });
        }
        const failing = samples.filter((s) => s.minDim < threshold);
        const worst = samples.reduce((acc, cur) => (!acc || cur.minDim < acc.minDim ? cur : acc), null);
        results[sel] = { count: samples.length, failingCount: failing.length, worst, failing: failing.slice(0, 4) };
      }
      return results;
    },
    selectors,
    minPx
  );
}

async function probeModalKeyboardCycle(page, modalSelector, sleep) {
  const prep = await page.evalFn((sel) => {
    const modal = document.querySelector(sel);
    if (!modal) return { found: false, focusableCount: 0, autoFocusedInside: false };
    const focusableSel = 'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const focusables = Array.from(modal.querySelectorAll(focusableSel)).filter((el) => {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const autoFocusedInside = Boolean(document.activeElement && modal.contains(document.activeElement));
    if (!autoFocusedInside && focusables[0]) focusables[0].focus();
    return { found: true, focusableCount: focusables.length, autoFocusedInside };
  }, modalSelector);
  if (!prep.found || prep.focusableCount === 0) {
    return { ...prep, steps: 0, visitedCount: 0, escapedSteps: [] };
  }
  const steps = Math.min(prep.focusableCount + 2, 12);
  const visited = new Set();
  const escapedSteps = [];
  for (let i = 0; i < steps; i += 1) {
    await page.pressKey('Tab');
    await sleep(30);
    const snap = await page.evalFn((sel) => {
      const modal = document.querySelector(sel);
      const ae = document.activeElement;
      const inside = Boolean(modal && ae && modal.contains(ae));
      const tag = ae ? String(ae.tagName || '').toLowerCase() : 'none';
      const cls = ae && typeof ae.className === 'string' ? ae.className.split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
      const label = ae ? (ae.getAttribute('aria-label') || ae.textContent || ae.getAttribute('placeholder') || '').trim().slice(0, 28) : '';
      return { inside, desc: `${tag}${cls ? `.${cls}` : ''}${label ? `(${label})` : ''}` };
    }, modalSelector);
    if (snap.inside) visited.add(snap.desc);
    else escapedSteps.push({ step: i + 1, active: snap.desc });
  }
  return { ...prep, steps, visitedCount: visited.size, escapedSteps };
}

export function getPwaPhase2Scenarios(
  baseUrl,
  { sleep, openConversationByTitle, makeScenario }
) {
  return [
    // 21. Pair View — Invalid Code Error (401), 64-Hex Proxy Token Warning & Fingerprint Toggle
    makeScenario(
      { id: 'pwa-pair-errors-and-fingerprint', title: 'Pair View 401 error, 64-hex proxy-token warning & fingerprint toggle', viewport: { width: 375, height: 667, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['pair', 'errors', 'fingerprint', 'mobile', 'dark'] },
      async ({ page, audit, check, snap, meta }) => {
        await seedPwaStorage(page, baseUrl, { theme: 'dark', glass: 'on' });
        await page.goto(`${baseUrl}/?turbo=0`, { waitAfterLoadMs: 120 });
        await page.waitForSelector('#rc-pair-code', { timeoutMs: 8_000, visible: true });
        await page.waitForFn(
          () => {
            const btn = document.querySelector('.rc-meta-row button.rc-mono');
            const t = (btn?.textContent || '').trim();
            return Boolean(t && t !== '未知' && !t.includes('检测'));
          },
          { timeoutMs: 6_000 }
        );
        // 1. Fingerprint short -> full -> short toggle
        const fpBefore = await page.evalFn(() => (document.querySelector('.rc-meta-row button.rc-mono')?.textContent || '').trim());
        await page.click('.rc-meta-row button.rc-mono');
        await sleep(80);
        const fpExpanded = await page.evalFn(() => (document.querySelector('.rc-meta-row button.rc-mono')?.textContent || '').trim());
        await snap('01-pair-fingerprint-expanded');
        check(
          fpBefore !== fpExpanded && fpExpanded === E2E_GATEWAY_FINGERPRINT,
          'pair_fingerprint_toggles_full_value',
          { selector: '.rc-meta-row button.rc-mono', message: `Expected full fingerprint "${E2E_GATEWAY_FINGERPRINT}", got before="${fpBefore}" expanded="${fpExpanded}"` }
        );
        await page.click('.rc-meta-row button.rc-mono');
        await sleep(60);
        const fpCollapsed = await page.evalFn(() => (document.querySelector('.rc-meta-row button.rc-mono')?.textContent || '').trim());
        check(fpCollapsed === fpBefore, 'pair_fingerprint_toggles_back_short', { selector: '.rc-meta-row button.rc-mono', message: `Expected fingerprint to toggle back to "${fpBefore}", got "${fpCollapsed}"` });

        // 2. 64-hex synthetic proxy token warning in #rc-pair-code
        const syntheticProxyHex = '0123456789abcdef'.repeat(4);
        await page.evalFn((val) => {
          const inp = document.getElementById('rc-pair-code');
          if (!inp) return;
          inp.value = val;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        }, syntheticProxyHex);
        await sleep(80);
        const proxyWarn = await page.evalFn(() => {
          const w = document.getElementById('rc-pair-code-warn');
          return {
            visible: Boolean(w && !w.classList.contains('rc-hidden')),
            text: (w?.textContent || '').trim(),
            submitDisabled: Boolean(document.getElementById('rc-pair-submit')?.disabled),
          };
        });
        await snap('02-pair-proxy-token-warn');
        check(
          proxyWarn.visible && proxyWarn.text.includes('64 位反代代理密钥') && proxyWarn.submitDisabled,
          'pair_64hex_proxy_token_warning_blocks_submit',
          { selector: '#rc-pair-code-warn', detail: proxyWarn, message: `Expected 64-hex proxy-token warning & disabled submit, got ${JSON.stringify(proxyWarn)}` }
        );

        // 3. Invalid 16-char pairing code -> HTTP 401 error banner
        await page.evalFn(() => {
          const inp = document.getElementById('rc-pair-code');
          if (!inp) return;
          inp.value = 'INVALID000000000';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await sleep(80);
        await page.click('#rc-pair-submit');
        const errShown = await page.waitForFn(
          () => {
            const el = document.querySelector('form.rc-pair-card > .rc-error-banner:not(#rc-pair-code-warn)');
            return Boolean(el && (el.textContent || '').includes('配对码不正确'));
          },
          { timeoutMs: 8_000 }
        );
        const errText = await page.evalFn(() => (document.querySelector('form.rc-pair-card > .rc-error-banner:not(#rc-pair-code-warn)')?.textContent || '').trim());
        meta.pairError = { fpBefore, fpExpanded, proxyWarn, errText };
        await snap('03-pair-invalid-code-401');
        check(errShown, 'pair_invalid_code_401_error_rendered', { selector: 'form.rc-pair-card > .rc-error-banner', message: `Expected 401 invalid pairing code error banner, got "${errText}"` });
        await audit('pair-errors-and-fingerprint', { ignoreRequestPatterns: ['/api/pair/complete'] });
      }
    ),

    // 22. File Upload (PNG + .txt), Media Chip Preview, Send & Download Link
    makeScenario(
      { id: 'pwa-file-upload-preview-download', title: 'File upload PNG + .txt preview, send reply & download link', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['files', 'upload', 'download', 'media', 'mobile'] },
      async ({ page, audit, check, snap, meta }) => {
        const { sessionTag } = await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on' });
        const opened = await openConversationByTitle(page, '重构 Remote PWA');
        check(opened, 'file_upload_convo_opened');

        // Attach valid 16x16 PNG to image input via DataTransfer
        await page.evalFn((b64) => {
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          const file = new File([bytes], 'e2e-preview.png', { type: 'image/png' });
          const dt = new DataTransfer();
          dt.items.add(file);
          const inp = document.querySelector('input[type="file"][accept="image/png,image/jpeg,image/webp,image/gif"]');
          if (!inp) throw new Error('image file input missing');
          inp.files = dt.files;
          inp.dispatchEvent(new Event('change', { bubbles: true }));
        }, E2E_TINY_PNG_BASE64);

        const imgChipReady = await page.waitForFn(
          () => {
            const img = document.querySelector('.rc-media-chip img.rc-media-thumb');
            return Boolean(img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0);
          },
          { timeoutMs: 8_000 }
        );
        check(imgChipReady, 'png_media_thumb_loaded', { selector: '.rc-media-chip img.rc-media-thumb', message: 'Inline PNG thumbnail must render with naturalWidth > 0' });

        // Attach .txt file to */* input -> triggers file.uploadTicket + POST /api/files/upload
        await page.evalFn(() => {
          const txtFile = new File(['AGY Studio E2E upload test payload\nline 2\n'], 'e2e-notes.txt', { type: 'text/plain' });
          const dt = new DataTransfer();
          dt.items.add(txtFile);
          const inp = document.querySelector('input[type="file"][accept="*/*"]');
          if (!inp) throw new Error('generic file input missing');
          inp.files = dt.files;
          inp.dispatchEvent(new Event('change', { bubbles: true }));
        });

        const fileChipReady = await page.waitForFn(
          () => {
            const chip = document.querySelector('.rc-media-chip.is-file:not(.is-uploading)');
            return Boolean(chip && (chip.textContent || '').includes('e2e-notes.txt'));
          },
          { timeoutMs: 8_000 }
        );
        check(fileChipReady, 'txt_file_chip_uploaded', { selector: '.rc-media-chip.is-file', message: 'Uploaded .txt file chip must complete upload and display filename' });
        await snap('01-file-upload-chips-preview');
        const previewAudit = await audit('file-upload-preview');
        check(
          !(previewAudit.issues || []).some((i) => i.code === 'broken_media'),
          'file_upload_preview_zero_broken_media',
          { code: 'broken_media', selector: '.rc-media-strip', message: 'Media preview strip must have broken_media: 0' }
        );

        // Send message with both attachments and verify mock reply + download link
        const sendSince = Date.now();
        await page.type('textarea.rc-composer-input', '请核对附件图片与文本日志');
        await sleep(60);
        await page.click('.rc-send-btn');

        const uploadRpc = await waitForRpcCall(baseUrl, { sessionTag, method: 'file.uploadTicket', timeoutMs: 6_000 }, sleep);
        const sendRpc = await waitForRpcCall(baseUrl, { sessionTag, method: 'convo.send', since: sendSince - 1000, timeoutMs: 8_000 }, sleep);
        check(Boolean(uploadRpc?.ok), 'file_upload_ticket_rpc_dispatched', { message: 'Expected file.uploadTicket RPC in /__e2e/rpc-log' });
        check(Boolean(sendRpc?.ok), 'convo_send_with_attachments_dispatched', { message: 'Expected convo.send RPC in /__e2e/rpc-log' });

        const dlLinkReady = await page.waitForFn(
          () => {
            const btns = Array.from(document.querySelectorAll('button.rc-md-file-dl'));
            return btns.some((b) => (b.textContent || '').includes('sample-preview.png'));
          },
          { timeoutMs: 8_000 }
        );
        check(dlLinkReady, 'reply_download_link_rendered', { selector: 'button.rc-md-file-dl', message: 'Assistant reply must render sample-preview.png download button' });

        // Click download button and verify file.downloadTicket RPC succeeds
        const dlSince = Date.now();
        await page.evalFn(() => {
          const btn = Array.from(document.querySelectorAll('button.rc-md-file-dl')).find((b) => (b.textContent || '').includes('sample-preview.png'));
          if (btn) btn.click();
        });
        const dlRpc = await waitForRpcCall(baseUrl, { sessionTag, method: 'file.downloadTicket', since: dlSince - 500, timeoutMs: 6_000 }, sleep);
        check(Boolean(dlRpc?.ok), 'file_download_ticket_rpc_dispatched', { selector: 'button.rc-md-file-dl', message: 'Clicking reply download link must dispatch file.downloadTicket RPC' });
        await sleep(160);
        await snap('02-file-upload-sent-and-download');
        const postAudit = await audit('file-upload-sent-reply');
        const brokenMediaCount = (postAudit.issues || []).filter((i) => i.code === 'broken_media').length;
        meta.fileTransfer = { uploadRpc: Boolean(uploadRpc?.ok), sendRpc: Boolean(sendRpc?.ok), dlRpc: Boolean(dlRpc?.ok), brokenMediaCount };
        check(brokenMediaCount === 0, 'file_upload_sent_zero_broken_media', { code: 'broken_media', message: `Expected broken_media: 0, got ${brokenMediaCount}` });
      }
    ),

    // 23. Composer Slash Bar Filter/Pick, Safe `@` Typing & Context Popover Clamping/Escape
    makeScenario(
      { id: 'pwa-composer-slash-and-mentions', title: 'Mobile 375x667 slash bar filter/pick, @ typing safety & ctx popover bounds', viewport: { width: 375, height: 667, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['composer', 'slash', 'mentions', 'popovers', 'mobile'] },
      async ({ page, audit, check, snap, meta }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on' });
        await openConversationByTitle(page, '重构 Remote PWA');

        // 1. Type '/' -> .rc-slash-bar opens with .rc-slash-chip items
        await page.type('textarea.rc-composer-input', '/');
        const slashOpen = await page.waitForSelector('.rc-slash-bar:not(.rc-hidden) .rc-slash-chip', { timeoutMs: 4_000, visible: true });
        const allCount = await page.evalFn(() => document.querySelectorAll('.rc-slash-bar .rc-slash-chip').length);
        await snap('01-composer-slash-all');
        check(slashOpen && allCount >= 4, 'slash_bar_lists_commands', { selector: '.rc-slash-bar', message: `Expected >=4 .rc-slash-chip items on "/", got ${allCount}` });

        // 2. Filter with '/pl' -> narrows to /plan
        await page.type('textarea.rc-composer-input', 'pl');
        await sleep(80);
        const filtered = await page.evalFn(() => {
          const chips = Array.from(document.querySelectorAll('.rc-slash-bar .rc-slash-chip'));
          return chips.map((c) => (c.querySelector('.rc-slash-cmd')?.textContent || c.textContent || '').trim());
        });
        await snap('02-composer-slash-filtered');
        check(filtered.length === 1 && filtered[0] === '/plan', 'slash_bar_filters_to_plan', { selector: '.rc-slash-chip', detail: filtered, message: `Expected single filtered /plan chip, got ${JSON.stringify(filtered)}` });
        await audit('composer-slash-bar', { overlaySelectors: ['.rc-slash-bar:not(.rc-hidden)'] });

        // 3. Pick chip -> fills '/plan ' and hides slash bar
        await page.click('.rc-slash-bar .rc-slash-chip');
        await sleep(80);
        const afterPick = await page.evalFn(() => ({
          val: document.querySelector('textarea.rc-composer-input')?.value || '',
          barHidden: Boolean(document.querySelector('.rc-slash-bar')?.classList.contains('rc-hidden')),
        }));
        check(afterPick.val === '/plan ' && afterPick.barHidden, 'slash_chip_pick_inserts_command', { selector: 'textarea.rc-composer-input', detail: afterPick, message: `Expected value "/plan " and hidden slash bar, got ${JSON.stringify(afterPick)}` });

        // 4. Type '@' path safely without errors or stray popover
        await page.type('textarea.rc-composer-input', '@remote/pwa/src/composer-bar.mjs ');
        await sleep(80);
        const mentionVal = await page.evalFn(() => document.querySelector('textarea.rc-composer-input')?.value || '');
        check(mentionVal.includes('@remote/pwa/src/composer-bar.mjs'), 'at_mention_text_preserved_safely', { selector: 'textarea.rc-composer-input', message: `Unexpected composer text after @ typing: "${mentionVal}"` });

        // 5. Open .rc-ctx-popover, verify viewport clamping, no occlusion & Escape dismissal
        await page.click('.rc-ctx-pill');
        const ctxOpen = await page.waitForSelector('.rc-ctx-popover:not(.rc-hidden)', { timeoutMs: 3_000, visible: true });
        check(ctxOpen, 'ctx_popover_opens', { selector: '.rc-ctx-popover' });
        const ctxBounds = await page.evalFn(() => {
          const el = document.querySelector('.rc-ctx-popover');
          const r = el ? el.getBoundingClientRect() : null;
          return r ? { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), vw: window.innerWidth, vh: window.innerHeight } : null;
        });
        meta.composerSlash = { allCount, filtered, afterPick, ctxBounds };
        check(
          Boolean(ctxBounds && ctxBounds.left >= -1 && ctxBounds.top >= -1 && ctxBounds.right <= ctxBounds.vw + 1 && ctxBounds.bottom <= ctxBounds.vh + 1),
          'ctx_popover_clamped_in_viewport',
          { code: 'popover_viewport_clip', selector: '.rc-ctx-popover', detail: ctxBounds, message: `.rc-ctx-popover exceeded 375x667 viewport: ${JSON.stringify(ctxBounds)}` }
        );
        await snap('03-composer-ctx-popover');
        await audit('composer-ctx-popover-mobile', { overlaySelectors: ['.rc-ctx-popover:not(.rc-hidden)'] });

        await page.pressKey('Escape');
        await sleep(100);
        const ctxClosed = await page.evalFn(() => Boolean(document.querySelector('.rc-ctx-popover')?.classList.contains('rc-hidden')));
        check(ctxClosed, 'ctx_popover_closes_on_escape', { selector: '.rc-ctx-popover', message: 'Escape did not dismiss .rc-ctx-popover' });
      }
    ),

    // 24. AskQuestion Multi-Select Toggle + Write-In Input + Submit -> RPC Log Verification
    makeScenario(
      { id: 'pwa-askquestion-multiselect-submit', title: 'AskQuestion multi-select toggle, custom write-in & convo.approve submit', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['askquestion', 'waiting', 'multiselect', 'rpc', 'mobile'] },
      async ({ page, audit, check, snap, meta }) => {
        const { sessionTag } = await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on' });
        const opened = await openConversationByTitle(page, '等待确认');
        check(opened, 'ask_multi_convo_opened');
        const hasAsk = await page.waitForSelector('.rc-ask-card', { timeoutMs: 5_000, visible: true });
        check(hasAsk, 'ask_multi_card_visible', { selector: '.rc-ask-card' });

        // Q1 (single-select): pick recommended opt-1
        await page.click('.rc-ask-option[data-option-id="opt-1"]');
        // Q2 (multi-select): toggle opt-a and opt-b both ON, test toggle off & back on
        await page.click('.rc-ask-option[data-option-id="opt-a"]');
        await page.click('.rc-ask-option[data-option-id="opt-b"]');
        await page.click('.rc-ask-option[data-option-id="opt-b"]');
        await page.click('.rc-ask-option[data-option-id="opt-b"]');
        await sleep(60);

        // Fill custom write-in input on Q2
        const customText = '补充检查 360px 竖屏对比度';
        const filledWriteIn = await page.evalFn((txt) => {
          const qs = document.querySelectorAll('.rc-ask-card .rc-ask-q');
          const inp = qs[1]?.querySelector('input.rc-ask-writein');
          if (!inp) return false;
          inp.focus();
          inp.value = txt;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        }, customText);
        check(filledWriteIn, 'ask_multi_writein_filled', { selector: '.rc-ask-writein', message: 'Expected custom write-in input on Q2' });

        const preState = await page.evalFn(() => ({
          opt1: document.querySelector('.rc-ask-option[data-option-id="opt-1"]')?.getAttribute('aria-pressed'),
          optA: document.querySelector('.rc-ask-option[data-option-id="opt-a"]')?.getAttribute('aria-pressed'),
          optB: document.querySelector('.rc-ask-option[data-option-id="opt-b"]')?.getAttribute('aria-pressed'),
          submitDisabled: Boolean(document.querySelector('.rc-ask-submit')?.disabled),
        }));
        check(
          preState.opt1 === 'true' && preState.optA === 'true' && preState.optB === 'true' && !preState.submitDisabled,
          'ask_multi_options_toggled_and_submit_ready',
          { selector: '.rc-ask-card', detail: preState, message: `Expected opt-1, opt-a, opt-b all pressed & submit enabled, got ${JSON.stringify(preState)}` }
        );
        await snap('01-askquestion-multiselect-filled');
        await audit('askquestion-multiselect-before-submit', { strictContrast: true });

        const submitSince = Date.now();
        await page.click('.rc-ask-submit');
        const approveRpc = await waitForRpcCall(baseUrl, { sessionTag, method: 'convo.approve', since: submitSince - 500, timeoutMs: 8_000 }, sleep);
        meta.approveRpc = approveRpc || null;

        const answers = Array.isArray(approveRpc?.params?.answers) ? approveRpc.params.answers : [];
        const q1Ids = Array.isArray(answers[0]?.selectedOptionIds) ? answers[0].selectedOptionIds : [];
        const q2Ids = Array.isArray(answers[1]?.selectedOptionIds) ? answers[1].selectedOptionIds : [];
        const q2WriteIn = String(answers[1]?.writeInResponse || '');
        check(
          Boolean(approveRpc?.ok) &&
            approveRpc?.params?.decision === 'answer_question' &&
            q1Ids.includes('opt-1') &&
            q2Ids.includes('opt-a') &&
            q2Ids.includes('opt-b') &&
            q2WriteIn === customText,
          'ask_multi_convo_approve_rpc_payload_verified',
          { selector: '.rc-ask-submit', detail: approveRpc?.params || null, message: `Unexpected convo.approve RPC payload: ${JSON.stringify(approveRpc?.params || null)}` }
        );

        const cardDismissed = await page.waitForFn(() => !document.querySelector('.rc-ask-card'), { timeoutMs: 6_000 });
        check(cardDismissed, 'ask_card_clears_after_submit', { selector: '.rc-ask-card', message: 'AskQuestion card should clear after convo.approve succeeds' });
        await sleep(120);
        await snap('02-askquestion-submitted');
        await audit('askquestion-multiselect-after-submit');
      }
    ),

    // 25. Opus Gate & Interrupted Resume Dual Banners — Dark/Light Audit + RPC Dispatch
    makeScenario(
      { id: 'pwa-opus-gate-and-resume-actions', title: 'Dual Resume + Opus Gate banners in dark/light & RPC dispatch', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['opus-gate', 'resume', 'banners', 'dark', 'light', 'rpc'] },
      async ({ page, audit, check, snap, meta }) => {
        const { sessionTag } = await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on' });
        const opened = await openConversationByTitle(page, '中断续跑与 Opus Gate 双横幅压测');
        check(opened, 'stress_resume_convo_opened');

        const dualReady = await page.waitForFn(
          () => {
            const resCard = document.querySelector('.rc-resume-card:not(.rc-hidden)');
            const opusCard = document.querySelector('.rc-opus-card:not(.rc-hidden)');
            return Boolean(
              resCard &&
              opusCard &&
              resCard.querySelector('.rc-resume-actions button') &&
              opusCard.querySelector('.rc-opus-review-btn') &&
              opusCard.querySelector('.rc-opus-alt-btn') &&
              opusCard.querySelector('.rc-opus-dismiss-btn')
            );
          },
          { timeoutMs: 8_000 }
        );
        check(dualReady, 'dual_resume_and_opus_banners_visible', { selector: '.rc-resume-card, .rc-opus-card', message: 'Both .rc-resume-card and .rc-opus-card must render on stressResume conversation' });
        await snap('01-dual-banners-dark');
        await audit('dual-banners-dark', { colorScheme: 'dark', strictContrast: true });

        // Switch theme to light via mobile detail conn-pill -> Settings -> Appearance -> Light
        await page.click('.rc-detail-conn-pill');
        await page.waitForSelector('.rc-more-sheet', { timeoutMs: 4_000, visible: true });
        await page.click('.rc-more-dir-item[data-more-section="appearance"]');
        await sleep(100);
        await page.click('.rc-theme-seg-btn[data-theme-opt="light"]');
        await page.emulateMedia({ colorScheme: 'light' });
        await page.pressKey('Escape');
        await sleep(140);
        const lightTheme = await page.evalFn(() => document.documentElement.getAttribute('data-theme'));
        check(lightTheme === 'light', 'dual_banners_switched_to_light', { selector: 'html', message: `Expected data-theme=light, got ${lightTheme}` });
        await snap('02-dual-banners-light');
        await audit('dual-banners-light', { colorScheme: 'light', strictContrast: true });

        // Click Resume action -> verify convo.resume RPC & banner hide
        const resumeSince = Date.now();
        await page.click('.rc-resume-actions button');
        const resumeRpc = await waitForRpcCall(baseUrl, { sessionTag, method: 'convo.resume', since: resumeSince - 500, timeoutMs: 8_000 }, sleep);
        check(Boolean(resumeRpc?.ok), 'convo_resume_rpc_dispatched', { selector: '.rc-resume-actions button', message: 'Clicking Resume must dispatch convo.resume RPC' });
        const resumeCleared = await page.waitForFn(() => Boolean(document.querySelector('.rc-resume-card')?.classList.contains('rc-hidden')), { timeoutMs: 6_000 });
        check(resumeCleared, 'resume_banner_clears_after_click', { selector: '.rc-resume-card' });

        // Click Opus Dismiss action -> verify opus.dismiss RPC & banner hide
        const opusSince = Date.now();
        await page.click('.rc-opus-dismiss-btn');
        const opusRpc = await waitForRpcCall(baseUrl, { sessionTag, method: 'opus.dismiss', since: opusSince - 500, timeoutMs: 8_000 }, sleep);
        meta.rpcs = { resume: resumeRpc?.params || null, opusDismiss: opusRpc?.params || null };
        check(Boolean(opusRpc?.ok), 'opus_dismiss_rpc_dispatched', { selector: '.rc-opus-dismiss-btn', message: 'Clicking Opus dismiss must dispatch opus.dismiss RPC' });
        const opusCleared = await page.waitForFn(() => Boolean(document.querySelector('.rc-opus-card')?.classList.contains('rc-hidden')), { timeoutMs: 6_000 });
        check(opusCleared, 'opus_banner_clears_after_dismiss', { selector: '.rc-opus-card' });
        await sleep(100);
        await snap('03-dual-banners-cleared');
      }
    ),

    // 26. Offline / Reconnecting Banner Geometry & Online Recovery
    makeScenario(
      { id: 'pwa-offline-reconnect-banner', title: 'Offline/reconnecting banner non-overlap & online recovery', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['ws', 'offline', 'reconnect', 'banner', 'mobile'] },
      async ({ page, audit, check, snap, meta }) => {
        const { sessionTag } = await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on' });
        await openConversationByTitle(page, '重构 Remote PWA');

        // Force WS disconnect and hold next welcome handshake so reconnecting banner stays visible
        const discRes = await wsControl(baseUrl, { sessionTag, action: 'disconnect', holdWelcome: true });
        check(Boolean(discRes?.ok && discRes.closedCount >= 1), 'ws_disconnect_triggered', { detail: discRes, message: `Expected active WS socket to close, got ${JSON.stringify(discRes)}` });

        const bannerVisible = await page.waitForSelector('.rc-notice-bar:not(.rc-hidden)', { timeoutMs: 6_000, visible: true });
        check(bannerVisible, 'reconnect_banner_visible', { selector: '.rc-notice-bar', message: 'Disconnecting WS must display .rc-notice-bar' });
        await sleep(140);

        const geom = await page.evalFn(() => {
          const nb = document.querySelector('.rc-notice-bar');
          const head = document.querySelector('.rc-detail-head');
          const comp = document.querySelector('.rc-composer-card');
          const nr = nb ? nb.getBoundingClientRect() : null;
          const hr = head ? head.getBoundingClientRect() : null;
          const cr = comp ? comp.getBoundingClientRect() : null;
          const overlaps = (a, b) => Boolean(a && b && a.width > 0 && b.width > 0 && a.left < b.right && a.right > b.left && a.top < b.bottom - 1 && a.bottom > b.top + 1);
          return {
            bannerText: (nb?.textContent || '').trim(),
            hasReconnectBtn: Boolean(nb?.querySelector('button')),
            bannerRect: nr ? { top: Math.round(nr.top), bottom: Math.round(nr.bottom), height: Math.round(nr.height) } : null,
            headRect: hr ? { top: Math.round(hr.top), bottom: Math.round(hr.bottom) } : null,
            composerRect: cr ? { top: Math.round(cr.top), bottom: Math.round(cr.bottom) } : null,
            overlapsHeader: overlaps(nr, hr),
            overlapsComposer: overlaps(nr, cr),
          };
        });
        meta.offlineGeom = geom;
        check(
          Boolean(geom.bannerRect && geom.bannerRect.height > 0 && !geom.overlapsHeader && !geom.overlapsComposer && geom.hasReconnectBtn),
          'reconnect_banner_no_header_or_composer_overlap',
          { code: 'banner_overlap', selector: '.rc-notice-bar', detail: geom, message: `Reconnect banner overlapped header/composer or missing button: ${JSON.stringify(geom)}` }
        );
        await snap('01-offline-reconnect-banner');
        await audit('offline-reconnect-banner');

        // Resume gateway welcome & click reconnect button if still shown
        await wsControl(baseUrl, { sessionTag, action: 'resume' });
        await page.evalFn(() => {
          const btn = document.querySelector('.rc-notice-bar:not(.rc-hidden) button');
          if (btn) btn.click();
        });
        const recovered = await page.waitForFn(
          () => {
            const dot = document.querySelector('.rc-brand-dot');
            const nb = document.querySelector('.rc-notice-bar');
            return Boolean(dot && dot.getAttribute('data-state') === 'connected' && nb?.classList.contains('rc-hidden'));
          },
          { timeoutMs: 8_000 }
        );
        check(recovered, 'ws_recovered_online_and_banner_hidden', { selector: '.rc-brand-dot', message: 'Expected WS to reconnect and hide .rc-notice-bar' });
        await sleep(120);
        await snap('02-online-recovered');
        await audit('online-recovered');
      }
    ),

    // 27. Settings — Palette Swatch, Wallpaper Tile, Composer Footer Switches, Escape Cancel & Unpair
    makeScenario(
      { id: 'pwa-settings-palette-wallpaper-session', title: 'Settings palette, wallpaper, composerFooter switches & unpair flow', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['settings', 'palette', 'wallpaper', 'session', 'unpair', 'mobile'] },
      async ({ page, audit, check, snap, meta }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on' });
        await page.click('button[aria-label="更多选项"]');
        await page.waitForSelector('.rc-more-sheet', { timeoutMs: 4_000, visible: true });

        // 1. Appearance -> Palette swatch click
        await page.click('.rc-more-dir-item[data-more-section="appearance"]');
        await sleep(100);
        const paletteOpened = await page.evalFn(() => {
          const row = Array.from(document.querySelectorAll('.rc-more-sheet button.rc-more-item')).find((b) => (b.textContent || '').includes('配色主题'));
          if (!row) return false;
          row.click();
          return true;
        });
        check(paletteOpened, 'settings_palette_section_opened', { selector: '.rc-more-sheet' });
        await page.waitForSelector('.rc-palette-swatches', { timeoutMs: 3_000, visible: true });
        const palRes = await page.evalFn(() => {
          const prev = document.documentElement.getAttribute('data-palette') || '';
          const btn = Array.from(document.querySelectorAll('.rc-more-sheet button.rc-more-item[aria-pressed="false"]')).find((b) => b.querySelector('.rc-palette-swatches'));
          if (!btn) return { clicked: false, prev, next: prev };
          btn.click();
          return { clicked: true, prev, next: document.documentElement.getAttribute('data-palette') || '' };
        });
        await sleep(100);
        await snap('01-settings-palette');
        check(palRes.clicked && palRes.next !== palRes.prev, 'palette_swatch_updates_theme', { selector: '.rc-palette-swatches', detail: palRes, message: `Expected palette swatch click to update data-palette: ${JSON.stringify(palRes)}` });
        await audit('settings-palette', { overlaySelectors: ['.rc-more-sheet'] });
        await page.click('.rc-more-back-btn');
        await sleep(80);

        // 2. Appearance -> Wallpaper tile wp-01 + custom file input presence
        await page.click('.rc-more-dir-item[data-more-section="wallpaper"]');
        await page.waitForSelector('.rc-wp-tile[data-wp-id="wp-01"]', { timeoutMs: 3_000, visible: true });
        await page.click('.rc-wp-tile[data-wp-id="wp-01"]');
        await sleep(120);
        const wpRes = await page.evalFn(() => ({
          pressed: document.querySelector('.rc-wp-tile[data-wp-id="wp-01"]')?.getAttribute('aria-pressed'),
          htmlWp: document.documentElement.getAttribute('data-wallpaper'),
          hasFileInput: Boolean(document.querySelector('.rc-wp-grid-wrap input[type="file"]')),
        }));
        await snap('02-settings-wallpaper-wp01');
        check(wpRes.pressed === 'true' && wpRes.htmlWp === 'on' && wpRes.hasFileInput, 'wallpaper_wp01_applied', { selector: '.rc-wp-tile[data-wp-id="wp-01"]', detail: wpRes, message: `Wallpaper tile wp-01 did not activate cleanly: ${JSON.stringify(wpRes)}` });
        await audit('settings-wallpaper-wp01', { overlaySelectors: ['.rc-more-sheet'] });
        await page.click('.rc-more-back-btn');
        await sleep(80);

        // 3. Appearance -> composerFooter (3 role="switch" controls)
        await page.click('.rc-more-dir-item[data-more-section="composerFooter"]');
        await page.waitForSelector('.rc-more-sheet [role="switch"]', { timeoutMs: 3_000, visible: true });
        const swBefore = await page.evalFn(() => Array.from(document.querySelectorAll('.rc-more-sheet [role="switch"]')).map((s) => s.getAttribute('aria-checked')));
        await page.click('.rc-more-sheet [role="switch"]');
        await sleep(100);
        const swAfter = await page.evalFn(() => Array.from(document.querySelectorAll('.rc-more-sheet [role="switch"]')).map((s) => s.getAttribute('aria-checked')));
        await snap('03-settings-composer-footer');
        check(swBefore.length === 3 && swAfter[0] !== swBefore[0], 'composer_footer_switches_toggle', { selector: '.rc-more-sheet [role="switch"]', detail: { swBefore, swAfter }, message: `Expected 3 composerFooter switches and toggle change: ${JSON.stringify({ swBefore, swAfter })}` });
        await audit('settings-composer-footer', { overlaySelectors: ['.rc-more-sheet'] });

        // Back to root -> Session -> Escape cancel (stays paired)
        await page.click('.rc-more-back-btn');
        await sleep(60);
        await page.click('.rc-more-back-btn');
        await sleep(60);
        await page.click('.rc-more-dir-item[data-more-section="session"]');
        await page.waitForSelector('.rc-more-item.is-danger', { timeoutMs: 3_000, visible: true });
        await snap('04-settings-session');
        await page.pressKey('Escape');
        await sleep(100);
        const canceledState = await page.evalFn(() => ({
          menuHidden: Boolean(document.querySelector('.rc-more-menu')?.classList.contains('rc-hidden')),
          stillPaired: Boolean(document.querySelector('.rc-topbar')) && !document.querySelector('form.rc-pair-card'),
        }));
        check(canceledState.menuHidden && canceledState.stillPaired, 'session_escape_cancels_without_unpair', { detail: canceledState });

        // 4. Reopen -> Session -> click .rc-more-item.is-danger -> returns cleanly to form.rc-pair-card
        await page.click('button[aria-label="更多选项"]');
        await page.waitForSelector('.rc-more-dir-item[data-more-section="session"]', { timeoutMs: 3_000, visible: true });
        await page.click('.rc-more-dir-item[data-more-section="session"]');
        await page.waitForSelector('.rc-more-item.is-danger', { timeoutMs: 3_000, visible: true });
        await page.click('.rc-more-item.is-danger');
        const unpaired = await page.waitForSelector('form.rc-pair-card', { timeoutMs: 8_000, visible: true });
        meta.settingsFlow = { palRes, wpRes, swBefore, swAfter, unpaired };
        await snap('05-unpaired-pair-card');
        check(unpaired, 'unpair_returns_to_pair_card', { selector: 'form.rc-pair-card', message: 'Clicking unpair must return cleanly to form.rc-pair-card' });
        await audit('settings-after-unpair');
      }
    ),

    // 28. Inbox — Swarm Alert Badge/Contrast/Layout & Receipt/Jump Actions
    makeScenario(
      { id: 'pwa-inbox-swarm-alerts-actions', title: 'Inbox swarm_alert badge, contrast, layout & action buttons', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['inbox', 'swarm_alert', 'contrast', 'mobile'] },
      async ({ page, audit, check, snap, meta }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on' });
        await page.click('nav.rc-mobile-nav button:nth-child(2)');
        await page.waitForSelector('article.rc-inbox-card', { timeoutMs: 6_000, visible: true });
        await page.click('[data-rc-inbox-filter="alerts"]');
        await sleep(100);

        const alertProbe = await page.evalFn(() => {
          const cards = Array.from(document.querySelectorAll('article.rc-inbox-card'));
          const card = cards.find((c) => Boolean(c.querySelector('.rc-inbox-kind-pill[data-tone="alert"]')));
          if (!card) return { found: false };
          const r = card.getBoundingClientRect();
          return {
            found: true,
            badgeText: (card.querySelector('.rc-inbox-kind-pill[data-tone="alert"]')?.textContent || '').trim(),
            collisionTag: (card.querySelector('.rc-inbox-tag[data-tone="danger"]')?.textContent || '').trim(),
            fileChipCount: card.querySelectorAll('.rc-inbox-file-chip').length,
            hasJumpBtn: Boolean(card.querySelector('button[data-rc-inbox-action="jump"]')),
            hasReceiptBtn: Boolean(card.querySelector('button[data-rc-inbox-action="receipt"]')),
            overflowPx: Math.round(card.scrollWidth - card.clientWidth),
            rightEdgeOverflow: Math.round(r.right - window.innerWidth),
          };
        });
        meta.alertProbe = alertProbe;
        check(
          alertProbe.found && alertProbe.fileChipCount >= 2 && alertProbe.hasJumpBtn && alertProbe.hasReceiptBtn && alertProbe.overflowPx <= 2,
          'inbox_swarm_alert_card_rendered_cleanly',
          { selector: '.rc-inbox-kind-pill[data-tone="alert"]', detail: alertProbe, message: `Swarm alert card missing/overflowed: ${JSON.stringify(alertProbe)}` }
        );
        await snap('01-inbox-swarm-alert');
        await audit('inbox-swarm-alert-contrast', { strictContrast: true });

        // Click Receipt action on swarm_alert card
        await page.evalFn(() => {
          const card = Array.from(document.querySelectorAll('article.rc-inbox-card')).find((c) => Boolean(c.querySelector('.rc-inbox-kind-pill[data-tone="alert"]')));
          card?.querySelector('button[data-rc-inbox-action="receipt"]')?.click();
        });
        const receiptOpened = await page.waitForSelector('.rc-viewer-sheet [data-rc-receipt-state]', { timeoutMs: 6_000, visible: true });
        check(receiptOpened, 'swarm_alert_receipt_action_opens_viewer', { selector: '.rc-viewer-sheet [data-rc-receipt-state]' });
        await snap('02-swarm-alert-receipt-drawer');
        await page.pressKey('Escape');
        await sleep(120);

        // Click Jump action on swarm_alert card -> navigates to stressResume conversation
        await page.evalFn(() => {
          const card = Array.from(document.querySelectorAll('article.rc-inbox-card')).find((c) => Boolean(c.querySelector('.rc-inbox-kind-pill[data-tone="alert"]')));
          card?.querySelector('button[data-rc-inbox-action="jump"]')?.click();
        });
        const jumped = await page.waitForFn(
          () => {
            const title = (document.querySelector('.rc-detail-title')?.textContent || '').trim();
            return title.includes('中断续跑与 Opus Gate') && Boolean(document.querySelector('.rc-step'));
          },
          { timeoutMs: 6_000 }
        );
        check(jumped, 'swarm_alert_jump_opens_target_convo', { selector: '.rc-detail-title', message: 'Clicking swarm_alert jump button must navigate to target conversation' });
        await sleep(120);
        await snap('03-swarm-alert-jumped-convo');
        await audit('inbox-swarm-alert-jumped');
      }
    ),

    // 29. Viewer Drawer — Artifacts Download, Git Commit Expand -> File Diff & Rapid Convo Switch Loading Hygiene
    makeScenario(
      { id: 'pwa-viewer-commits-and-convo-switch', title: 'Viewer Git commit drilldown, artifact download & rapid switch loading hygiene', viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, colorScheme: 'dark', tags: ['viewer', 'git', 'commits', 'artifacts', 'race', 'desktop'] },
      async ({ page, audit, check, snap, meta }) => {
        const { sessionTag } = await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on', overviewCollapsed: false });

        // 1. Open Viewer -> verify Artifacts download button triggers file.downloadTicket
        await page.click('button[title*="Artifacts"]');
        await page.waitForSelector('.rc-viewer-sheet .rc-viewer-md', { timeoutMs: 6_000, visible: true });
        const dlSince = Date.now();
        const dlClicked = await page.evalFn(() => {
          const btn = Array.from(document.querySelectorAll('.rc-viewer-meta-row button')).find((b) => (b.textContent || '').includes('下载'));
          if (!btn) return false;
          btn.click();
          return true;
        });
        check(dlClicked, 'viewer_artifact_download_btn_present', { selector: '.rc-viewer-meta-row button' });
        const artDlRpc = await waitForRpcCall(baseUrl, { sessionTag, method: 'file.downloadTicket', since: dlSince - 500, timeoutMs: 6_000 }, sleep);
        check(Boolean(artDlRpc?.ok), 'viewer_artifact_download_rpc_dispatched', { message: 'Clicking artifact download button must dispatch file.downloadTicket RPC' });

        // 2. Switch to 'Git 变更', expand .rc-viewer-commit-row -> .rc-viewer-file-row -> verify diff meta headers & .rc-diff-code
        await page.evalFn(() => {
          const tab = Array.from(document.querySelectorAll('.rc-viewer-tabs .rc-chip')).find((b) => (b.textContent || '').includes('Git'));
          if (tab) tab.click();
        });
        const hasCommitRow = await page.waitForSelector('.rc-viewer-commit-row', { timeoutMs: 12_000, visible: true });
        check(hasCommitRow, 'viewer_git_commit_rows_rendered', { selector: '.rc-viewer-commit-row' });
        await page.click('.rc-viewer-commit-row');
        const hasCommitFile = await page.waitForFn(
          () => Boolean(document.querySelector('.rc-viewer-subhead') && document.querySelector('.rc-viewer-file-row')),
          { timeoutMs: 12_000 }
        );
        check(hasCommitFile, 'viewer_commit_files_expanded', { selector: '.rc-viewer-file-row' });
        await page.click('.rc-viewer-file-row');
        const hasDiff = await page.waitForSelector('.rc-diff-code', { timeoutMs: 12_000, visible: true });
        const diffProbe = await page.evalFn(() => ({
          filepath: (document.querySelector('.rc-viewer-filepath')?.textContent || '').trim(),
          metaLines: document.querySelectorAll('.rc-diff-code .rc-diff-line.is-meta').length,
          hunkLines: document.querySelectorAll('.rc-diff-code .rc-diff-line.is-hunk').length,
          addLines: document.querySelectorAll('.rc-diff-code .rc-diff-line.is-add').length,
          delLines: document.querySelectorAll('.rc-diff-code .rc-diff-line.is-del').length,
        }));
        check(
          hasDiff && diffProbe.filepath.includes('·') && diffProbe.metaLines >= 3 && diffProbe.hunkLines >= 1,
          'viewer_commit_file_diff_meta_and_code_rendered',
          { selector: '.rc-diff-code', detail: diffProbe, message: `Expected commit filepath + >=3 diff meta headers, got ${JSON.stringify(diffProbe)}` }
        );
        await snap('01-viewer-commit-file-diff');
        await audit('viewer-commit-file-diff', { checkTapTargets: false, overlaySelectors: ['.rc-viewer-sheet'] });

        // 3. Rapid conversation switches under slight RPC latency -> verify zero stuck loading flags/spinners
        await page.pressKey('Escape');
        await sleep(80);
        await wsControl(baseUrl, { sessionTag, action: 'set_rpc_delay', method: 'convo.artifacts', delayMs: 120 });
        await wsControl(baseUrl, { sessionTag, action: 'set_rpc_delay', method: 'convo.snapshot', delayMs: 90 });

        const switchTargets = ['中断续跑与 Opus Gate', '置顶未读测试', 'Stress Audit', '中断续跑与 Opus Gate'];
        for (const needle of switchTargets) {
          await page.evalFn((q) => {
            const target = Array.from(document.querySelectorAll('.rc-convo-item')).find((el) => (el.textContent || '').includes(q));
            if (target) target.click();
          }, needle);
          await sleep(45);
          await page.evalFn(() => document.querySelector('button[title*="Artifacts"]')?.click());
          await sleep(40);
          await page.pressKey('Escape');
          await sleep(30);
        }
        await wsControl(baseUrl, { sessionTag, action: 'set_rpc_delay', method: 'convo.artifacts', delayMs: 0 });
        await wsControl(baseUrl, { sessionTag, action: 'set_rpc_delay', method: 'convo.snapshot', delayMs: 0 });

        await page.click('button[title*="Artifacts"]');
        const settledAfterSwitch = await page.waitForFn(
          () => {
            const body = document.querySelector('.rc-viewer-body');
            if (!body) return false;
            const txt = body.textContent || '';
            return Boolean(body.querySelector('.rc-viewer-md')) && !/正在加载|正在读取|正在采集/.test(txt);
          },
          { timeoutMs: 8_000 }
        );
        const raceState = await page.evalFn(() => {
          const viewerTxt = document.querySelector('.rc-viewer-body')?.textContent || '';
          const loadingDots = document.querySelectorAll('.rc-loading-dots, .rc-loading-skeleton').length;
          return {
            hasStuckViewerLoader: /正在加载|正在读取|正在采集/.test(viewerTxt),
            loadingDots,
            detailTitle: (document.querySelector('.rc-detail-title')?.textContent || '').trim().slice(0, 48),
          };
        });
        meta.viewerCommitsAndSwitch = { diffProbe, settledAfterSwitch, raceState };
        check(
          settledAfterSwitch && !raceState.hasStuckViewerLoader && raceState.loadingDots === 0,
          'rapid_convo_switch_zero_stuck_loading_flags',
          { code: 'stuck_loading_spinner', selector: '.rc-viewer-body', detail: raceState, message: `Stuck loading state after rapid conversation switch: ${JSON.stringify(raceState)}` }
        );
        await snap('02-viewer-after-rapid-convo-switch');
        await audit('viewer-after-rapid-switch', { checkTapTargets: false, overlaySelectors: ['.rc-viewer-sheet'] });
      }
    ),

    // 30. Strict Mobile 360x800 Tap-Target Ergonomics (>= 32px Red->Green Lock)
    makeScenario(
      { id: 'pwa-mobile-tap-targets-strict', title: 'Mobile 360x800 strict >=32px tap-target ergonomics lock', viewport: { width: 360, height: 800, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['mobile', 'tap-targets', 'strict', '360px', 'a11y'] },
      async ({ page, audit, check, snap, meta }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on' });

        // 1. Chat List view: .rc-pinned-head, .rc-sec-action-btn
        const listTargets = await measureVisibleTapTargets(page, ['.rc-pinned-head', '.rc-sec-action-btn'], 32);
        await snap('01-mobile-360-tap-list');
        await audit('tap-targets-list', { checkTapTargets: true, minTapTargetPx: 32, strictA11y: false });

        // 2. Overview tab: .rc-usage-tab
        await page.click('nav.rc-mobile-nav button:nth-child(3)');
        await page.waitForSelector('.rc-usage-tab', { timeoutMs: 5_000, visible: true });
        await sleep(100);
        const overviewTargets = await measureVisibleTapTargets(page, ['.rc-usage-tab'], 32);
        await snap('02-mobile-360-tap-overview');
        await audit('tap-targets-overview', { checkTapTargets: true, minTapTargetPx: 32 });

        // 3. Timeline + Composer view: .rc-branch-pill, .rc-footer-pill, .rc-attach-btn, .rc-slash-chip, .rc-code-copy, .rc-step-copy
        await page.click('nav.rc-mobile-nav button:nth-child(1)');
        await page.waitForSelector('.rc-convo-item', { timeoutMs: 5_000, visible: true });
        await openConversationByTitle(page, 'Stress Audit');
        await page.type('textarea.rc-composer-input', '/');
        await page.waitForSelector('.rc-slash-bar:not(.rc-hidden) .rc-slash-chip', { timeoutMs: 4_000, visible: true });
        await sleep(100);
        const detailTargets = await measureVisibleTapTargets(
          page,
          ['.rc-branch-pill', '.rc-footer-pill', '.rc-attach-btn', '.rc-slash-chip', '.rc-code-copy', '.rc-step-copy'],
          32
        );
        await snap('03-mobile-360-tap-timeline-composer');
        await audit('tap-targets-timeline-composer', { checkTapTargets: true, minTapTargetPx: 32 });

        const allMeasured = { ...listTargets, ...overviewTargets, ...detailTargets };
        meta.tapTargets = allMeasured;
        for (const [sel, stat] of Object.entries(allMeasured)) {
          check(
            stat.count > 0 && stat.failingCount === 0,
            `tap_target_min_32_${sel.replace(/[^a-z0-9]+/gi, '_')}`,
            {
              code: 'small_tap_target_strict',
              selector: sel,
              detail: stat,
              message:
                stat.count === 0
                  ? `Expected visible mobile tap target ${sel}, found 0`
                  : `Mobile tap target ${sel} below 32px (${stat.worst?.width}x${stat.worst?.height}px, min=${stat.worst?.minDim}px; ${stat.failingCount}/${stat.count} failing)`,
            }
          );
        }
      }
    ),

    // 31. Desktop 1440x900 Sidebar Zero-Overflow & All 3 Panes Strict Check
    makeScenario(
      { id: 'pwa-desktop-sidebar-no-overflow', title: 'Desktop 1440x900 sidebar & 3-pane strict zero horizontal overflow', viewport: { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, colorScheme: 'dark', tags: ['desktop', 'sidebar', 'overflow', 'workbench'] },
      async ({ page, audit, check, snap, meta }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'stress', theme: 'dark', glass: 'on', sidebarCollapsed: false, overviewCollapsed: false });
        await sleep(120);
        await snap('01-desktop-1440-sidebar-overflow-check');

        const overflow = await page.evalFn(() => {
          const measure = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            return {
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth,
              overflowPx: el.scrollWidth - el.clientWidth,
            };
          };
          return {
            sidebar: measure('aside.rc-sidebar'),
            sidebarList: measure('aside.rc-sidebar .rc-scroll-list'),
            detail: measure('section.rc-detail'),
            overview: measure('aside.rc-overview'),
            main: measure('main.rc-main'),
            doc: {
              scrollWidth: document.documentElement.scrollWidth,
              clientWidth: window.innerWidth,
              overflowPx: document.documentElement.scrollWidth - window.innerWidth,
            },
          };
        });
        meta.paneOverflow = overflow;

        check(
          Boolean(overflow.sidebar && overflow.sidebar.scrollWidth <= overflow.sidebar.clientWidth),
          'desktop_sidebar_zero_horizontal_overflow',
          {
            code: 'sidebar_horizontal_overflow',
            selector: 'aside.rc-sidebar',
            detail: overflow.sidebar,
            message: `aside.rc-sidebar overflows horizontally by ${overflow.sidebar?.overflowPx}px (${overflow.sidebar?.scrollWidth} > ${overflow.sidebar?.clientWidth})`,
          }
        );
        check(
          Boolean(overflow.sidebarList && overflow.sidebarList.scrollWidth <= overflow.sidebarList.clientWidth),
          'desktop_sidebar_list_zero_horizontal_overflow',
          {
            code: 'sidebar_list_horizontal_overflow',
            selector: 'aside.rc-sidebar .rc-scroll-list',
            detail: overflow.sidebarList,
            message: `aside.rc-sidebar .rc-scroll-list overflows horizontally by ${overflow.sidebarList?.overflowPx}px`,
          }
        );
        check(
          Boolean(overflow.detail && overflow.detail.scrollWidth <= overflow.detail.clientWidth),
          'desktop_detail_pane_zero_horizontal_overflow',
          {
            code: 'detail_pane_horizontal_overflow',
            selector: 'section.rc-detail',
            detail: overflow.detail,
            message: `section.rc-detail overflows horizontally by ${overflow.detail?.overflowPx}px`,
          }
        );
        check(
          Boolean(overflow.overview && overflow.overview.scrollWidth <= overflow.overview.clientWidth),
          'desktop_overview_pane_zero_horizontal_overflow',
          {
            code: 'overview_pane_horizontal_overflow',
            selector: 'aside.rc-overview',
            detail: overflow.overview,
            message: `aside.rc-overview overflows horizontally by ${overflow.overview?.overflowPx}px`,
          }
        );
        check(
          overflow.doc.scrollWidth <= overflow.doc.clientWidth,
          'desktop_document_zero_horizontal_overflow',
          {
            code: 'horizontal_page_overflow',
            selector: 'html',
            detail: overflow.doc,
            message: `Document overflows horizontally by ${overflow.doc.overflowPx}px`,
          }
        );
        await audit('desktop-sidebar-no-overflow', { checkTapTargets: false, overflowTolerancePx: 0 });
      }
    ),

    // 32. Modal Keyboard Focus Trap, Escape Dismissal & Focus Restoration
    makeScenario(
      { id: 'pwa-modal-focus-trap-keyboard', title: 'More/Settings sheet & New Chat modal Tab focus trap, Escape & focus restore', viewport: { width: 393, height: 852, deviceScaleFactor: 2, mobile: true }, colorScheme: 'dark', tags: ['modals', 'keyboard', 'focus-trap', 'a11y', 'mobile'] },
      async ({ page, audit, check, snap, meta }) => {
        await pairAndBootPwa(page, baseUrl, { profile: 'normal', theme: 'dark', glass: 'on' });

        // 1. More/Settings sheet keyboard focus cycle + Escape + focus restore to trigger button
        await page.evalFn(() => document.querySelector('button[aria-label="更多选项"]')?.focus());
        await page.click('button[aria-label="更多选项"]');
        await page.waitForSelector('.rc-more-sheet', { timeoutMs: 4_000, visible: true });
        await sleep(80);
        const moreCycle = await probeModalKeyboardCycle(page, '.rc-more-sheet', sleep);
        await snap('01-more-sheet-focus-trap');
        await audit('more-sheet-focus-trap', { overlaySelectors: ['.rc-more-sheet'] });
        await page.pressKey('Escape');
        await sleep(100);
        const moreAfterEsc = await page.evalFn(() => ({
          closed: Boolean(document.querySelector('.rc-more-menu')?.classList.contains('rc-hidden')),
          restoredToTrigger: document.activeElement === document.querySelector('button[aria-label="更多选项"]'),
          activeTag: document.activeElement?.tagName?.toLowerCase() || 'none',
          activeLabel: document.activeElement?.getAttribute?.('aria-label') || '',
        }));

        check(moreCycle.visitedCount >= 2, 'more_sheet_tab_progresses_controls', { selector: '.rc-more-sheet', detail: moreCycle, message: `Expected Tab to visit >=2 controls inside .rc-more-sheet, visited ${moreCycle.visitedCount}` });
        check(
          moreCycle.escapedSteps.length === 0,
          'more_sheet_tab_focus_stays_trapped',
          { code: 'modal_focus_trap_escaped', selector: '.rc-more-sheet', detail: moreCycle, message: `Tab escaped .rc-more-sheet dialog: ${JSON.stringify(moreCycle.escapedSteps)}` }
        );
        check(moreAfterEsc.closed, 'more_sheet_closes_on_escape', { selector: '.rc-more-menu' });
        check(
          moreAfterEsc.restoredToTrigger,
          'more_sheet_restores_focus_to_trigger',
          { code: 'modal_focus_restore_missing', selector: 'button[aria-label="更多选项"]', detail: moreAfterEsc, message: `Closing .rc-more-sheet did not restore focus to trigger button (active: ${moreAfterEsc.activeTag} ${moreAfterEsc.activeLabel})` }
        );

        // 2. New Chat modal keyboard focus cycle + Escape + focus restore to trigger button
        await page.evalFn(() => document.querySelector('button.rc-new-chat-btn')?.focus());
        await page.click('button.rc-new-chat-btn');
        await page.waitForSelector('.rc-new-chat-host .rc-modal-card', { timeoutMs: 4_000, visible: true });
        await sleep(80);
        const newChatCycle = await probeModalKeyboardCycle(page, '.rc-new-chat-host .rc-modal-card', sleep);
        await snap('02-new-chat-modal-focus-trap');
        await audit('new-chat-modal-focus-trap', { overlaySelectors: ['.rc-new-chat-host .rc-modal-card'] });
        await page.pressKey('Escape');
        await sleep(100);
        const newChatAfterEsc = await page.evalFn(() => ({
          closed: Boolean(document.querySelector('.rc-new-chat-host')?.classList.contains('rc-hidden')),
          restoredToTrigger: document.activeElement === document.querySelector('button.rc-new-chat-btn'),
          activeTag: document.activeElement?.tagName?.toLowerCase() || 'none',
          activeClass: typeof document.activeElement?.className === 'string' ? document.activeElement.className : '',
        }));

        meta.modalFocusTrap = { moreCycle, moreAfterEsc, newChatCycle, newChatAfterEsc };
        check(newChatCycle.visitedCount >= 2, 'new_chat_modal_tab_progresses_controls', { selector: '.rc-new-chat-host .rc-modal-card', detail: newChatCycle, message: `Expected Tab to visit >=2 controls inside New Chat modal, visited ${newChatCycle.visitedCount}` });
        check(
          newChatCycle.escapedSteps.length === 0,
          'new_chat_modal_tab_focus_stays_trapped',
          { code: 'modal_focus_trap_escaped', selector: '.rc-new-chat-host .rc-modal-card', detail: newChatCycle, message: `Tab escaped New Chat modal dialog: ${JSON.stringify(newChatCycle.escapedSteps)}` }
        );
        check(newChatAfterEsc.closed, 'new_chat_modal_closes_on_escape', { selector: '.rc-new-chat-host' });
        check(
          newChatAfterEsc.restoredToTrigger,
          'new_chat_modal_restores_focus_to_trigger',
          { code: 'modal_focus_restore_missing', selector: 'button.rc-new-chat-btn', detail: newChatAfterEsc, message: `Closing New Chat modal did not restore focus to trigger button (active: ${newChatAfterEsc.activeTag} ${newChatAfterEsc.activeClass})` }
        );
      }
    ),
  ];
}
