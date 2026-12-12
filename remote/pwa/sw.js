const CACHE_NAME = 'maga-remote-shell-v26';
const PRECACHE_PATHS = ['/', '/index.html', '/app.js', '/styles.css', '/manifest.webmanifest'];
const SHELL_PATHS = ['/', '/index.html', '/app.js', '/styles.css', '/manifest.webmanifest'];
const SHELL_SET = new Set(SHELL_PATHS);
const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);

function buildGatewayRecoveryResponse(statusCode) {
  const codeNum = Number(statusCode) || 502;
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>AGY Studio · 服务重启中</title><style>:root{--bg:#0f0e13;--card:rgba(28,27,36,.84);--bd:rgba(255,255,255,.14);--fg:#eeecf2;--mu:#9b97a8;--ac:#f07a52;--ac2:#d45b33}@media(prefers-color-scheme:light){:root{--bg:#f5f5f9;--card:rgba(255,255,255,.9);--bd:rgba(15,14,19,.1);--fg:#18171d;--mu:#646273;--ac:#d9623b;--ac2:#b84925}}*{box-sizing:border-box}html,body{margin:0;min-height:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--fg);background:radial-gradient(360px 300px at 15% 12%,rgba(240,122,82,.26),transparent 62%),radial-gradient(340px 300px at 90% 82%,rgba(110,92,255,.22),transparent 62%),var(--bg);display:flex;align-items:center;justify-content:center;padding:calc(24px + env(safe-area-inset-top,0px)) 20px calc(24px + env(safe-area-inset-bottom,0px))}.card{width:min(360px,100%);padding:28px 22px 24px;border-radius:26px;background:var(--card);border:1px solid var(--bd);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);box-shadow:0 20px 50px -16px rgba(0,0,0,.55);text-align:center}.ring{width:44px;height:44px;margin:0 auto 16px;border-radius:50%;border:3px solid rgba(240,122,82,.22);border-top-color:var(--ac);border-right-color:var(--ac);animation:sp .85s linear infinite}@keyframes sp{to{transform:rotate(360deg)}}h1{margin:0 0 8px;font-size:18px;font-weight:700}p{margin:0 0 6px;font-size:13.5px;line-height:1.6;color:var(--mu)}.st{margin:14px 0 18px;padding:8px 12px;border-radius:12px;background:rgba(127,127,140,.12);font-size:12.5px;font-variant-numeric:tabular-nums;color:var(--fg)}.btn{width:100%;min-height:44px;border:none;border-radius:14px;background:linear-gradient(135deg,var(--ac),var(--ac2));color:#fff;font:inherit;font-size:14.5px;font-weight:600;cursor:pointer}.btn:active{opacity:.86}</style></head><body><div class="card"><div class="ring"></div><h1>服务正在部署或重启中</h1><p>检测到网关暂时不可用（HTTP ${codeNum}），通常几秒内会自动恢复，无需退出 App。</p><div id="st" class="st">3 秒后自动重连…</div><button id="rb" class="btn" type="button">立即重试</button></div><script>(function(){var sec=3,tries=0,busy=false,st=document.getElementById('st'),rb=document.getElementById('rb');function probe(){if(busy)return;busy=true;tries++;st.textContent='正在检测服务状态（第 '+tries+' 次）…';fetch('/api/health',{cache:'no-store'}).then(function(r){if(r&&r.ok){st.textContent='服务已恢复，正在进入…';location.replace(location.href);return;}throw new Error('http_'+(r?r.status:0));}).catch(function(){busy=false;sec=3;st.textContent=sec+' 秒后自动重连（已重试 '+tries+' 次）…';});}rb.addEventListener('click',probe);setInterval(function(){if(busy)return;sec--;if(sec<=0){probe();}else{st.textContent=sec+' 秒后自动重连'+(tries?'（已重试 '+tries+' 次）':'')+'…';}},1000);})();</script></body></html>`;
  if (typeof Response === 'function') {
    return new Response(html, {
      status: 503,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    });
  }
  return { ok: false, status: 503, body: html, headers: { 'Content-Type': 'text/html; charset=utf-8' } };
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          PRECACHE_PATHS.map(async (p) => {
            const res = await fetch(new Request(p, { cache: 'no-store' }));
            if (res && res.ok) {
              await cache.put(p, res);
            }
          })
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Hard invariant: never intercept or cache /api/* or /ws (always Network-Only)
  if (url.pathname === '/ws' || url.pathname.startsWith('/api/')) {
    return;
  }

  const isNavigation = req.mode === 'navigate';
  // Bypass SW on explicit re-auth navigation so the browser hits Cloudflare Access directly
  if (isNavigation && url.searchParams.has('reauth')) {
    return;
  }

  const cachePath = url.pathname === '/' ? '/' : url.pathname;
  if (!isNavigation && !SHELL_SET.has(cachePath)) {
    return;
  }

  event.respondWith(
    (async () => {
      try {
        const signal =
          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(8000)
            : undefined;
        const networkRes = isNavigation
          ? await (async () => {
              const navReq = new Request(req.url, {
                method: 'GET',
                credentials: 'include',
                cache: 'no-store',
                redirect: 'manual',
              });
              return signal ? fetch(navReq, { signal }) : fetch(navReq);
            })()
          : await fetch(req, {
              cache: 'no-store',
              ...(signal ? { signal } : {}),
            });
        if (
          networkRes &&
          (networkRes.type === 'opaqueredirect' || (networkRes.status >= 300 && networkRes.status < 400))
        ) {
          return networkRes;
        }
        if (networkRes && networkRes.ok && SHELL_SET.has(cachePath)) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(cachePath, networkRes.clone());
        }
        if (networkRes && TRANSIENT_GATEWAY_STATUSES.has(networkRes.status)) {
          const cache = await caches.open(CACHE_NAME);
          const cached =
            (await cache.match(cachePath)) ||
            (isNavigation ? await cache.match('/index.html') : null);
          if (cached) return cached;
          if (isNavigation) return buildGatewayRecoveryResponse(networkRes.status);
        }
        return networkRes;
      } catch (err) {
        const cache = await caches.open(CACHE_NAME);
        const cached =
          (await cache.match(cachePath)) ||
          (isNavigation ? await cache.match('/index.html') : null);
        if (cached) return cached;
        if (isNavigation) return buildGatewayRecoveryResponse(502);
        throw err;
      }
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification?.close?.();
  const data = event.notification?.data && typeof event.notification.data === 'object' ? event.notification.data : {};
  let cid = String(data.cid || data.cascadeId || '').trim();
  let engine = String(data.engine || '').trim().toLowerCase();
  const cidPref = /^(codex|agy):(.+)$/i.exec(cid);
  if (cidPref) {
    if (!engine) engine = cidPref[1].toLowerCase();
    cid = cidPref[2].trim();
  }
  const tagMatch = /^(codex|agy)-(?:done|wait)-(.+)$/i.exec(String(event.notification?.tag || '').trim());
  if (tagMatch) {
    if (engine !== 'codex' && engine !== 'agy') engine = tagMatch[1].toLowerCase();
    if (!cid) cid = tagMatch[2].trim();
  }
  if (engine !== 'codex' && engine !== 'agy') engine = '';

  event.waitUntil(
    (async () => {
      const clients = (await self.clients?.matchAll?.({ type: 'window', includeUncontrolled: true })) || [];
      const target = clients.find((c) => c && c.visibilityState === 'visible') || clients.find((c) => c && typeof c.focus === 'function') || clients[0] || null;
      if (target) {
        try {
          if (typeof target.focus === 'function') await target.focus();
        } catch {}
        target.postMessage?.({ type: 'agy_focus_conversation', cid, engine });
        return;
      }
      if (self.clients?.openWindow) {
        const focusVal = cid ? (engine ? `${engine}:${cid}` : cid) : (engine ? `${engine}:` : '');
        const url = focusVal ? `/?focus=${encodeURIComponent(focusVal)}` : '/';
        await self.clients.openWindow(url);
      }
    })()
  );
});
