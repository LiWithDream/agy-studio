/**
 * AGY Studio Remote PWA — Pure-DOM LaTeX to MathML Core Compiler
 * Strict invariant: NEVER use unsafe HTML injection APIs; build DOM with createElementNS + textContent only.
 */
const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
const MAX_TOKENS = 4000;
const MAX_DEPTH = 32;
const SAFE_COLOR_RE = /^(?:[a-zA-Z]{2,20}|#[0-9a-fA-F]{3,6})$/;

const SYMBOLS = Object.freeze({
  // Lowercase Greek
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  varkappa: 'ϰ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
  rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  // Uppercase Greek
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  // Relations
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈',
  equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝', ll: '≪', gg: '≫',
  subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇', nsubset: '⊄',
  in: '∈', notin: '∉', ni: '∋', owns: '∋', perp: '⊥', parallel: '∥', mid: '∣',
  nmid: '∤', vdash: '⊢', models: '⊨', dashv: '⊣', triangleq: '≜', coloneqq: '≔',
  eqqcolon: '≕', asymp: '≍', doteq: '≐', prec: '≺', succ: '≻', preceq: '⪯', succeq: '⪰',
  // Binary ops
  pm: '±', mp: '∓', times: '×', div: '÷', cdot: '⋅', cdots: '⋯', ldots: '…',
  dots: '…', vdots: '⋮', ddots: '⋱', circ: '∘', bullet: '∙', oplus: '⊕',
  otimes: '⊗', ominus: '⊖', odot: '⊙', cup: '∪', cap: '∩', sqcup: '⊔', sqcap: '⊓',
  setminus: '∖', vee: '∨', lor: '∨', wedge: '∧', land: '∧', star: '⋆',
  ast: '∗', dagger: '†', ddagger: '‡', diamond: '⋄', amalg: '⨿', wr: '≀',
  // Arrows
  to: '→', rightarrow: '→', leftarrow: '←', gets: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⟺', implies: '⟹',
  impliedby: '⟸', mapsto: '↦', longmapsto: '⟼', longrightarrow: '⟶',
  longleftarrow: '⟵', longleftrightarrow: '⟷', Longrightarrow: '⟹',
  Longleftarrow: '⟸', Longleftrightarrow: '⟺', uparrow: '↑', downarrow: '↓',
  updownarrow: '↕', Uparrow: '⇑', Downarrow: '⇓', hookrightarrow: '↪',
  hookleftarrow: '↩', nearrow: '↗', searrow: '↘', swarrow: '↙', nwarrow: '↖',
  rightharpoonup: '⇀', rightharpoondown: '⇁',
  // Logic, calculus, misc
  forall: '∀', exists: '∃', nexists: '∄', neg: '¬', lnot: '¬',
  emptyset: '∅', varnothing: '∅', infty: '∞', nabla: '∇', partial: '∂',
  hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ', beth: 'ℶ', wp: '℘',
  angle: '∠', measuredangle: '∡', triangle: '△', square: '□', top: '⊤', bot: '⊥',
  therefore: '∴', because: '∵', degree: '°', prime: '′', backprime: '‵',
  checkmark: '✓', flat: '♭', natural: '♮', sharp: '♯', spadesuit: '♠',
  heartsuit: '♡', diamondsuit: '♢', clubsuit: '♣',
  // Large operators & integrals
  int: '∫', iint: '∬', iiint: '∭', iiiint: '⨌', oint: '∮', idotsint: '∫⋯∫',
  sum: '∑', prod: '∏', coprod: '∐', bigcup: '⋃', bigcap: '⋂',
  bigoplus: '⨁', bigotimes: '⨂', bigvee: '⋁', bigwedge: '⋀', bigsqcup: '⨆',
  // Escaped punctuation
  '{': '{', '}': '}', '%': '%', '&': '&', $: '$', '#': '#', _: '_',
  '|': '‖', langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋',
  lceil: '⌈', rceil: '⌉', lbrace: '{', rbrace: '}', backslash: '\\',
  vert: '|', Vert: '‖',
});

const LIMIT_OPS = new Set('sum prod coprod bigcup bigcap bigoplus bigotimes bigvee bigwedge bigsqcup lim limsup liminf sup inf max min det Pr gcd argmin argmax'.split(' '));
const BIG_NON_LIMIT_OPS = new Set('int iint iiint iiiint oint idotsint'.split(' '));
const NAMED_FUNCS = new Set('sin cos tan sec csc cot sinh cosh tanh coth arcsin arccos arctan arcsec arccsc arccot log ln lg exp arg deg dim hom ker mod bmod lim limsup liminf sup inf max min det gcd lcm Pr argmin argmax rank tr sgn var cov'.split(' '));

// [char, over(1)/under(0), stretch(1)/fixed(0)]
const ACCENTS = Object.freeze({
  hat: ['^', 1, 0], widehat: ['^', 1, 1], tilde: ['~', 1, 0], widetilde: ['~', 1, 1],
  bar: ['¯', 1, 1], overline: ['―', 1, 1], vec: ['→', 1, 1], dot: ['˙', 1, 0],
  ddot: ['¨', 1, 0], dddot: ['⃛', 1, 0], acute: ['´', 1, 0], grave: ['`', 1, 0],
  breve: ['˘', 1, 0], check: ['ˇ', 1, 0], underline: ['_', 0, 1], overbrace: ['⏞', 1, 1],
  underbrace: ['⏟', 0, 1], overleftarrow: ['←', 1, 1], overrightarrow: ['→', 1, 1], overleftrightarrow: ['↔', 1, 1],
});

const SPACING_CMD = Object.freeze({
  ',': '\u2006',
  ':': '\u205f',
  '>': '\u205f',
  ';': '\u2005',
  '!': '',
  ' ': '\u00a0',
  enspace: '\u2002',
  quad: '\u2003',
  qquad: '\u2003\u2003',
  thinspace: '\u2006',
  medspace: '\u205f',
  thickspace: '\u2005',
});

const SIZE_DELIM_BASE = Object.assign(Object.create(null), { big: '1.2em', Big: '1.6em', bigg: '2.1em', Bigg: '2.6em' });
const resolveSizeDelim = (cmd) => {
  const key = cmd.replace(/[lrm]$/, '');
  return Object.hasOwn(SIZE_DELIM_BASE, key) ? SIZE_DELIM_BASE[key] : '';
};

const FONT_CMDS = Object.freeze({
  mathbb: 'bb',
  mathbf: 'bf',
  boldsymbol: 'bf',
  bm: 'bf',
  mathcal: 'cal',
  mathscr: 'scr',
  mathfrak: 'frak',
  mathsf: 'sf',
  mathtt: 'tt',
  mathrm: 'rm',
  mathit: 'it',
  operatorname: 'rm',
});

const CAL_EX = { B: 'ℬ', E: 'ℰ', F: 'ℱ', H: 'ℋ', I: 'ℐ', L: 'ℒ', M: 'ℳ', R: 'ℛ', e: 'ℯ', g: 'ℊ', o: 'ℴ' };
const EXCEPTIONS = {
  bb: { C: 'ℂ', H: 'ℍ', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ' },
  cal: CAL_EX,
  scr: CAL_EX,
  frak: { C: 'ℭ', H: 'ℌ', I: 'ℑ', R: 'ℜ', Z: 'ℨ' },
  it: { h: 'ℎ' },
};

const RANGES = {
  bb: [0x1d538, 0x1d552, 0x1d7d8],
  bf: [0x1d400, 0x1d41a, 0x1d7ce],
  cal: [0x1d49c, 0x1d4b6, null],
  scr: [0x1d49c, 0x1d4b6, null],
  frak: [0x1d504, 0x1d51e, null],
  sf: [0x1d5a0, 0x1d5ba, 0x1d7e2],
  tt: [0x1d670, 0x1d68a, 0x1d7f6],
  it: [0x1d434, 0x1d44e, null],
};

function applyMathFont(text, font) {
  if (!font || font === 'rm') return text;
  const ex = EXCEPTIONS[font];
  const rg = RANGES[font];
  if (!rg) return text;
  let out = '';
  for (const ch of text) {
    if (ex && ex[ch]) {
      out += ex[ch];
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90 && rg[0]) {
      out += String.fromCodePoint(rg[0] + (code - 65));
    } else if (code >= 97 && code <= 122 && rg[1]) {
      out += String.fromCodePoint(rg[1] + (code - 97));
    } else if (code >= 48 && code <= 57 && rg[2]) {
      out += String.fromCodePoint(rg[2] + (code - 48));
    } else {
      out += ch;
    }
  }
  return out;
}

function m(tag, attrs = null, ...children) {
  const node = document.createElementNS(MATH_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null && v !== false) node.setAttribute(k, String(v));
    }
  }
  for (const ch of children) {
    if (ch === null || ch === undefined || ch === false) continue;
    if (typeof ch === 'string') {
      node.textContent = ch;
    } else {
      node.appendChild(ch);
    }
  }
  return node;
}

