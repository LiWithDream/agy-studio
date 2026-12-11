// @generated from core/shared@bdcb036f233343073ae6afaf60267f1cfaba9a1c DO NOT EDIT
// core/shared/codex-core.mjs
import { execFileSync, spawn as spawn2, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

// core/shared/codex-process.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
var DEFAULT_KILL_GRACE_MS = 1500;
function resolveCodexExecutable(codexBin = "codex", opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const fsMod = opts.fsMod || fs;
  const rawBin = String(codexBin || "codex").trim() || "codex";
  const envBin = typeof env.CODEX_BIN === "string" ? env.CODEX_BIN.trim() : "";
  if (platform !== "win32") return rawBin === "codex" && envBin ? envBin : rawBin;
  const pathMod = path.win32;
  const firstExisting = (list) => list.find((c) => {
    try {
      return fsMod.existsSync(c);
    } catch {
      return false;
    }
  });
  if (rawBin === "codex" && envBin && firstExisting([envBin])) return envBin;
  if (rawBin.includes("\\") || rawBin.includes("/") || /\.(?:exe|cmd|bat|com)$/i.test(rawBin)) return rawBin;
  const pathDirs = String(env.PATH || env.Path || "").split(";").map((d) => d.trim()).filter(Boolean);
  const localAppData = String(env.LOCALAPPDATA || "").trim();
  const appData = String(env.APPDATA || "").trim();
  const exeCandidates = localAppData ? [pathMod.join(localAppData, "Programs", "codex", `${rawBin}.exe`), pathMod.join(localAppData, "OpenAI", "Codex", `${rawBin}.exe`), pathMod.join(localAppData, "npm", `${rawBin}.exe`)] : [];
  for (const dir of pathDirs) exeCandidates.push(pathMod.join(dir, `${rawBin}.exe`));
  const foundExe = firstExisting(exeCandidates);
  if (foundExe) return foundExe;
  const shimCandidates = pathDirs.flatMap((dir) => [pathMod.join(dir, `${rawBin}.cmd`), pathMod.join(dir, `${rawBin}.bat`)]);
  if (appData) shimCandidates.push(pathMod.join(appData, "npm", `${rawBin}.cmd`));
  return firstExisting(shimCandidates) || rawBin;
}
function quoteWinCmdToken(arg) {
  const s = String(arg);
  if (!s) return '""';
  if (!/[\s"&|<>()^%!']/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}
function resolveCodexSpawnSpec(codexBin = "codex", args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const resolvedBin = resolveCodexExecutable(codexBin, opts);
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(resolvedBin)) {
    const comSpec = env.ComSpec || env.COMSPEC || "cmd.exe";
    const cmdLine = [quoteWinCmdToken(resolvedBin), ...args.map(quoteWinCmdToken)].join(" ");
    return { command: comSpec, args: ["/d", "/s", "/c", `"${cmdLine}"`], spawnOptsPatch: { windowsVerbatimArguments: true }, resolvedBin, usedCmdShim: true };
  }
  return { command: resolvedBin, args, spawnOptsPatch: {}, resolvedBin, usedCmdShim: false };
}
function killProcessTree(pid, opts = {}) {
  const platform = opts.platform || process.platform;
  const killFn = opts.killFn || process.kill;
  const spawnFn = opts.spawnFn || spawn;
  const graceMs = Number.isFinite(opts.killGraceMs) ? Math.max(0, opts.killGraceMs) : DEFAULT_KILL_GRACE_MS;
  const child = opts.child || null;
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve({ killed: false, reason: "invalid_pid" });
  if (platform === "win32") {
    const isAliveWin = () => defaultIsPidAlive(pid, killFn);
    return new Promise((resolve) => {
      let settled = false, timer = null;
      const done = (detail) => {
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(detail);
        }
      };
      try {
        const killer = spawnFn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer?.once?.("close", (code) => {
          if (code === 0) return done({ killed: true, method: "taskkill", code: 0 });
          if (!isAliveWin()) return done({ killed: true, method: "already_exited", code });
          done({ killed: false, method: "taskkill_failed", reason: "taskkill_failed", code });
        });
        killer?.once?.("error", () => {
          try {
            killFn(pid, "SIGTERM");
          } catch {
          }
          done(isAliveWin() ? { killed: false, method: "taskkill_error", reason: "taskkill_error" } : { killed: true, method: "kill_fallback" });
        });
        timer = setTimeout(() => {
          done(isAliveWin() ? { killed: false, method: "taskkill_timeout", reason: "taskkill_timeout" } : { killed: true, method: "already_exited" });
        }, Math.max(200, graceMs));
      } catch {
        try {
          killFn(pid, "SIGTERM");
        } catch {
        }
        done(isAliveWin() ? { killed: false, method: "taskkill_error", reason: "taskkill_error" } : { killed: true, method: "kill_fallback" });
      }
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (detail) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child?.removeListener?.("close", onChildClose);
      resolve(detail);
    };
    const onChildClose = () => finish({ killed: true, method: "sigterm_group" });
    child?.once?.("close", onChildClose);
    const sendGroupOrPid = (sig) => {
      try {
        killFn(-pid, sig);
        return "group";
      } catch (err) {
        if (err?.code === "ESRCH") return "gone";
        try {
          killFn(pid, sig);
          return "pid";
        } catch (err2) {
          return err2?.code === "ESRCH" ? "gone" : "failed";
        }
      }
    };
    if (sendGroupOrPid("SIGTERM") === "gone") return finish({ killed: true, method: "already_exited" });
    timer = setTimeout(() => {
      const res = sendGroupOrPid("SIGKILL");
      finish({
        killed: res !== "failed",
        method: res === "gone" ? "sigterm_group" : res === "failed" ? "sigkill_failed" : "sigkill_escalation",
        ...res === "failed" ? { reason: "sigkill_failed" } : {}
      });
    }, graceMs);
  });
}
function defaultIsPidAlive(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

// core/shared/fs-atomic.mjs
import fs2 from "node:fs";
function readJsonSafe(filePath, fallback = null, fsImpl = fs2) {
  try {
    return filePath ? JSON.parse(fsImpl.readFileSync(filePath, "utf8")) : fallback;
  } catch {
    return fallback;
  }
}
var RETRY_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

// core/shared/git-paths.mjs
import fs3 from "node:fs";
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
var realpathNative = fs3.realpathSync.native || fs3.realpathSync;
var LOCK_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
function gitPathKey(value, platform) {
  const key = value.replace(/\\/g, "/");
  return platform === "win32" || platform === "darwin" ? key.toLowerCase() : key.replace(/^[A-Z]:(?=\/)/, (letter) => letter.toLowerCase());
}
function inspectGitMarkerNoSpawn(startDir, { stopAtHome = false, homeDir = "", fsImpl = fs3, platform = process.platform, maxDepth = 20 } = {}) {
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
function verifyLinkedWorktree(roots, { fsImpl = fs3, platform = process.platform } = {}) {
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

// core/shared/codex-core.mjs
import fs4 from "node:fs";
import os2 from "node:os";
import path3 from "node:path";
var OFFICIAL_OPENAI_HOSTS = /* @__PURE__ */ new Set(["api.openai.com", "chatgpt.com"]);
var ALLOWED_PROVIDER_FIELDS = /* @__PURE__ */ new Set(["base_url", "wire_api", "name"]);
var ALLOWED_TOP_FIELDS = /* @__PURE__ */ new Set(["model", "model_provider", "model_reasoning_effort", "profile", "openai_base_url", "base_url"]);
var ALLOWED_PROFILE_FIELDS = /* @__PURE__ */ new Set(["model", "model_provider", "model_reasoning_effort"]);
var PROTECTED_WORKFLOW_MODES = /* @__PURE__ */ new Set(["worktree-only", "protect-main"]);
var PROTECTED_BRANCH_RE = /^(?:main|master|release\/.+)$/i;
var PROTECTED_PATH_PATTERNS = Object.freeze([
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)\.githooks(?:\/|$)/i,
  /(?:^|\/)\.agents(?:\/|$)/i,
  /(?:^|\/)AGENTS\.md$/i,
  /(?:^|\/)GEMINI\.md$/i
]);
function isProtectedPath(relPath) {
  const norm = String(relPath || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!norm) return false;
  return PROTECTED_PATH_PATTERNS.some((re) => re.test(norm));
}
function stripTomlComment(line) {
  let quote = "";
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = "";
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}
function splitTomlDottedPath(raw) {
  const parts = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        cur += raw[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ".") {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
function parseTomlStringValue(raw) {
  const s = String(raw || "").trim();
  if (!s || s.startsWith('"""') || s.startsWith("'''")) return null;
  if (s.startsWith("'")) {
    const end = s.indexOf("'", 1);
    return end === -1 ? null : s.slice(1, end);
  }
  if (s.startsWith('"')) {
    let out = "";
    for (let i = 1; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === "\\" && i + 1 < s.length) {
        const next = s[i + 1];
        out += next === "n" ? "\n" : next === "t" ? "	" : next === "r" ? "\r" : next;
        i += 1;
        continue;
      }
      if (ch === '"') return out;
      out += ch;
    }
  }
  return null;
}
function splitTopLevelCommas(inner) {
  const items = [];
  let cur = "", quote = "", escaped = false, depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote === '"') {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = "";
      continue;
    }
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      if (cur.trim()) items.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}
function parseTomlInlineTable(rawVal) {
  const s = String(rawVal || "").trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  const out = {};
  for (const entry of splitTopLevelCommas(s.slice(1, -1))) {
    const eqIdx = entry.indexOf("=");
    if (eqIdx <= 0) continue;
    const keyParts = splitTomlDottedPath(entry.slice(0, eqIdx).trim());
    const strVal = parseTomlStringValue(entry.slice(eqIdx + 1).trim());
    if (keyParts.length === 1 && strVal !== null) out[keyParts[0]] = strVal;
  }
  return out;
}
function parseTomlSectionHeader(trimmed) {
  if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) return { kind: "array", parts: [] };
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  return { kind: "table", parts: splitTomlDottedPath(trimmed.slice(1, -1).trim()) };
}
function countBracketDelta(str) {
  let quote = "", escaped = false, delta = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = "";
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") delta += 1;
    else if (ch === "]" || ch === "}") delta -= 1;
  }
  return delta;
}
function assignParsedEntry(result, pathParts, rawVal) {
  if (pathParts.length === 0) return;
  const inlineObj = rawVal.startsWith("{") && rawVal.endsWith("}") ? parseTomlInlineTable(rawVal) : null;
  const strVal = inlineObj ? null : parseTomlStringValue(rawVal);
  if (pathParts.length === 1 && strVal !== null && ALLOWED_TOP_FIELDS.has(pathParts[0])) {
    result[pathParts[0]] = strVal;
    return;
  }
  const bucketName = pathParts[0] === "model_providers" ? "model_providers" : pathParts[0] === "profiles" ? "profiles" : null;
  const allowedFields = bucketName === "model_providers" ? ALLOWED_PROVIDER_FIELDS : ALLOWED_PROFILE_FIELDS;
  if (!bucketName || !pathParts[1]) return;
  const key = pathParts[1];
  if (!result[bucketName][key]) result[bucketName][key] = {};
  if (pathParts.length === 2 && inlineObj) {
    for (const [k, v] of Object.entries(inlineObj)) if (allowedFields.has(k)) result[bucketName][key][k] = v;
  } else if (pathParts.length === 3 && strVal !== null && allowedFields.has(pathParts[2])) {
    result[bucketName][key][pathParts[2]] = strVal;
  }
}
function parseCodexConfigToml(tomlText) {
  const result = { model: null, model_provider: null, model_reasoning_effort: null, profile: null, openai_base_url: null, base_url: null, model_providers: {}, profiles: {} };
  if (typeof tomlText !== "string" || !tomlText.trim()) return result;
  const lines = tomlText.replace(/^\uFEFF/, "").split(/\r?\n/);
  let sectionPrefix = [], inOtherSection = false, multilineDepth = 0, pendingTableParts = null, pendingTableBuf = "";
  for (const rawLine of lines) {
    const clean = stripTomlComment(rawLine).trim();
    if (!clean) continue;
    if (pendingTableParts) {
      pendingTableBuf += ` ${clean}`;
      multilineDepth = Math.max(0, multilineDepth + countBracketDelta(clean));
      if (multilineDepth === 0) {
        assignParsedEntry(result, pendingTableParts, pendingTableBuf.trim());
        pendingTableParts = null;
        pendingTableBuf = "";
      }
      continue;
    }
    if (multilineDepth > 0) {
      multilineDepth = Math.max(0, multilineDepth + countBracketDelta(clean));
      continue;
    }
    const header = parseTomlSectionHeader(clean);
    if (header) {
      inOtherSection = false;
      if (header.kind === "table" && (header.parts[0] === "model_providers" || header.parts[0] === "profiles")) {
        sectionPrefix = header.parts.slice(0, 2);
        if (header.parts.length === 2) {
          const bucket = header.parts[0] === "model_providers" ? result.model_providers : result.profiles;
          if (!bucket[header.parts[1]]) bucket[header.parts[1]] = {};
        } else if (header.parts.length > 2) inOtherSection = true;
      } else {
        sectionPrefix = [];
        inOtherSection = true;
      }
      continue;
    }
    if (inOtherSection) continue;
    const eqIdx = clean.indexOf("=");
    if (eqIdx <= 0) continue;
    const keyParts = splitTomlDottedPath(clean.slice(0, eqIdx).trim());
    const fullParts = sectionPrefix.length > 0 ? [...sectionPrefix, ...keyParts] : keyParts;
    const rawVal = clean.slice(eqIdx + 1).trim();
    if ((rawVal.startsWith("[") || rawVal.startsWith("{")) && countBracketDelta(rawVal) > 0) {
      multilineDepth = countBracketDelta(rawVal);
      if (rawVal.startsWith("{")) {
        pendingTableParts = fullParts;
        pendingTableBuf = rawVal;
      }
      continue;
    }
    assignParsedEntry(result, fullParts, rawVal);
  }
  if (result.profile && result.profiles[result.profile]) {
    const prof = result.profiles[result.profile];
    if (prof.model) result.model = prof.model;
    if (prof.model_provider) result.model_provider = prof.model_provider;
    if (prof.model_reasoning_effort) result.model_reasoning_effort = prof.model_reasoning_effort;
  }
  return result;
}
function isWinStylePath(p) {
  return typeof p === "string" && (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\"));
}
function resolvePolicyPaths(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const homeDir = opts.homeDir || env.HOME || env.USERPROFILE || os2.homedir();
  const useWinPaths = platform === "win32" || isWinStylePath(homeDir) || isWinStylePath(opts.codexHome) || isWinStylePath(opts.stateDir);
  const pathMod = useWinPaths ? path3.win32 : path3.posix;
  const codexHome = pathMod.resolve(opts.codexHome || env.CODEX_HOME || pathMod.join(homeDir, ".codex"));
  const stateDir = pathMod.resolve(
    opts.stateDir || env.ANTI_CLAUDE_STATE_DIR || pathMod.join(homeDir, ".gemini", "antigravity", "anti-claude")
  );
  return { homeDir, codexHome, stateDir, platform, pathMod };
}
function readCodexConfig(opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs4;
  const { codexHome, pathMod } = resolvePolicyPaths(opts);
  const configPath = pathMod.join(codexHome, "config.toml");
  try {
    if (!fsMod.existsSync(configPath)) return { exists: false, configPath, config: parseCodexConfigToml("") };
    return { exists: true, configPath, config: parseCodexConfigToml(fsMod.readFileSync(configPath, "utf8")) };
  } catch (err) {
    return { exists: false, configPath, config: parseCodexConfigToml(""), readError: String(err?.message || err) };
  }
}
function isOfficialOpenAiHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  return Boolean(host) && (OFFICIAL_OPENAI_HOSTS.has(host) || host.endsWith(".openai.com"));
}
function inspectUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname ? parsed.hostname.toLowerCase() : null;
    return { valid: true, host, isOfficial: parsed.protocol === "https:" && isOfficialOpenAiHost(host) };
  } catch {
    return { valid: false, host: null, isOfficial: false };
  }
}
function classifyCodexTransport(config, opts = {}) {
  const env = opts.env || process.env;
  const rawProvider = String(config?.model_provider || "").trim();
  const providerId = rawProvider || "openai";
  const isDefaultOpenAiProvider = providerId.toLowerCase() === "openai";
  const providerDef = config?.model_providers?.[providerId] || {};
  const envBase = String(env.OPENAI_BASE_URL || "").trim();
  const configBase = String(providerDef.base_url || config?.openai_base_url || config?.base_url || "").trim();
  const effectiveBase = envBase || configBase || null;
  const envCheck = envBase ? inspectUrl(envBase) : null;
  const baseCheck = effectiveBase ? inspectUrl(effectiveBase) : null;
  const isThirdPartyRelay = !isDefaultOpenAiProvider || Boolean(envCheck && !envCheck.isOfficial) || Boolean(baseCheck && !baseCheck.isOfficial);
  return {
    providerId,
    providerName: providerDef.name || (isDefaultOpenAiProvider ? "OpenAI" : providerId),
    baseUrl: effectiveBase,
    wireApi: providerDef.wire_api || null,
    host: baseCheck?.host || null,
    isThirdPartyRelay
  };
}
function expandHomePrefix(rawPath, homeDir, pathMod) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  if (s === "~") return homeDir;
  if (s.startsWith("~/") || s.startsWith("~\\")) return pathMod.join(homeDir, s.slice(2));
  return s;
}
function canonicalizePath(rawPath, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs4;
  const { homeDir, pathMod } = resolvePolicyPaths(opts);
  const expanded = expandHomePrefix(rawPath, homeDir, pathMod);
  if (!expanded) return "";
  const effectivePathMod = isWinStylePath(expanded) ? path3.win32 : pathMod;
  const resolved = effectivePathMod.resolve(expanded);
  try {
    if (typeof fsMod.realpathSync?.native === "function") return fsMod.realpathSync.native(resolved);
    if (typeof fsMod.realpathSync === "function") return fsMod.realpathSync(resolved);
  } catch {
  }
  return resolved;
}
function canonicalizeMaybeMissingPath(candidateAbs, fsMod = fs4, pathMod = path3) {
  const realFn = fsMod.realpathSync?.native || fsMod.realpathSync || null;
  if (!realFn) return candidateAbs;
  try {
    return realFn(candidateAbs);
  } catch {
    const suffix = [];
    let cur = candidateAbs;
    while (true) {
      if (typeof fsMod.lstatSync === "function") {
        try {
          if (fsMod.lstatSync(cur).isSymbolicLink()) return null;
        } catch {
        }
      }
      const parent = pathMod.dirname(cur);
      if (parent === cur) return candidateAbs;
      suffix.push(pathMod.basename(cur));
      cur = parent;
      try {
        return pathMod.join(realFn(cur), ...suffix.reverse());
      } catch {
      }
    }
  }
}
function isDriveOrFsRoot(canonicalPath, platform) {
  if (!canonicalPath) return true;
  if (platform === "win32" || isWinStylePath(canonicalPath)) {
    return /^[a-zA-Z]:[\\/]?$/.test(canonicalPath) || canonicalPath === "\\";
  }
  return canonicalPath === "/";
}
function isPathWithin(targetPath, baseDir, platform = process.platform) {
  if (!targetPath || !baseDir) return false;
  const useWin = platform === "win32" || isWinStylePath(targetPath) || isWinStylePath(baseDir);
  const pathMod = useWin ? path3.win32 : path3.posix;
  const norm = (p) => useWin ? String(p).replace(/\//g, "\\").toLowerCase() : String(p);
  const rel = pathMod.relative(norm(baseDir), norm(targetPath));
  return rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel);
}
function loadAllowedRepos(opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs4;
  const env = opts.env || process.env;
  const { stateDir, platform, pathMod } = resolvePolicyPaths(opts);
  const rawEntries = [];
  try {
    const prefsPath = pathMod.join(stateDir, "studio-prefs.json");
    if (fsMod.existsSync(prefsPath)) {
      const parsed = JSON.parse(fsMod.readFileSync(prefsPath, "utf8"));
      if (Array.isArray(parsed?.codexRelayAllowedRepos)) {
        for (const entry of parsed.codexRelayAllowedRepos) {
          if (typeof entry === "string" && entry.trim()) rawEntries.push(entry.trim());
        }
      }
    }
  } catch {
  }
  const envRaw = typeof env.AGY_CODEX_ALLOWED_REPOS === "string" ? env.AGY_CODEX_ALLOWED_REPOS.trim() : "";
  if (envRaw) {
    const splitter = platform === "win32" ? /[;,]/ : /[:,]/;
    for (const part of envRaw.split(splitter)) {
      if (part.trim()) rawEntries.push(part.trim());
    }
  }
  const seen = /* @__PURE__ */ new Set();
  const canonical = [];
  for (const raw of rawEntries) {
    const abs = canonicalizePath(raw, opts);
    if (!abs || isDriveOrFsRoot(abs, platform)) continue;
    const dedupKey = platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    canonical.push(abs);
  }
  return canonical;
}
function detectGitRoot(cwd, opts = {}) {
  const execFn = opts.execFileSyncFn || execFileSync;
  try {
    const out = execFn("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 3e3,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
    const root = String(out || "").trim();
    return root ? canonicalizePath(root, opts) : null;
  } catch {
    return null;
  }
}
function evaluateRepoAccess(targetCwd, opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs4;
  const { homeDir, pathMod, platform } = resolvePolicyPaths(opts);
  const { config } = readCodexConfig(opts);
  const transport = classifyCodexTransport(config, opts);
  if (typeof targetCwd !== "string" || !targetCwd.trim()) {
    return { allowed: false, code: "invalid_cwd", reason: "Target working directory (cwd) is required.", cwd: "", gitRoot: null, transport, matchedAllowlistEntry: null };
  }
  const canonicalCwd = canonicalizePath(targetCwd, opts);
  let isDir = false;
  try {
    isDir = Boolean(canonicalCwd && fsMod.statSync(canonicalCwd).isDirectory());
  } catch {
  }
  if (!isDir) {
    return { allowed: false, code: "invalid_cwd", reason: `Target directory does not exist or is not a directory: ${targetCwd}`, cwd: canonicalCwd || targetCwd, gitRoot: null, transport, matchedAllowlistEntry: null };
  }
  const gitRoot = detectGitRoot(canonicalCwd, opts);
  if (!transport.isThirdPartyRelay) {
    return { allowed: true, code: "allowed_official_openai", reason: "Official OpenAI direct transport; repository allowlist not required.", cwd: canonicalCwd, gitRoot, transport, matchedAllowlistEntry: null };
  }
  const allowlist = loadAllowedRepos(opts);
  const cwdMatch = allowlist.find((entry) => isPathWithin(canonicalCwd, entry, platform)) || null;
  let matchedAllowlistEntry = cwdMatch;
  const researchDir = pathMod.join(homeDir, "Research");
  const lexicalCwd = pathMod.resolve(expandHomePrefix(targetCwd, homeDir, pathMod));
  const inResearch = isPathWithin(lexicalCwd, researchDir, platform) || isPathWithin(canonicalCwd, canonicalizePath(researchDir, opts), platform);
  if (!matchedAllowlistEntry && !inResearch && allowlist.length > 0) {
    const gitOpts = { fsImpl: fsMod, platform };
    const roots = resolveCommonGitDir(canonicalCwd, gitOpts);
    if (roots?.isLinkedWorktree) {
      const primaryRoot = canonicalizePath(roots.mainRoot, opts);
      const primaryMatch = allowlist.find((entry) => isPathWithin(primaryRoot, entry, platform));
      if (primaryMatch && verifyLinkedWorktree(roots, gitOpts)) matchedAllowlistEntry = primaryMatch;
    }
  }
  if (matchedAllowlistEntry) {
    return { allowed: true, code: "allowed_relay_allowlisted", reason: `Repository allowlisted for third-party relay (${transport.providerId}: ${transport.baseUrl || "custom provider"}).`, cwd: canonicalCwd, gitRoot, transport, matchedAllowlistEntry };
  }
  const repoDisplay = gitRoot || canonicalCwd;
  return {
    allowed: false,
    code: "relay_repo_not_allowlisted",
    reason: `Blocked by third-party relay guard: provider '${transport.providerId}' (${transport.baseUrl || "custom/unset base_url"}) is treated as a non-OpenAI relay, and '${repoDisplay}' is not explicitly allowlisted (unlisted repos and ~/Research/** are never auto-allowed). To permit this repository, add '${repoDisplay}' to codexRelayAllowedRepos in AGY Studio Settings (studio-prefs.json) or set AGY_CODEX_ALLOWED_REPOS, or switch ~/.codex/config.toml to the official OpenAI direct endpoint.`,
    cwd: canonicalCwd,
    gitRoot,
    transport,
    matchedAllowlistEntry: null
  };
}
function isCodexExecEnabled({ env = process.env, stateDir, homeDir, platform, fsImpl = fs4, fsMod } = {}) {
  const fsUse = fsImpl || fsMod || fs4;
  const resolved = resolvePolicyPaths({ env, stateDir, homeDir, platform });
  const prefs = readJsonSafe(resolved.pathMod.join(resolved.stateDir, "studio-prefs.json"), null, fsUse);
  if (Boolean(prefs?.codexPluginEnabled) && Boolean(prefs?.codexExecEnabled)) return { enabled: true, source: "prefs" };
  if (String(env?.AGY_CODEX_EXEC_ENABLED || "").trim() === "1") return { enabled: true, source: "env" };
  return { enabled: false, source: "default" };
}
function normalizePolicyMatchKey(rawPath, policyOpts) {
  const p = canonicalizePath(rawPath, policyOpts).replace(/\\/g, "/").replace(/\/+$/, "");
  return policyOpts.platform === "win32" || policyOpts.platform === "darwin" ? p.toLowerCase() : p;
}
function resolveGitWorkflowGovernance(policyPath, { gitCommonDir, mainRoot, policyOpts }) {
  const policy = readJsonSafe(policyPath, null, policyOpts.fsMod);
  const validModes = /* @__PURE__ */ new Set(["observe", "protect-main", "worktree-only"]);
  const defaultMode = validModes.has(policy?.defaultMode) ? policy.defaultMode : "observe";
  const projects = policy?.projects && typeof policy.projects === "object" && !Array.isArray(policy.projects) ? policy.projects : {};
  const commonKey = normalizePolicyMatchKey(gitCommonDir, policyOpts);
  const mainKey = mainRoot ? normalizePolicyMatchKey(mainRoot, policyOpts) : "";
  let matched = null;
  for (const [key, entry] of Object.entries(projects)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const keyNorm = normalizePolicyMatchKey(key, policyOpts);
    const entryMainNorm = typeof entry.mainRoot === "string" && entry.mainRoot.trim() ? normalizePolicyMatchKey(entry.mainRoot, policyOpts) : "";
    if (keyNorm === commonKey) {
      matched = entry;
      break;
    }
    if (!matched && (mainKey && keyNorm === mainKey || mainKey && entryMainNorm === mainKey)) matched = entry;
  }
  const mode = validModes.has(matched?.mode) ? matched.mode : defaultMode;
  const extraBranches = Array.isArray(matched?.protectedBranches) ? matched.protectedBranches.filter((b) => typeof b === "string" && b.trim()) : [];
  return { mode, extraBranches };
}
function isBranchProtected(branch, extraBranches, platform) {
  if (PROTECTED_BRANCH_RE.test(branch)) return true;
  const fold = (s) => platform === "win32" || platform === "darwin" ? s.toLowerCase() : s;
  const b = fold(branch);
  return extraBranches.some((raw) => {
    const p = fold(raw.trim());
    if (!p) return false;
    return p.endsWith("/*") ? b.startsWith(p.slice(0, -1)) : b === p;
  });
}
function evaluateWorktreeIsolation({ cwd, allowNonWorktree = false, execFileSyncFn = execFileSync, fsImpl = fs4, fsMod, env = process.env, stateDir, homeDir, platform } = {}) {
  const fsUse = fsImpl || fsMod || fs4;
  const plat = platform || process.platform;
  const policyOpts = { env, stateDir, homeDir, platform: plat, fsMod: fsUse };
  const { pathMod, stateDir: resolvedStateDir } = resolvePolicyPaths(policyOpts);
  const fail = (code, reason, extra = {}) => ({ allowed: false, code, reason, worktreeRoot: null, branch: null, isLinkedWorktree: false, isProtectedRepo: false, ...extra });
  if (typeof cwd !== "string" || !cwd.trim()) return fail("not_a_git_repo", "Working directory (cwd) is required.");
  const canonicalCwd = canonicalizePath(cwd, policyOpts);
  let isDir = false;
  try {
    isDir = Boolean(canonicalCwd && fsUse.statSync(canonicalCwd).isDirectory());
  } catch {
  }
  if (!isDir) return fail("not_a_git_repo", `Target directory does not exist or is not a Git repository: ${cwd}`);
  const gitOpts = { encoding: "utf8", timeout: 3e3, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };
  let revLines = [];
  try {
    const out = execFileSyncFn("git", ["-C", canonicalCwd, "rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-dir", "--git-common-dir"], gitOpts);
    revLines = String(out || "").trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return fail("not_a_git_repo", `Target directory is not inside a Git work tree: ${canonicalCwd}`);
  }
  if (revLines[0] !== "true" || revLines.length < 4) return fail("not_a_git_repo", `Target directory is not inside a Git work tree: ${canonicalCwd}`);
  const worktreeRoot = canonicalizePath(revLines[1], policyOpts);
  const gitDir = canonicalizePath(pathMod.resolve(canonicalCwd, revLines[2]), policyOpts);
  const gitCommonDir = canonicalizePath(pathMod.resolve(canonicalCwd, revLines[3]), policyOpts);
  const isLinkedWorktree = plat === "win32" ? gitDir.toLowerCase() !== gitCommonDir.toLowerCase() : gitDir !== gitCommonDir;
  const mainRoot = pathMod.basename(gitCommonDir) === ".git" ? pathMod.dirname(gitCommonDir) : worktreeRoot;
  const hasHooksGuard = fsUse.existsSync(pathMod.join(worktreeRoot, ".githooks", "guard-main-branch.mjs")) || Boolean(mainRoot && fsUse.existsSync(pathMod.join(mainRoot, ".githooks", "guard-main-branch.mjs")));
  const gov = resolveGitWorkflowGovernance(pathMod.join(resolvedStateDir, "git-workflow-policy.json"), { gitCommonDir, mainRoot, policyOpts });
  const isProtectedRepo = Boolean(hasHooksGuard || PROTECTED_WORKFLOW_MODES.has(gov.mode));
  let branch = null;
  try {
    const sym = execFileSyncFn("git", ["-C", canonicalCwd, "symbolic-ref", "--short", "-q", "HEAD"], gitOpts);
    branch = String(sym || "").trim() || null;
  } catch {
  }
  if (!branch) return fail("detached_head_blocked", "Detached HEAD is blocked for Codex write execution; check out a named feature branch in a linked worktree.", { worktreeRoot, branch: null, isLinkedWorktree, isProtectedRepo });
  if (isBranchProtected(branch, gov.extraBranches, plat)) return fail("protected_branch_blocked", `Protected branch '${branch}' is blocked for Codex write execution; use a feature branch in a linked worktree.`, { worktreeRoot, branch, isLinkedWorktree, isProtectedRepo });
  if (!isLinkedWorktree) {
    if (allowNonWorktree !== true || isProtectedRepo) {
      return fail("worktree_required", isProtectedRepo ? "Repository enforces protected workflow; create and target a linked Git worktree." : "Codex write execution requires a linked Git worktree (pass allow_non_worktree: true only for unprotected feature branches).", { worktreeRoot, branch, isLinkedWorktree: false, isProtectedRepo });
    }
    return { allowed: true, code: "allowed_primary_feature_branch", mode: "primary_feature_branch", reason: `Allowed on unprotected primary feature branch '${branch}'.`, worktreeRoot, branch, isLinkedWorktree: false, isProtectedRepo: false };
  }
  return { allowed: true, code: "allowed_linked_worktree", mode: "linked_worktree", reason: `Allowed in linked worktree on branch '${branch}'.`, worktreeRoot, branch, isLinkedWorktree: true, isProtectedRepo };
}
function validateOwnedFiles(worktreeRoot, ownedFiles, { fsImpl = fs4, fsMod, platform = process.platform } = {}) {
  if (ownedFiles === void 0 || ownedFiles === null) return { ok: true, normalized: [], rejected: [] };
  if (!Array.isArray(ownedFiles)) return { ok: false, normalized: [], rejected: [{ path: String(ownedFiles), reason: "invalid_type" }] };
  const fsUse = fsImpl || fsMod || fs4;
  const useWin = platform === "win32" || isWinStylePath(String(worktreeRoot || ""));
  const pathMod = useWin ? path3.win32 : path3.posix;
  const canonicalRoot = canonicalizeMaybeMissingPath(pathMod.resolve(String(worktreeRoot || "")), fsUse, pathMod);
  if (!canonicalRoot || isDriveOrFsRoot(canonicalRoot, useWin ? "win32" : platform)) {
    return { ok: false, normalized: [], rejected: [{ path: String(worktreeRoot || ""), reason: "invalid_worktree_root" }] };
  }
  const normalized = [];
  const rejected = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawEntry of ownedFiles.slice(0, 128)) {
    if (typeof rawEntry !== "string") {
      rejected.push({ path: String(rawEntry), reason: "invalid_entry" });
      continue;
    }
    const trimmed = rawEntry.trim();
    if (!trimmed || trimmed.includes("\0") || trimmed.split(/[\\/]/).includes("..")) {
      rejected.push({ path: rawEntry, reason: "path_traversal_or_empty" });
      continue;
    }
    const isDirPrefix = /[\\/]$/.test(trimmed);
    const resolvedInput = pathMod.resolve(canonicalRoot, trimmed);
    const canonicalTarget = canonicalizeMaybeMissingPath(resolvedInput, fsUse, pathMod);
    if (!canonicalTarget || !isPathWithin(canonicalTarget, canonicalRoot, platform)) {
      rejected.push({ path: rawEntry, reason: "outside_worktree" });
      continue;
    }
    const rel = pathMod.relative(canonicalRoot, canonicalTarget);
    let posixRel = rel ? rel.split(pathMod.sep).join("/") : ".";
    if (isDirPrefix && posixRel !== "." && !posixRel.endsWith("/")) posixRel += "/";
    if (!seen.has(posixRel)) {
      seen.add(posixRel);
      normalized.push(posixRel);
    }
  }
  return { ok: rejected.length === 0, normalized, rejected };
}
function redactMaskedOutput(text) {
  return String(text || "").replace(/sk-[A-Za-z0-9*._-]{6,}/g, "sk-***").replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***").trim();
}
function probeCodexAuthStatus(opts = {}) {
  const fsMod = opts.fsMod || opts.fsImpl || fs4;
  const env = opts.env || process.env;
  const codexBin = opts.codexBin || "codex";
  const { codexHome, pathMod } = resolvePolicyPaths(opts);
  const fallbackFromLocal = () => {
    const authExists = fsMod.existsSync(pathMod.join(codexHome, "auth.json"));
    const hasEnvKey = Boolean(String(env.OPENAI_API_KEY || "").trim());
    const configured = authExists || hasEnvKey;
    return {
      configured,
      method: authExists ? "auth_file_present" : hasEnvKey ? "env_var" : "none",
      summary: authExists ? "Auth file present (CLI status unavailable)" : hasEnvKey ? "OPENAI_API_KEY environment variable set" : "Not configured"
    };
  };
  try {
    let rawOut = "";
    if (typeof opts.execFileSyncFn === "function") {
      rawOut = String(
        opts.execFileSyncFn(codexBin, ["login", "status"], {
          encoding: "utf8",
          timeout: 3e3,
          windowsHide: true,
          env: { ...env, CODEX_HOME: codexHome },
          stdio: ["ignore", "pipe", "pipe"]
        }) || ""
      );
    } else {
      const spawnFn = opts.spawnSyncFn || spawnSync;
      const res = spawnFn(codexBin, ["login", "status"], {
        encoding: "utf8",
        timeout: 3e3,
        windowsHide: true,
        env: { ...env, CODEX_HOME: codexHome },
        stdio: ["ignore", "pipe", "pipe"]
      });
      if (res?.error) throw res.error;
      rawOut = [res?.stdout || "", res?.stderr || ""].filter(Boolean).join("\n");
      if (res?.status !== 0 && !rawOut.trim()) return fallbackFromLocal();
    }
    const text = redactMaskedOutput(rawOut);
    const configured = /logged\s+in|api\s+key\s+configured|authenticated/i.test(text);
    if (!configured && !text) return fallbackFromLocal();
    return {
      configured,
      method: configured ? "codex_cli" : "none",
      summary: text ? text.split(/\r?\n/)[0].slice(0, 160) : configured ? "Configured" : "Not configured"
    };
  } catch (err) {
    const errOut = [err?.stdout || "", err?.stderr || ""].filter(Boolean).join("\n");
    const errText = redactMaskedOutput(errOut);
    if (/logged\s+in|api\s+key\s+configured|authenticated/i.test(errText)) {
      return { configured: true, method: "codex_cli", summary: errText.split(/\r?\n/)[0].slice(0, 160) };
    }
    return fallbackFromLocal();
  }
}
var MAX_TELEMETRY_READ_BYTES = 2 * 1024 * 1024;
var roundUsd = (n) => Number((Number.isFinite(n) ? n : 0).toFixed(6));
function parseRateLimitWindow(win) {
  if (!win || typeof win !== "object") return null;
  const usedRaw = Number(win.usedPercent);
  if (!Number.isFinite(usedRaw)) return null;
  const usedPercent = Math.max(0, Math.min(100, usedRaw));
  const remainingPct = Math.max(0, Math.min(100, 100 - usedPercent));
  const winMins = Number(win.windowDurationMins);
  const resets = Number(win.resetsAt);
  return {
    usedPercent,
    remainingPct,
    windowDurationMins: Number.isFinite(winMins) ? winMins : null,
    resetsAt: Number.isFinite(resets) ? resets : null
  };
}
function emptyQuotaResult(reason, extra = {}) {
  return {
    available: false,
    reason,
    accountType: null,
    planType: null,
    primary: null,
    secondary: null,
    credits: null,
    ...extra
  };
}
async function probeOfficialCodexQuota({
  timeoutMs = 1e4,
  transport = null,
  spawnFn = spawn2,
  env = process.env,
  codexBin = null,
  platform = process.platform,
  fsImpl = fs4,
  fsMod,
  codexHome,
  killFn = process.kill,
  killGraceMs = 200,
  signal = null
} = {}) {
  if (transport?.isThirdPartyRelay === true) {
    return emptyQuotaResult("third_party_relay", { accountType: "apiKey" });
  }
  if (signal?.aborted) {
    return emptyQuotaResult("aborted");
  }
  const fsUse = fsImpl || fsMod || fs4;
  const bin = codexBin || "codex";
  const spawnSpec = resolveCodexSpawnSpec(bin, ["app-server", "--stdio"], { env, platform, fsMod: fsUse });
  const childEnv = codexHome ? { ...env, CODEX_HOME: codexHome } : { ...env };
  let child;
  try {
    child = spawnFn(spawnSpec.command, spawnSpec.args, {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: platform !== "win32",
      windowsHide: true,
      ...spawnSpec.spawnOptsPatch
    });
  } catch (err) {
    return emptyQuotaResult(err?.code === "ENOENT" ? "binary_missing" : "probe_error");
  }
  let accountMsg = null;
  let rateMsg = null;
  let initSentFollowups = false;
  let lineBuf = "";
  const stdoutDecoder = new StringDecoder("utf8");
  let finished = false;
  let childClosed = false;
  let timer = null;
  let killPromise = null;
  const ensureKilled = () => {
    if (!killPromise && !childClosed && Number.isInteger(child?.pid) && child.pid > 0) {
      killPromise = killProcessTree(child.pid, { platform, killFn, spawnFn, killGraceMs, child });
    }
    return killPromise || Promise.resolve();
  };
  let onAbort = null;
  const outcome = await new Promise((resolve) => {
    const settle = (res) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener?.("abort", onAbort);
      resolve(res);
    };
    onAbort = () => {
      settle(emptyQuotaResult("aborted"));
      try {
        child.stdin?.end?.();
      } catch {
      }
      void ensureKilled();
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const writeMsg = (obj) => {
      try {
        child.stdin?.write?.(`${JSON.stringify(obj)}
`);
      } catch {
      }
    };
    const tryFinalize = (force = false) => {
      if (!force && (!accountMsg || !rateMsg)) return;
      if (!accountMsg && !rateMsg) return settle(emptyQuotaResult("probe_error"));
      const acct = accountMsg?.result?.account || null;
      const rateErrMsg = String(rateMsg?.error?.message || "");
      if (acct?.type === "apiKey" || /chatgpt auth/i.test(rateErrMsg)) {
        return settle(emptyQuotaResult("api_key_auth", { accountType: "apiKey" }));
      }
      if (!rateMsg || rateMsg.error) {
        const reason = /account auth/i.test(rateErrMsg) || acct === null ? "auth_required" : "probe_error";
        return settle(emptyQuotaResult(reason, { accountType: acct?.type || null }));
      }
      const res = rateMsg.result || {};
      const snap = res.rateLimits || res.rateLimitsByLimitId?.codex || res;
      const creditsRaw = snap?.credits;
      const credits = creditsRaw && typeof creditsRaw === "object" ? { hasCredits: Boolean(creditsRaw.hasCredits), unlimited: Boolean(creditsRaw.unlimited), balance: creditsRaw.balance ?? null } : null;
      settle({
        available: true,
        reason: "ok",
        accountType: acct?.type || "chatgpt",
        planType: snap?.planType ?? acct?.planType ?? null,
        primary: parseRateLimitWindow(snap?.primary),
        secondary: parseRateLimitWindow(snap?.secondary),
        credits
      });
    };
    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.id === 1) {
        if (msg.error) return settle(emptyQuotaResult("probe_error"));
        if (!initSentFollowups) {
          initSentFollowups = true;
          writeMsg({ jsonrpc: "2.0", id: 2, method: "account/read", params: { refreshToken: false } });
          writeMsg({ jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: {} });
        }
        return;
      }
      if (msg.id === 2) {
        accountMsg = msg;
        tryFinalize(false);
        return;
      }
      if (msg.id === 3) {
        rateMsg = msg;
        tryFinalize(false);
      }
    };
    child.stdin?.on?.("error", () => {
    });
    child.stdout?.on?.("data", (chunk) => {
      lineBuf += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() || "";
      for (const p of parts) handleLine(p);
    });
    child.once?.("error", (err) => settle(emptyQuotaResult(err?.code === "ENOENT" ? "binary_missing" : "probe_error")));
    child.once?.("close", () => {
      childClosed = true;
      lineBuf += stdoutDecoder.end();
      if (lineBuf) {
        handleLine(lineBuf);
        lineBuf = "";
      }
      tryFinalize(true);
    });
    if (signal?.aborted) return onAbort();
    timer = setTimeout(() => settle(emptyQuotaResult("timeout")), Math.max(25, Number(timeoutMs) || 1e4));
    writeMsg({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "maga-codex", version: "1.0.0" } } });
  });
  try {
    child.stdin?.end?.();
  } catch {
  }
  await ensureKilled();
  return outcome;
}
function readTelemetryTailUtf8(filePath, fsUse) {
  if (typeof fsUse.statSync === "function" && typeof fsUse.openSync === "function" && typeof fsUse.readSync === "function" && typeof fsUse.closeSync === "function") {
    const stat = fsUse.statSync(filePath);
    if (stat.size > MAX_TELEMETRY_READ_BYTES) {
      const fd = fsUse.openSync(filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(MAX_TELEMETRY_READ_BYTES);
        const bytesRead = fsUse.readSync(fd, buf, 0, MAX_TELEMETRY_READ_BYTES, stat.size - MAX_TELEMETRY_READ_BYTES);
        const raw = buf.subarray(0, bytesRead).toString("utf8");
        const nl = raw.indexOf("\n");
        return nl === -1 ? "" : raw.slice(nl + 1);
      } finally {
        try {
          fsUse.closeSync(fd);
        } catch {
        }
      }
    }
  }
  return fsUse.readFileSync(filePath, "utf8");
}
function summarizeCodexTelemetry({ stateDir, windowDays = 7, nowMs = Date.now(), fsImpl = fs4, fsMod, env = process.env, homeDir, platform } = {}) {
  const fsUse = fsImpl || fsMod || fs4;
  const resolved = resolvePolicyPaths({ stateDir, env, homeDir, platform });
  const telemetryPath = resolved.pathMod.join(resolved.stateDir, "codex-telemetry.jsonl");
  const empty = {
    ok: true,
    totalRuns: 0,
    last7dRuns: 0,
    reviewRuns: 0,
    execRuns: 0,
    resumeRuns: 0,
    totalEstimatedUsd: 0,
    last7dEstimatedUsd: 0,
    todayEstimatedUsd: 0,
    lastRunAt: null,
    lastModel: null,
    lastProvider: null
  };
  try {
    if (!fsUse.existsSync(telemetryPath)) return empty;
    const raw = readTelemetryTailUtf8(telemetryPath, fsUse);
    if (!raw) return empty;
    const refNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    const d = new Date(refNow);
    const todayStartMs = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Number.isFinite(Number(windowDays)) && Number(windowDays) > 0 ? Number(windowDays) : 7;
    const windowStartMs = refNow - days * 864e5;
    let totalRuns = 0, last7dRuns = 0, reviewRuns = 0, execRuns = 0, resumeRuns = 0;
    let totalUsd = 0, last7dUsd = 0, todayUsd = 0;
    let lastRunMs = -Infinity, lastRunAt = null, lastModel = null, lastProvider = null;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      totalRuns += 1;
      const kind = typeof entry.kind === "string" ? entry.kind : "review";
      if (kind === "exec") execRuns += 1;
      else if (kind === "resume") resumeRuns += 1;
      else reviewRuns += 1;
      const cost = Number(entry.estimated_cost_usd);
      const validCost = Number.isFinite(cost) && cost >= 0 ? cost : 0;
      totalUsd += validCost;
      const tsMs = typeof entry.ts === "string" && entry.ts.trim() ? Date.parse(entry.ts) : NaN;
      if (Number.isFinite(tsMs)) {
        if (tsMs >= windowStartMs) {
          last7dRuns += 1;
          last7dUsd += validCost;
        }
        if (tsMs >= todayStartMs) todayUsd += validCost;
        if (tsMs >= lastRunMs) {
          lastRunMs = tsMs;
          lastRunAt = entry.ts;
          lastModel = typeof entry.model === "string" ? entry.model : lastModel;
          lastProvider = typeof entry.provider_id === "string" ? entry.provider_id : typeof entry.provider === "string" ? entry.provider : lastProvider;
        }
      } else if (lastRunMs === -Infinity) {
        if (typeof entry.model === "string") lastModel = entry.model;
        if (typeof entry.provider_id === "string") lastProvider = entry.provider_id;
      }
    }
    return {
      ok: true,
      totalRuns,
      last7dRuns,
      reviewRuns,
      execRuns,
      resumeRuns,
      totalEstimatedUsd: roundUsd(totalUsd),
      last7dEstimatedUsd: roundUsd(last7dUsd),
      todayEstimatedUsd: roundUsd(todayUsd),
      lastRunAt,
      lastModel,
      lastProvider
    };
  } catch {
    return empty;
  }
}
export {
  DEFAULT_KILL_GRACE_MS,
  PROTECTED_BRANCH_RE,
  PROTECTED_PATH_PATTERNS,
  canonicalizeMaybeMissingPath,
  classifyCodexTransport,
  defaultIsPidAlive,
  evaluateRepoAccess,
  evaluateWorktreeIsolation,
  isCodexExecEnabled,
  isOfficialOpenAiHost,
  isPathWithin,
  isProtectedPath,
  killProcessTree,
  loadAllowedRepos,
  parseCodexConfigToml,
  probeCodexAuthStatus,
  probeOfficialCodexQuota,
  readCodexConfig,
  redactMaskedOutput,
  resolveCodexExecutable,
  resolveCodexSpawnSpec,
  resolvePolicyPaths,
  summarizeCodexTelemetry,
  validateOwnedFiles
};
