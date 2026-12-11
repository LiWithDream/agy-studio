/**
 * Pure-DOM Hard-Problem `/boost` Escalation Card & Native Slash Dispatcher (`studio/modules/boost-escalate-card.mjs`).
 */
import { makeOwnEl } from '../core/composer-dom.mjs';

export function findAgentPropsWithSlash(box) {
  if (!box || typeof box !== 'object') return null;
  const fk = Object.keys(box).find((k) => k.startsWith('__reactFiber$'));
  let fiber = fk ? box[fk] : null;
  for (let i = 0; i < 120 && fiber; i += 1, fiber = fiber.return) {
    const p = fiber.memoizedProps;
    if (p && typeof p.handleSubmit === 'function' && Array.isArray(p.slashCommandItems)) return p;
  }
  return null;
}

export function findBoostSlashCommandDef(box) {
  const agentProps = findAgentPropsWithSlash(box);
  const boostDef = agentProps?.slashCommandItems.find((x) => x && (x.title === 'boost' || x.info?.name === 'boost'));
  return boostDef?.info ? { agentProps, boostDef } : null;
}

export const hasNativeBoostSlashCommand = (box) => Boolean(findBoostSlashCommandDef(box));

export function dispatchNativeBoostSlash(box, briefText = '') {
  const found = findBoostSlashCommandDef(box);
  if (!found) return false;
  const cleanBrief = String(briefText || '').trim();
  const submitItems = [
    {
      $typeName: 'exa.codeium_common_pb.TextOrScopeItem',
      chunk: {
        case: 'item',
        value: {
          $typeName: 'exa.codeium_common_pb.ContextScopeItem',
          scopeItem: {
            case: 'slashCommand',
            value: {
              $typeName: 'exa.codeium_common_pb.SlashCommandScopeItem',
              argumentValues: {},
              info: found.boostDef.info,
            },
          },
        },
      },
    },
    { $typeName: 'exa.codeium_common_pb.TextOrScopeItem', chunk: { case: 'text', value: cleanBrief ? ` ${cleanBrief}` : ' ' } },
  ];
  try {
    Promise.resolve(found.agentProps.handleSubmit(submitItems, [], () => {})).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export function computeBoostCardSig(prop, boostState) {
  if (!prop) return '';
  return [
    'boost', prop.key || prop.diffHash || prop.ts || '', prop.errorSig || prop.lastErrorSig || '',
    prop.errorSigCount || prop.consecutiveErrors || 0, boostState?.loading ? 1 : 0, boostState?.sending ? 1 : 0,
    boostState?.editing ? 1 : 0, boostState?.brief || '', boostState?.draft || '', boostState?.error || '',
  ].join(':');
}

export function appendBoostEscalateCardToFragment(
  frag,
  { cid, prop, boostState = {}, isZh = false, isRunning = false, onDraftChange } = {}
) {
  if (!frag || !prop) return null;
  const tr = (zh, en) => (isZh ? zh : en);
  const card = makeOwnEl('div', 'agy-am-card is-boost');
  const hdr = makeOwnEl('div', 'agy-am-card-hdr');
  hdr.append(
    makeOwnEl('span', 'agy-am-card-title', tr('⚡ 疑难卡点 · 建议 /boost', '⚡ Hard Problem · Try /boost')),
    makeOwnEl('span', 'agy-am-card-tag', `${Number(prop.errorSigCount || prop.consecutiveErrors || 5)}x`)
  );
  card.append(
    hdr,
    makeOwnEl('div', 'agy-am-card-desc', prop.formattedReason || prop.errorSig || prop.reason || tr('检测到持续失败循环，建议切换 /boost 深度攻坚', 'Persistent failure loop detected; escalate to /boost'))
  );

  const effectiveBrief = String(boostState.draft !== undefined && boostState.draft !== null ? boostState.draft : boostState.brief || '');
  if (boostState.editing) {
    let textarea = boostState.textareaEl;
    const doc = frag.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!textarea && doc) {
      textarea = makeOwnEl('textarea', 'agy-am-input agy-am-textarea agy-boost-textarea', null, {
        doc, rows: 4, maxlength: 2000, 'data-agy-boost-input': cid || '', onInput: () => onDraftChange?.(textarea.value),
      });
      boostState.textareaEl = textarea;
    }
    if (textarea) {
      textarea.disabled = Boolean(boostState.sending);
      textarea.placeholder = tr('输入或微调给 /boost 的上下文简报…', 'Edit distilled /boost brief…');
      if ((!doc || doc.activeElement !== textarea) && textarea.value !== effectiveBrief) textarea.value = effectiveBrief;
      card.appendChild(textarea);
    }
  } else {
    card.appendChild(makeOwnEl(
      'div', 'agy-boost-preview',
      boostState.loading && !effectiveBrief
        ? tr('正在蒸馏故障上下文简报…', 'Distilling failure context brief…')
        : effectiveBrief || tr('将携带当前失败签名与关联文件开启 /boost', 'Launches /boost with current failure signature & files')
    ));
  }

  if (boostState.error) card.appendChild(makeOwnEl('div', 'agy-am-warn-note', boostState.error));

  const mkBtn = (cls, lbl, action, disabled = false) =>
    makeOwnEl('button', `agy-am-btn ${cls}`, lbl, { 'data-agy-auto-action': action, disabled: Boolean(disabled) });
  const row = makeOwnEl('div', 'agy-am-btn-row');
  row.append(
    mkBtn('is-primary', boostState.sending ? tr('正在开启 /boost…', 'Launching /boost…') : tr('一键开启 /boost', 'Run /boost'), 'boost-send', isRunning || boostState.sending),
    mkBtn('is-ghost', boostState.editing ? tr('预览', 'Preview') : tr('编辑后发送', 'Edit brief'), 'boost-toggle-edit', boostState.sending),
    mkBtn('is-ghost', tr('改用审查', 'Review'), 'review', isRunning || boostState.sending),
    mkBtn('is-ghost', tr('忽略', 'Dismiss'), 'dismiss-review')
  );
  card.appendChild(row);
  frag.appendChild(card);
  return card;
}
