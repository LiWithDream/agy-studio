/**
 * Static UI Constants, Pure-DOM SVG Icons & Preview Sample Definitions for MAGA Studio Settings.
 */
import { svgEl } from '../../shared/dom-kit.mjs';

export const TRIGGER_ID = 'agy-maga-settings-trigger';
export const DRAWER_ID = 'agy-maga-settings-drawer';
export const ROOT_ID = 'agy-maga-settings-root';
export const NAV_WRAP_ID = 'ag-claude-ux-settings-nav';
export const PANEL_ID = 'ag-claude-ux-settings-panel';

function buildStrokeSvg(attrs, shapes, doc) {
  return svgEl(
    'svg',
    {
      doc,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      ...attrs,
    },
    shapes.map(([tag, shapeAttrs]) => svgEl(tag, { doc, ...shapeAttrs }))
  );
}

export function createGearIcon(doc) {
  return buildStrokeSvg(
    { viewBox: '0 0 24 24', 'stroke-width': '1.8' },
    [
      [
        'path',
        {
          d: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z',
        },
      ],
      ['circle', { cx: '12', cy: '12', r: '3' }],
    ],
    doc
  );
}

export function createCloseIcon(doc) {
  return buildStrokeSvg(
    { width: '14', height: '14', viewBox: '0 0 16 16', 'stroke-width': '1.6' },
    [['path', { d: 'M4 4l8 8M12 4l-8 8' }]],
    doc
  );
}

export function createBackIcon(doc) {
  return buildStrokeSvg(
    { width: '12', height: '12', viewBox: '0 0 16 16', 'stroke-width': '1.7' },
    [['path', { d: 'M10 3.5L5.5 8 10 12.5' }]],
    doc
  );
}

export function createChevRightIcon(doc) {
  return buildStrokeSvg(
    { className: 'agy-ms-chev', width: '13', height: '13', viewBox: '0 0 16 16', 'stroke-width': '1.6' },
    [['path', { d: 'M6 3.5L10.5 8 6 12.5' }]],
    doc
  );
}

export function createCheckSmIcon(doc) {
  return buildStrokeSvg(
    { width: '13', height: '13', viewBox: '0 0 16 16', 'stroke-width': '1.8' },
    [['path', { d: 'M3.5 8.5l3 3 6-6.5' }]],
    doc
  );
}

export function createDownSmIcon(doc) {
  return svgEl(
    'svg',
    {
      doc,
      width: '12',
      height: '12',
      viewBox: '0 -960 960 960',
      fill: 'currentColor',
      'aria-hidden': 'true',
      style: { opacity: '0.75' },
    },
    svgEl('path', { doc, d: 'M480-357.85L253.85-584L296-626.15l184,184l184-184L706.15-584L480-357.85Z' })
  );
}

const CAT_ICON_SHAPES = {
  models: [
    ['path', { d: 'M8 2l5 2.8v6.4L8 14l-5-2.8V4.8L8 2z' }],
    ['path', { d: 'M8 14V7.6M13 4.8L8 7.6 3 4.8' }],
  ],
  stream: [['path', { d: 'M3 4.5h10M3 8h7.5M3 11.5h5.5' }]],
  workspace: [
    ['rect', { x: '2.5', y: '3', width: '11', height: '10', rx: '1.8' }],
    ['path', { d: 'M10 3v10' }],
  ],
  remote: [
    ['rect', { x: '4.5', y: '1.8', width: '7', height: '12.4', rx: '1.6' }],
    ['path', { d: 'M7.2 11.8h1.6' }],
  ],
  appearance: [
    ['circle', { cx: '8', cy: '8', r: '5.5' }],
    ['path', { d: 'M8 2.5v11M8 8h5.5' }],
  ],
};

export function createCategoryIcon(id, doc) {
  const shapes = CAT_ICON_SHAPES[id];
  if (!shapes) return null;
  return buildStrokeSvg({ width: '15', height: '15', viewBox: '0 0 16 16', 'stroke-width': '1.45' }, shapes, doc);
}

