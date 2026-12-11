// @generated from core/shared@c191ce6b5d47eb614a9be658bebd2a94eda42106 DO NOT EDIT
// core/shared/anchor-paths.mjs
import fs3 from "node:fs";
import os3 from "node:os";
import path4 from "node:path";

// core/shared/cid.mjs
import { createHash } from "node:crypto";
var SAFE_CID_RE = /^[A-Za-z0-9_-]{4,128}$/;
function getSafeCid(raw) {
  const cid = typeof raw === "string" ? raw.trim() : "";
  return SAFE_CID_RE.test(cid) ? cid : "";
}
function sha1Short(text, n = 12) {
  return createHash("sha1").update(String(text ?? "")).digest("hex").slice(0, n);
}

// core/shared/fs-atomic.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
function readJsonSafe(filePath, fallback = null, fsImpl = fs) {
  try {
    return filePath ? JSON.parse(fsImpl.readFileSync(filePath, "utf8")) : fallback;
  } catch {
    return fallback;
  }
}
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
function writeJsonAtomic(filePath, obj, opts) {
  writeAtomicUtf8(filePath, `${JSON.stringify(obj, null, 2)}
`, opts);
}

// core/shared/git-paths.mjs
import fs2 from "node:fs";
import os from "node:os";
import path2 from "node:path";
var ACTIVE_CID_TTL_MS = 10 * 60 * 1e3;
var CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
var LOCAL_GOVERNANCE_ALLOWLIST = Object.freeze([
  "AGENTS.md",
  "GEMINI.md",
  "ENV.md",
  ".agents/skills",
  ".agents/rules"
]);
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
function normalizePolicyKey(p) {
  return gitPathKey(getRealPathPreserveCase(p), process.platform);
}
var LOCK_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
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

// core/shared/repo-profile.mjs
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

// core/shared/redact.mjs
function redactSensitiveText(raw) {
  let s = String(raw || "");
  if (!s) return "";
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_KEY]");
  s = s.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{28,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g, "[REDACTED_TOKEN]");
  s = s.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[REDACTED_TOKEN]");
  s = s.replace(
    /((?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:：=]\s*)(?:['"][^'"]{3,}['"]|[^\s，。；、）)】」』]{4,})/gi,
    "$1[REDACTED]"
  );
  s = s.replace(
    /((?:密码|口令|密钥|秘钥|令牌)\s*[:：=]\s*)(?:['"][^'"]{3,}['"]|[^\s，。；、）)】」』]{4,})/g,
    "$1[REDACTED]"
  );
  s = s.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]@");
  return s;
}

