/**
 * MAGA Remote Gateway — WebSocket RPC Validator, Role Enforcer & Dispatcher for `codex.*`
 * Zero third-party dependencies (Node >= 22 built-ins only).
 */
import { validQueueImageEdit, ALLOWED_MEDIA_MIMES, MAX_MEDIA_B64_ITEM } from '../shared/protocol.mjs';
import { normalizeSandboxMode, normalizeSandboxPolicy } from './codex-normalizer.mjs';

export const CODEX_ID_RE = /^[A-Za-z0-9._:-]{2,160}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,240}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const COMMIT_HASH_RE = /^[0-9a-f]{7,40}$/i;
const BASE64_RE = /^[A-Za-z0-9+/=]+$/;
const VALID_PERMISSION_MODES = new Set(['approval', 'full-access']);
const VALID_APPROVAL_POLICIES = new Set(['untrusted', 'on-request', 'never']);
const MAX_TEXT_CHARS = 16_384;
const CODEX_MAX_MEDIA_ITEMS = 12;
const CODEX_MAX_MEDIA_B64_TOTAL = 5_000_000;
const DEFAULT_ROLE_RANK = Object.freeze({ observe: 0, steer: 1, admin: 2 });

export const CODEX_READ_METHODS = new Set([
  'codex.status',
  'codex.ensureStarted',
  'codex.projects.list',
  'codex.fs.listDirs',
  'codex.threads.list',
  'codex.thread.snapshot',
  'codex.thread.watch',
  'codex.thread.queue.list',
  'codex.models.list',
  'codex.inbox.list',
  'codex.overview',
  'codex.gitStatus',
  'codex.gitDiff',
]);

export const CODEX_WRITE_METHODS = new Set([
  'codex.restart',
  'codex.reconnect',
  'codex.project.create',
  'codex.project.state',
  'codex.thread.create',
  'codex.thread.send',
  'codex.thread.interrupt',
  'codex.thread.queue.update',
  'codex.thread.queue.delete',
  'codex.thread.queue.reorder',
  'codex.thread.queue.start',
  'codex.thread.queue.steer',
  'codex.thread.queue.mergeSend',
  'codex.thread.settings',
  'codex.thread.annotate',
  'codex.thread.fork',
  'codex.thread.delete',
  'codex.thread.compact',
  'codex.inbox.respond',
]);

export function isCodexMethod(method) {
  return CODEX_READ_METHODS.has(method) || CODEX_WRITE_METHODS.has(method);
}

function validateMedia(rawMedia) {
  if (rawMedia === undefined || rawMedia === null) return { ok: true, media: [] };
  if (!Array.isArray(rawMedia)) return { ok: false, error: 'invalid_media' };
  if (rawMedia.length > CODEX_MAX_MEDIA_ITEMS) return { ok: false, error: 'too_many_media_items' };
  let total = 0;
  const media = [];
  for (const item of rawMedia) {
    if (!item || typeof item !== 'object') return { ok: false, error: 'invalid_media_item' };
    const mimeType = typeof item.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : '';
    if (!ALLOWED_MEDIA_MIMES.has(mimeType)) return { ok: false, error: 'unsupported_media_mime' };
    const dataBase64 = typeof item.dataBase64 === 'string' ? item.dataBase64.trim() : '';
    if (!dataBase64 || dataBase64.length > MAX_MEDIA_B64_ITEM || !BASE64_RE.test(dataBase64)) {
      return { ok: false, error: 'invalid_media_data' };
    }
    total += dataBase64.length;
    if (total > CODEX_MAX_MEDIA_B64_TOTAL) return { ok: false, error: 'media_payload_too_large' };
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 128) : 'remote-image.png';
    media.push({ name, mimeType, dataBase64 });
  }
  return { ok: true, media };
}

function validateUploadedFiles(rawFiles) {
  if (rawFiles === undefined || rawFiles === null) return { ok: true, uploadedFiles: [] };
  if (!Array.isArray(rawFiles) || rawFiles.length > 12) return { ok: false, error: 'invalid_uploaded_files' };
  const uploadedFiles = [];
  for (const f of rawFiles) {
    if (!f || typeof f !== 'object') return { ok: false, error: 'invalid_uploaded_files' };
    const hostPath = typeof f.hostPath === 'string' ? f.hostPath.trim() : (typeof f.path === 'string' ? f.path.trim() : '');
    if (!hostPath || hostPath.length > 1024 || hostPath.includes('\0')) return { ok: false, error: 'invalid_file_path' };
    uploadedFiles.push({
      hostPath,
      fileName: typeof f.fileName === 'string' ? f.fileName.trim().slice(0, 180) : (typeof f.name === 'string' ? f.name.trim().slice(0, 180) : ''),
      mimeType: typeof f.mimeType === 'string' ? f.mimeType.trim().slice(0, 128) : '',
    });
  }
  return { ok: true, uploadedFiles };
}

