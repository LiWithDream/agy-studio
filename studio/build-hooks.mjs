import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { HOOK_CORE_MANIFEST } from './hook-core/manifest.mjs';

const isDirectEntry = () => {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync.native(fileURLToPath(import.meta.url));
    const b = fs.realpathSync.native(path.resolve(process.argv[1]));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
};

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const lf = (text) => text.replace(/\r\n?/g, '\n');

export async function buildHookCore({ check = false } = {}) {
  const stale = [];
  const files = [];
  for (const [plugin, specs] of Object.entries(HOOK_CORE_MANIFEST)) {
    for (const { output, entry } of specs) {
      const relativePath = `studio/plugin/${plugin}/${output}`;
      const destination = path.join(rootDir, relativePath);
      const result = await build({
        absWorkingDir: rootDir,
        stdin: { contents: lf(entry), resolveDir: path.join(rootDir, 'core/shared'), sourcefile: 'hook-core.mjs' },
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: ['node22'],
        minifySyntax: true,
        minifyWhitespace: true,
        minifyIdentifiers: false,
        write: false,
        metafile: true,
      });
      const hash = createHash('sha1').update(lf(entry));
      const inputs = Object.keys(result.metafile.inputs).map((input) => input.split(path.sep).join('/')).filter((input) => input !== 'core/shared/hook-core.mjs').sort();
      for (const input of inputs) {
        hash.update(`\0${input}\0`).update(lf(await readFile(path.join(rootDir, input), 'utf8')));
      }
      const contents = `// @generated from core/shared@${hash.digest('hex')} DO NOT EDIT\n${lf(result.outputFiles[0].text)}`;
      files.push(relativePath);
      let previous;
      try {
        previous = await readFile(destination, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (previous === contents) continue;
      if (check) {
        stale.push(relativePath);
      } else {
        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, contents, 'utf8');
      }
    }
  }
  if (stale.length) throw new Error(`Hook bundles need rebuilding. Run npm run build:hooks.\n${stale.join('\n')}`);
  return files;
}

if (isDirectEntry()) {
  const check = process.argv.includes('--check');
  try {
    const files = await buildHookCore({ check });
    console.log(`${check ? 'Verified' : 'Built'} ${files.length} hook bundles.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
