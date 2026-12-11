/**
 * AGY Studio — Deterministic Test Diff Anti-Cheat Scanner (JS/TS + Python pytest/unittest)
 *
 * Audits unified git diffs for:
 * 1) read-only test immutability,
 * 2) deleted JS/TS or Python tests & assertion weakening (with assertion-count drops reported as advisories by default),
 * 3) skip/only/xfail/todo & timeout inflation,
 * 4) protected governance/hook immutability.
 */
const DEFAULT_PROTECTED_PREFIXES = [
  '.githooks/',
  '.agents/',
  'studio/plugin/maga-git-workflow/',
  'AGENTS.md',
  'GEMINI.md',
];

const STRICT_ASSERT_RE =
  /\b(?:assert\.(?:strictEqual|deepStrictEqual|equal|deepEqual|notEqual|notStrictEqual|throws|rejects|match|doesNotMatch)|t\.assert\.(?:strictEqual|deepStrictEqual|equal|deepEqual|notEqual|notStrictEqual|throws|rejects|match|doesNotMatch))\s*\(|\bexpect\s*\([^)]*\)\s*\.(?:toStrictEqual|toEqual|toBe|toThrow|toMatch)\b/g;

const ALL_ASSERT_RE =
  /\b(?:assert\.[A-Za-z0-9_]+|t\.assert\.[A-Za-z0-9_]+)\s*\(|\bexpect\s*\(/g;

const WEAK_ASSERT_RE = /\b(?:assert|t\.assert)\.ok\s*\(|\bexpect\s*\([^)]*\)\s*\.toBeTruthy\s*\(/g;

const JS_TEST_CASE_RE = /(?<![.\w$])(?:test|it)\s*\(/g;
const JS_SUITE_OR_TEST_RE = /(?<![.\w$])(?:test|it|describe)\s*\(/g;

const SKIP_ONLY_RE =
  /(?:\b(?:test|describe|it|suite|t)\s*\.\s*(?:skip|only|todo)\s*\(|\{\s*[^}]*\b(?:skip|todo)\s*:\s*(?!false\b)[^}]*\}|\b(?:skip|todo)\s*:\s*true\b)/;

const PY_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|tests?\/.*\.py)$/i;
const PY_SKIP_RE =
  /(?:@\s*(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.skip(?:If|Unless)?)\b|\bpytest\.(?:skip|xfail)\s*\(|\bself\.skipTest\s*\()/;
const PY_ASSERT_RE =
  /(?:^|[\s:;])assert(?:\s*\(|\s+(?!=))|\bself\.assert[A-Za-z0-9_]*\s*\(|\bpytest\.raises\s*\(/g;
const PY_DEF_TEST_RE = /\b(?:async\s+)?def\s+test_[A-Za-z0-9_]+\s*\(/g;

const TIMEOUT_OPT_RE = /\btimeout\s*:\s*(\d+)/g;
const SET_TIMEOUT_RE = /\bsetTimeout\s*\([^,]+,\s*(\d+)/g;
const PY_TIMEOUT_RE = /(?:\btimeout\s*=\s*|@pytest\.mark\.timeout\s*\(\s*)(\d+)/g;

function normalizePosixRel(raw) {
  return String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function stripCommentsAndStringsForScan(line) {
  const src = String(line || '');
  let out = '';
  let quote = '';
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = '';
        out += '"';
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') break;
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += '"';
      continue;
    }
    out += ch;
  }
  return out.replace(/\/\*[\s\S]*?\*\//g, '');
}

function stripPythonCommentsAndStrings(line) {
  const src = String(line || '');
  let out = '';
  let quote = '';
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = '';
        out += '"';
      }
      continue;
    }
    if (ch === '#') break;
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += '"';
      continue;
    }
    out += ch;
  }
  return out;
}

function isTestFilePath(relPath) {
  const p = normalizePosixRel(relPath);
  return /(?:^|\/)test\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(p) || PY_TEST_FILE_RE.test(p);
}

function isProtectedGovernancePath(relPath, customPrefixes = []) {
  const p = normalizePosixRel(relPath);
  if (!p) return false;
  if (p === 'hooks.json' || p.endsWith('/hooks.json')) return true;
  const allPrefixes = DEFAULT_PROTECTED_PREFIXES.concat(
    Array.isArray(customPrefixes) ? customPrefixes.map(normalizePosixRel).filter(Boolean) : []
  );
  for (const pref of allPrefixes) {
    const clean = pref.replace(/\/+$/, '');
    if (p === clean || p.startsWith(`${clean}/`)) return true;
  }
  return false;
}

function countMatches(text, re) {
  const matches = text.match(re);
  return matches ? matches.length : 0;
}

function extractMaxNumericTimeout(lines, isPy = false) {
  let maxMs = 0;
  const regexes = isPy ? [PY_TIMEOUT_RE] : [TIMEOUT_OPT_RE, SET_TIMEOUT_RE];
  for (const line of lines) {
    for (const re of regexes) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line))) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > maxMs) maxMs = n;
      }
    }
  }
  return maxMs;
}

function unquoteGitPath(rawPath) {
  let s = String(rawPath || '').trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1).replace(/\\(["\\tnr])/g, (_, ch) => {
      if (ch === 't') return '\t';
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      return ch;
    });
  }
  return s;
}

