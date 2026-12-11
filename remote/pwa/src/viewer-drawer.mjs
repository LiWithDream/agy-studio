/**
 * AGY Studio Remote PWA — Sandboxed Read-Only Artifact & Git Diff Viewer Drawer
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { appendNodes, clearNode, copyTextWithFeedback, el, formatBytes, formatRelativeTime } from './ui-helpers.mjs';
import { formatWriteError } from './mobile-enhancements.mjs';
import { renderSafeMarkdown } from './timeline-view.mjs';

const ARTIFACT_KIND_BADGES = {
  plan: ['计划', 'info'],
  walkthrough: ['总结', 'ok'],
  task: ['清单', 'warn'],
};

function artifactKindBadge(kind) {
  const [label, tone] = Object.hasOwn(ARTIFACT_KIND_BADGES, kind) ? ARTIFACT_KIND_BADGES[kind] : ['文档', 'neutral'];
  return { label, tone };
}

function statusBadgeTone(status) {
  return status === 'A' || status === '?' ? 'ok' : status === 'D' ? 'danger' : status === 'R' ? 'info' : 'warn';
}

export function renderUnifiedDiffDom(diffText, { wrap = false } = {}) {
  const wrapEl = el('div', { className: 'rc-diff-code', 'data-wrap': wrap ? 'true' : 'false' });
  const text = String(diffText || '');
  if (!text.trim()) {
    wrapEl.appendChild(el('div', { className: 'rc-empty', text: '无文本差异（可能是空变更或二进制文件）。' }));
    return wrapEl;
  }
  const lines = text.split('\n');
  let oldLn = 0;
  let newLn = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    let kind = 'ctx';
    let lnText = '';
    const hunkMatch = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
    if (hunkMatch) {
      kind = 'hunk';
      oldLn = Number(hunkMatch[1]);
      newLn = Number(hunkMatch[2]);
      lnText = '··';
    } else if (line.startsWith('diff --git')) {
      kind = 'meta';
      oldLn = 0;
      newLn = 0;
    } else if (
      line.startsWith('+++') ||
      line.startsWith('---') ||
      line.startsWith('index ') ||
      line.startsWith('\\') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('Binary files ')
    ) {
      kind = 'meta';
    } else if (line.startsWith('+')) {
      kind = 'add';
      lnText = newLn > 0 ? String(newLn++) : '';
    } else if (line.startsWith('-')) {
      kind = 'del';
      lnText = oldLn > 0 ? String(oldLn++) : '';
    } else {
      if (oldLn > 0) oldLn++;
      if (newLn > 0) lnText = String(newLn++);
    }
    wrapEl.appendChild(
      el(
        'div',
        { className: `rc-diff-line is-${kind}` },
        el('span', { className: 'rc-diff-ln', text: lnText }),
        el('span', { className: 'rc-diff-text', text: line || ' ' })
      )
    );
  }
  return wrapEl;
}

function renderArtifactsTab(viewer, { canWrite, online, onSelectArtifact, onRefreshArtifacts, onDownloadArtifact, onQuickReply }) {
  const body = el('div', { className: 'rc-viewer-body' });
  if (viewer.artifactsLoading) {
    body.appendChild(el('div', { className: 'rc-empty', text: '正在加载会话文档列表…' }));
    return body;
  }
  if (viewer.artifactsError) {
    body.appendChild(el('div', { className: 'rc-error-banner', text: viewer.artifactsError }));
    return body;
  }
  const list = Array.isArray(viewer.artifacts) ? viewer.artifacts : [];
  if (list.length === 0) {
    body.appendChild(
      el(
        'div',
        { className: 'rc-empty' },
        el('div', { text: '当前会话暂无 Markdown 文档（如 implementation_plan.md / walkthrough.md）。' }),
        el('button', {
          type: 'button',
          className: 'rc-btn is-sm',
          text: '重新扫描',
          onClick: () => onRefreshArtifacts?.(),
        })
      )
    );
    return body;
  }

  // Selector strip
  const chips = el('div', { className: 'rc-viewer-chips' });
  for (const item of list) {
    const selected = viewer.activeArtifactName === item.name;
    const badge = artifactKindBadge(item.kind);
    chips.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'rc-chip',
          'aria-pressed': selected ? 'true' : 'false',
          onClick: () => onSelectArtifact?.(item.name),
        },
        el('span', { className: 'rc-pill', 'data-tone': badge.tone, text: badge.label }),
        el('span', { text: item.name })
      )
    );
  }
  body.appendChild(chips);

  if (viewer.artifactReadLoading) {
    body.appendChild(el('div', { className: 'rc-empty', text: '正在读取文档内容…' }));
    return body;
  }
  if (viewer.artifactReadError) {
    body.appendChild(el('div', { className: 'rc-error-banner', text: viewer.artifactReadError }));
    return body;
  }
  const doc = viewer.activeArtifactDoc;
  if (!doc) {
    body.appendChild(el('div', { className: 'rc-empty', text: '请选择上方文档查看内容。' }));
    return body;
  }

  const copyBtn = el('button', {
    type: 'button',
    className: 'rc-btn is-sm',
    text: '复制全文',
    onClick: () => copyTextWithFeedback(copyBtn, doc.content || '', { idleText: '复制全文', doneText: '已复制' }),
  });

  const actionButtons = [copyBtn];
  if (onDownloadArtifact && doc.name) {
    actionButtons.push(
      el('button', {
        type: 'button',
        className: 'rc-btn is-sm',
        text: '⬇ 下载',
        onClick: () => onDownloadArtifact(viewer.cascadeId, doc.name),
      })
    );
  }
  if (canWrite && online && doc.kind === 'plan') {
    actionButtons.push(
      el('button', {
        type: 'button',
        className: 'rc-btn is-sm is-primary',
        text: '填入「批准按计划执行」',
        onClick: () => onQuickReply?.('批准该计划，请开始按方案实施。'),
      })
    );
  }

  body.appendChild(
    el(
      'div',
      { className: 'rc-viewer-meta-row' },
      el('span', {
        className: 'rc-convo-meta',
        text: `${doc.name} · ${formatBytes(doc.sizeBytes)}${doc.updatedAt ? ` · ${formatRelativeTime(doc.updatedAt)}` : ''}`,
      }),
      el('div', { className: 'rc-dock-group' }, ...actionButtons)
    )
  );
  if (doc.truncated) {
    body.appendChild(
      el('div', { className: 'rc-viewer-warn', text: '文档超过 128 KB 上限，已截断显示前段内容。' })
    );
  }
  body.appendChild(el('div', { className: 'rc-viewer-md' }, renderSafeMarkdown(doc.content || '')));
  return body;
}

function renderGitTab(
  viewer,
  { projects = [], onRefreshGit, onSelectProjectGit, onSelectDirtyFile, onSelectCommit, onSelectCommitFile, onBackToGitList, onToggleDiffWrap }
) {
  const body = el('div', { className: 'rc-viewer-body' });
  if (viewer.gitLoading) {
    body.appendChild(el('div', { className: 'rc-empty', text: '正在读取仓库 Git 状态…' }));
    return body;
  }
  const buildProjectPicker = () =>
    Array.isArray(projects) && projects.length > 0 && onSelectProjectGit
      ? el(
          'div',
          { className: 'rc-viewer-file-list' },
          ...projects.map((p) =>
            el(
              'button',
              {
                type: 'button',
                className: 'rc-viewer-file-row',
                onClick: () => onSelectProjectGit(p.id),
              },
              el('span', { className: 'rc-pill', 'data-tone': 'info', text: 'Git' }),
              el('span', { className: 'rc-viewer-file-path', text: p.name || p.shortPath || p.id }),
              p.shortPath ? el('span', { className: 'rc-viewer-file-stat', text: p.shortPath }) : null
            )
          )
        )
      : null;

  if (viewer.gitError) {
    body.appendChild(el('div', { className: 'rc-error-banner', text: viewer.gitError }));
    const fallbackPicker = buildProjectPicker();
    if (fallbackPicker) {
      body.appendChild(el('div', { className: 'rc-convo-meta', text: '可选择其他已授权仓库查看 Git 变更：' }));
      body.appendChild(fallbackPicker);
    }
    return body;
  }

  const status = viewer.gitStatus;
  if (!status) {
    const pickerList = buildProjectPicker();
    body.appendChild(
      el(
        'div',
        { className: 'rc-empty' },
        el('div', {
          text: pickerList
            ? '当前会话未绑定特定 Git 分支，可直接选择下方项目查看变更：'
            : '当前会话未绑定本地 Git 仓库，可在概览页选择任意项目查看 Git 变更。',
        }),
        pickerList ? null : el('button', {
          type: 'button',
          className: 'rc-btn is-sm',
          text: '重试读取',
          onClick: () => onRefreshGit?.(),
        })
      )
    );
    if (pickerList) body.appendChild(pickerList);
    return body;
  }

  // Repo header summary
  const repoPills = [
    el('span', { className: 'rc-pill', 'data-tone': 'info', text: `⎇ ${status.branch || 'HEAD'}` }),
    el('span', {
      className: 'rc-pill',
      'data-tone': status.dirtyCount > 0 ? 'warn' : 'ok',
      text: status.dirtyCount > 0 ? `${status.dirtyCount} 个修改` : '工作区干净',
    }),
  ];
  if (status.added > 0 || status.deleted > 0) {
    repoPills.push(el('span', { className: 'rc-pill', text: `+${status.added} / -${status.deleted}` }));
  }
  if (status.ahead > 0) {
    repoPills.push(el('span', { className: 'rc-pill', 'data-tone': 'info', text: `↑${status.ahead}` }));
  }
  if (status.behind > 0) {
    repoPills.push(el('span', { className: 'rc-pill', 'data-tone': 'warn', text: `↓${status.behind}` }));
  }

  const activeProjId = viewer.projectId || status.projectId || '';
  const switcherSelect =
    Array.isArray(projects) && projects.length > 1 && onSelectProjectGit
      ? el(
          'select',
          {
            className: 'rc-select rc-viewer-proj-select',
            'aria-label': '切换仓库',
            title: '切换查看其他项目仓库',
            value: activeProjId,
            onChange: (ev) => {
              const nextPid = String(ev.target?.value || '');
              if (nextPid) onSelectProjectGit(nextPid);
            },
          },
          ...projects.map((p) =>
            el('option', {
              value: p.id,
              text: p.name || p.shortPath || p.id,
              ...(p.id === activeProjId ? { selected: 'selected' } : {}),
            })
          )
        )
      : null;

  body.appendChild(
    el(
      'div',
      { className: 'rc-viewer-meta-row' },
      el(
        'div',
        { className: 'rc-viewer-repo-head' },
        switcherSelect ? null : el('strong', { text: status.repoName || 'Git 仓库' }),
        status.shortPath ? el('span', { className: 'rc-mono rc-ov-muted', text: status.shortPath }) : null
      ),
      el(
        'div',
        { className: 'rc-dock-group' },
        switcherSelect,
        el('button', {
          type: 'button',
          className: 'rc-btn is-sm',
          text: '刷新',
          onClick: () => onRefreshGit?.(),
        })
      )
    )
  );
  body.appendChild(el('div', { className: 'rc-studio-pills' }, ...repoPills));

  // If viewing a specific file diff
  if (viewer.diffTarget) {
    body.appendChild(
      el(
        'div',
        { className: 'rc-viewer-subhead' },
        el('button', {
          type: 'button',
          className: 'rc-btn is-sm',
          text: '‹ 返回列表',
          onClick: () => onBackToGitList?.(),
        }),
        el('span', {
          className: 'rc-mono rc-viewer-filepath',
          text: viewer.diffTarget.commitHash
            ? `${viewer.diffTarget.commitHash.slice(0, 7)} · ${viewer.diffTarget.filePath}`
            : viewer.diffTarget.filePath,
        }),
        onToggleDiffWrap
          ? el('button', {
              type: 'button',
              className: 'rc-btn is-sm rc-diff-wrap-btn',
              'aria-pressed': viewer.diffWrap ? 'true' : 'false',
              text: '自动换行',
              onClick: () => onToggleDiffWrap(),
            })
          : null
      )
    );
    if (viewer.diffLoading) {
      body.appendChild(el('div', { className: 'rc-empty', text: '正在加载单文件 Diff…' }));
      return body;
    }
    if (viewer.diffError) {
      body.appendChild(el('div', { className: 'rc-error-banner', text: viewer.diffError }));
      return body;
    }
    if (viewer.diffResult?.truncated) {
      body.appendChild(
        el('div', { className: 'rc-viewer-warn', text: 'Diff 超过 64 KB 上限，已截断显示。' })
      );
    }
    body.appendChild(renderUnifiedDiffDom(viewer.diffResult?.diff || '', { wrap: Boolean(viewer.diffWrap) }));
    return body;
  }

  const buildGitFileList = (files, onSelect) =>
    el(
      'div',
      { className: 'rc-viewer-file-list' },
      ...files.map((f) =>
        el(
          'button',
          {
            type: 'button',
            className: 'rc-viewer-file-row',
            disabled: Boolean(f.sensitive),
            onClick: () => {
              if (!f.sensitive) onSelect?.(f.path);
            },
          },
          el('span', { className: 'rc-pill', 'data-tone': f.sensitive ? 'danger' : statusBadgeTone(f.status), text: f.status || 'M' }),
          el('span', { className: 'rc-mono rc-viewer-file-path', text: f.path }),
          f.sensitive
            ? el('span', { className: 'rc-pill', 'data-tone': 'danger', text: '敏感已隐藏' })
            : el('span', { className: 'rc-viewer-file-stat', text: `+${f.added || 0} -${f.deleted || 0}` })
        )
      )
    );

  // If viewing files in a selected commit
  if (viewer.selectedCommit) {
    body.appendChild(
      el(
        'div',
        { className: 'rc-viewer-subhead' },
        el('button', {
          type: 'button',
          className: 'rc-btn is-sm',
          text: '‹ 返回仓库',
          onClick: () => onBackToGitList?.(true),
        }),
        el('span', {
          className: 'rc-mono',
          text: `${viewer.selectedCommit.shortHash} ${viewer.selectedCommit.subject || ''}`,
        })
      )
    );
    if (viewer.commitFilesLoading) {
      body.appendChild(el('div', { className: 'rc-empty', text: '正在加载提交文件列表…' }));
      return body;
    }
    if (viewer.commitFilesError) {
      body.appendChild(el('div', { className: 'rc-error-banner', text: viewer.commitFilesError }));
      return body;
    }
    const cFiles = Array.isArray(viewer.commitFiles) ? viewer.commitFiles : [];
    body.appendChild(buildGitFileList(cFiles, (filePath) => onSelectCommitFile?.(viewer.selectedCommit.hash, filePath)));
    return body;
  }

  // Dirty files list
  const dirty = Array.isArray(status.dirtyFiles) ? status.dirtyFiles : [];
  body.appendChild(el('div', { className: 'rc-sec-label', text: `工作区变更 (${dirty.length})` }));
  if (dirty.length === 0) {
    body.appendChild(el('div', { className: 'rc-convo-meta', text: '当前工作区没有未提交的变更。' }));
  } else {
    body.appendChild(buildGitFileList(dirty, onSelectDirtyFile));
  }

  // Recent commits
  const commits = Array.isArray(status.commits) ? status.commits : [];
  if (commits.length > 0) {
    body.appendChild(el('div', { className: 'rc-sec-label', text: `最近提交 (${commits.length})` }));
    const commitList = el('div', { className: 'rc-viewer-file-list' });
    for (const c of commits) {
      commitList.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: 'rc-viewer-commit-row',
            onClick: () => onSelectCommit?.(c),
          },
          el(
            'div',
            { className: 'rc-convo-top' },
            el('span', { className: 'rc-pill', 'data-tone': 'neutral', text: c.shortHash }),
            el('span', { className: 'rc-viewer-commit-subj', text: c.subject || '(无提交说明)' })
          ),
          el('div', {
            className: 'rc-convo-meta',
            text: `${c.author || ''}${c.date ? ` · ${formatRelativeTime(c.date)}` : ''}`,
          })
        )
      );
    }
    body.appendChild(commitList);
  }

  return body;
}

function fmtReceiptTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

const RECEIPT_VERIFY_BADGES = {
  passed: ['✓ 测试已通过', 'ok'],
  failed: ['✕ 测试失败', 'danger'],
  unverified_after_edit: ['⚠ 改后未复测', 'warn'],
};
const RECEIPT_REVIEW_BADGES = {
  approved: ['审查通过', 'ok'],
  audited: ['已审查', 'ok'],
  pending: ['待审查', 'warn'],
  revised: ['需修订', 'warn'],
  hold: ['已拦截', 'danger'],
};

function receiptVerificationBadge(stateStr) {
  const [label, tone] = Object.hasOwn(RECEIPT_VERIFY_BADGES, stateStr) ? RECEIPT_VERIFY_BADGES[stateStr] : ['○ 未运行测试', 'neutral'];
  return { label, tone };
}

function receiptReviewBadge(status) {
  const [label, tone] = Object.hasOwn(RECEIPT_REVIEW_BADGES, status) ? RECEIPT_REVIEW_BADGES[status] : ['无印章', 'neutral'];
  return { label, tone };
}

function buildFallbackReceiptMarkdown(r) {
  if (!r || typeof r !== 'object') return '';
  const lines = [
    '## Evidence Receipt',
    '',
    `- **Verification**: \`${r.verificationState || 'no_tests'}\``,
    `- **Branch / HEAD**: \`${r.branch || 'none'}\`${r.baseBranch ? ` -> \`${r.baseBranch}\`` : ''}${r.headShortSha ? ` @ \`${r.headShortSha}\`` : ''}`,
    `- **Diff**: \`+${r.diffStat?.added || 0} / -${r.diffStat?.deleted || 0}\` (${r.diffStat?.filesChanged || 0} files, ${r.dirtyCount || 0} dirty)`,
    `- **Review / Compaction**: \`${r.reviewVerdict?.status || 'none'}\` · G${Number(r.compactionGen || 0)}`,
  ];
  return `${lines.join('\n')}\n`;
}

function renderReceiptTab(viewer, { onRefreshReceipt }) {
  const body = el('div', { className: 'rc-viewer-body' });
  if (viewer.receiptLoading) {
    body.appendChild(el('div', { className: 'rc-empty', text: '正在采集确定性交付回执…' }));
    return body;
  }
  if (viewer.receiptError) {
    body.appendChild(el('div', { className: 'rc-error-banner', text: viewer.receiptError }));
    body.appendChild(
      el('button', {
        type: 'button',
        className: 'rc-btn is-sm',
        text: '重试读取',
        onClick: () => onRefreshReceipt?.(),
      })
    );
    return body;
  }
  const r = viewer.receipt;
  if (!r) {
    body.appendChild(
      el(
        'div',
        { className: 'rc-empty' },
        el('div', { text: '请先选择一个会话以查看交付回执。' }),
        el('button', {
          type: 'button',
          className: 'rc-btn is-sm',
          text: '刷新回执',
          onClick: () => onRefreshReceipt?.(),
        })
      )
    );
    return body;
  }

  const vBadge = receiptVerificationBadge(r.verificationState);
  const rvBadge = receiptReviewBadge(r.reviewVerdict?.status);
  const mdText = typeof r.markdown === 'string' && r.markdown.trim() ? r.markdown : buildFallbackReceiptMarkdown(r);

  const copyBtn = el('button', {
    type: 'button',
    className: 'rc-btn is-sm is-primary',
    'data-rc-receipt-copy': '1',
    text: '复制 PR 回执',
    onClick: () => copyTextWithFeedback(copyBtn, mdText, { idleText: '复制 PR 回执', doneText: '已复制 Markdown' }),
  });

  body.appendChild(
    el(
      'div',
      { className: 'rc-viewer-meta-row' },
      el(
        'div',
        { className: 'rc-viewer-repo-head' },
        el('strong', { text: r.repoName || '当前会话回执' }),
        r.worktreePath ? el('span', { className: 'rc-mono rc-ov-muted', text: r.worktreePath }) : null
      ),
      el(
        'div',
        { className: 'rc-dock-group' },
        copyBtn,
        el('button', {
          type: 'button',
          className: 'rc-btn is-sm',
          text: '刷新',
          onClick: () => onRefreshReceipt?.(),
        })
      )
    )
  );

  const heroPills = [
    el('span', { className: 'rc-pill', 'data-tone': vBadge.tone, 'data-rc-receipt-state': r.verificationState, text: vBadge.label }),
    el('span', { className: 'rc-pill', 'data-tone': 'neutral', text: `G${Number(r.compactionGen || 0)}` }),
  ];
  if (r.branch) {
    heroPills.push(el('span', { className: 'rc-pill', 'data-tone': 'info', text: `⎇ ${r.branch}${r.baseBranch ? ` → ${r.baseBranch}` : ''}` }));
  }
  if (r.headShortSha) {
    heroPills.push(el('span', { className: 'rc-pill', 'data-tone': 'neutral', text: r.headShortSha }));
  }

  const heroSub =
    r.verificationState === 'unverified_after_edit' && r.commandStats?.lastEditPath
      ? `最近编辑：${r.commandStats.lastEditPath}`
      : r.commandStats?.lastTestCommand
        ? `最近测试：${r.commandStats.lastTestCommand}`
        : '所有字段均取自本地命令退出码、Git 与只读 SQLite（零 CoT 传输）';

  body.appendChild(
    el(
      'div',
      { className: 'rc-receipt-hero', 'data-tone': vBadge.tone },
      el('div', { className: 'rc-receipt-pills' }, ...heroPills),
      el('div', { className: 'rc-receipt-sub', text: heroSub })
    )
  );

  if (Array.isArray(r.warnings) && r.warnings.length > 0) {
    body.appendChild(
      el('div', {
        className: 'rc-viewer-warn',
        text: `提示：${r.warnings.join(' · ')}`,
      })
    );
  }

  const costText = r.cost?.available
    ? `${fmtReceiptTokens(r.cost.self?.totalTokens)} (${r.cost.self?.sessionCacheRate || 0}% cache)`
    : '—';

  const mkKpi = (lbl, valNode) =>
    el('div', { className: 'rc-receipt-kpi' }, el('span', { className: 'rc-receipt-kpi-lbl', text: lbl }), valNode);

  body.appendChild(
    el(
      'div',
      { className: 'rc-receipt-kpis' },
      mkKpi('代码差异', el('strong', { className: 'rc-receipt-kpi-val', text: `+${r.diffStat?.added || 0} / -${r.diffStat?.deleted || 0} (${r.diffStat?.filesChanged || 0})` })),
      mkKpi('工作区', el('strong', { className: 'rc-receipt-kpi-val', text: r.dirtyCount > 0 ? `${r.dirtyCount} 未提交 · ↑${r.ahead || 0}` : `干净 · ↑${r.ahead || 0} / ↓${r.behind || 0}` })),
      mkKpi('审查印章', el('span', { className: 'rc-pill', 'data-tone': rvBadge.tone, text: rvBadge.label })),
      mkKpi('Token 开销', el('strong', { className: 'rc-receipt-kpi-val', text: costText }))
    )
  );

  const cmds = Array.isArray(r.commands) ? r.commands : [];
  body.appendChild(
    el('div', {
      className: 'rc-sec-label',
      text: `实跑命令 (${r.commandStats?.testRuns || 0} 测试 / ${r.commandStats?.total || 0} 总计)`,
    })
  );
  if (cmds.length === 0) {
    body.appendChild(el('div', { className: 'rc-convo-meta', text: '未检测到本地命令执行记录。' }));
  } else {
    const cmdList = el('div', { className: 'rc-viewer-file-list' });
    for (const c of cmds.slice(-10).reverse()) {
      const tone = c.status === 'passed' ? 'ok' : c.status === 'failed' ? 'danger' : c.status === 'unverified' ? 'warn' : 'neutral';
      const rcTxt = c.exitCode === null || c.exitCode === undefined ? c.status : `rc=${c.exitCode}`;
      cmdList.appendChild(
        el(
          'div',
          { className: 'rc-receipt-cmd-row' },
          el('span', { className: 'rc-pill', 'data-tone': tone, text: rcTxt }),
          c.isTestCommand ? el('span', { className: 'rc-pill', 'data-tone': 'info', text: 'TEST' }) : null,
          el('span', { className: 'rc-receipt-cmd-code', text: c.command || '' })
        )
      );
    }
    body.appendChild(cmdList);
  }

  const diffFiles = Array.isArray(r.diffStat?.files) ? r.diffStat.files : [];
  if (diffFiles.length > 0) {
    body.appendChild(el('div', { className: 'rc-sec-label', text: `变更文件 (${r.diffStat.filesChanged})` }));
    const fileList = el('div', { className: 'rc-viewer-file-list' });
    for (const f of diffFiles.slice(0, 15)) {
      fileList.appendChild(
        el(
          'div',
          { className: 'rc-viewer-file-row' },
          el('span', { className: 'rc-mono rc-viewer-file-path', text: f.path }),
          el('span', { className: 'rc-viewer-file-stat', text: `+${f.added || 0} -${f.deleted || 0}` })
        )
      );
    }
    body.appendChild(fileList);
  }

  body.appendChild(
    el('div', {
      className: 'rc-receipt-ro-note',
      text: '只读回执视图（Remote 严格遵循只读权限边界，Worktree 合入操作仅限桌面端执行）。',
    })
  );

  return body;
}

export function renderViewerDrawer(
  container,
  {
    viewer,
    projects = [],
    canWrite = false,
    online = false,
    onSwitchTab = null,
    onClose = null,
    onSelectArtifact = null,
    onRefreshArtifacts = null,
    onDownloadArtifact = null,
    onQuickReply = null,
    onRefreshGit = null,
    onSelectProjectGit = null,
    onSelectDirtyFile = null,
    onSelectCommit = null,
    onSelectCommitFile = null,
    onBackToGitList = null,
    onToggleDiffWrap = null,
    onRefreshReceipt = null,
  } = {}
) {
  if (!container) return;
  clearNode(container);
  if (!viewer || !viewer.open) {
    container.classList.add('rc-hidden');
    return;
  }
  container.classList.remove('rc-hidden');

  const tab = viewer.tab === 'git' ? 'git' : viewer.tab === 'receipt' ? 'receipt' : 'artifacts';
  const sheet = el(
    'div',
    {
      className: 'rc-viewer-sheet',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '文档、代码变更与交付回执阅读器',
      onClick: (ev) => ev?.stopPropagation?.(),
    },
    el(
      'div',
      { className: 'rc-viewer-head' },
      el(
        'div',
        { className: 'rc-viewer-tabs' },
        el('button', {
          type: 'button',
          className: 'rc-chip',
          'aria-pressed': tab === 'artifacts' ? 'true' : 'false',
          text: '文档 (Artifacts)',
          onClick: () => onSwitchTab?.('artifacts'),
        }),
        el('button', {
          type: 'button',
          className: 'rc-chip',
          'aria-pressed': tab === 'git' ? 'true' : 'false',
          text: 'Git 变更',
          onClick: () => onSwitchTab?.('git'),
        }),
        el('button', {
          type: 'button',
          className: 'rc-chip',
          'data-rc-viewer-tab': 'receipt',
          'aria-pressed': tab === 'receipt' ? 'true' : 'false',
          text: '交付回执',
          onClick: () => onSwitchTab?.('receipt'),
        })
      ),
      el('button', {
        type: 'button',
        className: 'rc-icon-btn',
        'aria-label': '关闭阅读器',
        text: '✕',
        onClick: () => onClose?.(),
      })
    ),
    tab === 'git'
      ? renderGitTab(viewer, {
          projects,
          onRefreshGit,
          onSelectProjectGit,
          onSelectDirtyFile,
          onSelectCommit,
          onSelectCommitFile,
          onBackToGitList,
          onToggleDiffWrap,
        })
      : tab === 'receipt'
        ? renderReceiptTab(viewer, { onRefreshReceipt })
        : renderArtifactsTab(viewer, {
            canWrite,
            online,
            onSelectArtifact,
            onRefreshArtifacts,
            onDownloadArtifact,
            onQuickReply,
          })
  );

  const backdrop = el(
    'div',
    {
      className: 'rc-viewer-backdrop',
      onClick: () => onClose?.(),
    },
    sheet
  );
  appendNodes(container, backdrop);
}

export function createInitialViewerState() {
  return {
    open: false,
    tab: 'artifacts',
    cascadeId: '',
    projectId: '',
    artifacts: [],
    artifactsLoading: false,
    artifactsError: '',
    activeArtifactName: '',
    activeArtifactDoc: null,
    artifactReadLoading: false,
    artifactReadError: '',
    gitStatus: null,
    gitLoading: false,
    gitError: '',
    selectedCommit: null,
    commitFiles: [],
    commitFilesLoading: false,
    commitFilesError: '',
    diffTarget: null,
    diffResult: null,
    diffLoading: false,
    diffError: '',
    diffWrap: false,
    receipt: null,
    receiptLoading: false,
    receiptError: '',
  };
}

export function resolveGitScopeFromState(state, opts = {}) {
  const hasExplicitCid = Boolean(opts && Object.prototype.hasOwnProperty.call(opts, 'cascadeId'));
  const explicitPid = String(opts?.projectId || '');
  const viewerCid = String(state?.viewer?.cascadeId || '');
  const fallbackCid =
    state?.viewer?.open && state?.viewer?.projectId ? viewerCid : viewerCid || state?.selectedId || '';
  const cid = hasExplicitCid ? String(opts.cascadeId || '') : explicitPid ? '' : fallbackCid;
  const wtMeta = cid ? state?.studioOverview?.worktreeByCid?.[cid] : null;
  const projects = Array.isArray(state?.studioOverview?.projects) ? state.studioOverview.projects : [];
  let matchedUnique = '';
  if (!wtMeta?.projectId && wtMeta?.repoName) {
    const byName = projects.filter((p) => p && p.name === wtMeta.repoName);
    if (byName.length === 1) {
      matchedUnique = byName[0].id || '';
    }
  }
  const pid =
    explicitPid || state?.viewer?.projectId || wtMeta?.projectId || matchedUnique || state?.selectedProjectId || '';
  // When bound worktree was cleaned (branch cleared by studio-bridge) and repo projectId is known,
  // query by projectId directly so stale deleted worktree paths never block repo Git inspection.
  const effectiveCid = wtMeta && !wtMeta.branch && pid ? '' : cid;
  return { projectId: pid, cascadeId: effectiveCid, hasWorktreeMeta: Boolean(wtMeta) };
}

export function createViewerController({
  state,
  getHostEl,
  getWsClient,
  canSteer,
  onEnterModal,
  onLeaveModal,
  onInsertQuickReply,
  onDownloadFile = null,
}) {
  let reqSeq = 0;

  function render() {
    const host = getHostEl?.();
    if (!host) return;
    renderViewerDrawer(host, {
      viewer: state.viewer,
      projects: Array.isArray(state.studioOverview?.projects) ? state.studioOverview.projects : [],
      canWrite: Boolean(canSteer?.()),
      online: Boolean(state.hostAttached && state.wsStatus === 'connected'),
      onSwitchTab: (nextTab) => {
        state.viewer.tab = nextTab;
        if (nextTab === 'artifacts') {
          loadArtifacts(state.viewer.cascadeId || state.selectedId || '');
        } else if (nextTab === 'receipt') {
          loadReceipt(state.viewer.cascadeId || state.selectedId || '');
        } else {
          const fallbackCid = state.viewer.projectId ? '' : state.selectedId || '';
          loadGitStatus({
            cascadeId: state.viewer.cascadeId || fallbackCid,
            projectId: state.viewer.projectId || state.selectedProjectId || '',
          });
        }
        render();
      },
      onRefreshReceipt: () => {
        loadReceipt(state.viewer.cascadeId || state.selectedId || '');
      },
      onClose: () => close(),
      onSelectArtifact: (fileName) => {
        loadArtifactDoc(state.viewer.cascadeId || state.selectedId || '', fileName);
      },
      onRefreshArtifacts: () => {
        loadArtifacts(state.viewer.cascadeId || state.selectedId || '');
      },
      onDownloadArtifact: onDownloadFile
        ? (cid, fileName) => onDownloadFile(cid || state.viewer.cascadeId || state.selectedId || '', fileName)
        : null,
      onQuickReply: (text) => {
        close();
        onInsertQuickReply?.(text);
      },
      onRefreshGit: () => {
        const fallbackCid = state.viewer.projectId ? '' : state.selectedId || '';
        loadGitStatus({
          cascadeId: state.viewer.cascadeId || fallbackCid,
          projectId: state.viewer.projectId || state.selectedProjectId || '',
        });
      },
      onSelectProjectGit: (projectId) => {
        loadGitStatus({ projectId, cascadeId: '' });
      },
      onSelectDirtyFile: (filePath) => {
        loadGitDiff({ filePath });
      },
      onSelectCommit: (commit) => {
        loadCommitFiles(commit);
      },
      onSelectCommitFile: (commitHash, filePath) => {
        loadGitDiff({ commitHash, filePath });
      },
      onBackToGitList: (clearCommit = false) => {
        if (state.viewer.diffTarget) {
          reqSeq += 1;
          state.viewer.diffTarget = null;
          state.viewer.diffResult = null;
          state.viewer.diffError = '';
          state.viewer.diffLoading = false;
        } else if (clearCommit) {
          reqSeq += 1;
          state.viewer.selectedCommit = null;
          state.viewer.commitFiles = [];
          state.viewer.commitFilesError = '';
          state.viewer.commitFilesLoading = false;
        }
        render();
      },
      onToggleDiffWrap: () => {
        state.viewer.diffWrap = !state.viewer.diffWrap;
        render();
      },
    });
  }

  function clearAllLoadingFlags() {
    state.viewer.artifactsLoading = false;
    state.viewer.artifactReadLoading = false;
    state.viewer.gitLoading = false;
    state.viewer.commitFilesLoading = false;
    state.viewer.diffLoading = false;
    state.viewer.receiptLoading = false;
  }

  function close() {
    if (!state.viewer.open) return;
    reqSeq += 1;
    state.viewer.open = false;
    clearAllLoadingFlags();
    render();
    onLeaveModal?.();
  }

  async function runViewerLoad(loadKey, errKey, fetcher, onSuccess, onError = null) {
    const seq = ++reqSeq;
    clearAllLoadingFlags();
    state.viewer[loadKey] = true;
    state.viewer[errKey] = '';
    render();
    try {
      const res = await fetcher();
      if (seq !== reqSeq || !state.viewer.open) return;
      onSuccess(res);
    } catch (err) {
      if (seq !== reqSeq || !state.viewer.open) return;
      onError?.();
      state.viewer[errKey] = formatWriteError(err);
    } finally {
      if (seq === reqSeq) {
        state.viewer[loadKey] = false;
        render();
      }
    }
  }

  async function loadArtifactDoc(cascadeId, fileName) {
    const wsClient = getWsClient?.();
    if (!wsClient || !cascadeId || !fileName) return;
    state.viewer.activeArtifactName = fileName;
    state.viewer.activeArtifactDoc = null;
    await runViewerLoad(
      'artifactReadLoading',
      'artifactReadError',
      () => wsClient.readArtifact(cascadeId, fileName),
      (doc) => {
        state.viewer.activeArtifactDoc = doc;
      }
    );
  }

  async function loadArtifacts(cascadeId, targetFileName = '') {
    const wsClient = getWsClient?.();
    const prevCid = state.viewer.cascadeId;
    const switchedCid = Boolean(cascadeId && prevCid && cascadeId !== prevCid);
    if (!wsClient || !cascadeId) {
      reqSeq += 1;
      clearAllLoadingFlags();
      state.viewer.artifacts = [];
      state.viewer.activeArtifactName = '';
      state.viewer.activeArtifactDoc = null;
      state.viewer.artifactReadError = '';
      state.viewer.artifactsError = cascadeId ? '网关未连接' : '请先选择一个会话';
      render();
      return;
    }
    const seq = ++reqSeq;
    clearAllLoadingFlags();
    state.viewer.cascadeId = cascadeId;
    if (switchedCid) {
      state.viewer.artifacts = [];
      state.viewer.activeArtifactName = '';
      state.viewer.activeArtifactDoc = null;
      state.viewer.artifactReadError = '';
    }
    state.viewer.artifactsLoading = true;
    state.viewer.artifactsError = '';
    render();
    let pick = '';
    try {
      const res = await wsClient.fetchArtifacts(cascadeId);
      if (seq !== reqSeq || !state.viewer.open) return;
      const list = Array.isArray(res?.artifacts) ? res.artifacts : [];
      state.viewer.artifacts = list;
      pick =
        (targetFileName && list.find((a) => a.name === targetFileName)?.name) ||
        targetFileName ||
        list[0]?.name ||
        '';
      if (!pick) {
        state.viewer.activeArtifactName = '';
        state.viewer.activeArtifactDoc = null;
        state.viewer.artifactReadError = '';
      }
    } catch (err) {
      if (seq !== reqSeq || !state.viewer.open) return;
      state.viewer.artifacts = [];
      state.viewer.activeArtifactName = '';
      state.viewer.activeArtifactDoc = null;
      state.viewer.artifactReadError = '';
      state.viewer.artifactsError = formatWriteError(err);
    } finally {
      if (seq === reqSeq) {
        state.viewer.artifactsLoading = false;
        render();
      }
    }
    if (pick && seq === reqSeq && state.viewer.open) {
      await loadArtifactDoc(cascadeId, pick);
    }
  }

  const resolveGitScope = (opts = {}) => resolveGitScopeFromState(state, opts);

  async function loadGitStatus({ projectId = '', cascadeId = '' } = {}) {
    const wsClient = getWsClient?.();
    const scope = resolveGitScope({ projectId, cascadeId });
    Object.assign(state.viewer, {
      projectId: scope.projectId,
      cascadeId: scope.cascadeId,
      selectedCommit: null,
      commitFiles: [],
      commitFilesError: '',
      diffTarget: null,
      diffResult: null,
      diffError: '',
    });
    const hasOverviewProjects = Array.isArray(state.studioOverview?.projects) && state.studioOverview.projects.length > 0;
    if (!wsClient || (!scope.projectId && !scope.cascadeId) || (!scope.projectId && !scope.hasWorktreeMeta && hasOverviewProjects)) {
      reqSeq += 1;
      clearAllLoadingFlags();
      state.viewer.gitStatus = null;
      state.viewer.gitError = '';
      render();
      return;
    }
    await runViewerLoad(
      'gitLoading',
      'gitError',
      () => wsClient.fetchProjectGitStatus(scope),
      (res) => {
        state.viewer.gitStatus = res;
        if (res?.projectId) state.viewer.projectId = res.projectId;
      },
      () => {
        state.viewer.gitStatus = null;
      }
    );
  }

  async function loadCommitFiles(commit) {
    const wsClient = getWsClient?.();
    if (!wsClient || !commit?.hash) return;
    const scope = resolveGitScope();
    state.viewer.selectedCommit = commit;
    state.viewer.commitFiles = [];
    await runViewerLoad(
      'commitFilesLoading',
      'commitFilesError',
      () => wsClient.fetchProjectGitDiff({ ...scope, commitHash: commit.hash }),
      (res) => {
        state.viewer.commitFiles = Array.isArray(res?.files) ? res.files : [];
      }
    );
  }

  async function loadGitDiff({ filePath = '', commitHash = '' } = {}) {
    const wsClient = getWsClient?.();
    if (!wsClient || !filePath) return;
    const scope = resolveGitScope();
    state.viewer.diffTarget = { filePath, commitHash };
    state.viewer.diffResult = null;
    await runViewerLoad(
      'diffLoading',
      'diffError',
      () => wsClient.fetchProjectGitDiff({ ...scope, filePath, commitHash }),
      (res) => {
        state.viewer.diffResult = res;
      }
    );
  }

  async function loadReceipt(cascadeId = '') {
    const wsClient = getWsClient?.();
    const prevCid = state.viewer.cascadeId;
    const cid = cascadeId || state.viewer.cascadeId || state.selectedId || '';
    if (!wsClient || !cid) {
      reqSeq += 1;
      clearAllLoadingFlags();
      state.viewer.receipt = null;
      state.viewer.receiptError = cid ? '网关未连接' : '请先选择一个会话';
      render();
      return;
    }
    if (prevCid && cid !== prevCid) {
      state.viewer.receipt = null;
    }
    state.viewer.cascadeId = cid;
    await runViewerLoad(
      'receiptLoading',
      'receiptError',
      () => {
        const scope = resolveGitScope({ cascadeId: cid });
        return wsClient.fetchReceipt(cid, { projectId: scope.projectId || '', lang: 'zh' });
      },
      (res) => {
        state.viewer.receipt = res;
      },
      () => {
        state.viewer.receipt = null;
      }
    );
  }

  function openViewerTab(tab, patch) {
    const wasOpen = state.viewer.open;
    Object.assign(state.viewer, { open: true, tab }, patch);
    if (!wasOpen) onEnterModal?.();
  }

  function openArtifacts(cascadeId = '', fileName = '') {
    const cid = cascadeId || state.selectedId || '';
    const switchedCid = cid !== state.viewer.cascadeId;
    openViewerTab('artifacts', {
      cascadeId: cid,
      ...(switchedCid
        ? {
            projectId: '',
            artifacts: [],
            activeArtifactName: '',
            activeArtifactDoc: null,
            artifactReadError: '',
          }
        : {}),
    });
    loadArtifacts(cid, fileName);
  }

  function openGit({ projectId = '', cascadeId = '' } = {}) {
    const pid = projectId || '';
    const cid = cascadeId || (projectId ? '' : state.selectedId || '');
    openViewerTab('git', { projectId: pid, cascadeId: cid });
    loadGitStatus({ projectId: pid, cascadeId: cid });
  }

  function openReceipt(cascadeId = '') {
    const cid = cascadeId || state.selectedId || '';
    const switchedCid = cid !== state.viewer.cascadeId;
    openViewerTab('receipt', {
      cascadeId: cid,
      ...(switchedCid ? { projectId: '', receipt: null, receiptError: '' } : {}),
    });
    loadReceipt(cid);
  }

  return { render, close, openArtifacts, openGit, openReceipt };
}
