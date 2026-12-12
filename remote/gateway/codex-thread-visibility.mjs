// Codex sends the source as a CDP object or as JSON in the SQLite source column.
// A missing project, title or sidebar entry alone says nothing about visibility.
export function isInternalCodexThread(thread) {
  if (!thread) return false;
  if (Number(thread.ephemeral) === 1) return true;
  let source = thread.source;
  if (typeof source === 'string' && source.trimStart().startsWith('{')) {
    try { source = JSON.parse(source); } catch {}
  }
  if (source?.subagent || source?.subAgent) return true;
  return [thread.threadSource, thread.thread_source, source?.type, source].some(
    (value) => typeof value === 'string' && /^(subagent|ambient_suggestions)$/i.test(value)
  );
}

export function createThreadVisibility(diskFallback) {
  // Turn/status events often have only an ID. Source is stable across reconnects.
  const known = new Map();
  function remember(id, hidden) {
    if (known.size >= 4096 && !known.has(id)) known.delete(known.keys().next().value);
    known.set(id, hidden);
    return hidden;
  }

  function observe(thread) {
    if (!thread?.id) return false;
    if (isInternalCodexThread(thread)) return remember(thread.id, true);
    if (known.has(thread.id)) return known.get(thread.id);
    if (thread.threadSource || thread.thread_source) return remember(thread.id, false);
    return false;
  }

  function isInternal(threadId) {
    if (!threadId) return false;
    if (known.has(threadId)) return known.get(threadId);
    const row = diskFallback.getThreadOrigin?.(threadId);
    // A turn can precede its SQLite insert. Retry missing metadata on the next event.
    if (!row) return false;
    const hidden = isInternalCodexThread(row);
    if (hidden || row.thread_source || row.source) remember(threadId, hidden);
    return hidden;
  }

  return { observe, isInternal };
}

// Leave the interactive inbox intact. Only the background notification socket
// needs a filtered copy, including when replaying a previous inbox snapshot.
export function filterCodexWatcherFrame(frame, isInternal) {
  if (!isInternal || frame.kind !== 'codex_inbox' || !Array.isArray(frame.data?.items)) return frame;
  const items = frame.data.items.filter((item) => !isInternal(item?.threadId));
  return items.length === frame.data.items.length ? frame : { ...frame, data: { ...frame.data, items } };
}
