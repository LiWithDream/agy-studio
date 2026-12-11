import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PWA_DIR = path.join(REPO, 'remote', 'pwa');

async function withDom(fn) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = dom.window.document;
  try {
    const mdMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'timeline-markdown.mjs')).href);
    const tlMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'timeline-view.mjs')).href);
    const mathMod = await import(pathToFileURL(path.join(PWA_DIR, 'src', 'math-render.mjs')).href);
    await fn({ dom, mdMod, tlMod, mathMod });
  } finally {
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  }
}

test('MathML inline $...$ and \\(...\\) render fractions, roots, scripts, Greek, arrows, and blackboard bold', async () => {
  await withDom(({ tlMod }) => {
    const node = tlMod.renderSafeMarkdown(
      '质量 $E = mc^2$，求根 $\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$，立方根 \\(\\sqrt[3]{x_i} \\to \\mathbb{R}\\)，和式 $\\sum_{i=1}^{n} \\alpha_i$。'
    );
    const maths = node.querySelectorAll('span.rc-md-math-inline > math[display="inline"]');
    assert.equal(maths.length, 4, 'expected 4 inline <math> formulas');
    assert.ok(maths[0].querySelector('msup'), 'mc^2 must produce <msup>');
    assert.ok(maths[1].querySelector('mfrac'), '\\frac must produce <mfrac>');
    assert.ok(maths[1].querySelector('msqrt'), '\\sqrt must produce <msqrt>');
    assert.ok(maths[2].querySelector('mroot'), '\\sqrt[3] must produce <mroot>');
    assert.ok(maths[2].querySelector('msub'), 'x_i must produce <msub>');
    assert.ok(maths[2].textContent.includes('→'), '\\to must map to →');
    assert.ok(maths[2].textContent.includes('ℝ'), '\\mathbb{R} must map to ℝ');
    assert.ok(maths[3].querySelector('munderover'), '\\sum_{i=1}^{n} must produce <munderover>');
    assert.ok(maths[3].textContent.includes('α'), '\\alpha must map to α');
  });
});

test('MathML block $$...$$, \\[...\\], and matrix/cases/aligned environments render display math', async () => {
  await withDom(({ mdMod }) => {
    const md = [
      '$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$',
      '',
      '$$',
      'f(x) = \\begin{cases}',
      '  x^2, & x \\ge 0 \\\\',
      '  -x, & x < 0',
      '\\end{cases}',
      '$$',
      '',
      '\\[',
      'A = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}',
      '\\]',
      '',
      '\\begin{aligned}',
      'y &= ax + b \\\\',
      'z &= cx + d',
      '\\end{aligned}',
    ].join('\n');

    const node = mdMod.renderSafeMarkdown(md);
    const blocks = node.querySelectorAll('div.rc-md-math-block > math[display="block"]');
    assert.equal(blocks.length, 4, 'expected 4 display <math> blocks');
    assert.ok(blocks[0].querySelector('msubsup'), '\\int_0^\\infty must produce <msubsup>');
    assert.ok(blocks[1].querySelector('mtable'), 'cases must produce <mtable>');
    assert.equal(blocks[1].querySelectorAll('mtr').length, 2, 'cases must have 2 rows');
    assert.equal(blocks[1].querySelectorAll('mtd').length, 4, 'cases must have 4 cells');
    assert.ok(blocks[2].querySelector('mtable'), 'bmatrix must produce <mtable>');
    assert.ok(blocks[2].textContent.includes('[') && blocks[2].textContent.includes(']'));
    assert.ok(blocks[3].querySelector('mtable'), 'aligned must produce <mtable>');
  });
});

test('Currency, escaped \\$, inline code, and fenced code blocks never trigger math rendering', async () => {
  await withDom(({ mdMod }) => {
    const md = [
      'The budget is $100 and $200, or $100-$200, or \\$100 total.',
      'Code `$x^2$` and `$$E=mc^2$$` stay literal.',
      '```tex',
      '$$\\frac{1}{2}$$',
      '```',
    ].join('\n');
    const node = mdMod.renderSafeMarkdown(md);
    assert.equal(node.querySelectorAll('math').length, 0, 'must not render <math> for currency/escaped/code');
    assert.ok(node.textContent.includes('$100 and $200'));
    assert.ok(node.textContent.includes('$100-$200'));
    assert.ok(node.textContent.includes('$100 total'));
    assert.equal(node.querySelector('code.rc-md-code')?.textContent, '$x^2$');
    assert.equal(node.querySelector('pre.rc-pre')?.textContent, '$$\\frac{1}{2}$$');
  });
});

test('Multiplication asterisks inside math do not turn into <em> tags', async () => {
  await withDom(({ mdMod }) => {
    const node = mdMod.renderSafeMarkdown('Result: $a * b + c * d$ and *normal italic*.');
    assert.equal(node.querySelectorAll('math').length, 1);
    const ems = node.querySelectorAll('em');
    assert.equal(ems.length, 1);
    assert.equal(ems[0].textContent, 'normal italic');
  });
});

