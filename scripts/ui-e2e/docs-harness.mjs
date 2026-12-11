/**
 * Zero-dependency local HTTP harness server for the built VitePress docs site
 * (`docs-site/.vitepress/dist`), mounted under `/agy-studio/` with `cleanUrls: true`.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_DIST_DIR = path.resolve(REPO_ROOT, 'docs-site', '.vitepress', 'dist');
const BASE_PATH = '/agy-studio';

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
});

function getContentType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function statSafe(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

function isWithinDir(targetPath, rootDir) {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Resolves a request pathname mounted under `/agy-studio/` to a safe file inside `distDir`.
 * Supports VitePress `cleanUrls: true` (`foo/bar` -> `foo/bar`, `foo/bar.html`, `foo/bar/index.html`)
 * and rejects path traversal or symlinks escaping `distDir`.
 */
export function resolveDocsRequestPath(pathname, distDir, distReal = '') {
  const raw = String(pathname || '');
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { ok: false, status: 400, error: 'bad_request' };
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return { ok: false, status: 400, error: 'invalid_path' };
  }
  if (decoded === BASE_PATH) {
    return { ok: false, status: 302, redirect: `${BASE_PATH}/` };
  }
  if (!decoded.startsWith(`${BASE_PATH}/`)) {
    return { ok: false, status: 404, error: 'not_found' };
  }

  const rawRel = decoded.slice(BASE_PATH.length + 1);
  const rawSegments = rawRel.split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    return { ok: false, status: 403, error: 'forbidden' };
  }

  const endsWithSlash = rawRel === '' || rawRel.endsWith('/');
  const cleanSegments = rawSegments.filter((seg) => seg !== '' && seg !== '.');
  const distResolved = path.resolve(distDir);
  const effectiveReal = distReal || fs.realpathSync(distResolved);

  let candidates;
  if (cleanSegments.length === 0) {
    candidates = ['index.html'];
  } else if (endsWithSlash) {
    const joined = path.join(...cleanSegments);
    candidates = [path.join(joined, 'index.html'), `${joined}.html`];
  } else {
    const joined = path.join(...cleanSegments);
    candidates = [joined, `${joined}.html`, path.join(joined, 'index.html')];
  }

  for (const relCandidate of candidates) {
    const absPath = path.resolve(distResolved, relCandidate);
    if (!isWithinDir(absPath, distResolved)) {
      return { ok: false, status: 403, error: 'forbidden' };
    }
    const st = statSafe(absPath);
    if (!st || !st.isFile()) continue;

    let realFile;
    try {
      realFile = fs.realpathSync(absPath);
    } catch {
      continue;
    }
    if (!isWithinDir(realFile, effectiveReal)) {
      return { ok: false, status: 403, error: 'forbidden' };
    }
    return {
      ok: true,
      status: 200,
      filePath: realFile,
      size: st.size,
      contentType: getContentType(realFile),
    };
  }

  return { ok: false, status: 404, error: 'not_found' };
}

/**
 * Starts a local `127.0.0.1:0` HTTP server serving `docs-site/.vitepress/dist` under `/agy-studio/`.
 * Returns `{ skipped: true }` when dist is absent and `opts.required` is falsy.
 * @param {{ distDir?: string, required?: boolean }} [opts]
 * @returns {Promise<{ baseUrl: string, distDir: string, skipped: boolean, skipReason?: string, close: () => Promise<void> }>}
 */
export async function startDocsHarnessServer(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const distDir = path.resolve(options.distDir || DEFAULT_DIST_DIR);
  const distStat = statSafe(distDir);
  const indexStat = statSafe(path.join(distDir, 'index.html'));
  const hasDist = Boolean(distStat && distStat.isDirectory() && indexStat && indexStat.isFile());

  if (!hasDist) {
    if (options.required) {
      throw new Error(
        `Docs site dist not found at ${distDir}. Run: npm --prefix docs-site ci && npm --prefix docs-site run build`
      );
    }
    return {
      baseUrl: '',
      distDir,
      skipped: true,
      skipReason: 'docs-site/.vitepress/dist not built',
      close: async () => {},
    };
  }

  const distReal = fs.realpathSync(distDir);

  const server = http.createServer((req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, {
        Allow: 'GET, HEAD',
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('Method Not Allowed');
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Bad Request');
      return;
    }

    const resolved = resolveDocsRequestPath(url.pathname, distDir, distReal);
    if (!resolved.ok) {
      if (resolved.status === 302 && resolved.redirect) {
        res.writeHead(302, {
          Location: `${resolved.redirect}${url.search || ''}`,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      const status = resolved.status || 404;
      const body = status === 403 ? 'Forbidden' : status === 400 ? 'Bad Request' : 'Not Found';
      res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      if (method === 'HEAD') res.end();
      else res.end(body);
      return;
    }

    res.writeHead(200, {
      'Content-Type': resolved.contentType,
      'Content-Length': resolved.size,
      'Cache-Control': 'no-store',
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(resolved.filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end();
    });
    stream.pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}${BASE_PATH}`,
    distDir,
    skipped: false,
    async close() {
      if (typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections();
        } catch {}
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
