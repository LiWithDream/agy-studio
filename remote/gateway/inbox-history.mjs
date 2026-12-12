import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TTL = 30 * 86400_000;
const PAGE = 30;
const blocking = new Set(['question', 'approval', 'lock']);
const kinds = new Set([...blocking, 'review', 'landable', 'swarm_alert']);
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const sensitive = /(?:password|passwd|passphrase|authorization|cookie|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|bearer\s|private[_ -]?key|secret|(?:token|key|pwd)\s*[:=]|:\/\/[^/\s]+:[^/\s]+@|-----BEGIN|密码|口令|凭证|密钥|令牌|验证码|私钥|助记词|一次性代码|安全码|登录码|one.time.code|\botp\b|\bpin\b)/i;
const hidden = '[已脱敏]';
function clean(value, limit = 200) {
  if (typeof value !== 'string') return '';
  if (sensitive.test(value)) return hidden;
  return value.replace(/(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)[a-z0-9._-]{8,}|[a-z0-9+/_=-]{32,}|\b\d{6}\b/gi, hidden)
    .replace(/(?:[A-Za-z]:[\\/]|\/(?:home|Users|root|vol\d+)\/)[^\s]+/g, '[路径]')
    .replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, limit);
}

const decisions = new Map(Object.entries({
  accept: '已同意', acceptForSession: '本会话内同意', decline: '已拒绝', cancel: '已取消',
  allow_once: '已允许一次', deny: '已拒绝', cancel_question: '已取消回答',
  implement: '已确认实施计划', skip: '已跳过', reject: '已拒绝', approved: '已同意',
}));

function isPrivate(item) {
  return Boolean(item.isSecret || item.sensitive || item.secret ||
    [item.title, item.summary, item.question, item.threadTitle].some((v) => sensitive.test(String(v || ''))) ||
    item.questions?.some?.((q) => q?.isSecret || q?.secret || sensitive.test([q?.header, q?.question, q?.text, q?.prompt, q?.id].join(' '))));
}

export function inboxOutcome(item, meta) {
  const verdict = decisions.get(meta.decision) || decisions.get(meta.action);
  if (verdict) return verdict;
  if (meta.scope) return meta.scope === 'session' ? '已处理会话权限' : '已处理本轮权限';
  if (isPrivate(item)) return hidden;
  const values = [];
  for (const answer of Object.values(meta.answers || {})) {
    if (Array.isArray(answer?.selectedOptionIds)) values.push(...answer.selectedOptionIds);
    if (answer?.skipped) values.push('已跳过');
    if (answer?.writeInResponse) values.push(answer.writeInResponse);
    if (Array.isArray(answer?.answers)) values.push(...answer.answers);
    else if (Array.isArray(answer)) values.push(...answer);
    else if (typeof answer === 'string') values.push(answer);
  }
  if (!values.length && Array.isArray(meta.selectedOptions)) values.push(...meta.selectedOptions);
  if (meta.freeformAnswer && !values.includes(meta.freeformAnswer)) values.push(meta.freeformAnswer);
  return clean(values.map((v) => clean(v, 400)).filter(Boolean).join(' · '), 800) ||
    (item.kind === 'question' ? '已回答' : '已处理');
}