function getRequiredRole(method) {
  if (method === 'codex.restart' || method === 'codex.reconnect') return 'admin';
  if (CODEX_WRITE_METHODS.has(method) || method === 'codex.fs.listDirs') return 'steer';
  return 'observe';
}

function isValidId(val, allowEmpty = false) {
  const s = typeof val === 'string' ? val.trim() : '';
  if (!s) return allowEmpty;
  return CODEX_ID_RE.test(s);
}

function validatePermissionArgs(params = {}, { allowSandbox = false } = {}) {
  const out = {};
  if (params.permissionMode !== undefined && params.permissionMode !== null && params.permissionMode !== '') {
    if (typeof params.permissionMode !== 'string' || !VALID_PERMISSION_MODES.has(params.permissionMode.trim())) {
      return { ok: false, error: 'invalid_permission_mode' };
    }
    out.permissionMode = params.permissionMode.trim();
  }
  if (params.approvalPolicy !== undefined && params.approvalPolicy !== null && params.approvalPolicy !== '') {
    if (typeof params.approvalPolicy === 'string') {
      const ap = params.approvalPolicy.trim();
      if (!VALID_APPROVAL_POLICIES.has(ap)) return { ok: false, error: 'invalid_approval_policy' };
      out.approvalPolicy = ap;
    } else if (typeof params.approvalPolicy === 'object' && !Array.isArray(params.approvalPolicy) && Object.keys(params.approvalPolicy).length > 0) {
      out.approvalPolicy = { ...params.approvalPolicy };
    } else {
      return { ok: false, error: 'invalid_approval_policy' };
    }
  }
  if (allowSandbox && params.sandbox !== undefined && params.sandbox !== null && params.sandbox !== '') {
    if (typeof params.sandbox !== 'string') return { ok: false, error: 'invalid_sandbox' };
    const sb = normalizeSandboxMode(params.sandbox);
    if (!sb) return { ok: false, error: 'invalid_sandbox' };
    out.sandbox = sb;
  }
  if (params.sandboxPolicy !== undefined && params.sandboxPolicy !== null && params.sandboxPolicy !== '') {
    const sp = normalizeSandboxPolicy(params.sandboxPolicy);
    if (!sp) return { ok: false, error: 'invalid_sandbox_policy' };
    out.sandboxPolicy = sp;
  }
  return { ok: true, params: out };
}