// core/shared/sqlite.mjs
import { copyFileSync, existsSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os2 from "node:os";
import path3 from "node:path";
import { pathToFileURL } from "node:url";
var cachedDatabaseSync;
var databaseSyncLoaded = false;
function getDatabaseSync() {
  if (databaseSyncLoaded) return cachedDatabaseSync;
  databaseSyncLoaded = true;
  try {
    ({ DatabaseSync: cachedDatabaseSync } = createRequire(import.meta.url)("node:sqlite"));
  } catch {
    cachedDatabaseSync = void 0;
  }
  return cachedDatabaseSync;
}
var tempCopySeq = 0;
var SQLITE_RETRYABLE_RE = /malformed|corrupt|busy|locked|disk i\/o|not a database/i;
function isUncOrWslSqlitePath(p) {
  const s = String(p || "");
  return s.startsWith("\\\\") || s.startsWith("//") || s.startsWith("/mnt/");
}
function needsTempCopyForSqlite(dbPath, { platform = process.platform, forceTempCopy = false } = {}) {
  if (forceTempCopy === true) return true;
  const s = String(dbPath || "");
  if (!s) return false;
  if (isUncOrWslSqlitePath(s)) return true;
  return platform === "win32" && /[^\x00-\x7f]/.test(s);
}
function withTempCopyDb(dbPath, fn, DbCtor, timeout, tmpDir = os2.tmpdir()) {
  tempCopySeq = (tempCopySeq + 1) % 1e5;
  const tmpBase = path3.join(tmpDir, `agy-sqlite-${process.pid}-${Date.now()}-${tempCopySeq}.db`);
  let tmpDb = null;
  try {
    copyFileSync(dbPath, tmpBase);
    for (const suffix of ["-wal", "-journal"]) {
      if (existsSync(`${dbPath}${suffix}`)) {
        try {
          copyFileSync(`${dbPath}${suffix}`, `${tmpBase}${suffix}`);
        } catch {
        }
      }
    }
    tmpDb = new DbCtor(tmpBase, { readOnly: false, timeout });
    if (timeout > 0) {
      try {
        tmpDb.exec(`PRAGMA busy_timeout = ${timeout}`);
      } catch {
      }
    }
    try {
      tmpDb.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    } catch {
    }
    try {
      tmpDb.exec("PRAGMA query_only = ON");
    } catch {
    }
    return fn(tmpDb);
  } finally {
    try {
      tmpDb?.close();
    } catch {
    }
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try {
        rmSync(`${tmpBase}${suffix}`, { force: true });
      } catch {
      }
    }
  }
}
function inspectSqliteFiles(dbPath) {
  let stat;
  try {
    stat = statSync(dbPath, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!stat?.isFile()) return null;
  let hasSidecars = false;
  const stamp = [`${stat.mtimeMs}:${stat.size}`];
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      const sidecar = statSync(`${dbPath}${suffix}`, { throwIfNoEntry: false });
      if (sidecar) hasSidecars = true;
      stamp.push(sidecar ? `${sidecar.mtimeMs}:${sidecar.size}` : "missing");
    } catch {
      hasSidecars = true;
      stamp.push("unreadable");
    }
  }
  return { hasSidecars, stamp: stamp.join("|") };
}
function withReadOnlyDb(dbPath, fn, {
  timeoutMs,
  busyTimeoutMs,
  walTolerant = true,
  immutable = true,
  tempCopyFallback = "unc",
  platform = process.platform,
  forceTempCopy = false,
  tmpDir = os2.tmpdir(),
  meta,
  DatabaseSyncImpl
} = {}) {
  const DbCtor = DatabaseSyncImpl === void 0 ? getDatabaseSync() : DatabaseSyncImpl;
  if (!DbCtor) throw new Error("sqlite_unavailable");
  const requestedTimeout = Number(busyTimeoutMs ?? timeoutMs ?? 150);
  const timeout = Number.isFinite(requestedTimeout) ? Math.max(0, Math.trunc(requestedTimeout)) : 150;
  let fileMeta;
  if (!walTolerant) {
    fileMeta = meta !== void 0 ? meta : inspectSqliteFiles(dbPath);
    if (fileMeta?.hasSidecars) {
      throw new Error("sqlite_sidecars_present");
    }
  }
  if (forceTempCopy === true || tempCopyFallback && needsTempCopyForSqlite(dbPath, { platform })) {
    return withTempCopyDb(dbPath, fn, DbCtor, timeout, tmpDir);
  }
  const options = { readOnly: true, timeout };
  if (fileMeta === void 0) {
    fileMeta = meta !== void 0 ? meta : inspectSqliteFiles(dbPath);
  }
  let db = null;
  let usedImmutable = false;
  if (immutable && fileMeta && !fileMeta.hasSidecars) {
    const location = pathToFileURL(dbPath);
    location.searchParams.set("immutable", "1");
    try {
      db = new DbCtor(location, options);
      usedImmutable = true;
    } catch (error) {
      if (!walTolerant) throw error;
    }
  } else if (!walTolerant && fileMeta?.hasSidecars) {
    throw new Error("sqlite_sidecars_present");
  }
  try {
    if (usedImmutable) {
      try {
        return fn(db);
      } catch (error) {
        if (!walTolerant || !SQLITE_RETRYABLE_RE.test(String(error?.message || ""))) throw error;
        try {
          db.close();
        } catch {
        }
        db = null;
      }
    }
    if (!db) {
      try {
        db = new DbCtor(dbPath, options);
        db.exec(`PRAGMA busy_timeout = ${timeout}`);
      } catch (error) {
        if (tempCopyFallback === true && fileMeta) {
          try {
            db?.close();
          } catch {
          }
          db = null;
          return withTempCopyDb(dbPath, fn, DbCtor, timeout, tmpDir);
        }
        throw error;
      }
    }
    return fn(db);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
      }
    }
  }
}

