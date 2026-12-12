import { btn, copyTextWithFeedback, createSvgIcon, div, el, normalizeStepStatus, span } from './ui-helpers.mjs';

// Only shorten the preview. The expanded view and clipboard keep the exact command.
export function commandPreview(command) {
  let line = String(command || '').trim();
  const shell = line.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))\s+([\s\S]+)$/);
  if (shell) {
    const exe = (shell[1] || shell[2] || shell[3]).split(/[\\/]/).pop().replace(/\.exe$/i, '');
    const args = shell[4];
    const flag = /^(pwsh|powershell)$/i.test(exe) ? /^(?:-\w+\s+)*?-(?:command|c)\s+/i
      : /^(?:bash|sh|zsh)$/i.test(exe) ? /^-[a-z]*c\s+/i : /^cmd$/i.test(exe) ? /^(?:\/[ds]\s+)*\/c\s+/i : null;
    if (flag?.test(args)) {
      line = args.replace(flag, '').trim().replace(/^(["'])([\s\S]*)\1$/, '$2');
    } else if (exe && /[\\/]/.test(shell[0].slice(0, -args.length))) {
      line = exe + ' ' + args;
    }
  }
  // The Windows runner sometimes prefixes the script with UTF-8 setup.
  line = line.replace(/^(?:(?:\[Console\]::OutputEncoding|\$OutputEncoding)\s*=\s*\[(?:System\.)?Text\.Encoding\]::UTF8\s*;\s*)+/i, '') || line;
  return line.split(/\r?\n/, 1)[0].trim().slice(0, 120);
}

function commandState(item) {
  const status = normalizeStepStatus(item.status).label;
  if (['RUNNING', 'QUEUED', 'WAITING'].includes(status)) return 'active';
  if (['CANCELED', 'CANCELLED', 'CLEARED', 'INTERRUPTED', 'DECLINED'].includes(status)) return 'stopped';
  if (status === 'ERROR' || status === 'FAILED' || Number(item.tc.args?.exitCode)) return 'failed';
  return 'done';
}

export function commandSummary(items, index = null) {
  const states = items.map(commandState);
  const state = ['active', 'failed', 'stopped'].find((s) => states.includes(s)) || 'done';
  const count = states.filter((s) => s === state).length;
  const multiple = items.length > 1;
  const mixed = items.some((item) => item.toolLabel);
  const label = { active: '运行中', failed: '失败', stopped: '已停止', done: '已完成' }[state];
  const selected = items[states.lastIndexOf(state)];
  const preview = selected.toolLabel || commandPreview(selected.tc.args?.command);
  const nested = index !== null;
  return el('summary', { className: (nested ? 'rc-tool-row-sum' : 'rc-activity-summary') + ' rc-cmd-summary' },
    nested ? span('rc-cmd-index', String(index + 1).padStart(2, '0'))
      : span('rc-cmd-icon', null, null, createSvgIcon(mixed ? 'layers' : 'terminal', { size: 16 })),
    span('rc-cmd-caption', null, null,
      multiple ? span('rc-cmd-count', items.length + (mixed ? ' 项操作' : ' 条命令')) : null,
      preview ? span('rc-cmd-preview', preview) : multiple ? null : span('rc-cmd-count', '执行命令')),
    span('rc-cmd-state', null, { 'data-state': state },
      state === 'active' ? span('rc-pulse rc-tool-pulse') : null,
      multiple && state !== 'done' ? count + (mixed ? ' 项' : ' 条') + label : label),
    span('rc-cmd-arrow', null, { 'aria-hidden': 'true' })
  );
}

function codeBlock(label, text) {
  const copy = btn('rc-code-copy', '复制', () => copyTextWithFeedback(copy, text), { 'aria-label': '复制' + label });
  return div('rc-code-block', div('rc-code-head', span('', label), copy), el('pre', { className: 'rc-pre', text }));
}

export function commandBody(tc) {
  const { command, cwd, exitCode, durationMs } = tc.args || {};
  const meta = [];
  if (exitCode != null) meta.push('退出码 ' + exitCode);
  if (durationMs != null) meta.push(durationMs < 1000 ? durationMs + ' ms' : (durationMs / 1000).toFixed(1) + ' s');
  return div('rc-details-body rc-cmd-body',
    command ? codeBlock('命令', String(command)) : null,
    cwd ? div('rc-cmd-dir', createSvgIcon('folder', { size: 13 }), span('', cwd)) : null,
    tc.output ? codeBlock('输出', String(tc.output)) : null,
    meta.length ? span('rc-cmd-meta', meta.join('  ·  ')) : null
  );
}
