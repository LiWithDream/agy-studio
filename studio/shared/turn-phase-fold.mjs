/**
 * L0 Isomorphic Turn Phase Partitioner & `update_steps` Milestone Extractor.
 * Zero `node:*` imports and zero DOM access (enforced by Laws 1-5).
 *
 * Implements 3-tier adaptive phase auto-fold:
 * 1. `orchestrator`: Dynamic focus on `enter_plan_mode` / `exit_plan_mode` boundaries.
 * 2. `steps`: Dynamic focus on single-model `update_steps` major stage transitions.
 * 3. `monolith`: Single-block process fold for completed single-model turns with
 *    multi-block or intermediate-prose clutter preceding an independent final report.
 */

const UPDATE_STEPS_RE = /^(?:.*:)?update_?steps$/i;

function safeParseJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function trimStr(val) {
  return typeof val === 'string' ? val.trim() : '';
}

function normalizeStepItems(rawSteps) {
  let arr = rawSteps;
  if (typeof arr === 'string') arr = safeParseJson(arr);
  if (!Array.isArray(arr) || arr.length === 0) return [];
  const items = [];
  for (let i = 0; i < arr.length && items.length < 24; i += 1) {
    const it = arr[i];
    if (!it || typeof it !== 'object') continue;
    const title = trimStr(it.title || it.Title || it.description || it.text).slice(0, 160);
    if (!title) continue;
    const status = trimStr(String(it.status || it.Status || 'pending')).toLowerCase().slice(0, 24) || 'pending';
    items.push({ title, status });
  }
  return items;
}

function collectUpdateStepsPayloadsFromStep(step) {
  const out = [];
  if (!step || typeof step !== 'object') return out;

  const directName = trimStr(
    step?.metadata?.toolCall?.name || step?.step?.value?.toolName || step?.toolCall?.name || ''
  );
  if (UPDATE_STEPS_RE.test(directName)) {
    const rawArgs = step?.step?.value?.args;
    let stepsArr = rawArgs?.steps ?? rawArgs?.Steps;
    if (!stepsArr) {
      const parsed = safeParseJson(step?.metadata?.toolCall?.argumentsJson || step?.toolCall?.argumentsJson);
      stepsArr = parsed?.steps ?? parsed?.Steps;
    }
    const items = normalizeStepItems(stepsArr);
    if (items.length) out.push(items);
  }

  const tcLists = [step?.step?.value?.toolCalls, step?.plannerResponse?.toolCalls];
  for (let l = 0; l < tcLists.length; l += 1) {
    const tcs = tcLists[l];
    if (!Array.isArray(tcs)) continue;
    for (let j = 0; j < tcs.length; j += 1) {
      const tc = tcs[j];
      const name = trimStr(tc?.name || '');
      if (!UPDATE_STEPS_RE.test(name)) continue;
      const parsed = typeof tc?.args === 'string' ? safeParseJson(tc.args) : tc?.args;
      const items = normalizeStepItems(parsed?.steps ?? parsed?.Steps);
      if (items.length) out.push(items);
    }
  }
  return out;
}

/**
 * Extracts major `update_steps` stage transitions from a Fiber steps array.
 * Consecutive calls with the same active `in_progress` title are deduplicated.
 */
export function extractUpdateStepsMilestones(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const milestones = [];
  let lastTitle = '';
  let lastAllDone = false;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const stepIndex = Number.isInteger(step?.stepIndex) ? step.stepIndex : i;
    const payloads = collectUpdateStepsPayloadsFromStep(step);
    for (let p = 0; p < payloads.length; p += 1) {
      const items = payloads[p];
      const total = items.length;
      const doneCount = items.filter((x) => x.status === 'done' || x.status === 'skipped').length;
      const failedCount = items.filter((x) => x.status === 'failed').length;
      const allDone = doneCount === total && failedCount === 0;
      const activeIdx = items.findIndex((x) => x.status === 'in_progress');
      const fallbackIdx = activeIdx >= 0 ? activeIdx : items.findIndex((x) => x.status === 'failed');

      if (activeIdx >= 0 || fallbackIdx >= 0) {
        const idx = activeIdx >= 0 ? activeIdx : fallbackIdx;
        const active = items[idx];
        if (active.title === lastTitle && !lastAllDone) continue;
        lastTitle = active.title;
        lastAllDone = false;
        milestones.push({
          key: `us:${stepIndex}:${idx + 1}:${active.title}`,
          title: active.title,
          stepNum: idx + 1,
          total,
          status: active.status,
          allDone: false,
          stepIndex,
        });
      } else if (allDone && !lastAllDone) {
        lastAllDone = true;
        milestones.push({
          key: `us:${stepIndex}:done:${total}`,
          title: '',
          stepNum: total,
          total,
          status: 'done',
          allDone: true,
          stepIndex,
        });
      }
    }
  }
  return milestones;
}

