/**
 * Pure-DOM Desktop Appearance Studio Settings Sub-view (`views-appearance.mjs`).
 */
import { fragmentWithDoc, h } from '../../shared/dom-kit.mjs';
import {
  APPEARANCE_ACCENT_PRESETS,
  APPEARANCE_RADIUS_OPTIONS,
  APPEARANCE_WALLPAPER_PRESETS,
} from './constants.mjs';
import { renderActionBtn, renderNote, renderSectionL, renderSegRowL, renderTools } from './ui-primitives.mjs';

const SLIDER_SPECS = [
  ['appearanceWallpaperOpacity', '壁纸不透明度', 'Wallpaper Opacity', '控制背景壁纸可见强度', 'Background wallpaper intensity', 0, 100, '%', 35],
  ['appearanceWallpaperBlur', '背景柔焦模糊', 'Background Blur', '仅模糊壁纸图层，正文与代码保持锐利', 'Blurred strictly on wallpaper layer; text stays crisp', 0, 32, 'px', 8],
  ['appearanceWallpaperDim', '对比度遮罩', 'Contrast Scrim', '自动适配浅色/深色对比度保护文字', 'Adaptive light/dark scrim for crisp legibility', 0, 85, '%', 35],
];

const findLabel = (list, id, L, fallback) => {
  const hit = list.find((x) => x[0] === id);
  return hit ? L(hit[1], hit[2]) : fallback;
};

export function getWallpaperLabel(wpId, L) {
  if (!wpId || wpId === 'none') return L('默认纯色', 'Default Solid');
  if (wpId === 'custom') return L('自定义图片', 'Custom Image');
  return findLabel(APPEARANCE_WALLPAPER_PRESETS, wpId, L, wpId);
}

export function getAccentLabel(accentId, L) {
  return findLabel(APPEARANCE_ACCENT_PRESETS, accentId, L, L('默认蓝', 'Default'));
}

export function getAppearanceEntrySummary(p, L) {
  const wp = p?.appearanceWallpaper || 'none';
  const accent = p?.appearanceAccent || 'default';
  const radius = p?.appearanceRadiusScale || 'default';
  const wpLbl = wp === 'none' ? L('纯色', 'Solid') : getWallpaperLabel(wp, L);
  if (accent !== 'default') return `${wpLbl} · ${getAccentLabel(accent, L)}`;
  if (radius !== 'default') return `${wpLbl} · ${findLabel(APPEARANCE_RADIUS_OPTIONS, radius, L, radius)}`;
  return wpLbl;
}

