/**
 * Internalized agy-capsule model picker module (Shadow DOM isolated, zero sidecar).
 * Harmonizes the footer model+effort trigger into a cohesive model-tinted capsule
 * matching the Context and Speed pills in both Light and Dark modes.
 */
import {
  markOwn, setAttr, setLeafText, setStyle, appendNode, bindEvent, dropAttr, elementById, findAll, findOne, nearest,
  newElement, pageElement, pageElements, readAttr, rectOf, writeAttr, ATTR_AGY_DOCK_TIER, ATTR_AGY_HAS_ROW2,
  ATTR_AGY_MODEL_WRAP, ATTR_AGY_PICKER_HOST, ATTR_AG_I18N_IGNORE, ATTR_AG_UX_LANG, ATTR_ARIA_DISABLED, ATTR_ARIA_HIDDEN,
  ATTR_ARIA_LABEL, ATTR_DECK_MODEL_BUBBLE, ATTR_DOCK_TIER, ATTR_NO_DRAG, SEL_AGENT_INPUT_BOX,
  SEL_AGY_COMPOSER_FOOTER, SEL_BUTTON_MODEL_SELECTOR_TRIGGER, SEL_CONVERSATION_VIEW,
  SEL_SIDE_PANEL_COMPOSER_SUBAGENT_TAB_COMPOSER, SEL_SIDE_QUESTION_TAB_CONTENT_VOICE_DOCK_COMPOSER,
  UI_AGY_CAPSULE_PICKER_HOST,
} from '../core/dom.mjs';
import { getActiveRouteCid, isZhUi, asText, isCallable, isString, trimText } from '../core/env.mjs';
import { isRemoteCascadeId } from '../../studio/shared/context-limit.mjs';

const SEL_BUTTON_AG_PD_MODEL_TRIGGER_TRUE = 'button[data-ag-pd-model-trigger="true"]';
const SEL_BUTTON_DECK_MODEL_BUBBLE = 'button[data-deck-model-bubble]';

