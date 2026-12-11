// @generated from core/shared@0220ef2103f9b675ad804621ad098b4e32c7ab14 DO NOT EDIT
// core/shared/git-paths.mjs
import fs2 from "node:fs";
import os from "node:os";
import path from "node:path";

// core/shared/fs-atomic.mjs
import fs from "node:fs";
function readJsonSafe(filePath, fallback = null, fsImpl = fs) {
  try {
    return filePath ? JSON.parse(fsImpl.readFileSync(filePath, "utf8")) : fallback;
  } catch {
    return fallback;
  }
}
var RETRY_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

// core/shared/git-paths.mjs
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
  const resolved = path.resolve(String(p || ""));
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
  const pathMod = platform === "win32" ? path.win32 : path;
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

// core/shared/cid.mjs
import { createHash } from "node:crypto";
function sha1Short(text, n = 12) {
  return createHash("sha1").update(String(text ?? "")).digest("hex").slice(0, n);
}

// core/shared/proto-wire.mjs
function parseProtoFields(buf) {
  const out = /* @__PURE__ */ new Map();
  if (!buf) return out;
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  const len = bytes.length;
  let pos = 0;
  const readVarint = () => {
    let result = 0;
    let shift = 0;
    while (pos < len) {
      const b = bytes[pos++];
      result += (b & 127) * Math.pow(2, shift);
      if ((b & 128) === 0) return result;
      shift += 7;
      if (shift > 53) {
        while (pos < len && (bytes[pos++] & 128) !== 0) {
        }
        return result;
      }
    }
    return result;
  };
  while (pos < len) {
    const tag = readVarint();
    if (!tag) break;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      let arr = out.get(fieldNo);
      if (!arr) {
        arr = [];
        out.set(fieldNo, arr);
      }
      arr.push(readVarint());
    } else if (wireType === 1) {
      if (pos + 8 > len) break;
      pos += 8;
    } else if (wireType === 2) {
      const subLen = readVarint();
      if (subLen < 0 || pos + subLen > len) break;
      let arr = out.get(fieldNo);
      if (!arr) {
        arr = [];
        out.set(fieldNo, arr);
      }
      arr.push(bytes.subarray(pos, pos + subLen));
      pos += subLen;
    } else if (wireType === 5) {
      if (pos + 4 > len) break;
      pos += 4;
    } else {
      break;
    }
  }
  return out;
}
function parseProtoFieldsLast(buf) {
  const out = /* @__PURE__ */ new Map();
  for (const [fieldNo, vals] of parseProtoFields(buf).entries()) {
    if (vals.length > 0) out.set(fieldNo, vals[vals.length - 1]);
  }
  return out;
}
export {
  findGitRootsNoSpawn,
  findMatchingProjectEntry,
  normalizePolicyKey,
  parseProtoFieldsLast,
  readJsonSafe,
  resolveProjectGates,
  sha1Short
};
