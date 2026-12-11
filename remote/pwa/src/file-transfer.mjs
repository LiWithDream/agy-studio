/**
 * AGY Studio Remote PWA — File Upload & Download Transfer Helpers
 * Handles dual-path attachments (inline images vs. streamed non-image files)
 * and one-click file downloads across Web browsers and Android WebView shell.
 */
import { downloadNativeFile, isNativeAndroidApp } from './native-bridge.mjs';
import { formatBytes } from './ui-helpers.mjs';

export const MAX_NON_IMAGE_UPLOAD_BYTES = 25 * 1024 * 1024;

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

export async function uploadNonImageAttachment({ wsClient, cascadeId, file }) {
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
  const mimeType = String(file.type || '').slice(0, 128);
  const ticketRes = await wsClient.requestUploadTicket({
    cascadeId,
    fileName,
    mimeType,
    sizeBytes,
  });
  if (!ticketRes?.url) {
    throw new Error(ticketRes?.error || 'upload_ticket_failed');
  }

  const resp = await fetch(ticketRes.url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': mimeType || 'application/octet-stream',
    },
    body: file,
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok || !data?.ok || !data?.hostPath) {
    throw new Error(data?.error || `upload_http_${resp.status}`);
  }

  return {
    id: `file-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    kind: 'file',
    name: String(data.fileName || fileName),
    mimeType: String(data.mimeType || mimeType || 'application/octet-stream'),
    sizeBytes: Number(data.bytes || sizeBytes),
    hostPath: String(data.hostPath),
  };
}

export async function downloadRemoteFile({
  wsClient,
  cascadeId = '',
  filePath,
  setActionNotice = null,
  setActionError = null,
}) {
  if (!wsClient || typeof wsClient.requestDownloadTicket !== 'function') {
    setActionError?.('当前离线，无法下载文件');
    return false;
  }
  const rawPath = String(filePath || '').trim();
  if (!rawPath) return false;

  try {
    setActionNotice?.('正在准备文件下载…');
    const res = await wsClient.requestDownloadTicket({ cascadeId, filePath: rawPath });
    if (!res?.url) {
      throw new Error(res?.error || 'download_ticket_failed');
    }
    const fileName = String(res.fileName || 'download.bin');
    const mimeType = String(res.mimeType || 'application/octet-stream');
    const absUrl =
      typeof window !== 'undefined' && window.location?.origin
        ? new URL(res.url, window.location.origin).href
        : res.url;

    if (isNativeAndroidApp() && downloadNativeFile(absUrl, fileName, mimeType)) {
      setActionNotice?.(`正在下载 ${fileName} 到手机下载目录…`);
      return true;
    }

    if (typeof document !== 'undefined' && document.body) {
      const a = document.createElement('a');
      a.href = res.url;
      a.download = fileName;
      a.rel = 'noopener noreferrer';
      a.style.display = 'none';
      document.body.appendChild(a);
      try {
        a.click();
      } finally {
        a.remove();
      }
      setActionNotice?.(`已开始下载 ${fileName}`);
      return true;
    }
    return false;
  } catch (err) {
    const code = String(err?.code || err?.message || 'download_failed');
    const msgMap = {
      file_not_found: '电脑端找不到该文件',
      file_path_forbidden: '安全限制：仅允许下载已授权项目或当前会话目录内的非敏感文件',
      file_too_large: '文件超过 30 MB 远程下载上限',
      invalid_file_path: '无效的文件路径',
    };
    setActionError?.(msgMap[code] || `下载失败 (${code})`);
    return false;
  }
}