export function buildPickerShadowCss({ effortBarCss, agentEntryCss }) {
  return `
#deck-metrics-strip, #deck-metrics-strip * { box-sizing: border-box; }
#deck-metrics-strip {
  display: inline-flex; align-items: center; flex: 0 1 auto; order: var(--agy-model-order, 0);
  min-width: 0; max-width: 100%; gap: 0; margin: 0; font-size: 12.5px; font-weight: 400;
  line-height: normal; color: var(--secondary-foreground, var(--foreground, #3f3f46));
  user-select: none; position: relative; -webkit-font-smoothing: antialiased;
}
#deck-metrics-strip .dk-pill {
  font: inherit; color: inherit; display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 5px; border-radius: 6px; cursor: default; position: relative; background: transparent;
  border: none; white-space: nowrap;
  transition: background 0.14s ease, box-shadow 0.14s ease, color 0.14s ease;
}
#deck-metrics-strip button.dk-pill[data-el="modelPicker"],
.dk-model-options,
.dk-model-sub,
.dk-model-tiers,
.dk-model-tip {
  font-family: var(--font-sans, "Google Sans Flex", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif);
  font-size: 12.5px; font-weight: 400; line-height: 16px; letter-spacing: 0;
  -webkit-font-smoothing: antialiased;
}

#deck-metrics-strip button.dk-pill[data-el="modelPicker"] {
  --agy-model-accent: #7c5ce6; display: inline-flex; align-items: center; gap: 5px; height: 26px;
  min-width: 0; max-width: min(20em, 100%); padding: 0 6.5px 0 7.5px; margin-right: 0;
  border-radius: 7px; cursor: pointer; white-space: nowrap; font-size: 12px;
  color: var(--foreground, #1C1C1A);
  background: color-mix(in srgb, var(--agy-pm-accent, var(--agy-model-accent, #7c5ce6)) 7%, var(--agy-pill-bg, rgba(128, 128, 128, 0.06)));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--agy-pm-accent, var(--agy-model-accent, #7c5ce6)) 20%, var(--agy-pill-border, rgba(128, 128, 128, 0.12)));
  transition: background-color 140ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 140ms cubic-bezier(0.22, 1, 0.36, 1), color 140ms ease, transform 110ms cubic-bezier(0.22, 1, 0.36, 1);
}
#deck-metrics-strip button.dk-pill[data-el="modelPicker"]:active { transform: scale(0.97); }
#deck-metrics-strip button.dk-pill[data-el="modelPicker"]:hover,
#deck-metrics-strip button.dk-pill[data-el="modelPicker"]:focus-visible {
  background: color-mix(in srgb, var(--agy-pm-accent, var(--agy-model-accent, #7c5ce6)) 13%, var(--agy-pill-bg-hover, rgba(128, 128, 128, 0.11)));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--agy-pm-accent, var(--agy-model-accent, #7c5ce6)) 34%, var(--agy-pill-border-hover, rgba(128, 128, 128, 0.2)));
  color: var(--foreground, #141413); outline: none;
}
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .agy-mp-dot {
  width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0;
  background-color: var(--agy-pm-accent, var(--agy-model-accent, #7c5ce6));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--agy-pm-accent, var(--agy-model-accent, #7c5ce6)) 18%, transparent);
  transition: background-color 180ms ease, box-shadow 180ms ease, transform 140ms ease;
}
#deck-metrics-strip button.dk-pill[data-el="modelPicker"]:hover .agy-mp-dot { transform: scale(1.1); }
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .dk-mp-text {
  display: inline-flex; align-items: center; min-width: 0; overflow: hidden; white-space: nowrap;
}
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .dk-mp-name,
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .agy-mp-short {
  color: inherit; font-weight: 450; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .agy-mp-short { display: none; }
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .dk-mp-effort,
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .agy-mp-effort-short {
  display: inline-block; vertical-align: middle; min-width: 0; max-width: 11.5em; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; flex-shrink: 1; height: 17px; padding: 0 5.5px;
  margin-left: 5px; border-radius: 5px;
  background: color-mix(in srgb, var(--agy-pm-accent, var(--agy-model-accent, #7c5ce6)) 14%, transparent);
  color: color-mix(in srgb, var(--agy-pm-accent, var(--agy-model-accent, #7c5ce6)) 72%, var(--foreground, #1C1C1A)); opacity: 1;
  font-size: 11px; font-weight: 500; line-height: 17px; letter-spacing: 0.01em;
}
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .agy-mp-effort-short { display: none; }
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .dk-mp-effort:empty,
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .agy-mp-effort-short:empty { display: none; }
#deck-metrics-strip button.dk-pill[data-el="modelPicker"][data-locked="1"]{cursor:default;opacity:.78;transform:none}
#deck-metrics-strip button.dk-pill[data-el="modelPicker"][data-locked="1"] .dk-mp-down{display:none}
#deck-metrics-strip button.dk-pill[data-el="modelPicker"] .dk-mp-down {
  width: 12.5px; height: 12.5px; flex-shrink: 0; display: block;
  color: var(--muted-foreground, #787774); opacity: 0.85; margin-left: -1px;
}

#deck-metrics-strip button.dk-pill[data-el="modelPicker"][data-is-orch="1"] .dk-mp-effort { display: none; }
#deck-metrics-strip button.dk-pill[data-el="modelPicker"][data-is-orch="1"] .agy-mp-effort-short { display: inline-block; }
#deck-metrics-strip[data-dock-tier="compact"] button.dk-pill[data-el="modelPicker"] { max-width: min(16em, 100%); }
#deck-metrics-strip[data-dock-tier="compact"] button.dk-pill[data-el="modelPicker"] .dk-mp-name,
#deck-metrics-strip[data-dock-tier="compact"] button.dk-pill[data-el="modelPicker"] .dk-mp-effort { display: none; }
#deck-metrics-strip[data-dock-tier="compact"] button.dk-pill[data-el="modelPicker"] .agy-mp-short { display: inline; }
#deck-metrics-strip[data-dock-tier="compact"] button.dk-pill[data-el="modelPicker"] .agy-mp-effort-short {
  display: inline-block;
}

#deck-metrics-strip[data-dock-tier="tight"] button.dk-pill[data-el="modelPicker"] {
  padding: 0 5.5px 0 6.5px; gap: 4.5px; max-width: min(11.5em, 100%);
}
#deck-metrics-strip[data-dock-tier="icon"] button.dk-pill[data-el="modelPicker"] {
  padding: 0 6.5px; gap: 4.5px; max-width: min(8.5em, 100%);
}
#deck-metrics-strip[data-dock-tier="tight"] button.dk-pill[data-el="modelPicker"] .dk-mp-name,
#deck-metrics-strip[data-dock-tier="icon"] button.dk-pill[data-el="modelPicker"] .dk-mp-name,
#deck-metrics-strip[data-dock-tier="tight"] button.dk-pill[data-el="modelPicker"] .dk-mp-effort,
#deck-metrics-strip[data-dock-tier="icon"] button.dk-pill[data-el="modelPicker"] .dk-mp-effort { display: none; }
#deck-metrics-strip[data-dock-tier="tight"] button.dk-pill[data-el="modelPicker"] .agy-mp-effort-short,
#deck-metrics-strip[data-dock-tier="icon"] button.dk-pill[data-el="modelPicker"] .agy-mp-effort-short { display: inline-block; }
#deck-metrics-strip[data-dock-tier="tight"] button.dk-pill[data-el="modelPicker"] .agy-mp-effort-short { max-width: 8.5em; }
#deck-metrics-strip[data-dock-tier="icon"] button.dk-pill[data-el="modelPicker"] .agy-mp-effort-short { max-width: 6.2em; }
#deck-metrics-strip[data-dock-tier="tight"] button.dk-pill[data-el="modelPicker"][data-has-effort="1"] .agy-mp-short,
#deck-metrics-strip[data-dock-tier="icon"] button.dk-pill[data-el="modelPicker"][data-has-effort="1"] .agy-mp-short {
  display: none;
}
#deck-metrics-strip[data-dock-tier="tight"] button.dk-pill[data-el="modelPicker"][data-has-effort="1"] .dk-mp-effort,
#deck-metrics-strip[data-dock-tier="icon"] button.dk-pill[data-el="modelPicker"][data-has-effort="1"] .dk-mp-effort,
#deck-metrics-strip[data-dock-tier="tight"] button.dk-pill[data-el="modelPicker"][data-has-effort="1"] .agy-mp-effort-short,
#deck-metrics-strip[data-dock-tier="icon"] button.dk-pill[data-el="modelPicker"][data-has-effort="1"] .agy-mp-effort-short {
  margin-left: 0;
}
#deck-metrics-strip[data-dock-tier="tight"] button.dk-pill[data-el="modelPicker"][data-has-effort="0"] .agy-mp-short,
#deck-metrics-strip[data-dock-tier="icon"] button.dk-pill[data-el="modelPicker"][data-has-effort="0"] .agy-mp-short {
  display: inline; max-width: 5.5em;
}
#deck-metrics-strip[data-dock-tier="icon"] button.dk-pill[data-el="modelPicker"] .dk-mp-down { display: none; }

/* Merged active Orchestrator / Plan-Mode phase indicator (auto-hidden when idle) */
@keyframes agyMpPhasePulse {
  0%, 100% { opacity: 0.45; transform: scale(0.9); }
  50% { opacity: 1; transform: scale(1.12); }
}
.dk-pill[data-pm-phase="planning"] { --agy-pm-accent: #5B47D6; }
.dk-pill[data-pm-phase="executing"] { --agy-pm-accent: #0F766E; }
:host-context(:is(html[data-ag-theme-mode="dark"], html.dark, body.dark)) .dk-pill[data-pm-phase="planning"] { --agy-pm-accent: #A78BFA; }
:host-context(:is(html[data-ag-theme-mode="dark"], html.dark, body.dark)) .dk-pill[data-pm-phase="executing"] { --agy-pm-accent: #34D399; }
.dk-pill[data-pm-running="1"] .agy-mp-dot { animation: agyMpPhasePulse 1.3s ease-in-out infinite; }
:host-context(html:is([data-agy-motion="off"], [data-agy-perf="lite"])) .dk-pill[data-pm-running="1"] .agy-mp-dot { animation: none; }
@media (prefers-reduced-motion: reduce) {
  .dk-pill[data-pm-running="1"] .agy-mp-dot { animation: none; }
}
.dk-pill .agy-mp-phase {
  display: none; align-items: center; gap: 3.5px; flex-shrink: 0;
  font-weight: 600; color: var(--agy-pm-accent, var(--agy-model-accent, #7c5ce6)); white-space: nowrap;
}
.dk-pill .agy-mp-phase-svg { display: block; flex-shrink: 0; }
#deck-metrics-strip[data-dock-tier] button.dk-pill[data-el="modelPicker"][data-pm-phase][data-is-orch="1"] :is(.dk-mp-name, .agy-mp-short) { display: none; }
.dk-pill[data-pm-phase][data-is-orch="1"] .agy-mp-phase { display: inline-flex; order: 0; }
.dk-pill[data-pm-phase][data-is-orch="0"] .agy-mp-phase {
  display: inline-flex; order: 3; margin-left: 5px; height: 17px; padding: 0 5px; border-radius: 5px;
  background: color-mix(in srgb, var(--agy-pm-accent, #5B47D6) 15%, transparent);
  font-size: 11px; line-height: 17px;
}
.dk-pill[data-pm-phase][data-pm-has-plan="1"] .agy-mp-phase { cursor: pointer; }
.dk-pill[data-pm-phase][data-pm-has-plan="1"] .agy-mp-phase:hover .agy-mp-phase-lbl {
  text-decoration: underline; text-underline-offset: 2px;
}
#deck-metrics-strip .dk-pill[data-pm-phase][data-pm-has-plan="1"][data-locked="1"] { cursor: pointer; opacity: 0.95; }
#deck-metrics-strip:is([data-dock-tier="tight"], [data-dock-tier="icon"]) .dk-pill[data-pm-phase][data-has-effort="1"] .agy-mp-phase-lbl { display: none; }
#deck-metrics-strip:is([data-dock-tier="tight"], [data-dock-tier="icon"]) .dk-pill[data-pm-phase][data-is-orch="1"][data-has-effort="1"] .agy-mp-effort-short { margin-left: 4px; }

/* Popover cards */
.dk-model-options,
.dk-model-sub,
.dk-model-tiers,
.dk-model-tip {
  position: fixed; inset: auto; margin: 0; padding: 6px; border-radius: 14px;
  border: 1px solid color-mix(in srgb, var(--foreground, #141413) 10%, transparent);
  background: var(--card, var(--background, rgb(255, 255, 255))); contain: layout style;
  box-shadow: 0 1px 0 color-mix(in srgb, var(--foreground, #fff) 8%, transparent) inset, 0 18px 40px -10px rgba(0, 0, 0, 0.20), 0 4px 12px -2px rgba(0, 0, 0, 0.10);
  color: var(--foreground, CanvasText);
}
@keyframes dkPopIn {
  from {
    opacity: 0;
    transform: translate3d(0, 4px, 0) scale(0.985);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0) scale(1);
  }
}
.dk-model-options:popover-open,
.dk-model-sub:popover-open,
.dk-model-tiers:popover-open { animation: dkPopIn 130ms cubic-bezier(0.22, 1, 0.36, 1) both; }
.dk-model-options {
  min-width: 172px; width: max-content; max-width: min(290px, calc(100vw - 12px)); overflow-y: auto;
  overflow-x: hidden; scrollbar-width: none;
}
.dk-model-options::-webkit-scrollbar { display: none; }
.dk-model-options:has(> .agy-effort) { min-width: min(228px, calc(100vw - 12px)); }
.dk-model-options > :is(.agy-effort, .dk-orch-slot, [role="status"]) { contain: inline-size; }
.dk-model-options > .agy-effort { margin: 6px 0 2px; }
@layer capsuleDefaults {
${effortBarCss}
${agentEntryCss}
}
.dk-model-list { display: flex; flex-direction: column; gap: 2px; }
.dk-model-row,
.dk-model-sub-item {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 5px 9px; min-height: 28px; border: 0; border-radius: 8px; background: transparent;
  color: var(--secondary-foreground, var(--foreground, CanvasText)); font-family: inherit;
  font-size: 13px; line-height: 18px; text-align: left; cursor: pointer; outline: none;
  transition: background 0.12s ease, color 0.12s ease, transform 0.1s cubic-bezier(0.22, 1, 0.36, 1);
}
.dk-model-row:not(.dk-model-disabled):active:not(:disabled),
.dk-model-sub-item:active:not(:disabled) { transform: scale(0.985); }
.dk-model-row.dk-model-disabled { opacity: 0.5; cursor: not-allowed; }
.dk-model-sub-item { font-size: 13px; line-height: 18.57px; }
.dk-model-row:not(.dk-model-disabled):hover:not(:disabled),
.dk-model-row:not(.dk-model-disabled):focus-visible:not(:disabled),
.dk-model-row[data-sub-open="true"],
.dk-model-sub-item[data-sub-open="true"],
.dk-model-sub-item:hover:not(:disabled),
.dk-model-sub-item:focus-visible:not(:disabled) {
  background: var(--secondary, rgba(128, 128, 128, 0.14)); color: var(--foreground, CanvasText);
}
.dk-model-row[aria-pressed="true"],
.dk-model-sub-item[aria-pressed="true"] { color: var(--foreground, CanvasText); }
.dk-model-options[data-effort-mode="true"] .dk-model-row[aria-pressed="true"] {
  background: var(--secondary, rgba(128, 128, 145, 0.14));
}
.dk-model-row:disabled,
.dk-model-sub-item:disabled { opacity: 0.55; cursor: progress; }
.dk-model-main { display: inline-flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
.dk-mp-dot { width: 5.5px; height: 5.5px; border-radius: 50%; flex-shrink: 0; opacity: 0.72; transition: opacity 0.12s ease, transform 0.12s ease; }
.dk-model-row:hover .dk-mp-dot,
.dk-model-row[aria-pressed="true"] .dk-mp-dot { opacity: 1; transform: scale(1.18); }
.dk-model-main .dk-mp-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dk-model-main .dk-mp-effort { flex-shrink: 0; color: inherit; opacity: 0.7; font-weight: 400; }
.dk-mp-tier { display: inline-grid; white-space: nowrap; }
.dk-mp-tier > span { grid-area: 1 / 1; }
.dk-mp-tier > [data-size-tier] { visibility: hidden; }
.dk-mp-tier > [data-size-tier]::before { content: attr(data-size-tier); }
.dk-model-options[data-effort-mode="true"] [data-size-tier] { font-weight: 600; }
.dk-model-main .dk-mp-orchestrator { flex-shrink: 0; }
.dk-model-main .dk-mp-planner { flex-shrink: 1; min-width: 0; }
.dk-mp-badge {
  display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; padding: 0 6px;
  border-radius: 999px; background: var(--secondary, rgba(128, 128, 128, 0.16)); color: inherit;
  opacity: 0.7; font-size: 12px; font-weight: 400; line-height: 16px;
}
.dk-mp-info { display: inline-flex; align-items: center; flex-shrink: 0; color: inherit; opacity: 0.75; }
.dk-mp-badge .dk-mp-info { opacity: 1; }
.dk-mp-info:hover { opacity: 1; }
.dk-mp-info-svg { width: 12px; height: 12px; display: block; }
.dk-mp-end { display: inline-flex; align-items: center; flex-shrink: 0; color: var(--muted-foreground, #8e8e93); }
.dk-model-row > .dk-mp-end { width: 14px; }
.dk-model-row[aria-pressed="true"] .dk-mp-end,
.dk-model-sub-item[aria-pressed="true"] .dk-mp-end { color: var(--foreground, CanvasText); }
.dk-mp-check { width: 14px; height: 14px; display: block; }
.dk-mp-chev { width: 14px; height: 14px; display: block; opacity: 0.7; }
.dk-model-sub, .dk-model-tiers {
  min-width: min(160px, calc(100vw - 12px)); flex-direction: column; gap: 1px;
  max-width: calc(100vw - 12px);
}
.dk-model-sub:has([data-planner]) { min-width: min(205px, calc(100vw - 12px)); }
.dk-model-sub:popover-open, .dk-model-tiers:popover-open { display: flex; }
.dk-model-tip {
  max-width: 220px; padding: 6px 10px; border-radius: 10px;
  color: var(--secondary-foreground, var(--foreground, CanvasText)); pointer-events: none;
  white-space: normal; overflow-wrap: break-word;
}
@keyframes dkStatusIn {
  from {
    opacity: 0;
    transform: translate3d(0, -2px, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}
.dk-model-options > [role="status"] {
  box-sizing: border-box; width: 100%; margin-top: 6px; padding: 5px 8px; border-radius: 8px;
  color: color-mix(in srgb, #dc2626 80%, var(--foreground, #991b1b));
  background: color-mix(in srgb, #ef4444 10%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, #ef4444 24%, transparent); font-size: 11.5px;
  font-weight: 500; line-height: 1.35; text-align: center; overflow-wrap: anywhere;
  animation: dkStatusIn 140ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
.dk-model-options > [role="status"]::before {
  content: ''; display: inline-block; width: 5.5px; height: 5.5px; margin-right: 6px;
  border-radius: 50%; vertical-align: 1px; background: #ef4444;
  box-shadow: 0 0 0 2px color-mix(in srgb, #ef4444 22%, transparent);
}
.dk-model-options > [role="status"][data-tone="muted"] {
  color: color-mix(in srgb, #d97706 78%, var(--foreground, #92400e));
  background: color-mix(in srgb, #f59e0b 13%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, #f59e0b 32%, transparent);
}
.dk-model-options > [role="status"][data-tone="muted"]::before {
  background: #f59e0b; box-shadow: 0 0 0 2px color-mix(in srgb, #f59e0b 24%, transparent);
}
.dk-model-options > [role="status"]:empty { display: none; }

/* Sleek 18px effort slider & refined Orchestrator proportions */
.dk-orch-slot { margin: 5px 0 2px; }
.dk-orch-slot[data-style="dock"] { margin: 6px 0 0; }
.dk-orch-slot:not([hidden]) + .agy-effort { margin-top: 0; }
.dk-orch-btn[data-style="dock"] { min-height: 30px; padding: 5px 10px; }
.dk-orch-btn .dk-orch-label { font-size: 12.5px; font-weight: 500; line-height: 1; }
.ces-ag-effort-row { padding: 8px 10px 9px; gap: 8px; }
.ces-ag-effort-head { align-items: center; line-height: 16px; }
.ces-ag-effort-title,
.ces-ag-effort-value { font-size: 12.5px; line-height: 16px; font-weight: 500; }
.ces-inline { padding-top: 0; }
.dk-orch-slot[data-style="dock"]:has(+ .agy-effort) .dk-orch-btn[data-style="dock"] {
  box-shadow: inset 1px 0 0 rgba(var(--orch-core-rgb, 139, 92, 246), 0.28),
  inset -1px 0 0 rgba(var(--orch-core-rgb, 139, 92, 246), 0.28),
  inset 0 1px 0 rgba(var(--orch-core-rgb, 139, 92, 246), 0.28),
  inset 0 -1px 0 rgba(var(--orch-core-rgb, 139, 92, 246), 0.14);
}
.dk-orch-slot[data-style="dock"]:not([hidden]) + .agy-effort .ces-ag-effort-row {
  padding: 9px 10px 10px; gap: 9px;
  box-shadow: inset 1px 0 0 rgba(var(--orch-core-rgb, 139, 92, 246), 0.28),
  inset -1px 0 0 rgba(var(--orch-core-rgb, 139, 92, 246), 0.28),
  inset 0 -1px 0 rgba(var(--orch-core-rgb, 139, 92, 246), 0.28),
  0 4px 12px -4px rgba(var(--orch-core-rgb, 139, 92, 246), 0.22);
}
.ces-track { height: 18px; }
.ces-fill,
.ces-energy,
.ces-stars,
.ces-root[data-theme='gemini'] .ces-claude-canvas,
.ces-inline[data-theme='gemini'] .ces-claude-canvas { border-radius: 9px 0 0 9px; }
.ces-knob {
  width: 18px; height: 18px; margin: -9px 0 0 -9px;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.32), 0 0 0 0.5px rgba(0, 0, 0, 0.08);
}
.ces-tick {
  width: 2.5px; height: 2.5px; margin: -1.25px 0 0 -1.25px;
  background: color-mix(in srgb, var(--foreground, #1C1C1A) 32%, transparent);
}
.ces-root[data-theme='claude'] .ces-track,
.ces-inline[data-theme='claude'] .ces-track { height: 18px; border-radius: 6px; }
.ces-root[data-theme='claude'] .ces-fill,
.ces-inline[data-theme='claude'] .ces-fill { border-radius: 6px 0 0 6px; }
.ces-root[data-theme='claude'] .ces-knob,
.ces-inline[data-theme='claude'] .ces-knob { width: 16px; height: 20px; margin: -10px 0 0 -8px; border-radius: 5px; }
.ces-knob-notch { height: 7px; }
@media (prefers-reduced-motion: reduce) {
  #deck-metrics-strip button.dk-pill[data-el="modelPicker"],
  .dk-model-row,
  .dk-model-sub-item {
    transition: none;
  }
  .dk-model-options:popover-open,
  .dk-model-sub:popover-open,
  .dk-model-tiers:popover-open,
  .dk-model-options > [role="status"] {
    animation: none;
  }
}
`;
}