function hasProtectedMember(descriptors, indices) {
  for (let i = 0; i < indices.length; i += 1) {
    const d = descriptors[indices[i]];
    if (d && (d.hasPendingUi || d.isRunning)) return true;
  }
  return false;
}

function applyDynamicFocusCollapse(phases, descriptors, { isTurnActive, hasFinalReport }) {
  let lastExpandableIdx = -1;
  for (let i = phases.length - 1; i >= 0; i -= 1) {
    if (phases[i].memberIndices.length > 0) {
      lastExpandableIdx = i;
      break;
    }
  }
  for (let i = 0; i < phases.length; i += 1) {
    const p = phases[i];
    if (p.memberIndices.length === 0) {
      p.defaultCollapsed = true;
      continue;
    }
    if (hasProtectedMember(descriptors, p.memberIndices)) {
      p.defaultCollapsed = false;
      continue;
    }
    if (isTurnActive) {
      p.defaultCollapsed = i < lastExpandableIdx;
    } else {
      p.defaultCollapsed = hasFinalReport ? true : i < lastExpandableIdx;
    }
  }
}

function pickFirstNonEmpty(descriptors, indices, field) {
  for (let i = 0; i < indices.length; i += 1) {
    const val = trimStr(descriptors[indices[i]]?.[field]);
    if (val) return val;
  }
  return '';
}

/**
 * Partitions native `turnBody` children descriptors into adaptive collapsible phases.
 * Pure data function — safe for unit testing without DOM.
 */
