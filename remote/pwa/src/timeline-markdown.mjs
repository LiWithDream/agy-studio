/**
 * AGY Studio Remote PWA — Safe Markdown + Math Renderer
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { extractPreviewablePath } from './file-transfer.mjs';
import { renderLatexToMathDom } from './math-render.mjs';
import { appendNodes, btn, copyTextWithFeedback, createSvgIcon, el, setHidden, span } from './ui-helpers.mjs';

const BARE_TOKEN_RE = /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+|[A-Za-z]:[\\/][^<>:"|?*\s\u3000-\u303f\uff00-\uffef]+|\/[A-Za-z0-9._-]+\/[^\s<>:"|?*\u3000-\u303f\uff00-\uffef]+/gi;
const DISPLAY_ENV_RE =
  /^\s*\\begin\{(equation\*?|align\*?|aligned|gather\*?|cases|dcases|rcases|array|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|smallmatrix)\}/;
const ASCII_WORD_RE = /[A-Za-z0-9]/;
const BARE_URL_START_RE = /^https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/i;

const IMG_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|ico)(?:[#?].*)?$/i;
const mkImgIcoBadge = (size = 13) => span('rc-img-ico-wrap', null, { 'aria-hidden': 'true' }, createSvgIcon('image', { size }));
const mkMdFileBtn = (cls, text, title, onClick, extra, ...kids) =>
  btn(`rc-md-file-dl${cls ? ` ${cls}` : ''}`, text, onClick, { title, ...extra }, ...kids);

function shortenDisplayPath(rawPath) {
  let line = String(rawPath || '').trim().split('\n')[0];
  if (line.length >= 2 && line.startsWith('"') && line.endsWith('"')) {
    try { const unq = JSON.parse(line); if (typeof unq === 'string') line = unq.trim(); } catch {}
  }
  if (!line) return '';
  const norm = line.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:\//.test(norm)) {
    const parts = norm.split('/').filter(Boolean);
    return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : norm;
  }
  return line;
}

function appendFileActionButtons(parent, filePath, mdOpts, label = '') {
  if (!filePath || (!mdOpts?.onPreviewFile && !mdOpts?.onDownloadFile)) return;
  const disp = label || shortenDisplayPath(filePath) || filePath;
  const isImg = IMG_EXT_RE.test(filePath);
  if (mdOpts.onPreviewFile) {
    parent.appendChild(
      isImg
        ? mkMdFileBtn('is-preview rc-img-icon-btn', null, `点击预览图片 ${disp}`, () => mdOpts.onPreviewFile(filePath, disp), null, mkImgIcoBadge(12), span('', '查看图片'), span('rc-img-chev', '›'))
        : mkMdFileBtn('is-preview', '预览', `预览 ${disp}`, () => mdOpts.onPreviewFile(filePath, disp))
    );
  }
  if (mdOpts.onDownloadFile) {
    parent.appendChild(mkMdFileBtn('is-dl-icon', '下载', `下载 ${disp}`, () => mdOpts.onDownloadFile(filePath), { 'aria-label': `下载 ${disp}` }));
  }
}

function trimTrailingUrlPunct(rawUrl) {
  let url = String(rawUrl || '');
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (
      /[.,;:!?。，；：！？》】」』]/.test(last) ||
      (last === ')' && (url.match(/\(/g)?.length || 0) < (url.match(/\)/g)?.length || 0)) ||
      (last === ']' && (url.match(/\[/g)?.length || 0) < (url.match(/\]/g)?.length || 0))
    ) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

function countRun(str, start, ch) {
  let end = start;
  while (end < str.length && str[end] === ch) end += 1;
  return end - start;
}

function appendPlainTextWithLinks(parent, text, mdOpts = null) {
  if (!text) return;
  BARE_TOKEN_RE.lastIndex = 0;
  let lastIdx = 0;
  let m;
  const addText = (s) => s && appendNodes(parent, s);
  while ((m = BARE_TOKEN_RE.exec(text)) !== null) {
    const raw = m[0];
    if (/^https?:\/\//i.test(raw)) {
      const cleanUrl = trimTrailingUrlPunct(raw);
      if (!cleanUrl || cleanUrl.length < 10) continue;
      addText(text.slice(lastIdx, m.index));
      parent.appendChild(
        el('a', {
          className: 'rc-md-link',
          href: cleanUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: cleanUrl,
        })
      );
      addText(raw.slice(cleanUrl.length));
    } else {
      if (!mdOpts?.onPreviewFile && !mdOpts?.onDownloadFile) continue;
      const prev = m.index > 0 ? text[m.index - 1] : '';
      if (raw.startsWith('/') ? (prev && !/[\s(\["'：:，,;；「『【（]/.test(prev)) : /[A-Za-z0-9_]/.test(prev)) continue;
      const trimmed = trimTrailingUrlPunct(raw);
      const cleanPath = extractPreviewablePath(trimmed);
      if (!cleanPath) continue;
      addText(text.slice(lastIdx, m.index));
      parent.appendChild(el('code', { className: 'rc-md-code', text: trimmed }));
      appendFileActionButtons(parent, cleanPath, mdOpts);
      addText(raw.slice(trimmed.length));
    }
    lastIdx = m.index + raw.length;
  }
  addText(text.slice(lastIdx));
}

function extractBrainArtifactFromFileUrl(href) {
  const m = /^file:\/\/.*\/brain\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([A-Za-z0-9._-]{1,128}\.md)(?:#.*)?$/i.exec(
    String(href || '')
  );
  if (!m) return null;
  return { cascadeId: m[1], fileName: m[2] };
}

function isEscapedAt(str, idx) {
  let bs = 0;
  for (let k = idx - 1; k >= 0 && str[k] === '\\'; k--) bs += 1;
  return bs % 2 === 1;
}

function findInlineDollarClose(line, openIdx) {
  if (openIdx + 1 >= line.length) return -1;
  const afterOpen = line[openIdx + 1];
  if (/\s/.test(afterOpen) || afterOpen === '$') return -1;
  let braceDepth = 0;
  for (let j = openIdx + 1; j < line.length; j++) {
    const ch = line[j];
    if (ch === '`') return -1;
    if (ch === '{' && !isEscapedAt(line, j)) {
      braceDepth += 1;
      continue;
    }
    if (ch === '}' && !isEscapedAt(line, j) && braceDepth > 0) {
      braceDepth -= 1;
      continue;
    }
    if (braceDepth > 0) continue;
    if (ch !== '$' || isEscapedAt(line, j)) continue;
    if (line[j + 1] === '$') continue;
    if (/\s/.test(line[j - 1])) continue;
    const afterClose = line[j + 1] || '';
    if (/[0-9]/.test(afterClose)) continue;
    return j;
  }
  return -1;
}

function buildBracketMatchMap(src) {
  const map = new Map();
  const stack = [];
  for (let k = 0; k < src.length; k += 1) {
    const c = src[k];
    if (c === '\\') {
      k += 1;
      continue;
    }
    if (c === '\n') {
      stack.length = 0;
      continue;
    }
    if (c === '[') stack.push(k);
    else if (c === ']' && stack.length > 0) map.set(stack.pop(), k);
  }
  return map;
}

function parseMarkdownLink(src, startIdx, closeBracket) {
  if (closeBracket <= startIdx + 1 || src[closeBracket + 1] !== '(') return null;
  const label = src.slice(startIdx + 1, closeBracket);
  if (label.includes('\n')) return null;
  const urlStart = closeBracket + 2;
  let parenDepth = 0;
  for (let j = urlStart; j < src.length; j += 1) {
    const c = src[j];
    if (/\s/.test(c)) return null;
    if (c === '\\' && j + 1 < src.length) {
      j += 1;
      continue;
    }
    if (c === '(') {
      parenDepth += 1;
    } else if (c === ')') {
      if (parenDepth === 0) {
        if (j === urlStart) return null;
        return { label, href: src.slice(urlStart, j), raw: src.slice(startIdx, j + 1), end: j + 1 };
      }
      parenDepth -= 1;
    }
  }
  return null;
}

function parseInlineCodeSpan(src, startIdx) {
  const tickLen = countRun(src, startIdx, '`');
  const tickEnd = startIdx + tickLen;
  let search = tickEnd;
  while (search < src.length) {
    const idx = src.indexOf('`', search);
    if (idx === -1) return { matched: false, end: tickEnd };
    const runLen = countRun(src, idx, '`');
    const runEnd = idx + runLen;
    if (runLen === tickLen) {
      let text = src.slice(tickEnd, idx);
      if (text.length >= 2 && text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text)) {
        text = text.slice(1, -1);
      }
      return { matched: true, text, end: runEnd };
    }
    search = runEnd;
  }
  return { matched: false, end: tickEnd };
}

function findClosingLatexDelim(line, startIdx, delim) {
  let idx = line.indexOf(delim, startIdx);
  while (idx !== -1) {
    if (!isEscapedAt(line, idx)) return idx;
    idx = line.indexOf(delim, idx + delim.length);
  }
  return -1;
}

function findEmphasisClose(src, pos, delimChar, delimLen, getLinkAt) {
  const startIdx = pos + delimLen;
  if (!src[startIdx] || /\s/.test(src[startIdx])) return null;
  let k = startIdx;
  let innerOpen = false;
  while (k < src.length) {
    const c = src[k];
    if (c === '\n') break;
    if (c === '\\') {
      const next = src[k + 1];
      const ce = next === '(' ? findClosingLatexDelim(src, k + 2, '\\)') : next === '[' ? findClosingLatexDelim(src, k + 2, '\\]') : -1;
      k = ce > k + 2 ? ce + 2 : k + 2;
      continue;
    }
    if (c === '`') { k = parseInlineCodeSpan(src, k).end; continue; }
    if (c === '$') {
      const isBlk = src[k + 1] === '$';
      const ce = isBlk ? findClosingLatexDelim(src, k + 2, '$$') : findInlineDollarClose(src, k);
      if (ce > k + (isBlk ? 2 : 1)) { k = ce + (isBlk ? 2 : 1); continue; }
    }
    if (c === '[') {
      const lm = getLinkAt(k);
      if (lm) { k = lm.end; continue; }
    }
    if (c === delimChar) {
      const runLen = countRun(src, k, delimChar);
      const runEnd = k + runLen;
      const before = k > startIdx ? src[k - 1] : '';
      const after = src[runEnd] || '';
      const canClose = Boolean(before) && !/\s/.test(before) && (delimChar !== '_' || !ASCII_WORD_RE.test(after));
      const canOpen = Boolean(after) && !/\s/.test(after) && (delimChar !== '_' || !ASCII_WORD_RE.test(before));
      if (runLen === delimLen && canClose) return { inner: src.slice(startIdx, k), end: runEnd, delimLen };
      if (runLen === 3 && canClose && innerOpen && delimLen < 3) return { inner: src.slice(startIdx, runEnd - delimLen), end: runEnd, delimLen };
      if (runLen + delimLen === 3) innerOpen = innerOpen ? !canClose : canOpen;
      k = runEnd;
      continue;
    }
    k += 1;
  }
  return null;
}

function matchEmphasis(src, pos, delimChar, getLinkAt) {
  const openRun = countRun(src, pos, delimChar);
  const openEnd = pos + openRun;
  if (
    openRun === 0 ||
    openRun > 3 ||
    (delimChar === '_' && pos > 0 && ASCII_WORD_RE.test(src[pos - 1])) ||
    !src[openEnd] ||
    /\s/.test(src[openEnd])
  ) {
    return { match: null, skipTo: openEnd };
  }
  for (const len of openRun === 3 ? [3, 2, 1] : [openRun]) {
    const found = findEmphasisClose(src, pos, delimChar, len, getLinkAt);
    if (found?.inner) return { match: found, skipTo: openEnd };
  }
  return { match: null, skipTo: openEnd };
}

function isClosingFence(line, fenceChar, fenceLen) {
  const trimmed = String(line || '').trim();
  return trimmed.length >= fenceLen && countRun(trimmed, 0, fenceChar) === trimmed.length;
}

const SAFE_INLINE_IMG_EXT_RE = /\.(?:png|jpe?g|webp|gif)(?:[#?].*)?$/i;
const SAFE_DATA_IMG_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i;
const REL_INLINE_IMG_RE = /^(?!https?:|file:|data:|javascript:|vbscript:|\/\/)(?!.*(?:^|[\\/])\.\.(?:[\\/]|$))[^\s<>:"|?*]+\.(?:png|jpe?g|webp|gif)(?:[#?].*)?$/i;

function resolveMdImagePath(rawSrc, baseDir = '') {
  const s = String(rawSrc || '').trim();
  if (!s || !baseDir) return s;
  if (/^(?:https?:|file:|data:|\/|[A-Za-z]:[\\/])/i.test(s)) return s;
  const sep = baseDir.includes('\\') ? '\\' : '/';
  const cleanBase = baseDir.replace(/[\\/]+$/, '');
  const rel = s.replace(/^\.[\\/]/, '').replace(/[\\/]+/g, sep);
  return `${cleanBase}${sep}${rel}`;
}

function buildInlineImageFigure({ resolvedSrc, label, isDataImg, mdOpts }) {
  const fig = span('rc-md-img-figure', null, { 'data-state': 'loading' });
  const skel = span('rc-md-img-skel', '正在加载图片…');
  const imgEl = el('img', { className: 'rc-md-img rc-hidden', alt: label, draggable: 'false' });
  const errEl = span('rc-md-img-err rc-hidden', '图片加载失败');
  const retryBtn = btn('rc-md-img-act rc-hidden', '重试', (ev) => {
    ev?.stopPropagation?.();
    loadImage(true);
  }, { 'data-act': 'retry', 'aria-label': `重试加载 ${label}` });
  const openPreview = (ev) => {
    ev?.stopPropagation?.();
    mdOpts?.onPreviewFile?.(resolvedSrc, label);
  };
  const stage = mdOpts?.onPreviewFile
    ? el('button', { type: 'button', className: 'rc-md-img-stage', title: `点击放大查看 ${label}`, 'aria-label': `放大查看 ${label}`, onClick: openPreview }, skel, imgEl, errEl)
    : el('span', { className: 'rc-md-img-stage' }, skel, imgEl, errEl);

  const actKids = [retryBtn];
  if (mdOpts?.onPreviewFile) {
    actKids.push(btn('rc-md-img-act', '放大', openPreview, { 'data-act': 'preview', title: `放大查看 ${label}`, 'aria-label': `放大查看 ${label}` }));
  }
  if (!isDataImg && mdOpts?.onDownloadFile) {
    actKids.push(btn('rc-md-img-act', '⬇', (ev) => { ev?.stopPropagation?.(); mdOpts.onDownloadFile(resolvedSrc); }, { 'data-act': 'download', title: `下载 ${label}`, 'aria-label': `下载 ${label}` }));
  }
  const cap = span('rc-md-img-cap', null, null, span('rc-md-img-cap-text', label, { title: label }), span('rc-md-img-cap-acts', null, null, ...actKids));
  appendNodes(fig, stage, cap);

  const showLoaded = () => {
    fig.setAttribute('data-state', 'loaded');
    setHidden(skel, true);
    setHidden(errEl, true);
    setHidden(retryBtn, true);
    setHidden(imgEl, false);
  };
  const showError = (msg) => {
    fig.setAttribute('data-state', 'error');
    setHidden(skel, true);
    setHidden(imgEl, true);
    errEl.textContent = msg || '图片加载失败';
    setHidden(errEl, false);
    setHidden(retryBtn, false);
  };

  imgEl.addEventListener('load', showLoaded);
  imgEl.addEventListener('error', () => showError('图片加载失败（可能已清理或无权限）'));

  let started = false;
  let loadSeq = 0;
  function loadImage(force = false) {
    if (started && !force) return;
    started = true;
    const seq = ++loadSeq;
    if (isDataImg) {
      imgEl.src = resolvedSrc;
      showLoaded();
      return;
    }
    const cached = !force ? mdOpts?.getCachedImageUrl?.(resolvedSrc) : '';
    if (cached) {
      imgEl.src = cached;
      showLoaded();
      return;
    }
    fig.setAttribute('data-state', 'loading');
    setHidden(skel, false);
    setHidden(errEl, true);
    setHidden(retryBtn, true);
    setHidden(imgEl, true);
    Promise.resolve(mdOpts.resolveImageUrl(resolvedSrc))
      .then((url) => {
        if (seq !== loadSeq) return;
        const u = String(url || '').trim();
        if (!u) return showError('图片地址无效');
        imgEl.src = u;
        if (SAFE_DATA_IMG_RE.test(u) || (imgEl.complete && imgEl.naturalWidth > 0)) showLoaded();
      })
      .catch((err) => {
        if (seq !== loadSeq) return;
        showError(String(err?.message || '图片加载失败'));
      });
  }

  fig._rcLoadImg = () => loadImage(false);
  const syncCached = isDataImg ? resolvedSrc : mdOpts?.getCachedImageUrl?.(resolvedSrc) || '';
  if (syncCached) {
    imgEl.src = syncCached;
    started = true;
    showLoaded();
  } else if (typeof IntersectionObserver === 'function' && mdOpts?.eagerImages !== true) {
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          loadImage(false);
        }
      },
      { rootMargin: '260px' }
    );
    io.observe(fig);
  } else {
    loadImage(false);
  }
  return fig;
}

function appendImageToken(parent, rawAlt, rawSrc, rawMatch, mdOpts) {
  const alt = String(rawAlt || '').trim();
  const src = String(rawSrc || '').trim();
  const isDataImg = SAFE_DATA_IMG_RE.test(src);
  const isRemoteHttp = /^https?:\/\//i.test(src);
  const isFileUri = /^file:\/\//i.test(src);
  const absPath = extractPreviewablePath(src);
  const isRelImg = Boolean(!isDataImg && !isRemoteHttp && !isFileUri && !absPath && (mdOpts?.resolveImageUrl || mdOpts?.onPreviewFile || mdOpts?.onDownloadFile) && REL_INLINE_IMG_RE.test(src));
  const safe = isDataImg || isRemoteHttp || isFileUri || Boolean(absPath) || isRelImg;
  if (!safe) {
    appendNodes(parent, rawMatch);
    return;
  }
  const cleanSrc = absPath || src;
  const resolvedSrc = isRelImg ? resolveMdImagePath(cleanSrc, mdOpts?.baseDir || '') : cleanSrc;
  const label = alt || shortenDisplayPath(cleanSrc) || '图片';
  const canInline = isDataImg || Boolean(!isRemoteHttp && mdOpts?.resolveImageUrl && SAFE_INLINE_IMG_EXT_RE.test(cleanSrc));
  if (canInline) {
    parent.appendChild(buildInlineImageFigure({ resolvedSrc, label, isDataImg, mdOpts }));
    return;
  }
  if (mdOpts?.onPreviewFile || mdOpts?.onDownloadFile) {
    const pillWrap = span('rc-md-img-pill');
    if (mdOpts.onPreviewFile) {
      pillWrap.appendChild(
        mkMdFileBtn(
          'is-preview rc-img-icon-btn',
          null,
          `点击预览图片 ${label}`,
          () => mdOpts.onPreviewFile(resolvedSrc, label),
          { 'aria-label': `预览图片 ${label}` },
          mkImgIcoBadge(13),
          span('rc-md-img-label', label),
          span('rc-img-cta', '查看 ›')
        )
      );
    } else {
      pillWrap.appendChild(span('rc-md-img-label', null, null, mkImgIcoBadge(13), span('', label)));
    }
    if (!isRemoteHttp && !isDataImg && mdOpts.onDownloadFile) {
      pillWrap.appendChild(mkMdFileBtn('is-dl-icon', '⬇', `下载 ${label}`, () => mdOpts.onDownloadFile(resolvedSrc), { 'aria-label': `下载 ${label}` }));
    }
    parent.appendChild(pillWrap);
  } else {
    parent.appendChild(el('code', { className: 'rc-md-file', text: `🖼 ${label}` }));
  }
}

function appendLinkToken(parent, label, href, rawMatch, mdOpts) {
  const threadMatch = /^codex:\/\/threads\/([A-Za-z0-9._:-]{2,160})(?:[/?#].*)?$/i.exec(href);
  if (threadMatch) {
    const targetTid = threadMatch[1];
    const displayLabel = label.trim() || targetTid.slice(0, 12);
    if (mdOpts?.onSelectConversation) {
      parent.appendChild(
        btn(
          'rc-md-thread-link',
          null,
          () => mdOpts.onSelectConversation(targetTid),
          { title: `切换到会话「${displayLabel}」` },
          span('rc-md-thread-ico', '↗', { 'aria-hidden': 'true' }),
          span('', displayLabel)
        )
      );
    } else {
      parent.appendChild(span('rc-md-thread-link is-static', displayLabel));
    }
    return;
  }
  if (/^https?:\/\//i.test(href)) {
    parent.appendChild(
      el('a', {
        className: 'rc-md-link',
        href,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: label,
      })
    );
  } else if (/^file:\/\//i.test(href) || Boolean(extractPreviewablePath(href))) {
    const targetHref = /^file:\/\//i.test(href) ? href : extractPreviewablePath(href);
    const artifactRef = mdOpts?.onOpenArtifact && /^file:\/\//i.test(targetHref) ? extractBrainArtifactFromFileUrl(targetHref) : null;
    if (artifactRef) {
      parent.appendChild(
        btn('rc-md-artifact-link', `📄 ${label}`, () => mdOpts.onOpenArtifact(artifactRef.cascadeId, artifactRef.fileName), {
          title: `查看文档 ${artifactRef.fileName}`,
        })
      );
    } else if (mdOpts?.onPreviewFile) {
      const isImg = IMG_EXT_RE.test(targetHref);
      parent.appendChild(
        isImg
          ? mkMdFileBtn('is-preview rc-img-icon-btn', null, `点击预览图片 ${label}`, () => mdOpts.onPreviewFile(targetHref, label), { 'aria-label': `预览图片 ${label}` }, mkImgIcoBadge(13), span('', label), span('rc-img-cta', '查看 ›'))
          : mkMdFileBtn('is-preview', `📄 ${label}`, `预览 ${label}`, () => mdOpts.onPreviewFile(targetHref, label))
      );
      if (mdOpts.onDownloadFile) {
        parent.appendChild(mkMdFileBtn('is-dl-icon', '⬇', `下载 ${label}`, () => mdOpts.onDownloadFile(targetHref), { 'aria-label': `下载 ${label}` }));
      }
    } else if (mdOpts?.onDownloadFile) {
      parent.appendChild(
        el('button', {
          type: 'button',
          className: 'rc-md-file-dl',
          title: `下载 ${label}`,
          text: `⬇ ${label}`,
          onClick: () => mdOpts.onDownloadFile(targetHref),
        })
      );
    } else {
      parent.appendChild(el('code.rc-md-file', label));
    }
  } else {
    parent.appendChild(document.createTextNode(rawMatch));
  }
}

function appendInlineMarkdown(parent, line, depth = 0, mdOpts = null) {
  const src = String(line ?? '');
  let pos = 0;
  let plainStart = 0;
  let bracketMap = null;
  let hasLinkSyntax = null;

  const getLinkAt = (idx) => {
    if (hasLinkSyntax === false) return null;
    if (hasLinkSyntax === null) {
      const sep = src.indexOf('](');
      hasLinkSyntax = sep !== -1 && src.indexOf(')', sep + 2) !== -1;
      if (!hasLinkSyntax) return null;
      bracketMap = buildBracketMatchMap(src);
    }
    const closeBracket = bracketMap.get(idx);
    return closeBracket !== undefined ? parseMarkdownLink(src, idx, closeBracket) : null;
  };

  const flushPlain = (endIdx) => {
    if (endIdx > plainStart) {
      appendPlainTextWithLinks(parent, src.slice(plainStart, endIdx), mdOpts);
    }
  };

  const tryLatex = (openLen, closeIdx, closeLen, display) => {
    if (closeIdx <= pos + openLen || !src.slice(pos + openLen, closeIdx).trim()) return false;
    flushPlain(pos);
    parent.appendChild(renderLatexToMathDom(src.slice(pos + openLen, closeIdx), { display }));
    pos = closeIdx + closeLen;
    plainStart = pos;
    return true;
  };

  const fillChild = (node, inner) => {
    if (depth < 4) appendInlineMarkdown(node, inner, depth + 1, mdOpts);
    else node.textContent = inner;
    return node;
  };

  while (pos < src.length) {
    const ch = src[pos];

    if (ch === '\\') {
      const nextCh = src[pos + 1];
      if (nextCh === '$') {
        flushPlain(pos);
        parent.appendChild(document.createTextNode('$'));
        pos += 2;
        plainStart = pos;
        continue;
      }
      if (nextCh === '(' && tryLatex(2, findClosingLatexDelim(src, pos + 2, '\\)'), 2, false)) continue;
      if (nextCh === '[' && tryLatex(2, findClosingLatexDelim(src, pos + 2, '\\]'), 2, true)) continue;
    }

    if (ch === '`') {
      const codeSpan = parseInlineCodeSpan(src, pos);
      if (codeSpan.matched) {
        flushPlain(pos);
        parent.appendChild(el('code.rc-md-code', codeSpan.text));
        const path = mdOpts?.onPreviewFile || mdOpts?.onDownloadFile ? extractPreviewablePath(codeSpan.text) : '';
        if (path) appendFileActionButtons(parent, path, mdOpts);
        pos = codeSpan.end;
        plainStart = pos;
        continue;
      }
      pos = codeSpan.end;
      continue;
    }

    if ((ch === 'h' || ch === 'H') && (src[pos + 1] === 't' || src[pos + 1] === 'T')) {
      const m = BARE_URL_START_RE.exec(src.slice(pos));
      const cleanUrl = m ? trimTrailingUrlPunct(m[0]) : '';
      if (cleanUrl.length >= 10) {
        flushPlain(pos);
        parent.appendChild(el('a.rc-md-link', { href: cleanUrl, target: '_blank', rel: 'noopener noreferrer' }, cleanUrl));
        pos += cleanUrl.length;
        plainStart = pos;
        continue;
      }
    }

    if (ch === '$') {
      const ok =
        src[pos + 1] === '$'
          ? tryLatex(2, findClosingLatexDelim(src, pos + 2, '$$'), 2, true)
          : tryLatex(1, findInlineDollarClose(src, pos), 1, false);
      if (ok) continue;
    }

    if (ch === '!' && src[pos + 1] === '[') {
      const image = getLinkAt(pos + 1);
      if (image) {
        flushPlain(pos);
        appendImageToken(parent, image.label, image.href, '!' + image.raw, mdOpts);
        pos = image.end;
        plainStart = pos;
        continue;
      }
    }

    if (ch === '[') {
      const link = getLinkAt(pos);
      if (link) {
        flushPlain(pos);
        appendLinkToken(parent, link.label, link.href, link.raw, mdOpts);
        pos = link.end;
        plainStart = pos;
        continue;
      }
    }

    if ((ch === '*' || ch === '_') && !isEscapedAt(src, pos)) {
      const { match: emMatch, skipTo } = matchEmphasis(src, pos, ch, getLinkAt);
      if (emMatch) {
        flushPlain(pos);
        parent.appendChild(
          emMatch.delimLen === 3 ? el('strong', fillChild(el('em'), emMatch.inner)) : fillChild(el(emMatch.delimLen === 2 ? 'strong' : 'em'), emMatch.inner)
        );
        pos = emMatch.end;
        plainStart = pos;
        continue;
      }
      pos = skipTo;
      continue;
    }

    if (ch === '~' && src[pos + 1] === '~') {
      const m = /^~~([^~\n]+)~~/.exec(src.slice(pos));
      if (m) {
        flushPlain(pos);
        parent.appendChild(fillChild(el('del.rc-md-del'), m[1]));
        pos += m[0].length;
        plainStart = pos;
        continue;
      }
    }

    pos += 1;
  }

  flushPlain(src.length);
}

function parseTableCells(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || !trimmed.includes('|')) return null;
  let inner = trimmed;
  if (inner.startsWith('|')) inner = inner.slice(1);
  if (inner.endsWith('|') && !inner.endsWith('\\|')) inner = inner.slice(0, -1);
  const cells = [];
  let cur = '';
  let codeTickLen = 0;
  let mathEnd = -1;
  for (let idx = 0; idx < inner.length; idx++) {
    const ch = inner[idx];
    if (ch === '\\' && inner[idx + 1] === '|') {
      cur += '|';
      idx += 1;
      continue;
    }
    if (mathEnd === -1 && ch === '`' && !isEscapedAt(inner, idx)) {
      const runLen = countRun(inner, idx, '`');
      if (codeTickLen > 0) {
        if (runLen === codeTickLen) codeTickLen = 0;
      } else if (parseInlineCodeSpan(inner, idx).matched) {
        codeTickLen = runLen;
      }
      cur += inner.slice(idx, idx + runLen);
      idx += runLen - 1;
      continue;
    }
    if (codeTickLen === 0 && ch === '$' && !isEscapedAt(inner, idx)) {
      if (mathEnd !== -1) {
        if (idx === mathEnd) mathEnd = -1;
      } else if (inner[idx + 1] !== '$') {
        const closeIdx = findInlineDollarClose(inner, idx);
        if (closeIdx !== -1) mathEnd = closeIdx;
      }
      cur += ch;
      continue;
    }
    if (codeTickLen === 0 && mathEnd === -1 && ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(line) {
  const cells = parseTableCells(line);
  if (!cells || cells.length === 0) return null;
  const aligns = [];
  for (const cell of cells) {
    const clean = cell.replace(/\s+/g, '');
    if (!/^:?-{3,}:?$/.test(clean)) return null;
    if (clean.startsWith(':') && clean.endsWith(':')) aligns.push('center');
    else if (clean.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

const BLOCK_MATH_DELIMS = [
  [/^\s*\$\$(.+?)\$\$\s*$/, /^\s*\$\$(.*)$/, '$$', /^(.*?)\$\$\s*$/],
  [/^\s*\\\[(.+?)\\\]\s*$/, /^\s*\\\[(.*)$/, '\\]', /^(.*?)\\\]\s*$/],
];

function tryConsumeBlockMath(lines, startIdx) {
  const line = lines[startIdx];
  for (const [singleRe, startRe, closeTok, endRe] of BLOCK_MATH_DELIMS) {
    const single = singleRe.exec(line);
    if (single && single[1].trim()) return { latex: single[1], nextIdx: startIdx + 1 };
    const multi = startRe.exec(line);
    if (multi && !multi[1].includes(closeTok)) {
      for (let j = startIdx + 1; j < lines.length; j++) {
        const endMatch = endRe.exec(lines[j]);
        if (endMatch) {
          const body = [multi[1], ...lines.slice(startIdx + 1, j), endMatch[1]].join('\n').trim();
          if (body) return { latex: body, nextIdx: j + 1 };
          break;
        }
      }
    }
  }

  const envMatch = DISPLAY_ENV_RE.exec(line);
  if (envMatch) {
    const endTag = `\\end{${envMatch[1]}}`;
    const sameLineIdx = line.indexOf(endTag, envMatch[0].length);
    if (sameLineIdx !== -1 && !line.slice(sameLineIdx + endTag.length).trim()) {
      return { latex: line.trim(), nextIdx: startIdx + 1 };
    }
    for (let j = startIdx + 1; j < lines.length; j++) {
      const endIdx = lines[j].indexOf(endTag);
      if (endIdx !== -1 && !lines[j].slice(endIdx + endTag.length).trim()) {
        return { latex: lines.slice(startIdx, j + 1).join('\n').trim(), nextIdx: j + 1 };
      }
    }
  }

  return null;
}

function buildMarkdownCarousel(slides, mdOpts) {
  const total = slides.length;
  let activeIdx = 0;
  const slideEls = slides.map((sText, idx) =>
    el('div', { className: 'rc-md-carousel-slide', 'data-slide-idx': String(idx) }, renderSafeMarkdown(sText, mdOpts))
  );
  const track = el('div', { className: 'rc-md-carousel-track', tabindex: '0', 'aria-label': `轮播图（共 ${total} 页）` }, ...slideEls);
  const wrap = el('div', { className: 'rc-md-carousel', 'data-total': String(total) });
  if (total <= 1) {
    wrap.appendChild(track);
    return wrap;
  }
  const countEl = span('rc-md-carousel-count', `1 / ${total}`);
  const dotEls =
    total <= 12
      ? slides.map((_, idx) =>
          btn('rc-md-carousel-dot', null, () => goTo(idx), {
            'aria-label': `切换到第 ${idx + 1} 张`,
            'aria-pressed': idx === 0 ? 'true' : 'false',
          })
        )
      : [];
  const prevBtn = btn('rc-md-carousel-nav', '‹', () => goTo(activeIdx - 1), { 'aria-label': '上一张', title: '上一张', disabled: true });
  const nextBtn = btn('rc-md-carousel-nav', '›', () => goTo(activeIdx + 1), { 'aria-label': '下一张', title: '下一张' });
  const triggerSlideImages = (idx) => {
    for (const j of [idx, idx + 1, idx - 1]) {
      const s = slideEls[j];
      if (!s) continue;
      s.querySelectorAll('.rc-md-img-figure').forEach((f) => f._rcLoadImg?.());
    }
  };
  const syncUi = (idx) => {
    activeIdx = Math.max(0, Math.min(total - 1, idx));
    countEl.textContent = `${activeIdx + 1} / ${total}`;
    prevBtn.disabled = activeIdx <= 0;
    nextBtn.disabled = activeIdx >= total - 1;
    dotEls.forEach((d, j) => d.setAttribute('aria-pressed', j === activeIdx ? 'true' : 'false'));
    triggerSlideImages(activeIdx);
  };
  const goTo = (idx) => {
    const next = Math.max(0, Math.min(total - 1, idx));
    syncUi(next);
    const w = track.clientWidth || 0;
    if (w > 0 && typeof track.scrollTo === 'function') {
      track.scrollTo({ left: next * w, behavior: 'smooth' });
    } else {
      track.scrollLeft = next * w;
    }
  };
  let scrollRaf = 0;
  track.addEventListener(
    'scroll',
    () => {
      if (scrollRaf) return;
      const run = () => {
        scrollRaf = 0;
        const w = track.clientWidth || 0;
        if (w <= 0) return;
        const idx = Math.round((track.scrollLeft || 0) / w);
        if (idx !== activeIdx) syncUi(idx);
      };
      if (typeof requestAnimationFrame === 'function') scrollRaf = requestAnimationFrame(run);
      else run();
    },
    { passive: true }
  );
  const bar = el(
    'div',
    { className: 'rc-md-carousel-bar' },
    countEl,
    dotEls.length > 0 ? el('div', { className: 'rc-md-carousel-dots' }, ...dotEls) : null,
    el('div', { className: 'rc-md-carousel-btns' }, prevBtn, nextBtn)
  );
  appendNodes(wrap, bar, track);
  triggerSlideImages(0);
  return wrap;
}

export function renderSafeMarkdown(text, mdOpts = null) {
  const root = el('div.rc-md');
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  let paraLines = [];

  const flushParagraph = () => {
    if (paraLines.length === 0) return;
    const p = el('p.rc-md-p');
    paraLines.forEach((ln, idx) => {
      if (idx > 0) p.appendChild(document.createElement('br'));
      appendInlineMarkdown(p, ln, 0, mdOpts);
    });
    root.appendChild(p);
    paraLines = [];
  };

  while (i < lines.length) {
    const line = lines[i];
    const fenceStart = /^\s*(`{3,}|~{3,})([^\n]*)$/.exec(line);
    const fenceChar = fenceStart ? fenceStart[1][0] : '';
    const rawFenceInfo = fenceStart ? (fenceStart[2] || '').trim() : '';
    if (fenceStart && !(fenceChar === '`' && rawFenceInfo.includes('`'))) {
      flushParagraph();
      const fenceLen = fenceStart[1].length;
      const lang = rawFenceInfo.split(/\s+/)[0] || '';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !isClosingFence(lines[i], fenceChar, fenceLen)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      if (lang.toLowerCase() === 'carousel') {
        const slides = [];
        let cur = [];
        for (const ln of codeLines) {
          if (/^\s*<!--\s*slide\s*-->\s*$/i.test(ln)) {
            if (cur.some((x) => x.trim())) slides.push(cur.join('\n'));
            cur = [];
          } else {
            cur.push(ln);
          }
        }
        if (cur.some((x) => x.trim())) slides.push(cur.join('\n'));
        if (slides.length > 0) {
          root.appendChild(buildMarkdownCarousel(slides, mdOpts));
          continue;
        }
      }
      const codeText = codeLines.join('\n');
      const copyBtn = btn('rc-code-copy', '复制', () => copyTextWithFeedback(copyBtn, codeText));
      root.appendChild(el('div.rc-code-block', el('div.rc-code-head', el('span.rc-code-lang', lang || 'code'), copyBtn), el('pre.rc-pre', codeText)));
      continue;
    }

    const blockMath = tryConsumeBlockMath(lines, i);
    if (blockMath) {
      flushParagraph();
      root.appendChild(renderLatexToMathDom(blockMath.latex, { display: true }));
      i = blockMath.nextIdx;
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      i += 1;
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
      flushParagraph();
      root.appendChild(el('hr.rc-md-hr'));
      i += 1;
      continue;
    }

    const hdrMatch = /^\s*(#{1,6})\s+(.+)$/.exec(line);
    if (hdrMatch) {
      flushParagraph();
      const h = el('div.rc-md-h', { 'data-level': String(hdrMatch[1].length) });
      appendInlineMarkdown(h, hdrMatch[2], 0, mdOpts);
      root.appendChild(h);
      i += 1;
      continue;
    }

    const quoteMatch = /^\s*>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      flushParagraph();
      const quoteLines = [];
      while (i < lines.length) {
        const m = /^\s*>\s?(.*)$/.exec(lines[i]);
        if (!m) break;
        quoteLines.push(m[1]);
        i += 1;
      }
      while (quoteLines.length > 0 && !quoteLines[0].trim()) quoteLines.shift();
      while (quoteLines.length > 0 && !quoteLines[quoteLines.length - 1].trim()) quoteLines.pop();
      const body = el('div', { className: 'rc-md-quote-body' });
      let qPara = [];
      const flushQPara = () => {
        if (qPara.length === 0) return;
        const p = el('p', { className: 'rc-md-p' });
        qPara.forEach((ln, idx) => {
          if (idx > 0) p.appendChild(document.createElement('br'));
          appendInlineMarkdown(p, ln, 0, mdOpts);
        });
        body.appendChild(p);
        qPara = [];
      };
      for (const qLn of quoteLines) {
        if (!qLn.trim()) flushQPara();
        else qPara.push(qLn);
      }
      flushQPara();
      const copyText = quoteLines.join('\n').trim();
      const q = el('div', { className: 'rc-md-quote' }, body);
      if (copyText) {
        const copyLabel = span('rc-md-quote-copy-label', '复制');
        const copyBtn = el(
          'button',
          {
            type: 'button',
            className: 'rc-md-quote-copy',
            title: '复制引用内容',
            'aria-label': '复制引用内容',
            onClick: (ev) => {
              ev?.stopPropagation?.();
              copyTextWithFeedback(copyBtn, copyText, {
                idleText: '复制',
                doneText: '已复制',
                textTarget: copyLabel,
              });
            },
          },
          createSvgIcon('copy', { size: 12, className: 'rc-svg-icon rc-md-quote-copy-ico' }),
          copyLabel
        );
        q.appendChild(copyBtn);
      }
      root.appendChild(q);
      continue;
    }

    const listMatch = /^(\s*)(?:([-*])|(\d+\.))\s+(.+)$/.exec(line);
    if (listMatch) {
      flushParagraph();
      const bodyEl = el('div.rc-md-li-body');
      appendInlineMarkdown(bodyEl, listMatch[4], 0, mdOpts);
      root.appendChild(
        el('div.rc-md-li', { 'data-depth': String(Math.min(2, Math.floor((listMatch[1] || '').length / 2))) }, el('span.rc-md-li-marker', listMatch[3] || '•'), bodyEl)
      );
      i += 1;
      continue;
    }

    if (i + 1 < lines.length && line.includes('|') && lines[i + 1].includes('-')) {
      const headerCells = parseTableCells(line);
      const aligns = parseTableAlignments(lines[i + 1]);
      if (headerCells && aligns && headerCells.length >= 1 && headerCells.length === aligns.length) {
        flushParagraph();
        const mkRow = (tag, cells) =>
          el(
            'tr',
            ...aligns.map((al, colIdx) => {
              const cell = el(tag, { 'data-align': al });
              appendInlineMarkdown(cell, cells[colIdx] ?? '', 0, mdOpts);
              return cell;
            })
          );
        const theadRow = mkRow('th', headerCells);
        const tbody = el('tbody');
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const rowCells = parseTableCells(lines[i]);
          if (!rowCells || rowCells.length === 0) break;
          tbody.appendChild(mkRow('td', rowCells));
          i += 1;
        }
        root.appendChild(el('div.rc-md-table-wrap', el('table.rc-md-table', el('thead', theadRow), tbody)));
        continue;
      }
    }

    paraLines.push(line);
    i += 1;
  }
  flushParagraph();
  return root;
}
