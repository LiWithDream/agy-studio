// Only show a task name. Command arguments, paths, environment and process
// statistics from the desktop terminal list do not belong in a sidebar delta.
export function terminalTitle(command) {
  const line = String(command || '').trim().slice(0, 1024);
  const label = /^#\s*task:\s*([\p{L}\p{N} _().·-]{1,52})\s*(?:\r?\n|$)/iu.exec(line);
  if (label?.[1].trim()) return label[1].trim();
  const tokens = line.split(/[\r\n;|&]/, 1)[0].match(/"[^"]+"|'[^']+'|\S+/g) || [];
  const basename = (s) => String(s || '').replace(/^['"]|['"]$/g, '').split(/[\\/]/).pop();
  const program = basename(tokens.shift()).replace(/\.(exe|cmd)$/i, '');
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,39}$/u.test(program)) return '后台终端';
  if (/^(npm|pnpm|yarn|bun)$/i.test(program) && tokens[0] === 'run' && /^[\w:.-]{1,40}$/.test(tokens[1] || '')) {
    return program + ' run ' + tokens[1];
  }
  if (/^(py|python[w\d.]*|node|pwsh|powershell|bash|sh)$/i.test(program)) {
    while (tokens.length && /^(-X|-u|-B|-File|-NoProfile|-NonInteractive)$/i.test(tokens[0])) {
      if (tokens.shift() === '-X') tokens.shift();
    }
    const script = basename(tokens.shift());
    if (/^[\p{L}\p{N}_. -]{1,44}\.(pyw?|[cm]?js|ps1|sh)$/iu.test(script)) {
      const mode = tokens.find((s) => /^--(loop|wait|once)$/.test(s));
      const index = tokens.indexOf('--task');
      const task = index >= 0 && /^T-\d{1,10}$/.test(tokens[index + 1]) ? tokens[index + 1] : '';
      return [script, mode, task].filter(Boolean).join(' ');
    }
  }
  return program;
}

export function createBackgroundTasks({ client, threads, isOnline, emit, now }) {
  let epoch = 0, pending = null, unsupported = false, lastPoll = -Infinity;
  const candidates = new Map();
  const read = async (method, params) => {
    const data = [];
    let cursor;
    do {
      const page = await client.rpc(method, { ...params, limit: 100, ...(cursor ? { cursor } : {}) }, { timeoutMs: 2500 });
      if (!Array.isArray(page?.data) || !page.data.length) break;
      data.push(...page.data);
      if (!page.nextCursor || page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    } while (data.length < 500);
    return data;
  };
  function update(id, tasks) {
    const thread = threads.get(id);
    if (!thread || JSON.stringify(thread.backgroundTasks || []) === JSON.stringify(tasks)) return;
    const patch = { backgroundRunning: tasks.length > 0, backgroundTasks: tasks };
    Object.assign(thread, patch);
    emit('codex_summaries', { changed: [{ id, ...patch }] });
  }
  function reset() {
    epoch++;
    pending = null;
    lastPoll = -Infinity;
    unsupported = false;
    candidates.clear();
    for (const t of threads.values()) if (t.backgroundRunning) update(t.id, []);
  }
  async function scan(generation) {
    const current = () => generation === epoch && isOnline() && !unsupported;
    const fail = (err) => {
      if (!current()) return;
      if (err?.rpcCode === -32601 || err?.isMethodNotFound) unsupported = true;
    };
    let loaded = [];
    try { loaded = await read('thread/loaded/list', {}); } catch (err) { fail(err); }
    if (generation !== epoch) return;
    const ids = new Set(loaded.filter((id) => threads.has(id) && !threads.get(id).archived));
    for (const id of candidates.keys()) if (!ids.has(id)) candidates.delete(id);
    for (const t of threads.values()) if (t.backgroundRunning && !ids.has(t.id)) update(t.id, []);
    const queue = ids.values();
    async function worker() {
      for (const id of queue) {
        if (!current()) return;
        let terminals = [];
        try { terminals = await read('thread/backgroundTerminals/list', { threadId: id }); }
        catch (err) { fail(err); }
        if (generation !== epoch) return;
        if (!threads.has(id)) continue;
        const thread = threads.get(id);
        const tasks = new Map();
        for (const term of terminals) {
          const key = String(term?.itemId || term?.processId || '');
          if (key) tasks.set(key, { id: key, title: terminalTitle(term.command) });
        }
        // A foreground command is also listed while it runs. During a turn,
        // ignore one-off commands and back-to-back refreshes.
        const previous = candidates.get(id);
        const stamp = now();
        const seen = new Map();
        for (const key of tasks.keys()) seen.set(key, previous?.get(key) ?? stamp);
        candidates.set(id, seen);
        update(id, [...tasks.values()].filter((t) => !thread.isRunning || stamp - seen.get(t.id) >= 5000 ||
          thread.backgroundTasks?.some((old) => old.id === t.id)));
      }
    }
    await Promise.all(Array.from({ length: Math.min(ids.size, 4) }, worker));
    if (generation === epoch && unsupported) {
      for (const t of threads.values()) if (t.backgroundRunning) update(t.id, []);
    }
  }
  function refresh(force = false) {
    if (pending) return pending;
    if (!isOnline() || unsupported || !threads.size || (!force && now() - lastPoll < 5000)) return Promise.resolve();
    const generation = epoch;
    lastPoll = now();
    pending = scan(generation).finally(() => { if (epoch === generation) pending = null; });
    return pending;
  }
  return { refresh, reset };
}
