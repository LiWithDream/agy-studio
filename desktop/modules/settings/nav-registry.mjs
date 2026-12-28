/**
 * Canonical Navigation Registry, Breadcrumbs & Loader Mapping for AGY Studio Settings.
 */
import { isArray, isString, trimText } from '../../core/env.mjs';

export const SETTINGS_CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'chat',
    titleZh: '对话与界面',
    titleEn: 'Chat & Interface',
    descZh: '对话阅读体验与工作区面板',
    descEn: 'Conversation reading and workspace panels',
  }),
  Object.freeze({
    id: 'models',
    titleZh: '模型与工具',
    titleEn: 'Models & Tools',
    descZh: '执行模型、选择器、Codex 与 MCP',
    descEn: 'Executor, picker, Codex & MCP',
  }),
  Object.freeze({
    id: 'automation',
    titleZh: '协作与自动化',
    titleEn: 'Workflow & Automation',
    descZh: '子代理委派、交叉审查与自动压缩',
    descEn: 'Delegation, cross-review & auto-compact',
  }),
  Object.freeze({
    id: 'rules',
    titleZh: '安全与行为',
    titleEn: 'Safety & Behavior',
    descZh: '行为准则、记忆开关、命令与 Git 保护',
    descEn: 'Conduct, memory switch, commands & Git safety',
  }),
  Object.freeze({
    id: 'appearance',
    titleZh: '外观与语言',
    titleEn: 'Appearance & Language',
    descZh: '中文界面、排版字号、样式与壁纸',
    descEn: 'Chinese UI, scale, style & wallpaper',
  }),
  Object.freeze({
    id: 'remote',
    titleZh: '远程控制',
    titleEn: 'Remote Control',
    descZh: '本机网关、连接通道、配对与设备',
    descEn: 'Gateway, connection, pairing & devices',
  }),
  Object.freeze({
    id: 'system',
    titleZh: '通用与更新',
    titleEn: 'General & Updates',
    descZh: '配置导入导出与版本更新',
    descEn: 'Configuration backup & updates',
  }),
]);

export const SETTINGS_VIEWS = Object.freeze({
  l1: Object.freeze({ id: 'l1', level: 1, parent: '', titleZh: 'AGY Studio 设置', titleEn: 'AGY Studio Settings' }),
  ...Object.fromEntries(
    SETTINGS_CATEGORIES.map((cat) => [
      cat.id,
      Object.freeze({ ...cat, level: 2, parent: 'l1' }),
    ])
  ),
  'models-catalog': Object.freeze({
    id: 'models-catalog',
    level: 3,
    parent: 'models',
    titleZh: '模型目录',
    titleEn: 'Model Catalog',
  }),
  'models-codex': Object.freeze({
    id: 'models-codex',
    level: 3,
    parent: 'models',
    titleZh: 'Codex 连接与中转',
    titleEn: 'Codex Connection & Relay',
  }),
  'rules-git-repos': Object.freeze({
    id: 'rules-git-repos',
    level: 3,
    parent: 'rules',
    titleZh: '全部仓库策略与拦截记录',
    titleEn: 'Repository Policies & Blocks',
  }),
  'appearance-wallpaper': Object.freeze({
    id: 'appearance-wallpaper',
    level: 3,
    parent: 'appearance',
    titleZh: '桌面壁纸工坊',
    titleEn: 'Wallpaper Studio',
  }),
});

export const LEGACY_VIEW_ALIASES = Object.freeze({
  workspace: 'chat',
  stream: 'chat',
  'stream-auto-compact': 'automation',
  'models-opus-gate': 'automation',
  'models-theme': 'models',
  'models-tiers': 'models-catalog',
  'models-hidden': 'models-catalog',
  'workspace-git-workflow': 'rules-git-repos',
  'appearance-studio': 'appearance-wallpaper',
});

const VIEW_LOADERS = Object.freeze({
  l1: Object.freeze(['remote']),
  chat: Object.freeze(['gemini']),
  models: Object.freeze(['codex']),
  'models-catalog': Object.freeze([]),
  'models-codex': Object.freeze(['codex']),
  automation: Object.freeze([]),
  rules: Object.freeze(['git']),
  'rules-git-repos': Object.freeze(['git']),
  appearance: Object.freeze([]),
  'appearance-wallpaper': Object.freeze(['appearance']),
  remote: Object.freeze(['remote']),
  system: Object.freeze(['update']),
});

export function resolveCanonicalView(view, defaultView = 'l1') {
  if (!isString(view)) return defaultView;
  const key = trimText(view);
  if (!key || key === 'workspace-ai-suggestions') return defaultView;
  if (Object.hasOwn(SETTINGS_VIEWS, key)) return key;
  if (Object.hasOwn(LEGACY_VIEW_ALIASES, key)) return LEGACY_VIEW_ALIASES[key];
  return defaultView;
}

export function getViewMeta(view, L, parentView = '') {
  const canonical = resolveCanonicalView(view, 'l1');
  const entry = SETTINGS_VIEWS[canonical] || SETTINGS_VIEWS.l1;
  const parentKey = parentView ? resolveCanonicalView(parentView, '') : entry.parent;
  const parentEntry = parentKey ? SETTINGS_VIEWS[parentKey] : null;
  return {
    title: L(entry.titleZh, entry.titleEn),
    parent: parentEntry ? L(parentEntry.titleZh, parentEntry.titleEn) : '',
  };
}

export function buildBreadcrumbTrail(stack, L) {
  if (!isArray(stack) || stack.length <= 1) return '';
  return stack
    .slice(0, -1)
    .map((entry) => entry?.meta?.title || getViewMeta(entry?.view || 'l1', L)?.title || '')
    .filter(Boolean)
    .join(' / ');
}

export function getViewRequiredLoaders(view) {
  const canonical = resolveCanonicalView(view, 'l1');
  return new Set(VIEW_LOADERS[canonical] || []);
}
