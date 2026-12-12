import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { prepareThreadUploadDir } from './codex-disk-fallback.mjs';
import {
  buildUploadedFilesSummary, decodeDownloadFilePath, inferUploadMimeType, isPathInsideDir,
  isSensitiveDownloadPath, normalizePathKey, resolveCodexDownloadScope, sanitizeUploadFileName,
  stripWinExtendedPrefix,
} from './codex-normalizer.mjs';

export function createCodexTurns({
  threadsById, isHostAttached, diskFallback, readThreadMetaSafe, toNormalizedThread, projectsById,
  uploadSubdir, now, fail, cdpClient, makeId, activeTurnByThread, turnStartWaiters, isInvalidParamsErr,
  withThreadLoaded, setActiveTurn, requireDesktop, MAX_UPLOAD_BYTES, MAX_DOWNLOAD_BYTES, listProjects,
  syncProjectIndex, referencedFilesByThread,
}) {
  async function resolveThreadCwd(threadId) {
    let t = threadsById.get(threadId);
    if (!t?.cwd) {
      if (!isHostAttached()) {
        const snap = diskFallback.getThreadSnapshot({ threadId, limit: 1 });
        if (snap?.thread) { threadsById.set(threadId, snap.thread); t = snap.thread; }
      } else {
        const res = await readThreadMetaSafe(threadId);
        if (res?.thread) t = toNormalizedThread(res.thread);
      }
    }
    return t?.cwd || projectsById.get(t?.projectId)?.rootPath || '';
  }

  async function buildUserInput(threadId, { text = '', media = [], uploadedFiles = [] } = {}) {
    const imageInputs = [];
    if (Array.isArray(media) && media.length > 0) {
      const dir = prepareThreadUploadDir(threadId, await resolveThreadCwd(threadId), uploadSubdir);
      for (const item of media) {
        if (!item || typeof item.dataBase64 !== 'string') continue;
        const destPath = path.join(dir, `${now()}-${crypto.randomBytes(3).toString('hex')}-${sanitizeUploadFileName(item.name || 'image.png')}`);
        if (!isPathInsideDir(dir, destPath)) throw fail('upload_dir_forbidden');
        fs.writeFileSync(destPath, Buffer.from(item.dataBase64, 'base64'), { mode: 0o600 });
        imageInputs.push({ type: 'localImage', path: destPath });
      }
    }
    const { finalText, attachments } = buildUploadedFilesSummary(text, uploadedFiles);
    for (const att of attachments) {
      cdpClient.rpc('thread/attachment/add', { threadId, attachmentType: 'file', identityKey: att.path, payload: att }, { timeoutMs: 3000 }).catch(() => {});
    }
    const input = [];
    if (finalText.trim() || imageInputs.length === 0) input.push({ type: 'text', text: finalText });
    input.push(...imageInputs);
    return input;
  }

  async function startTurn(threadId, input, { model = '', effort = '', collab = null, approvalPolicy = '', sandboxPolicy = null, clientUserMessageId = '', turnTrigger = '' } = {}) {
    const params = {
      threadId, clientUserMessageId: clientUserMessageId || makeId('rcm'), input,
      ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(collab ? { collaborationMode: collab } : {}),
      ...(approvalPolicy ? { approvalPolicy } : {}), ...(sandboxPolicy ? { sandboxPolicy } : {}), ...(turnTrigger ? { turnTrigger } : {}),
    };
    const prevTurnId = activeTurnByThread.get(threadId) || '';
    let resolveEarly;
    const earlyP = new Promise((r) => { resolveEarly = r; });
    const wSet = turnStartWaiters.get(threadId) || new Set();
    wSet.add(resolveEarly); turnStartWaiters.set(threadId, wSet);
    const callStart = async () => {
      try { return (await cdpClient.rpc('turn/start', params, { timeoutMs: 28_000 }))?.turn || null; }
      catch (err) {
        if (!turnTrigger || !isInvalidParamsErr(err)) throw err;
        const { turnTrigger: _ignored, ...fb } = params;
        return (await cdpClient.rpc('turn/start', fb, { timeoutMs: 28_000 }))?.turn || null;
      }
    };
    const rpcP = withThreadLoaded(threadId, callStart);
    rpcP.catch(() => {});
    try {
      const turn = await Promise.race([rpcP, earlyP]);
      if (turn?.id) setActiveTurn(threadId, turn.id);
      return turn || null;
    } catch (err) {
      const curId = activeTurnByThread.get(threadId) || '';
      if (curId && curId !== prevTurnId && /timeout/i.test(`${err?.code || ''} ${err?.message || ''}`)) return { id: curId, status: 'inProgress' };
      throw err;
    } finally { wSet.delete(resolveEarly); if (!wSet.size) turnStartWaiters.delete(threadId); }
  }

  async function prepareUploadPath({ threadId, fileName = 'attachment.bin', mimeType = '', sizeBytes = 0 } = {}) {
    await requireDesktop();
    const size = Number(sizeBytes);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_BYTES) throw fail('invalid_upload_size');
    const dir = prepareThreadUploadDir(threadId, await resolveThreadCwd(threadId), uploadSubdir);
    const safeName = sanitizeUploadFileName(fileName);
    const uniqueName = `${now()}-${crypto.randomBytes(3).toString('hex')}-${safeName}`;
    const destPath = path.join(dir, uniqueName);
    if (!isPathInsideDir(dir, destPath)) throw fail('upload_dir_forbidden');
    return { ok: true, destPath, fileName: uniqueName, maxBytes: Math.min(MAX_UPLOAD_BYTES, Math.ceil(size) + 64 * 1024), mimeType: inferUploadMimeType(safeName, mimeType) };
  }

  async function resolveDownloadPath({ threadId = '', filePath = '', role = 'observe', inline = false } = {}) {
    void role;
    const decoded = decodeDownloadFilePath(filePath);
    if (!decoded) throw fail('invalid_file_path');
    const baseCwd = !path.isAbsolute(decoded) && threadId ? await resolveThreadCwd(threadId).catch(() => '') : '';
    if (!path.isAbsolute(decoded) && !baseCwd) throw fail('invalid_file_path');
    const candidateAbs = path.isAbsolute(decoded) ? path.resolve(decoded) : path.resolve(baseCwd, decoded);
    let lst;
    try { lst = fs.lstatSync(candidateAbs); } catch (err) { throw fail(err?.code === 'ENOENT' ? 'file_not_found' : 'file_access_denied'); }
    if (lst.isSymbolicLink() || !lst.isFile()) throw fail('file_path_forbidden');
    if (lst.size > MAX_DOWNLOAD_BYTES) throw fail('file_too_large');
    let realPath;
    try { realPath = fs.realpathSync(candidateAbs); } catch (err) { throw fail(err?.code === 'ENOENT' ? 'file_not_found' : 'file_access_denied'); }
    try { fs.accessSync(realPath, fs.constants.R_OK); } catch { throw fail('file_access_denied'); }
    if (isSensitiveDownloadPath(realPath)) throw fail('file_path_forbidden');

    if (projectsById.size === 0) {
      if (isHostAttached()) await listProjects().catch(() => {});
      else syncProjectIndex(diskFallback.listProjects().projects || []);
    }
    const threadCwd = threadId ? await resolveThreadCwd(threadId).catch(() => '') : '';
    const projectRoots = [];
    if (threadCwd) projectRoots.push(threadCwd);
    for (const proj of projectsById.values()) {
      const roots = Array.isArray(proj?.roots) && proj.roots.length > 0 ? proj.roots : (proj?.rootPath ? [proj.rootPath] : []);
      for (const r of roots) if (r) projectRoots.push(r);
    }
    const toRealDir = (dir) => {
      try {
        const clean = stripWinExtendedPrefix(dir);
        if (!clean) return '';
        const stDir = fs.lstatSync(clean);
        return !stDir.isSymbolicLink() && stDir.isDirectory() ? fs.realpathSync(clean) : '';
      } catch { return ''; }
    };

    const scope = resolveCodexDownloadScope({
      realPath, threadId, threadCwd, projectRoots,
      globalStateRaw: diskFallback.readGlobalState?.(projectsById)?.raw || null,
      codexHome: diskFallback.codexHome, uploadSubdir,
      memoryRefMap: threadId ? referencedFilesByThread.get(threadId) || null : null,
      diskRefResolver: (tid, rp, cwd) => {
        const hit = diskFallback.findThreadReferencedFile?.(tid, rp, cwd) || '';
        if (hit && tid) {
          let map = referencedFilesByThread.get(tid);
          if (!map) { map = new Map(); referencedFilesByThread.set(tid, map); }
          map.set(normalizePathKey(rp), rp);
        }
        return hit;
      },
      toRealDir, realpathFn: fs.realpathSync,
    });
    if (!scope) throw fail('file_path_forbidden');
    const fileName = path.basename(realPath);
    return { ok: true, targetPath: realPath, absPath: realPath, fileName, mimeType: inferUploadMimeType(fileName), sizeBytes: lst.size, bytes: lst.size, scope, inline: Boolean(inline) };
  }

  return {
    resolveThreadCwd, buildUserInput, startTurn, prepareUploadPath, resolveDownloadPath,
  };
}