export function partitionTurnSegments(descriptors, { isTurnActive = false } = {}) {
  if (!Array.isArray(descriptors) || descriptors.length === 0) {
    return { mode: 'none', phases: [], finalIndices: [], hasFinalReport: false };
  }

  // 1. Identify independent trailing Final Report prose (only when turn is no longer active)
  const finalIndices = [];
  if (!isTurnActive) {
    for (let i = descriptors.length - 1; i >= 0; i -= 1) {
      const d = descriptors[i];
      if (!d) break;
      if (
        d.kind === 'prose' &&
        !d.hasWorked &&
        !(d.planEvents && d.planEvents.length > 0) &&
        !(d.stepMilestones && d.stepMilestones.length > 0) &&
        !d.hasPendingUi &&
        !d.isRunning
      ) {
        finalIndices.unshift(i);
      } else {
        break;
      }
    }
  }

  const hasFinalReport = finalIndices.length > 0;
  const processEnd = hasFinalReport ? finalIndices[0] - 1 : descriptors.length - 1;
  if (processEnd < 0) {
    return { mode: 'none', phases: [], finalIndices, hasFinalReport };
  }

  // 2. Mode 1: Orchestrator (enter_plan_mode / exit_plan_mode)
  const eventDescriptorIndices = [];
  for (let i = 0; i <= processEnd; i += 1) {
    if (descriptors[i]?.planEvents && descriptors[i].planEvents.length > 0) {
      eventDescriptorIndices.push(i);
    }
  }
  if (eventDescriptorIndices.length > 0) {
    const phases = [];
    const firstEvIdx = eventDescriptorIndices[0];
    const initMembers = [];
    for (let k = 0; k <= firstEvIdx; k += 1) initMembers.push(k);
    phases.push({
      phaseKind: 'initial_plan',
      key: 'orch:init:0',
      mountBeforeIndex: 0,
      mountAfterIndex: -1,
      memberIndices: initMembers,
      event: null,
      summaryHint: pickFirstNonEmpty(descriptors, initMembers, 'summaryHint'),
      durationText: pickFirstNonEmpty(descriptors, initMembers, 'durationText'),
      defaultCollapsed: false,
    });

    for (let eIdx = 0; eIdx < eventDescriptorIndices.length; eIdx += 1) {
      const descIdx = eventDescriptorIndices[eIdx];
      const nextEvDescIdx = eIdx + 1 < eventDescriptorIndices.length ? eventDescriptorIndices[eIdx + 1] : processEnd;
      const evs = descriptors[descIdx].planEvents;
      for (let j = 0; j < evs.length; j += 1) {
        const ev = evs[j];
        const isLastInDesc = j === evs.length - 1;
        const members = [];
        if (isLastInDesc) {
          for (let k = descIdx + 1; k <= nextEvDescIdx; k += 1) members.push(k);
        }
        phases.push({
          phaseKind: ev.kind === 'enter' ? 'enter' : 'exit',
          key: `orch:${ev.key}`,
          mountBeforeIndex: -1,
          mountAfterIndex: descIdx,
          memberIndices: members,
          event: ev,
          summaryHint: ev.summaryTitle || '',
          durationText: pickFirstNonEmpty(descriptors, members, 'durationText'),
          defaultCollapsed: false,
        });
      }
    }

    applyDynamicFocusCollapse(phases, descriptors, { isTurnActive, hasFinalReport });
    return { mode: 'orchestrator', phases, finalIndices, hasFinalReport };
  }

  // 3. Mode 2: Single-model with `update_steps` big stages
  let hasActiveStepMilestone = false;
  let sawAllDoneMilestone = false;
  for (let i = 0; i <= processEnd; i += 1) {
    const ms = descriptors[i]?.stepMilestones;
    if (!ms || ms.length === 0) continue;
    for (let j = 0; j < ms.length; j += 1) {
      if (ms[j].allDone) sawAllDoneMilestone = true;
      else if (ms[j].title) hasActiveStepMilestone = true;
    }
  }
  if (hasActiveStepMilestone) {
    const phases = [];
    let currentTitle = '';
    let stepSeq = 0;

    for (let i = 0; i <= processEnd; i += 1) {
      const ms = descriptors[i]?.stepMilestones || [];
      let chosen = null;
      for (let j = ms.length - 1; j >= 0; j -= 1) {
        if (!ms[j].allDone && ms[j].title) {
          chosen = ms[j];
          break;
        }
      }
      if (chosen && chosen.title !== currentTitle) {
        currentTitle = chosen.title;
        stepSeq += 1;
        phases.push({
          phaseKind: 'step',
          key: `step:${stepSeq}:${chosen.title}`,
          title: chosen.title,
          stepNum: chosen.stepNum,
          total: chosen.total,
          completed: false,
          mountBeforeIndex: i,
          mountAfterIndex: -1,
          memberIndices: [i],
          durationText: trimStr(descriptors[i]?.durationText),
          defaultCollapsed: false,
        });
      } else if (phases.length > 0) {
        phases[phases.length - 1].memberIndices.push(i);
        if (!phases[phases.length - 1].durationText && descriptors[i]?.durationText) {
          phases[phases.length - 1].durationText = trimStr(descriptors[i].durationText);
        }
      } else {
        phases.push({
          phaseKind: 'step_prep',
          key: 'step:prep:0',
          title: '',
          stepNum: 0,
          total: 0,
          completed: true,
          mountBeforeIndex: 0,
          mountAfterIndex: -1,
          memberIndices: [i],
          durationText: trimStr(descriptors[i]?.durationText),
          defaultCollapsed: false,
        });
      }
    }

    for (let i = 0; i < phases.length; i += 1) {
      if (phases[i].phaseKind === 'step') {
        phases[i].completed = i < phases.length - 1 || (!isTurnActive && (hasFinalReport || sawAllDoneMilestone));
      }
    }

    applyDynamicFocusCollapse(phases, descriptors, { isTurnActive, hasFinalReport });
    return { mode: 'steps', phases, finalIndices, hasFinalReport };
  }

  // 4. Mode 3: Single-model monolith process fold (only when completed with independent final report)
  if (!isTurnActive && hasFinalReport) {
    const processDescriptors = descriptors.slice(0, processEnd + 1);
    const toolBlocks = processDescriptors.filter((d) => d?.hasWorked || d?.kind === 'worked').length;
    const proseBlocks = processDescriptors.filter((d) => d?.hasProse || d?.kind === 'prose').length;
    const needsMonolith = processDescriptors.length >= 2 || proseBlocks > 0;
    if (needsMonolith && (toolBlocks > 0 || proseBlocks > 0)) {
      const members = [];
      for (let i = 0; i <= processEnd; i += 1) members.push(i);
      const phases = [
        {
          phaseKind: 'monolith',
          key: 'monolith:0',
          mountBeforeIndex: 0,
          mountAfterIndex: -1,
          memberIndices: members,
          toolBlocks,
          proseBlocks,
          durationText: pickFirstNonEmpty(descriptors, members, 'durationText'),
          defaultCollapsed: !hasProtectedMember(descriptors, members),
        },
      ];
      return { mode: 'monolith', phases, finalIndices, hasFinalReport };
    }
  }

  return { mode: 'none', phases: [], finalIndices, hasFinalReport };
}