export function createCodexRpcHandler({
  codexAdapter,
  roleRank = DEFAULT_ROLE_RANK,
  checkWriteGuard = null,
  recordAudit = null,
  broadcastDelta = null,
} = {}) {
  const unsubDelta = typeof broadcastDelta === 'function' && typeof codexAdapter?.onDelta === 'function'
    ? codexAdapter.onDelta((payload) => broadcastDelta(payload))
    : () => {};

  function validateParams(method, params = {}) {
    if (method === 'codex.status' || method === 'codex.ensureStarted' || method === 'codex.restart' || method === 'codex.reconnect' || method === 'codex.projects.list' || method === 'codex.models.list') {
      return { ok: true, params: {} };
    }
    if (method === 'codex.overview') {
      return { ok: true, params: { force: Boolean(params.force) } };
    }
    if (method === 'codex.fs.listDirs') {
      const dirPath = typeof params.dirPath === 'string' ? params.dirPath.trim() : '';
      if (dirPath.length > 512 || dirPath.includes('\0')) return { ok: false, error: 'invalid_dir_path' };
      return { ok: true, params: { dirPath } };
    }
    if (method === 'codex.project.create') {
      const name = typeof params.name === 'string' ? params.name.replace(/[\r\n\0]+/g, ' ').trim() : '';
      const folderPath = typeof params.folderPath === 'string' ? params.folderPath.trim() : '';
      const createSubdir = typeof params.createSubdir === 'string' ? params.createSubdir.trim() : '';
      const idempotencyKey = typeof params.idempotencyKey === 'string' ? params.idempotencyKey.trim() : '';
      if (!name || name.length > 80) return { ok: false, error: 'invalid_project_name' };
      if (!folderPath || folderPath.length > 512 || folderPath.includes('\0')) return { ok: false, error: 'invalid_folder_path' };
      if (createSubdir.length > 80 || /[<>:"/\\|?*\x00-\x1f]/.test(createSubdir)) return { ok: false, error: 'invalid_subdir_name' };
      if (idempotencyKey && !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) return { ok: false, error: 'invalid_idempotency_key' };
      return { ok: true, params: { name, folderPath, createSubdir, idempotencyKey }, auditMeta: { name, folderPath, createSubdir } };
    }
    if (method === 'codex.project.state') {
      if (params.projectId !== undefined && params.projectId !== null && typeof params.projectId !== 'string') {
        return { ok: false, error: 'invalid_project_id' };
      }
      const projectId = typeof params.projectId === 'string' ? params.projectId.trim() : '';
      if (projectId && !isValidId(projectId)) return { ok: false, error: 'invalid_project_id' };
      if (params.projectLabel !== undefined && params.projectLabel !== null && typeof params.projectLabel !== 'string') {
        return { ok: false, error: 'invalid_project_label' };
      }
      const projectLabel = typeof params.projectLabel === 'string' ? params.projectLabel.replace(/[\r\n\0]+/g, ' ').trim() : '';
      if (projectLabel.length > 160) return { ok: false, error: 'invalid_project_label' };
      if (!projectId && !projectLabel) return { ok: false, error: 'project_id_or_label_required' };
      let collapsed;
      if (params.collapsed !== undefined) {
        if (typeof params.collapsed !== 'boolean') return { ok: false, error: 'invalid_collapsed' };
        collapsed = params.collapsed;
      }
      let expandedMore;
      if (params.expandedMore !== undefined) {
        if (typeof params.expandedMore !== 'boolean') return { ok: false, error: 'invalid_expanded_more' };
        expandedMore = params.expandedMore;
      }
      if (collapsed === undefined && expandedMore === undefined) return { ok: false, error: 'invalid_project_state_patch' };
      return {
        ok: true,
        params: { projectId, projectLabel, ...(collapsed !== undefined ? { collapsed } : {}), ...(expandedMore !== undefined ? { expandedMore } : {}) },
        auditMeta: { ...(projectId ? { projectId } : {}), ...(projectLabel ? { projectLabel } : {}), ...(collapsed !== undefined ? { collapsed } : {}), ...(expandedMore !== undefined ? { expandedMore } : {}) },
      };
    }
    if (method === 'codex.threads.list') {
      if (!isValidId(params.projectId, true)) return { ok: false, error: 'invalid_project_id' };
      const searchTerm = typeof params.searchTerm === 'string' ? params.searchTerm.trim().slice(0, 128) : '';
      const cursor = typeof params.cursor === 'string' ? params.cursor.trim().slice(0, 256) : '';
      const limit = Number.isInteger(params.limit) ? Math.min(100, Math.max(1, params.limit)) : 50;
      return { ok: true, params: { projectId: String(params.projectId || '').trim(), ...(typeof params.archived === 'boolean' ? { archived: params.archived } : {}), searchTerm, cursor, limit } };
    }
    if (method === 'codex.thread.create') {
      if (!isValidId(params.projectId, true)) return { ok: false, error: 'invalid_project_id' };
      const cwd = typeof params.cwd === 'string' ? params.cwd.trim() : '';
      if (cwd && (cwd.length > 512 || cwd.includes('\0'))) return { ok: false, error: 'invalid_cwd' };
      const text = typeof params.text === 'string' ? params.text : '';
      if (text.length > MAX_TEXT_CHARS) return { ok: false, error: 'invalid_text_length' };
      const mediaRes = validateMedia(params.media);
      if (!mediaRes.ok) return mediaRes;
      const filesRes = validateUploadedFiles(params.uploadedFiles);
      if (!filesRes.ok) return filesRes;
      const permRes = validatePermissionArgs(params, { allowSandbox: true });
      if (!permRes.ok) return permRes;
      return {
        ok: true,
        params: {
          projectId: String(params.projectId || '').trim(),
          cwd,
          text,
          media: mediaRes.media,
          uploadedFiles: filesRes.uploadedFiles,
          model: typeof params.model === 'string' ? params.model.trim() : '',
          effort: typeof params.effort === 'string' ? params.effort.trim() : '',
          collaborationMode: params.collaborationMode ?? null,
          ...permRes.params,
        },
        auditMeta: {
          projectId: params.projectId || '',
          textLen: text.length,
          ...(permRes.params.permissionMode ? { permissionMode: permRes.params.permissionMode } : {}),
        },
      };
    }
    if (method === 'codex.thread.snapshot') {
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      const cursor = typeof params.cursor === 'string' ? params.cursor.trim().slice(0, 256) : '';
      const limit = Number.isInteger(params.limit) ? Math.min(50, Math.max(1, params.limit)) : 15;
      return { ok: true, params: { threadId: params.threadId.trim(), cursor, limit } };
    }
    if (method === 'codex.thread.watch' || method === 'codex.thread.queue.list' || method === 'codex.thread.compact' || method === 'codex.thread.fork' || method === 'codex.thread.delete') {
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      return { ok: true, params: { threadId: params.threadId.trim() }, auditMeta: { threadId: params.threadId.trim() } };
    }
    if (method === 'codex.thread.send') {
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      if (typeof params.text !== 'string') return { ok: false, error: 'invalid_text' };
      const mediaRes = validateMedia(params.media);
      if (!mediaRes.ok) return mediaRes;
      const filesRes = validateUploadedFiles(params.uploadedFiles);
      if (!filesRes.ok) return filesRes;
      if ((!params.text.trim() && mediaRes.media.length === 0 && filesRes.uploadedFiles.length === 0) || params.text.length > MAX_TEXT_CHARS) {
        return { ok: false, error: 'invalid_text_length' };
      }
      if (!isValidId(params.expectedTurnId, true)) return { ok: false, error: 'invalid_turn_id' };
      const permRes = validatePermissionArgs(params, { allowSandbox: false });
      if (!permRes.ok) return permRes;
      const sendMode = params.sendMode === 'queue' || params.sendMode === 'steer' ? params.sendMode : '';
      return {
        ok: true,
        params: {
          threadId: params.threadId.trim(),
          text: params.text,
          media: mediaRes.media,
          uploadedFiles: filesRes.uploadedFiles,
          sendMode,
          collaborationMode: params.collaborationMode ?? null,
          model: typeof params.model === 'string' ? params.model.trim() : '',
          effort: typeof params.effort === 'string' ? params.effort.trim() : '',
          expectedTurnId: typeof params.expectedTurnId === 'string' ? params.expectedTurnId.trim() : '',
          clientUserMessageId: typeof params.clientUserMessageId === 'string' ? params.clientUserMessageId.trim().slice(0, 128) : '',
          forceIgnoreDesktopDraft: Boolean(params.forceIgnoreDesktopDraft),
          ...permRes.params,
        },
        auditMeta: {
          threadId: params.threadId.trim(),
          sendMode: sendMode || 'start',
          textLen: params.text.length,
          mediaCount: mediaRes.media.length,
          ...(params.forceIgnoreDesktopDraft ? { forceIgnoreDesktopDraft: true } : {}),
          ...(permRes.params.permissionMode ? { permissionMode: permRes.params.permissionMode } : {}),
        },
      };
    }
    if (method === 'codex.thread.interrupt') {
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      if (!isValidId(params.turnId, true)) return { ok: false, error: 'invalid_turn_id' };
      return { ok: true, params: { threadId: params.threadId.trim(), turnId: String(params.turnId || '').trim() }, auditMeta: { threadId: params.threadId.trim() } };
    }
    if (method === 'codex.thread.queue.update' || method === 'codex.thread.queue.steer') {
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      if (!isValidId(params.queuedSubmissionId)) return { ok: false, error: 'invalid_queued_submission_id' };
      const steer = method === 'codex.thread.queue.steer';
      const p = { threadId: params.threadId.trim(), queuedSubmissionId: params.queuedSubmissionId.trim() };
      if (!steer && params.imageEdit !== undefined) {
        if (!validQueueImageEdit(params.imageEdit)) return { ok: false, error: 'invalid_queue_image_edit' };
        const { count, remove } = params.imageEdit;
        const checked = validateMedia(params.imageEdit.add);
        if (!checked.ok) return checked;
        if (count - remove.length + checked.media.length > CODEX_MAX_MEDIA_ITEMS) return { ok: false, error: 'too_many_media_items' };
        p.imageEdit = { count, remove, add: checked.media };
      }
      if (!steer && params.replaceFiles === true) p.replaceFiles = true;
      if (!steer || params.text !== undefined) {
        if (typeof params.text !== 'string' || (!params.text.trim() && !p.imageEdit) || params.text.length > MAX_TEXT_CHARS) return { ok: false, error: 'invalid_text_length' };
        p.text = params.text;
      }
      if (steer && params.expectedTurnId !== undefined) {
        if (!isValidId(params.expectedTurnId)) return { ok: false, error: 'invalid_turn_id' };
        p.expectedTurnId = params.expectedTurnId.trim();
      }
      return { ok: true, params: p, auditMeta: { threadId: p.threadId } };
    }
    if (method === 'codex.thread.queue.delete' || method === 'codex.thread.queue.start') {
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      const allowEmpty = method === 'codex.thread.queue.start';
      if (!isValidId(params.queuedSubmissionId, allowEmpty)) return { ok: false, error: 'invalid_queued_submission_id' };
      return { ok: true, params: { threadId: params.threadId.trim(), queuedSubmissionId: String(params.queuedSubmissionId || '').trim() }, auditMeta: { threadId: params.threadId.trim() } };
    }
    if (method === 'codex.thread.queue.reorder') {
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      if (!Array.isArray(params.queuedSubmissionIds) || params.queuedSubmissionIds.some((id) => !isValidId(id))) return { ok: false, error: 'invalid_queued_submission_ids' };
      return { ok: true, params: { threadId: params.threadId.trim(), queuedSubmissionIds: params.queuedSubmissionIds.map((s) => s.trim()) }, auditMeta: { threadId: params.threadId.trim() } };
    }
    if (method === 'codex.thread.queue.mergeSend') {
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      if (!Array.isArray(params.queuedSubmissionIds) || params.queuedSubmissionIds.length === 0 || params.queuedSubmissionIds.length > 50 || params.queuedSubmissionIds.some((id) => !isValidId(id))) {
        return { ok: false, error: 'invalid_queued_submission_ids' };
      }
      const cleanOverrides = {};
      if (params.textOverrides && typeof params.textOverrides === 'object' && !Array.isArray(params.textOverrides)) {
        for (const [k, v] of Object.entries(params.textOverrides)) {
          if (!isValidId(k) || typeof v !== 'string' || v.length > MAX_TEXT_CHARS) return { ok: false, error: 'invalid_text_length' };
          cleanOverrides[k.trim()] = v;
        }
      }
      const ids = params.queuedSubmissionIds.map((s) => s.trim());
      return { ok: true, params: { threadId: params.threadId.trim(), queuedSubmissionIds: ids, textOverrides: cleanOverrides }, auditMeta: { threadId: params.threadId.trim(), count: ids.length } };
    }
    if (method === 'codex.thread.settings') {
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      const permRes = validatePermissionArgs(params, { allowSandbox: false });
      if (!permRes.ok) return permRes;
      return {
        ok: true,
        params: {
          threadId: params.threadId.trim(),
          ...(params.model ? { model: String(params.model).trim() } : {}),
          ...(params.effort ? { effort: String(params.effort).trim() } : {}),
          ...(params.collaborationMode ? { collaborationMode: params.collaborationMode } : {}),
          ...permRes.params,
        },
        auditMeta: {
          threadId: params.threadId.trim(),
          ...(permRes.params.permissionMode ? { permissionMode: permRes.params.permissionMode } : {}),
        },
      };
    }
    if (method === 'codex.thread.annotate') {
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      const title = typeof params.title === 'string' ? params.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 160) : undefined;
      const archived = typeof params.archived === 'boolean' ? params.archived : undefined;
      const pinned = typeof params.pinned === 'boolean' ? params.pinned : undefined;
      let projectId;
      if (params.projectId !== undefined) {
        if (params.projectId !== null && typeof params.projectId !== 'string') return { ok: false, error: 'invalid_project_id' };
        const cleanPid = params.projectId === null ? '' : params.projectId.trim();
        if (cleanPid && !isValidId(cleanPid)) return { ok: false, error: 'invalid_project_id' };
        projectId = cleanPid;
      }
      let unread;
      if (params.unread !== undefined) {
        if (typeof params.unread !== 'boolean') return { ok: false, error: 'invalid_unread' };
        unread = params.unread;
      }
      if (title === undefined && archived === undefined && pinned === undefined && projectId === undefined && unread === undefined) {
        return { ok: false, error: 'invalid_annotation_patch' };
      }
      return {
        ok: true,
        params: { threadId: params.threadId.trim(), title, archived, pinned, projectId, unread },
        auditMeta: { threadId: params.threadId.trim(), ...(projectId !== undefined ? { projectId } : {}), ...(unread !== undefined ? { unread } : {}) },
      };
    }
    if (method === 'codex.inbox.list') {
      if (!isValidId(params.threadId, true)) return { ok: false, error: 'invalid_thread_id' };
      return { ok: true, params: { threadId: String(params.threadId || '').trim() } };
    }
    if (method === 'codex.inbox.respond') {
      const reqId = params.requestId;
      const reqStr = typeof reqId === 'number' && Number.isInteger(reqId) && reqId >= 0 ? String(reqId) : (typeof reqId === 'string' ? reqId.trim() : '');
      if (!reqStr || !REQUEST_ID_RE.test(reqStr)) return { ok: false, error: 'invalid_request_id' };
      if (!isValidId(params.threadId)) return { ok: false, error: 'invalid_thread_id' };
      if (!isValidId(params.itemId)) return { ok: false, error: 'invalid_item_id' };
      return {
        ok: true,
        params: {
          requestId: reqStr, threadId: params.threadId.trim(), itemId: params.itemId.trim(),
          answers: params.answers, decision: params.decision, permissions: params.permissions, scope: params.scope,
          action: params.action, selectedOptions: params.selectedOptions, freeformAnswer: params.freeformAnswer,
        },
        auditMeta: { requestId: reqStr, threadId: params.threadId.trim(), itemId: params.itemId.trim(), ...(params.decision ? { decision: params.decision } : {}), ...(params.action ? { action: params.action } : {}) },
      };
    }
    if (method === 'codex.gitStatus' || method === 'codex.gitDiff') {
      if (!isValidId(params.projectId, true)) return { ok: false, error: 'invalid_project_id' };
      if (!isValidId(params.threadId, true)) return { ok: false, error: 'invalid_thread_id' };
      if (!params.projectId && !params.threadId) return { ok: false, error: 'project_or_thread_required' };
      if (method === 'codex.gitDiff') {
        const filePath = typeof params.filePath === 'string' ? params.filePath.trim() : '';
        const commitHash = typeof params.commitHash === 'string' ? params.commitHash.trim() : '';
        if (commitHash && !COMMIT_HASH_RE.test(commitHash)) return { ok: false, error: 'invalid_commit_hash' };
        if (!filePath || filePath.length > 512 || filePath.startsWith('-') || filePath.includes('\0')) return { ok: false, error: 'invalid_file_path' };
        return { ok: true, params: { projectId: String(params.projectId || '').trim(), threadId: String(params.threadId || '').trim(), filePath, commitHash } };
      }
      return { ok: true, params: { projectId: String(params.projectId || '').trim(), threadId: String(params.threadId || '').trim() } };
    }
    return { ok: false, error: 'method_not_supported' };
  }

  async function dispatchToAdapter(method, p) {
    switch (method) {
      case 'codex.status': return codexAdapter.getStatus();
      case 'codex.ensureStarted': return codexAdapter.ensureStarted();
      case 'codex.restart':
      case 'codex.reconnect': return codexAdapter.reconnect ? codexAdapter.reconnect() : codexAdapter.restart();
      case 'codex.projects.list': return codexAdapter.listProjects();
      case 'codex.project.create': return codexAdapter.createProject(p);
      case 'codex.project.state': return codexAdapter.setProjectSidebarState(p);
      case 'codex.fs.listDirs': return codexAdapter.listHostDirs(p.dirPath);
      case 'codex.threads.list': return codexAdapter.listThreads(p);
      case 'codex.thread.create': return codexAdapter.createThread(p);
      case 'codex.thread.snapshot': return codexAdapter.getThreadSnapshot(p);
      case 'codex.thread.watch': return codexAdapter.watchThread(p.threadId);
      case 'codex.thread.send': return codexAdapter.sendMessage(p);
      case 'codex.thread.interrupt': return codexAdapter.interruptTurn(p);
      case 'codex.thread.queue.list': return codexAdapter.queueList(p);
      case 'codex.thread.queue.update': return codexAdapter.queueUpdate(p);
      case 'codex.thread.queue.delete': return codexAdapter.queueDelete(p);
      case 'codex.thread.queue.reorder': return codexAdapter.queueReorder(p);
      case 'codex.thread.queue.start': return codexAdapter.queueStart(p);
      case 'codex.thread.queue.steer': return codexAdapter.queueSteer(p);
      case 'codex.thread.queue.mergeSend': return codexAdapter.queueMergeSend(p);
      case 'codex.thread.settings': return codexAdapter.updateSettings(p);
      case 'codex.thread.annotate': return codexAdapter.annotateThread(p);
      case 'codex.thread.fork': return codexAdapter.forkThread(p);
      case 'codex.thread.delete': return codexAdapter.deleteThread(p);
      case 'codex.thread.compact': return codexAdapter.compactThread(p);
      case 'codex.models.list': return codexAdapter.listModels();
      case 'codex.inbox.list': return codexAdapter.listInbox(p);
      case 'codex.inbox.respond': return codexAdapter.respondInbox(p);
      case 'codex.overview': return codexAdapter.getOverview(p);
      case 'codex.gitStatus': return codexAdapter.getGitStatus(p);
      case 'codex.gitDiff': return codexAdapter.getGitDiff(p);
      default: throw Object.assign(new Error('method_not_supported'), { code: 'method_not_supported' });
    }
  }

  async function handle(method, params = {}, ctx = {}) {
    if (!isCodexMethod(method)) return { ok: false, error: 'method_not_supported' };
    const role = String(ctx.device?.role || ctx.client?.device?.role || 'observe');
    const rank = roleRank[role] ?? 0;
    const minRole = getRequiredRole(method);
    const requiredRank = roleRank[minRole] ?? 0;
    if (rank < requiredRank) {
      const errCode = minRole === 'admin' ? 'forbidden_role_admin' : 'forbidden_role_observe';
      recordAudit?.('codex_rpc_forbidden', { deviceId: ctx.device?.deviceId || ctx.client?.device?.deviceId, role, method });
      return { ok: false, error: errCode };
    }

    if (CODEX_WRITE_METHODS.has(method) && typeof checkWriteGuard === 'function') {
      const guard = await checkWriteGuard(ctx.client, method, params, ctx.device);
      if (guard && guard.ok === false) return { ok: false, error: guard.error || 'write_rate_limited' };
    }

    const validated = validateParams(method, params && typeof params === 'object' ? params : {});
    if (!validated.ok) return { ok: false, error: validated.error };

    try {
      const result = await dispatchToAdapter(method, validated.params);
      if (result && result.ok === false && result.error) {
        const resDetail = typeof result.detail === 'string' ? result.detail.slice(0, 240) : '';
        if (CODEX_WRITE_METHODS.has(method)) {
          recordAudit?.('codex_write', { deviceId: ctx.device?.deviceId || ctx.client?.device?.deviceId, role, method, ...(validated.auditMeta || {}), ok: false, error: result.error, ...(resDetail ? { detail: resDetail } : {}) });
        }
        return { ok: false, error: result.error, ...(resDetail ? { detail: resDetail } : {}) };
      }
      if (CODEX_WRITE_METHODS.has(method)) {
        recordAudit?.('codex_write', { deviceId: ctx.device?.deviceId || ctx.client?.device?.deviceId, role, method, ...(validated.auditMeta || {}), ok: true });
      }
      return { ok: true, result };
    } catch (err) {
      const errCode = String(err?.code || err?.message || 'codex_error');
      const rawDetail = typeof err?.detail === 'string' && err.detail ? err.detail : (err?.message && String(err.message) !== errCode ? String(err.message) : '');
      const errDetail = rawDetail.slice(0, 240);
      if (CODEX_WRITE_METHODS.has(method)) {
        recordAudit?.('codex_write', { deviceId: ctx.device?.deviceId || ctx.client?.device?.deviceId, role, method, ...(validated.auditMeta || {}), ok: false, error: errCode, ...(errDetail ? { detail: errDetail } : {}) });
      }
      return { ok: false, error: errDetail ? `${errCode}: ${errDetail}` : errCode, ...(errDetail ? { detail: errDetail } : {}) };
    }
  }

  return {
    isCodexMethod,
    handle,
    close: unsubDelta,
  };
}
