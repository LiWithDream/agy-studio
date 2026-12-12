/**
 * MAGA Remote Gateway — Codex Quota Client (loveapp dashboard + widget fallback + local codex-local fallback)
 * Zero third-party dependencies (Node >= 22 built-ins only).
 */

const CACHE_TTL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 5_000;

function pickCodexConfig(config) {
  if (config && typeof config === 'object' && config.codex && typeof config.codex === 'object') {
    return config.codex;
  }
  return config && typeof config === 'object' ? config : {};
}

function clampPercent(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num * 100) / 100));
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return null;
      return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function inferWindowMinutes(key, explicitMins) {
  const mins = Number(explicitMins);
  if (Number.isFinite(mins) && mins > 0) return Math.round(mins);
  const k = String(key || '').toUpperCase();
  if (k === 'WEEKLY' || k.includes('WEEK')) return 7 * 24 * 60;
  if (k === 'FIVE_HOUR' || k.includes('5H') || k.includes('FIVE_HOUR')) return 5 * 60;
  return null;
}

function defaultWindowLabel(key, windowMinutes) {
  const k = String(key || '').toUpperCase();
  if (k === 'WEEKLY') return '周窗口';
  if (k === 'FIVE_HOUR') return '5 小时窗口';
  if (k.startsWith('CODEX_EXTRA_')) return k.slice('CODEX_EXTRA_'.length).replace(/_/g, ' ');
  if (windowMinutes === 10080) return '周窗口';
  if (windowMinutes === 300) return '5 小时窗口';
  return k || '额度窗口';
}

function normalizeLoveappWindow(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const resetsAtMs = parseTimestampMs(raw.resetsAtMs ?? raw.resetAt ?? raw.resetsAt);
  if (resetsAtMs !== null && resetsAtMs <= nowMs) {
    return null;
  }
  const key = String(raw.key || raw.windowKey || raw.limitId || '').trim() || 'QUOTA';
  const windowMinutes = inferWindowMinutes(key, raw.windowMinutes ?? raw.windowDurationMins);
  const label = String(raw.displayName || raw.label || '').trim() || defaultWindowLabel(key, windowMinutes);
  const updatedAtMs = parseTimestampMs(raw.updatedAtMs ?? raw.updatedAt);

  const total = Number(raw.quotaTotal);
  let usedPercent = clampPercent(raw.usedPercent);
  let remainingPercent = clampPercent(raw.remainingPercent);

  if (usedPercent === null && raw.quotaUsed !== undefined && raw.quotaUsed !== null) {
    usedPercent = Number.isFinite(total) && total > 0 && String(raw.quotaUnit || '').toUpperCase() !== 'PERCENT'
      ? clampPercent((Number(raw.quotaUsed) / total) * 100)
      : clampPercent(raw.quotaUsed);
  }
  if (remainingPercent === null && raw.quotaRemaining !== undefined && raw.quotaRemaining !== null) {
    remainingPercent = Number.isFinite(total) && total > 0 && String(raw.quotaUnit || '').toUpperCase() !== 'PERCENT'
      ? clampPercent((Number(raw.quotaRemaining) / total) * 100)
      : clampPercent(raw.quotaRemaining);
  }
  if (usedPercent === null && remainingPercent !== null) usedPercent = clampPercent(100 - remainingPercent);
  if (remainingPercent === null && usedPercent !== null) remainingPercent = clampPercent(100 - usedPercent);
  if (usedPercent === null) usedPercent = 0;
  if (remainingPercent === null) remainingPercent = clampPercent(100 - usedPercent);

  return {
    key,
    label,
    windowMinutes,
    usedPercent,
    remainingPercent,
    resetsAtMs,
    updatedAtMs,
  };
}

function normalizeLoveappAccount(acc, nowMs) {
  if (!acc || typeof acc !== 'object') return null;
  const rawWindows = Array.isArray(acc.quotaWindows)
    ? acc.quotaWindows
    : Array.isArray(acc.windows)
      ? acc.windows
      : [];
  const windows = rawWindows.map((w) => normalizeLoveappWindow(w, nowMs)).filter(Boolean);
  const displayName = String(acc.displayName || '').trim();
  const customName = String(acc.customName || '').trim();
  const providerCode = String(acc.providerCode || '').trim();
  const label = customName || displayName || providerCode || String(acc.id ?? 'Codex');
  const priority = typeof acc.priority === 'number' && Number.isFinite(acc.priority) ? acc.priority : null;
  const rawReset = acc.rateLimitResetCredits ?? acc.resetCredits ?? null;
  const resetCredits = typeof rawReset === 'object' && rawReset !== null
    ? (typeof rawReset.availableCount === 'number' ? rawReset.availableCount : null)
    : (typeof rawReset === 'number' && Number.isFinite(rawReset) ? rawReset : null);

  return {
    id: acc.id ?? label,
    providerCode,
    displayName,
    customName,
    label,
    planName: String(acc.planName || acc.planType || '').trim(),
    open: Boolean(acc.open),
    priority,
    resetCredits,
    windows,
  };
}

