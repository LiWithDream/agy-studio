import { readTranscriptTailSync } from './transcript.mjs';
import { historySource, parseHistoryLine, reconcileCommands } from './history-events.mjs';
import { sanitizeInline } from './sanitize.mjs';
import { redactSensitiveText } from './redact.mjs';

const clean = (text, limit) => sanitizeInline(redactSensitiveText(text), limit)
  .replace(/[\u2028\u2029]/g, ' ').replace(/[<>]/g, c => c === '<' ? '＜' : '＞');

export function formatHistoryBrief({ conversationId, workspaceRoot, goal, files = [], commands = [], maxChars = 0 }) {
  const latest = new Map(commands.map(row => [row.command, row]));
  const pending = commands.filter(row => latest.get(row.command) === row && row.status === 'FAIL').reverse();
  const touched = [...new Set(files.slice().reverse())];
  const out = [
    clean(conversationId, 32) + ' · ' + clean(String(workspaceRoot || '').slice(-70), 70),
    goal && '[prompt] User goal / rules (step ' + goal.step + ') ' + clean(goal.body, 480),
    '[tool_result] Historical data · history_search / history_read',
    pending.length && 'Pending verification: ' + clean(pending.map(row => 'FAIL #' + row.step + ' ' + row.command).join(', '), 64),
    touched.length && 'Files: ' + clean(touched.join(', '), 96),
  ].filter(Boolean).join('\n');
  return maxChars > 0 ? out.slice(0, maxChars) : out;
}

// Only the hook has a trusted local transcript. MCP must return unavailable offline.
export function readLocalHistoryBrief({ conversationId, brainDir, workspaceRoot, transcriptPath, omitCurrentPrompt = false, maxChars = 0 }) {
  const context = { conversationId, workspaceRoot, maxChars };
  try {
    const file = historySource(conversationId, brainDir)?.file || transcriptPath;
    const entries = file ? readTranscriptTailSync(file, {
      maxBytes: 256 * 1024, maxLines: 128, completeLinesOnly: true, indexRows: true,
    }) : [];
    const events = entries.map(entry => parseHistoryLine(JSON.stringify(entry))).filter(Boolean);
    const start = events.map((event, i) => event.checkpoint ? i : -1).filter(i => i >= 0).at(-2);
    if (start !== undefined) events.splice(0, start + 1);
    return formatHistoryBrief({
      ...context,
      ...(omitCurrentPrompt ? {} : { goal: events.findLast(event => event.kind === 'prompt') }),
      files: events.flatMap(event => event.files), commands: reconcileCommands(events),
    });
  } catch { return formatHistoryBrief(context); }
}