export function renderL3AppearanceStudio(p, { state, appearance, L, doc }) {
  const node = (tag, attrs, ...children) => h(tag, attrs ? { doc, ...attrs } : { doc }, ...children);
  const wp = p?.appearanceWallpaper || 'none';
  const [opacity, blur, dim] = SLIDER_SPECS.map(([key, , , , , , , , defVal]) => p?.[key] ?? defVal);
  const radius = p?.appearanceRadiusScale || 'default';
  const accent = p?.appearanceAccent || 'default';

  const cache = appearance?.getCacheState?.() || state?.appearanceCache || {};
  const thumbs = cache.thumbs || {};
  const hasCustom = Boolean(cache.hasCustom || thumbs.custom || wp === 'custom');
  const activeThumb = wp !== 'none' ? thumbs[wp] || appearance?.getCachedDataUrl?.(wp) || '' : '';

  const renderTile = (id, label, thumb) => node(
    'button',
    {
      type: 'button',
      className: 'agy-ap-tile',
      role: 'radio',
      tabIndex: wp === id ? 0 : -1,
      'data-ms-wp': id,
      'aria-checked': wp === id,
    },
    id === 'none'
      ? node('span', { className: 'agy-ap-tile-solid', 'aria-hidden': true })
      : thumb
        ? node('img', { className: 'agy-ap-tile-img', src: thumb, alt: '', 'aria-hidden': true })
        : null,
    node('span', { className: 'agy-ap-tile-label' }, label)
  );

  const previewBanner = node(
    'div',
    {
      className: 'agy-ap-preview',
      'data-ap-preview': '1',
      style: {
        '--agy-ap-pv-opacity': (opacity / 100).toFixed(2),
        '--agy-ap-pv-blur': `${blur}px`,
        '--agy-ap-pv-dim': (dim / 100).toFixed(2),
      },
    },
    activeThumb ? node('img', { className: 'agy-ap-preview-img', src: activeThumb, alt: '', 'aria-hidden': true }) : null,
    activeThumb ? node('div', { className: 'agy-ap-preview-scrim', 'aria-hidden': true }) : null,
    node(
      'div',
      { className: 'agy-ap-preview-chrome' },
      node(
        'div',
        { className: 'agy-ap-preview-card' },
        node('div', { className: 'agy-ap-preview-title' }, getWallpaperLabel(wp, L)),
        node(
          'div',
          { className: 'agy-ap-preview-sub' },
          wp === 'none'
            ? L('原生纯色画布', 'Native solid canvas')
            : L(`透明 ${opacity}% · 模糊 ${blur}px · 遮罩 ${dim}%`, `Opacity ${opacity}% · Blur ${blur}px · Dim ${dim}%`)
        ),
        node('span', { className: 'agy-ap-preview-pill' }, getAccentLabel(accent, L))
      ),
      node('span', { className: 'agy-ap-drop-hint', 'data-ap-drop-hint': '1' }, L('拖拽 / 粘贴图片', 'Drop / Paste image'))
    )
  );

  const tiles = [renderTile('none', L('默认纯色', 'Default'), '')];
  if (hasCustom) tiles.push(renderTile('custom', L('自定义图片', 'Custom'), thumbs.custom || ''));
  for (const [id, zh, en] of APPEARANCE_WALLPAPER_PRESETS) tiles.push(renderTile(id, L(zh, en), thumbs[id] || ''));

  const sliders = SLIDER_SPECS.map(([key, zhT, enT, zhD, enD, min, max, unit, defVal]) => {
    const val = p?.[key] ?? defVal;
    const title = L(zhT, enT);
    return node(
      'div',
      { className: 'agy-ap-slider-row' },
      node(
        'div',
        { className: 'agy-ap-slider-head' },
        node('span', { className: 'agy-ms-row-title' }, title),
        node('span', { className: 'agy-ap-slider-val', 'data-ms-ap-val': key }, `${val}${unit}`)
      ),
      node('input', {
        type: 'range',
        className: 'agy-ap-range',
        min,
        max,
        step: 1,
        value: val,
        'data-ms-ap-range': key,
        'data-ms-ap-unit': unit,
        'aria-label': title,
      }),
      node('div', { className: 'agy-ms-row-desc' }, L(zhD, enD))
    );
  });

  const swatches = APPEARANCE_ACCENT_PRESETS.map(([id, zh, en, color]) => node(
    'button',
    {
      type: 'button',
      className: 'agy-ap-swatch',
      role: 'radio',
      tabIndex: accent === id ? 0 : -1,
      'data-ms-seg-kind': 'studio',
      'data-ms-seg-key': 'appearanceAccent',
      'data-ms-seg-val': id,
      'aria-checked': accent === id,
    },
    node('span', { className: 'agy-ap-swatch-dot', style: { backgroundColor: color }, 'aria-hidden': true }),
    node('span', null, L(zh, en))
  ));

  return fragmentWithDoc(
    doc,
    previewBanner,
    renderSectionL(
      L,
      '背景壁纸与自定义图片',
      'Wallpaper Presets & Upload',
      [
        renderTools(
          [
            renderActionBtn('appearance-upload', L('上传本地图片', 'Upload Image'), '', {}, doc),
            hasCustom ? renderActionBtn('appearance-clear-custom', L('删除自定义', 'Clear Custom'), 'is-danger', {}, doc) : null,
            renderActionBtn('appearance-reset', L('恢复默认', 'Reset'), '', { style: { marginLeft: 'auto' } }, doc),
            node('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', 'data-ms-ap-file': '1', hidden: true }),
          ],
          {},
          doc
        ),
        node('div', { className: 'agy-ap-grid', role: 'radiogroup', 'aria-label': L('壁纸预设', 'Wallpaper presets') }, tiles),
        renderNote(
          L('支持拖拽或粘贴（⌘V / Ctrl+V）PNG / JPG / WebP（≤8 MB），持久化保存于用户数据目录。', 'Drop or paste (Ctrl/⌘+V) PNG / JPG / WebP up to 8 MB, persisted across upgrades.'),
          doc
        ),
      ],
      '',
      doc
    ),
    renderSectionL(L, '画质与清晰度校准', 'Wallpaper Calibration', sliders, '', doc),
    renderSectionL(
      L,
      '圆角与强调色',
      'Corner Radius & Accent',
      [
        renderSegRowL(
          L,
          'appearanceRadiusScale',
          '圆角尺度',
          'Corner Radius',
          '同步驱动面板、卡片、胶囊与输入框圆角',
          'Drives --agy-radius-* across Studio panels & cards',
          APPEARANCE_RADIUS_OPTIONS,
          radius,
          'studio',
          false,
          doc
        ),
        node('div', { className: 'agy-ap-swatches', role: 'radiogroup', 'aria-label': L('强调色', 'Accent') }, swatches),
      ],
      '',
      doc
    )
  );
}