const ORCH_MINI_ICON_SPECS = {
  prism: {
    attrs: { viewBox: '0 0 16 16', 'stroke-width': '1.35' },
    shapes: [
      ['path', { d: 'M1.2 8H4.6' }],
      ['path', { d: 'M7.6 4.4L10.6 8L7.6 11.6L4.6 8Z' }],
      ['path', { d: 'M11.6 4.8H14.8M11.9 8H14.8M11.6 11.2H14.8' }],
    ],
  },
  gravity: {
    attrs: { viewBox: '0 0 16 16', 'stroke-width': '1.3' },
    shapes: [
      ['circle', { cx: '8', cy: '8', r: '2.05', fill: 'currentColor', stroke: 'none' }],
      ['path', { d: 'M3.4 4.8A5.6 5.6 0 0 1 11.2 3.4' }],
      ['circle', { cx: '11.6', cy: '3.8', r: '1.1', fill: 'currentColor', stroke: 'none' }],
      ['path', { d: 'M12.6 11.2A5.6 5.6 0 0 1 4.8 12.6' }],
      ['circle', { cx: '4.4', cy: '12.2', r: '1.1', fill: 'currentColor', stroke: 'none' }],
    ],
  },
  semicircle: {
    attrs: { viewBox: '0 0 16 16', 'stroke-width': '1.2' },
    shapes: [
      ['circle', { cx: '8', cy: '12.2', r: '1.8', fill: 'currentColor', stroke: 'none' }],
      ['circle', { cx: '2.2', cy: '8.7', r: '1.12' }],
      ['circle', { cx: '4.5', cy: '5.8', r: '1.12' }],
      ['circle', { cx: '8', cy: '4.7', r: '1.12' }],
      ['circle', { cx: '11.5', cy: '5.8', r: '1.12' }],
      ['circle', { cx: '13.8', cy: '8.7', r: '1.12' }],
    ],
  },
};

export function createOrchMiniIcon(kind, doc) {
  const spec = ORCH_MINI_ICON_SPECS[kind];
  if (!spec) return null;
  return buildStrokeSvg(spec.attrs, spec.shapes, doc);
}

export const APPEARANCE_WALLPAPER_PRESETS = Object.freeze([
  ['wp-01', '星夜霓虹', 'Starlight Neon'],
  ['wp-02', '樱雨黄昏', 'Sakura Dusk'],
  ['wp-03', '静谧书屋', 'Quiet Study'],
  ['wp-04', '澄澈海风', 'Azure Breeze'],
  ['wp-05', '紫藤月影', 'Wisteria Moon'],
  ['wp-06', '极光雪境', 'Aurora Snow'],
  ['wp-07', '晨光花房', 'Morning Moss'],
  ['wp-08', '绯红竹林', 'Crimson Bamboo'],
  ['wp-09', '银河列车', 'Galaxy Express'],
  ['wp-10', '琥珀咖啡馆', 'Amber Cafe'],
]);

export const APPEARANCE_ACCENT_PRESETS = Object.freeze([
  ['default', '默认蓝', 'Default', '#2F75C3'],
  ['terracotta', '暖陶', 'Terracotta', '#C96442'],
  ['indigo', '靛蓝', 'Indigo', '#4F46E5'],
  ['emerald', '松绿', 'Emerald', '#059669'],
  ['rose', '玫红', 'Rose', '#E11D48'],
  ['amber', '琥珀', 'Amber', '#D97706'],
  ['mono', '极简灰', 'Mono', '#52524E'],
]);

export const APPEARANCE_RADIUS_OPTIONS = Object.freeze([
  ['compact', '紧凑', 'Compact'],
  ['default', '标准', 'Default'],
  ['rounded', '圆润', 'Rounded'],
]);

export const APPEARANCE_RESET_PATCH = Object.freeze({
  appearanceWallpaper: 'none',
  appearanceWallpaperOpacity: 35,
  appearanceWallpaperBlur: 8,
  appearanceWallpaperDim: 35,
  appearanceRadiusScale: 'default',
  appearanceAccent: 'default',
});

export const TIER_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'extra', 'max'];
export const TIER_NAMES = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  extra: 'Extra',
  max: 'Max',
};

export const PREVIEW_MODEL_LIST = [
  ['Gemini 4 Neon', 'Neon', 'high'],
  ['Gemini 4 Carbon', 'Carbon', 'high'],
  ['Gemini 4 Argon', 'Argon', 'medium'],
  ['Gemini 4 Hydrogen', 'Hydrogen', 'high'],
  ['Claude Opus 5.5', 'Opus', 'high'],
];

