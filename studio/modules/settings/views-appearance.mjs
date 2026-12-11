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

export function getWallpaperLabel(wpId, L) {
  if (!wpId || wpId === 'none') return L('默认纯色', 'Default Solid');
  if (wpId === 'custom') return L('自定义图片', 'Custom Image');
  const hit = APPEARANCE_WALLPAPER_PRESETS.find((x) => x[0] === wpId);
  return hit ? L(hit[1], hit[2]) : wpId;
}

export function getAccentLabel(accentId, L) {
  const hit = APPEARANCE_ACCENT_PRESETS.find((x) => x[0] === accentId);
  return hit ? L(hit[1], hit[2]) : L('默认蓝', 'Default');
}

export function getAppearanceEntrySummary(p, L) {
  const wp = p?.appearanceWallpaper || 'none';
  const accent = p?.appearanceAccent || 'default';
  const radius = p?.appearanceRadiusScale || 'default';
  const wpLbl = wp === 'none' ? L('纯色', 'Solid') : getWallpaperLabel(wp, L);
  if (accent !== 'default') return `${wpLbl} · ${getAccentLabel(accent, L)}`;
  if (radius !== 'default') {
    const rOpt = APPEARANCE_RADIUS_OPTIONS.find((x) => x[0] === radius);
    return `${wpLbl} · ${rOpt ? L(rOpt[1], rOpt[2]) : radius}`;
  }
  return wpLbl;
}

function renderTile(id, label, thumb, active, doc) {
  return h(
    'button',
    { doc, type: 'button', className: 'agy-ap-tile', role: 'radio', 'data-ms-wp': id, 'aria-checked': active ? 'true' : 'false' },
    id === 'none'
      ? h('span', { className: 'agy-ap-tile-solid', 'aria-hidden': 'true', doc })
      : thumb
        ? h('img', { doc, className: 'agy-ap-tile-img', src: thumb, alt: '', 'aria-hidden': 'true' })
        : null,
    h('span', { className: 'agy-ap-tile-label', doc }, label)
  );
}

function renderSliderRow(key, title, desc, val, min, max, unit, doc) {
  return h(
    'div',
    { className: 'agy-ap-slider-row', doc },
    h(
      'div',
      { className: 'agy-ap-slider-head', doc },
      h('span', { className: 'agy-ms-row-title', doc }, title),
      h('span', { className: 'agy-ap-slider-val', 'data-ms-ap-val': key, doc }, `${val}${unit}`)
    ),
    h('input', {
      doc,
      type: 'range',
      className: 'agy-ap-range',
      min: String(min),
      max: String(max),
      step: '1',
      value: String(val),
      'data-ms-ap-range': key,
      'data-ms-ap-unit': unit,
      'aria-label': title,
    }),
    desc ? h('div', { className: 'agy-ms-row-desc', doc }, desc) : null
  );
}

