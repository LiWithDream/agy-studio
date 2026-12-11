/**
 * AGY Studio Remote PWA — Safe Markdown + Math Renderer
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElement + textContent only.
 */
import { renderLatexToMathDom } from './math-render.mjs';
import { copyTextWithFeedback, el } from './ui-helpers.mjs';

const BARE_URL_RE = /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/gi;
const DISPLAY_ENV_RE = /^\s*\\begin\{(equation\*?|align\*?|aligned|gather\*?|cases|pmatrix|bmatrix|vmatrix)\}/;

function trimTrailingUrlPunct(rawUrl) {
  let url = String(rawUrl || '');
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?。，；：！？》】」』]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')' && (url.match(/\(/g)?.length || 0) < (url.match(/\)/g)?.length || 0)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ']' && (url.match(/\[/g)?.length || 0) < (url.match(/\]/g)?.length || 0)) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

function appendPlainTextWithLinks(parent, text) {
  if (!text) return;
  BARE_URL_RE.lastIndex = 0;
  let lastIdx = 0;
  let m;
  while ((m = BARE_URL_RE.exec(text)) !== null) {
    const raw = m[0];
    const cleanUrl = trimTrailingUrlPunct(raw);
    if (!cleanUrl || cleanUrl.length < 10) continue;
    if (m.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, m.index)));
    }
    parent.appendChild(
      el('a', {
        className: 'rc-md-link',
        href: cleanUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: cleanUrl,
      })
    );
    const trailing = raw.slice(cleanUrl.length);
    if (trailing) {
      parent.appendChild(document.createTextNode(trailing));
    }
    lastIdx = m.index + raw.length;
  }
  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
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
  let tickEnd = startIdx;
  while (tickEnd < src.length && src[tickEnd] === '`') tickEnd += 1;
  const tickLen = tickEnd - startIdx;
  let search = tickEnd;
  while (search < src.length) {
    const idx = src.indexOf('`', search);
    if (idx === -1) return { tickEnd, matched: false };
    let runEnd = idx;
    while (runEnd < src.length && src[runEnd] === '`') runEnd += 1;
    if (runEnd - idx === tickLen) {
      let text = src.slice(tickEnd, idx);
      if (text.length >= 2 && text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text)) {
        text = text.slice(1, -1);
      }
      return { matched: true, text, end: runEnd };
    }
    search = runEnd;
  }
  return { tickEnd, matched: false };
}

function findClosingLatexDelim(line, startIdx, delim) {
  let idx = line.indexOf(delim, startIdx);
  while (idx !== -1) {
    if (!isEscapedAt(line, idx)) return idx;
    idx = line.indexOf(delim, idx + delim.length);
  }
  return -1;
}

function appendLinkToken(parent, label, href, rawMatch, mdOpts) {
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
  } else if (/^file:\/\//i.test(href)) {
    const artifactRef = mdOpts?.onOpenArtifact ? extractBrainArtifactFromFileUrl(href) : null;
    if (artifactRef) {
      parent.appendChild(
        el('button', {
          type: 'button',
          className: 'rc-md-artifact-link',
          title: `查看文档 ${artifactRef.fileName}`,
          text: `📄 ${label}`,
          onClick: () => mdOpts.onOpenArtifact(artifactRef.cascadeId, artifactRef.fileName),
        })
      );
    } else if (mdOpts?.onDownloadFile) {
      parent.appendChild(
        el('button', {
          type: 'button',
          className: 'rc-md-file-dl',
          title: `下载 ${label}`,
          text: `⬇ ${label}`,
          onClick: () => mdOpts.onDownloadFile(href),
        })
      );
    } else {
      parent.appendChild(el('code', { className: 'rc-md-file', text: label }));
    }
  } else {
    parent.appendChild(document.createTextNode(rawMatch));
  }
}