test('Formulas inside bold, headings, lists, quotes, and tables (including $|x|$) render cleanly', async () => {
  await withDom(({ mdMod }) => {
    const md = [
      '## 标题 $\\alpha + \\beta$',
      '> 引用 $x^2 + y^2 = r^2$',
      '- 列表项 **$E = mc^2$**',
      '',
      '| 变量 | 表达式 |',
      '| --- | --- |',
      '| 绝对值 | $|x|$ 与 $P(A|B)$ |',
      '| 价格 | $100 |',
    ].join('\n');
    const node = mdMod.renderSafeMarkdown(md);
    assert.ok(node.querySelector('.rc-md-h math'), 'heading must contain <math>');
    assert.ok(node.querySelector('.rc-md-quote math'), 'quote must contain <math>');
    assert.ok(node.querySelector('.rc-md-li strong math'), 'bold inside list must contain <math>');
    const rows = node.querySelectorAll('.rc-md-table tbody tr');
    assert.equal(rows.length, 2, 'table must preserve 2 body rows');
    assert.equal(rows[0].querySelectorAll('td').length, 2, 'pipes inside $|x|$ and $P(A|B)$ must not split table columns');
    assert.equal(rows[0].querySelectorAll('td math').length, 2);
    assert.equal(rows[1].querySelectorAll('td math').length, 0, 'currency cell $100 must stay text');
  });
});

test('Unclosed streaming block math delimiters do not throw or drop text', async () => {
  await withDom(({ mdMod }) => {
    const node = mdMod.renderSafeMarkdown('正在推导：\n$$\n\\frac{a}{b}\n尚未结束');
    assert.ok(node.textContent.includes('正在推导'));
    assert.ok(node.textContent.includes('尚未结束'));
    assert.equal(node.querySelectorAll('math').length, 0);
  });
});

test('XSS and unsafe attribute guards in LaTeX renderer', async () => {
  await withDom(({ mdMod, mathMod }) => {
    const node = mdMod.renderSafeMarkdown('$\\text{<script>alert(1)</script>} + \\color{red;url(x)}{a}$');
    assert.equal(node.querySelector('script'), null, 'Zero-XSS: never emit <script>');
    const mrow = node.querySelector('mrow[mathcolor]');
    assert.equal(mrow, null, 'unsafe CSS color value must be rejected');
    assert.ok(node.textContent.includes('<script>alert(1)</script>'));

    const safeColored = mathMod.renderLatexToMathDom('\\textcolor{#ff5500}{x}', { display: false });
    assert.equal(safeColored.querySelector('mrow')?.getAttribute('mathcolor'), '#ff5500');
  });
});