export function shortenModelName(name, isZh = false) {
  const raw = trimText(name);
  if (!raw) return 'Model';
  if (/^orchestrator$/i.test(raw)) return isZh ? '路由' : 'Orch';
  const stripped = raw .replace(/^(?:Google\s+)?Gemini\s+(?:v?\d+(?:\.\d+)?\s+)?/i, '') .replace(/^Claude\s+(?:\d+(?:\.\d+)?\s+)?/i, '')
    .replace(/^OpenAI\s+/i, '')
    .trim();
  if (stripped && stripped.length >= 2 && stripped.length < raw.length) return stripped;
  return raw;
}

export function shortenEffortBadge(effortText) {
  const raw = trimText(effortText);
  if (!raw) return '';
  return raw .replace(/^(?:Google\s+)?Gemini\s+(?:v?\d+(?:\.\d+)?\s+)?/i, '') .replace(/^Claude\s+(?:v?\d+(?:\.\d+)?\s+)?/i, '')
    .replace(/(\b(?:Opus|Sonnet|Haiku))\s+v?\d+(?:\.\d+)?(?=\s|$)/i, '$1')
    .replace(/^OpenAI\s+/i, '')
    .replace(/\bExtra\s+High\b/i, 'XHigh')
    .replace(/\bMedium\b/i, 'Med')
    .replace(/\bMinimal\b/i, 'Min')
    .trim();
}

