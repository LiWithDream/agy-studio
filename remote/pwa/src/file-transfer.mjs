/**
 * AGY Studio Remote PWA — File Upload & Download Transfer Helpers
 * Handles dual-path attachments (inline images vs. streamed non-image files)
 * and one-click file downloads across Web browsers and Android WebView shell.
 */
import { downloadNativeFile, isNativeAndroidApp, supportsNativeDownloads } from './native-bridge.mjs';
import { getDownloadLimitBytes } from '../../shared/protocol.mjs';
import { formatBytes } from './ui-helpers.mjs';

export const MAX_NON_IMAGE_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_PREVIEW_TEXT_BYTES = 256 * 1024;
const IMG_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
const MD_EXT_RE = /\.(?:md|markdown)$/i;
const TEXT_EXT_RE = /\.(?:txt|json|m?js|cjs|tsx?|jsx|py|java|css|html?|log|ya?ml|toml|sql|csv|sh|ps1)$/i;
const BIN_EXT_RE = /\.(?:pdf|zip)$/i;
const isAbsPath = (s) => /^[A-Za-z]:[\\/][^<>:"|?*\r\n]+$/.test(s) || (/^\/[^/\s<>:"|?*]+\/[^<>:"|?*\r\n]+$/.test(s) && !s.startsWith('//'));

export const stripFileLocSuffix = (raw) => String(raw || '').trim().replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/i, '').trim();

export function extractPreviewablePath(raw) {
  const c = stripFileLocSuffix(raw);
  return c && c.length <= 512 && isAbsPath(c) && (IMG_EXT_RE.test(c) || MD_EXT_RE.test(c) || TEXT_EXT_RE.test(c) || BIN_EXT_RE.test(c)) ? c : '';
}