export function renderL3AppearanceStudio(p, { state, appearance, L, doc }) {
  const wp = p?.appearanceWallpaper || 'none';
  const opacity = p?.appearanceWallpaperOpacity ?? 35;
  const blur = p?.appearanceWallpaperBlur ?? 8;
  const dim = p?.appearanceWallpaperDim ?? 35;
  const radius = p?.appearanceRadiusScale || 'default';
  const accent = p?.appearanceAccent || 'default';

  const cache = appearance?.getCacheState?.() || state?.appearanceCache || { thumbs: {}, hasCustom: false };
  const thumbs = cache.thumbs || {};
  const hasCustom = Boolean(cache.hasCustom || thumbs.custom || wp === 'custom');
  const activeThumb = wp !== 'none' ? thumbs[wp] || appearance?.getCachedDataUrl?.(wp) || '' : '';
  const customized = wp !== 'none' || opacity !== 35 || blur !== 8 || dim !== 35 || radius !== 'default' || accent !== 'default';

  const previewBanner = h(
    'div',
    {
      doc,
      className: 'agy-ap-preview',
      'data-ap-preview': '1',
      style: {
        '--agy-ap-pv-opacity': (opacity / 100).toFixed(2),
        '--agy-ap-pv-blur': `${blur}px`,
        '--agy-ap-pv-dim': (dim / 100).toFixed(2),
      },
    },
    activeThumb ? h('img', { doc, className: 'agy-ap-preview-img', src: activeThumb, alt: '', 'aria-hidden': 'true' }) : null,
    activeThumb ? h('div', { doc, className: 'agy-ap-preview-scrim', 'aria-hidden': 'true' }) : null,
    h(
      'div',
      { className: 'agy-ap-preview-chrome', doc },
      h(
        'div',
        { className: 'agy-ap-preview-card', doc },
        h('div', { className: 'agy-ap-preview-title', doc }, getWallpaperLabel(wp, L)),
        h(
          'div',
          { className: 'agy-ap-preview-sub', doc },
          wp === 'none'
            ? L('原生纯色画布', 'Native solid canvas')
            : L(`透明 ${opacity}% · 模糊 ${blur}px · 遮罩 ${dim}%`, `Opacity ${opacity}% · Blur ${blur}px · Dim ${dim}%`)
        ),
        h('span', { className: 'agy-ap-preview-pill', doc }, getAccentLabel(accent, L))
      ),
      customized ? renderActionBtn('appearance-reset', L('一键重置', 'Reset'), '', {}, doc) : null
    )
  );

  const tiles = [renderTile('none', L('默认纯色', 'Default'), '', wp === 'none', doc)];
  if (hasCustom) tiles.push(renderTile('custom', L('自定义图片', 'Custom'), thumbs.custom || '', wp === 'custom', doc));
  for (const [id, zh, en] of APPEARANCE_WALLPAPER_PRESETS) {
    tiles.push(renderTile(id, L(zh, en), thumbs[id] || '', wp === id, doc));
  }

  const sliders = [
    ['appearanceWallpaperOpacity', '壁纸不透明度', 'Wallpaper Opacity', '控制背景壁纸可见强度', 'Background wallpaper intensity', opacity, 0, 100, '%'],
    ['appearanceWallpaperBlur', '背景柔焦模糊', 'Background Blur', '仅模糊壁纸图层，正文与代码保持锐利', 'Blurred strictly on wallpaper layer; text stays crisp', blur, 0, 32, 'px'],
    ['appearanceWallpaperDim', '对比度遮罩', 'Contrast Scrim', '自动适配浅色/深色对比度保护文字', 'Adaptive light/dark scrim for crisp legibility', dim, 0, 85, '%'],
  ].map(([k, zt, et, zd, ed, val, mn, mx, u]) => renderSliderRow(k, L(zt, et), L(zd, ed), val, mn, mx, u, doc));

  const swatches = APPEARANCE_ACCENT_PRESETS.map(([id, zh, en, color]) =>
    h(
      'button',
      {
        doc,
        type: 'button',
        className: 'agy-ap-swatch',
        role: 'radio',
        'data-ms-seg-kind': 'studio',
        'data-ms-seg-key': 'appearanceAccent',
        'data-ms-seg-val': id,
        'aria-checked': accent === id ? 'true' : 'false',
      },
      h('span', { className: 'agy-ap-swatch-dot', style: { backgroundColor: color }, 'aria-hidden': 'true', doc }),
      h('span', { doc }, L(zh, en))
    )
  );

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
            h('input', { doc, type: 'file', accept: 'image/png,image/jpeg,image/webp', 'data-ms-ap-file': '1', hidden: true }),
          ],
          {},
          doc
        ),
        h('div', { doc, className: 'agy-ap-grid', role: 'radiogroup', 'aria-label': L('壁纸预设', 'Wallpaper presets') }, tiles),
        renderNote(L('支持 PNG / JPG / WebP（≤8 MB），持久化保存于用户数据目录。', 'PNG / JPG / WebP up to 8 MB, persisted across upgrades.'), doc),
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
        h('div', { doc, className: 'agy-ap-swatches', role: 'radiogroup', 'aria-label': L('强调色', 'Accent') }, swatches),
      ],
      '',
      doc
    )
  );
}
