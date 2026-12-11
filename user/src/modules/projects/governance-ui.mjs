/**
 * Standalone Project Governance UI Controller (`mode` + `gates` + `initProjectGit` + `/grill-me` Customize).
 * Renders the Cockpit Governance Card (for both Git & non-Git directories, independent of worktrees),
 * binds init-git / mode / gates / /grill-me / dismiss actions,
 * and computes Topbar governance chip state (`#agy-conv-project-bar .ag-cpb-gov`).
 */
import { desktopRpc } from '../../../../studio/shared/rpc-client.mjs';
import { h } from '../../core/dom-svg.mjs';

export function createProjectGovernanceUi(ctx) {
  const {
    L,
    rtState,
    pState,
    pHooks,
    showProjectsFloatingNotice,
    fetchProjectWorkspaceStatus,
  } = ctx;

  function resolvePolicyBadge(dirPath, wsStatus) {
    if (!dirPath) return null;
    return pState.pdWorkflowPolicyByProj?.[dirPath] || wsStatus?.workflowPolicy || pState.projectsWorkspaceStatusMap?.[dirPath]?.workflowPolicy || null;
  }

  function isDismissed(dirPath, badge) {
    if (!dirPath) return false;
    if (pState.pdGovDismissedFpByProj?.[dirPath]) return true;
    return Boolean(badge?.dismissed);
  }

  function formatModeLabel(mode) {
    if (mode === 'worktree-only') return L('工作树隔离', 'Worktree-Only');
    if (mode === 'protect-main') return L('保护主干', 'Protect main');
    return L('观察记录', 'Observe');
  }

  function buildModeSeg(activeMode, attrName, busy) {
    const modes = [
      ['observe', L('观察', 'Observe')],
      ['protect-main', L('护主干', 'Protect Main')],
      ['worktree-only', L('工作树', 'Worktree')],
    ];
    return h(
      'div',
      { className: 'ag-pd-wt-policy-seg', role: 'radiogroup', 'aria-label': L('Git 工作流保护级别', 'Git Workflow tier') },
      modes.map(([m, lbl]) =>
        h('button', { type: 'button', className: 'ag-pd-wt-policy-btn', role: 'radio', [attrName]: m, 'aria-checked': activeMode === m ? 'true' : 'false', disabled: busy }, lbl)
      )
    );
  }

  function buildGateRow(label, gateKey, options, activeVal, busy) {
    return h(
      'div',
      { className: 'ag-pd-wt-policy-row' },
      h('span', { className: 'ag-pd-wt-policy-lbl' }, label),
      h(
        'div',
        { className: 'ag-pd-wt-policy-seg', role: 'radiogroup', 'aria-label': label },
        options.map(([val, txt]) =>
          h('button', { type: 'button', className: 'ag-pd-wt-policy-btn', role: 'radio', 'data-ag-pd-gov-gate': gateKey, 'data-ag-pd-gov-val': val, 'aria-checked': activeVal === val ? 'true' : 'false', disabled: busy }, txt)
        )
      )
    );
  }

  function buildCockpitGovernanceCard({ project, wsStatus, hasLocalDir }) {
    if (!hasLocalDir || !project?.dirPath) return null;
    const wfPolicy = resolvePolicyBadge(project.dirPath, wsStatus);
    if (!wfPolicy || wfPolicy.localGuardrailActive || wfPolicy.gitState === 'unknown') return null;

    const effectiveWs = wsStatus || pState.projectsWorkspaceStatusMap?.[project.dirPath] || null;
    const hasConfirmedGit = Boolean(effectiveWs?.git || (Array.isArray(effectiveWs?.worktrees) && effectiveWs.worktrees.length > 0));
    const busy = Boolean(pState.pdWtBusyKey === project.dirPath || pState.pdGovInitBusyByProj?.[project.dirPath]);
    const showNonGit = wfPolicy.gitState === 'none' && !hasConfirmedGit && wfPolicy.source === 'default' && !isDismissed(project.dirPath, wfPolicy);

    if (showNonGit) {
      const initBusy = Boolean(pState.pdGovInitBusyByProj?.[project.dirPath]);
      const initMode = pState.pdGovInitModeByProj?.[project.dirPath] || wfPolicy.mode || 'observe';
      const initLbl = initBusy ? L('初始化中…', 'Initializing…') : L('初始化 Git', 'Init Git');
      return h(
        'div',
        { className: 'ag-pd-section ag-pd-gov-card', 'data-ag-pd-gov-card': 'true', 'data-kind': 'nogit' },
        h('div', { className: 'ag-pd-sec-hdr' }, h('span', { className: 'ag-pd-sec-title' }, L('协作与保护', 'Governance')), h('span', { className: 'ag-pd-gov-pill', 'data-kind': 'nogit' }, L('未初始化 Git', 'No Git'))),
        h('div', { className: 'ag-pd-wt-policy-row' }, h('span', { className: 'ag-pd-wt-policy-lbl' }, L('初始级别', 'Tier')), buildModeSeg(initMode, 'data-ag-pd-gov-init-mode', busy)),
        h(
          'div',
          { className: 'ag-pd-wt-nudge ag-pd-gov-nudge', 'data-kind': 'nogit' },
          h('span', { className: 'ag-pd-wt-nudge-txt' }, L('当前目录尚未初始化 Git', 'Not a Git repository yet')),
          h(
            'div',
            { className: 'ag-pd-wt-nudge-acts' },
            h('button', { type: 'button', className: 'ag-pd-wt-nudge-btn is-strong', 'data-ag-pd-gov-init-git': 'true', disabled: busy }, initLbl),
            h('button', { type: 'button', className: 'ag-pd-wt-nudge-btn', 'data-ag-pd-gov-customize': 'true', disabled: busy }, L('对话定制', 'Customize')),
            h('button', { type: 'button', className: 'ag-pd-wt-nudge-close', 'data-ag-pd-gov-dismiss': 'true', 'aria-label': L('忽略提示', 'Dismiss') }, '×')
          )
        )
      );
    }

    if (wfPolicy.gitState === 'ready' || hasConfirmedGit) {
      const curMode = wfPolicy.mode || 'observe';
      const gates = wfPolicy.gates && typeof wfPolicy.gates === 'object' ? wfPolicy.gates : {};
      return h(
        'div',
        { className: 'ag-pd-section ag-pd-gov-card is-compact', 'data-ag-pd-gov-card': 'true', 'data-kind': 'policy' },
        h('div', { className: 'ag-pd-sec-hdr' }, h('span', { className: 'ag-pd-sec-title' }, L('协作与保护', 'Governance')), h('span', { className: 'ag-pd-gov-pill', 'data-kind': 'policy' }, formatModeLabel(curMode))),
        h('div', { className: 'ag-pd-wt-policy-row' }, h('span', { className: 'ag-pd-wt-policy-lbl' }, L('护栏级别', 'Mode')), buildModeSeg(curMode, 'data-ag-pd-gov-mode', busy)),
        buildGateRow(L('审查关卡', 'Review'), 'review', [['inherit', L('全局', 'Global')], ['off', L('关', 'Off')], ['semi', L('半自动', 'Semi')], ['auto', L('自动', 'Auto')]], gates.review || 'inherit', busy),
        buildGateRow(L('脚本锁', 'Locks'), 'shellLocks', [['hook', L('Hook', 'Hook')], ['launcher', L('启动器', 'Launcher')]], gates.shellLocks || 'hook', busy),
        buildGateRow(L('远端安全', 'Remote'), 'remoteKill', [['guarded', L('共享护栏', 'Guarded')], ['dedicated', L('独占自主', 'Dedicated')]], gates.remoteKill || 'guarded', busy),
        h(
          'div',
          { className: 'ag-pd-wt-policy-row' },
          h('span', { className: 'ag-pd-wt-policy-lbl' }, L('交互定制', 'Interactive')),
          h('button', { type: 'button', className: 'ag-pd-wt-policy-custom', 'data-ag-pd-gov-customize': 'true', disabled: busy }, L('对话定制 (/grill-me)', 'Customize (/grill-me)'))
        )
      );
    }

    return null;
  }

  function bindCockpitGovernanceEvents({ el, project, onRefreshStatus, startNewChatInProject }) {
    if (!el || !project?.dirPath) return;
    const dirPath = project.dirPath;

    const applyPolicyPayload = (payload, noticeMsg) => {
      if (pState.pdWtBusyKey || !desktopRpc.isAvailable()) return;
      pState.pdWtBusyKey = dirPath;
      pHooks.renderProjectsView?.();
      desktopRpc.git.policy
        .set(payload)
        .then((res) => {
          pState.pdWtBusyKey = '';
          if (rtState.disposed) return;
          if (!res || !res.ok) {
            showProjectsFloatingNotice(res?.error || L('应用策略失败', 'Failed to apply governance policy'));
            pHooks.renderProjectsView?.();
            return;
          }
          const policyMap = (pState.pdWorkflowPolicyByProj ||= {});
          const prevWf = policyMap[dirPath] || {};
          const nextGates = payload.gatesPatch
            ? { ...(prevWf.gates || {}), ...payload.gatesPatch }
            : payload.gates !== undefined
              ? payload.gates
              : prevWf.gates || null;
          policyMap[dirPath] = {
            ...prevWf,
            gitState: 'ready',
            mode: payload.mode || prevWf.mode || 'observe',
            source: 'project',
            localGuardrailActive: false,
            gates: nextGates,
          };
          if (pState.govOnboardingByProj) delete pState.govOnboardingByProj[dirPath];
          showProjectsFloatingNotice(noticeMsg);
          onRefreshStatus?.('', true);
          pHooks.syncConvProjectTopbar?.();
          pHooks.renderProjectsView?.();
        });
    };

    el.querySelectorAll('[data-ag-pd-gov-init-mode]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const mode = btn.getAttribute('data-ag-pd-gov-init-mode') || 'observe';
        (pState.pdGovInitModeByProj ||= {})[dirPath] = mode;
        pHooks.renderProjectsView?.();
      });
    });

    el.querySelectorAll('[data-ag-pd-gov-init-git]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const wf = resolvePolicyBadge(dirPath);
        if (pState.pdGovInitBusyByProj?.[dirPath] || !desktopRpc.isAvailable()) return;
        const mode = pState.pdGovInitModeByProj?.[dirPath] || wf?.mode || 'observe';
        (pState.pdGovInitBusyByProj ||= {})[dirPath] = true;
        pHooks.renderProjectsView?.();
        desktopRpc.git.repo
          .init({
            dirPath,
            mode,
            overrideReason: 'initProjectGit from cockpit',
          })
          .then((res) => {
            (pState.pdGovInitBusyByProj ||= {})[dirPath] = false;
            if (rtState.disposed) return;
            if (!res || !res.ok) {
              if (res?.error === 'already_git') {
                onRefreshStatus?.('', true);
                showProjectsFloatingNotice(L('该目录已是 Git 仓库，已同步最新状态', 'Directory is already a Git repository; refreshed status'));
              } else {
                showProjectsFloatingNotice(res?.error || L('初始化 Git 失败', 'Failed to initialize Git'));
              }
              pHooks.renderProjectsView?.();
              return;
            }
            (pState.pdWorkflowPolicyByProj ||= {})[dirPath] = res.workflowPolicy || {
              gitState: 'ready',
              mode: res.appliedMode || mode,
              source: 'project',
              localGuardrailActive: false,
              gates: null,
            };
            if (pState.pdGovInitModeByProj) delete pState.pdGovInitModeByProj[dirPath];
            if (pState.govOnboardingByProj) delete pState.govOnboardingByProj[dirPath];
            const msg = res.downgradedFromWorktree
              ? L(
                  '已初始化 Git 并启用 protect-main（缺少 Git 提交身份，已自动降级以保障可用性）',
                  'Initialized Git with protect-main (downgraded from worktree-only: missing Git commit identity)'
                )
              : L(`已初始化 Git 并启用 ${res.appliedMode || mode}`, `Initialized Git with ${res.appliedMode || mode}`);
            showProjectsFloatingNotice(msg);
            onRefreshStatus?.('', true);
            pHooks.syncConvProjectTopbar?.();
            pHooks.renderProjectsView?.();
          })
          .catch(() => {
            (pState.pdGovInitBusyByProj ||= {})[dirPath] = false;
            pHooks.renderProjectsView?.();
          });
      });
    });

    el.querySelectorAll('[data-ag-pd-gov-mode]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const mode = btn.getAttribute('data-ag-pd-gov-mode') || '';
        if (!mode) return;
        applyPolicyPayload({ dirPath, mode }, L(`Git 护栏：${formatModeLabel(mode)}`, `Git guard: ${formatModeLabel(mode)}`));
      });
    });

    el.querySelectorAll('[data-ag-pd-gov-gate][data-ag-pd-gov-val]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const gateKey = btn.getAttribute('data-ag-pd-gov-gate') || '';
        const val = btn.getAttribute('data-ag-pd-gov-val') || '';
        if (!gateKey || !val) return;
        applyPolicyPayload({ dirPath, gatesPatch: { [gateKey]: val } }, L('已更新项目护栏门禁', 'Updated project governance gate'));
      });
    });

    el.querySelectorAll('[data-ag-pd-gov-customize]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const prompt = L(
          `请加载 project-governance skill，结合 /grill-me 方式帮我定制本项目（${project.name}）的协作与保护规则：先检查目录结构与仓库状态，再向我确认关键偏好。`,
          `Please load the project-governance skill and use a quick /grill-me flow to customize governance and collaboration rules for this project (${project.name}). Inspect the folder structure first, then ask concise preference questions.`
        );
        (startNewChatInProject || pHooks.startNewChatInProject)?.(project, prompt);
      });
    });

    el.querySelectorAll('[data-ag-pd-gov-dismiss]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        (pState.pdGovDismissedFpByProj ||= {})[dirPath] = 'dismissed';
        if (pState.pdWorkflowPolicyByProj?.[dirPath]) {
          pState.pdWorkflowPolicyByProj[dirPath] = {
            ...pState.pdWorkflowPolicyByProj[dirPath],
            dismissed: true,
          };
        }
        pHooks.syncConvProjectTopbar?.();
        pHooks.renderProjectsView?.();
      });
    });
  }

  function getTopbarGovernanceChipState(project) {
    if (!project?.dirPath) return { show: false, sig: '0' };
    const wfPolicy = resolvePolicyBadge(project.dirPath);
    if (!wfPolicy || wfPolicy.localGuardrailActive || wfPolicy.gitState === 'unknown') return { show: false, sig: '0' };

    const cachedWs = pState.projectsWorkspaceStatusMap?.[project.dirPath] || null;
    const hasConfirmedGit = Boolean(
      cachedWs?.git || (Array.isArray(cachedWs?.worktrees) && cachedWs.worktrees.length > 0)
    );

    const isFresh = Boolean(pState.govOnboardingByProj?.[project.dirPath]);
    if (
      wfPolicy.gitState === 'none' &&
      !hasConfirmedGit &&
      isFresh &&
      !isDismissed(project.dirPath, wfPolicy)
    ) {
      const label = L('未初始化 Git · 设置', 'No Git · Setup');
      const title = L('新项目初始化 · 点击前往驾驶舱确认或定制规则', 'New project setup · Click to configure governance');
      return {
        show: true,
        kind: 'onboarding',
        label,
        title,
        sig: `1:onboard:${wfPolicy.mode || 'observe'}`,
      };
    }

    return { show: false, sig: '0' };
  }

  return {
    buildCockpitGovernanceCard,
    bindCockpitGovernanceEvents,
    getTopbarGovernanceChipState,
    warmProjectGovernanceStatus: fetchProjectWorkspaceStatus,
  };
}
