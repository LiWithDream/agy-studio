# Desktop Cockpit: Overview, Appearance Studio, Quotas & Dock

The Desktop Cockpit turns local read-only SQLite telemetry, composer state, appearance preferences, and sidebar metadata into transparent controls while preserving Antigravity's native layout.

## Overview Panel, Three-Pool Quotas & Workspace Hygiene

The right-hand Overview panel replaces empty space with live operational telemetry:

- **Context & Prompt Cache card**: displays active context fill (`cacheRead + uncached` vs. model window limit), three-segment visual ratio, Prompt Cache hit rate (`%` + session average), and a manual **Compact** trigger with urgency colors at `60%` / `75%` (`autoCompactThresholdPct`).
- **Three-pool quota pacing (Gemini, Claude & optional Codex)**: splits **Gemini** and **Claude** into independent **5-hour** and **Weekly** bars, and automatically adds a 3rd emerald (`#10A37F`) **Codex** 5h/7d pool whenever a direct ChatGPT/Codex OAuth subscription is active (gracefully keeping the 2-pool layout otherwise). Each bar overlays a vertical **elapsed-time tick** so you see immediately whether your current consumption pace is ahead of or behind the reset window.
- **Usage breakdown**: click any daily, weekly, or monthly chart column to inspect per-model token spend underneath.
- **Overview Workspace Hygiene card**: surfaces repo-scoped stale/merged chats, squash-merged orphan worktrees, and cached rule rot with 24-hour reversible archive undo (see [Working Memory & Hygiene](/workflows/lineage-and-learn)).

![Context headroom and quota pace](/images/quota-pools-v2.png)

---

## Desktop Appearance Studio

Personalize Antigravity Desktop without sacrificing code legibility or Windows frame rate under **AGY Studio Settings → Language & Appearance → Appearance Studio**:

- **10 Curated Built-In Wallpapers + Drag, Paste & File Upload**: choose **Default Solid**, pick from 10 curated dark and light wallpapers (*Starlight Neon*, *Sakura Dusk*, *Quiet Study*, *Azure Breeze*, *Wisteria Moon*, *Aurora Snow*, *Morning Moss*, *Crimson Bamboo*, *Galaxy Express*, *Amber Cafe*), or supply a custom local **PNG, JPEG, or WebP** image up to **8 MB** via file picker, drag-and-drop, or clipboard paste (validated strictly via image magic bytes and persisted atomically under `~/.gemini/antigravity/anti-claude/wallpapers/`).
- **True Glass Translucency, Background-Only Blur & Adaptive Contrast Scrim**: adjust **Wallpaper Opacity** (`0–100%`, default `35%`), **Background Blur** (`0–32px`, default `8px`), and **Contrast Scrim** (`0–85%`, default `35%`). True Glass calibrates single-layer translucency by neutralizing nested opaque chrome shells while keeping foreground prose, diffs, and code blocks 100% sharp; the composer preserves a translucent surface without `backdrop-filter` so `@`/`/` mention popups are never trapped, and preset wallpapers automatically adapt the contrast scrim to light or dark tones. On Windows (`win32`), `backdrop-filter` stays strictly disabled for high-refresh rendering.
- **Corner Radius Scale & Keyboard Navigation**: switch Studio surfaces and controls between **`compact`**, **`default`**, and **`rounded`**, and navigate wallpaper, radius, and accent radiogroups with **`Arrow` / `Home` / `End`** keys with preserved focus indicators.
- **7 WCAG 2.1 AA Accent Color Palettes**: pick from **`default`** (Blue), **`terracotta`**, **`indigo`**, **`emerald`**, **`rose`**, **`amber`**, and **`mono`**—each calibrated to **WCAG 2.1 AA** contrast (`>= 4.5:1`) in both light and dark modes and unified across sidebar, composer, and Studio accent tokens.
- **1-Click Reset**: restore wallpaper, sliders, corner radius, and accent color to native defaults instantaneously.

---

## Streamlined Two-Row Dock & Model Routing

The bottom composer bar collapses deep routing menus into fast controls, with Review Gate, Codex channel, and visual theme settings organized under **Settings → Models & Agents**:

- **Unified Orchestrator switch**: toggle Orchestrator mode directly at the top of the model menu, pick custom sub-agents on new threads, and keep lightweight executor selections persistent across restarts.
- **Family-grouped effort defaults**: fold unused model families, hide unused models or promotional labels, and pin default reasoning effort per family (e.g. `Gemini 4 Neon` defaults to `high`).
- **Live throughput & narrow-pane tiers**: shows live `tok/s` and `TTFT` on an interactive capsule and progressively trims labels across 4 width tiers without wrapping.
- **Immediate-exit subagent capsule & side-panel split**: active subagents appear on a fixed-width main-footer capsule that retires completed runs immediately without manual dismissal; full role names and `50/50` parent/subagent split views remain accessible from tooltips and the side-panel composer.

![Model router with Orchestrator toggle and effort controls](/images/demo-model-menu-v2.webp)

---

## Pinned Step Plan Bar & Tool Auto-Collapse

The **Pinned Step Plan Progress Bar (`#agy-step-plan-bar`)** docks cleanly as a monochrome top-eave drawer above the main composer (`done/total` badge, active headline, expandable task checklist, and automatic hide once all steps complete; controlled by `stepPlanDockEnabled`).

**Active Tool Auto-Collapse** intercepts Antigravity's auto-expansion on `tool-group-collapsible` rows while tools run, keeping the stream readable as single-line rows while keeping running/approval cards open and honoring manual clicks (`collapseToolDetails`).

---

## Conversation Stream, Sidebar & Windows Lite Mode

The stream keeps phase summaries inside `Worked for` sections, folds code blocks over 40 lines, isolates hallucinated `<SYSTEM_MESSAGE>` turn-boundary tails behind reversible quarantine bars (`quarantineEosLeaks`), and supports **non-destructive in-bubble prompt edits** that preserve downstream replies until you confirm **Resend**.

Sidebar rows distinguish primary reasoning (`orbit`), active subagents (`subagent`), running commands (`command`), waiting timers (`timer`), background waits (`bg-wait`), and bubbled approval locks. Visibility enforces `4/8` per-project/total caps across 4 sort modes (`recent`, `fixed`, `name`, `usage`) with reorder cooldown.

Built-in Simplified Chinese includes 95% CJK optical scaling. On Windows (`win32`), Studio sets `data-agy-perf="lite"`, pausing inner-SVG loops, hidden animations, and full-screen `backdrop-filter` blurs under a single root `MagaKernel` observer with zero CSS `:has()` rules.
