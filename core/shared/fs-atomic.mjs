import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function readJsonSafe(filePath, fallback = null, fsImpl = fs) {
  try {
    return filePath ? JSON.parse(fsImpl.readFileSync(filePath, 'utf8')) : fallback;
  } catch {
    return fallback;
  }
}

const RETRY_SLEEP_BUF =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

export function renameWithWinRetry(
  src,
  dst,
  { platform = process.platform, maxAttempts = 6, backoffMs = 20, renameFn = fs.renameSync, sleepFn = null } = {}
) {
  if (platform !== 'win32') {
    renameFn(src, dst);
    return;
  }
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  for (let i = 0; i < attempts; i += 1) {
    try {
      renameFn(src, dst);
      return;
    } catch (err) {
      const code = err?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || i === attempts - 1) throw err;
      const delayMs = Math.min(200, Math.round(backoffMs * Math.pow(1.5, i)));
      if (typeof sleepFn === 'function') {
        sleepFn(delayMs);
      } else if (RETRY_SLEEP_BUF) {
        try {
          Atomics.wait(RETRY_SLEEP_BUF, 0, 0, delayMs);
        } catch {}
      }
    }
  }
}

export function writeAtomicUtf8(filePath, text, { mode } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode, flag: 'wx' });
    renameWithWinRetry(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

export function writeJsonAtomic(filePath, obj, opts) {
  writeAtomicUtf8(filePath, `${JSON.stringify(obj, null, 2)}\n`, opts);
}

function sleepAsync(ms) {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function normalizeWinRetryOpts(opts = {}) {
  const budget = opts?.retryBudget;
  const budgetObj = budget && typeof budget === 'object' ? budget : null;
  const budgetNum = typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : null;
  const rawFactor = Number(opts.backoffFactor ?? budgetObj?.backoffFactor);
  return {
    platform: opts.platform ?? process.platform,
    maxAttempts: Math.max(1, Number(opts.maxAttempts ?? budgetObj?.maxAttempts ?? budgetNum ?? 6) || 1),
    backoffMs: Math.max(0, Number(opts.backoffMs ?? budgetObj?.backoffMs ?? 20) || 0),
    maxDelayMs: Math.max(1, Number(opts.maxDelayMs ?? budgetObj?.maxDelayMs ?? 200) || 200),
    backoffFactor: Number.isFinite(rawFactor) && rawFactor > 0 ? rawFactor : 1.5,
    renameFn: typeof opts.renameFn === 'function' ? opts.renameFn : fs.promises.rename,
    sleepFn: typeof opts.sleepFn === 'function' ? opts.sleepFn : sleepAsync,
  };
}

export async function renameWithWinRetryAsync(src, dest, opts = {}) {
  const { platform, maxAttempts, backoffMs, maxDelayMs, backoffFactor, renameFn, sleepFn } =
    normalizeWinRetryOpts(opts);
  if (platform !== 'win32') {
    await renameFn(src, dest);
    return;
  }
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      await renameFn(src, dest);
      return;
    } catch (err) {
      const code = err?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || i === maxAttempts - 1) throw err;
      const delayMs = Math.min(maxDelayMs, Math.round(backoffMs * Math.pow(backoffFactor, i)));
      await sleepFn(delayMs);
    }
  }
}

async function resolveAtomicWriteTargetAsync(filePath) {
  try {
    const lst = await fs.promises.lstat(filePath);
    if (lst.isSymbolicLink()) {
      try {
        return await fs.promises.realpath(filePath);
      } catch {
        const linkTarget = await fs.promises.readlink(filePath);
        return path.resolve(path.dirname(filePath), linkTarget);
      }
    }
  } catch {}
  return filePath;
}

export async function writeFileAtomicAsync(
  filePath,
  content,
  {
    encoding = 'utf8',
    followSymlink = false,
    preserveMode = false,
    mode,
    retryBudget,
    platform,
    renameFn,
    sleepFn,
  } = {}
) {
  const target = followSymlink ? await resolveAtomicWriteTargetAsync(filePath) : filePath;
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  let effectiveMode = mode;
  let shouldChmod = mode !== undefined;
  if (effectiveMode === undefined && preserveMode) {
    try {
      const st = await fs.promises.stat(target);
      if (st.isFile()) {
        effectiveMode = st.mode & 0o777;
        shouldChmod = true;
      }
    } catch {}
  }
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const writeOpts =
    typeof content === 'string'
      ? { encoding, flag: 'wx', ...(effectiveMode !== undefined ? { mode: effectiveMode } : {}) }
      : { flag: 'wx', ...(effectiveMode !== undefined ? { mode: effectiveMode } : {}) };
  try {
    await fs.promises.writeFile(tmp, content, writeOpts);
    if (shouldChmod && effectiveMode !== undefined) {
      try {
        await fs.promises.chmod(tmp, effectiveMode);
      } catch {}
    }
    await renameWithWinRetryAsync(tmp, target, {
      ...(retryBudget !== undefined ? { retryBudget } : {}),
      ...(platform !== undefined ? { platform } : {}),
      ...(renameFn !== undefined ? { renameFn } : {}),
      ...(sleepFn !== undefined ? { sleepFn } : {}),
    });
  } catch (err) {
    try {
      await fs.promises.rm(tmp, { force: true });
    } catch {}
    throw err;
  }
}

export async function writeJsonAtomicAsync(filePath, obj, opts) {
  return writeFileAtomicAsync(filePath, `${JSON.stringify(obj, null, 2)}\n`, opts);
}