function normalizeLocalSnapshotWindows(snap, prefixKey, limitName, nowMs) {
  const out = [];
  if (!snap || typeof snap !== 'object') return out;
  const candidates = [
    { slot: 'primary', win: snap.primary },
    { slot: 'secondary', win: snap.secondary },
  ];
  for (const { slot, win } of candidates) {
    if (!win || typeof win !== 'object') continue;
    const resetsAtMs = parseTimestampMs(win.resetsAt);
    if (resetsAtMs !== null && resetsAtMs <= nowMs) continue;
    const mins = inferWindowMinutes('', win.windowDurationMins);
    let key;
    if (prefixKey) {
      key = `CODEX_EXTRA_${prefixKey}_${slot.toUpperCase()}`;
    } else if (mins !== null && mins >= 6 * 24 * 60) {
      key = 'WEEKLY';
    } else if (mins !== null && mins <= 6 * 60) {
      key = 'FIVE_HOUR';
    } else {
      key = slot === 'secondary' ? 'WEEKLY' : 'FIVE_HOUR';
    }
    const usedPercent = clampPercent(win.usedPercent) ?? 0;
    const remainingPercent = clampPercent(100 - usedPercent);
    out.push({
      key,
      label: limitName ? `${limitName} (${defaultWindowLabel(key, mins)})` : defaultWindowLabel(key, mins),
      windowMinutes: mins,
      usedPercent,
      remainingPercent,
      resetsAtMs,
      updatedAtMs: nowMs,
    });
  }
  return out;
}

function normalizeLocalCodexFallback(rateLimitsRes, accountRes, nowMs) {
  const acct = accountRes?.account && typeof accountRes.account === 'object' ? accountRes.account : null;
  const rl = rateLimitsRes?.rateLimits && typeof rateLimitsRes.rateLimits === 'object' ? rateLimitsRes.rateLimits : null;
  if (!acct && !rl) return null;

  const windows = [];
  if (rl) {
    windows.push(...normalizeLocalSnapshotWindows(rl, '', rl.limitName || '', nowMs));
  }
  const byLimitId = rateLimitsRes?.rateLimitsByLimitId;
  if (byLimitId && typeof byLimitId === 'object') {
    for (const [limitId, extraSnap] of Object.entries(byLimitId)) {
      if (!extraSnap || typeof extraSnap !== 'object') continue;
      if (rl?.limitId && limitId === rl.limitId) continue;
      const safeId = String(limitId).replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
      windows.push(...normalizeLocalSnapshotWindows(extraSnap, safeId, extraSnap.limitName || limitId, nowMs));
    }
  }

  const planName = String(acct?.planType || rl?.planType || '').trim();
  const displayName = String(acct?.workspaceName || acct?.email || (acct?.type === 'apiKey' ? 'API Key' : '本机 Codex')).trim();
  const resetSummary = rateLimitsRes?.rateLimitResetCredits;
  const resetCredits = typeof resetSummary?.availableCount === 'number' ? resetSummary.availableCount : null;

  return {
    id: rateLimitsRes?.accountId || 'local',
    providerCode: 'codex-local',
    displayName,
    customName: '',
    label: displayName,
    planName,
    open: true,
    priority: 0,
    resetCredits,
    windows,
  };
}

function buildCandidateUrls(cfg, env) {
  const rawList = [cfg.loveappUrl, env?.AGY_CODEX_LOVEAPP_URL, cfg.loveappFallbackUrl];
  const out = [];
  const seen = new Set();
  for (const raw of rawList) {
    const trimmed = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
    if (!trimmed || seen.has(trimmed)) continue;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      seen.add(trimmed);
      out.push(trimmed);
    } catch {}
  }
  return out;
}

