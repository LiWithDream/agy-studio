/**
 * L0 Isomorphic EOS Role-Crossover / Hallucinated `<SYSTEM_MESSAGE>` Leak Guard.
 * Zero `node:*` imports, zero DOM side effects.
 *
 * Detects when an LLM fails to emit EOS at the end of a turn (typically under long
 * context or repetitive async waiting patterns) and autoregressively hallucinates
 * synthetic turn-boundary envelopes (`\nuser\nThe following is a <SYSTEM_MESSAGE>...`)
 * directly inside its own `PLANNER_RESPONSE` prose.
 *
 * Explicitly skips fenced code blocks and inline backtick code spans so genuine
 * technical explanations quoting `<SYSTEM_MESSAGE>` never trigger false positives.
 */

const FAST_NEEDLES = ['<SYSTEM_MESSAGE>', 'not actually sent by the user'];

// High-precision multi-signal Antigravity system-envelope leak patterns (applied to code-masked text).
const HALLUCINATED_TAIL_PATTERNS = [
  // 1. Bare role-switch line followed by Antigravity's exact system-message disclaimer
  /(?:^|\r?\n)[ \t]*(?:user|system|model|assistant)[ \t]*(?:\r?\n)+[ \t]*The following is a <SYSTEM_MESSAGE> not actually sent by the user\./i,
  // 2. Full two-sentence Antigravity disclaimer directly followed by a <SYSTEM_MESSAGE> tag
  /(?:^|\r?\n)[ \t]*The following is a <SYSTEM_MESSAGE> not actually sent by the user\.\s+It is provided by the system as important information to pay attention to\.[\s\r\n]*<SYSTEM_MESSAGE>/i,
  // 3. Bare role-switch line directly followed by <SYSTEM_MESSAGE> [Message|board] envelope
  /(?:^|\r?\n)[ \t]*(?:user|system)[ \t]*(?:\r?\n)+[ \t]*<SYSTEM_MESSAGE>[\s\r\n]*\[(?:Message|board)\b/i,
  // 4. Bare unquoted <SYSTEM_MESSAGE> [Message] timestamp=ISO... envelope on a fresh line
  /(?:^|\r?\n)[ \t]*<SYSTEM_MESSAGE>[\s\r\n]*\[Message\]\s+timestamp=\d{4}-\d{2}-\d{2}T/i,
];

// Rendered-DOM text patterns (Markdown may have collapsed soft newlines to spaces).
const DOM_NODE_LEAK_PATTERNS = [
  // Role line + disclaimer (newline or soft-collapsed space before role word after sentence punctuation)
  /(?:^|[\r\n])[ \t]*(?:user|system|model|assistant)[ \t]*[\r\n]+[ \t]*The following is a <SYSTEM_MESSAGE> not actually sent by the user\./i,
  /(?:^|[\r\n]|\s)The following is a <SYSTEM_MESSAGE> not actually sent by the user\.\s+It is provided by the system as important information to pay attention to\./i,
  /(?:^|[\r\n])[ \t]*<SYSTEM_MESSAGE>[\s\r\n]+\[(?:Message\]\s+timestamp=\d{4}-\d{2}-\d{2}T|board\]\s+the latest message is\b)/i,
  /(?:^|[\r\n])[ \t]*(?:user|system)[ \t]*[\r\n]+[ \t]*<SYSTEM_MESSAGE>[\s\r\n]*\[(?:Message|board)\b/i,
];

const BARE_ROLE_SUFFIX_RE = /(?:^|[\r\n])[ \t]*(?:user|system|model|assistant)[ \t]*[\r\n]*$/i;
const BARE_ROLE_ONLY_RE = /^[ \t]*(?:user|system|model|assistant)[ \t]*$/i;

function hasAnyFastNeedle(text) {
  for (const needle of FAST_NEEDLES) {
    if (text.includes(needle)) return true;
  }
  return false;
}

/**
 * Masks Markdown fenced code blocks (``` / ~~~) and inline backtick code spans
 * with spaces while preserving exact string length and newline positions.
 */
function maskMarkdownCodeSpans(text) {
  const n = text.length;
  const out = new Array(n);
  let i = 0;
  let atLineStart = true;
  let inFenceChar = '';
  let inFenceLen = 0;

  while (i < n) {
    const ch = text[i];

    if (atLineStart) {
      let j = i;
      let spaces = 0;
      while (j < n && text[j] === ' ' && spaces < 3) {
        j += 1;
        spaces += 1;
      }
      const marker = text[j];
      if (marker === '`' || marker === '~') {
        let k = j;
        while (k < n && text[k] === marker) k += 1;
        const runLen = k - j;
        if (runLen >= 3) {
          let lineEnd = k;
          while (lineEnd < n && text[lineEnd] !== '\n') lineEnd += 1;
          const restOfLine = text.slice(k, lineEnd);
          if (!inFenceChar) {
            if (marker === '~' || !restOfLine.includes('`')) {
              inFenceChar = marker;
              inFenceLen = runLen;
              for (let p = i; p < lineEnd; p += 1) out[p] = text[p] === '\r' ? '\r' : ' ';
              if (lineEnd < n) {
                out[lineEnd] = '\n';
                i = lineEnd + 1;
                atLineStart = true;
                continue;
              }
              i = lineEnd;
              break;
            }
          } else if (marker === inFenceChar && runLen >= inFenceLen && /^[ \t\r]*$/.test(restOfLine)) {
            inFenceChar = '';
            inFenceLen = 0;
            for (let p = i; p < lineEnd; p += 1) out[p] = text[p] === '\r' ? '\r' : ' ';
            if (lineEnd < n) {
              out[lineEnd] = '\n';
              i = lineEnd + 1;
              atLineStart = true;
              continue;
            }
            i = lineEnd;
            break;
          }
        }
      }
    }

    if (inFenceChar) {
      out[i] = ch === '\n' || ch === '\r' ? ch : ' ';
      atLineStart = ch === '\n';
      i += 1;
      continue;
    }

    if (ch === '`') {
      let k = i;
      while (k < n && text[k] === '`') k += 1;
      const tickLen = k - i;
      let closeIdx = -1;
      let scan = k;
      while (scan < n) {
        if (
          (text[scan] === '\n' &&
            scan + 1 < n &&
            (text[scan + 1] === '\n' || (text[scan + 1] === '\r' && scan + 2 < n && text[scan + 2] === '\n'))) ||
          (text[scan] === '\r' &&
            scan + 3 < n &&
            text[scan + 1] === '\n' &&
            text[scan + 2] === '\r' &&
            text[scan + 3] === '\n')
        ) {
          break;
        }
        if (text[scan] === '`') {
          let cEnd = scan;
          while (cEnd < n && text[cEnd] === '`') cEnd += 1;
          if (cEnd - scan === tickLen) {
            closeIdx = cEnd;
            break;
          }
          scan = cEnd;
          continue;
        }
        scan += 1;
      }
      if (closeIdx !== -1) {
        for (let p = i; p < closeIdx; p += 1) {
          out[p] = text[p] === '\n' || text[p] === '\r' ? text[p] : ' ';
        }
        atLineStart = text[closeIdx - 1] === '\n';
        i = closeIdx;
        continue;
      }
      for (let p = i; p < k; p += 1) out[p] = '`';
      atLineStart = false;
      i = k;
      continue;
    }

    out[i] = ch;
    atLineStart = ch === '\n';
    i += 1;
  }

  return out.join('');
}

/**
 * Finds the earliest start index of a hallucinated `<SYSTEM_MESSAGE>` role-crossover tail
 * inside raw Markdown `PLANNER_RESPONSE` text.
 */
export function findHallucinatedSystemTailIndex(text) {
  if (typeof text !== 'string' || text.length < 24 || !hasAnyFastNeedle(text)) {
    return { matched: false, index: -1, leakedChars: 0, leakedLines: 0 };
  }
  const masked = maskMarkdownCodeSpans(text);
  if (!hasAnyFastNeedle(masked)) {
    return { matched: false, index: -1, leakedChars: 0, leakedLines: 0 };
  }

  let bestIdx = -1;
  for (const re of HALLUCINATED_TAIL_PATTERNS) {
    const m = re.exec(masked);
    if (m && (bestIdx === -1 || m.index < bestIdx)) {
      bestIdx = m.index;
    }
  }

  if (bestIdx === -1) {
    return { matched: false, index: -1, leakedChars: 0, leakedLines: 0 };
  }

  const leakedText = text.slice(bestIdx).replace(/^(?:\r?\n)+/, '');
  const leakedLines = leakedText ? leakedText.split(/\r?\n/).length : 0;
  return {
    matched: true,
    index: bestIdx,
    leakedChars: leakedText.length,
    leakedLines,
  };
}

/**
 * Splits a `PLANNER_RESPONSE` string into legitimate assistant text and any
 * hallucinated `<SYSTEM_MESSAGE>` turn-boundary tail.
 */
export function splitHallucinatedSystemTail(text) {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  const hit = findHallucinatedSystemTailIndex(raw);
  if (!hit.matched) {
    return {
      hasLeak: false,
      cleanText: raw,
      leakedText: '',
      leakedChars: 0,
      leakedLines: 0,
    };
  }
  const cleanText = raw.slice(0, hit.index).trimEnd();
  const leakedText = raw.slice(hit.index).replace(/^(?:\r?\n)+/, '');
  return {
    hasLeak: true,
    cleanText,
    leakedText,
    leakedChars: leakedText.length,
    leakedLines: hit.leakedLines,
  };
}

/**
 * Convenience helper returning only the legitimate prefix before any hallucinated tail.
 */
export function stripHallucinatedSystemTail(text) {
  return splitHallucinatedSystemTail(text).cleanText;
}

/**
 * Matches rendered DOM text node content (outside `<code>`/`<pre>`) for hallucinated
 * Antigravity system-envelope tails, accounting for Markdown soft-break collapsing.
 * If matched after a trailing bare `user`/`system` role token in the same text node,
 * backs up `index` to include that role token cleanly.
 */
export function findDomHallucinatedSystemTextIndex(text) {
  if (typeof text !== 'string' || text.length < 24 || !hasAnyFastNeedle(text)) {
    return { matched: false, index: -1 };
  }
  let bestIdx = -1;
  for (const re of DOM_NODE_LEAK_PATTERNS) {
    const m = re.exec(text);
    if (m && (bestIdx === -1 || m.index < bestIdx)) {
      bestIdx = m.index;
    }
  }
  if (bestIdx === -1) return { matched: false, index: -1 };

  // Include an immediately preceding bare role line (`\nuser\n` or ` user `) if present
  const before = text.slice(0, bestIdx);
  const roleTail = before.match(BARE_ROLE_SUFFIX_RE);
  if (roleTail && roleTail.index !== undefined) {
    bestIdx = roleTail.index;
  } else {
    // Also handle soft-collapsed space before bare role token right after CJK/sentence end: `。 user `
    const softRole = before.match(/(?:[。！？.!?）】\]])\s+(?:user|system|model|assistant)[ \t]*$/i);
    if (softRole && softRole.index !== undefined) {
      bestIdx = softRole.index + 1;
    }
  }

  return { matched: true, index: bestIdx };
}

export function isBareRoleOnlyText(text) {
  return typeof text === 'string' && BARE_ROLE_ONLY_RE.test(text);
}