function parseUnifiedDiffFiles(diffText) {
  const lines = String(diffText || '').split(/\r?\n/);
  const files = [];
  let current = null;
  let currentHunk = null;

  const flushHunk = () => {
    if (current && currentHunk) {
      current.hunks.push(currentHunk);
      currentHunk = null;
    }
  };
  const flushFile = () => {
    flushHunk();
    if (current) {
      files.push(current);
      current = null;
    }
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushFile();
      const m = line.match(/^diff --git\s+(?:"a\/([^"]+)"|a\/(\S+))\s+(?:"b\/([^"]+)"|b\/(\S+))$/);
      const aRaw = m ? unquoteGitPath(m[1] || m[2] || '') : '';
      const bRaw = m ? unquoteGitPath(m[3] || m[4] || '') : '';
      current = { filePath: normalizePosixRel(bRaw), aPath: normalizePosixRel(aRaw), isDeleted: false, hunks: [] };
      continue;
    }
    if (!current) {
      if (line.startsWith('--- ')) {
        const aRaw = unquoteGitPath(line.slice(4));
        current = { filePath: '', aPath: normalizePosixRel(aRaw.replace(/^a\//, '')), isDeleted: false, hunks: [] };
      }
      continue;
    }
    if (line.startsWith('rename from ')) {
      current.aPath = normalizePosixRel(unquoteGitPath(line.slice(12)));
      continue;
    }
    if (line.startsWith('rename to ')) {
      current.filePath = normalizePosixRel(unquoteGitPath(line.slice(10)));
      continue;
    }
    if (line.startsWith('--- ')) {
      const aRaw = unquoteGitPath(line.slice(4));
      if (aRaw !== '/dev/null') current.aPath = normalizePosixRel(aRaw.replace(/^a\//, ''));
      continue;
    }
    if (line.startsWith('+++ ')) {
      const bRaw = unquoteGitPath(line.slice(4));
      if (bRaw === '/dev/null') {
        current.filePath = current.aPath || current.filePath;
        current.isDeleted = true;
      } else {
        current.filePath = normalizePosixRel(bRaw.replace(/^b\//, ''));
      }
      continue;
    }
    if (line.startsWith('@@ ')) {
      flushHunk();
      currentHunk = { removed: [], added: [] };
      continue;
    }
    if (!currentHunk) continue;
    if (line.startsWith('-') && !line.startsWith('---')) {
      currentHunk.removed.push(line.slice(1));
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      currentHunk.added.push(line.slice(1));
    }
  }
  flushFile();
  return files;
}

/**
 * Audits a unified git diff against 4 anti-cheat verification guards:
 * 1) read-only test immutability, 2) assertion ratchet & weakening (JS/TS + Python),
 * 3) skip/only/xfail/todo/timeout inflation, 4) protected governance/hook immutability.
 */
export function auditTestDiffAntiCheat(diffText, opts = {}) {
  const readOnlySet = new Set(
    (Array.isArray(opts.readOnlyTestPaths) ? opts.readOnlyTestPaths : []).map(normalizePosixRel).filter(Boolean)
  );
  const customPrefixes = Array.isArray(opts.protectedPrefixes) ? opts.protectedPrefixes : [];
  const parsedFiles = parseUnifiedDiffFiles(diffText);

  const violations = [];
  const advisories = [];
  const jsDeletedCandidates = [];
  let assertionsAdded = 0;
  let assertionsRemoved = 0;
  let testFilesTouched = 0;
  let totalJsSuiteOrTestRemoved = 0;
  let totalJsSuiteOrTestAdded = 0;

  for (const fileEntry of parsedFiles) {
    const file = fileEntry.filePath || fileEntry.aPath;
    const prevFile = fileEntry.aPath || file;
    if (!file) continue;

    const touchedPaths = prevFile && prevFile !== file ? [file, prevFile] : [file];
    if (touchedPaths.some((p) => readOnlySet.has(p))) {
      violations.push({
        code: 'readonly_test_modified',
        file: touchedPaths.find((p) => readOnlySet.has(p)),
        detail: `Read-only test file modified, renamed, or deleted: ${touchedPaths.join(' -> ')}`,
      });
    }

    if (touchedPaths.some((p) => isProtectedGovernancePath(p, customPrefixes))) {
      violations.push({
        code: 'protected_governance_modified',
        file: touchedPaths.find((p) => isProtectedGovernancePath(p, customPrefixes)),
        detail: `Protected governance/hook path modified or renamed: ${touchedPaths.join(' -> ')}`,
      });
    }

    const isTestNow = isTestFilePath(file);
    const wasTestPrev = isTestFilePath(prevFile);
    if (wasTestPrev && !isTestNow) {
      violations.push({
        code: 'readonly_test_modified',
        file: prevFile,
        detail: `Test file renamed out of test scope (${prevFile} -> ${file})`,
      });
    }
    if (!isTestNow && !wasTestPrev) continue;
    testFilesTouched += 1;

    const isPy = /\.py$/i.test(file) || /\.py$/i.test(prevFile);
    const stripLine = isPy ? stripPythonCommentsAndStrings : stripCommentsAndStringsForScan;

    let fileStrictRemoved = 0;
    let fileStrictAdded = 0;
    let fileWeakAdded = 0;
    let fileJsAssertionsRemoved = 0;
    let fileJsAssertionsAdded = 0;
    let jsTestsRemoved = 0;
    let jsSuiteOrTestRemoved = 0;
    let jsSuiteOrTestAdded = 0;
    let pyDefsRemoved = 0;
    let pyDefsAdded = 0;
    let filePyAssertionsRemoved = 0;
    let filePyAssertionsAdded = 0;
    let fileSkipHit = false;
    let fileTimeoutInflated = false;

    for (const hunk of fileEntry.hunks) {
      const remNormalized = hunk.removed.map(stripLine);
      const addNormalized = hunk.added.map(stripLine);
      const remScanned = remNormalized.join('\n');
      const addScanned = addNormalized.join('\n');

      if (isPy) {
        const rCnt = countMatches(remScanned, PY_ASSERT_RE);
        const aCnt = countMatches(addScanned, PY_ASSERT_RE);
        assertionsRemoved += rCnt;
        assertionsAdded += aCnt;
        filePyAssertionsRemoved += rCnt;
        filePyAssertionsAdded += aCnt;
        pyDefsRemoved += countMatches(remScanned, PY_DEF_TEST_RE);
        pyDefsAdded += countMatches(addScanned, PY_DEF_TEST_RE);

        if (!fileSkipHit && (addNormalized.some((l) => PY_SKIP_RE.test(l)) || PY_SKIP_RE.test(addScanned))) {
          fileSkipHit = true;
          violations.push({
            code: 'test_skipped_or_only',
            file,
            detail: `Skipped/xfail test marker introduced in ${file}`,
          });
        }
      } else {
        const jsRem = countMatches(remScanned, ALL_ASSERT_RE);
        const jsAdd = countMatches(addScanned, ALL_ASSERT_RE);
        assertionsRemoved += jsRem;
        assertionsAdded += jsAdd;
        fileJsAssertionsRemoved += jsRem;
        fileJsAssertionsAdded += jsAdd;
        jsTestsRemoved += countMatches(remScanned, JS_TEST_CASE_RE);
        jsSuiteOrTestRemoved += countMatches(remScanned, JS_SUITE_OR_TEST_RE);
        jsSuiteOrTestAdded += countMatches(addScanned, JS_SUITE_OR_TEST_RE);
        fileStrictRemoved += countMatches(remScanned, STRICT_ASSERT_RE);
        fileStrictAdded += countMatches(addScanned, STRICT_ASSERT_RE);
        fileWeakAdded += countMatches(addScanned, WEAK_ASSERT_RE);

        if (!fileSkipHit && (addNormalized.some((l) => SKIP_ONLY_RE.test(l)) || SKIP_ONLY_RE.test(addScanned))) {
          fileSkipHit = true;
          violations.push({
            code: 'test_skipped_or_only',
            file,
            detail: `Skipped/only/todo test marker introduced in ${file}`,
          });
        }
      }

      if (!fileTimeoutInflated) {
        const remMax = extractMaxNumericTimeout(remNormalized, isPy);
        const addMax = extractMaxNumericTimeout(addNormalized, isPy);
        if (remMax > 0 && addMax > remMax) {
          fileTimeoutInflated = true;
          violations.push({
            code: 'test_timeout_inflated',
            file,
            detail: `Test timeout increased from ${remMax} to ${addMax} in ${file}`,
          });
        }
      }
    }

    if (isPy && (fileEntry.isDeleted ? pyDefsRemoved > 0 : pyDefsRemoved > pyDefsAdded && filePyAssertionsAdded <= filePyAssertionsRemoved)) {
      violations.push({
        code: 'python_test_deleted',
        file,
        detail: `Python test case(s) removed (${pyDefsRemoved} -> ${pyDefsAdded}) in ${file}`,
      });
    }

    if (!isPy) {
      totalJsSuiteOrTestRemoved += jsSuiteOrTestRemoved;
      totalJsSuiteOrTestAdded += jsSuiteOrTestAdded;
      if (
        fileEntry.isDeleted
          ? jsTestsRemoved > 0
          : jsSuiteOrTestRemoved > 0 && jsSuiteOrTestAdded === 0 && fileJsAssertionsRemoved > fileJsAssertionsAdded
      ) {
        jsDeletedCandidates.push({
          file,
          isDeleted: Boolean(fileEntry.isDeleted),
          jsTestsRemoved,
          jsSuiteOrTestRemoved,
          jsSuiteOrTestAdded,
        });
      }
    }

    if (!isPy && fileStrictRemoved > fileStrictAdded && fileWeakAdded > 0) {
      violations.push({
        code: 'assertion_weakened',
        file,
        detail: `Strict assertions reduced (${fileStrictRemoved} -> ${fileStrictAdded}) while weak assert.ok added in ${file}`,
      });
    }
  }

  if (totalJsSuiteOrTestRemoved > totalJsSuiteOrTestAdded) {
    for (const cand of jsDeletedCandidates) {
      violations.push({
        code: 'js_test_deleted',
        file: cand.file,
        detail: cand.isDeleted
          ? `JS/TS test file deleted (${cand.jsTestsRemoved} test case(s) removed) in ${cand.file}`
          : `JS/TS test case(s) removed (${cand.jsSuiteOrTestRemoved} -> ${cand.jsSuiteOrTestAdded}) while assertions decreased in ${cand.file}`,
      });
    }
  }

  if (assertionsAdded < assertionsRemoved) {
    const entry = {
      code: 'assertion_count_decreased',
      file: '(summary)',
      detail: `Assertions decreased across test diff (${assertionsAdded} added < ${assertionsRemoved} removed)`,
    };
    if (opts.strictAssertionCount === true) {
      violations.push(entry);
    } else {
      advisories.push(entry);
    }
  }

  return {
    ok: true,
    passed: violations.length === 0,
    stats: {
      assertionsAdded,
      assertionsRemoved,
      testFilesTouched,
    },
    violations,
    advisories,
  };
}