export function createCodexQuotaClient({
  config = {},
  getLocalRateLimits = null,
  getLocalAccount = null,
  fetchImpl = globalThis.fetch,
  env = process.env,
  now = Date.now,
  cacheTtlMs = CACHE_TTL_MS,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  const cfg = pickCodexConfig(config);
  const userAgent = String(cfg.loveappUserAgent || 'LT-APP').trim() || 'LT-APP';
  let cachedResult = null;
  let cachedAt = 0;
  let inFlight = null;

  async function fetchJsonWithTimeout(url) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch_unavailable');
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('loveapp_timeout')), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          'User-Agent': userAgent,
          'Accept': 'application/json',
          'Cache-Control': 'no-cache',
        },
        signal: ac.signal,
      });
      if (!res || !res.ok) {
        const err = new Error(`loveapp_http_${res?.status || 'error'}`);
        err.status = res?.status || 0;
        throw err;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function tryLoveappBase(baseUrl, nowMs) {
    let lastErr = null;
    try {
      const dash = await fetchJsonWithTimeout(`${baseUrl}/api/codeplan/dashboard`);
      if (dash && Array.isArray(dash.accounts)) {
        const accounts = dash.accounts
          .filter((a) => /codex/i.test(String(a?.providerCode || '')))
          .map((a) => normalizeLoveappAccount(a, nowMs))
          .filter(Boolean)
          .sort((a, b) => {
            if (a.priority === null && b.priority === null) return 0;
            if (a.priority === null) return 1;
            if (b.priority === null) return -1;
            return a.priority - b.priority;
          });
        if (accounts.length > 0) {
          return {
            ok: true,
            source: 'loveapp-dashboard',
            fetchedAt: nowMs,
            accounts,
          };
        }
      }
    } catch (err) {
      lastErr = err?.message || 'dashboard_failed';
    }

    try {
      const widget = await fetchJsonWithTimeout(`${baseUrl}/api/codeplan/widget/codex`);
      if (widget && widget.schemaVersion === 1) {
        const acc = widget.account ? normalizeLoveappAccount(widget.account, nowMs) : null;
        return {
          ok: true,
          source: 'loveapp-widget',
          fetchedAt: nowMs,
          ...(widget.status !== undefined ? { status: widget.status } : {}),
          ...(widget.openAccountCount !== undefined ? { openAccountCount: widget.openAccountCount } : {}),
          accounts: acc ? [acc] : [],
        };
      }
    } catch (err) {
      lastErr = err?.message || lastErr || 'widget_failed';
    }

    throw new Error(lastErr || 'loveapp_failed');
  }

  async function refreshQuota() {
    const nowMs = now();
    const bases = buildCandidateUrls(cfg, env);
    let lastError = '';

    for (const base of bases) {
      try {
        const res = await tryLoveappBase(base, nowMs);
        cachedResult = res;
        cachedAt = nowMs;
        return res;
      } catch (err) {
        lastError = err?.message || 'loveapp_unreachable';
      }
    }

    try {
      const [rlSettled, acctSettled] = await Promise.allSettled([
        typeof getLocalRateLimits === 'function' ? getLocalRateLimits() : Promise.resolve(null),
        typeof getLocalAccount === 'function' ? getLocalAccount() : Promise.resolve(null),
      ]);
      const rl = rlSettled.status === 'fulfilled' ? rlSettled.value : null;
      const acct = acctSettled.status === 'fulfilled' ? acctSettled.value : null;
      const localAcc = normalizeLocalCodexFallback(rl, acct, nowMs);
      if (localAcc) {
        const res = {
          ok: true,
          source: 'codex-local',
          fetchedAt: nowMs,
          accounts: [localAcc],
        };
        cachedResult = res;
        cachedAt = nowMs;
        return res;
      }
      if (rlSettled.status === 'rejected' && !lastError) {
        lastError = rlSettled.reason?.message || 'codex_local_failed';
      }
    } catch (err) {
      if (!lastError) lastError = err?.message || 'codex_local_failed';
    }

    const fallbackRes = {
      ok: false,
      source: 'unavailable',
      fetchedAt: nowMs,
      accounts: [],
      error: lastError || 'quota_unavailable',
    };
    cachedResult = fallbackRes;
    cachedAt = nowMs;
    return fallbackRes;
  }

  async function getQuota({ force = false } = {}) {
    const nowMs = now();
    if (!force && cachedResult && nowMs - cachedAt < cacheTtlMs) {
      return cachedResult;
    }
    if (!force && inFlight) {
      return inFlight;
    }
    inFlight = refreshQuota().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function clearCache() {
    cachedResult = null;
    cachedAt = 0;
  }

  return {
    getQuota,
    clearCache,
  };
}