export const PREVIEW_SAMPLE_GROUPS = {
  'Gemini 4 Neon': {
    name: 'Gemini 4 Neon',
    isMultiTier: true,
    items: [
      { label: 'Gemini 4 Neon (Low)', tier: 'Low' },
      { label: 'Gemini 4 Neon (Medium)', tier: 'Medium' },
      { label: 'Gemini 4 Neon (High)', tier: 'High' },
      { label: 'Gemini 4 Neon (XHigh)', tier: 'XHigh' },
    ],
  },
  'Gemini 4 Carbon': {
    name: 'Gemini 4 Carbon',
    isMultiTier: true,
    items: [
      { label: 'Gemini 4 Carbon (Low)', tier: 'Low' },
      { label: 'Gemini 4 Carbon (Medium)', tier: 'Medium' },
      { label: 'Gemini 4 Carbon (High)', tier: 'High' },
    ],
  },
  'Gemini 4 Argon': {
    name: 'Gemini 4 Argon',
    isMultiTier: true,
    items: [
      { label: 'Gemini 4 Argon (Low)', tier: 'Low' },
      { label: 'Gemini 4 Argon (Medium)', tier: 'Medium' },
      { label: 'Gemini 4 Argon (High)', tier: 'High' },
    ],
  },
  'Gemini 4 Hydrogen': {
    name: 'Gemini 4 Hydrogen',
    isMultiTier: true,
    items: [
      { label: 'Gemini 4 Hydrogen (Low)', tier: 'Low' },
      { label: 'Gemini 4 Hydrogen (Medium)', tier: 'Medium' },
      { label: 'Gemini 4 Hydrogen (High)', tier: 'High' },
      { label: 'Gemini 4 Hydrogen (XHigh)', tier: 'XHigh' },
    ],
  },
  'Claude Opus 5.5': {
    name: 'Claude Opus 5.5',
    isMultiTier: true,
    items: [
      { label: 'Claude Opus 5.5 (Low)', tier: 'Low' },
      { label: 'Claude Opus 5.5 (Medium)', tier: 'Medium' },
      { label: 'Claude Opus 5.5 (High)', tier: 'High' },
    ],
  },
};

export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function extractPreviewTierName(label, fallback = 'High') {
  const m = /\((off|low|medium|high|extra|xhigh|max|minimal)(?:\s+thinking)?\)$/i.exec(String(label || ''));
  return m ? (TIER_NAMES[m[1].toLowerCase()] || m[1]) : fallback;
}

export function buildDefaultPreviewSelectionMap(tierOverrides) {
  const out = {};
  const map = tierOverrides && typeof tierOverrides === 'object' ? tierOverrides : {};
  for (const [name, , fallbackTier] of PREVIEW_MODEL_LIST) {
    const grp = PREVIEW_SAMPLE_GROUPS[name];
    const prefTier = typeof map[name] === 'string' ? map[name].toLowerCase() : fallbackTier;
    const hit =
      grp.items.find((it) => it.tier.toLowerCase() === prefTier) ||
      grp.items.find((it) => it.tier.toLowerCase() === fallbackTier) ||
      grp.items[0];
    out[name] = hit.label;
  }
  return out;
}

export function computeSettingsDrawerTopInset(ovBtn = null, auxBtn = null) {
  if (typeof document === 'undefined') return 48;
  const hr = document.querySelector?.('[data-testid="overview-panel-host"]')?.getBoundingClientRect?.();
  if (hr && hr.top >= 32 && hr.top <= 140) return Math.max(48, Math.round(hr.top + 8));
  const br = (ovBtn || auxBtn)?.getBoundingClientRect?.();
  if (br && br.bottom >= 32 && br.bottom <= 130) return Math.max(48, Math.round(br.bottom + 14));
  const winW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 0;
  const bar = Array.from(document.querySelectorAll?.('.bg-sidebar') || []).find((n) => {
    const r = n?.getBoundingClientRect?.();
    return r && r.top >= -1 && r.top <= 4 && r.height >= 16 && r.height <= 56 && winW > 200 && r.width >= winW - 160;
  });
  return bar ? Math.max(48, Math.round(bar.getBoundingClientRect().bottom + 48)) : 48;
}