// This database is only a read-only timeline for clients. Its rows never
// participate in the live request lookup, approval or badge calculations.
export function createInboxHistory({ remoteDir, now = Date.now, onChanged, audit }) {
  const file = path.join(remoteDir, 'inbox-history.sqlite');
  let db, timer, stopped = false;
  const optionLabels = new Map();
  const report = () => audit?.append?.('inbox_history_error', { error: 'storage_unavailable' });
  function prune() {
    db.prepare('DELETE FROM history WHERE stamp < ?').run(now() - TTL);
  }
  // Synchronous operations never hold a Windows file lock while awaiting
  // the desktop host, a mobile client, or the next event.
  let initialized = false;
  function use(operation) {
    if (stopped) throw new Error('inbox_history_unavailable');
    if (!initialized) mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
    db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout=500; PRAGMA secure_delete=ON;');
      if (!initialized) {
        db.exec(`CREATE TABLE IF NOT EXISTS history (
          key TEXT PRIMARY KEY, engine TEXT NOT NULL, cid TEXT NOT NULL, project TEXT NOT NULL,
          kind TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, private INTEGER NOT NULL,
          state TEXT NOT NULL, outcome TEXT NOT NULL, stamp INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS by_time ON history(engine,stamp DESC);
          CREATE INDEX IF NOT EXISTS by_conversation ON history(engine,cid,state);
          CREATE TABLE IF NOT EXISTS cleared(engine TEXT PRIMARY KEY, stamp INTEGER NOT NULL)`);
        initialized = true;
      }
      return operation();
    } finally {
      db.close();
      db = null;
    }
  }
  const expire = () => { try { use(prune); } catch { report(); } };
  expire();
  timer = setInterval(expire, 3600_000);
  timer.unref?.();

  // A failed history write must not turn a successful approval into a retry.
  function record(engine, fn) {
    if (stopped) return;
    try {
      const changed = use(() => {
        db.exec('BEGIN IMMEDIATE');
        const result = fn();
        db.exec('COMMIT');
        return result;
      });
      if (changed) onChanged?.(engine);
    } catch { report(); }
  }
  function put(key, engine, item, state, outcome = '', stamp = now()) {
    const cid = String(item.threadId || item.cid || '');
    const kind = item.kind;
    if (!kinds.has(kind) || !Number.isSafeInteger(stamp) || stamp < now() - TTL) return false;
    const old = db.prepare('SELECT * FROM history WHERE key=?').get(key);
    if (old?.state === 'answered' || (old && old.state === state && state !== 'open')) return false;
    const priv = isPrivate(item) || !!old?.private;
    const project = String(item.meta?.projectId || item.projectId || old?.project || '').slice(0, 128);
    const title = priv ? hidden : clean(item.title || item.threadTitle, 120) || old?.title || '';
    const summary = priv ? hidden : clean(item.summary) || old?.summary || '';
    if (old && old.state === state && old.title === title && old.summary === summary && old.project === project && old.stamp > now() - 86400_000) return false;
    db.prepare('INSERT OR REPLACE INTO history VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      key, engine, cid.slice(0, 180), project, kind, title, summary, Number(priv), state,
      priv && kind === 'question' && outcome ? hidden : clean(outcome, 800), stamp);
    return state !== 'open' || (old && old.state !== 'open');
  }
  function codex(items) {
    if (!Array.isArray(items) || !items.some((it) => ['answered','closed'].includes(it?.state))) return;
    record('codex', () => {
      const cutoff = db.prepare("SELECT stamp FROM cleared WHERE engine='codex'").get()?.stamp || 0;
      let changed = false;
      for (const it of items) {
        if (!it?.threadId || !['answered', 'closed'].includes(it.state)) continue;
        const stamp = Number(it.updatedAtMs || it.updatedAt || 0);
        if (stamp <= cutoff) continue;
        const key = hash('codex', it.threadId, it.turnId, it.itemId, it.requestId || it.id, it.createdAtMs);
        const summary = it.kind === 'question' ? it.questions?.map((q) => q.question || q.text).filter(Boolean).join(' · ') || it.summary
          : ({ commandExecution: '命令审批', fileChange: '文件修改审批', permissions: '权限审批' })[it.approvalType] || '操作审批';
        if (put(key, 'codex', { ...it, summary }, it.state, it.resultText, stamp)) changed = true;
      }
      return changed;
    });
  }
  const agyKey = (cid, token) => hash('agy', cid, String(token).toLowerCase());
  const closeMissing = (rows, seen) => {
    let changed = false;
    for (const row of rows) {
      if (seen.has(row.key)) continue;
      db.prepare("UPDATE history SET state='closed', stamp=? WHERE key=? AND state='open'").run(now(), row.key);
      changed = true;
    }
    return changed;
  };
  // Reconcile only a successful full snapshot, or just the requested project.
  function agySnapshot(result, project = '') {
    if (!result?.ok || !Array.isArray(result.items)) return;
    record('agy', () => {
      const seen = new Set();
      let changed = false;
      for (const it of result.items) {
        if (!it?.id) continue;
        const token = blocking.has(it.kind) ? it.meta?.waitingStepHash || it.id.split(':').at(-1) : it.id;
        const key = agyKey(it.cid || '', token);
        seen.add(key);
        // An approval summary can contain an entire shell command. Keep
        // the action type, never store a command line or its arguments.
        const safe = ['lock', 'approval'].includes(it.kind)
          ? { ...it, summary: it.meta?.toolName || (it.kind === 'lock' ? '权限确认' : '操作审批') }
          : it;
        if (put(key, 'agy', safe, 'open')) changed = true;
      }
      const rows = db.prepare("SELECT key FROM history WHERE engine='agy' AND state='open' AND (?='' OR project=?)").all(project, project);
      return closeMissing(rows, seen) || changed;
    });
  }
  function agyConversations(conversations) {
    if (!Array.isArray(conversations)) return;
    const valid = conversations.filter((c) => c?.id && Array.isArray(c.waitingSteps));
    if (!valid.length) return;
    record('agy', () => {
      let changed = false;
      const getOpen = db.prepare("SELECT key FROM history WHERE engine='agy' AND state='open' AND cid=? AND kind IN ('question','approval','lock')");
      for (const c of valid) {
        const seen = new Set();
        for (const step of c.waitingSteps) {
          if (!step?.waitingStepHash) continue;
          const key = agyKey(c.id, step.waitingStepHash);
          seen.add(key);
          const question = step.interactionCase === 'askQuestion' || step.questions?.length;
          if (question && Array.isArray(step.questions) && !isPrivate(step)) {
            if (optionLabels.size >= 200) optionLabels.delete(optionLabels.keys().next().value);
            optionLabels.set(key, step.questions.slice(0, 12).map((q) => new Map(
              (Array.isArray(q.options) ? q.options : []).slice(0, 50).map((o) => [String(o.id), clean(o.text, 160)])
            )));
          }
          const summary = question ? step.questions?.map((q) => q.question || q.text || q.prompt).join(' · ') : step.toolName;
          if (put(key, 'agy', { cid: c.id, title: c.title, questions: step.questions, kind: question ? 'question' : 'approval', summary }, 'open')) changed = true;
        }
        if (closeMissing(getOpen.all(c.id), seen)) changed = true;
      }
      return changed;
    });
  }
  function agyAnswer(params) {
    record('agy', () => {
      const key = agyKey(params.cascadeId, params.waitingStepHash);
      const old = db.prepare('SELECT * FROM history WHERE key=?').get(key);
      const item = old || { cid: params.cascadeId, kind: params.decision.endsWith('question') ? 'question' : 'approval' };
      const choices = optionLabels.get(key);
      optionLabels.delete(key);
      const answers = params.answers?.map((a, i) => ({
        ...a, selectedOptionIds: a.selectedOptionIds?.map((id) => choices?.[i]?.get(String(id)) || id),
      }));
      return put(key, 'agy', item, 'answered', inboxOutcome(item, { ...params, answers }));
    });
  }
  function page(engine, { projectId = '', before = null } = {}) {
    const base = " FROM history WHERE engine=? AND state!='open' AND stamp>=? AND (?='' OR project=?)";
    const args = [engine, now() - TTL, projectId, projectId];
    const total = db.prepare('SELECT count(*) AS n' + base).get(...args).n;
    const cursor = before ? ' AND (stamp,key)<(?,?)' : '';
    const rows = db.prepare('SELECT key AS id,cid,kind,title,summary,state,outcome,stamp AS handledAt' + base + cursor +
      ' ORDER BY stamp DESC,key DESC LIMIT ?').all(...args, ...(before ? [before.handledAt, before.id] : []), PAGE + 1);
    const more = rows.length > PAGE;
    if (more) rows.pop();
    const last = rows.at(-1);
    return { items: rows, total, next: more ? { handledAt: last.handledAt, id: last.id } : null };
  }
  function clear(engine, projectId = '') {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("DELETE FROM history WHERE engine=? AND state!='open' AND (?='' OR project=?)").run(engine, projectId, projectId);
      // Exclude the gateway's five-minute in-memory replay after clearing.
      if (engine === 'codex') db.prepare('INSERT OR REPLACE INTO cleared VALUES (?,?)').run(engine, now());
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  function close() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    optionLabels.clear();
  }
  return {
    agySnapshot, agyConversations, agyAnswer, codex, close,
    page: (engine, opts) => use(() => page(engine, opts)),
    clear(engine, projectId) {
      use(() => clear(engine, projectId));
      onChanged?.(engine);
    },
  };
}
