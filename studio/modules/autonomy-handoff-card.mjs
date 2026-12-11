/**
 * Pure-DOM Milestone Handoff Context Card (`studio/modules/autonomy-handoff-card.mjs`):
 * - Acyclic leaf renderer imported by `studio/modules/autonomy-pill.mjs` (keeps `autonomy-pill.mjs` < 2,000 lines).
 * - Zero unsafe HTML or inline event handlers; uses `document.createElement` + `textContent` + `markOwn`.
 * - Surfaces `DISCUSS_PENDING` vs `EXECUTING` phase chip, clickable `Hop 0..K-1` ancestor breadcrumb,
 *   parent Model+Effort & active sub-worktree badge, plus 1-click checkboxes for archiving the old window,
 *   retiring parent schedules, and syncing detected `Doc-Drift` benchmark changes.
 */
import { makeOwnEl } from '../core/composer-dom.mjs';
import { setAttr } from '../core/dom.mjs';
import { createAutonomyIconSvg } from '../shared/autonomy-icons.mjs';
import { appendCharterPreviewToHandoffCard, getHardFactCounts } from './lineage-charter-card.mjs';

function buildOptionCheckboxRow({ key, checked, disabled = false, labelText, noteText = '' }) {
  const wrap = makeOwnEl('label', `agy-am-opt-row${disabled ? ' is-disabled' : ''}`);
  const cb = makeOwnEl('input', 'agy-am-opt-cb', null, {
    type: 'checkbox',
    checked: Boolean(checked),
    disabled: Boolean(disabled),
    'data-agy-handoff-opt': key,
  });
  const body = makeOwnEl('span', 'agy-am-opt-body');
  body.appendChild(makeOwnEl('span', 'agy-am-opt-lbl', labelText));
  if (noteText) body.appendChild(makeOwnEl('span', 'agy-am-opt-note', noteText));
  wrap.append(cb, body);
  return wrap;
}

export function computeHandoffCardSig(handoff) {
  if (!handoff?.enabled) return '';
  const genCount = Number(handoff.compactionCount || 0);
  const ancestors = Array.isArray(handoff.ancestors) ? handoff.ancestors : [];
  if (genCount < 1 && !handoff.handedOff && !handoff.handoffTarget?.cid && ancestors.length === 0) {
    return '';
  }
  const meta = handoff.handoffMeta;
  const metaSig = meta
    ? `${meta.approxKb || 0}:${meta.hasCheckpoint ? 1 : 0}:${meta.postTurnCount || 0}`
    : '';
  const opts = handoff.options || {};
  const optSig = `${opts.archiveParent !== false ? 1 : 0}:${opts.retireSchedules !== false ? 1 : 0}:${opts.syncDocDrift !== false ? 1 : 0}`;
  const ancSig = ancestors.map((a) => `${a.cid}:${a.title || ''}`).join(',');
  const driftSig = (Array.isArray(handoff.docDrifts) ? handoff.docDrifts : [])
    .map((d) => `${d.id}:${d.canApplyInPlace ? 1 : 0}`)
    .join(',');
  const schedCount = Array.isArray(handoff.activeParentSchedules) ? handoff.activeParentSchedules.length : 0;
  const cs = handoff.charterSummary || null;
  const counts = getHardFactCounts(cs);
  const lr = cs?.latestReceipt || null;
  const lrSig = lr
    ? `${lr.id || ''}:${lr.kind || lr.type || ''}:${lr.compactionNumber ?? lr.compactionNum ?? lr.cpNum ?? 0}:${lr.escortRevision || 0}:${Array.isArray(lr.items) ? lr.items.length : lr.count ?? lr.itemCount ?? 0}`
    : '';
  const csSig = cs
    ? `${cs.revision || 0}:${cs.hasSignal ? 1 : 0}:${counts.vetoCount}:${counts.deadEndCount}:${counts.quantCount}:${lrSig}:${cs.rootGoal || ''}`
    : '';
  const wt = handoff.workspaceTruth || null;
  const wtSig = wt ? `${wt.branch || ''}:${wt.branchStatus || ''}:${wt.dirtyStatus || ''}:${wt.dirtyCount ?? 'null'}` : '';
  return [
    'ho',
    genCount,
    handoff.recommended ? 1 : 0,
    handoff.handedOff ? 1 : 0,
    handoff.phase || 'EXECUTING',
    handoff.handoffTarget?.cid || '',
    handoff.handoffTarget?.title || '',
    ancSig,
    driftSig,
    schedCount,
    optSig,
    csSig,
    wtSig,
    handoff.parentModelLabel || '',
    handoff.activeWorktreeRoot || '',
    metaSig,
    handoff.projectName || '',
    handoff.repoRoot || '',
    handoff.composerDraft || '',
    handoff.nextStep || '',
    handoff.inFlight ? 1 : 0,
    handoff.feedback?.tone || '',
    handoff.feedback?.text || '',
  ].join(':');
}