test('Markdown balanced-paren links, multi-backtick code spans, h5/h6 headings, nested \\text{$...$} math & .rc-math-small CSS', async () => {
  await withDom(({ mdMod, mathMod }) => {
    // 1. Balanced parentheses in Markdown link URLs
    const linkNode = mdMod.renderSafeMarkdown(
      'See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)) and ([Nested](https://example.test/a_(b_(c)))).'
    );
    const links = linkNode.querySelectorAll('a.rc-md-link');
    assert.equal(links.length, 2, 'expected 2 links with balanced parentheses');
    assert.equal(links[0].getAttribute('href'), 'https://en.wikipedia.org/wiki/Foo_(bar)');
    assert.equal(links[0].textContent, 'Wiki');
    assert.equal(links[1].getAttribute('href'), 'https://example.test/a_(b_(c))');
    assert.equal(links[1].textContent, 'Nested');
    assert.ok(linkNode.textContent.includes('(Nested).'), 'surrounding parens stay outside link');

    // 2. Multi-backtick inline code spans (including single outer space trim and table pipes)
    const codeNode = mdMod.renderSafeMarkdown(
      'Use ``code with ` tick`` and `` `padded` `` plus ```a `` b```.\n\n| Col | Code |\n| --- | --- |\n| x | `` a | `b` `` |'
    );
    const codes = Array.from(codeNode.querySelectorAll('code.rc-md-code')).map((c) => c.textContent);
    assert.deepEqual(codes, ['code with ` tick', '`padded`', 'a `` b', 'a | `b`']);
    assert.equal(codeNode.querySelectorAll('.rc-md-table tbody td').length, 2);

    // 3. h5 and h6 headings
    const hdrNode = mdMod.renderSafeMarkdown('##### Fifth Level\n###### Sixth Level');
    const hdrs = hdrNode.querySelectorAll('.rc-md-h');
    assert.equal(hdrs.length, 2);
    assert.equal(hdrs[0].getAttribute('data-level'), '5');
    assert.equal(hdrs[0].textContent, 'Fifth Level');
    assert.equal(hdrs[1].getAttribute('data-level'), '6');
    assert.equal(hdrs[1].textContent, 'Sixth Level');

    // 4. Nested $...$ inline math inside \text{...} (display, inline, escaped \$, XSS safe)
    const nestedDisplay = mathMod.renderLatexToMathDom('\\text{for all $x \\in \\mathbb{R}$ and cost \\$5 with $n^2 > 0$}', { display: true });
    assert.ok(nestedDisplay.querySelector('msup'), 'n^2 inside \\text{$...$} must compile to <msup>');
    assert.ok(nestedDisplay.textContent.includes('for all '));
    assert.ok(nestedDisplay.textContent.includes('∈'));
    assert.ok(nestedDisplay.textContent.includes('ℝ'));
    assert.ok(nestedDisplay.textContent.includes('$5'));

    const nestedInline = mdMod.renderSafeMarkdown('Piecewise $f(x) = 1 \\text{ if $x^2 > 0$}$ done.');
    const inlineMath = nestedInline.querySelector('span.rc-md-math-inline > math');
    assert.ok(inlineMath, 'inline $...$ containing \\text{$...$} must render <math>');
    assert.ok(inlineMath.querySelector('msup'), 'inner $x^2 > 0$ inside \\text must render <msup>');

    const xssNested = mathMod.renderLatexToMathDom('\\text{safe $<script>alert(1)</script>$}', { display: false });
    assert.equal(xssNested.querySelector('script'), null, 'nested \\text math must remain Zero-XSS');

    // 5. smallmatrix emits .rc-math-small and timeline.css defines .rc-math-small (zero inline style:)
    const smallMat = mathMod.renderLatexToMathDom('\\begin{smallmatrix} 1 & 2 \\\\ 3 & 4 \\end{smallmatrix}', { display: false });
    const tbl = smallMat.querySelector('mtable.rc-math-small');
    assert.ok(tbl, 'smallmatrix must emit <mtable class="rc-math-small">');
    assert.equal(tbl.getAttribute('style'), null, 'must never emit inline style attribute');
    const timelineCss = fs.readFileSync(path.join(PWA_DIR, 'src', 'styles', 'timeline.css'), 'utf8');
    assert.match(timelineCss, /\.rc-math-small\s*\{[^}]*font-size\s*:/, 'timeline.css must style .rc-math-small');

    // 6. SIZE_DELIM_BASE must never resolve Object.prototype keys (\constructorl / \toStringr)
    const protoMath = mathMod.renderLatexToMathDom('\\constructorl x + \\toStringr y', { display: false });
    assert.equal(protoMath.querySelector('mo[minsize]'), null, 'prototype-named commands must not match size delimiters');
    assert.ok(protoMath.textContent.includes('constructorl'));
    assert.ok(protoMath.textContent.includes('toStringr'));

    // 7. Unclosed '[' runs must remain O(N) without quadratic rescanning
    const t0 = performance.now();
    const openRun = '['.repeat(16384);
    const bigOpenNode = mdMod.renderSafeMarkdown(openRun);
    const bigClosedNode = mdMod.renderSafeMarkdown(`${openRun}]`);
    const elapsedMs = performance.now() - t0;
    assert.equal(bigOpenNode.textContent.length, 16384);
    assert.equal(bigClosedNode.textContent.length, 16385);
    assert.ok(elapsedMs < 100, `16KB unclosed brackets must parse in <100ms (took ${elapsedMs.toFixed(1)}ms)`);
  });
});

test('Desktop user/custom.css excludes KaTeX and MathML subtrees and contains zero :has()', () => {
  const css = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8');
  assert.equal(css.includes(':has('), false, 'user/custom.css must contain zero :has() rules');

  const proseMatch = css.match(
    /:is\(\[data-testid="planner-response-text"\],\s*\[data-markdown-root\],\s*\.select-text,\s*\.prose,\s*\.markdown,\s*article\)\s*:is\([^)]+\)[^\n{]*\{/
  );
  assert.ok(proseMatch, 'expected AI prose rule in user/custom.css');
  for (const excl of [':not(.katex)', ':not(.katex *)', ':not(.katex-display)', ':not(math)', ':not(math *)']) {
    assert.ok(proseMatch[0].includes(excl), `AI prose rule missing ${excl}`);
  }

  const userMatch = css.match(
    /:is\(\[data-testid="user-input-step"\],\s*\[data-testid="user-message-content"\],\s*\.agy-user-bubble\)\s*:is\([^)]+\)[^\n{]*\{/
  );
  assert.ok(userMatch, 'expected user bubble rule in user/custom.css');
  for (const excl of [':not(.katex)', ':not(.katex *)', ':not(.katex-display)', ':not(math)', ':not(math *)']) {
    assert.ok(userMatch[0].includes(excl), `user bubble rule missing ${excl}`);
  }
});