/**
 * Self-contained browser runtime factory serialized cleanly by studio/build.mjs.
 * Relies on vendored agy-capsule helpers already in scope inside the bundle.
 */
export function createCapsulePickerRuntime({
  kernel, prefs, studioPrefs, labelsByLang, shadowCss, syncModelPicker, effortEffects, motionThemes,
  shortenModelName, shortenEffortBadge,
}) {
  const HOST_ID = UI_AGY_CAPSULE_PICKER_HOST, HOST_ATTR = ATTR_AGY_PICKER_HOST;
  const MODEL_WRAP_ATTR = ATTR_AGY_MODEL_WRAP, NATIVE_STYLE_ID = 'agy-capsule-picker-native-layout';
  const EFFORT_STORAGE_KEY = 'agy-capsule.effort-bar.v1';
  const NATIVE_STYLE_CSS = [
    ':root .agy-composer-footer button[data-deck-model-bubble="hidden"],',
    '#antigravity\\.agentSidePanelInputBox button[data-deck-model-bubble="hidden"],',
    `.agy-composer-footer > div:first-child > [${MODEL_WRAP_ATTR}="1"],`,
    `#ag-claude-projects-view .ag-pd-composer-right > [${MODEL_WRAP_ATTR}="1"] {`,
    '  position: absolute; width: 0; min-width: 0; max-width: 0;',
    '  height: 0; overflow: hidden; padding: 0; margin: 0;', '  border: 0; opacity: 0; pointer-events: none;',
    '}',
    ':root [data-deck-agent-tag="on"] [data-testid="selected-agent-chip"] { display: none; }',
  ].join('\n');
  let disposed = false, seededPrefs = false, lastScheduleParent = null;
  const instances = new Map(); // footerLeft -> { hostEl, rootEl, stopObservingTrigger, modelWrap, ... }
  const activePrefs = () => (studioPrefs ? studioPrefs.get() : prefs);
  const offStudioPrefs = studioPrefs?.subscribe?.(() => {
    if (disposed) return;
    for (const inst of instances.values()) inst.dirty = true;
    if (isCallable(lastScheduleParent)) lastScheduleParent();
  });

  function isQuickVis(n) {
    return Boolean(n && n.isConnected && !n.hidden && n.style?.display !== 'none' && n.style?.visibility !== 'hidden' && n.offsetParent !== null);
  }

  function isFooterLeftVisible(el, curRoute = '') {
    if (!el || !el.isConnected || el.hidden || el.style?.display === 'none' || el.style?.visibility === 'hidden') return false;
    const p = el.parentElement;
    if (p && (p.hidden || p.style?.display === 'none' || p.style?.visibility === 'hidden')) return false;
    const row2 = readAttr(p, ATTR_AGY_HAS_ROW2) === 'true', inst = instances.get(el);
    if (inst?.hostEl?.isConnected && inst.visibleVerified && (!curRoute || inst.lastRoute === curRoute)) {
      if ((row2 ? p : el).offsetParent !== null || (!row2 && p?.offsetParent !== null)) return true;
      inst.visibleVerified = false;
      return false;
    }
    const box =
      row2 || (el.offsetParent === null && p && (p.offsetParent !== null || (typeof getComputedStyle === 'function' && getComputedStyle(el)?.display === 'contents')))
        ? p
        : el;
    if (!isQuickVis(box)) return false;
    const r = rectOf(box);
    const ok = !(Math.min(r.bottom, innerHeight) <= Math.max(r.top, 0) || Math.min(r.right, innerWidth) <= Math.max(r.left, 0));
    if (ok && inst) inst.visibleVerified = true;
    return ok;
  }

  function findEligibleFooterLefts(curRoute = '') {
    const excluded = SEL_SIDE_QUESTION_TAB_CONTENT_VOICE_DOCK_COMPOSER;
    const results = [];
    for (const el of pageElements('.agy-composer-footer > div:first-child')) {
      if (nearest(el, excluded)) continue;
      if (!findOne(el, SEL_BUTTON_MODEL_SELECTOR_TRIGGER)) continue;
      if (!isFooterLeftVisible(el, curRoute)) continue;
      const isSide = Boolean(nearest(el, SEL_SIDE_PANEL_COMPOSER_SUBAGENT_TAB_COMPOSER));
      const view = nearest(el, SEL_CONVERSATION_VIEW);
      if (!isSide && !view && !nearest(nearest(el, SEL_AGENT_INPUT_BOX), '[data-media-drop-scope]')) continue;
      results.push({ el, isSide, isProjectDetail: false });
    }
    const pdRight = pageElement('#ag-claude-projects-view[data-open="true"] .ag-pd-composer-right');
    if (pdRight && findOne(pdRight, SEL_BUTTON_AG_PD_MODEL_TRIGGER_TRUE) && isQuickVis(pdRight)) {
      results.push({ el: pdRight, isSide: false, isProjectDetail: true });
    }
    return results;
  }

  function ensureNativeStyle() {
    let style = elementById(NATIVE_STYLE_ID);
    if (!style) {
      style = newElement('style', { id: NATIVE_STYLE_ID });
      appendNode(document.head, style);
    }
    if (style.textContent !== NATIVE_STYLE_CSS) { style.textContent = NATIVE_STYLE_CSS; }
  }

  function teardownInstance(footerLeft) {
    const inst = instances.get(footerLeft);
    if (!inst) return;
    instances.delete(footerLeft);
    if (inst.stopObservingTrigger) { try { inst.stopObservingTrigger(); } catch {} }
    if (inst.rootEl && inst.rootEl._modelPicker) { try { inst.rootEl._modelPicker.dispose(); } catch {} }
    if (inst.hostEl) { try { inst.hostEl.remove(); } catch {} }
    if (inst.modelWrap && inst.modelWrap.removeAttribute) { try { dropAttr(inst.modelWrap, MODEL_WRAP_ATTR); } catch {} }
    if (footerLeft && footerLeft.isConnected) {
      findAll(footerLeft, SEL_BUTTON_DECK_MODEL_BUBBLE).forEach((b) => { dropAttr(b, ATTR_DECK_MODEL_BUBBLE); });
      findAll(footerLeft, `[${MODEL_WRAP_ATTR}]`).forEach((w) => { dropAttr(w, MODEL_WRAP_ATTR); });
    }
  }

  function teardownAll() {
    for (const footerLeft of Array.from(instances.keys())) { teardownInstance(footerLeft); }
    pageElements(`[${HOST_ATTR}="1"], #${HOST_ID}`).forEach((n) => { try { n.remove(); } catch {} });
    pageElements(SEL_BUTTON_DECK_MODEL_BUBBLE).forEach((b) => { dropAttr(b, ATTR_DECK_MODEL_BUBBLE); });
    pageElements(`[${MODEL_WRAP_ATTR}]`).forEach((w) => { dropAttr(w, MODEL_WRAP_ATTR); });
  }

  function ensureHostFor(footerLeft, isSide, isProjectDetail = false) {
    const trigger =
      findOne(footerLeft, SEL_BUTTON_MODEL_SELECTOR_TRIGGER) || findOne(footerLeft, SEL_BUTTON_AG_PD_MODEL_TRIGGER_TRUE);
    if (!trigger) return null;
    let modelWrap = trigger;
    while (modelWrap && modelWrap.parentElement && modelWrap.parentElement !== footerLeft) {
      modelWrap = modelWrap.parentElement;
    }
    if (!modelWrap || modelWrap.parentElement !== footerLeft) modelWrap = null;
    let inst = instances.get(footerLeft);
    if (!inst || !inst.hostEl || !inst.hostEl.isConnected) {
      const existing = findOne(footerLeft, `:scope > [${HOST_ATTR}="1"]`);
      let hostEl = existing;
      let rootEl = existing?.shadowRoot?.getElementById('deck-metrics-strip') || null;
      if (!hostEl) {
        hostEl = newElement('span');
        if (!isSide && !isProjectDetail && !elementById(HOST_ID)) hostEl.id = HOST_ID;
        markOwn(hostEl);
        setAttr(hostEl, HOST_ATTR, '1');
        if (isProjectDetail) setAttr(hostEl, 'data-agy-pd-picker-host', '1');
        setAttr(hostEl, ATTR_AG_I18N_IGNORE, '1');
        setAttr(hostEl, ATTR_NO_DRAG, '');
        hostEl.style.display = 'contents';
        const markDirty = () => { const cur = instances.get(hostEl.parentElement); if (cur) cur.dirty = true; };
        bindEvent(hostEl, 'pointerdown', markDirty, true);
        bindEvent(hostEl, 'focusin', markDirty, true);
        const shadow = hostEl.attachShadow({ mode: 'open' }), style = newElement('style');
        style.textContent = shadowCss;
        rootEl = newElement('div', { id: 'deck-metrics-strip' });
        shadow.append(style, rootEl);
      } else { markOwn(hostEl); }
      inst = {
        hostEl, rootEl, stopObservingTrigger: inst?.stopObservingTrigger || null, modelWrap: null, dirty: true,
        visibleVerified: true, lastTrigger: null, lastTriggerText: '', lastTriggerAttrSig: '', lastRoute: '',
        lastLang: '', lastPickerSyncTs: 0,
      };
      instances.set(footerLeft, inst);
    }

    if (modelWrap) {
      if (readAttr(modelWrap, MODEL_WRAP_ATTR) !== '1') { writeAttr(modelWrap, MODEL_WRAP_ATTR, '1'); }
      inst.modelWrap = modelWrap;
      if (inst.hostEl.parentElement !== footerLeft || inst.hostEl.nextElementSibling !== modelWrap) {
        modelWrap.insertAdjacentElement('beforebegin', inst.hostEl);
      }
    } else if (inst.hostEl.parentElement !== footerLeft) { appendNode(footerLeft, inst.hostEl); }
    return inst;
  }

  function decorateModelCapsule(root, footerLeft) {
    const btn = findOne(root, 'button.dk-pill[data-el="modelPicker"]');
    if (!btn) return;
    const footer = nearest(footerLeft, SEL_AGY_COMPOSER_FOOTER);
    const dockTier = readAttr(footer, ATTR_AGY_DOCK_TIER) || 'full';
    setAttr(root, ATTR_DOCK_TIER, dockTier);
    let dot = findOne(btn, '.agy-mp-dot');
    if (!dot) {
      dot = newElement('span', { className: 'agy-mp-dot', [ATTR_ARIA_HIDDEN]: 'true' });
      btn.insertBefore(dot, btn.firstChild);
    }
    const textWrap = findOne(btn, '.dk-mp-text');
    let nameEl = findOne(btn, '.dk-mp-name');
    const effortEl = findOne(btn, '.dk-mp-effort');
    if (textWrap && !nameEl && !effortEl) {
      const rawLabel = (textWrap.textContent || '').trim();
      nameEl = newElement('span', { className: 'dk-mp-name' });
      nameEl.textContent = rawLabel;
      textWrap.replaceChildren(nameEl);
    }
    let effortText = '';
    if (effortEl) { effortText = (effortEl.textContent || '').trim(); setLeafText(effortEl, effortText); }
    const setShortSpan = (anchor, cls, txt) => {
      let el = findOne(textWrap, `.${cls}`);
      if (anchor) {
        if (!el) { el = newElement('span', { className: cls, [ATTR_ARIA_HIDDEN]: 'true' }); anchor.insertAdjacentElement('afterend', el); }
        else setAttr(el, ATTR_ARIA_HIDDEN, 'true');
        setLeafText(el, txt);
      } else if (el) setLeafText(el, '');
    };
    const isZh = isZhUi(), modelName = (nameEl?.textContent || '').trim();
    const isOrch = /^(?:orchestrator(?:\b|\s*\()|编排器)/i.test(modelName), effortShort = shortenEffortBadge(effortText);
    if (textWrap) {
      setShortSpan(nameEl, 'agy-mp-short', shortenModelName(modelName, isZh));
      setShortSpan(effortEl, 'agy-mp-effort-short', effortShort);
    }
    setAttr(btn, 'data-is-orch', isOrch ? '1' : '0');
    setAttr(btn, 'data-has-effort', effortShort.length > 0 ? '1' : '0');
    const fullTitle = `${modelName}${effortText ? ` · ${effortText}` : ''}`.trim();
    if (fullTitle && btn.title !== fullTitle) btn.title = fullTitle;
    const { labels } = getActiveLabels();
    const caption = (isString(labels) ? labels : labels?.modelEffortPicker) || 'Enhanced model capsule';
    const cleanText = `${modelName}${effortText ? ` ${effortText}` : ''}`.trim();
    setAttr(btn, ATTR_ARIA_LABEL, cleanText ? `${caption}: ${cleanText}` : caption);
    let accent = '#7c5ce6';
    try { const c = motionThemes().dotColorFor(modelName); if (c) accent = c; } catch {}
    setStyle(btn, '--agy-model-accent', accent);
  }

  function seedEffortPrefsOnce() {
    if (seededPrefs) return;
    seededPrefs = true;
    try {
      const existing = typeof localStorage === 'object' && localStorage ? localStorage.getItem(EFFORT_STORAGE_KEY) : null;
      if (!existing) effortEffects().applySidecarPrefs(activePrefs(), window);
    } catch {}
  }

  function getActiveLabels() {
    const isZh = isZhUi();
    const labels = isZh ? labelsByLang['zh-CN'] : labelsByLang.en;
    const settingsLabels = labels;
    return { labels, settingsLabels };
  }

  function read(snapshot = null) {
    if (disposed) return null;
    const curPrefs = activePrefs();
    if (curPrefs && curPrefs.modelEffortPicker === false) {
      return { disabled: true, shouldTeardownAll: instances.size > 0 || Boolean(pageElement(SEL_BUTTON_DECK_MODEL_BUBBLE)), };
    }
    const curPath = snapshot ? snapshot.pathname : (typeof location !== 'undefined' ? asText(location.pathname) : '');
    const curCid = snapshot ? snapshot.cid : getActiveRouteCid();
    const curRoute = `${curPath}|${curCid}`, eligible = findEligibleFooterLefts(curRoute);
    const curLang = snapshot ? snapshot.langTag : (readAttr(document.documentElement, ATTR_AG_UX_LANG) || '');
    const now = snapshot ? snapshot.now : Date.now();
    return { disabled: false, eligible, curCid, curRoute, curLang, now, curPrefs, labelsPack: getActiveLabels() };
  }

  function write(snapshot = null, planArg = undefined, scheduleParent = lastScheduleParent) {
    if (disposed) return;
    if (isCallable(scheduleParent)) lastScheduleParent = scheduleParent;
    const plan = planArg !== undefined ? planArg : read(snapshot);
    if (!plan) return;
    if (plan.disabled) { if (plan.shouldTeardownAll) teardownAll(); return; }
    ensureNativeStyle();
    seedEffortPrefsOnce();
    const { eligible, curCid, curRoute, curLang, now, curPrefs, labelsPack } = plan;
    const { labels, settingsLabels } = labelsPack;
    const activeSet = new Set(eligible.map((item) => item.el));
    for (const prevFooter of Array.from(instances.keys())) { if (!activeSet.has(prevFooter)) teardownInstance(prevFooter); }
    for (const { el: footerLeft, isSide, isProjectDetail } of eligible) {
      const inst = ensureHostFor(footerLeft, isSide, isProjectDetail);
      if (!inst || !inst.rootEl) continue;
      const trigger =
        findOne(footerLeft, SEL_BUTTON_MODEL_SELECTOR_TRIGGER) || findOne(footerLeft, SEL_BUTTON_AG_PD_MODEL_TRIGGER_TRUE);
      const triggerText = trigger ? (trigger.textContent || '').trim() : '';
      const triggerAttrSig = trigger
        ? `${trigger.disabled ? '1' : '0'}|${readAttr(trigger, ATTR_ARIA_DISABLED) || ''}|${readAttr(trigger, ATTR_ARIA_LABEL) || ''}|${readAttr(trigger, 'title') || ''}`
        : '';
      let panelOpen = false;
      try { panelOpen = Boolean(inst.rootEl.querySelector?.('.dk-model-options')?.matches?.(':popover-open')); } catch {}
      const needsPickerSync =
        !inst.rootEl._modelPicker || inst.dirty || inst.lastTrigger !== trigger || inst.lastTriggerText !== triggerText ||
        inst.lastTriggerAttrSig !== triggerAttrSig ||
        inst.lastRoute !== curRoute ||
        inst.lastLang !== curLang ||
        (panelOpen && now - inst.lastPickerSyncTs >= 800);
      if (needsPickerSync) {
        const scopedFind = () => (isFooterLeftVisible(footerLeft, curRoute) ? footerLeft : null);
        const externalLockedReason = !isProjectDetail && isRemoteCascadeId(curCid)
          ? (isZhUi() ? '跨端同步对话已锁定创建时模型' : 'Synced remote chat — model locked')
          : '';
        try {
          syncModelPicker(inst.rootEl, footerLeft, curPrefs, labels, scopedFind, settingsLabels, {
            onAfterRefresh: () => decorateModelCapsule(inst.rootEl, footerLeft),
            externalLockedReason,
          });
          if (inst.rootEl._modelPicker) inst.rootEl._modelPicker.setBubble(true);
          decorateModelCapsule(inst.rootEl, footerLeft);
        } catch (err) { console.warn('[agy-studio/picker] sync failed:', err); }
        inst.dirty = false;
        inst.visibleVerified = true;
        inst.lastTrigger = trigger;
        inst.lastTriggerText = triggerText;
        inst.lastTriggerAttrSig = triggerAttrSig;
        inst.lastRoute = curRoute;
        inst.lastLang = curLang;
        inst.lastPickerSyncTs = now;
      } else {
        const footer = nearest(footerLeft, SEL_AGY_COMPOSER_FOOTER);
        const dockTier = readAttr(footer, ATTR_AGY_DOCK_TIER) || 'full';
        setAttr(inst.rootEl, ATTR_DOCK_TIER, dockTier);
      }

      // Scoped strictly to native trigger button text/child/attribute mutations (never whole footer subtree)
      if (trigger && inst.observedTrigger !== trigger && kernel) {
        if (inst.stopObservingTrigger) { try { inst.stopObservingTrigger(); } catch {} }
        inst.observedTrigger = trigger;
        inst.stopObservingTrigger = kernel.observeTarget(trigger, {
          subtree: true, characterData: true, childList: true, attributes: true,
          attributeFilter: ['disabled', ATTR_ARIA_DISABLED, ATTR_ARIA_LABEL, 'title'],
        }, () => { inst.dirty = true; lastScheduleParent?.(); });
      }
    }
  }

  function sync(scheduleParent) {
    if (disposed) return;
    if (isCallable(scheduleParent)) lastScheduleParent = scheduleParent;
    write(null, read(null), scheduleParent);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    offStudioPrefs?.();
    teardownAll();
    elementById(NATIVE_STYLE_ID)?.remove();
  }

  return { topics: ['composer', 'route', 'prefs', 'subagent'], read, write, sync, dispose };
}