export function normalizePreviewTarget(rawPath) {
  let clean = String(rawPath || '').trim();
  if (!clean) return { cleanPath: '', displayPath: '', isRemoteUrl: false, isDataImg: false };
  if (/^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(clean)) return { cleanPath: clean, displayPath: '内联图片 (dataUrl)', isRemoteUrl: false, isDataImg: true };
  if (/^https?:\/\//i.test(clean)) return { cleanPath: clean, displayPath: clean, isRemoteUrl: true, isDataImg: false };
  if (/^file:\/\//i.test(clean)) {
    try { clean = decodeURIComponent(new URL(clean).pathname || ''); if (/^\/[A-Za-z]:/.test(clean)) clean = clean.slice(1); } catch {}
  }
  clean = stripFileLocSuffix(clean) || String(rawPath).trim();
  return { cleanPath: clean, displayPath: clean, isRemoteUrl: false, isDataImg: false };
}

export function classifyPreviewKind(rawPath, forceKind = '') {
  if (forceKind) return forceKind;
  const { cleanPath, isDataImg, isRemoteUrl } = normalizePreviewTarget(rawPath);
  if (isDataImg) return 'image';
  const target = isRemoteUrl ? cleanPath.split(/[?#]/)[0] : cleanPath;
  return IMG_EXT_RE.test(target) ? 'image' : MD_EXT_RE.test(target) ? 'markdown' : TEXT_EXT_RE.test(target) ? 'text' : 'binary';
}

const INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const INLINE_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

export function isInlineImageFile(file) {
  if (!file || typeof file !== 'object') return false;
  const mime = String(file.type || '').trim().toLowerCase();
  if (INLINE_IMAGE_MIMES.has(mime)) return true;
  if (!mime && INLINE_IMAGE_EXT_RE.test(String(file.name || ''))) return true;
  return false;
}

export const formatAttachmentSize = (bytes) => formatBytes(bytes, { kbDecimals: 0 });

export function composeTextWithUploadedFiles(text, uploadedFiles = []) {
  const baseText = String(text || '');
  const files = Array.isArray(uploadedFiles) ? uploadedFiles.filter((f) => f && f.hostPath) : [];
  if (files.length === 0) return baseText;

  const lines = ['[已上传附件]'];
  for (const f of files) {
    const sizeStr = formatAttachmentSize(f.sizeBytes);
    lines.push(`- ${f.name || 'file'} (${sizeStr}): ${f.hostPath}`);
  }
  const block = lines.join('\n');
  if (!baseText.trim()) {
    return `请查看并处理以下上传的文件：\n\n${block}`;
  }
  return `${baseText.trimEnd()}\n\n${block}`;
}

export async function uploadNonImageAttachment({ wsClient, cascadeId, file, provider = '', signal = null }) {
  if (!wsClient || typeof wsClient.requestUploadTicket !== 'function') {
    throw new Error('upload_unavailable');
  }
  if (!cascadeId) {
    throw new Error('select_conversation_first');
  }
  if (!file || typeof file !== 'object') {
    throw new Error('invalid_upload_file');
  }
  const sizeBytes = Number(file.size || 0);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new Error('empty_upload');
  }
  if (sizeBytes > MAX_NON_IMAGE_UPLOAD_BYTES) {
    throw new Error('file_too_large_25mb');
  }

  const fileName = String(file.name || 'attachment.bin').slice(0, 160);
  const mimeType = String(file.type || '').replace(/[\r\n]+/g, '').trim().slice(0, 128);
  const ticketRes = await wsClient.requestUploadTicket({
    cascadeId,
    fileName,
    mimeType,
    sizeBytes,
    ...(provider ? { provider } : {}),
  });
  if (!ticketRes?.url) {
    throw new Error(ticketRes?.error || 'upload_ticket_failed');
  }

  const fetchOpts = {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': mimeType || 'application/octet-stream',
    },
    body: file,
  };
  if (signal) fetchOpts.signal = signal;
  const resp = await fetch(ticketRes.url, fetchOpts);
  const respStatus = Number(resp.status || 0);
  const respCt = String(resp.headers?.get?.('content-type') || '').toLowerCase();
  const isAuthRedirect =
    resp.type === 'opaqueredirect' ||
    (respStatus >= 301 && respStatus <= 308 && respStatus !== 304 && respStatus !== 305 && respStatus !== 306) ||
    (respCt.includes('text/html') && (respStatus === 200 || respStatus === 401 || respStatus === 403));
  if (isAuthRedirect) {
    const err = new Error('auth_expired');
    err.code = 'auth_expired';
    throw err;
  }
  const data = await resp.json().catch(() => null);
  if (!resp.ok || !data?.ok || !data?.hostPath) {
    const code = data?.error || `upload_http_${resp.status}`;
    const err = new Error(code);
    err.code = code;
    throw err;
  }

  const uploadedBytes = Number(data.bytes);
  return {
    id: `file-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    kind: 'file',
    name: String(data.fileName || fileName),
    mimeType: String(data.mimeType || mimeType || 'application/octet-stream'),
    sizeBytes: Number.isFinite(uploadedBytes) && uploadedBytes > 0 ? uploadedBytes : sizeBytes,
    hostPath: String(data.hostPath),
  };
}

const DOWNLOAD_ERR_MAP = {
  invalid_download_url: '无效的下载地址',
  file_not_found: '电脑端找不到该文件',
  file_path_forbidden: '安全限制：系统保护目录或敏感凭据文件禁止远程访问',
  file_access_denied: '系统权限不足，无法读取该文件',
  invalid_file_path: '无效的文件路径',
  invalid_thread_id: '无效的 Codex 会话 ID',
  codex_disabled: 'Codex 文件访问未启用',
  forbidden_role_observe: '只读模式仅允许查看/下载会话产物文件',
};

function downloadErrorMessage(code, provider, inline = false) {
  if (code !== 'file_too_large') return DOWNLOAD_ERR_MAP[code];
  const limit = getDownloadLimitBytes(provider, inline) / (1024 * 1024);
  return `文件超过 ${limit} MB ${inline ? '在线预览' : '远程下载'}上限`;
}

async function fetchDownloadTicket({ wsClient, cascadeId = '', filePath, provider = '', inline = false }) {
  if (!wsClient?.requestDownloadTicket) throw Object.assign(new Error('offline'), { code: 'offline' });
  const raw = String(filePath || '').trim();
  if (!raw) throw Object.assign(new Error('invalid_file_path'), { code: 'invalid_file_path' });
  const res = await wsClient.requestDownloadTicket({ cascadeId, filePath: raw, ...(provider ? { provider } : {}), ...(inline ? { inline: true } : {}) });
  if (!res?.url) {
    const code = String(res?.error || 'download_ticket_failed');
    throw Object.assign(new Error(downloadErrorMessage(code, provider, inline) || code), { code });
  }
  return res;
}

export async function resolveInlineFileUrl({ wsClient, cascadeId = '', filePath, provider = '' } = {}) {
  return String((await fetchDownloadTicket({ wsClient, cascadeId, filePath, provider, inline: true })).url);
}

const INLINE_IMG_CACHE_MAX = 16;
const INLINE_IMG_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const INLINE_IMG_SINGLE_MAX_BYTES = 3 * 1024 * 1024;
const inlineImgCache = new Map();
const inlineImgInflight = new Map();
let inlineImgCacheBytes = 0;

function makeInlineImgKey({ cascadeId = '', filePath = '', provider = '' } = {}) {
  return `${provider || 'agy'}\0${cascadeId || ''}\0${String(filePath || '').trim()}`;
}

export function clearInlineImageCache() {
  inlineImgCache.clear();
  inlineImgInflight.clear();
  inlineImgCacheBytes = 0;
}

function putInlineImgCache(key, url, bytes) {
  if (!key || !url || bytes <= 0 || bytes > INLINE_IMG_SINGLE_MAX_BYTES) return;
  if (inlineImgCache.has(key)) {
    inlineImgCacheBytes -= inlineImgCache.get(key).bytes;
    inlineImgCache.delete(key);
  }
  inlineImgCache.set(key, { url, bytes });
  inlineImgCacheBytes += bytes;
  while (inlineImgCache.size > INLINE_IMG_CACHE_MAX || inlineImgCacheBytes > INLINE_IMG_CACHE_MAX_BYTES) {
    const oldest = inlineImgCache.keys().next().value;
    if (!oldest || oldest === key) break;
    inlineImgCacheBytes -= inlineImgCache.get(oldest).bytes;
    inlineImgCache.delete(oldest);
  }
}

export function getCachedInlineImageUrl({ cascadeId = '', filePath = '', provider = '' } = {}) {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  if (/^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(raw)) return raw;
  const key = makeInlineImgKey({ cascadeId, filePath: raw, provider });
  const hit = inlineImgCache.get(key);
  if (!hit) return '';
  inlineImgCache.delete(key);
  inlineImgCache.set(key, hit);
  return hit.url;
}

export async function resolveCachedInlineImageUrl({ wsClient, cascadeId = '', filePath, provider = '' } = {}) {
  const raw = String(filePath || '').trim();
  if (!raw) throw Object.assign(new Error('invalid_file_path'), { code: 'invalid_file_path' });
  const cached = getCachedInlineImageUrl({ cascadeId, filePath: raw, provider });
  if (cached) return cached;
  const key = makeInlineImgKey({ cascadeId, filePath: raw, provider });
  if (inlineImgInflight.has(key)) return inlineImgInflight.get(key);

  const task = (async () => {
    const ticketUrl = await resolveInlineFileUrl({ wsClient, cascadeId, filePath: raw, provider });
    if (typeof fetch !== 'function' || typeof FileReader !== 'function' || !/^\/api\/files\/download\?/i.test(ticketUrl)) {
      return ticketUrl;
    }
    let resp;
    try {
      resp = await fetch(ticketUrl, { credentials: 'same-origin' });
    } catch {
      return ticketUrl;
    }
    if (!resp.ok) {
      const code = String((await resp.json().catch(() => null))?.error || `http_${resp.status}`);
      throw Object.assign(new Error(downloadErrorMessage(code, provider, true) || `加载失败 (${code})`), { code });
    }
    const ctype = String(resp.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!INLINE_IMAGE_MIMES.has(ctype)) {
      throw Object.assign(new Error('该文件不是可内联预览的安全图片格式'), { code: 'unsupported_inline_image' });
    }
    const blob = await resp.blob();
    if (!blob || blob.size <= 0) throw Object.assign(new Error('图片内容为空'), { code: 'empty_image' });
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error('image_decode_failed'));
      fr.readAsDataURL(blob);
    });
    if (!/^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(dataUrl)) {
      throw Object.assign(new Error('图片编码解析失败'), { code: 'image_decode_failed' });
    }
    putInlineImgCache(key, dataUrl, blob.size);
    return dataUrl;
  })();

  inlineImgInflight.set(key, task);
  try {
    return await task;
  } finally {
    if (inlineImgInflight.get(key) === task) inlineImgInflight.delete(key);
  }
}

export async function fetchPreviewFileText({ wsClient, cascadeId = '', filePath, provider = '', maxBytes = MAX_PREVIEW_TEXT_BYTES } = {}) {
  const res = await fetchDownloadTicket({ wsClient, cascadeId, filePath, provider, inline: true });
  const resp = await fetch(res.url, { credentials: 'same-origin' });
  if (!resp.ok) {
    const code = String((await resp.json().catch(() => null))?.error || `http_${resp.status}`);
    throw Object.assign(new Error(downloadErrorMessage(code, provider, true) || `读取失败 (${code})`), { code });
  }
  let buf, truncated = false;
  if (resp.body?.getReader) {
    const reader = resp.body.getReader(), chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        const rem = maxBytes - total;
        if (value.byteLength > rem) { if (rem > 0) chunks.push(value.subarray(0, rem)); total = maxBytes; truncated = true; await reader.cancel().catch(() => {}); break; }
        chunks.push(value); total += value.byteLength;
      }
    } finally { reader.releaseLock?.(); }
    buf = new Uint8Array(total);
    for (let i = 0, off = 0; i < chunks.length; off += chunks[i++].byteLength) buf.set(chunks[i], off);
  } else {
    const raw = typeof resp.arrayBuffer === 'function' ? new Uint8Array(await resp.arrayBuffer()) : new TextEncoder().encode(String((await resp.text()) || ''));
    truncated = raw.byteLength > maxBytes;
    buf = truncated ? raw.subarray(0, maxBytes) : raw;
  }
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(buf), truncated, bytes: Number(res.bytes || buf.byteLength), fileName: String(res.fileName || ''), mimeType: String(res.mimeType || '') };
}

export async function downloadRemoteFile({ wsClient, cascadeId = '', filePath, provider = '', setActionNotice = null, setActionError = null }) {
  if (!wsClient?.requestDownloadTicket) { setActionError?.('当前离线，无法下载文件'); return false; }
  if (!String(filePath || '').trim()) return false;
  try {
    setActionNotice?.('正在准备文件下载…');
    const res = await fetchDownloadTicket({ wsClient, cascadeId, filePath, provider });
    const rawUrl = String(res.url).trim();
    const origin = typeof window !== 'undefined' ? String(window.location?.origin || '') : '';
    let absUrl = rawUrl;
    if (/^https?:\/\//i.test(origin)) {
      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl, origin);
      } catch {
        throw new Error('invalid_download_url');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('invalid_download_url');
      }
      absUrl = parsedUrl.href;
    } else if (!/^(?:\/(?!\/)|https?:\/\/)/i.test(rawUrl)) {
      throw new Error('invalid_download_url');
    }

    const fileName = String(res.fileName || 'download.bin');
    const mimeType = String(res.mimeType || 'application/octet-stream');

    if (isNativeAndroidApp()) {
      if (!downloadNativeFile(absUrl, fileName, mimeType)) {
        setActionError?.('无法启动下载，请检查连接后重试');
        return false;
      }
      setActionNotice?.(supportsNativeDownloads() ? '已开始下载，可在「设置 → 下载管理」查看进度' : `正在下载 ${fileName} 到手机下载目录…`);
      return true;
    }
    if (typeof document !== 'undefined' && document.body) {
      const a = document.createElement('a');
      a.href = rawUrl;
      a.download = fileName;
      a.rel = 'noopener noreferrer';
      a.style.display = 'none';
      document.body.appendChild(a);
      try { a.click(); } finally { a.remove(); }
      setActionNotice?.(`已开始下载 ${fileName}`);
      return true;
    }
    setActionError?.('当前环境不支持文件下载');
    return false;
  } catch (err) {
    const code = String(err?.code || err?.message || 'download_failed');
    setActionError?.(downloadErrorMessage(code, provider) || `下载失败 (${code})`);
    return false;
  }
}

// AGY publishes image names/counts, not the original inline bytes. Keep local
// previews bounded and in memory only. The host remains the source of truth.
const queueImages = new Map();
export function rememberQueueImages(cid, id, images) {
  const key = JSON.stringify([cid, id]);
  queueImages.delete(key);
  if (images.length) queueImages.set(key, images.map((m) => m?.previewUrl || ''));
  while (queueImages.size > 8) queueImages.delete(queueImages.keys().next().value);
}

export function queueImagePreview(cid, id, index) {
  return queueImages.get(JSON.stringify([cid, id]))?.[index] || '';
}