export function appendHandoffCardsToFragment(frag, { cid, handoff, isZh, isRunning, handoffController }) {
  const tr = (zh, en) => (isZh ? zh : en);
  const genCount = Number(handoff?.compactionCount || 0);
  const ancestors = Array.isArray(handoff?.ancestors) ? handoff.ancestors : [];
  const showHandoff = Boolean(
    cid && handoff?.enabled && (genCount >= 1 || handoff?.handedOff || handoff?.handoffTarget?.cid || ancestors.length > 0)
  );

  if (showHandoff) {
    const highlightWarn = Boolean(handoff?.recommended ?? genCount >= 2) && !handoff?.handedOff;
    const isDiscussPending = handoff?.phase === 'DISCUSS_PENDING' && !String(handoff?.nextStep || '').trim();
    const card = makeOwnEl('div', `agy-am-card${highlightWarn ? ' is-warn' : ''}`);
    const scopeLabel =
      handoff.projectName || (handoff.repoRoot ? String(handoff.repoRoot).split(/[\\/]/).filter(Boolean).pop() : '');

    const hdrRow = makeOwnEl('div', 'agy-am-card-hdr');
    hdrRow.append(
      makeOwnEl(
        'span',
        'agy-am-card-title',
        highlightWarn
          ? tr(`⚓ 已历经 G=${genCount} 次压缩 · 建议换窗`, `⚓ Compaction G=${genCount} · Handoff Suggested`)
          : tr(`⚓ 谱系换窗交接 (G=${genCount})`, `⚓ Lineage Handoff (G=${genCount})`)
      ),
      makeOwnEl(
        'span',
        `agy-am-phase-chip ${isDiscussPending ? 'is-discuss' : 'is-exec'}`,
        isDiscussPending ? tr('待拍板 · 防抢跑', 'Discuss Gate') : tr('执行接续', 'Execute')
      )
    );
    card.appendChild(hdrRow);

    card.appendChild(
      makeOwnEl(
        'div',
        'agy-am-card-desc',
        isDiscussPending
          ? tr(
              `检测到末尾方案待拍板${scopeLabel ? ` · ${scopeLabel}` : ''}：新窗口将自动开启防抢跑保护，等待你确认后再改码。`,
              `Pending proposal detected${scopeLabel ? ` · ${scopeLabel}` : ''}: new chat arms a write-guard until you confirm.`
            )
          : highlightWarn
            ? tr(
                `超过 G=2 后细节显著衰减${scopeLabel ? ` · ${scopeLabel}` : ''}，一键以精简交接单无损延续至新窗口。`,
                `Context fidelity drops past G=2${scopeLabel ? ` · ${scopeLabel}` : ''}. Continue via slim handoff brief.`
              )
            : tr(
                `随时以精简交接单延续已验证硬事实、模型档位与活跃工作树${scopeLabel ? ` · ${scopeLabel}` : ''}。`,
                `Carry over verified hard facts, model effort & active worktree${scopeLabel ? ` · ${scopeLabel}` : ''}.`
              )
      )
    );

    if (ancestors.length > 0) {
      const ancRow = makeOwnEl('div', 'agy-am-ancestor-trail');
      ancRow.appendChild(
        makeOwnEl('span', 'agy-am-ancestor-lbl', tr(`谱系溯源 (Hop ${ancestors.length}):`, `Lineage (Hop ${ancestors.length}):`))
      );
      const recentAncestors = ancestors.length > 3 ? [ancestors[0], ...ancestors.slice(-2)] : ancestors;
      for (const anc of recentAncestors) {
        const shortTitle = anc.title || anc.cid.slice(0, 8);
        ancRow.appendChild(
          makeOwnEl('button', 'agy-am-ancestor-chip', `H${anc.hopIndex} · ${shortTitle}`, {
            title: tr(`点击回看旧窗口：${shortTitle}`, `Open ancestor chat: ${shortTitle}`),
            'data-agy-auto-action': 'handoff-open-ancestor',
            'data-target-cid': anc.cid,
          })
        );
      }
      card.appendChild(ancRow);
    }

    if (handoff?.handoffTarget?.cid) {
      const tgtTitle = handoff.handoffTarget.title || handoff.handoffTarget.cid.slice(0, 8);
      const banner = makeOwnEl('div', 'agy-am-handed-banner');
      const lbl = makeOwnEl(
        'span',
        'agy-am-handed-label',
        tr(`已交接至「${tgtTitle}」`, `Handed off to "${tgtTitle}"`),
        { title: tgtTitle }
      );
      const jumpBtn = makeOwnEl('button', 'agy-am-btn is-lineage', null, {
        'data-agy-auto-action': 'handoff-open-target',
      });
      jumpBtn.append(makeOwnEl('span', 'agy-am-handed-jump-lbl', tr('前往新会话', 'Open new')));
      const chevSvg = createAutonomyIconSvg('chevron_right', {
        size: 11,
        className: 'agy-am-handed-chev',
        doc: jumpBtn.ownerDocument,
      });
      if (chevSvg) jumpBtn.append(chevSvg);
      banner.append(lbl, jumpBtn);
      card.append(
        banner,
        makeOwnEl(
          'div',
          'agy-am-handed-sub',
          tr('仍要基于当前会话再开一个新窗口？', 'Need another handoff from this chat?')
        )
      );
    }

    const nextInput = makeOwnEl('textarea', 'agy-am-input agy-am-textarea', null, {
      rows: 2,
      maxlength: 2000,
      disabled: Boolean(handoff.inFlight),
      placeholder: isDiscussPending
        ? tr(
            '可直接输入拍板意见（留空则在新窗口先汇总待选方案等你确认）',
            'Optional: type your decision directly (blank summarizes options & waits in new chat)'
          )
        : tr(
            '新窗口重点做什么？（可选 · 留空则自动接续未完成的下一步）',
            'What should the new chat focus on? (optional · blank continues the next unfinished step)'
          ),
    });
    nextInput.value = handoff.nextStep || '';
    const syncTextareaHeight = () => {
      if (!nextInput.style || !nextInput.scrollHeight) return;
      nextInput.style.height = 'auto';
      nextInput.style.height = `${Math.max(44, Math.min(120, nextInput.scrollHeight))}px`;
    };
    nextInput.addEventListener('input', () => {
      handoffController?.setNextStep?.(cid, nextInput.value);
      syncTextareaHeight();
    });
    card.appendChild(nextInput);

    // Interactive Handoff Lifecycle & Doc-Drift Checklist
    const opts = handoff.options || {};
    const optGroup = makeOwnEl('div', 'agy-am-opt-group');

    optGroup.appendChild(
      buildOptionCheckboxRow({
        key: 'archiveParent',
        checked: opts.archiveParent !== false,
        disabled: Boolean(handoff.inFlight),
        labelText: tr('换窗后归档当前旧窗口（保留谱系回溯）', 'Archive this old chat after handoff (keep lineage link)'),
      })
    );

    const schedList = Array.isArray(handoff.activeParentSchedules) ? handoff.activeParentSchedules : [];
    if (schedList.length > 0) {
      optGroup.appendChild(
        buildOptionCheckboxRow({
          key: 'retireSchedules',
          checked: opts.retireSchedules !== false,
          disabled: Boolean(handoff.inFlight),
          labelText: tr(
            `停用父窗口定时任务并交由新窗接管 (${schedList.length})`,
            `Stop & hand over active parent schedules (${schedList.length})`
          ),
        })
      );
    }

    const docDrifts = Array.isArray(handoff.docDrifts) ? handoff.docDrifts : [];
    if (docDrifts.length > 0) {
      const writableDrifts = docDrifts.filter((d) => d.canApplyInPlace);
      if (writableDrifts.length > 0) {
        optGroup.appendChild(
          buildOptionCheckboxRow({
            key: 'syncDocDrift',
            checked: opts.syncDocDrift !== false,
            disabled: Boolean(handoff.inFlight),
            labelText: tr(
              `同步更新仓内陈旧基准 Diff (${writableDrifts.length} 处)`,
              `Sync stale repo benchmark docs (${writableDrifts.length} diff${writableDrifts.length > 1 ? 's' : ''})`
            ),
          })
        );
      } else {
        optGroup.appendChild(
          makeOwnEl(
            'div',
            'agy-am-drift-readonly',
            tr(
              `已检测 ${docDrifts.length} 处主干文档陈旧项，将在交接单中置顶覆盖（不直改主分支）`,
              `${docDrifts.length} stale doc value(s) overridden in handoff brief (main protected)`
            )
          )
        );
      }
      const diffBox = makeOwnEl('div', 'agy-am-drift-preview');
      for (const d of docDrifts.slice(0, 3)) {
        diffBox.appendChild(
          makeOwnEl('div', 'agy-am-drift-line', `${d.relPath}:L${d.lineNo}  -${d.docValue}  +${d.sessionValue} (${d.key})`)
        );
      }
      optGroup.appendChild(diffBox);
    }
    card.appendChild(optGroup);

    const metaParts = [];
    const meta = handoff.handoffMeta;
    if (meta && (meta.approxKb > 0 || meta.hasCheckpoint || meta.postTurnCount > 0)) {
      metaParts.push(
        tr(
          `交接单 ~${meta.approxKb || 1} KB · ${meta.hasCheckpoint ? 'CHECKPOINT ✓' : '无压缩快照'} · ${meta.postTurnCount || 0} 轮对话`,
          `Brief ~${meta.approxKb || 1} KB · ${meta.hasCheckpoint ? 'CHECKPOINT ✓' : 'No checkpoint'} · ${meta.postTurnCount || 0} turns`
        )
      );
    }
    if (handoff.parentModelLabel) {
      metaParts.push(tr(`继承 ${handoff.parentModelLabel}`, `Inherit ${handoff.parentModelLabel}`));
    }
    if (handoff.activeWorktreeRoot && handoff.activeWorktreeRoot !== handoff.repoRoot) {
      const wtName = String(handoff.activeWorktreeRoot).split(/[\\/]/).filter(Boolean).pop();
      if (wtName) metaParts.push(tr(`子树 ${wtName}`, `WT ${wtName}`));
    }
    const wt = handoff.workspaceTruth || null;
    if (wt && typeof wt === 'object') {
      if (wt.branch) metaParts.push(`⎇ ${wt.branch}`);
      else if (wt.branchStatus === 'unknown') metaParts.push(tr('分支未知', 'branch unknown'));
      if (wt.dirtyStatus === 'unknown') {
        metaParts.push(tr('工作树状态未知', 'dirty: unknown'));
      } else if (wt.dirtyCount !== null && typeof wt.dirtyCount === 'number' && Number.isFinite(wt.dirtyCount)) {
        metaParts.push(wt.dirtyCount === 0 ? tr('工作树干净', 'clean') : tr(`${wt.dirtyCount} 项未提交`, `${wt.dirtyCount} dirty`));
      }
    }
    if (metaParts.length > 0) {
      card.appendChild(makeOwnEl('div', 'agy-am-trust-meta', metaParts.join(' · ')));
    }

    appendCharterPreviewToHandoffCard(card, {
      charterSummary: handoff.charterSummary || {
        revision: 0,
        vetoCount: 0,
        deadEndCount: 0,
        quantAnchorCount: 0,
        rootGoal: '',
      },
      isZh,
    });

    if (handoff.composerDraft && handoff.composerDraft !== String(handoff.nextStep || '').trim()) {
      card.appendChild(
        makeOwnEl('button', 'agy-am-draft-chip', tr('带入当前草稿', 'Use unsent draft'), {
          'data-agy-auto-action': 'handoff-draft',
        })
      );
    }

    const row = makeOwnEl('div', 'agy-am-btn-row');
    const launchBtn = makeOwnEl(
      'button',
      'agy-am-btn is-primary',
      handoff.inFlight
        ? tr('正在新建并交接…', 'Handing off…')
        : isRunning
          ? tr('等待回复完成', 'Wait for reply')
          : tr('一键新建并交接', 'Start Handoff'),
      { disabled: Boolean(handoff.inFlight || isRunning), 'data-agy-auto-action': 'handoff-launch' }
    );
    const copyBtn = makeOwnEl('button', 'agy-am-btn is-ghost', tr('仅复制', 'Copy Only'), {
      disabled: Boolean(handoff.inFlight),
      'data-agy-auto-action': 'handoff-copy',
    });

    nextInput.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        if (!launchBtn.disabled) launchBtn.click();
      }
    });

    row.append(launchBtn, copyBtn);
    card.appendChild(row);

    if (handoff.feedback?.text) {
      const fb = makeOwnEl('div', 'agy-am-feedback', handoff.feedback.text);
      setAttr(fb, 'data-tone', handoff.feedback.tone || 'ok');
      card.appendChild(fb);
    }

    frag.appendChild(card);
  }

  if (handoff?.legacyAnchorsFile) {
    const legacyCard = makeOwnEl('div', 'agy-am-card is-warn', null, { 'data-agy-auto-card': 'legacy-anchors' });
    const lTop = makeOwnEl('div', 'agy-am-card-top');
    lTop.append(
      makeOwnEl('span', 'agy-am-card-title', tr('旧版自动规则待清理', 'Retired Legacy Rules')),
      makeOwnEl('span', 'agy-am-card-tag', 'anchors.local.md')
    );
    const lRow = makeOwnEl('div', 'agy-am-btn-row');
    lRow.appendChild(
      makeOwnEl('button', 'agy-am-btn is-ghost', tr('清理旧版 anchors.local.md', 'Remove legacy anchors'), {
        'data-agy-auto-action': 'cleanup-legacy-anchors',
      })
    );
    legacyCard.append(
      lTop,
      makeOwnEl(
        'div',
        'agy-am-card-desc',
        tr(
          '检测到已退休的 .agents/rules/anchors.local.md（仍会被每轮注入），可一键安全清理。',
          'Found retired .agents/rules/anchors.local.md (still injected each turn). Remove safely in 1 click.'
        )
      ),
      lRow
    );
    frag.appendChild(legacyCard);
  }
}
