import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyPorcelainStatus, isDocsOnlyPath } from '../../studio/deploy-meta.mjs';

test('isDocsOnlyPath allows pure docs/media paths and keeps runtime/rule paths guarded', () => {
  for (const p of ['README.md', 'README.zh-CN.md', 'INSTALL.md', 'docs/images/a.webp', 'docs-site/public/media/tour.mp4', '.\\docs\\guide.md']) {
    assert.equal(isDocsOnlyPath(p), true, `expected docs-only: ${p}`);
  }
  for (const p of ['studio/plugin/maga-opus-gate/plugin.json', 'studio/plugin/maga-auto-compact/rules/AGENTS.md', 'desktop/entry.mjs', 'core/daemon.mjs', 'package.json', 'AGENTS.md', '.gitignore']) {
    assert.equal(isDocsOnlyPath(p), false, `expected runtime-guarded: ${p}`);
  }
});

test('classifyPorcelainStatus handles trimmed first line, renames, and mixed dirty trees', () => {
  const docsOnly = classifyPorcelainStatus('M README.md\n?? docs-site/public/media/tour.mp4\n D docs/old.webp');
  assert.deepEqual(docsOnly, { dirty: true, runtimeDirty: false, docsOnlyDirty: true, dirtyCount: 3 });

  const mixed = classifyPorcelainStatus('M docs/a.md\n M studio/plugin/maga-opus-gate/plugin.json');
  assert.deepEqual(mixed, { dirty: true, runtimeDirty: true, docsOnlyDirty: false, dirtyCount: 2 });

  const renameToRuntime = classifyPorcelainStatus('R  docs/foo.md -> studio/bar.mjs');
  assert.deepEqual(renameToRuntime, { dirty: true, runtimeDirty: true, docsOnlyDirty: false, dirtyCount: 2 });

  assert.deepEqual(classifyPorcelainStatus(''), { dirty: false, runtimeDirty: false, docsOnlyDirty: false, dirtyCount: 0 });
});