function wrapRow(nodes) {
  if (!nodes || nodes.length === 0) return m('mrow');
  return nodes.length === 1 ? nodes[0] : m('mrow', null, ...nodes);
}

function tokenizeLatex(src) {
  const tokens = [];
  let i = 0;
  const len = src.length;
  while (i < len) {
    if (tokens.length >= MAX_TOKENS) throw new Error('token_limit');
    const ch = src[i];
    if (ch === '%') {
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '\\') {
      const start = i;
      i += 1;
      if (i >= len) {
        tokens.push({ t: 'cmd', v: '\\', start, end: i });
        break;
      }
      const next = src[i];
      if (/[a-zA-Z]/.test(next)) {
        let j = i;
        while (j < len && /[a-zA-Z]/.test(src[j])) j += 1;
        tokens.push({ t: 'cmd', v: src.slice(i, j), start, end: j });
        i = j;
      } else {
        i += 1;
        tokens.push({ t: 'cmd', v: next, start, end: i });
      }
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === '^' || ch === '_' || ch === '&' || ch === "'") {
      tokens.push({ t: ch, v: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < len && /[0-9]/.test(src[j])) j += 1;
      if (j < len && src[j] === '.' && j + 1 < len && /[0-9]/.test(src[j + 1])) {
        j += 1;
        while (j < len && /[0-9]/.test(src[j])) j += 1;
      }
      tokens.push({ t: 'num', v: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      tokens.push({ t: 'id', v: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    tokens.push({ t: 'op', v: ch, start: i, end: i + 1 });
    i += 1;
  }
  return tokens;
}

const ENV_DELIMS = Object.freeze({
  pmatrix: ['(', ')'],
  bmatrix: ['[', ']'],
  Bmatrix: ['{', '}'],
  vmatrix: ['|', '|'],
  Vmatrix: ['‖', '‖'],
  cases: ['{', null],
  dcases: ['{', null],
  rcases: [null, '}'],
});

const TABLE_RULE_CMDS = new Set(['hline', 'hdashline', 'midrule', 'toprule', 'bottomrule', 'cline']);

function parseArrayColSpec(spec) {
  const raw = String(spec || '');
  const colAligns = [];
  const colLines = [];
  let pending = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '|' || ch === ':') {
      pending = ch === '|' ? 'solid' : 'dashed';
    } else if (ch === 'l' || ch === 'c' || ch === 'r') {
      if (colAligns.length > 0) colLines.push(pending || 'none');
      pending = null;
      colAligns.push(ch === 'l' ? 'left' : ch === 'r' ? 'right' : 'center');
    } else if (ch === '{') {
      let d = 1;
      while (++i < raw.length && d > 0) d += raw[i] === '{' ? 1 : raw[i] === '}' ? -1 : 0;
    }
  }
  return { colAligns, colLines };
}

function createParser(src, tokens) {
  let pos = 0;

  const peek = (offset = 0) => tokens[pos + offset] || null;
  const next = () => tokens[pos++] || null;

  function readRawBraceGroup() {
    const open = peek();
    if (!open || open.t !== '{') {
      const tok = next();
      return tok ? src.slice(tok.start, tok.end) : '';
    }
    next();
    const startOffset = open.end;
    let depth = 1;
    while (pos < tokens.length) {
      const tok = next();
      if (tok.t === '{') depth += 1;
      else if (tok.t === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(startOffset, tok.start);
      }
    }
    return src.slice(startOffset);
  }

  function readOptionalBracketRaw() {
    const open = peek();
    if (!open || open.t !== '[') return null;
    next();
    const startOffset = open.end;
    let braceDepth = 0;
    while (pos < tokens.length) {
      const tok = next();
      if (tok.t === '{') braceDepth += 1;
      else if (tok.t === '}' && braceDepth > 0) braceDepth -= 1;
      else if (tok.t === ']' && braceDepth === 0) return src.slice(startOffset, tok.start);
    }
    return src.slice(startOffset);
  }

  function resolveDelimText(tok) {
    if (!tok) return '';
    if (tok.t === 'cmd') {
      if (tok.v === '.') return '';
      return SYMBOLS[tok.v] ?? tok.v;
    }
    if (tok.t === 'op' && tok.v === '.') return '';
    return tok.v;
  }

  function buildAtomFromDelimToken(tok, attrs = null) {
    const ch = resolveDelimText(tok);
    return m('mo', attrs, ch);
  }

  function parseArgNodes(depth, font = null) {
    if (depth >= MAX_DEPTH) throw new Error('depth_limit');
    const tok = peek();
    if (!tok) return [];
    if (tok.t === '{') {
      next();
      const inner = parseSeq('}', depth + 1, font);
      if (peek()?.t === '}') next();
      return inner;
    }
    const single = parseCoreAtom(depth + 1, font);
    return single ? [single] : [];
  }

  function parseArgNode(depth, font = null) {
    return wrapRow(parseArgNodes(depth, font));
  }

  function parseEnv(envName, depth) {
    if (depth >= MAX_DEPTH) throw new Error('depth_limit');
    let arrayColSpec = null;
    if (envName === 'array' && peek()?.t === '{') {
      arrayColSpec = parseArrayColSpec(readRawBraceGroup());
    }
    const rows = [];
    const hlineBoundaries = new Map();
    let currentRow = [];
    let currentCellTokens = [];
    let envDepth = 0;

    const pushCell = () => {
      if (currentCellTokens.length === 0) {
        currentRow.push(m('mrow'));
      } else {
        const sub = createParser(src, currentCellTokens);
        currentRow.push(wrapRow(sub.parseRoot(depth + 1)));
      }
      currentCellTokens = [];
    };

    const pushRow = () => {
      pushCell();
      rows.push(currentRow);
      currentRow = [];
    };

    while (pos < tokens.length) {
      const tok = peek();
      if (tok.t === 'cmd' && tok.v === 'begin') {
        envDepth += 1;
        currentCellTokens.push(next());
        continue;
      }
      if (tok.t === 'cmd' && tok.v === 'end') {
        if (envDepth === 0) {
          next();
          readRawBraceGroup();
          break;
        }
        envDepth -= 1;
        currentCellTokens.push(next());
        continue;
      }
      if (envDepth === 0 && tok.t === '&') {
        next();
        pushCell();
        continue;
      }
      if (envDepth === 0 && tok.t === 'cmd' && tok.v === '\\') {
        next();
        if (peek()?.t === '[') readOptionalBracketRaw();
        pushRow();
        continue;
      }
      if (envDepth === 0 && tok.t === 'cmd' && TABLE_RULE_CMDS.has(tok.v)) {
        const ruleCmd = next().v;
        if (ruleCmd === 'cline' && peek()?.t === '{') {
          readRawBraceGroup();
        }
        if (ruleCmd !== 'toprule' && ruleCmd !== 'bottomrule') {
          if (currentCellTokens.length > 0 || currentRow.length > 0) {
            pushRow();
          }
          if (rows.length > 0) {
            hlineBoundaries.set(rows.length - 1, ruleCmd === 'hdashline' ? 'dashed' : 'solid');
          }
        }
        continue;
      }
      currentCellTokens.push(next());
    }

    if (currentCellTokens.length > 0 || currentRow.length > 0) {
      pushRow();
    }

    const isCases = envName === 'cases' || envName === 'dcases';
    const isAlign = envName.startsWith('align') || envName === 'eqnarray' || envName === 'eqnarray*' || envName === 'split';
    const colAligns = arrayColSpec?.colAligns || [];
    const trs = rows.map((cells) =>
      m(
        'mtr',
        null,
        ...cells.map((cell, colIdx) => {
          const tdAttrs = isCases
            ? { columnalign: 'left' }
            : isAlign
              ? { columnalign: colIdx % 2 === 0 ? 'right' : 'left' }
              : colAligns[colIdx]
                ? { columnalign: colAligns[colIdx] }
                : null;
          return m('mtd', tdAttrs, cell);
        })
      )
    );
    const tableAttrs = {};
    if (envName === 'smallmatrix') tableAttrs.class = 'rc-math-small';
    if (colAligns.length > 0) tableAttrs.columnalign = colAligns.join(' ');
    if (arrayColSpec?.colLines?.some((lineKind) => lineKind !== 'none')) {
      tableAttrs.columnlines = arrayColSpec.colLines.join(' ');
    }
    if (rows.length > 1 && hlineBoundaries.size > 0) {
      const rowLines = [];
      let hasRowLine = false;
      for (let r = 0; r < rows.length - 1; r += 1) {
        const kind = hlineBoundaries.get(r) || 'none';
        if (kind !== 'none') hasRowLine = true;
        rowLines.push(kind);
      }
      if (hasRowLine) tableAttrs.rowlines = rowLines.join(' ');
    }
    const tbl = m('mtable', Object.keys(tableAttrs).length > 0 ? tableAttrs : null, ...trs);
    const delims = ENV_DELIMS[envName];
    if (!delims) return tbl;
    const parts = [];
    if (delims[0]) parts.push(m('mo', { stretchy: 'true' }, delims[0]));
    parts.push(tbl);
    if (delims[1]) parts.push(m('mo', { stretchy: 'true' }, delims[1]));
    return m('mrow', null, ...parts);
  }

  function renderTextCommand(txt, depth, txtAttrs = null) {
    const padEdges = (s, padStart, padEnd) => {
      let out = s;
      if (padStart) out = out.replace(/^ +/, (sp) => '\u00a0'.repeat(sp.length));
      if (padEnd) out = out.replace(/ +$/, (sp) => '\u00a0'.repeat(sp.length));
      return out;
    };
    if (!txt.includes('$')) {
      return m('mtext', txtAttrs, padEdges(txt.replace(/\\([%&_$#{}])/g, '$1'), true, true));
    }
    if (depth >= MAX_DEPTH) throw new Error('depth_limit');
    const parts = [];
    let plain = '';
    const flushPlain = (isEnd = false) => {
      if (plain) {
        parts.push(m('mtext', txtAttrs, padEdges(plain, parts.length === 0, isEnd)));
        plain = '';
      }
    };
    let i = 0;
    while (i < txt.length) {
      if (txt[i] === '\\' && i + 1 < txt.length && /[%&_$#{}]/.test(txt[i + 1])) {
        plain += txt[i + 1];
        i += 2;
        continue;
      }
      if (txt[i] === '$') {
        let closeIdx = -1;
        let braceDepth = 0;
        for (let j = i + 1; j < txt.length; j += 1) {
          if (txt[j] === '\\' && j + 1 < txt.length) {
            j += 1;
            continue;
          }
          if (txt[j] === '{') braceDepth += 1;
          else if (txt[j] === '}' && braceDepth > 0) braceDepth -= 1;
          else if (txt[j] === '$' && braceDepth === 0) {
            closeIdx = j;
            break;
          }
        }
        if (closeIdx > i + 1) {
          flushPlain(false);
          const innerSrc = txt.slice(i + 1, closeIdx);
          if (innerSrc.trim()) {
            const subNodes = createParser(innerSrc, tokenizeLatex(innerSrc)).parseRoot(depth + 1);
            parts.push(...subNodes);
          }
          i = closeIdx + 1;
          continue;
        }
      }
      plain += txt[i];
      i += 1;
    }
    flushPlain(true);
    if (parts.length === 0) return m('mtext', txtAttrs, '');
    return parts.length === 1 ? parts[0] : m('mrow', null, ...parts);
  }

  function parseCoreAtom(depth, font = null) {
    if (depth >= MAX_DEPTH) throw new Error('depth_limit');
    const tok = peek();
    if (!tok) return null;

    if (tok.t === '{') {
      next();
      const inner = parseSeq('}', depth + 1, font);
      if (peek()?.t === '}') next();
      return wrapRow(inner);
    }
    if (tok.t === 'num') {
      next();
      return m('mn', null, applyMathFont(tok.v, font));
    }
    if (tok.t === 'id') {
      next();
      const attrs = font === 'rm' ? { mathvariant: 'normal' } : null;
      return m('mi', attrs, applyMathFont(tok.v, font));
    }
    if (tok.t === 'op' || tok.t === '[' || tok.t === ']') {
      next();
      const ch = tok.v === '-' ? '−' : tok.v;
      return m('mo', null, ch);
    }
    if (tok.t === "'" || tok.t === '&' || tok.t === '}' || tok.t === '^' || tok.t === '_') {
      return null;
    }

    if (tok.t === 'cmd') {
      next();
      const cmd = tok.v;

      if (cmd in SPACING_CMD) {
        const sp = SPACING_CMD[cmd];
        return sp ? m('mspace', { width: cmd === 'qquad' ? '2em' : cmd === 'quad' ? '1em' : '0.22em' }) : m('mrow');
      }

      if (cmd === 'displaystyle' || cmd === 'textstyle' || cmd === 'scriptstyle' || cmd === 'scriptscriptstyle' || cmd === 'limits' || cmd === 'nolimits') {
        return { __meta: cmd };
      }

      if (cmd === 'color') {
        const c = readRawBraceGroup().trim();
        if (SAFE_COLOR_RE.test(c)) return { __color: c };
        return m('mrow');
      }
      if (cmd === 'textcolor') {
        const c = readRawBraceGroup().trim();
        const body = parseArgNode(depth + 1, font);
        return SAFE_COLOR_RE.test(c) ? m('mrow', { mathcolor: c }, body) : body;
      }

      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
        const num = parseArgNode(depth + 1, font);
        const den = parseArgNode(depth + 1, font);
        const frac = m('mfrac', null, num, den);
        return cmd === 'dfrac' ? m('mstyle', { displaystyle: 'true' }, frac) : frac;
      }

      if (cmd === 'binom' || cmd === 'dbinom' || cmd === 'tbinom') {
        const top = parseArgNode(depth + 1, font);
        const bot = parseArgNode(depth + 1, font);
        return m('mrow', null, m('mo', { stretchy: 'true' }, '('), m('mfrac', { linethickness: '0' }, top, bot), m('mo', { stretchy: 'true' }, ')'));
      }

      if (cmd === 'sqrt') {
        let rootIdx = null;
        if (peek()?.t === '[') {
          next();
          const idxNodes = parseSeq(']', depth + 1, font);
          if (peek()?.t === ']') next();
          rootIdx = wrapRow(idxNodes);
        }
        const body = parseArgNode(depth + 1, font);
        return rootIdx ? m('mroot', null, body, rootIdx) : m('msqrt', null, body);
      }

      if (cmd === 'left') {
        const openTok = next();
        const inner = parseSeq('__right__', depth + 1, font);
        let closeTok = null;
        if (peek()?.t === 'cmd' && peek()?.v === 'right') {
          next();
          closeTok = next();
        }
        const openCh = resolveDelimText(openTok);
        const closeCh = resolveDelimText(closeTok);
        const children = [];
        if (openCh) children.push(m('mo', { stretchy: 'true' }, openCh));
        children.push(...inner);
        if (closeCh) children.push(m('mo', { stretchy: 'true' }, closeCh));
        return m('mrow', null, ...children);
      }

      const sizeDelim = resolveSizeDelim(cmd);
      if (sizeDelim) {
        const dTok = next();
        return buildAtomFromDelimToken(dTok, { stretchy: 'false', minsize: sizeDelim, maxsize: sizeDelim });
      }

      if (cmd === 'begin') {
        const envName = readRawBraceGroup().trim();
        return parseEnv(envName, depth + 1);
      }

      if (TABLE_RULE_CMDS.has(cmd)) {
        if (cmd === 'cline' && peek()?.t === '{') readRawBraceGroup();
        return { __meta: cmd };
      }

      if (cmd === 'text' || cmd === 'textrm' || cmd === 'textbf' || cmd === 'textit' || cmd === 'texttt' || cmd === 'mbox' || cmd === 'hbox') {
        const txt = readRawBraceGroup();
        const txtAttrs =
          cmd === 'textbf'
            ? { mathvariant: 'bold' }
            : cmd === 'textit'
              ? { mathvariant: 'italic' }
              : cmd === 'texttt'
                ? { mathvariant: 'monospace' }
                : null;
        return renderTextCommand(txt, depth + 1, txtAttrs);
      }

      if (cmd === 'operatorname') {
        const name = readRawBraceGroup().trim();
        return m('mi', { mathvariant: 'normal' }, name);
      }

      if (cmd in FONT_CMDS) {
        const nextFont = FONT_CMDS[cmd];
        return wrapRow(parseArgNodes(depth + 1, nextFont));
      }

      if (cmd === 'pmod') {
        const arg = parseArgNode(depth + 1, font);
        return m('mrow', null, m('mspace', { width: '0.4em' }), m('mo', null, '('), m('mi', { mathvariant: 'normal' }, 'mod'), m('mspace', { width: '0.25em' }), arg, m('mo', null, ')'));
      }

      if (cmd === 'underset' || cmd === 'overset' || cmd === 'stackrel') {
        const first = parseArgNode(depth + 1, font);
        const base = parseArgNode(depth + 1, font);
        return cmd === 'underset' ? m('munder', null, base, first) : m('mover', null, base, first);
      }

      if (cmd === 'boxed') {
        return m('mrow', { class: 'rc-math-boxed' }, parseArgNode(depth + 1, font));
      }

      if (cmd === 'cancel' || cmd === 'bcancel' || cmd === 'xcancel') {
        return m('mrow', { class: 'rc-math-cancel' }, parseArgNode(depth + 1, font));
      }

      if (cmd === 'phantom' || cmd === 'hphantom' || cmd === 'vphantom') {
        return m('mphantom', null, parseArgNode(depth + 1, font));
      }

      if (cmd === 'not') {
        const nextTok = peek();
        if (nextTok?.t === 'cmd' && nextTok.v === 'in') {
          next();
          return m('mo', null, '∉');
        }
        if (nextTok?.t === 'op' && nextTok.v === '=') {
          next();
          return m('mo', null, '≠');
        }
        if (nextTok?.t === 'cmd' && nextTok.v === 'equiv') {
          next();
          return m('mo', null, '≢');
        }
        if (nextTok?.t === 'cmd' && nextTok.v === 'subset') {
          next();
          return m('mo', null, '⊄');
        }
        return m('mo', null, '̸');
      }

      if (cmd in ACCENTS) {
        const [ch, over, stretch] = ACCENTS[cmd];
        const body = parseArgNode(depth + 1, font);
        const accMo = m('mo', stretch ? { stretchy: 'true' } : { accent: 'true' }, ch);
        return over ? m('mover', { accent: 'true' }, body, accMo) : m('munder', null, body, accMo);
      }

      if (LIMIT_OPS.has(cmd)) {
        const node = NAMED_FUNCS.has(cmd)
          ? m('mi', { mathvariant: 'normal' }, cmd)
          : m('mo', { movablelimits: 'true' }, SYMBOLS[cmd] || cmd);
        node.__limitOp = true;
        return node;
      }

      if (BIG_NON_LIMIT_OPS.has(cmd)) {
        const node = m('mo', null, SYMBOLS[cmd] || cmd);
        node.__bigOp = true;
        return node;
      }

      if (NAMED_FUNCS.has(cmd)) {
        return m('mi', { mathvariant: 'normal' }, cmd);
      }

      if (cmd in SYMBOLS) {
        const sym = SYMBOLS[cmd];
        const isGreek = /^[α-ωϵϑϰϖϱςϕΓΔΘΛΞΠΣΥΦΨΩ]$/.test(sym);
        return isGreek ? m('mi', null, sym) : m('mo', null, sym);
      }

      return m('mi', { mathvariant: 'normal' }, cmd);
    }

    return null;
  }

  function parseAtom(depth, font = null) {
    let base = parseCoreAtom(depth, font);
    if (!base) return null;
    if (base.__meta || base.__color) return base;

    let forceLimits = null;
    let primeCount = 0;
    let sub = null;
    let sup = null;

    while (pos < tokens.length) {
      const tok = peek();
      if (!tok) break;
      if (tok.t === 'cmd' && tok.v === 'limits') {
        next();
        forceLimits = true;
        continue;
      }
      if (tok.t === 'cmd' && tok.v === 'nolimits') {
        next();
        forceLimits = false;
        continue;
      }
      if (tok.t === "'") {
        next();
        primeCount += 1;
        continue;
      }
      if (tok.t === '_' && sub === null) {
        next();
        sub = parseArgNode(depth + 1, font);
        continue;
      }
      if (tok.t === '^' && sup === null) {
        next();
        sup = parseArgNode(depth + 1, font);
        continue;
      }
      break;
    }

    if (primeCount > 0) {
      const primeStr = primeCount === 1 ? '′' : primeCount === 2 ? '″' : primeCount === 3 ? '‴' : '′'.repeat(primeCount);
      const primeNode = m('mo', null, primeStr);
      sup = sup ? m('mrow', null, primeNode, sup) : primeNode;
    }

    if (sub === null && sup === null) return base;

    const useUnderOver =
      forceLimits === true || (forceLimits !== false && Boolean(base.__limitOp));
    if (useUnderOver) {
      if (sub && sup) return m('munderover', null, base, sub, sup);
      if (sub) return m('munder', null, base, sub);
      return m('mover', null, base, sup);
    }
    if (sub && sup) return m('msubsup', null, base, sub, sup);
    if (sub) return m('msub', null, base, sub);
    return m('msup', null, base, sup);
  }

  function parseSeq(stopToken, depth = 0, font = null) {
    if (depth >= MAX_DEPTH) throw new Error('depth_limit');
    const items = [];
    let infixCmd = null;
    let infixLeft = null;
    let groupColor = null;

    while (pos < tokens.length) {
      const tok = peek();
      if (!tok) break;
      if (stopToken === '__right__' && tok.t === 'cmd' && tok.v === 'right') break;
      if (tok.t === stopToken) break;
      if (tok.t === '}') break;
      if (tok.t === 'cmd' && (tok.v === 'over' || tok.v === 'choose') && !infixCmd) {
        next();
        infixCmd = tok.v;
        infixLeft = items.splice(0, items.length);
        continue;
      }

      const atom = parseAtom(depth + 1, font);
      if (!atom) {
        next();
        continue;
      }
      if (atom.__color) {
        groupColor = atom.__color;
        continue;
      }
      if (atom.__meta) continue;
      items.push(atom);
    }

    let result = items;
    if (infixCmd) {
      const num = wrapRow(infixLeft);
      const den = wrapRow(items);
      if (infixCmd === 'choose') {
        result = [m('mrow', null, m('mo', { stretchy: 'true' }, '('), m('mfrac', { linethickness: '0' }, num, den), m('mo', { stretchy: 'true' }, ')'))];
      } else {
        result = [m('mfrac', null, num, den)];
      }
    }

    if (groupColor) {
      return [m('mrow', { mathcolor: groupColor }, ...result)];
    }
    return result;
  }

  return {
    parseRoot: (depth = 0) => parseSeq(null, depth, null),
  };
}

export function renderLatexToMathDom(latex, { display = false } = {}) {
  const raw = String(latex ?? '').trim();
  const wrapperTag = display ? 'div' : 'span';
  const wrapperClass = display ? 'rc-md-math-block' : 'rc-md-math-inline';
  const wrapper = document.createElement(wrapperTag);
  wrapper.className = wrapperClass;
  if (raw) wrapper.setAttribute('data-latex', raw);

  if (!raw) {
    const emptyCode = document.createElement('code');
    emptyCode.className = 'rc-md-math-raw';
    emptyCode.textContent = raw;
    wrapper.appendChild(emptyCode);
    return wrapper;
  }

  try {
    const tokens = tokenizeLatex(raw);
    const parser = createParser(raw, tokens);
    const nodes = parser.parseRoot(0);
    const mathEl = m('math', { xmlns: MATH_NS, display: display ? 'block' : 'inline' }, ...nodes);
    wrapper.appendChild(mathEl);
    return wrapper;
  } catch {
    const fallback = document.createElement('code');
    fallback.className = 'rc-md-math-raw';
    fallback.textContent = raw;
    wrapper.appendChild(fallback);
    return wrapper;
  }
}