// core/shared/anchor-paths.mjs
var CHARTER_ID_PREFIXES = Object.freeze({
  distilledMilestone: "dms:",
  userMilestone: "ms:u:",
  fallbackMilestone: "fb:",
  distilledGuardrail: "dgrd:",
  userGuardrail: "grd:u:",
  autoGuardrail: "grd:",
  legacyInvariant: "inv:",
  distilledTombstone: "dtomb:",
  userTombstone: "tomb:u:",
  supersededDecision: "sup:",
  decision: "dec:"
});
var CONSENT_TTL_MS = 30 * 60 * 1e3;
var realpathNative2 = fs3.realpathSync.native || fs3.realpathSync;
function sha1Short2(text) {
  return sha1Short(text || "", 16);
}
function resolveAnchorPaths(opts = {}) {
  const hasExplicitAntigravityDir = typeof opts.antigravityDir === "string" && opts.antigravityDir.trim().length > 0;
  const defaultRoot = hasExplicitAntigravityDir ? opts.antigravityDir : process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || path4.join(os3.homedir(), ".gemini", "antigravity");
  const stateDir = opts.stateDir || (hasExplicitAntigravityDir ? "" : process.env.ANTI_CLAUDE_STATE_DIR) || path4.join(defaultRoot, "anti-claude");
  const conversationsDir = opts.conversationsDir || (hasExplicitAntigravityDir ? "" : process.env.ANTI_CLAUDE_CONVERSATIONS_DIR) || path4.join(defaultRoot, "conversations");
  const brainDir = opts.brainDir || (hasExplicitAntigravityDir ? "" : process.env.ANTI_CLAUDE_BRAIN_DIR) || path4.join(defaultRoot, "brain");
  const inferredRoot = hasExplicitAntigravityDir ? opts.antigravityDir : process.env.ANTI_CLAUDE_ANTIGRAVITY_DIR || (opts.brainDir ? path4.dirname(opts.brainDir) : opts.conversationsDir ? path4.dirname(opts.conversationsDir) : opts.stateDir ? path4.dirname(opts.stateDir) : process.env.ANTI_CLAUDE_STATE_DIR ? path4.dirname(process.env.ANTI_CLAUDE_STATE_DIR) : defaultRoot);
  const annotationsDir = opts.annotationsDir || (hasExplicitAntigravityDir ? "" : process.env.ANTI_CLAUDE_ANNOTATIONS_DIR) || path4.join(inferredRoot, "annotations");
  return {
    antigravityDir: inferredRoot,
    stateDir,
    conversationsDir,
    brainDir,
    annotationsDir,
    prefsFile: opts.studioPrefsFile || path4.join(stateDir, "studio-prefs.json"),
    userConfigFile: opts.userConfigFile || path4.join(stateDir, "user", "config.json"),
    proposalsDir: opts.proposalsDir || path4.join(stateDir, "anchor-proposals"),
    pendingWritesDir: opts.pendingWritesDir || path4.join(stateDir, "anchor-pending-writes"),
    anchorsDataDir: opts.anchorsDataDir || (opts.pluginDataDir && !opts.stateDir ? opts.pluginDataDir : path4.join(stateDir, "anchors-data")),
    pluginDataDir: opts.pluginDataDir || (hasExplicitAntigravityDir ? "" : process.env.PLUGIN_DATA) || path4.join(stateDir, "anchors-data"),
    opusProposalsDir: opts.opusProposalsDir || path4.join(stateDir, "opus-gate-proposals")
  };
}
function isZhUiConfigured(paths, opts = {}) {
  if (opts?.lang === "zh") return true;
  if (opts?.lang === "en") return false;
  const prefsFile = opts?.studioPrefsFile || paths?.prefsFile || (paths?.stateDir ? path4.join(paths.stateDir, "studio-prefs.json") : "");
  const prefs = prefsFile ? readJsonSafe(prefsFile, null) : null;
  const userConfigFile = opts?.userConfigFile || paths?.userConfigFile || (paths?.stateDir ? path4.join(paths.stateDir, "user", "config.json") : "");
  const cfg = userConfigFile ? readJsonSafe(userConfigFile, null) : null;
  const hasPrefsI18n = typeof prefs?.uiModules?.i18n === "boolean";
  const hasCfgI18n = typeof cfg?.modules?.i18n === "boolean";
  if (hasPrefsI18n && hasCfgI18n) {
    const uiUpdatedAt = Number(prefs?.uiPrefsUpdatedAt || 0);
    if (uiUpdatedAt > 0) {
      try {
        const st = fs3.statSync(userConfigFile, { throwIfNoEntry: false });
        if (st && st.mtimeMs > uiUpdatedAt + 500) return Boolean(cfg.modules.i18n);
      } catch {
      }
      return Boolean(prefs.uiModules.i18n);
    }
    return Boolean(cfg.modules.i18n);
  }
  if (hasPrefsI18n) return Boolean(prefs.uiModules.i18n);
  if (hasCfgI18n) return Boolean(cfg.modules.i18n);
  return false;
}
function isAnchorsEnabled(prefsFile) {
  const raw = readJsonSafe(prefsFile, null);
  return raw?.anchorsMode !== "off";
}
function isSafeBoundedRegex(pattern) {
  if (typeof pattern !== "string" || !pattern || pattern.length > 384) return false;
  if (/\([^)]*[+*][^)]*\)[+*?]/.test(pattern)) return false;
  return true;
}
function findFastUpwardLocks(startDir) {
  if (!startDir || typeof startDir !== "string") return null;
  let cur = path4.resolve(startDir);
  for (let depth = 0; depth < 16; depth += 1) {
    const locksCandidate = path4.join(cur, ".agents", "locks.json");
    if (fs3.existsSync(locksCandidate)) {
      const parsed = readJsonSafe(locksCandidate, null);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { locks: parsed, locksRoot: cur };
      }
    }
    const gitEntry = path4.join(cur, ".git");
    if (fs3.existsSync(gitEntry)) {
      try {
        const st = fs3.statSync(gitEntry);
        if (st.isFile()) {
          const gitPtr = fs3.readFileSync(gitEntry, "utf8").trim();
          const m = gitPtr.match(/^gitdir:\s*(.+)$/i);
          if (m) {
            const wtGitDir = path4.resolve(cur, m[1].trim());
            const commonCandidate = path4.resolve(wtGitDir, "..", "..");
            if (path4.basename(commonCandidate) === ".git") {
              const mainRoot = path4.dirname(commonCandidate);
              const mainLocks = path4.join(mainRoot, ".agents", "locks.json");
              if (fs3.existsSync(mainLocks)) {
                const parsed = readJsonSafe(mainLocks, null);
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                  return { locks: parsed, locksRoot: mainRoot, topLevel: cur, mainRoot };
                }
              }
            }
          }
        }
      } catch {
      }
      break;
    }
    const parent = path4.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}
