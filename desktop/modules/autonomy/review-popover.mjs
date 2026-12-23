/** Pure-DOM Review Popover (`#agy-review-popover`). */
import { detectComposerWorkspaceRoot as detRoot, findAgentHandleSubmit, getMainComposerBox, insertComposerText, makeOwnEl as E } from '../../core/composer-dom.mjs';
import { bindEvent, clear, elementById, EVENT_OPEN_REVIEW_POPOVER, markOwn, stopEvent, UI_AGY_REVIEW_POPOVER, unbindEvent } from '../../core/dom.mjs';
import { asList, asText, getActiveRouteCid, hasDocument, hasWindow, isCallable, isZhUi, resolveActiveWorkspacePath, trimText } from '../../core/env.mjs';
import { desktopRpc } from '../../../studio/shared/rpc-client.mjs';

const send = (t) => {
  const b = getMainComposerBox();
  if (!b || !insertComposerText(b, t)) return false;
  const s = findAgentHandleSubmit(b, 12);
  if (isCallable(s)) { try { s(); } catch {} }
  return true;
};

export function createReviewPopover({ rpcClient = desktopRpc, verifyLandSignal, onClose } = {}) {
  let dead = 0, pop = null, ctx = null, launch = 0;
  const notice = (m) => { try { window?.__agyStudio?.showProjectsFloatingNotice?.(m); } catch {} };
  const btn = (c, l, fn) => { const b = E('button', c, l, { type: 'button' }); bindEvent(b, 'click', (e) => { stopEvent(e); fn(); }); return b; };
  const close = () => { pop?.remove(); pop = null; if (ctx) { ctx = null; launch = 0; onClose?.(); } };
  const onDown = (e) => { if (pop && !pop.contains(e?.target) && !e?.target?.closest?.('#agy-autonomy-pill')) close(); };
  const onKey = (e) => { if (pop && e?.key === 'Escape') { stopEvent(e); close(); } };
  const onOpen = (e) => {
    if (dead) return;
    const d = e?.detail || {};
    open({ cid: trimText(d.cid || getActiveRouteCid()), cwd: trimText(d.cwd), anchorEl: d.anchorEl || elementById('agy-autonomy-pill') });
  };
  if (hasDocument()) { bindEvent(document, 'mousedown', onDown, true); bindEvent(document, 'keydown', onKey, true); }
  if (hasWindow()) bindEvent(window, EVENT_OPEN_REVIEW_POPOVER, onOpen);

  function render() {
    if (dead || !hasDocument() || !ctx) return;
    const tr = (a, b) => (isZhUi() ? a : b), cid = ctx.cid || getActiveRouteCid();
    const sig = verifyLandSignal?.getReviewSignal?.(cid) || ctx.signal || {};
    const cwd = trimText(ctx.cwd || sig.cwd || resolveActiveWorkspacePath(cid) || detRoot(cid));
    if (!pop?.isConnected) document.body.appendChild(pop = markOwn(E('div', 'agy-rev-pop', null, { id: UI_AGY_REVIEW_POPOVER, role: 'dialog' })));
    clear(pop);
    const hdr = E('div', 'agy-rev-hdr');
    hdr.append(E('span', 'agy-rev-title', tr('跨模型审查', 'Review')), btn('agy-rev-x', '×', close));
    pop.append(hdr);

    if (!launch && sig.reviewVerdict && !sig.reviewStaleAfterEdit) {
      const v = asText(sig.reviewVerdict).toUpperCase(), meta = E('div', 'agy-rev-meta'), items = asList(sig.reviewFindings).slice(0, 5);
      meta.append(E('span', 'agy-rev-badge', v, { 'data-verdict': v.toLowerCase() }));
      if (sig.branch) meta.append(E('span', 'agy-rev-branch', sig.branch));
      pop.append(meta);
      if (sig.reviewSummary) pop.append(E('div', 'agy-rev-sum', sig.reviewSummary));
      if (items.length) {
        const list = E('div', 'agy-rev-list');
        for (const f of items) {
          const it = E('div', 'agy-rev-item'), h = E('div', 'agy-rev-item-h'), sv = f.severity || 'P2';
          h.append(E('span', 'agy-rev-sev', sv, { 'data-sev': sv.toLowerCase() }), E('span', 'agy-rev-ititle', `${f.title || ''}${f.line_range ? ` (${f.line_range})` : ''}`));
          it.append(h);
          if (f.minimal_fix) it.append(E('div', 'agy-rev-fix', f.minimal_fix));
          list.append(it);
        }
        pop.append(list);
      }
      const acts = E('div', 'agy-rev-acts');
      if (v !== 'APPROVE' || items.length) {
        acts.append(btn('agy-rev-btn agy-rev-pri', tr('一键修复', 'Send fixes'), () => {
          const ls = items.map((f, i) => `${i + 1}. [${f.severity || 'P2'}] ${f.title || ''} (${f.line_range || ''}) ${f.minimal_fix || ''}`);
          if (send([`${tr('修复审查问题', 'Fix review')} (${v}):`, sig.reviewSummary || '', ...ls].filter(Boolean).join('\n'))) close();
          else notice(tr('无输入框', 'No composer'));
        }));
      }
      acts.append(btn('agy-rev-btn', tr('重审', 'Re-run'), () => { launch = 1; render(); }));
      pop.append(acts);
    } else {
      const acts = E('div', 'agy-rev-stack');
      acts.append(
        btn('agy-rev-btn agy-rev-pri', tr('Codex 后台审查（0 上下文）', 'Codex Background (0 ctx)'), () => {
          if (!cid || !cwd) return notice(tr('无 Git 路径', 'No Git path'));
          void rpcClient.codex.review.start({ cid, cwd, baseBranch: sig.baseBranch || '' }).then((r) => notice(r?.ok ? tr('Codex 已启动', 'Started') : String(r?.error || 'err')));
          close();
        }),
        btn('agy-rev-btn', tr('Opus Swarm 审查', 'Opus Swarm'), () => {
          if (send(tr('请用 review-opus 发起只读 Opus Swarm 审查并给 P0/P1/P2 结论。', 'Run read-only Opus Swarm review (review-opus) with P0/P1/P2.'))) close();
          else notice(tr('无输入框', 'No composer'));
        }),
        btn('agy-rev-btn agy-rev-ghost', tr('忽略', 'Dismiss'), () => { verifyLandSignal?.dismissReview?.(cid); close(); })
      );
      pop.append(acts);
    }
    const vw = window?.innerWidth || 1200, vh = window?.innerHeight || 800, r = ctx.anchorEl?.getBoundingClientRect?.();
    pop.style.left = `${Math.round(r?.left ? Math.min(Math.max(10, r.left), Math.max(10, vw - 330)) : Math.max(10, vw - 344))}px`;
    pop.style.bottom = `${Math.round(r?.top > 180 ? Math.max(12, vh - r.top + 8) : 64)}px`;
  }

  function open(c = {}) {
    if (dead) return false;
    ctx = { cid: trimText(c.cid || getActiveRouteCid()), cwd: trimText(c.cwd), anchorEl: c.anchorEl || null, signal: c.signal || null };
    launch = 0; render(); return true;
  }
  const toggle = (c = {}) => (pop && ctx?.cid === trimText(c.cid || getActiveRouteCid()) ? (close(), false) : open(c));
  function dispose() {
    if (dead) return;
    dead = 1; close();
    if (hasDocument()) { unbindEvent(document, 'mousedown', onDown, true); unbindEvent(document, 'keydown', onKey, true); }
    if (hasWindow()) unbindEvent(window, EVENT_OPEN_REVIEW_POPOVER, onOpen);
  }
  return { open, toggle, close, isOpen: () => Boolean(pop), dispose };
}