function appendInlineMarkdown(parent, line, depth = 0, mdOpts = null) {
  const src = String(line ?? '');
  let pos = 0;
  let plainStart = 0;
  let nextCloseBracket = -2;
  let badCloseBracket = -1;

  const flushPlain = (endIdx) => {
    if (endIdx > plainStart) {
      appendPlainTextWithLinks(parent, src.slice(plainStart, endIdx));
    }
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
      if (nextCh === '(') {
        const closeIdx = findClosingLatexDelim(src, pos + 2, '\\)');
        if (closeIdx > pos + 2 && src.slice(pos + 2, closeIdx).trim()) {
          flushPlain(pos);
          parent.appendChild(renderLatexToMathDom(src.slice(pos + 2, closeIdx), { display: false }));
          pos = closeIdx + 2;
          plainStart = pos;
          continue;
        }
      }
      if (nextCh === '[') {
        const closeIdx = findClosingLatexDelim(src, pos + 2, '\\]');
        if (closeIdx > pos + 2 && src.slice(pos + 2, closeIdx).trim()) {
          flushPlain(pos);
          parent.appendChild(renderLatexToMathDom(src.slice(pos + 2, closeIdx), { display: true }));
          pos = closeIdx + 2;
          plainStart = pos;
          continue;
        }
      }
    }

    if (ch === '`') {
      const codeSpan = parseInlineCodeSpan(src, pos);
      if (codeSpan.matched) {
        flushPlain(pos);
        parent.appendChild(el('code', { className: 'rc-md-code', text: codeSpan.text }));
        pos = codeSpan.end;
        plainStart = pos;
        continue;
      }
      pos = codeSpan.tickEnd;
      continue;
    }

    if (ch === '$') {
      if (src[pos + 1] === '$') {
        const closeIdx = findClosingLatexDelim(src, pos + 2, '$$');
        if (closeIdx > pos + 2 && src.slice(pos + 2, closeIdx).trim()) {
          flushPlain(pos);
          parent.appendChild(renderLatexToMathDom(src.slice(pos + 2, closeIdx), { display: true }));
          pos = closeIdx + 2;
          plainStart = pos;
          continue;
        }
      } else {
        const closeIdx = findInlineDollarClose(src, pos);
        if (closeIdx > pos + 1 && src.slice(pos + 1, closeIdx).trim()) {
          flushPlain(pos);
          parent.appendChild(renderLatexToMathDom(src.slice(pos + 1, closeIdx), { display: false }));
          pos = closeIdx + 1;
          plainStart = pos;
          continue;
        }
      }
    }

    if (ch === '[') {
      if (nextCloseBracket !== -1 && nextCloseBracket <= pos) {
        nextCloseBracket = src.indexOf(']', pos + 1);
      }
      if (nextCloseBracket > pos + 1 && nextCloseBracket !== badCloseBracket) {
        const link = parseMarkdownLink(src, pos, nextCloseBracket);
        if (link) {
          flushPlain(pos);
          appendLinkToken(parent, link.label, link.href, link.raw, mdOpts);
          pos = link.end;
          plainStart = pos;
          continue;
        }
        badCloseBracket = nextCloseBracket;
      }
    }

    if (ch === '*') {
      if (src[pos + 1] === '*') {
        const m = /^\*\*([^*\n]+)\*\*/.exec(src.slice(pos));
        if (m) {
          flushPlain(pos);
          const strong = el('strong');
          if (depth < 2) appendInlineMarkdown(strong, m[1], depth + 1, mdOpts);
          else strong.textContent = m[1];
          parent.appendChild(strong);
          pos += m[0].length;
          plainStart = pos;
          continue;
        }
      } else {
        const m = /^\*([^*\n]+)\*/.exec(src.slice(pos));
        if (m) {
          flushPlain(pos);
          const em = el('em');
          if (depth < 2) appendInlineMarkdown(em, m[1], depth + 1, mdOpts);
          else em.textContent = m[1];
          parent.appendChild(em);
          pos += m[0].length;
          plainStart = pos;
          continue;
        }
      }
    }

    if (ch === '~' && src[pos + 1] === '~') {
      const m = /^~~([^~\n]+)~~/.exec(src.slice(pos));
      if (m) {
        flushPlain(pos);
        const del = el('del', { className: 'rc-md-del' });
        if (depth < 2) appendInlineMarkdown(del, m[1], depth + 1, mdOpts);
        else del.textContent = m[1];
        parent.appendChild(del);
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
      let runEnd = idx;
      while (runEnd < inner.length && inner[runEnd] === '`') runEnd += 1;
      const runLen = runEnd - idx;
      if (codeTickLen === 0) {
        if (parseInlineCodeSpan(inner, idx).matched) codeTickLen = runLen;
      } else if (runLen === codeTickLen) {
        codeTickLen = 0;
      }
      cur += inner.slice(idx, runEnd);
      idx = runEnd - 1;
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

function tryConsumeBlockMath(lines, startIdx) {
  const line = lines[startIdx];

  const singleDollar = /^\s*\$\$(.+?)\$\$\s*$/.exec(line);
  if (singleDollar && singleDollar[1].trim()) {
    return { latex: singleDollar[1], nextIdx: startIdx + 1 };
  }

  const singleBracket = /^\s*\\\[(.+?)\\\]\s*$/.exec(line);
  if (singleBracket && singleBracket[1].trim()) {
    return { latex: singleBracket[1], nextIdx: startIdx + 1 };
  }

  const multiDollarStart = /^\s*\$\$(.*)$/.exec(line);
  if (multiDollarStart && !multiDollarStart[1].includes('$$')) {
    for (let j = startIdx + 1; j < lines.length; j++) {
      const endMatch = /^(.*?)\$\$\s*$/.exec(lines[j]);
      if (endMatch) {
        const body = [multiDollarStart[1], ...lines.slice(startIdx + 1, j), endMatch[1]].join('\n').trim();
        if (body) return { latex: body, nextIdx: j + 1 };
        break;
      }
    }
  }

  const multiBracketStart = /^\s*\\\[(.*)$/.exec(line);
  if (multiBracketStart && !multiBracketStart[1].includes('\\]')) {
    for (let j = startIdx + 1; j < lines.length; j++) {
      const endMatch = /^(.*?)\\\]\s*$/.exec(lines[j]);
      if (endMatch) {
        const body = [multiBracketStart[1], ...lines.slice(startIdx + 1, j), endMatch[1]].join('\n').trim();
        if (body) return { latex: body, nextIdx: j + 1 };
        break;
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

export function renderSafeMarkdown(text, mdOpts = null) {
  const root = el('div', { className: 'rc-md' });
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  let i = 0;
  let paraLines = [];

  const flushParagraph = () => {
    if (paraLines.length === 0) return;
    const p = el('p', { className: 'rc-md-p' });
    paraLines.forEach((ln, idx) => {
      if (idx > 0) p.appendChild(document.createElement('br'));
      appendInlineMarkdown(p, ln, 0, mdOpts);
    });
    root.appendChild(p);
    paraLines = [];
  };

  while (i < lines.length) {
    const line = lines[i];
    const fenceStart = /^\s*```([^\s`]*)\s*$/.exec(line);
    if (fenceStart) {
      flushParagraph();
      const lang = (fenceStart[1] || '').trim();
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeText = codeLines.join('\n');
      const copyBtn = el('button', {
        type: 'button',
        className: 'rc-code-copy',
        text: '复制',
        onClick: () => copyTextWithFeedback(copyBtn, codeText),
      });
      root.appendChild(
        el(
          'div',
          { className: 'rc-code-block' },
          el(
            'div',
            { className: 'rc-code-head' },
            el('span', { className: 'rc-code-lang', text: lang || 'code' }),
            copyBtn
          ),
          el('pre', { className: 'rc-pre', text: codeText })
        )
      );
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
      root.appendChild(el('hr', { className: 'rc-md-hr' }));
      i += 1;
      continue;
    }

    const hdrMatch = /^\s*(#{1,6})\s+(.+)$/.exec(line);
    if (hdrMatch) {
      flushParagraph();
      const lvl = hdrMatch[1].length;
      const h = el('div', { className: 'rc-md-h', 'data-level': String(lvl) });
      appendInlineMarkdown(h, hdrMatch[2], 0, mdOpts);
      root.appendChild(h);
      i += 1;
      continue;
    }

    const quoteMatch = /^\s*>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      flushParagraph();
      const q = el('div', { className: 'rc-md-quote' });
      appendInlineMarkdown(q, quoteMatch[1], 0, mdOpts);
      root.appendChild(q);
      i += 1;
      continue;
    }

    const listMatch = /^(\s*)(?:([-*])|(\d+\.))\s+(.+)$/.exec(line);
    if (listMatch) {
      flushParagraph();
      const depth = Math.min(2, Math.floor((listMatch[1] || '').length / 2));
      const marker = listMatch[3] || '•';
      const bodyEl = el('div', { className: 'rc-md-li-body' });
      appendInlineMarkdown(bodyEl, listMatch[4], 0, mdOpts);
      root.appendChild(
        el(
          'div',
          { className: 'rc-md-li', 'data-depth': String(depth) },
          el('span', { className: 'rc-md-li-marker', text: marker }),
          bodyEl
        )
      );
      i += 1;
      continue;
    }

    if (i + 1 < lines.length && line.includes('|') && lines[i + 1].includes('-')) {
      const headerCells = parseTableCells(line);
      const aligns = parseTableAlignments(lines[i + 1]);
      if (headerCells && aligns && headerCells.length >= 2 && headerCells.length === aligns.length) {
        flushParagraph();
        const theadRow = el('tr');
        headerCells.forEach((cellText, colIdx) => {
          const th = el('th', { 'data-align': aligns[colIdx] });
          appendInlineMarkdown(th, cellText, 0, mdOpts);
          theadRow.appendChild(th);
        });
        const tbody = el('tbody');
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const rowCells = parseTableCells(lines[i]);
          if (!rowCells || rowCells.length === 0) break;
          const tr = el('tr');
          for (let colIdx = 0; colIdx < aligns.length; colIdx++) {
            const td = el('td', { 'data-align': aligns[colIdx] });
            appendInlineMarkdown(td, rowCells[colIdx] ?? '', 0, mdOpts);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
          i += 1;
        }
        root.appendChild(
          el(
            'div',
            { className: 'rc-md-table-wrap' },
            el('table', { className: 'rc-md-table' }, el('thead', {}, theadRow), tbody)
          )
        );
        continue;
      }
    }

    paraLines.push(line);
    i += 1;
  }
  flushParagraph();
  return root;
}
