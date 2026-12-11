// @generated from core/shared@e57d7ea0987ccedb24b1e927639e4773bfab76f0 DO NOT EDIT
// core/shared/auto-compact-core.mjs
import os2 from "node:os";
import path2 from "node:path";

// studio/shared/eos-leak-guard.mjs
var FAST_NEEDLES = ["<SYSTEM_MESSAGE>", "not actually sent by the user"];
var HALLUCINATED_TAIL_PATTERNS = [
  // 1. Bare role-switch line followed by Antigravity's exact system-message disclaimer
  /(?:^|\r?\n)[ \t]*(?:user|system|model|assistant)[ \t]*(?:\r?\n)+[ \t]*The following is a <SYSTEM_MESSAGE> not actually sent by the user\./i,
  // 2. Full two-sentence Antigravity disclaimer directly followed by a <SYSTEM_MESSAGE> tag
  /(?:^|\r?\n)[ \t]*The following is a <SYSTEM_MESSAGE> not actually sent by the user\.\s+It is provided by the system as important information to pay attention to\.[\s\r\n]*<SYSTEM_MESSAGE>/i,
  // 3. Bare role-switch line directly followed by <SYSTEM_MESSAGE> [Message|board] envelope
  /(?:^|\r?\n)[ \t]*(?:user|system)[ \t]*(?:\r?\n)+[ \t]*<SYSTEM_MESSAGE>[\s\r\n]*\[(?:Message|board)\b/i,
  // 4. Bare unquoted <SYSTEM_MESSAGE> [Message] timestamp=ISO... envelope on a fresh line
  /(?:^|\r?\n)[ \t]*<SYSTEM_MESSAGE>[\s\r\n]*\[Message\]\s+timestamp=\d{4}-\d{2}-\d{2}T/i
];
function hasAnyFastNeedle(text) {
  for (const needle of FAST_NEEDLES) {
    if (text.includes(needle)) return true;
  }
  return false;
}
function maskMarkdownCodeSpans(text) {
  const n = text.length;
  const out = new Array(n);
  let i = 0;
  let atLineStart = true;
  let inFenceChar = "";
  let inFenceLen = 0;
  while (i < n) {
    const ch = text[i];
    if (atLineStart) {
      let j = i;
      let spaces = 0;
      while (j < n && text[j] === " " && spaces < 3) {
        j += 1;
        spaces += 1;
      }
      const marker = text[j];
      if (marker === "`" || marker === "~") {
        let k = j;
        while (k < n && text[k] === marker) k += 1;
        const runLen = k - j;
        if (runLen >= 3) {
          let lineEnd = k;
          while (lineEnd < n && text[lineEnd] !== "\n") lineEnd += 1;
          const restOfLine = text.slice(k, lineEnd);
          if (!inFenceChar) {
            if (marker === "~" || !restOfLine.includes("`")) {
              inFenceChar = marker;
              inFenceLen = runLen;
              for (let p = i; p < lineEnd; p += 1) out[p] = text[p] === "\r" ? "\r" : " ";
              if (lineEnd < n) {
                out[lineEnd] = "\n";
                i = lineEnd + 1;
                atLineStart = true;
                continue;
              }
              i = lineEnd;
              break;
            }
          } else if (marker === inFenceChar && runLen >= inFenceLen && /^[ \t\r]*$/.test(restOfLine)) {
            inFenceChar = "";
            inFenceLen = 0;
            for (let p = i; p < lineEnd; p += 1) out[p] = text[p] === "\r" ? "\r" : " ";
            if (lineEnd < n) {
              out[lineEnd] = "\n";
              i = lineEnd + 1;
              atLineStart = true;
              continue;
            }
            i = lineEnd;
            break;
          }
        }
      }
    }
    if (inFenceChar) {
      out[i] = ch === "\n" || ch === "\r" ? ch : " ";
      atLineStart = ch === "\n";
      i += 1;
      continue;
    }
    if (ch === "`") {
      let k = i;
      while (k < n && text[k] === "`") k += 1;
      const tickLen = k - i;
      let closeIdx = -1;
      let scan = k;
      while (scan < n) {
        if (text[scan] === "\n" && scan + 1 < n && (text[scan + 1] === "\n" || text[scan + 1] === "\r" && scan + 2 < n && text[scan + 2] === "\n") || text[scan] === "\r" && scan + 3 < n && text[scan + 1] === "\n" && text[scan + 2] === "\r" && text[scan + 3] === "\n") {
          break;
        }
        if (text[scan] === "`") {
          let cEnd = scan;
          while (cEnd < n && text[cEnd] === "`") cEnd += 1;
          if (cEnd - scan === tickLen) {
            closeIdx = cEnd;
            break;
          }
          scan = cEnd;
          continue;
        }
        scan += 1;
      }
      if (closeIdx !== -1) {
        for (let p = i; p < closeIdx; p += 1) {
          out[p] = text[p] === "\n" || text[p] === "\r" ? text[p] : " ";
        }
        atLineStart = text[closeIdx - 1] === "\n";
        i = closeIdx;
        continue;
      }
      for (let p = i; p < k; p += 1) out[p] = "`";
      atLineStart = false;
      i = k;
      continue;
    }
    out[i] = ch;
    atLineStart = ch === "\n";
    i += 1;
  }
  return out.join("");
}
function findHallucinatedSystemTailIndex(text) {
  if (typeof text !== "string" || text.length < 24 || !hasAnyFastNeedle(text)) {
    return { matched: false, index: -1, leakedChars: 0, leakedLines: 0 };
  }
  const masked = maskMarkdownCodeSpans(text);
  if (!hasAnyFastNeedle(masked)) {
    return { matched: false, index: -1, leakedChars: 0, leakedLines: 0 };
  }
  let bestIdx = -1;
  for (const re of HALLUCINATED_TAIL_PATTERNS) {
    const m = re.exec(masked);
    if (m && (bestIdx === -1 || m.index < bestIdx)) {
      bestIdx = m.index;
    }
  }
  if (bestIdx === -1) {
    return { matched: false, index: -1, leakedChars: 0, leakedLines: 0 };
  }
  const leakedText = text.slice(bestIdx).replace(/^(?:\r?\n)+/, "");
  const leakedLines = leakedText ? leakedText.split(/\r?\n/).length : 0;
  return {
    matched: true,
    index: bestIdx,
    leakedChars: leakedText.length,
    leakedLines
  };
}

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

// core/shared/proto-wire.mjs
function readUtf8(val) {
  if (!(val instanceof Uint8Array)) return "";
  return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString("utf8");
}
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

// core/shared/sqlite.mjs
import { copyFileSync, existsSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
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
function withTempCopyDb(dbPath, fn, DbCtor, timeout, tmpDir = os.tmpdir()) {
  tempCopySeq = (tempCopySeq + 1) % 1e5;
  const tmpBase = path.join(tmpDir, `agy-sqlite-${process.pid}-${Date.now()}-${tempCopySeq}.db`);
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
  tmpDir = os.tmpdir(),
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

// core/shared/auto-compact-core.mjs
function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}
function expandCronField(expr, minVal, maxVal) {
  const raw = String(expr || "").trim();
  if (!raw) return null;
  const set = /* @__PURE__ */ new Set();
  for (const part of raw.split(",")) {
    const seg = part.trim();
    if (!seg) return null;
    const slashParts = seg.split("/");
    if (slashParts.length > 2) return null;
    const [rangePart, stepStr] = slashParts;
    let step = 1;
    if (stepStr !== void 0) {
      if (!/^\d+$/.test(stepStr)) return null;
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) return null;
    }
    let start = minVal;
    let end = maxVal;
    if (rangePart === "*") {
      start = minVal;
      end = maxVal;
    } else if (/^\d+$/.test(rangePart)) {
      start = Number(rangePart);
      end = stepStr !== void 0 ? maxVal : start;
    } else {
      const m = rangePart.match(/^(\d+)-(\d+)$/);
      if (!m) return null;
      start = Number(m[1]);
      end = Number(m[2]);
    }
    if (start < minVal || end > maxVal || start > end) return null;
    for (let v = start; v <= end; v += step) {
      set.add(v);
    }
  }
  return set.size > 0 ? Array.from(set).sort((a, b) => a - b) : null;
}
function isValidCronConstraint(expr, minVal, maxVal) {
  return expandCronField(expr, minVal, maxVal) !== null;
}
function estimateCronIntervalSec(expr) {
  const fields = String(expr || "").trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) return 0;
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = fields;
  const mins = expandCronField(minExpr, 0, 59);
  const hours = expandCronField(hourExpr, 0, 23);
  if (!mins || !hours) return 0;
  if (!isValidCronConstraint(domExpr, 1, 31) || !isValidCronConstraint(monExpr, 1, 12) || !isValidCronConstraint(dowExpr, 0, 7)) {
    return 0;
  }
  const occurrences = [];
  for (const h of hours) {
    for (const m of mins) {
      occurrences.push(h * 60 + m);
    }
  }
  if (occurrences.length === 0) return 0;
  if (occurrences.length === 1) return 86400;
  let minGapMin = 1440;
  for (let i = 1; i < occurrences.length; i++) {
    minGapMin = Math.min(minGapMin, occurrences[i] - occurrences[i - 1]);
  }
  minGapMin = Math.min(minGapMin, occurrences[0] + 1440 - occurrences[occurrences.length - 1]);
  return minGapMin > 0 ? minGapMin * 60 : 0;
}
function estimateNextCronRemainingSec(expr, nowMs = Date.now()) {
  const fields = String(expr || "").trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) return 0;
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = fields;
  const mins = expandCronField(minExpr, 0, 59);
  const hours = expandCronField(hourExpr, 0, 23);
  const doms = expandCronField(domExpr, 1, 31);
  const mons = expandCronField(monExpr, 1, 12);
  const dowsRaw = expandCronField(dowExpr, 0, 7);
  if (!mins || !hours || !doms || !mons || !dowsRaw) return 0;
  const domWild = domExpr === "*";
  const dowWild = dowExpr === "*";
  const domSet = new Set(doms);
  const monSet = new Set(mons);
  const dowSet = new Set(dowsRaw.map((d) => d === 7 ? 0 : d));
  const startDate = new Date(Number(nowMs) > 0 ? Number(nowMs) : Date.now());
  const baseMs = startDate.getTime();
  const baseYear = startDate.getFullYear();
  const baseMonth = startDate.getMonth();
  const baseDay = startDate.getDate();
  const curMinOfDay = startDate.getHours() * 60 + startDate.getMinutes();
  for (let dayOffset = 0; dayOffset <= 1462; dayOffset++) {
    const dayDate = new Date(baseYear, baseMonth, baseDay + dayOffset, 0, 0, 0, 0);
    if (!monSet.has(dayDate.getMonth() + 1)) continue;
    const dom = dayDate.getDate();
    const dow = dayDate.getDay();
    const dayMatches = domWild && dowWild ? true : domWild ? dowSet.has(dow) : dowWild ? domSet.has(dom) : domSet.has(dom) || dowSet.has(dow);
    if (!dayMatches) continue;
    for (const h of hours) {
      for (const m of mins) {
        if (dayOffset === 0 && h * 60 + m <= curMinOfDay) continue;
        const candMs = new Date(dayDate.getFullYear(), dayDate.getMonth(), dayDate.getDate(), h, m, 0, 0).getTime();
        if (candMs > baseMs) {
          return Math.max(1, Math.ceil((candMs - baseMs) / 1e3));
        }
      }
    }
  }
  return 0;
}
function computeMinEffectiveWaitSec(intervalSec, minWaitSec) {
  const interval = Math.max(0, Number(intervalSec) || 0);
  const minW = Math.max(0, Number(minWaitSec) || 0);
  return Math.min(interval, Math.max(minW, 360));
}
function readStepCreatedEpochSec(metadataBuf) {
  if (!(metadataBuf instanceof Uint8Array) || metadataBuf.length === 0) return 0;
  try {
    const meta = parseProtoFieldsLast(metadataBuf);
    const tsRaw = meta.get(1);
    if (!(tsRaw instanceof Uint8Array)) return 0;
    const tsSub = parseProtoFieldsLast(tsRaw);
    const sec = Number(tsSub.get(1) || 0);
    return Number.isFinite(sec) && sec > 0 ? sec : 0;
  } catch {
    return 0;
  }
}
function escapeRegExpStr(s) {
  return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function findLatestTaskFireEpochSec(db, hasMetadataCol, cid, stepIdx, sysCache) {
  if (!db || !hasMetadataCol || !Number.isFinite(Number(stepIdx))) return 0;
  if (!sysCache.loaded) {
    sysCache.loaded = true;
    try {
      sysCache.rows = db.prepare("SELECT metadata, step_payload FROM steps WHERE step_type = 101 ORDER BY idx DESC LIMIT 40").all();
    } catch {
      sysCache.rows = [];
    }
  }
  if (!sysCache.rows || sysCache.rows.length === 0) return 0;
  const idxNum = Number(stepIdx);
  const exactCidNeedle = cid ? `${cid}/task-${idxNum}` : "";
  const boundaryRe = new RegExp(`(?:^|[^A-Za-z0-9_/-])task-${escapeRegExpStr(idxNum)}(?=$|[^0-9])`);
  for (const r of sysCache.rows) {
    if (!(r?.step_payload instanceof Uint8Array)) continue;
    const text = readUtf8(r.step_payload);
    if (!text) continue;
    if (exactCidNeedle && text.includes(exactCidNeedle) || boundaryRe.test(text)) {
      const sec = readStepCreatedEpochSec(r.metadata);
      if (sec > 0) return sec;
    }
  }
  return 0;
}
function resolveScheduleRemainingSec({
  db = null,
  hasMetadataCol = false,
  stepIdx = 0,
  metadata = null,
  sched = null,
  cid = "",
  nowMs = Date.now(),
  sysCache = { loaded: false, rows: [] }
} = {}) {
  if (!sched || !(Number(sched.waitSec) > 0)) return 0;
  const waitSec = Number(sched.waitSec);
  const nowSec = Math.floor((Number(nowMs) > 0 ? Number(nowMs) : Date.now()) / 1e3);
  if (sched.kind === "cron") {
    if (sched.exactTiming) {
      const rem = estimateNextCronRemainingSec(sched.cronExpression, nowMs);
      return rem > 0 ? rem : waitSec;
    }
    const lastFireSec = findLatestTaskFireEpochSec(db, hasMetadataCol, cid, stepIdx, sysCache);
    if (lastFireSec > 0 && nowSec >= lastFireSec) {
      const elapsed = nowSec - lastFireSec;
      if (elapsed < waitSec) return waitSec - elapsed;
      if (elapsed < waitSec + 120) return 0;
      const mod = elapsed % waitSec;
      return mod === 0 ? waitSec : waitSec - mod;
    }
    return waitSec;
  }
  const createdSec = readStepCreatedEpochSec(metadata);
  if (createdSec > 0 && nowSec >= createdSec) {
    return Math.max(0, Math.round(createdSec + waitSec - nowSec));
  }
  return waitSec;
}
function sanitizeInlineText(str, maxLen = 200) {
  return String(str || "").replace(/`/g, "'").replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, maxLen);
}
function normalizeScheduleArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return null;
  const lowered = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    lowered[String(k || "").toLowerCase()] = v;
  }
  const cleanStr = (v) => {
    if (v === void 0 || v === null) return "";
    let s = String(v).trim();
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
      try {
        s = JSON.parse(s);
      } catch {
        s = s.slice(1, -1);
      }
    }
    return String(s || "").trim();
  };
  const durRaw = lowered.durationseconds;
  const durNum = Number(cleanStr(durRaw));
  const durationSeconds = Number.isFinite(durNum) && durNum > 0 ? Math.round(durNum) : 0;
  const cronExpression = cleanStr(lowered.cronexpression);
  const timerCondition = cleanStr(lowered.timercondition).toLowerCase();
  const exactTiming = lowered.exacttiming === true || cleanStr(lowered.exacttiming).toLowerCase() === "true";
  const isDaemon = lowered.isdaemon === true || cleanStr(lowered.isdaemon).toLowerCase() === "true";
  const promptPreview = sanitizeInlineText(cleanStr(lowered.prompt), 120);
  const cronIntervalSec = cronExpression ? estimateCronIntervalSec(cronExpression) : 0;
  const waitSec = durationSeconds > 0 ? durationSeconds : cronIntervalSec;
  if (waitSec <= 0) return null;
  return {
    kind: durationSeconds > 0 ? "timer" : "cron",
    waitSec,
    timerCondition,
    cronExpression,
    exactTiming,
    isDaemon,
    promptPreview
  };
}
function parseScheduleStepPayload(buf) {
  try {
    if (!buf) return null;
    const top = parseProtoFieldsLast(buf);
    const body = top.get(5);
    if (!(body instanceof Uint8Array)) return null;
    const f5 = parseProtoFieldsLast(body);
    const tool = f5.get(4);
    if (!(tool instanceof Uint8Array)) return null;
    const f4 = parseProtoFieldsLast(tool);
    const toolName = readUtf8(f4.get(2)).trim();
    if (toolName !== "schedule") return null;
    let argsObj = null;
    const rawArgsStr = readUtf8(f4.get(3)).trim();
    if (rawArgsStr) {
      try {
        argsObj = JSON.parse(rawArgsStr);
      } catch {
      }
    }
    if (!argsObj) {
      const fallbackArgs = {};
      for (const val of parseProtoFields(buf).get(140) || []) {
        if (!(val instanceof Uint8Array)) continue;
        for (const subVal of parseProtoFields(val).get(1) || []) {
          if (!(subVal instanceof Uint8Array)) continue;
          const kv = parseProtoFieldsLast(subVal);
          const k = readUtf8(kv.get(1)).trim();
          const v = readUtf8(kv.get(2)).trim();
          if (k) fallbackArgs[k] = v;
        }
      }
      if (Object.keys(fallbackArgs).length > 0) argsObj = fallbackArgs;
    }
    return normalizeScheduleArgs(argsObj);
  } catch {
    return null;
  }
}
function parseGenMetadataContextRow(data) {
  try {
    const top = parseProtoFieldsLast(data);
    const chatRaw = top.get(1);
    const chat = chatRaw instanceof Uint8Array ? parseProtoFieldsLast(chatRaw) : /* @__PURE__ */ new Map();
    const usageRaw = chat.get(4);
    const usage = usageRaw instanceof Uint8Array ? parseProtoFieldsLast(usageRaw) : /* @__PURE__ */ new Map();
    const chatStartRaw = chat.get(9);
    const chatStart = chatStartRaw instanceof Uint8Array ? parseProtoFieldsLast(chatStartRaw) : /* @__PURE__ */ new Map();
    const ctxWinRaw = chatStart.get(10);
    const ctxWin = ctxWinRaw instanceof Uint8Array ? parseProtoFieldsLast(ctxWinRaw) : /* @__PURE__ */ new Map();
    const inTok = usage.get(2) || 0;
    const cacheRead = usage.get(5) || 0;
    const maxCtx = ctxWin.get(4) || 0;
    return { inTok, cacheRead, ctx: inTok + cacheRead, maxCtx };
  } catch {
    return { inTok: 0, cacheRead: 0, ctx: 0, maxCtx: 0 };
  }
}
function extractPlannerResponseTextFromStepPayload(stepPayloadBuf) {
  if (!(stepPayloadBuf instanceof Uint8Array) || stepPayloadBuf.length === 0) return "";
  try {
    const top = parseProtoFieldsLast(stepPayloadBuf);
    const prRaw = top.get(20);
    if (!(prRaw instanceof Uint8Array) || prRaw.length === 0) return "";
    const pr = parseProtoFieldsLast(prRaw);
    const modified = readUtf8(pr.get(8));
    if (modified) return modified;
    return readUtf8(pr.get(1));
  } catch {
    return "";
  }
}
function parseArgsJson(rawStr) {
  const s = String(rawStr || "").trim();
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function extractToolFromSubFields(toolBytes) {
  if (!(toolBytes instanceof Uint8Array)) return { toolName: "", argsObj: null };
  const tc = parseProtoFields(toolBytes);
  const rawName = readUtf8(tc.get(2)?.[0]).trim();
  const toolName = rawName ? rawName.split(":").pop().trim() : "";
  const argsObj = parseArgsJson(readUtf8(tc.get(3)?.[0]));
  return { toolName, argsObj };
}
function extractRepeatedKvArgs(stepPayloadBuf) {
  const top = parseProtoFields(stepPayloadBuf);
  const rawList = top.get(140) || [];
  if (!rawList.length) return null;
  const fallback = {};
  for (const val of rawList) {
    if (!(val instanceof Uint8Array)) continue;
    const nested = parseProtoFields(val);
    for (const subVal of nested.get(1) || []) {
      if (!(subVal instanceof Uint8Array)) continue;
      const kv = parseProtoFields(subVal);
      const k = readUtf8(kv.get(1)?.[0]).trim();
      const v = readUtf8(kv.get(2)?.[0]).trim();
      if (k) fallback[k] = v;
    }
  }
  return Object.keys(fallback).length > 0 ? fallback : null;
}
function extractToolCallFromStep(metadataBuf, stepPayloadBuf) {
  let toolName = "";
  let argsObj = null;
  if (metadataBuf) {
    const meta = parseProtoFields(metadataBuf);
    const tcRaw = meta.get(4)?.[0];
    if (tcRaw instanceof Uint8Array) {
      const parsed = extractToolFromSubFields(tcRaw);
      toolName = parsed.toolName;
      argsObj = parsed.argsObj;
    }
  }
  if ((!toolName || !argsObj) && stepPayloadBuf) {
    const top = parseProtoFields(stepPayloadBuf);
    const body = top.get(5)?.[0];
    if (body instanceof Uint8Array) {
      const f5 = parseProtoFields(body);
      const tcRaw = f5.get(4)?.[0];
      if (tcRaw instanceof Uint8Array) {
        const parsed = extractToolFromSubFields(tcRaw);
        if (!toolName && parsed.toolName) toolName = parsed.toolName;
        if (!argsObj && parsed.argsObj) argsObj = parsed.argsObj;
      }
    }
    if (!argsObj) {
      argsObj = extractRepeatedKvArgs(stepPayloadBuf);
    }
  }
  return { toolName, argsObj };
}
function resolveConversationsDir(opts = {}) {
  return opts.conversationsDir || process.env.ANTI_CLAUDE_CONVERSATIONS_DIR || path2.join(os2.homedir(), ".gemini", "antigravity", "conversations");
}
function cleanQuotedString(v) {
  if (v === void 0 || v === null) return "";
  let s = String(v).trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      s = JSON.parse(s);
    } catch {
      s = s.slice(1, -1);
    }
  }
  return String(s || "").trim();
}
function getArgIgnoreCase(argsObj, keyLower) {
  if (!argsObj || typeof argsObj !== "object" || Array.isArray(argsObj)) return void 0;
  for (const [k, v] of Object.entries(argsObj)) {
    if (String(k || "").toLowerCase() === keyLower) return v;
  }
  return void 0;
}
function withStepsTable(cid, opts, requireCols, fn) {
  const safeCid = typeof cid === "string" ? cid.trim() : "";
  if (!SAFE_CID_RE.test(safeCid)) return null;
  const dbPath = path2.join(resolveConversationsDir(opts), `${path2.basename(safeCid)}.db`);
  const meta = inspectSqliteFiles(dbPath);
  if (!meta || !getDatabaseSync()) return null;
  try {
    return withReadOnlyDb(dbPath, (db) => {
      const hasSteps = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1").get()
      );
      if (!hasSteps) return null;
      if (requireCols) {
        const cols = new Set(db.prepare("PRAGMA table_info(steps)").all().map((c) => c.name));
        if (!cols.has("idx") || !cols.has("step_type") || !cols.has("status")) return null;
      }
      return fn(db);
    });
  } catch {
    return -1;
  }
}
function readValidCheckpointCount(cid, opts = {}) {
  return withStepsTable(cid, opts, false, (db) => {
    const row = db.prepare("SELECT SUM(CASE WHEN step_type = 23 AND status > 0 AND status <= 3 THEN 1 ELSE 0 END) AS cnt FROM steps").get();
    return Number(row?.cnt || 0);
  });
}
function readCompletedCheckpointWatermark(cid, opts = {}) {
  return withStepsTable(cid, opts, true, (db) => {
    const row = db.prepare(
      "SELECT SUM(CASE WHEN step_type = 23 AND status = 3 THEN 1 ELSE 0 END) AS cnt, MAX(CASE WHEN step_type = 23 AND status = 3 THEN idx END) AS maxIdx FROM steps"
    ).get();
    return {
      count: Number(row?.cnt || 0),
      maxIdx: row?.maxIdx === null || row?.maxIdx === void 0 ? -1 : Number(row.maxIdx)
    };
  });
}
var SUBAGENT_BLOCK_TOOLS = /* @__PURE__ */ new Set(["invoke_subagent", "run_workflow", "swarm_wait", "swarm"]);
var QUIET_BOUNDARY_CACHE_MAX = 120;
var quietBoundaryCache = /* @__PURE__ */ new Map();
function setQuietBoundaryCache(cacheKey, stamp, result) {
  if (quietBoundaryCache.has(cacheKey)) quietBoundaryCache.delete(cacheKey);
  if (quietBoundaryCache.size >= QUIET_BOUNDARY_CACHE_MAX) {
    const oldest = quietBoundaryCache.keys().next().value;
    if (oldest !== void 0) quietBoundaryCache.delete(oldest);
  }
  quietBoundaryCache.set(cacheKey, { stamp, result });
}
function classifyQuietBoundary(cid, prefs = {}, opts = {}) {
  const safeCid = typeof cid === "string" ? cid.trim() : "";
  if (!SAFE_CID_RE.test(safeCid)) {
    return { quiet: false, reason: "invalid_cid", activeCount: 0, checkpointCount: 0 };
  }
  const conversationsDir = resolveConversationsDir(opts);
  const dbPath = path2.resolve(conversationsDir, `${path2.basename(safeCid)}.db`);
  const meta = inspectSqliteFiles(dbPath);
  if (!meta) {
    if (opts.requireDb) {
      return { quiet: false, reason: "db_missing", activeCount: 0, checkpointCount: 0 };
    }
    return { quiet: true, reason: "no_db", activeCount: 0, checkpointCount: 0 };
  }
  if (!getDatabaseSync()) {
    if (opts.requireDb) {
      return { quiet: false, reason: "sqlite_unavailable", activeCount: 0, checkpointCount: 0 };
    }
    return { quiet: true, reason: "sqlite_unavailable", activeCount: 0, checkpointCount: 0 };
  }
  const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
  const timeBucket = Math.floor(nowMs / 15e3);
  const minWaitSec = clampInt(prefs?.autoCompactMinWaitSec, 60, 3600, 300);
  const sumDbPath = path2.resolve(opts.summariesDbPath || path2.join(path2.dirname(conversationsDir), "conversation_summaries.db"));
  const sumMeta = inspectSqliteFiles(sumDbPath);
  const cacheKey = `${dbPath}|${sumDbPath}|${opts.requireDb ? 1 : 0}|${minWaitSec}`;
  const stamp = `${meta.stamp}||${sumMeta ? sumMeta.stamp : "missing"}||${timeBucket}`;
  const cached = quietBoundaryCache.get(cacheKey);
  if (cached && cached.stamp === stamp) {
    quietBoundaryCache.delete(cacheKey);
    quietBoundaryCache.set(cacheKey, cached);
    return { ...cached.result };
  }
  let checkpointCount = 0;
  let activeCount = 0;
  try {
    const dbOutcome = withReadOnlyDb(dbPath, (db) => {
      const hasSteps = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1").get()
      );
      if (!hasSteps) {
        return { quiet: false, reason: "db_unreadable", activeCount: 0, checkpointCount: 0 };
      }
      const cols = new Set(db.prepare("PRAGMA table_info(steps)").all().map((c) => c.name));
      if (!cols.has("idx") || !cols.has("step_type") || !cols.has("status")) {
        return { quiet: false, reason: "db_unreadable", activeCount: 0, checkpointCount: 0 };
      }
      const stat = db.prepare(
        `SELECT
             MAX(CASE WHEN step_type = 23 AND status > 0 AND status <= 3 THEN idx END) AS lastValidCpIdx,
             MAX(CASE WHEN step_type = 15 THEN idx END) AS lastPlannerIdx,
             SUM(CASE WHEN step_type = 23 AND status > 0 AND status <= 3 THEN 1 ELSE 0 END) AS checkpointCount
           FROM steps`
      ).get();
      checkpointCount = Number(stat?.checkpointCount || 0);
      if (stat?.lastValidCpIdx !== null && stat?.lastValidCpIdx !== void 0 && Number(stat.lastValidCpIdx) > Number(stat?.lastPlannerIdx ?? -1)) {
        return { quiet: false, reason: "already_compacted", activeCount: 0, checkpointCount };
      }
      const selectCols = [
        "idx",
        "step_type",
        "status",
        cols.has("metadata") ? "metadata" : "NULL AS metadata",
        cols.has("step_payload") ? "step_payload" : "NULL AS step_payload"
      ].join(", ");
      const rows = db.prepare(`SELECT ${selectCols} FROM steps WHERE status IN (1, 2, 8) ORDER BY idx DESC`).all();
      activeCount = rows.length;
      const sysCache = { loaded: false, rows: [] };
      const hasMetadataCol = cols.has("metadata");
      for (const row of rows) {
        const status = Number(row.status ?? 0);
        if (status === 8) {
          return { quiet: false, reason: "waiting_approval", blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        const stepType = Number(row.step_type ?? 0);
        const { toolName, argsObj } = extractToolCallFromStep(row.metadata, row.step_payload);
        const toolLower = String(toolName || "").trim().toLowerCase();
        if (toolLower === "run_command") {
          const rawDaemon = getArgIgnoreCase(argsObj, "isdaemon");
          const isDaemon = rawDaemon === true || cleanQuotedString(rawDaemon).toLowerCase() === "true";
          if (isDaemon) continue;
          return { quiet: false, reason: "running_command", blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        if (toolLower === "schedule") {
          const sched = normalizeScheduleArgs(argsObj);
          if (!sched) {
            return { quiet: false, reason: "active_unknown_step", blockingStepIdx: row.idx, activeCount, checkpointCount };
          }
          if (sched.timerCondition && sched.timerCondition !== "never") {
            return { quiet: false, reason: "conditioned_timer", blockingStepIdx: row.idx, activeCount, checkpointCount };
          }
          if (sched.waitSec < minWaitSec) {
            return { quiet: false, reason: "short_timer", blockingStepIdx: row.idx, activeCount, checkpointCount };
          }
          const remainingSec = resolveScheduleRemainingSec({
            db,
            hasMetadataCol,
            stepIdx: row.idx,
            metadata: row.metadata,
            sched,
            cid: safeCid,
            nowMs,
            sysCache
          });
          const minRem = computeMinEffectiveWaitSec(sched.waitSec, minWaitSec);
          if (remainingSec < minRem) {
            return {
              quiet: false,
              reason: sched.kind === "cron" ? "cron_imminent" : "short_timer",
              blockingStepIdx: row.idx,
              activeCount,
              checkpointCount
            };
          }
          continue;
        }
        if (stepType === 15) {
          return { quiet: false, reason: "planner_running", blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        if (stepType === 127 || SUBAGENT_BLOCK_TOOLS.has(toolLower)) {
          return { quiet: false, reason: "active_subagent", blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        if (toolLower === "ask_question") {
          return { quiet: false, reason: "waiting_question", blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        if (toolLower === "exit_plan_mode") {
          return { quiet: false, reason: "waiting_plan_approval", blockingStepIdx: row.idx, activeCount, checkpointCount };
        }
        return { quiet: false, reason: "active_unknown_step", blockingStepIdx: row.idx, activeCount, checkpointCount };
      }
      return null;
    });
    if (dbOutcome) {
      if (dbOutcome.reason !== "db_unreadable") {
        setQuietBoundaryCache(cacheKey, stamp, dbOutcome);
      }
      return { ...dbOutcome };
    }
  } catch {
    return { quiet: false, reason: "db_unreadable", activeCount: 0, checkpointCount: 0 };
  }
  if (sumMeta) {
    try {
      const sumOutcome = withReadOnlyDb(sumDbPath, (db) => {
        const hasTbl = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries' LIMIT 1").get()
        );
        if (!hasTbl) return null;
        const cols = new Set(db.prepare("PRAGMA table_info(conversation_summaries)").all().map((c) => c.name));
        if (!cols.has("conversation_id") || !cols.has("status")) return null;
        const ownSelect = [
          "status",
          cols.has("killed") ? "killed" : "0 AS killed"
        ].join(", ");
        const ownRow = db.prepare(`SELECT ${ownSelect} FROM conversation_summaries WHERE conversation_id = ?`).get(safeCid);
        if (ownRow && !Number(ownRow.killed || 0) && ["CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_BUSY", "CASCADE_RUN_STATUS_CANCELING"].includes(
          String(ownRow.status || "")
        )) {
          return { quiet: false, reason: "cascade_running", activeCount, checkpointCount };
        }
        if (cols.has("parent_conversation_id")) {
          const killedClause = cols.has("killed") ? "killed = 0 AND " : "";
          const childRow = db.prepare(
            `SELECT COUNT(*) AS cnt FROM conversation_summaries WHERE parent_conversation_id = ? AND ${killedClause}status IN ('CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_BUSY', 'CASCADE_RUN_STATUS_CANCELING')`
          ).get(safeCid);
          const runningChildren = Number(childRow?.cnt || 0);
          if (runningChildren > 0) {
            return {
              quiet: false,
              reason: "active_child_conversation",
              runningChildren,
              activeCount,
              checkpointCount
            };
          }
        }
        return null;
      });
      if (sumOutcome) {
        setQuietBoundaryCache(cacheKey, stamp, sumOutcome);
        return { ...sumOutcome };
      }
    } catch {
      return { quiet: false, reason: "summaries_db_unreadable", activeCount, checkpointCount };
    }
  }
  const quietRes = { quiet: true, reason: "quiet", activeCount, checkpointCount };
  setQuietBoundaryCache(cacheKey, stamp, quietRes);
  return { ...quietRes };
}

// core/shared/fs-atomic.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import path3 from "node:path";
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
  fs.mkdirSync(path3.dirname(filePath), { recursive: true });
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
export {
  clampInt,
  classifyQuietBoundary,
  computeMinEffectiveWaitSec,
  estimateCronIntervalSec,
  estimateNextCronRemainingSec,
  extractPlannerResponseTextFromStepPayload,
  extractToolCallFromStep,
  findHallucinatedSystemTailIndex,
  getDatabaseSync,
  getSafeCid,
  normalizeScheduleArgs,
  parseGenMetadataContextRow,
  parseProtoFieldsLast,
  parseScheduleStepPayload,
  readCompletedCheckpointWatermark,
  readJsonSafe,
  readUtf8,
  readValidCheckpointCount,
  resolveScheduleRemainingSec,
  sanitizeInlineText,
  sha1Short,
  withReadOnlyDb,
  writeJsonAtomic
};
