// @generated from core/shared@2779da0c0418de409c02b992f044d3157d9d5294 DO NOT EDIT
// core/shared/git-workflow-core.mjs
import { execFileSync } from "node:child_process";
import fs2 from "node:fs";
import os2 from "node:os";
import path3 from "node:path";

// core/shared/git-paths.mjs
import fs from "node:fs";
import path from "node:path";

// core/shared/fs-atomic.mjs
var RETRY_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

// core/shared/git-paths.mjs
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
var MAX_GOVERNANCE_FILE_BYTES = 512 * 1024;
var realpathNative = fs.realpathSync.native || fs.realpathSync;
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
function detectDefaultBranchFromFs(commonDir) {
  if (!commonDir) return "";
  try {
    const headRefPath = path.join(commonDir, "refs", "remotes", "origin", "HEAD");
    const raw = fs.readFileSync(headRefPath, "utf8").trim();
    const m = raw.match(/^ref:\s*refs\/remotes\/origin\/([^\s\r\n]+)$/);
    return m ? m[1].trim() : "";
  } catch {
    return "";
  }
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
function gitPathKey(value, platform) {
  const key = value.replace(/\\/g, "/");
  return platform === "win32" || platform === "darwin" ? key.toLowerCase() : key.replace(/^[A-Z]:(?=\/)/, (letter) => letter.toLowerCase());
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

// core/shared/shell-parser.mjs
import os from "node:os";
import path2 from "node:path";
var ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
var VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
var GIT_GLOBAL_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env"
]);
var GIT_GLOBAL_BOOL_FLAGS = /* @__PURE__ */ new Set([
  "--no-pager",
  "-p",
  "--paginate",
  "--bare",
  "--literal-pathspecs",
  "-P",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-advice",
  "-h",
  "--help",
  "-v",
  "--version"
]);
var SHELL_MUTATING_BINS = /* @__PURE__ */ new Set([
  "tee",
  "rm",
  "rmdir",
  "unlink",
  "mv",
  "cp",
  "install",
  "ln",
  "truncate",
  "chmod",
  "chown",
  "chflags",
  "touch",
  "dd",
  "shred",
  "sponge"
]);
var WIN_MUTATING_BINS = /* @__PURE__ */ new Set([
  "del",
  "erase",
  "move",
  "ren",
  "rename",
  "copy",
  "xcopy",
  "robocopy",
  "remove-item",
  "ri",
  "move-item",
  "mi",
  "copy-item",
  "cpi",
  "new-item",
  "ni",
  "set-content",
  "sc",
  "add-content",
  "ac",
  "out-file",
  "clear-content",
  "clc"
]);
function basenameForPlatform(token, platform = process.platform) {
  return platform === "win32" ? path2.win32.basename(String(token || "")) : path2.basename(String(token || ""));
}
function stripWinExeSuffix(name, platform = process.platform) {
  const s = String(name || "");
  return platform === "win32" ? s.replace(/\.(?:exe|cmd|bat|ps1)$/i, "") : s;
}
var INLINE_SCRIPT_RUNNERS = /* @__PURE__ */ new Set(["node", "bun", "deno", "python", "python3", "ruby", "perl", "osascript"]);
var INLINE_WRITE_HINT_RE = /\b(?:open\s*\([^)]*,\s*(?:mode\s*=\s*)?['"][^'"]*[wa+x]|write|writeFile|writeFileSync|write_text|write_bytes|appendFile|appendFileSync|createWriteStream|dump|unlink|unlinkSync|rm|rmSync|rmdir|rmtree|rename|renameSync|replace|copyFile|copyFileSync|copy2|move|chmod|chmodSync|truncate|truncateSync|mkdir|mkdirSync)\b/i;
function expandHome(inputPath) {
  if (!inputPath || typeof inputPath !== "string") return inputPath;
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path2.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}
function splitShellSegmentsWithOffsets(commandLine, platform = process.platform) {
  if (!commandLine || typeof commandLine !== "string") return [];
  const isWin = platform === "win32";
  const segments = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let prevWasUnescapedGt = false;
  let sepBefore = "";
  let segStart = 0;
  const flush = (sepAfter = "", rawEnd = commandLine.length) => {
    const trimmed = buf.trim();
    if (trimmed) {
      segments.push({ text: trimmed, sepBefore, sepAfter, start: segStart, end: rawEnd });
    }
    buf = "";
    sepBefore = sepAfter;
    segStart = rawEnd;
  };
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    const next = commandLine[i + 1];
    const wasUnescapedGt = prevWasUnescapedGt;
    prevWasUnescapedGt = false;
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      buf += ch;
      continue;
    }
    if (inDouble) {
      if (!isWin && ch === "\\") {
        if (next === "\r" && commandLine[i + 2] === "\n") {
          buf += "\\\r\n";
          i += 2;
          continue;
        }
        escaped = true;
        buf += ch;
        continue;
      }
      if (isWin && ch === "`") {
        escaped = true;
        buf += ch;
        continue;
      }
      if (ch === '"') inDouble = false;
      buf += ch;
      continue;
    }
    if (!isWin && ch === "\\") {
      if (next === "\r" && commandLine[i + 2] === "\n") {
        buf += "\\\r\n";
        i += 2;
        continue;
      }
      escaped = true;
      buf += ch;
      continue;
    }
    if (isWin && ch === "`") {
      escaped = true;
      buf += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      buf += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
      continue;
    }
    if (ch === "#") {
      const prev = i > 0 ? commandLine[i - 1] : "";
      if (i === 0 || /[\s;|&()\n\r]/.test(prev)) {
        while (i + 1 < commandLine.length && commandLine[i + 1] !== "\n" && commandLine[i + 1] !== "\r") {
          i += 1;
        }
        continue;
      }
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      flush(";", i);
      segStart = i + 1;
      continue;
    }
    if (ch === "&") {
      if (next === "&") {
        flush("&&", i);
        i += 1;
        segStart = i + 1;
        continue;
      }
      const prev = i > 0 ? commandLine[i - 1] : "";
      if (prev !== ">" && prev !== "<" && next !== ">") {
        flush("&", i);
        segStart = i + 1;
        continue;
      }
    }
    if (ch === "|") {
      if (wasUnescapedGt) {
        buf += ch;
        continue;
      }
      if (next === "|") {
        flush("||", i);
        i += 1;
        segStart = i + 1;
      } else if (next === "&") {
        flush("|", i);
        i += 1;
        segStart = i + 1;
      } else {
        flush("|", i);
        segStart = i + 1;
      }
      continue;
    }
    if (ch === ">") prevWasUnescapedGt = true;
    buf += ch;
  }
  flush("", commandLine.length);
  return segments;
}
function splitShellSegmentsWithOps(commandLine, platform = process.platform) {
  return splitShellSegmentsWithOffsets(commandLine, platform).map(({ text, sepBefore, sepAfter }) => ({
    text,
    sepBefore,
    sepAfter
  }));
}
function splitShellSegments(commandLine, platform = process.platform) {
  return splitShellSegmentsWithOps(commandLine, platform).map((s) => s.text);
}
function countUnquotedParens(text, start = 0, end = text.length) {
  let open = 0;
  let close = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = start; i < end; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "(") open += 1;
    else if (ch === ")") close += 1;
  }
  return { open, close, inQuoteAtEnd: inSingle || inDouble || escaped };
}
function stripUnquotedGroupDelimiters(segmentText) {
  const raw = String(segmentText || "");
  const isWs = (c) => c === " " || c === "	" || c === "\n" || c === "\r" || c === "\f" || c === "\v";
  let start = 0;
  let end = raw.length;
  while (start < end && isWs(raw[start])) start += 1;
  while (end > start && isWs(raw[end - 1])) end -= 1;
  while (start < end && (raw[start] === "(" || raw[start] === "{")) {
    if (raw[start] === "{" && start + 1 < end && !isWs(raw[start + 1])) break;
    start += 1;
    while (start < end && isWs(raw[start])) start += 1;
  }
  let parenCounts = null;
  while (end > start && (raw[end - 1] === ")" || raw[end - 1] === "}")) {
    const last = raw[end - 1];
    const prev = end - start >= 2 ? raw[end - 2] : "";
    if (prev === "'" || prev === '"' || prev === "\\") break;
    if (last === "}") {
      if (end - start > 1 && !isWs(prev)) break;
      end -= 1;
      while (end > start && isWs(raw[end - 1])) end -= 1;
      continue;
    }
    if (parenCounts === null) parenCounts = countUnquotedParens(raw, start, end);
    if (parenCounts.inQuoteAtEnd || parenCounts.close <= parenCounts.open) break;
    parenCounts.close -= 1;
    end -= 1;
    while (end > start && isWs(raw[end - 1])) end -= 1;
  }
  return raw.slice(start, end);
}
function tryExpandDollar(segment, idx, shellVars) {
  if (!shellVars || shellVars.size === 0) return null;
  const next = segment[idx + 1];
  if (!next || next === "(" || next === "`") return null;
  if (next === "{") {
    const closeIdx = segment.indexOf("}", idx + 2);
    if (closeIdx === -1) return null;
    const inner = segment.slice(idx + 2, closeIdx);
    if (!VAR_NAME_RE.test(inner) || !shellVars.has(inner)) return null;
    return { value: shellVars.get(inner), nextIndex: closeIdx };
  }
  if (!/[A-Za-z_]/.test(next)) return null;
  let end = idx + 2;
  while (end < segment.length && /[A-Za-z0-9_]/.test(segment[end])) {
    end += 1;
  }
  const name = segment.slice(idx + 1, end);
  if (!shellVars.has(name)) return null;
  return { value: shellVars.get(name), nextIndex: end - 1 };
}
function tokenizeSegment(segment, shellVars = null, platform = process.platform) {
  if (!segment || typeof segment !== "string") return [];
  const isWin = platform === "win32";
  const tokens = [];
  let current = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  const pushToken = () => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (inDouble) {
      if (!isWin && ch === "\\") {
        const next = segment[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          escaped = true;
        } else if (next === "\n") {
          i += 1;
        } else if (next === "\r" && segment[i + 2] === "\n") {
          i += 2;
        } else {
          current += ch;
          hasToken = true;
        }
        continue;
      }
      if (isWin && ch === "`") {
        const next = segment[i + 1];
        if (next === '"' || next === "`" || next === "$") {
          escaped = true;
        } else {
          current += ch;
          hasToken = true;
        }
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "$") {
        const exp = tryExpandDollar(segment, i, shellVars);
        if (exp) {
          current += exp.value;
          i = exp.nextIndex;
        } else {
          current += ch;
        }
        hasToken = true;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (!isWin && ch === "\\") {
      if (segment[i + 1] === "\n") {
        i += 1;
        continue;
      }
      if (segment[i + 1] === "\r" && segment[i + 2] === "\n") {
        i += 2;
        continue;
      }
      escaped = true;
      hasToken = true;
      continue;
    }
    if (isWin && ch === "`") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "$") {
      const exp = tryExpandDollar(segment, i, shellVars);
      if (exp) {
        current += exp.value;
        i = exp.nextIndex;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (escaped) {
    current += isWin ? "`" : "\\";
    hasToken = true;
  }
  pushToken();
  return tokens;
}
function isGitBinary(token, platform = process.platform) {
  if (!token) return false;
  const base = stripWinExeSuffix(basenameForPlatform(token, platform), platform);
  return platform === "win32" ? base.toLowerCase() === "git" : base === "git";
}
function parseCommandWrapper(tokens, platform = process.platform) {
  const env = {};
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === "(" || tok === "{" || tok === "}" || tok === ")") {
      idx += 1;
      continue;
    }
    const m = tok.match(ENV_ASSIGNMENT_RE);
    if (m) {
      env[m[1]] = m[2];
      idx += 1;
      continue;
    }
    const base = stripWinExeSuffix(basenameForPlatform(tok, platform), platform);
    const baseLower = platform === "win32" ? base.toLowerCase() : base;
    if (baseLower === "env") {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        const flag = tokens[idx];
        idx += 1;
        if (flag === "--") break;
        if ((flag === "-u" || flag === "--unset" || flag === "-C" || flag === "--chdir") && idx < tokens.length) {
          idx += 1;
        }
      }
      continue;
    }
    if (base === "command" || base === "nohup" || base === "time") {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        const flag = tokens[idx];
        idx += 1;
        if (flag === "--") break;
      }
      continue;
    }
    if (base === "exec") {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        const flag = tokens[idx];
        idx += 1;
        if (flag === "--") break;
        if (flag === "-a" && idx < tokens.length) idx += 1;
      }
      continue;
    }
    if (base === "sudo") {
      idx += 1;
      const SUDO_VAL_FLAGS = /* @__PURE__ */ new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-U", "--other-user", "-T", "--command-timeout"]);
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        const flag = tokens[idx];
        idx += 1;
        if (flag === "--") break;
        if (SUDO_VAL_FLAGS.has(flag) && idx < tokens.length) idx += 1;
      }
      continue;
    }
    if (base === "nice") {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        const flag = tokens[idx];
        idx += 1;
        if (flag === "--") break;
        if ((flag === "-n" || flag === "--adjustment") && idx < tokens.length) idx += 1;
      }
      continue;
    }
    if (base === "xargs") {
      idx += 1;
      const XARGS_VAL_FLAGS = /* @__PURE__ */ new Set(["-I", "-i", "-J", "-L", "-l", "-n", "-P", "-s", "-E", "-d", "-a", "--arg-file", "--delimiter", "--eof", "--max-lines", "--max-args", "--max-procs", "--max-chars", "--replace"]);
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        const flag = tokens[idx];
        idx += 1;
        if (flag === "--") break;
        if (XARGS_VAL_FLAGS.has(flag) && idx < tokens.length) idx += 1;
      }
      continue;
    }
    break;
  }
  return { env, cmdTokens: tokens.slice(idx) };
}
function extractInlineShellString(cmdTokens, platform = process.platform) {
  if (!Array.isArray(cmdTokens) || cmdTokens.length < 2) return "";
  const base = stripWinExeSuffix(basenameForPlatform(cmdTokens[0], platform), platform).toLowerCase();
  if (base === "cmd") {
    for (let i = 1; i < cmdTokens.length; i += 1) {
      const tok = String(cmdTokens[i] || "").toLowerCase();
      if (tok === "/c" || tok === "/k") {
        const rest = cmdTokens.slice(i + 1);
        return rest.length === 1 ? rest[0] : rest.join(" ");
      }
      if (!tok.startsWith("/") && !tok.startsWith("-")) break;
    }
    return "";
  }
  if (base === "powershell" || base === "pwsh") {
    for (let i = 1; i < cmdTokens.length; i += 1) {
      const tok = String(cmdTokens[i] || "").toLowerCase();
      if (tok === "-c" || tok === "-command" || tok === "/c") {
        const rest = cmdTokens.slice(i + 1);
        return rest.length === 1 ? rest[0] : rest.join(" ");
      }
      if ((tok === "-enc" || tok === "-encodedcommand") && typeof cmdTokens[i + 1] === "string") {
        try {
          return Buffer.from(cmdTokens[i + 1], "base64").toString("utf16le");
        } catch {
          return "";
        }
      }
    }
    return "";
  }
  if (base !== "sh" && base !== "bash" && base !== "zsh") return "";
  for (let i = 1; i < cmdTokens.length; i += 1) {
    const tok = cmdTokens[i];
    if (tok === "--") break;
    if (tok === "-c" || tok === "-lc" || tok === "-ec" || tok === "-xc" || /^-[a-z]*c$/.test(tok)) {
      return typeof cmdTokens[i + 1] === "string" ? cmdTokens[i + 1] : "";
    }
    if (tok === "-o" || tok === "+o") {
      i += 1;
      continue;
    }
    if (!tok.startsWith("-") && !/^\+[a-zA-Z]+$/.test(tok)) break;
  }
  return "";
}
function resolveDirectoryChange(cmdTokens, currentDir, prevDir, { platform = process.platform, expandTarget = expandHome } = {}) {
  if (!Array.isArray(cmdTokens) || cmdTokens.length === 0) return null;
  const isWin = platform === "win32";
  const cmdHeadLower = isWin ? String(cmdTokens[0] || "").toLowerCase() : String(cmdTokens[0] || "");
  const isDirCmd = cmdHeadLower === "cd" || isWin && (cmdHeadLower === "set-location" || cmdHeadLower === "sl" || cmdHeadLower === "chdir" || cmdHeadLower === "push-location" || cmdHeadLower === "pushd");
  if (!isDirCmd) return null;
  let argIdx = 1;
  if (cmdTokens[argIdx] === "--") argIdx += 1;
  if (isWin) {
    while (argIdx < cmdTokens.length) {
      const flagLower = String(cmdTokens[argIdx] || "").toLowerCase();
      if (flagLower === "/d" || flagLower === "-path" || flagLower === "-literalpath") {
        argIdx += 1;
        continue;
      }
      break;
    }
    if (cmdTokens[argIdx] === "--") argIdx += 1;
  }
  const rawTarget = cmdTokens[argIdx];
  let nextDir = currentDir;
  if (!rawTarget) {
    nextDir = os.homedir();
  } else if (rawTarget === "-") {
    nextDir = prevDir;
  } else {
    const expandedTarget = expandTarget(rawTarget);
    if (isWin && /^[A-Za-z]:$/.test(expandedTarget)) {
      nextDir = `${expandedTarget}\\`;
    } else if (isWin && /^[A-Za-z]:[\\/]/.test(expandedTarget)) {
      nextDir = path2.win32.normalize(expandedTarget);
    } else {
      nextDir = isWin && /^[A-Za-z]:[\\/]/.test(String(currentDir || "")) ? path2.win32.resolve(currentDir, expandedTarget) : path2.resolve(currentDir, expandedTarget);
    }
  }
  return { nextDir, prevDir: currentDir };
}
function resolveDirForPlatform(baseDir, rawTarget, isWin) {
  const expanded = expandHome(rawTarget);
  if (isWin && /^[A-Za-z]:$/.test(expanded)) return `${expanded}\\`;
  if (isWin && /^[A-Za-z]:[\\/]/.test(expanded)) return path2.win32.normalize(expanded);
  if (isWin && /^[A-Za-z]:[\\/]/.test(String(baseDir || ""))) {
    return path2.win32.resolve(baseDir, expanded);
  }
  return path2.resolve(baseDir, expanded);
}
function extractGitInvocationsDetailed(commandLine, initialCwd = process.cwd(), depth = 0, platform = process.platform) {
  const isWin = platform === "win32";
  const segments = splitShellSegmentsWithOps(commandLine, platform);
  const invocations = [];
  const shellVars = /* @__PURE__ */ new Map();
  const expandedInitial = expandHome(initialCwd) || process.cwd();
  let currentDir = isWin && /^[A-Za-z]:[\\/]/.test(expandedInitial) ? path2.win32.normalize(expandedInitial) : path2.resolve(expandedInitial);
  let prevDir = currentDir;
  for (const seg of segments) {
    const inPipeline = seg.sepBefore === "|" || seg.sepAfter === "|";
    const cleanedSegText = stripUnquotedGroupDelimiters(seg.text);
    const rawTokens = tokenizeSegment(cleanedSegText, shellVars, platform);
    if (rawTokens.length === 0) continue;
    if (rawTokens[0] === "export" && rawTokens.length > 1) {
      if (!inPipeline) {
        for (const tok of rawTokens.slice(1)) {
          const m = tok.match(ENV_ASSIGNMENT_RE);
          if (m) shellVars.set(m[1], m[2]);
        }
      }
      continue;
    }
    const { env, cmdTokens } = parseCommandWrapper(rawTokens, platform);
    if (cmdTokens.length === 0) {
      if (!inPipeline) {
        for (const [k, v] of Object.entries(env)) {
          shellVars.set(k, v);
        }
      }
      continue;
    }
    const dirChange = resolveDirectoryChange(cmdTokens, currentDir, prevDir, { platform });
    if (dirChange) {
      if (!inPipeline) {
        prevDir = dirChange.prevDir;
        currentDir = dirChange.nextDir;
      }
      continue;
    }
    if (depth < 3) {
      const inlineShell = extractInlineShellString(cmdTokens, platform);
      if (inlineShell) {
        const nested = extractGitInvocationsDetailed(inlineShell, currentDir, depth + 1, platform);
        for (const subInv of nested.invocations) {
          invocations.push({
            ...subInv,
            env: { ...env, ...subInv.env }
          });
        }
        continue;
      }
    }
    if (!isGitBinary(cmdTokens[0], platform)) continue;
    let targetDir = currentDir;
    let i = 1;
    while (i < cmdTokens.length) {
      const tok = cmdTokens[i];
      if (tok === "--") {
        i += 1;
        break;
      }
      if (!tok.startsWith("-") || tok === "-") {
        break;
      }
      if (tok === "-C" && i + 1 < cmdTokens.length) {
        targetDir = resolveDirForPlatform(targetDir, cmdTokens[i + 1], isWin);
        i += 2;
        continue;
      }
      if (tok.startsWith("-C") && tok.length > 2) {
        targetDir = resolveDirForPlatform(targetDir, tok.slice(2), isWin);
        i += 1;
        continue;
      }
      if (tok.startsWith("--work-tree=")) {
        const wt = tok.slice("--work-tree=".length);
        if (wt) targetDir = resolveDirForPlatform(targetDir, wt, isWin);
        i += 1;
        continue;
      }
      if (tok === "--work-tree" && i + 1 < cmdTokens.length) {
        targetDir = resolveDirForPlatform(targetDir, cmdTokens[i + 1], isWin);
        i += 2;
        continue;
      }
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 0 && GIT_GLOBAL_VALUE_FLAGS.has(tok.slice(0, eqIdx))) {
        i += 1;
        continue;
      }
      if (tok.startsWith("--exec-path=")) {
        i += 1;
        continue;
      }
      if (GIT_GLOBAL_VALUE_FLAGS.has(tok) && i + 1 < cmdTokens.length) {
        i += 2;
        continue;
      }
      if (tok.startsWith("-c") && tok.length > 2) {
        i += 1;
        continue;
      }
      if (GIT_GLOBAL_BOOL_FLAGS.has(tok)) {
        i += 1;
        continue;
      }
      i += 1;
    }
    const subcommand = cmdTokens[i] || "";
    const subArgs = subcommand ? cmdTokens.slice(i + 1) : [];
    if (subcommand) {
      invocations.push({
        targetDir,
        subcommand,
        subArgs,
        env
      });
    }
  }
  return { invocations, finalDir: currentDir };
}
function extractGitInvocations(commandLine, initialCwd = process.cwd(), platform = process.platform) {
  return extractGitInvocationsDetailed(commandLine, initialCwd, 0, platform).invocations;
}
function extractWriteRedirectTargets(segmentText, platform = process.platform, { stdoutOnly = false, includeDevNull = false } = {}) {
  const targets = [];
  if (!segmentText || !segmentText.includes(">")) return targets;
  const isWin = platform === "win32";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < segmentText.length; i += 1) {
    const ch = segmentText[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (!isWin && ch === "\\") {
        escaped = true;
      } else if (isWin && ch === "`") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (!isWin && ch === "\\") {
      escaped = true;
      continue;
    }
    if (isWin && ch === "`") {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch !== ">") continue;
    if (i > 0 && segmentText[i - 1] === "<" && !(i > 1 && segmentText[i - 2] === "<")) {
    } else if (i > 0 && segmentText[i - 1] === "<") {
      continue;
    }
    if (stdoutOnly) {
      let d = i - 1;
      while (d >= 0 && /[0-9]/.test(segmentText[d])) d -= 1;
      if (d < i - 1 && (d === -1 || /[\s;|&()<>]/.test(segmentText[d]))) {
        const fd = segmentText.slice(d + 1, i);
        if (fd !== "1") {
          if (segmentText[i + 1] === ">" || segmentText[i + 1] === "|") i += 1;
          continue;
        }
      }
    }
    let j = i + 1;
    if (segmentText[j] === ">" || segmentText[j] === "|") j += 1;
    if (segmentText[j] === "&") {
      i = j;
      continue;
    }
    while (j < segmentText.length) {
      if (/\s/.test(segmentText[j])) {
        j += 1;
        continue;
      }
      if (!isWin && segmentText[j] === "\\" && segmentText[j + 1] === "\n") {
        j += 2;
        continue;
      }
      if (!isWin && segmentText[j] === "\\" && segmentText[j + 1] === "\r" && segmentText[j + 2] === "\n") {
        j += 3;
        continue;
      }
      break;
    }
    let tok = "";
    let tSingle = false;
    let tDouble = false;
    let tEsc = false;
    while (j < segmentText.length) {
      const c = segmentText[j];
      if (tEsc) {
        tok += c;
        tEsc = false;
        j += 1;
        continue;
      }
      if (tSingle) {
        if (c === "'") tSingle = false;
        else tok += c;
        j += 1;
        continue;
      }
      if (tDouble) {
        if (!isWin && c === "\\") {
          if (segmentText[j + 1] === "\n") {
            j += 2;
            continue;
          }
          if (segmentText[j + 1] === "\r" && segmentText[j + 2] === "\n") {
            j += 3;
            continue;
          }
          tEsc = true;
        } else if (isWin && c === "`") tEsc = true;
        else if (c === '"') tDouble = false;
        else tok += c;
        j += 1;
        continue;
      }
      if (!isWin && c === "\\") {
        if (segmentText[j + 1] === "\n") {
          j += 2;
          continue;
        }
        if (segmentText[j + 1] === "\r" && segmentText[j + 2] === "\n") {
          j += 3;
          continue;
        }
        tEsc = true;
        j += 1;
        continue;
      }
      if (isWin && c === "`") {
        tEsc = true;
        j += 1;
        continue;
      }
      if (c === "'") {
        tSingle = true;
        j += 1;
        continue;
      }
      if (c === '"') {
        tDouble = true;
        j += 1;
        continue;
      }
      if (/[\s;|&()<>]/.test(c)) break;
      tok += c;
      j += 1;
    }
    if (tok && (includeDevNull || tok !== "/dev/null" && (!isWin || tok.toLowerCase() !== "nul"))) {
      targets.push(tok);
    }
    i = Math.max(i, j - 1);
  }
  return targets;
}
function getShellSegmentWriteInfo(cmdTokens, rawSegText, platform = process.platform) {
  if (!Array.isArray(cmdTokens) || cmdTokens.length === 0) {
    return { mutating: false, inlineScript: false };
  }
  const bin = stripWinExeSuffix(basenameForPlatform(cmdTokens[0], platform), platform).toLowerCase();
  if (SHELL_MUTATING_BINS.has(bin) || platform === "win32" && WIN_MUTATING_BINS.has(bin)) {
    return { mutating: true, inlineScript: false };
  }
  if (bin === "sed") {
    const hasInPlace = cmdTokens.slice(1).some((t) => t === "--in-place" || /^-[a-zA-Z]*i/.test(t));
    return { mutating: hasInPlace, inlineScript: false };
  }
  if (bin === "perl") {
    const hasInPlace = cmdTokens.slice(1).some((t) => /^-[a-zA-Z]*i/.test(t));
    if (hasInPlace) return { mutating: true, inlineScript: false };
  }
  if (INLINE_SCRIPT_RUNNERS.has(bin)) {
    const hasInlineFlag = cmdTokens.slice(1).some((t) => t === "-e" || t === "--eval" || t === "-c" || /^-[a-z]*[ec]$/i.test(t));
    if (hasInlineFlag && INLINE_WRITE_HINT_RE.test(rawSegText)) {
      return { mutating: true, inlineScript: true };
    }
  }
  if (isGitBinary(cmdTokens[0], platform)) {
    const mutatingGit = cmdTokens.slice(1).some((t) => t === "rm" || t === "mv" || t === "checkout" || t === "restore" || t === "clean");
    if (mutatingGit) return { mutating: true, inlineScript: false };
  }
  return { mutating: false, inlineScript: false };
}
var SSH_VALUE_FLAGS = /* @__PURE__ */ new Set([
  "-B",
  "-b",
  "-c",
  "-D",
  "-E",
  "-e",
  "-F",
  "-I",
  "-i",
  "-J",
  "-L",
  "-l",
  "-m",
  "-O",
  "-o",
  "-p",
  "-Q",
  "-R",
  "-S",
  "-W",
  "-w"
]);
function extractSshRemoteCommand(cmdTokens, platform = process.platform) {
  if (!Array.isArray(cmdTokens) || cmdTokens.length < 2) return "";
  let i = 1;
  while (i < cmdTokens.length) {
    const tok = String(cmdTokens[i] || "");
    if (!tok) {
      i += 1;
      continue;
    }
    if (tok === "--") {
      i += 1;
      break;
    }
    if (SSH_VALUE_FLAGS.has(tok)) {
      i += 2;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 2 && SSH_VALUE_FLAGS.has(tok.slice(0, 2))) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  if (i >= cmdTokens.length) return "";
  const remoteTokens = cmdTokens.slice(i + 1);
  if (remoteTokens.length === 0) return "";
  if (remoteTokens.length === 1) return String(remoteTokens[0] || "");
  const unwrapped = extractInlineShellString(remoteTokens, platform);
  if (unwrapped) return unwrapped;
  return remoteTokens.join(" ");
}
function extractCommandSubstitutions(bodyText, platform = process.platform) {
  const subs = [];
  if (!bodyText || typeof bodyText !== "string") return subs;
  const isWin = platform === "win32";
  for (let i = 0; i < bodyText.length; i += 1) {
    const ch = bodyText[i];
    if (!isWin && ch === "\\") {
      const next = bodyText[i + 1];
      if (next === "$" || next === "`" || next === "\\") i += 1;
      continue;
    }
    if (ch === "$" && bodyText[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      let inS = false;
      let inD = false;
      let esc = false;
      while (j < bodyText.length && depth > 0) {
        const c = bodyText[j];
        if (esc) {
          esc = false;
          j += 1;
          continue;
        }
        if (inS) {
          if (c === "'") inS = false;
          j += 1;
          continue;
        }
        if (inD) {
          if (!isWin && c === "\\") esc = true;
          else if (c === '"') inD = false;
          j += 1;
          continue;
        }
        if (!isWin && c === "\\") {
          esc = true;
          j += 1;
          continue;
        }
        if (c === "'") inS = true;
        else if (c === '"') inD = true;
        else if (c === "(") depth += 1;
        else if (c === ")") depth -= 1;
        j += 1;
      }
      const end = depth === 0 ? j - 1 : bodyText.length;
      const inner = bodyText.slice(i + 2, end).trim();
      if (inner) subs.push(inner);
      i = depth === 0 ? end : bodyText.length - 1;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      let inner = "";
      while (j < bodyText.length) {
        const c = bodyText[j];
        if (!isWin && c === "\\" && (bodyText[j + 1] === "`" || bodyText[j + 1] === "\\" || bodyText[j + 1] === "$")) {
          inner += bodyText[j + 1];
          j += 2;
          continue;
        }
        if (c === "`") break;
        inner += c;
        j += 1;
      }
      if (inner.trim()) subs.push(inner.trim());
      i = j;
    }
  }
  return subs;
}
function stripLeadingShellKeywords(tokens) {
  const out = [...tokens];
  while (out.length > 0 && (out[0] === "then" || out[0] === "else" || out[0] === "do")) {
    out.shift();
  }
  return out;
}
function hasTeeFileOperand(cmdTokens) {
  let afterDD = false;
  for (let i = 1; i < cmdTokens.length; i += 1) {
    const t = String(cmdTokens[i] || "");
    if (!t) continue;
    if (/^(?:\d*(?:>>?|>\||<<-?|<>)|&>>?)$/.test(t)) {
      i += 1;
      continue;
    }
    if (/^(?:\d*(?:>>?|>\||<<-?|<>)|&>>?)/.test(t)) continue;
    if (afterDD) {
      if (t !== "-") return true;
      continue;
    }
    if (t === "--") {
      afterDD = true;
      continue;
    }
    if (t.startsWith("-") && t.length > 1) continue;
    if (t !== "-") return true;
  }
  return false;
}
function isPureFileWriteCommand(segText, cmdTokens, sepAfter, platform) {
  if (sepAfter === "|") return false;
  const base = stripWinExeSuffix(basenameForPlatform(cmdTokens[0], platform), platform).toLowerCase();
  if (base !== "cat" && base !== "tee") return false;
  const hasStdoutRedir = extractWriteRedirectTargets(segText, platform, { stdoutOnly: true, includeDevNull: true }).length > 0;
  if (base === "cat") return hasStdoutRedir;
  return hasStdoutRedir || hasTeeFileOperand(cmdTokens);
}
function classifyCompletedHeredoc(seg, nextSeg, platform) {
  const cleanedSeg = stripUnquotedGroupDelimiters(seg.text);
  const rawTokens = tokenizeSegment(cleanedSeg, null, platform);
  const { cmdTokens: wrapped } = parseCommandWrapper(rawTokens, platform);
  const cmdTokens = stripLeadingShellKeywords(wrapped);
  if (cmdTokens.length === 0) return "inline-exec";
  const bin = stripWinExeSuffix(basenameForPlatform(cmdTokens[0], platform), platform).toLowerCase();
  if (bin === "ssh") {
    const remoteCmd = extractSshRemoteCommand(cmdTokens, platform);
    if (remoteCmd) {
      const remoteSegs = splitShellSegmentsWithOffsets(remoteCmd, "linux");
      if (remoteSegs.length === 1) {
        const rClean = stripUnquotedGroupDelimiters(remoteSegs[0].text);
        const rWrap = parseCommandWrapper(tokenizeSegment(rClean, null, "linux"), "linux");
        const rCmd = stripLeadingShellKeywords(rWrap.cmdTokens);
        if (rCmd.length > 0 && isPureFileWriteCommand(remoteSegs[0].text, rCmd, remoteSegs[0].sepAfter, "linux")) {
          return "file-write";
        }
      }
    }
    return "ssh";
  }
  if (isPureFileWriteCommand(seg.text, cmdTokens, seg.sepAfter, platform)) {
    return "file-write";
  }
  if (bin === "cat" && seg.sepAfter === "|" && nextSeg) {
    const nextClean = stripUnquotedGroupDelimiters(nextSeg.text);
    const nextWrap = parseCommandWrapper(tokenizeSegment(nextClean, null, platform), platform);
    const nextCmd = stripLeadingShellKeywords(nextWrap.cmdTokens);
    if (nextCmd.length > 0) {
      const nextBin = stripWinExeSuffix(basenameForPlatform(nextCmd[0], platform), platform).toLowerCase();
      if (nextBin === "ssh") return "ssh";
    }
  }
  return "inline-exec";
}
function stripAndExtractHeredocs(commandLine, platform = process.platform) {
  if (!commandLine || typeof commandLine !== "string" || !commandLine.includes("<<")) {
    return {
      sanitizedCommand: typeof commandLine === "string" ? commandLine : "",
      sshBodies: [],
      inlineSubstitutions: [],
      unterminatedCount: 0
    };
  }
  const isWin = platform === "win32";
  const lines = commandLine.split(/\r?\n/);
  const dropLineIdx = /* @__PURE__ */ new Set();
  const pendingQueue = [];
  const completedHeredocs = [];
  let consumingBody = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let logicalLines = [];
  let logicalStartLine = 0;
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    if (consumingBody && pendingQueue.length > 0) {
      const cur = pendingQueue[0];
      const matchCandidate = cur.stripTabs ? line.replace(/^\t+/, "") : line;
      if (matchCandidate === cur.delimiter) {
        cur.terminated = true;
        cur.closeLineIdx = li;
        pendingQueue.shift();
        completedHeredocs.push(cur);
        if (pendingQueue.length === 0) {
          consumingBody = false;
          logicalLines = [];
          logicalStartLine = li + 1;
        }
      } else {
        cur.bodyLineIndices.push(li);
        cur.bodyLines.push(line);
      }
      continue;
    }
    if (logicalLines.length === 0) logicalStartLine = li;
    const prefixLen = logicalLines.reduce((sum, l) => sum + l.length + 1, 0);
    logicalLines.push(line);
    let lineEndsWithContinuation = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (inDouble) {
        if (!isWin && ch === "\\") {
          if (i === line.length - 1) lineEndsWithContinuation = true;
          escaped = true;
          continue;
        }
        if (isWin && ch === "`") {
          escaped = true;
          continue;
        }
        if (ch === '"') inDouble = false;
        continue;
      }
      if (!isWin && ch === "\\") {
        if (i === line.length - 1) lineEndsWithContinuation = true;
        else escaped = true;
        continue;
      }
      if (isWin && ch === "`") {
        escaped = true;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
      if (ch === "#") {
        const prev = i > 0 ? line[i - 1] : "";
        if (i === 0 || /[\s;|&()]/.test(prev)) break;
      }
      if (ch === "<" && line[i + 1] === "<") {
        if (line[i + 2] === "<") {
          i += 2;
          continue;
        }
        const stripTabs = line[i + 2] === "-";
        let j = stripTabs ? i + 3 : i + 2;
        while (j < line.length && (line[j] === " " || line[j] === "	")) j += 1;
        let delim = "";
        let quoted = false;
        let dSingle = false;
        let dDouble = false;
        let dEsc = false;
        while (j < line.length) {
          const c = line[j];
          if (dEsc) {
            delim += c;
            quoted = true;
            dEsc = false;
            j += 1;
            continue;
          }
          if (dSingle) {
            if (c === "'") dSingle = false;
            else delim += c;
            j += 1;
            continue;
          }
          if (dDouble) {
            if (!isWin && c === "\\" && (line[j + 1] === '"' || line[j + 1] === "\\" || line[j + 1] === "$")) {
              dEsc = true;
              j += 1;
              continue;
            }
            if (c === '"') dDouble = false;
            else delim += c;
            j += 1;
            continue;
          }
          if (!isWin && c === "\\") {
            dEsc = true;
            quoted = true;
            j += 1;
            continue;
          }
          if (c === "'") {
            dSingle = true;
            quoted = true;
            j += 1;
            continue;
          }
          if (c === '"') {
            dDouble = true;
            quoted = true;
            j += 1;
            continue;
          }
          if (/[\s;|&()<>]/.test(c)) break;
          delim += c;
          j += 1;
        }
        if (delim) {
          pendingQueue.push({
            delimiter: delim,
            stripTabs,
            quoted,
            headerOffset: prefixLen + i,
            headerText: "",
            logicalStartLine,
            bodyLineIndices: [],
            bodyLines: [],
            closeLineIdx: -1,
            terminated: false
          });
          i = j - 1;
        }
      }
    }
    if (lineEndsWithContinuation) {
      escaped = false;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (pendingQueue.length > 0) {
        const headerText = logicalLines.join("\n");
        for (const h of pendingQueue) {
          if (!h.headerText) h.headerText = headerText;
        }
        consumingBody = true;
      } else {
        logicalLines = [];
      }
    }
  }
  const sshBodies = [];
  const inlineSubstitutions = [];
  for (const h of completedHeredocs) {
    const segs = splitShellSegmentsWithOffsets(h.headerText, platform);
    let segIdx = segs.findIndex((s) => h.headerOffset >= s.start && h.headerOffset <= s.end);
    if (segIdx === -1) segIdx = segs.length - 1;
    const seg = segIdx >= 0 ? segs[segIdx] : { text: h.headerText, sepBefore: "", sepAfter: "" };
    const nextSeg = segIdx >= 0 && segIdx + 1 < segs.length ? segs[segIdx + 1] : null;
    const kind = classifyCompletedHeredoc(seg, nextSeg, platform);
    const body = h.bodyLines.join("\n");
    if (kind === "file-write") {
      for (const idx of h.bodyLineIndices) dropLineIdx.add(idx);
      if (h.closeLineIdx >= 0) dropLineIdx.add(h.closeLineIdx);
      if (!h.quoted) {
        inlineSubstitutions.push(...extractCommandSubstitutions(body, platform));
      }
    } else if (kind === "ssh") {
      for (const idx of h.bodyLineIndices) dropLineIdx.add(idx);
      if (h.closeLineIdx >= 0) dropLineIdx.add(h.closeLineIdx);
      sshBodies.push({ body, quoted: h.quoted, headerText: seg.text });
    } else {
      if (h.closeLineIdx >= 0) dropLineIdx.add(h.closeLineIdx);
    }
  }
  return {
    sanitizedCommand: lines.filter((_, idx) => !dropLineIdx.has(idx)).join("\n"),
    sshBodies,
    inlineSubstitutions,
    unterminatedCount: pendingQueue.length
  };
}

// core/shared/git-workflow-core.mjs
var PROTECTED_BRANCHES = DEFAULT_PROTECTED_BRANCHES;
var VALID_MODE_SET = new Set(VALID_WORKFLOW_MODES);
var ENGINE_MARKER_RE = /studio[\\/]plugin[\\/]maga-git-workflow[\\/]hooks[\\/]git-guard\.mjs|\.githooks[\\/]guard-main-branch\.mjs/;
function gitExecEnv() {
  return { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
}
function getDefaultStateDir(explicit) {
  return path3.resolve(
    explicit || process.env.ANTI_CLAUDE_STATE_DIR || path3.join(os2.homedir(), ".gemini", "antigravity", "anti-claude")
  );
}
var realpathNative2 = fs2.realpathSync.native || fs2.realpathSync;
function resolveExistingPrefixRealpath(targetPath) {
  let cur = path3.resolve(targetPath);
  const tail = [];
  while (!fs2.existsSync(cur)) {
    const parent = path3.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path3.basename(cur));
    cur = parent;
  }
  let realBase = cur;
  try {
    realBase = realpathNative2(cur);
  } catch {
  }
  return tail.length > 0 ? path3.join(realBase, ...tail) : realBase;
}
function isInsideDir(targetPath, baseDir) {
  if (!targetPath || !baseDir) return false;
  const resolvedTarget = resolveExistingPrefixRealpath(targetPath);
  const resolvedBase = resolveExistingPrefixRealpath(baseDir);
  const a = CASE_INSENSITIVE_FS ? resolvedTarget.toLowerCase() : resolvedTarget;
  const b = CASE_INSENSITIVE_FS ? resolvedBase.toLowerCase() : resolvedBase;
  const rel = path3.relative(b, a);
  return rel === "" || !rel.startsWith("..") && !path3.isAbsolute(rel);
}
function findNearestGitCandidateDir(dirPath) {
  if (!dirPath || typeof dirPath !== "string") {
    return { existingDir: "", hasGitHint: false, gitHintRoot: "", isBareHint: false };
  }
  let cur = path3.resolve(expandHome(dirPath));
  while (true) {
    try {
      const st = fs2.statSync(cur, { throwIfNoEntry: false });
      if (st && st.isDirectory()) break;
    } catch {
    }
    const parent = path3.dirname(cur);
    if (parent === cur) {
      return { existingDir: "", hasGitHint: false, gitHintRoot: "", isBareHint: false };
    }
    cur = parent;
  }
  let probe = cur;
  while (true) {
    try {
      const gitEntry = fs2.lstatSync(path3.join(probe, ".git"), { throwIfNoEntry: false });
      if (gitEntry) return { existingDir: cur, hasGitHint: true, gitHintRoot: probe, isBareHint: false };
      const headEntry = fs2.lstatSync(path3.join(probe, "HEAD"), { throwIfNoEntry: false });
      const objEntry = fs2.lstatSync(path3.join(probe, "objects"), { throwIfNoEntry: false });
      if (headEntry && objEntry && objEntry.isDirectory()) {
        return { existingDir: cur, hasGitHint: true, gitHintRoot: probe, isBareHint: true };
      }
    } catch {
    }
    const parent = path3.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return { existingDir: cur, hasGitHint: false, gitHintRoot: "", isBareHint: false };
}
function resolveGitContextDetailed(dirPath) {
  const { existingDir, hasGitHint, gitHintRoot, isBareHint } = findNearestGitCandidateDir(dirPath);
  if (!existingDir || !hasGitHint) {
    return { ctx: null, error: null, hasGitHint: false, gitHintRoot: "", isBareHint: false };
  }
  let topAndGit = "";
  try {
    topAndGit = execFileSync("git", ["-C", existingDir, "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], {
      encoding: "utf8",
      timeout: 2e3,
      windowsHide: true,
      env: gitExecEnv(),
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (err) {
    const timedOut = Boolean(err?.killed && err?.signal === "SIGTERM");
    return {
      ctx: null,
      error: timedOut ? "git rev-parse timed out" : `git rev-parse failed (${String(err?.message || "error").split("\n")[0]})`,
      hasGitHint: true,
      gitHintRoot,
      isBareHint
    };
  }
  const lines = topAndGit.trim().split(/\r?\n/);
  if (lines.length < 3) {
    return { ctx: null, error: null, hasGitHint: true, gitHintRoot, isBareHint };
  }
  const topLevel = getRealPathPreserveCase(lines[0].trim());
  const gitDir = getRealPathPreserveCase(path3.resolve(existingDir, lines[1].trim()));
  const commonDir = getRealPathPreserveCase(path3.resolve(existingDir, lines[2].trim()));
  const commonDirKey = normalizePolicyKey(commonDir);
  const isLinkedWorktree = normalizePolicyKey(gitDir) !== commonDirKey;
  const mainRoot = path3.basename(commonDir) === ".git" ? path3.dirname(commonDir) : topLevel;
  let branch = null;
  let detached = false;
  try {
    const out = execFileSync("git", ["-C", existingDir, "symbolic-ref", "--short", "HEAD"], {
      encoding: "utf8",
      timeout: 2e3,
      windowsHide: true,
      env: gitExecEnv(),
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    branch = out || null;
  } catch {
    branch = null;
    detached = true;
  }
  const merging = fs2.existsSync(path3.join(gitDir, "MERGE_HEAD"));
  return {
    ctx: {
      topLevel,
      gitDir,
      commonDir,
      commonDirKey,
      mainRoot,
      branch,
      detached,
      merging,
      isLinkedWorktree
    },
    error: null,
    hasGitHint: true
  };
}
function resolveGitContext(dirPath) {
  return resolveGitContextDetailed(dirPath).ctx;
}
function readWorkflowPolicy({ stateDir = "", policyFile = "" } = {}) {
  const target = policyFile || path3.join(getDefaultStateDir(stateDir), "git-workflow-policy.json");
  const defaults = {
    schema: 1,
    defaultMode: "observe",
    blockForcePushProtected: true,
    blockPushTags: false,
    projects: {}
  };
  try {
    if (!fs2.existsSync(target)) return defaults;
    const raw = JSON.parse(fs2.readFileSync(target, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
    const defaultMode = VALID_MODE_SET.has(raw.defaultMode) ? raw.defaultMode : "observe";
    const projects = raw.projects && typeof raw.projects === "object" && !Array.isArray(raw.projects) ? raw.projects : {};
    return {
      schema: 1,
      defaultMode,
      blockForcePushProtected: raw.blockForcePushProtected !== false,
      blockPushTags: raw.blockPushTags === true,
      projects
    };
  } catch {
    return defaults;
  }
}
var LOCAL_AGENTS_HOOK_PATH_RE = /(?:^|[\\/])\.agents[\\/]hooks[\\/]/i;
function resolveLocalHookCommonDirKey(opts = {}) {
  if (!opts?.isLocalRepoHook) return "";
  if (typeof opts._resolvedLocalHookCommonDirKey === "string") {
    return opts._resolvedLocalHookCommonDirKey;
  }
  if (typeof opts.localRepoCommonDir === "string" && opts.localRepoCommonDir.trim()) {
    return normalizePolicyKey(opts.localRepoCommonDir.trim());
  }
  let candidateDir = typeof opts.localRepoRoot === "string" && opts.localRepoRoot.trim() ? opts.localRepoRoot.trim() : "";
  if (!candidateDir && typeof opts.hookScriptPath === "string" && LOCAL_AGENTS_HOOK_PATH_RE.test(opts.hookScriptPath)) {
    candidateDir = path3.dirname(path3.resolve(opts.hookScriptPath));
  }
  if (!candidateDir) return "";
  const ctx = resolveGitContext(candidateDir);
  return ctx?.commonDirKey || "";
}
function isForeignRepoForLocalHook(ctx, opts = {}) {
  const localKey = resolveLocalHookCommonDirKey(opts);
  if (!localKey || !ctx) return false;
  if (ctx.commonDirKey) return ctx.commonDirKey !== localKey;
  if (ctx.mainRoot) return normalizePolicyKey(path3.join(ctx.mainRoot, ".git")) !== localKey;
  return false;
}
function resolveEffectiveProjectPolicy(ctx, policy, opts = {}) {
  const forced = opts?.forcedPolicy;
  if (forced && typeof forced === "object" && !isForeignRepoForLocalHook(ctx, opts)) {
    const mode2 = VALID_MODE_SET.has(forced.mode) ? forced.mode : "worktree-only";
    const prot2 = getProtectedBranchesForRepo(ctx?.commonDir || "", forced.protectedBranches || null);
    return {
      mode: mode2,
      blockForcePushProtected: forced.blockForcePushProtected !== false,
      blockPushTags: forced.blockPushTags === true,
      protectedBranches: prot2,
      localOnlyPaths: Array.isArray(forced.localOnlyPaths) ? forced.localOnlyPaths : [],
      source: "local-guardrail",
      entry: null
    };
  }
  const projects = policy?.projects || {};
  const { entry: matchedEntry, source } = findMatchingProjectEntry(projects, {
    commonDirKey: ctx?.commonDirKey || "",
    mainRoot: ctx?.mainRoot || ""
  });
  const fallbackMode = VALID_MODE_SET.has(policy?.defaultMode) ? policy.defaultMode : "observe";
  const mode = resolveProjectMode(matchedEntry, fallbackMode);
  const prot = getProtectedBranchesForRepo(ctx?.commonDir || "", source === "project" ? matchedEntry?.protectedBranches || null : null);
  return {
    mode,
    blockForcePushProtected: policy?.blockForcePushProtected !== false,
    blockPushTags: typeof matchedEntry?.blockPushTags === "boolean" ? matchedEntry.blockPushTags : policy?.blockPushTags === true,
    protectedBranches: prot,
    localOnlyPaths: source === "project" && Array.isArray(matchedEntry?.localOnlyPaths) ? matchedEntry.localOnlyPaths : [],
    sanitizeExclude: source === "project" ? sanitizeExcludeList(matchedEntry?.sanitizeExclude) : [],
    source,
    entry: matchedEntry
  };
}
function extractCommandTargetsFromHookDef(rawCmd) {
  const tokens = tokenizeSegment(String(rawCmd || "").trim());
  if (tokens.length === 0) return "";
  const { cmdTokens } = parseCommandWrapper(tokens);
  if (cmdTokens.length === 0) return "";
  const exe = path3.basename(cmdTokens[0]).toLowerCase();
  if (exe === "node" || exe === "node.exe" || exe === "bun" || exe === "deno") {
    for (let i = 1; i < cmdTokens.length; i += 1) {
      if (!cmdTokens[i].startsWith("-")) return cmdTokens[i];
    }
    return "";
  }
  return cmdTokens[0];
}
function hasValidLocalGuardrail(mainRoot) {
  if (!mainRoot) return false;
  try {
    const realMain = realpathNative2(mainRoot);
    const agentsDir = path3.join(realMain, ".agents");
    const hooksDir = path3.join(agentsDir, "hooks");
    const hooksJsonPath = path3.join(agentsDir, "hooks.json");
    if (!fs2.existsSync(hooksJsonPath)) return false;
    const parsed = JSON.parse(fs2.readFileSync(hooksJsonPath, "utf8"));
    const guardCfg = parsed && typeof parsed === "object" ? parsed["maga-git-guardrail"] : null;
    if (!guardCfg || typeof guardCfg !== "object") return false;
    const preHandlers = Array.isArray(guardCfg.PreToolUse) ? guardCfg.PreToolUse : [];
    if (preHandlers.length === 0) return false;
    const commands = [];
    for (const entry of preHandlers) {
      if (entry && typeof entry.command === "string") commands.push(entry.command);
      if (Array.isArray(entry?.hooks)) {
        for (const sub of entry.hooks) {
          if (sub && typeof sub.command === "string") commands.push(sub.command);
        }
      }
    }
    if (commands.length === 0) return false;
    for (const cmd of commands) {
      const rawScript = extractCommandTargetsFromHookDef(cmd);
      if (!rawScript) return false;
      const absScript = path3.resolve(agentsDir, expandHome(rawScript));
      if (!fs2.existsSync(absScript)) return false;
      const realScript = realpathNative2(absScript);
      const realHooksDir = fs2.existsSync(hooksDir) ? realpathNative2(hooksDir) : hooksDir;
      if (!isInsideDir(realScript, realHooksDir)) return false;
      const a = CASE_INSENSITIVE_FS ? realScript.toLowerCase() : realScript;
      const b = CASE_INSENSITIVE_FS ? realHooksDir.toLowerCase() : realHooksDir;
      if (a === b) return false;
      const body = fs2.readFileSync(realScript, "utf8");
      if (!ENGINE_MARKER_RE.test(body)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
export {
  ENV_ASSIGNMENT_RE,
  PROTECTED_BRANCHES,
  VALID_WORKFLOW_MODES,
  expandHome,
  extractCommandSubstitutions,
  extractGitInvocations,
  extractGitInvocationsDetailed,
  extractInlineShellString,
  extractSshRemoteCommand,
  extractWriteRedirectTargets,
  findNearestGitCandidateDir,
  getDefaultStateDir,
  getShellSegmentWriteInfo,
  gitExecEnv,
  hasValidLocalGuardrail,
  isForeignRepoForLocalHook,
  isGitBinary,
  isInsideDir,
  parseCommandWrapper,
  readWorkflowPolicy,
  resolveDirectoryChange,
  resolveEffectiveProjectPolicy,
  resolveExistingPrefixRealpath,
  resolveGitContext,
  resolveGitContextDetailed,
  resolveLocalHookCommonDirKey,
  splitShellSegments,
  splitShellSegmentsWithOffsets,
  splitShellSegmentsWithOps,
  stripAndExtractHeredocs,
  stripUnquotedGroupDelimiters,
  tokenizeSegment
};
