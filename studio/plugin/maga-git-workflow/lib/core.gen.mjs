// @generated from core/shared@1d2b1efbad5abd2659c04122f519b16e984f8107 DO NOT EDIT
// core/shared/git-paths.mjs
import { execFile } from "node:child_process";
import crypto2 from "node:crypto";
import fs2 from "node:fs";
import os from "node:os";
import path2 from "node:path";

// core/shared/fs-atomic.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
var RETRY_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
function renameWithWinRetry(src, dst, { platform = process.platform, maxAttempts = 6, backoffMs = 20, renameFn = fs.renameSync, sleepFn = null } = {}) {
  if (platform !== "win32") {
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
      const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!retryable || i === attempts - 1) throw err;
      const delayMs = Math.min(200, Math.round(backoffMs * Math.pow(1.5, i)));
      if (typeof sleepFn === "function") {
        sleepFn(delayMs);
      } else if (RETRY_SLEEP_BUF) {
        try {
          Atomics.wait(RETRY_SLEEP_BUF, 0, 0, delayMs);
        } catch {
        }
      }
    }
  }
}
function writeAtomicUtf8(filePath, text, { mode } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode, flag: "wx" });
    renameWithWinRetry(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
    }
    throw err;
  }
}

// core/shared/git-paths.mjs
var WORKTREE_CID_RE = /^[A-Za-z0-9_-]{6,128}$/;
var ALLOWED_WORKTREE_TYPES = /* @__PURE__ */ new Set([
  "feat",
  "fix",
  "perf",
  "refactor",
  "docs",
  "chore",
  "release"
]);
var SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/;
var ACTIVE_CID_TTL_MS = 10 * 60 * 1e3;
var CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
var DEFAULT_PROTECTED_BRANCHES = /* @__PURE__ */ new Set(["main", "master"]);
var LOCAL_GOVERNANCE_ALLOWLIST = Object.freeze([
  "AGENTS.md",
  "GEMINI.md",
  "ENV.md",
  ".agents/skills",
  ".agents/rules"
]);
var LOCAL_GOVERNANCE_MANIFEST_FILE = "maga-wt-governance.json";
var MAX_GOVERNANCE_FILE_BYTES = 512 * 1024;
var realpathNative = fs2.realpathSync.native || fs2.realpathSync;
function getRealPathPreserveCase(p) {
  const resolved = path2.resolve(String(p || ""));
  try {
    return realpathNative(resolved);
  } catch {
    return resolved;
  }
}
function normalizeRealPath(p) {
  const real = getRealPathPreserveCase(p);
  return CASE_INSENSITIVE_FS ? real.toLowerCase() : real;
}
function normalizePolicyKey(p) {
  return gitPathKey(getRealPathPreserveCase(p), process.platform);
}
var LOCK_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
function withFileLock(targetFile, fn, { maxWaitMs = 400, staleMs = 5e3, busyError = "file_locked" } = {}) {
  const lockPath = `${targetFile}.lock`;
  fs2.mkdirSync(path2.dirname(targetFile), { recursive: true });
  let acquired = false;
  let lockError = "";
  const waitBudgetMs = Math.max(0, Number(maxWaitMs) || 0);
  const deadline = Date.now() + waitBudgetMs;
  const maxAttempts = Math.max(40, Math.ceil(waitBudgetMs / 10) + 5);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const fd = fs2.openSync(lockPath, "wx");
      try {
        fs2.writeSync(fd, `${process.pid}:${Date.now()}
`);
      } finally {
        fs2.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        lockError = `${busyError}_error:${err?.code || "unknown"}`;
        break;
      }
      try {
        const st = fs2.statSync(lockPath, { throwIfNoEntry: false });
        if (st && Date.now() - st.mtimeMs > staleMs) {
          fs2.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
      }
      if (Date.now() >= deadline) break;
      if (LOCK_SLEEP_BUF) {
        try {
          Atomics.wait(LOCK_SLEEP_BUF, 0, 0, 10);
        } catch {
        }
      }
    }
  }
  if (!acquired) {
    return {
      ok: false,
      error: lockError || busyError,
      retryable: !lockError
    };
  }
  try {
    return { ok: true, value: fn() };
  } finally {
    try {
      fs2.rmSync(lockPath, { force: true });
    } catch {
    }
  }
}
function sleepLockAsync(ms) {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise((resolve) => setTimeout(resolve, delay));
}
async function readLockOwnerAsync(resolvedLockPath) {
  try {
    const raw = await fs2.promises.readFile(resolvedLockPath, "utf8");
    const trimmed = raw.trim();
    if (!trimmed) return { raw: "", token: "", createdAt: 0, pid: 0 };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        return {
          raw: trimmed,
          token: typeof parsed.token === "string" ? parsed.token : "",
          createdAt: Number(parsed.createdAt) || 0,
          pid: Number(parsed.pid) || 0
        };
      }
    } catch {
    }
    return { raw: trimmed, token: "", createdAt: 0, pid: 0 };
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    return { raw: "", token: "", createdAt: 0, pid: 0, readError: err };
  }
}
async function withEvictGuardAsync(resolvedLockPath, staleMs, fn) {
  const evictPath = `${resolvedLockPath}.evict`;
  const evictToken = crypto2.randomBytes(8).toString("hex");
  const evictPayload = `${JSON.stringify({ pid: process.pid, token: evictToken, createdAt: Date.now() })}
`;
  let acquired = false;
  try {
    const fh = await fs2.promises.open(evictPath, "wx");
    try {
      await fh.writeFile(evictPayload, "utf8");
    } finally {
      await fh.close();
    }
    acquired = true;
  } catch (err) {
    if (err?.code === "EEXIST") {
      try {
        const st = await fs2.promises.stat(evictPath);
        if (Date.now() - st.mtimeMs > Math.max(staleMs, 5e3)) {
          await fs2.promises.unlink(evictPath).catch(() => {
          });
        }
      } catch {
      }
    }
    return false;
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      try {
        const cur = await readLockOwnerAsync(evictPath);
        if (cur && cur.token === evictToken) {
          await fs2.promises.unlink(evictPath).catch(() => {
          });
        }
      } catch {
      }
    }
  }
}
async function tryEvictStaleLockAsync(resolvedLockPath, expectedOwner, staleMs) {
  return withEvictGuardAsync(resolvedLockPath, staleMs, async () => {
    let st;
    try {
      st = await fs2.promises.stat(resolvedLockPath);
    } catch {
      return true;
    }
    const current = await readLockOwnerAsync(resolvedLockPath);
    if (!current) return true;
    if (current.readError) return false;
    if (current.token !== expectedOwner.token || current.raw !== expectedOwner.raw) {
      return false;
    }
    const birthMs = current.createdAt > 0 ? Math.min(st.mtimeMs, current.createdAt) : st.mtimeMs;
    if (Date.now() - birthMs <= staleMs) {
      return false;
    }
    try {
      await fs2.promises.unlink(resolvedLockPath);
      return true;
    } catch (err) {
      return err?.code === "ENOENT";
    }
  });
}
async function releaseOwnedLockAsync(resolvedLockPath, ownerToken, acquiredAtMs, staleMs) {
  const unlinkIfOwned = async () => {
    const current = await readLockOwnerAsync(resolvedLockPath);
    if (!current || current.token !== ownerToken) return false;
    await fs2.promises.unlink(resolvedLockPath).catch(() => {
    });
    return true;
  };
  try {
    if (Date.now() - acquiredAtMs >= Math.max(0, staleMs - 250)) {
      const guarded = await withEvictGuardAsync(resolvedLockPath, staleMs, unlinkIfOwned);
      if (guarded !== false) return;
      await sleepLockAsync(5);
      await withEvictGuardAsync(resolvedLockPath, staleMs, unlinkIfOwned);
      return;
    }
    await unlinkIfOwned();
  } catch {
  }
}
async function withFileLockAsync(lockPath, asyncFn, {
  maxWaitMs = 400,
  staleMs = 5e3,
  busyError = "file_locked",
  backoffMs = 10,
  maxBackoffMs = 50,
  sleepFn = null
} = {}) {
  const rawPath = String(lockPath || "");
  const resolvedLockPath = rawPath.endsWith(".lock") ? rawPath : `${rawPath}.lock`;
  await fs2.promises.mkdir(path2.dirname(resolvedLockPath), { recursive: true });
  const waitAsync = typeof sleepFn === "function" ? sleepFn : sleepLockAsync;
  const waitBudgetMs = Math.max(0, Number(maxWaitMs) || 0);
  const effectiveStaleMs = Math.max(1, Number(staleMs) || 5e3);
  const baseBackoff = Math.max(1, Number(backoffMs) || 10);
  const capBackoff = Math.max(baseBackoff, Number(maxBackoffMs) || 50);
  const deadline = Date.now() + waitBudgetMs;
  const ownerToken = crypto2.randomBytes(12).toString("hex");
  let acquired = false;
  let acquiredAtMs = 0;
  let lockError = "";
  let attempt = 0;
  while (true) {
    const nowAttempt = Date.now();
    const ownerPayload = `${JSON.stringify({ pid: process.pid, token: ownerToken, createdAt: nowAttempt })}
`;
    try {
      const fh = await fs2.promises.open(resolvedLockPath, "wx");
      try {
        await fh.writeFile(ownerPayload, "utf8");
      } catch (writeErr) {
        await fh.close().catch(() => {
        });
        await fs2.promises.unlink(resolvedLockPath).catch(() => {
        });
        throw writeErr;
      }
      await fh.close();
      acquired = true;
      acquiredAtMs = nowAttempt;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        lockError = `${busyError}_error:${err?.code || "unknown"}`;
        break;
      }
      let evicted = false;
      try {
        const st = await fs2.promises.stat(resolvedLockPath);
        const owner = await readLockOwnerAsync(resolvedLockPath);
        if (owner === null) {
          continue;
        }
        if (!owner.readError) {
          const birthMs = owner.createdAt > 0 ? Math.min(st.mtimeMs, owner.createdAt) : st.mtimeMs;
          if (Date.now() - birthMs > effectiveStaleMs) {
            evicted = await tryEvictStaleLockAsync(resolvedLockPath, owner, effectiveStaleMs);
          }
        }
      } catch (statErr) {
        if (statErr?.code === "ENOENT") continue;
      }
      if (evicted) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const delay = Math.min(remaining, Math.min(capBackoff, Math.round(baseBackoff * Math.pow(1.25, Math.min(attempt, 8)))));
      attempt += 1;
      await waitAsync(delay);
    }
  }
  if (!acquired) {
    return {
      ok: false,
      error: lockError || busyError,
      retryable: !lockError
    };
  }
  try {
    return { ok: true, value: await asyncFn() };
  } finally {
    await releaseOwnedLockAsync(resolvedLockPath, ownerToken, acquiredAtMs, effectiveStaleMs);
  }
}
function execGitAsyncWithRaw(absDir, args, timeoutMs = 4e3) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", absDir, ...args],
      {
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          timedOut: Boolean(err?.killed && err?.signal === "SIGTERM"),
          errorCode: err?.code ?? null
        });
      }
    );
  });
}
function execGitWithStatusAsync(absDir, args, timeoutMs = 4e3) {
  return execGitAsyncWithRaw(absDir, args, timeoutMs);
}
function detectDefaultBranchFromFs(commonDir) {
  if (!commonDir) return "";
  try {
    const headRefPath = path2.join(commonDir, "refs", "remotes", "origin", "HEAD");
    const raw = fs2.readFileSync(headRefPath, "utf8").trim();
    const m = raw.match(/^ref:\s*refs\/remotes\/origin\/([^\s\r\n]+)$/);
    return m ? m[1].trim() : "";
  } catch {
    return "";
  }
}
async function detectOriginHeadBranchAsync(absDir, commonDir = "") {
  const fromFs = detectDefaultBranchFromFs(commonDir);
  if (fromFs) return fromFs;
  if (!absDir) return "";
  const res = await execGitAsyncWithRaw(
    absDir,
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    1e3
  );
  if (!res.ok) return "";
  const trimmed = res.stdout.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("origin/") ? trimmed.slice("origin/".length) : trimmed;
}
function getProtectedBranchesForRepo(commonDir, customProtectedBranches = null, fallbackDetected = "") {
  if (Array.isArray(customProtectedBranches) && customProtectedBranches.length > 0) {
    const custom = /* @__PURE__ */ new Set();
    for (const item of customProtectedBranches) {
      const name = String(item || "").trim();
      if (name) custom.add(name);
    }
    if (custom.size > 0) return custom;
  }
  const set = /* @__PURE__ */ new Set(["main", "master"]);
  const detected = detectDefaultBranchFromFs(commonDir) || String(fallbackDetected || "").trim();
  if (detected && detected !== "HEAD") set.add(detected);
  return set;
}
var COMMON_GIT_DIR_CACHE_TTL_MS = 2500;
var COMMON_GIT_DIR_CACHE_MAX = 64;
var commonGitDirCache = /* @__PURE__ */ new Map();
var commonGitDirInFlight = /* @__PURE__ */ new Map();
function invalidateCommonGitDirCache(dirPath = "") {
  if (!dirPath) {
    commonGitDirCache.clear();
    return;
  }
  const resolved = path2.resolve(String(dirPath || ""));
  const targetKey = normalizePolicyKey(resolved);
  for (const k of Array.from(commonGitDirCache.keys())) {
    if (k === targetKey || k.startsWith(`${targetKey}/`)) {
      commonGitDirCache.delete(k);
    }
  }
}
async function resolveCommonGitDirAsync(dirPath) {
  const resolved = path2.resolve(String(dirPath || ""));
  const cacheKey = normalizePolicyKey(resolved);
  const now = Date.now();
  const cached = commonGitDirCache.get(cacheKey);
  if (cached && now - cached.ts >= 0 && now - cached.ts < COMMON_GIT_DIR_CACHE_TTL_MS && fs2.existsSync(resolved) && fs2.existsSync(cached.value.gitDir)) {
    return cached.value;
  }
  if (commonGitDirInFlight.has(cacheKey)) {
    return commonGitDirInFlight.get(cacheKey);
  }
  const task = (async () => {
    const res = await execGitAsyncWithRaw(
      resolved,
      ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
      1500
    );
    if (!res.ok) return null;
    const lines = res.stdout.trim().split(/\r?\n/);
    if (lines.length < 3) return null;
    const topLevel = getRealPathPreserveCase(lines[0].trim());
    const gitDir = getRealPathPreserveCase(path2.resolve(resolved, lines[1].trim()));
    const commonDir = getRealPathPreserveCase(path2.resolve(resolved, lines[2].trim()));
    const isLinkedWorktree = normalizePolicyKey(gitDir) !== normalizePolicyKey(commonDir);
    const mainRoot = path2.basename(commonDir) === ".git" ? path2.dirname(commonDir) : topLevel;
    const value = {
      topLevel,
      gitDir,
      commonDir,
      commonDirKey: normalizePolicyKey(commonDir),
      mainRoot,
      isLinkedWorktree
    };
    if (commonGitDirCache.size >= COMMON_GIT_DIR_CACHE_MAX) {
      const oldestKey = commonGitDirCache.keys().next().value;
      if (oldestKey !== void 0) commonGitDirCache.delete(oldestKey);
    }
    commonGitDirCache.set(cacheKey, { ts: Date.now(), value });
    return value;
  })().finally(() => {
    commonGitDirInFlight.delete(cacheKey);
  });
  commonGitDirInFlight.set(cacheKey, task);
  return task;
}
function parseWorktreeListPorcelainZ(raw, protectedBranches = DEFAULT_PROTECTED_BRANCHES) {
  if (!raw || typeof raw !== "string") return [];
  const prot = protectedBranches instanceof Set ? protectedBranches : DEFAULT_PROTECTED_BRANCHES;
  const tokens = raw.split("\0");
  const entries = [];
  let cur = null;
  const pushCur = () => {
    if (!cur || !cur.path) return;
    const realPath = getRealPathPreserveCase(cur.path);
    const branch = cur.branchRef ? cur.branchRef.replace(/^refs\/heads\//, "") : "";
    const isMain = entries.length === 0;
    const isProtected = Boolean(branch && prot.has(branch));
    entries.push({
      path: cur.path,
      realPath,
      head: cur.head || "",
      branch,
      isMain,
      isProtected,
      detached: Boolean(cur.detached),
      bare: Boolean(cur.bare),
      locked: Boolean(cur.locked),
      lockReason: cur.lockReason || "",
      prunable: Boolean(cur.prunable),
      prunableReason: cur.prunableReason || ""
    });
    cur = null;
  };
  for (const tok of tokens) {
    if (tok === "") {
      pushCur();
      continue;
    }
    if (tok.startsWith("worktree ")) {
      pushCur();
      cur = {
        path: tok.slice("worktree ".length),
        head: "",
        branchRef: "",
        detached: false,
        bare: false,
        locked: false,
        lockReason: "",
        prunable: false,
        prunableReason: ""
      };
      continue;
    }
    if (!cur) continue;
    if (tok.startsWith("HEAD ")) {
      cur.head = tok.slice("HEAD ".length).trim();
    } else if (tok.startsWith("branch ")) {
      cur.branchRef = tok.slice("branch ".length).trim();
    } else if (tok === "detached") {
      cur.detached = true;
    } else if (tok === "bare") {
      cur.bare = true;
    } else if (tok === "locked") {
      cur.locked = true;
    } else if (tok.startsWith("locked ")) {
      cur.locked = true;
      cur.lockReason = tok.slice("locked ".length).trim();
    } else if (tok === "prunable") {
      cur.prunable = true;
    } else if (tok.startsWith("prunable ")) {
      cur.prunable = true;
      cur.prunableReason = tok.slice("prunable ".length).trim();
    }
  }
  pushCur();
  return entries;
}
async function listRepoWorktreesPorcelainAsync(dirPath, { protectedBranches = null } = {}) {
  const absDir = path2.resolve(String(dirPath || ""));
  const wtRes = await execGitAsyncWithRaw(absDir, ["worktree", "list", "--porcelain", "-z"], 1500);
  if (!wtRes.ok) return { ok: false, error: "not_git_repo", worktrees: [] };
  const gitCtx = await resolveCommonGitDirAsync(absDir);
  const commonDir = gitCtx?.commonDir || path2.join(absDir, ".git");
  const prot = getProtectedBranchesForRepo(commonDir, protectedBranches);
  const worktrees = parseWorktreeListPorcelainZ(wtRes.stdout, prot);
  const mainEntry = worktrees.find((w) => w.isMain) || worktrees[0] || null;
  const mainDirPath = mainEntry ? mainEntry.realPath : getRealPathPreserveCase(absDir);
  return {
    ok: true,
    mainDirPath,
    commonDir,
    commonDirKey: normalizePolicyKey(commonDir),
    protectedBranches: Array.from(prot),
    worktrees
  };
}
async function ensureNodeModulesExcludedIfNeededAsync(mainReal, targetWorktreeDir = "") {
  const srcNodeModules = path2.join(mainReal, "node_modules");
  const hasMainNodeModules = fs2.existsSync(srcNodeModules);
  const hasWorktreeNodeModulesSymlink = Boolean(
    targetWorktreeDir && fs2.lstatSync(path2.join(targetWorktreeDir, "node_modules"), { throwIfNoEntry: false })?.isSymbolicLink()
  );
  if (!hasMainNodeModules && !hasWorktreeNodeModulesSymlink) {
    return { needed: false };
  }
  const commonRes = await execGitAsyncWithRaw(mainReal, ["rev-parse", "--git-common-dir"], 1e3);
  if (commonRes.ok && commonRes.stdout.trim()) {
    const commonDir = path2.resolve(mainReal, commonRes.stdout.trim());
    const excludeFile = path2.join(commonDir, "info", "exclude");
    try {
      const existing = fs2.existsSync(excludeFile) ? fs2.readFileSync(excludeFile, "utf8") : "";
      const hasEntry = existing.split(/\r?\n/).some((line) => line.trim() === "/node_modules");
      if (!hasEntry) {
        const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
        writeAtomicUtf8(excludeFile, `${existing}${prefix}/node_modules
`);
      }
    } catch {
    }
  }
  if (targetWorktreeDir && hasMainNodeModules) {
    const destNodeModules = path2.join(targetWorktreeDir, "node_modules");
    if (!fs2.lstatSync(destNodeModules, { throwIfNoEntry: false })) {
      try {
        fs2.symlinkSync(srcNodeModules, destNodeModules, process.platform === "win32" ? "junction" : "dir");
      } catch {
      }
    }
  }
  return { needed: true };
}
function sha256Buffer(buf) {
  return crypto2.createHash("sha256").update(buf).digest("hex");
}
function isAllowedLocalGovernanceFileRel(relPath) {
  if (typeof relPath !== "string") return false;
  const norm = relPath.trim().replace(/\\/g, "/");
  if (!norm || norm.startsWith("/") || norm.endsWith("/")) return false;
  const segs = norm.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || s === "*" || s === "**")) return false;
  if (norm === "AGENTS.md" || norm === "GEMINI.md" || norm === "ENV.md") return true;
  if (norm.startsWith(".agents/skills/") && segs.length >= 3) return true;
  if (norm.startsWith(".agents/rules/") && segs.length >= 3) return true;
  return false;
}
async function isPathTrackedInGitAsync(repoDir, relPath) {
  const res = await execGitAsyncWithRaw(repoDir, ["ls-files", "--error-unmatch", "--", relPath], 1e3);
  if (res.ok) return true;
  const listRes = await execGitAsyncWithRaw(repoDir, ["ls-files", "--", relPath], 1e3);
  return Boolean(listRes.ok && listRes.stdout.trim());
}
function ensureExcludeEntries(commonDir, entriesToAdd) {
  if (!commonDir) return false;
  if (!Array.isArray(entriesToAdd) || entriesToAdd.length === 0) return true;
  const excludeFile = path2.join(commonDir, "info", "exclude");
  try {
    const existing = fs2.existsSync(excludeFile) ? fs2.readFileSync(excludeFile, "utf8") : "";
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const lineSet = new Set(lines);
    const hasDotAgentsUmbrella = lineSet.has("/.agents") || lineSet.has("/.agents/") || lineSet.has(".agents") || lineSet.has(".agents/");
    const missing = [];
    for (const rawEntry of entriesToAdd) {
      const entry = rawEntry.startsWith("/") ? rawEntry : `/${rawEntry}`;
      const bare = entry.slice(1);
      if (bare.startsWith(".agents/") && hasDotAgentsUmbrella) continue;
      if (lineSet.has(entry) || lineSet.has(bare) || lineSet.has(`${entry}/`) || lineSet.has(`${bare}/`)) continue;
      lineSet.add(entry);
      missing.push(entry);
    }
    if (missing.length > 0) {
      const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
      writeAtomicUtf8(excludeFile, `${existing}${prefix}${missing.join("\n")}
`);
    }
    return true;
  } catch {
    return false;
  }
}
function collectSafeGovernanceDirFiles(baseDir, relPrefix, outFiles) {
  let entries = [];
  try {
    entries = fs2.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.name === ".DS_Store" || ent.name.endsWith(".tmp") || ent.name.endsWith(".lock")) continue;
    const abs = path2.join(baseDir, ent.name);
    const rel = `${relPrefix}/${ent.name}`;
    let lst = null;
    try {
      lst = fs2.lstatSync(abs, { throwIfNoEntry: false });
    } catch {
    }
    if (!lst || lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      collectSafeGovernanceDirFiles(abs, rel, outFiles);
    } else if (lst.isFile() && lst.size <= MAX_GOVERNANCE_FILE_BYTES && isAllowedLocalGovernanceFileRel(rel)) {
      outFiles.push({ abs, rel, mode: lst.mode });
    }
  }
}
async function materializeLocalGovernanceAsync(mainReal, targetWorktreeDir, commonDir = "") {
  if (!mainReal || !targetWorktreeDir) return { materialized: [] };
  const gitDirRes = await execGitAsyncWithRaw(targetWorktreeDir, ["rev-parse", "--git-dir"], 1e3);
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) return { materialized: [] };
  const wtGitDir = path2.resolve(targetWorktreeDir, gitDirRes.stdout.trim());
  const resolvedCommon = commonDir || (await resolveCommonGitDirAsync(mainReal))?.commonDir || path2.join(mainReal, ".git");
  const filesToCopy = [];
  const excludeCandidates = [];
  for (const item of LOCAL_GOVERNANCE_ALLOWLIST) {
    const srcAbs = path2.join(mainReal, item);
    const lstat = fs2.lstatSync(srcAbs, { throwIfNoEntry: false });
    if (!lstat) continue;
    if (await isPathTrackedInGitAsync(mainReal, item) || await isPathTrackedInGitAsync(targetWorktreeDir, item)) {
      continue;
    }
    const destCheck = path2.join(targetWorktreeDir, item);
    if (fs2.lstatSync(destCheck, { throwIfNoEntry: false })) continue;
    if (item === "AGENTS.md" || item === "GEMINI.md" || item === "ENV.md") {
      if (lstat.isSymbolicLink()) {
        if (item === "ENV.md") continue;
        try {
          const targetReal = realpathNative(srcAbs);
          const targetStat = fs2.statSync(targetReal);
          if (!targetStat.isFile() || targetStat.size > MAX_GOVERNANCE_FILE_BYTES || !targetReal.toLowerCase().endsWith(".md")) {
            continue;
          }
          filesToCopy.push({ abs: targetReal, rel: item, mode: targetStat.mode });
          excludeCandidates.push(item);
        } catch {
        }
      } else if (lstat.isFile() && lstat.size <= MAX_GOVERNANCE_FILE_BYTES) {
        filesToCopy.push({ abs: srcAbs, rel: item, mode: lstat.mode });
        excludeCandidates.push(item);
      }
    } else if (lstat.isDirectory() && !lstat.isSymbolicLink()) {
      const beforeLen = filesToCopy.length;
      collectSafeGovernanceDirFiles(srcAbs, item, filesToCopy);
      if (filesToCopy.length > beforeLen) {
        excludeCandidates.push(item);
      }
    }
  }
  if (filesToCopy.length === 0) return { materialized: [] };
  if (!ensureExcludeEntries(resolvedCommon, excludeCandidates)) {
    return { materialized: [] };
  }
  const recordedFiles = [];
  for (const f of filesToCopy) {
    if (!isAllowedLocalGovernanceFileRel(f.rel)) continue;
    const dstAbs = path2.join(targetWorktreeDir, ...f.rel.split("/"));
    if (fs2.lstatSync(dstAbs, { throwIfNoEntry: false })) continue;
    try {
      const buf = fs2.readFileSync(f.abs);
      fs2.mkdirSync(path2.dirname(dstAbs), { recursive: true });
      fs2.writeFileSync(dstAbs, buf, f.mode ? { mode: f.mode } : void 0);
      recordedFiles.push({ rel: f.rel, sha256: sha256Buffer(buf) });
    } catch {
    }
  }
  if (recordedFiles.length > 0) {
    try {
      writeAtomicUtf8(
        path2.join(wtGitDir, LOCAL_GOVERNANCE_MANIFEST_FILE),
        `${JSON.stringify({ schema: 1, mainDirPath: mainReal, files: recordedFiles }, null, 2)}
`
      );
    } catch {
    }
  }
  return { materialized: recordedFiles.map((r) => r.rel) };
}
async function cleanupLocalGovernanceBeforeRemoveAsync(worktreeRealPath, mainReal = "") {
  const removedBackups = [];
  const skippedModified = [];
  const gitDirRes = await execGitAsyncWithRaw(worktreeRealPath, ["rev-parse", "--git-dir"], 1e3);
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) {
    return { restore: () => {
    }, skippedModified };
  }
  const wtGitDir = path2.resolve(worktreeRealPath, gitDirRes.stdout.trim());
  const manifestPath = path2.join(wtGitDir, LOCAL_GOVERNANCE_MANIFEST_FILE);
  const manifest = fs2.existsSync(manifestPath) ? (() => {
    try {
      return JSON.parse(fs2.readFileSync(manifestPath, "utf8"));
    } catch {
      return null;
    }
  })() : null;
  const canonicalMain = mainReal || manifest?.mainDirPath || "";
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  const recordedRelSet = /* @__PURE__ */ new Set();
  for (const item of files) {
    const rel = typeof item?.rel === "string" ? item.rel.trim() : "";
    const expectedSha = typeof item?.sha256 === "string" ? item.sha256.trim().toLowerCase() : "";
    if (!isAllowedLocalGovernanceFileRel(rel) || !/^[0-9a-f]{64}$/.test(expectedSha)) continue;
    recordedRelSet.add(rel);
    const targetAbs = path2.join(worktreeRealPath, ...rel.split("/"));
    const lst = fs2.lstatSync(targetAbs, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
    try {
      const buf = fs2.readFileSync(targetAbs);
      const curSha = sha256Buffer(buf);
      let safeToClean = curSha === expectedSha;
      if (!safeToClean && canonicalMain) {
        const mainCopy = path2.join(canonicalMain, ...rel.split("/"));
        if (fs2.lstatSync(mainCopy, { throwIfNoEntry: false })?.isFile()) {
          safeToClean = sha256Buffer(fs2.readFileSync(mainCopy)) === curSha;
        }
      }
      if (!safeToClean) {
        skippedModified.push(rel);
        continue;
      }
      fs2.rmSync(targetAbs, { force: true });
      removedBackups.push({ targetAbs, buf, mode: lst.mode });
    } catch {
    }
  }
  for (const govDir of [".agents/skills", ".agents/rules"]) {
    const leftover = [];
    collectSafeGovernanceDirFiles(path2.join(worktreeRealPath, ...govDir.split("/")), govDir, leftover);
    for (const f of leftover) {
      if (recordedRelSet.has(f.rel)) continue;
      let syncedInMain = false;
      if (canonicalMain) {
        const mainCopy = path2.join(canonicalMain, ...f.rel.split("/"));
        try {
          if (fs2.lstatSync(mainCopy, { throwIfNoEntry: false })?.isFile()) {
            const wtBuf = fs2.readFileSync(f.abs);
            if (sha256Buffer(fs2.readFileSync(mainCopy)) === sha256Buffer(wtBuf)) {
              fs2.rmSync(f.abs, { force: true });
              removedBackups.push({ targetAbs: f.abs, buf: wtBuf, mode: f.mode });
              syncedInMain = true;
            }
          }
        } catch {
        }
      }
      if (!syncedInMain && !skippedModified.includes(f.rel)) {
        skippedModified.push(f.rel);
      }
    }
  }
  const pruneEmptyUpTo = (relDir) => {
    const absDir = path2.join(worktreeRealPath, ...relDir.split("/"));
    const walkEmpty = (dir) => {
      let ents = [];
      try {
        ents = fs2.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        if (e.isDirectory() && !e.isSymbolicLink()) walkEmpty(path2.join(dir, e.name));
      }
      try {
        if (fs2.readdirSync(dir).length === 0) fs2.rmdirSync(dir);
      } catch {
      }
    };
    if (fs2.lstatSync(absDir, { throwIfNoEntry: false })?.isDirectory()) walkEmpty(absDir);
  };
  pruneEmptyUpTo(".agents/skills");
  pruneEmptyUpTo(".agents/rules");
  try {
    const dotAgents = path2.join(worktreeRealPath, ".agents");
    if (fs2.lstatSync(dotAgents, { throwIfNoEntry: false })?.isDirectory() && fs2.readdirSync(dotAgents).length === 0) {
      fs2.rmdirSync(dotAgents);
    }
  } catch {
  }
  const restore = () => {
    for (const bak of removedBackups) {
      try {
        if (!fs2.lstatSync(bak.targetAbs, { throwIfNoEntry: false })) {
          fs2.mkdirSync(path2.dirname(bak.targetAbs), { recursive: true });
          fs2.writeFileSync(bak.targetAbs, bak.buf, bak.mode ? { mode: bak.mode } : void 0);
        }
      } catch {
      }
    }
  };
  return { restore, skippedModified };
}
function validateSafeDirSlug(slug) {
  const s = String(slug || "").trim().toLowerCase();
  if (!SAFE_SLUG_RE.test(s) || s.includes("..") || s.endsWith(".lock") || s.endsWith(".") || s.startsWith(".")) {
    return "";
  }
  return s;
}
async function createRepoWorktreeCore(mainEntry, {
  type = "feat",
  slug = "",
  branch = "",
  baseBranch = "",
  allowGenericBranch = false,
  commonDir = "",
  protectedBranches = null
} = {}) {
  if (!mainEntry || !mainEntry.realPath) return { ok: false, error: "not_git_repo" };
  const mainReal = getRealPathPreserveCase(mainEntry.realPath);
  const resolvedCommon = commonDir || (await resolveCommonGitDirAsync(mainReal))?.commonDir || path2.join(mainReal, ".git");
  const detectedOriginHead = await detectOriginHeadBranchAsync(mainReal, resolvedCommon);
  const prot = getProtectedBranchesForRepo(resolvedCommon, protectedBranches, detectedOriginHead);
  let fullBranch = "";
  let dirSlug = "";
  const rawBranch = String(branch || "").trim();
  if (rawBranch) {
    if (rawBranch.startsWith("-")) {
      return { ok: false, error: allowGenericBranch ? "invalid_branch_name" : "invalid_branch_format" };
    }
    const typedMatch = rawBranch.match(/^([a-z]+)\/(.+)$/i);
    if (typedMatch && !allowGenericBranch) {
      const wtType = typedMatch[1].toLowerCase();
      const wtSlug = validateSafeDirSlug(typedMatch[2]);
      if (!ALLOWED_WORKTREE_TYPES.has(wtType)) {
        return { ok: false, error: "invalid_worktree_type" };
      }
      if (!wtSlug) {
        return { ok: false, error: "invalid_worktree_slug" };
      }
      fullBranch = `${wtType}/${wtSlug}`;
      dirSlug = wtSlug;
    } else if (allowGenericBranch) {
      if (rawBranch.includes("..") || rawBranch.endsWith(".lock") || rawBranch.endsWith(".") || rawBranch.startsWith(".")) {
        return { ok: false, error: "invalid_branch_name" };
      }
      fullBranch = rawBranch;
      const tail = rawBranch.includes("/") ? rawBranch.split("/").pop() : rawBranch;
      const normalized = String(tail || "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
      dirSlug = validateSafeDirSlug(normalized);
      if (!dirSlug) {
        return { ok: false, error: "invalid_worktree_slug" };
      }
    } else {
      return { ok: false, error: "invalid_branch_format" };
    }
  } else {
    const wtType = String(type || "feat").trim().toLowerCase();
    const wtSlug = validateSafeDirSlug(slug);
    if (!ALLOWED_WORKTREE_TYPES.has(wtType)) {
      return { ok: false, error: "invalid_worktree_type" };
    }
    if (!wtSlug) {
      return { ok: false, error: "invalid_worktree_slug" };
    }
    fullBranch = `${wtType}/${wtSlug}`;
    dirSlug = wtSlug;
  }
  if (prot.has(fullBranch)) {
    return { ok: false, error: "protected_branch_forbidden" };
  }
  const branchCheck = await execGitAsyncWithRaw(mainReal, ["check-ref-format", "--branch", fullBranch], 1e3);
  if (!branchCheck.ok || !branchCheck.stdout.trim()) {
    return { ok: false, error: "invalid_branch_name" };
  }
  const targetBase = String(baseBranch || mainEntry.branch || "main").trim();
  if (!targetBase || targetBase.startsWith("-")) {
    return { ok: false, error: "invalid_base_branch" };
  }
  const baseCheck = await execGitAsyncWithRaw(mainReal, ["check-ref-format", "--branch", targetBase], 1e3);
  if (!baseCheck.ok || !baseCheck.stdout.trim()) {
    return { ok: false, error: "invalid_base_branch" };
  }
  const wtParent = path2.join(path2.dirname(mainReal), `${path2.basename(mainReal)}-wt`);
  const wtParentLstat = fs2.lstatSync(wtParent, { throwIfNoEntry: false });
  if (wtParentLstat && wtParentLstat.isSymbolicLink()) {
    return { ok: false, error: "unsafe_worktree_parent" };
  }
  fs2.mkdirSync(wtParent, { recursive: true });
  const wtParentReal = getRealPathPreserveCase(wtParent);
  if (CASE_INSENSITIVE_FS ? wtParentReal.toLowerCase() !== wtParent.toLowerCase() : wtParentReal !== wtParent) {
    return { ok: false, error: "unsafe_worktree_parent" };
  }
  const dest = path2.join(wtParentReal, dirSlug);
  const existingLstat = fs2.lstatSync(dest, { throwIfNoEntry: false });
  if (existingLstat) {
    return { ok: false, error: "worktree_path_exists" };
  }
  const addRes = await execGitWithStatusAsync(
    mainReal,
    ["worktree", "add", "-b", fullBranch, "--", dest, targetBase],
    8e3
  );
  if (!addRes.ok) {
    return {
      ok: false,
      error: "git_worktree_add_failed",
      detail: addRes.stderr.trim() || "git worktree add failed"
    };
  }
  const destReal = getRealPathPreserveCase(dest);
  await ensureNodeModulesExcludedIfNeededAsync(mainReal, destReal);
  const govRes = await materializeLocalGovernanceAsync(mainReal, destReal, resolvedCommon);
  return {
    ok: true,
    worktreePath: destReal,
    branch: fullBranch,
    baseBranch: targetBase,
    mainDirPath: mainReal,
    ...govRes.materialized.length > 0 ? { governanceMaterialized: govRes.materialized } : {}
  };
}
async function checkSelfBoundMergedCleanAsync(mainReal, mainEntry, entry, { callerCid = "", baseBranch = "", activeBounds = [] } = {}) {
  const cleanCaller = WORKTREE_CID_RE.test(String(callerCid || "").trim()) ? String(callerCid).trim() : "";
  if (!cleanCaller) return false;
  if (!activeBounds.every((b) => String(b?.cid || "").trim() === cleanCaller)) return false;
  await ensureNodeModulesExcludedIfNeededAsync(mainReal, entry.realPath);
  const stRes = await execGitWithStatusAsync(entry.realPath, ["status", "--porcelain=v1"], 4e3);
  if (!stRes.ok || stRes.stdout.trim() !== "") return false;
  let wtHead = String(entry.head || "").trim();
  if (!wtHead) {
    const headRes = await execGitWithStatusAsync(entry.realPath, ["rev-parse", "HEAD"], 4e3);
    if (!headRes.ok) return false;
    wtHead = headRes.stdout.trim();
  }
  if (!wtHead) return false;
  const baseRef = String(baseBranch || mainEntry.branch || "HEAD").trim() || "HEAD";
  const mergedRes = await execGitWithStatusAsync(mainReal, ["merge-base", "--is-ancestor", wtHead, baseRef], 4e3);
  return Boolean(mergedRes.ok);
}
async function removeRepoWorktreeCore(mainEntry, worktrees, {
  worktreePath = "",
  deleteBranch = false,
  forceActive = false,
  forceDirty = false,
  callerCid = "",
  baseBranch = "",
  commonDir = "",
  protectedBranches = null,
  now = Date.now()
} = {}) {
  if (!mainEntry || !mainEntry.realPath) return { ok: false, error: "not_git_repo" };
  const mainReal = getRealPathPreserveCase(mainEntry.realPath);
  const rawTarget = String(worktreePath || "").trim();
  if (!rawTarget) return { ok: false, error: "missing_worktree_path" };
  const list = Array.isArray(worktrees) ? worktrees : [];
  const targetNorm = normalizeRealPath(rawTarget);
  const entry = list.find(
    (w) => normalizeRealPath(w.realPath) === targetNorm || normalizeRealPath(w.path) === targetNorm
  );
  if (!entry) return { ok: false, error: "worktree_not_found" };
  if (entry.isMain) return { ok: false, error: "cannot_remove_main_worktree" };
  if (entry.locked) return { ok: false, error: "worktree_locked" };
  if (entry.prunable) return { ok: false, error: "worktree_prunable" };
  let selfActiveBypass = false;
  let ensuredNodeModules = false;
  const activeBounds = Array.isArray(entry.boundCids) ? entry.boundCids.filter((b) => b && b.updatedAt > 0 && now - b.updatedAt <= ACTIVE_CID_TTL_MS) : [];
  if (!forceActive && activeBounds.length > 0) {
    const canBypass = await checkSelfBoundMergedCleanAsync(mainReal, mainEntry, entry, {
      callerCid,
      baseBranch,
      activeBounds
    });
    ensuredNodeModules = true;
    if (!canBypass) {
      return { ok: false, error: "worktree_active_in_conversation" };
    }
    selfActiveBypass = true;
  }
  if (!ensuredNodeModules) {
    await ensureNodeModulesExcludedIfNeededAsync(mainReal, entry.realPath);
  }
  const govCleanup = await cleanupLocalGovernanceBeforeRemoveAsync(entry.realPath, mainReal);
  if (govCleanup.skippedModified.length > 0) {
    govCleanup.restore();
    return {
      ok: false,
      error: "modified_governance_files",
      detail: `Refusing to remove worktree with modified local governance files: ${govCleanup.skippedModified.join(", ")}`,
      modifiedGovernanceFiles: govCleanup.skippedModified
    };
  }
  const wtNodeModules = path2.join(entry.realPath, "node_modules");
  const mainNodeModules = path2.join(mainReal, "node_modules");
  let unlinkedNodeModules = false;
  try {
    const nmStat = fs2.lstatSync(wtNodeModules, { throwIfNoEntry: false });
    if (nmStat && nmStat.isSymbolicLink()) {
      try {
        fs2.unlinkSync(wtNodeModules);
      } catch {
        fs2.rmdirSync(wtNodeModules);
      }
      unlinkedNodeModules = true;
    }
  } catch {
  }
  const rmArgs = forceDirty ? ["worktree", "remove", "--force", "--", entry.realPath] : ["worktree", "remove", "--", entry.realPath];
  const rmRes = await execGitWithStatusAsync(mainReal, rmArgs, 8e3);
  if (!rmRes.ok) {
    govCleanup.restore();
    if (unlinkedNodeModules && fs2.existsSync(mainNodeModules) && !fs2.lstatSync(wtNodeModules, { throwIfNoEntry: false })) {
      try {
        fs2.symlinkSync(mainNodeModules, wtNodeModules, process.platform === "win32" ? "junction" : "dir");
      } catch {
      }
    }
    return {
      ok: false,
      error: "git_worktree_remove_failed",
      detail: rmRes.stderr.trim() || "worktree may be dirty",
      ...govCleanup.skippedModified.length > 0 ? { modifiedGovernanceFiles: govCleanup.skippedModified } : {}
    };
  }
  const resolvedCommon = commonDir || (await resolveCommonGitDirAsync(mainReal))?.commonDir || path2.join(mainReal, ".git");
  invalidateCommonGitDirCache(entry.realPath);
  const prot = getProtectedBranchesForRepo(resolvedCommon, protectedBranches);
  let branchDeleted = false;
  let branchWarning = "";
  if (deleteBranch && entry.branch && !prot.has(entry.branch)) {
    const brRes = await execGitWithStatusAsync(mainReal, ["branch", "-d", "--", entry.branch], 4e3);
    if (brRes.ok) {
      branchDeleted = true;
    } else {
      branchWarning = brRes.stderr.trim() || "branch not fully merged";
    }
  }
  return {
    ok: true,
    removedPath: entry.realPath,
    branch: entry.branch,
    branchDeleted,
    ...selfActiveBypass ? { selfActiveBypass: true } : {},
    ...branchWarning ? { branchWarning } : {}
  };
}
function gitPathKey(value, platform) {
  const key = value.replace(/\\/g, "/");
  return platform === "win32" || platform === "darwin" ? key.toLowerCase() : key.replace(/^[A-Z]:(?=\/)/, (letter) => letter.toLowerCase());
}
function inspectGitMarkerNoSpawn(startDir, { stopAtHome = false, homeDir = "", fsImpl = fs2, platform = process.platform, maxDepth = 20 } = {}) {
  if (!startDir || typeof startDir !== "string") return { state: "none", roots: null };
  const pathMod = platform === "win32" ? path2.win32 : path2;
  const realpath = (value) => {
    try {
      return (fsImpl.realpathSync.native || fsImpl.realpathSync)(value);
    } catch {
      return value;
    }
  };
  const normalize = (value) => gitPathKey(realpath(value), platform);
  let cur = realpath(pathMod.resolve(startDir));
  while (!fsImpl.existsSync(cur)) {
    const parent = pathMod.dirname(cur);
    if (parent === cur) return { state: "none", roots: null };
    cur = parent;
  }
  try {
    if (fsImpl.statSync(cur).isFile()) cur = pathMod.dirname(cur);
  } catch {
    return { state: "none", roots: null };
  }
  const effectiveHome = stopAtHome ? homeDir || os.homedir() : "";
  const homeNorm = effectiveHome ? normalize(effectiveHome) : "";
  const homePrefix = homeNorm ? homeNorm.endsWith("/") ? homeNorm : `${homeNorm}/` : "";
  const startNorm = normalize(cur);
  const enforceHomeBoundary = Boolean(
    stopAtHome && homeNorm && startNorm !== homeNorm && startNorm.startsWith(homePrefix)
  );
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (enforceHomeBoundary && normalize(cur) === homeNorm) {
      break;
    }
    const dotGit = pathMod.join(cur, ".git");
    try {
      const st = fsImpl.lstatSync(dotGit, { throwIfNoEntry: false });
      if (st) {
        const topLevel = realpath(cur);
        if (st.isDirectory()) {
          const commonDir = realpath(dotGit);
          return {
            state: "ready",
            roots: {
              topLevel,
              gitDir: commonDir,
              mainRoot: topLevel,
              commonDir,
              commonDirKey: normalize(commonDir),
              isLinkedWorktree: false
            }
          };
        }
        if (st.isFile()) {
          const rawPtr = fsImpl.readFileSync(dotGit, "utf8").trim();
          const m = rawPtr.match(/^gitdir:\s*(.+)$/im);
          if (m) {
            const wtGitDir = realpath(pathMod.resolve(topLevel, m[1].trim()));
            if (!fsImpl.existsSync(wtGitDir)) {
              return { state: "corrupt", markerPath: dotGit, roots: null };
            }
            let commonDir = pathMod.resolve(wtGitDir, "..", "..");
            try {
              const commonRel = fsImpl.readFileSync(pathMod.join(wtGitDir, "commondir"), "utf8").trim();
              if (commonRel) commonDir = pathMod.resolve(wtGitDir, commonRel);
            } catch {
            }
            const realCommon = realpath(commonDir);
            const mainRoot = gitPathKey(pathMod.basename(realCommon), platform) === ".git" ? pathMod.dirname(realCommon) : topLevel;
            return {
              state: "ready",
              roots: {
                topLevel,
                gitDir: wtGitDir,
                mainRoot,
                commonDir: realCommon,
                commonDirKey: normalize(realCommon),
                isLinkedWorktree: normalize(wtGitDir) !== normalize(realCommon)
              }
            };
          }
          return { state: "corrupt", markerPath: dotGit, roots: null };
        }
        return { state: "corrupt", markerPath: dotGit, roots: null };
      }
    } catch {
      return { state: "corrupt", markerPath: dotGit, roots: null };
    }
    const parent = pathMod.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { state: "none", roots: null };
}
function findGitRootsNoSpawn(startDir, opts = {}) {
  const res = inspectGitMarkerNoSpawn(startDir, opts);
  return res.state === "ready" ? res.roots : null;
}
function resolveCommonGitDir(dirPath, opts = {}) {
  return findGitRootsNoSpawn(dirPath, { maxDepth: Infinity, ...opts });
}
function resolveGitWorktreeRootFromPath(candidatePath) {
  if (!candidatePath || typeof candidatePath !== "string" || !path2.isAbsolute(candidatePath)) return null;
  let cur = candidatePath;
  const realpath = fs2.realpathSync.native || fs2.realpathSync;
  try {
    const st = fs2.statSync(cur, { throwIfNoEntry: false });
    if (!st) {
      cur = path2.dirname(cur);
      if (!fs2.existsSync(cur)) return null;
    } else if (!st.isDirectory()) {
      cur = path2.dirname(cur);
    }
    cur = realpath(cur);
  } catch {
    return null;
  }
  const roots = findGitRootsNoSpawn(cur, { maxDepth: 24 });
  if (!roots) return null;
  return {
    topLevel: roots.topLevel,
    mainRoot: roots.mainRoot,
    isLinkedWorktree: Boolean(roots.topLevel !== roots.mainRoot)
  };
}
function verifyLinkedWorktree(roots, { fsImpl = fs2, platform = process.platform } = {}) {
  if (!roots?.isLinkedWorktree) return false;
  const pathMod = platform === "win32" ? path2.win32 : path2;
  const realpath = fsImpl.realpathSync?.native || fsImpl.realpathSync;
  const key = (value) => platform === "win32" ? pathMod.normalize(value).toLowerCase() : pathMod.normalize(value);
  try {
    const commonDir = realpath(roots.commonDir);
    const gitDir = realpath(roots.gitDir);
    const registeredDir = pathMod.join(commonDir, "worktrees");
    if (key(pathMod.dirname(gitDir)) !== key(registeredDir)) return false;
    const forwardMarker = pathMod.join(roots.topLevel, ".git");
    const reverseMarker = pathMod.join(gitDir, "gitdir");
    const backLink = fsImpl.readFileSync(reverseMarker, "utf8").trim();
    if (!backLink) return false;
    return key(realpath(pathMod.resolve(gitDir, backLink))) === key(realpath(forwardMarker));
  } catch {
    return false;
  }
}

// core/shared/repo-profile.mjs
import { spawnSync } from "node:child_process";
import fs3 from "node:fs";
import os2 from "node:os";
import path3 from "node:path";
var VALID_WORKFLOW_MODES = Object.freeze(["observe", "protect-main", "worktree-only"]);
var VALID_REVIEW_GATES = Object.freeze(["inherit", "off", "semi", "auto"]);
var VALID_REVIEW_GATE_SET = new Set(VALID_REVIEW_GATES);
var VALID_SHELL_LOCK_GATES = Object.freeze(["hook", "launcher"]);
var VALID_SHELL_LOCK_GATE_SET = new Set(VALID_SHELL_LOCK_GATES);
var VALID_REMOTE_KILL_GATES = Object.freeze(["guarded", "dedicated"]);
var VALID_REMOTE_KILL_GATE_SET = new Set(VALID_REMOTE_KILL_GATES);
var LEGACY_PROFILE_MODES = Object.freeze({
  "live-daemon": "worktree-only",
  "app-repo": "protect-main",
  "research-cluster": "observe"
});
var IGNORE_CACHE = /* @__PURE__ */ new Map();
var IGNORE_CACHE_MAX = 256;
function resolveProjectMode(entry, fallbackMode = "observe") {
  if (VALID_WORKFLOW_MODES.includes(entry?.mode)) return entry.mode;
  const profile = typeof entry?.profile === "string" ? entry.profile.trim() : "";
  return Object.hasOwn(LEGACY_PROFILE_MODES, profile) ? LEGACY_PROFILE_MODES[profile] : fallbackMode;
}
function sanitizeProjectGates(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.review === "string" && VALID_REVIEW_GATE_SET.has(raw.review.trim())) {
    out.review = raw.review.trim();
  }
  if (typeof raw.shellLocks === "string" && VALID_SHELL_LOCK_GATE_SET.has(raw.shellLocks.trim())) {
    out.shellLocks = raw.shellLocks.trim();
  }
  if (typeof raw.remoteKill === "string" && VALID_REMOTE_KILL_GATE_SET.has(raw.remoteKill.trim())) {
    out.remoteKill = raw.remoteKill.trim();
  }
  return Object.keys(out).length > 0 ? out : null;
}
function resolveProjectGates(entry, mode = resolveProjectMode(entry)) {
  const explicit = sanitizeProjectGates(entry?.gates);
  let review = explicit?.review;
  const reviewSource = typeof entry?.gates?.reviewSource === "string" ? entry.gates.reviewSource.trim() : "";
  const overrideReason = typeof entry?.overrideReason === "string" ? entry.overrideReason.trim() : "";
  const legacyAutomaticReview = reviewSource === "auto" || !reviewSource && review === "semi" && /^evolution:/i.test(overrideReason);
  if (legacyAutomaticReview && (review === "semi" || review === "auto")) {
    review = "inherit";
  }
  const observingProject = Boolean(entry) && mode === "observe";
  return {
    review: review || (observingProject ? "off" : "inherit"),
    shellLocks: explicit?.shellLocks || (observingProject ? "launcher" : "hook"),
    remoteKill: explicit?.remoteKill || "guarded"
  };
}
function sanitizeLocalOnlyPaths(rawList) {
  if (!Array.isArray(rawList)) return null;
  const cleaned = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const rawTrimmed = item.trim();
    if (!rawTrimmed) continue;
    if (path3.posix.isAbsolute(rawTrimmed) || path3.win32.isAbsolute(rawTrimmed) || rawTrimmed.startsWith("\\")) {
      continue;
    }
    const trimmed = rawTrimmed.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/g, "").replace(/\/\*\*$/, "");
    if (!trimmed || trimmed === "." || trimmed === "*" || trimmed === "**") continue;
    const segs = trimmed.split("/");
    if (segs.some((s) => !s || s === "." || s === ".." || s === "*" || s === "**")) continue;
    if (trimmed === ".agents/hooks" || trimmed === ".agents/hooks.json" || trimmed.startsWith(".agents/hooks/")) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
  }
  return cleaned;
}
function resolveEntryRootKey(key, entry) {
  if (entry && typeof entry === "object" && typeof entry.displayRoot === "string" && entry.displayRoot.trim()) {
    return normalizePolicyKey(getRealPathPreserveCase(entry.displayRoot.trim()));
  }
  const normKey = normalizePolicyKey(key);
  if (normKey.endsWith("/.git")) {
    return normKey.slice(0, -"/.git".length);
  }
  return normKey;
}
function findMatchingProjectEntry(projects, { commonDirKey = "", mainRoot = "" } = {}) {
  if (!projects || typeof projects !== "object") {
    return { entry: null, source: "default" };
  }
  const normMain = mainRoot ? normalizePolicyKey(mainRoot) : "";
  if (commonDirKey && projects[commonDirKey]) {
    return { entry: projects[commonDirKey], source: "project" };
  }
  if (normMain && projects[normMain]) {
    return { entry: projects[normMain], source: "project" };
  }
  for (const [k, entry] of Object.entries(projects)) {
    if (!entry || typeof entry !== "object") continue;
    const ck = normalizePolicyKey(k);
    if (commonDirKey && ck === commonDirKey || normMain && ck === normMain) {
      return { entry, source: "project" };
    }
    if (normMain && entry.displayRoot && normalizePolicyKey(getRealPathPreserveCase(entry.displayRoot)) === normMain) {
      return { entry, source: "project" };
    }
  }
  let bestEntry = null;
  let bestDepthLen = -1;
  for (const [k, entry] of Object.entries(projects)) {
    if (!entry || typeof entry !== "object") continue;
    const normEntryKey = normalizePolicyKey(k);
    if (commonDirKey && normEntryKey && commonDirKey.startsWith(`${normEntryKey}/modules/`)) {
      if (normEntryKey.length > bestDepthLen) {
        bestEntry = entry;
        bestDepthLen = normEntryKey.length;
      }
      continue;
    }
    const entryRoot = resolveEntryRootKey(k, entry);
    if (normMain && entryRoot && entryRoot.length > 1 && normMain !== entryRoot && normMain.startsWith(`${entryRoot}/`)) {
      if (entryRoot.length > bestDepthLen) {
        bestEntry = entry;
        bestDepthLen = entryRoot.length;
      }
    }
  }
  if (bestEntry) {
    return { entry: bestEntry, source: "ancestor" };
  }
  return { entry: null, source: "default" };
}
function sanitizeExcludeList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+|\/+$/g, "");
    if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..")) continue;
    const key = CASE_INSENSITIVE_FS ? cleaned.toLowerCase() : cleaned;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out;
}
function resolveRepoPolicyForDir(dirPath, { stateDir = "" } = {}) {
  const effectiveStateDir = path3.resolve(
    stateDir || process.env.ANTI_CLAUDE_STATE_DIR || path3.join(os2.homedir(), ".gemini", "antigravity", "anti-claude")
  );
  const policyFile = path3.join(effectiveStateDir, "git-workflow-policy.json");
  let policy = { defaultMode: "observe", projects: {} };
  try {
    if (fs3.existsSync(policyFile)) {
      const raw = JSON.parse(fs3.readFileSync(policyFile, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        policy = {
          defaultMode: typeof raw.defaultMode === "string" ? raw.defaultMode : "observe",
          projects: raw.projects && typeof raw.projects === "object" && !Array.isArray(raw.projects) ? raw.projects : {}
        };
      }
    }
  } catch {
  }
  const fallbackMode = VALID_WORKFLOW_MODES.includes(policy.defaultMode) ? policy.defaultMode : "observe";
  const roots = findGitRootsNoSpawn(dirPath);
  if (!roots) {
    return {
      mode: fallbackMode,
      gates: resolveProjectGates(null),
      sanitizeExclude: [],
      source: "default",
      roots: null,
      entry: null
    };
  }
  const { entry: matched, source } = findMatchingProjectEntry(policy.projects || {}, {
    commonDirKey: roots.commonDirKey,
    mainRoot: roots.mainRoot
  });
  const mode = resolveProjectMode(matched, fallbackMode);
  return {
    mode,
    gates: resolveProjectGates(matched, mode),
    sanitizeExclude: source === "project" ? sanitizeExcludeList(matched?.sanitizeExclude) : [],
    source,
    roots,
    entry: matched
  };
}
function readSimpleIgnorePatterns(filePath) {
  try {
    if (!filePath || !fs3.existsSync(filePath)) return { mtimeMs: 0, lines: [] };
    const st = fs3.statSync(filePath);
    const lines = fs3.readFileSync(filePath, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    return { mtimeMs: st.mtimeMs, lines };
  } catch {
    return { mtimeMs: 0, lines: [] };
  }
}
function fastMatchesSimpleIgnoreLines(relPosix, lines) {
  if (!lines || lines.length === 0) return false;
  if (lines.some((l) => l.startsWith("!"))) return null;
  const cmpRel = CASE_INSENSITIVE_FS ? relPosix.toLowerCase() : relPosix;
  const segs = cmpRel.split("/");
  const base = segs[segs.length - 1];
  for (const raw of lines) {
    const line = CASE_INSENSITIVE_FS ? raw.toLowerCase() : raw;
    if (/[*?[\]]/.test(line)) continue;
    const anchored = line.startsWith("/");
    const dirOnly = line.endsWith("/");
    const clean = line.replace(/^\/+|\/+$/g, "");
    if (!clean) continue;
    if (anchored || clean.includes("/")) {
      if (dirOnly) {
        if (cmpRel === clean || cmpRel.startsWith(`${clean}/`)) return true;
      } else if (cmpRel === clean || cmpRel.startsWith(`${clean}/`)) {
        return true;
      }
    } else if (dirOnly) {
      if (segs.slice(0, -1).includes(clean) || base === clean) return true;
    } else if (base === clean || segs.includes(clean)) {
      return true;
    }
  }
  return false;
}
function isGitIgnoredUntrackedSlowPath(absPath, topLevel, commonDir, isTrackedFn) {
  if (!absPath || !topLevel) return false;
  const realTop = getRealPathPreserveCase(topLevel);
  const realTarget = getRealPathPreserveCase(absPath);
  const relRaw = path3.relative(realTop, realTarget);
  if (!relRaw || relRaw.startsWith("..") || path3.isAbsolute(relRaw)) return false;
  const relPosix = relRaw.split(path3.sep).join("/");
  const relCmp = CASE_INSENSITIVE_FS ? relPosix.toLowerCase() : relPosix;
  if (relCmp === ".agents/hooks" || relCmp === ".agents/hooks.json" || relCmp.startsWith(".agents/hooks/") || relCmp === ".agents/locks.json" || relCmp.startsWith(".agents/locks.json.")) {
    return false;
  }
  if (typeof isTrackedFn === "function" && isTrackedFn(realTop, realTarget)) {
    return false;
  }
  const rootIgnore = readSimpleIgnorePatterns(path3.join(realTop, ".gitignore"));
  const excludeFile = commonDir ? path3.join(commonDir, "info", "exclude") : path3.join(realTop, ".git", "info", "exclude");
  const excludeIgnore = readSimpleIgnorePatterns(excludeFile);
  const fastRoot = fastMatchesSimpleIgnoreLines(relPosix, rootIgnore.lines);
  if (fastRoot === true) return true;
  const fastExcl = fastMatchesSimpleIgnoreLines(relPosix, excludeIgnore.lines);
  if (fastExcl === true) return true;
  const cacheKey = `${realTop}|${rootIgnore.mtimeMs}|${excludeIgnore.mtimeMs}|${relPosix}`;
  if (IGNORE_CACHE.has(cacheKey)) {
    return IGNORE_CACHE.get(cacheKey);
  }
  let ignored = false;
  try {
    const res = spawnSync("git", ["-C", realTop, "check-ignore", "-q", "--", relPosix], {
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "ignore", "ignore"]
    });
    ignored = res.status === 0;
  } catch {
    ignored = false;
  }
  if (IGNORE_CACHE.size >= IGNORE_CACHE_MAX) IGNORE_CACHE.clear();
  IGNORE_CACHE.set(cacheKey, ignored);
  return ignored;
}
export {
  ACTIVE_CID_TTL_MS,
  ALLOWED_WORKTREE_TYPES,
  CASE_INSENSITIVE_FS,
  DEFAULT_PROTECTED_BRANCHES,
  LOCAL_GOVERNANCE_ALLOWLIST,
  WORKTREE_CID_RE as SAFE_CID_RE,
  SAFE_SLUG_RE,
  VALID_REMOTE_KILL_GATES,
  VALID_REVIEW_GATES,
  VALID_SHELL_LOCK_GATES,
  VALID_WORKFLOW_MODES,
  WORKTREE_CID_RE,
  createRepoWorktreeCore,
  detectDefaultBranchFromFs,
  detectOriginHeadBranchAsync,
  ensureNodeModulesExcludedIfNeededAsync,
  execGitAsyncWithRaw,
  execGitWithStatusAsync,
  findGitRootsNoSpawn,
  findMatchingProjectEntry,
  getProtectedBranchesForRepo,
  getRealPathPreserveCase,
  inspectGitMarkerNoSpawn,
  invalidateCommonGitDirCache,
  isAllowedLocalGovernanceFileRel,
  isGitIgnoredUntrackedSlowPath,
  listRepoWorktreesPorcelainAsync,
  materializeLocalGovernanceAsync,
  normalizePolicyKey,
  normalizeRealPath,
  parseWorktreeListPorcelainZ,
  removeRepoWorktreeCore,
  resolveCommonGitDir,
  resolveCommonGitDirAsync,
  resolveGitWorktreeRootFromPath,
  resolveProjectGates,
  resolveProjectMode,
  resolveRepoPolicyForDir,
  sanitizeExcludeList,
  sanitizeLocalOnlyPaths,
  sanitizeProjectGates,
  verifyLinkedWorktree,
  withFileLock,
  withFileLockAsync,
  writeAtomicUtf8
};