function normalizeLocksSchema(locks) {
  if (!locks || typeof locks !== "object") {
    return { lockedFiles: [], paramLocks: [], bannedPatterns: [] };
  }
  const lockedFiles = [
    ...Array.isArray(locks.lockedFiles) ? locks.lockedFiles : [],
    ...Array.isArray(locks.locked_files) ? locks.locked_files : []
  ];
  const paramLocks = [
    ...Array.isArray(locks.paramLocks) ? locks.paramLocks : [],
    ...Array.isArray(locks.param_locks) ? locks.param_locks : []
  ];
  const rawBanned = [
    ...Array.isArray(locks.bannedPatterns) ? locks.bannedPatterns : [],
    ...Array.isArray(locks.tombstone_rules) ? locks.tombstone_rules : []
  ];
  const bannedPatterns = rawBanned.map((b) => {
    const scope = typeof b?.scope === "string" ? b.scope.trim() : "";
    const defaultApplies = scope && /sanitization/i.test(scope) ? ["file"] : ["shell"];
    const appliesTo = Array.isArray(b?.appliesTo) ? b.appliesTo.map((x) => String(x || "").toLowerCase()) : Array.isArray(b?.applies_to) ? b.applies_to.map((x) => String(x || "").toLowerCase()) : defaultApplies;
    const rawExclude = Array.isArray(b?.excludeFiles) ? b.excludeFiles : Array.isArray(b?.exclude_files) ? b.exclude_files : [];
    const excludeFiles = rawExclude.map((x) => {
      const norm = String(x || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
      return CASE_INSENSITIVE_FS ? norm.toLowerCase() : norm;
    }).filter(Boolean);
    return {
      id: b?.id || "",
      scope,
      appliesTo,
      excludeFiles,
      pattern: b?.pattern || "",
      flags: b?.flags || "",
      quote: b?.quote || b?.message || "",
      source: b?.source || b?.provenance || "",
      reopenIf: b?.reopenIf || b?.reopen_if || ""
    };
  });
  return { lockedFiles, paramLocks, bannedPatterns };
}
function resolveExistingPrefixRealpath(targetPath) {
  let cur = path4.resolve(targetPath);
  const tail = [];
  while (!fs3.existsSync(cur)) {
    const parent = path4.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path4.basename(cur));
    cur = parent;
  }
  let realBase = cur;
  try {
    realBase = realpathNative2(cur);
  } catch {
  }
  return tail.length > 0 ? path4.join(realBase, ...tail) : realBase;
}
function normalizeRelCompare(absTarget, rootDir) {
  const realT = resolveExistingPrefixRealpath(absTarget);
  const realR = resolveExistingPrefixRealpath(rootDir);
  const rel = path4.relative(realR, realT).replace(/\\/g, "/");
  return CASE_INSENSITIVE_FS ? rel.toLowerCase() : rel;
}
function isInsideDirPath(absTarget, baseDir) {
  if (!absTarget || !baseDir) return false;
  const realT = resolveExistingPrefixRealpath(absTarget);
  const realB = resolveExistingPrefixRealpath(baseDir);
  const a = CASE_INSENSITIVE_FS ? realT.toLowerCase() : realT;
  const b = CASE_INSENSITIVE_FS ? realB.toLowerCase() : realB;
  const rel = path4.relative(b, a);
  return rel === "" || !rel.startsWith("..") && !path4.isAbsolute(rel);
}
function resolveProjectShellLocksMode(startDir, stateDir) {
  if (!startDir || !stateDir) return "hook";
  const policy = readJsonSafe(path4.join(stateDir, "git-workflow-policy.json"));
  if (!policy?.projects || typeof policy.projects !== "object") return "hook";
  const roots = findGitRootsNoSpawn(startDir);
  if (!roots) return "hook";
  const { entry } = findMatchingProjectEntry(policy.projects, roots);
  if (!entry && isInsideDirPath(roots.mainRoot, path4.join(os3.homedir(), "Research"))) return "launcher";
  return resolveProjectGates(entry).shellLocks;
}
function matchesShellScope(scope, cmd) {
  const s = String(scope || "").trim().toLowerCase();
  if (!s || s === "global" || s === "all" || s === "cluster" || s === "shell" || s === "any") return true;
  const cmdLower = String(cmd || "").toLowerCase();
  const tokens = s.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  if (tokens.length === 0) return true;
  return tokens.some((tok) => cmdLower.includes(tok));
}
function hasValidLockedFileConsent(state, lockKey, now) {
  const map = state?.approvedLocks && typeof state.approvedLocks === "object" ? state.approvedLocks : null;
  if (!map) return false;
  const ts = Number(map[lockKey] || 0);
  return ts > 0 && now - ts < CONSENT_TTL_MS;
}
var READONLY_INSPECTION_BINS = /* @__PURE__ */ new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "diff",
  "stat",
  "du",
  "pwd",
  "which",
  "jq"
]);
function isReadOnlyShellInspection(rawCmd) {
  const cmd = String(rawCmd || "").trim();
  if (!cmd) return true;
  if (/[>`]|(?:\$\()|&\s*$/.test(cmd)) return false;
  const parts = cmd.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return true;
  for (const seg of parts) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const bin = path4.basename(tokens[0]).toLowerCase();
    if (bin === "git") {
      const sub = tokens.find((t, idx) => idx > 0 && !t.startsWith("-")) || "";
      if (!/^(?:status|diff|log|show|ls-files|rev-parse|branch|worktree)$/.test(sub)) return false;
      if (sub === "branch" && tokens.some((t) => /^-[dDmMcC]/.test(t))) return false;
      if (sub === "worktree" && !tokens.includes("list")) return false;
      continue;
    }
    if (!READONLY_INSPECTION_BINS.has(bin)) return false;
  }
  return true;
}
function loadConvAnchorState(pluginDataDir, cid, fallbackAnchorsDataDir = "") {
  const defaultState = {
    byteOffset: 0,
    transcriptCheckpoints: 0,
    lastNudgedCompactionGen: 0,
    loopSig: "",
    loopCount: 0,
    escalatedLoopSigs: []
  };
  if (!cid) return { stateFile: "", state: defaultState };
  const stateFile = path4.join(pluginDataDir, `${cid}.json`);
  const existing = readJsonSafe(stateFile, null);
  const merged = existing && typeof existing === "object" ? { ...defaultState, ...existing } : { ...defaultState };
  if (fallbackAnchorsDataDir && path4.resolve(fallbackAnchorsDataDir) !== path4.resolve(pluginDataDir)) {
    const daemonData = readJsonSafe(path4.join(fallbackAnchorsDataDir, `${cid}.json`), null);
    if (daemonData && typeof daemonData === "object") {
      if (!merged.retiredParentSchedules?.toCid && daemonData.retiredParentSchedules?.toCid) {
        merged.retiredParentSchedules = daemonData.retiredParentSchedules;
      }
      if (merged.pendingDiscussionGate === void 0 && daemonData.pendingDiscussionGate) {
        merged.pendingDiscussionGate = daemonData.pendingDiscussionGate;
      }
    }
  }
  return { stateFile, state: merged };
}
function readCompactionGenerationCount(cid, opts = {}) {
  const safeCid = getSafeCid(cid);
  if (!safeCid) return 0;
  const { conversationsDir } = resolveAnchorPaths(opts);
  const dbPath = path4.join(conversationsDir, `${safeCid}.db`);
  if (!fs3.existsSync(dbPath) || !getDatabaseSync()) return 0;
  try {
    return withReadOnlyDb(dbPath, (db) => {
      try {
        return Number(db.prepare("SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 23 AND status > 0 AND status <= 3").get()?.cnt || 0);
      } catch {
        return Number(db.prepare("SELECT COUNT(*) AS cnt FROM steps WHERE step_type = 23").get()?.cnt || 0);
      }
    }, { timeoutMs: 40 });
  } catch {
    return 0;
  }
}
export {
  CASE_INSENSITIVE_FS,
  CHARTER_ID_PREFIXES,
  CONSENT_TTL_MS,
  findFastUpwardLocks,
  findGitRootsNoSpawn,
  getSafeCid,
  hasValidLockedFileConsent,
  isAnchorsEnabled,
  isInsideDirPath,
  isReadOnlyShellInspection,
  isSafeBoundedRegex,
  isZhUiConfigured,
  loadConvAnchorState,
  matchesShellScope,
  normalizeLocksSchema,
  normalizeRelCompare,
  readCompactionGenerationCount,
  readJsonSafe,
  redactSensitiveText,
  renameWithWinRetry,
  resolveAnchorPaths,
  resolveExistingPrefixRealpath,
  resolveProjectShellLocksMode,
  sha1Short2 as sha1Short,
  writeJsonAtomic as writeAtomicJson,
  writeAtomicUtf8 as writeAtomicText
};
