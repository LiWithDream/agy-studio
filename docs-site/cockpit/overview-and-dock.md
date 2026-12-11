# Desktop Cockpit: Sidebar, Quotas, Model Menu & Appearance Studio

AGY Studio reworks Antigravity's main interface around four everyday workflows—multi-project organization, live quotas and telemetry, streamlined model and composer controls, and visual customization—backed by local read-only SQLite reads and native layout geometry.

---

## Multi-Project Sidebar & Projects Overview

Multiple repositories and dozens of active threads are grouped by project in both the unified sidebar and the **Projects** overview, while the top bar keeps the active repository, branch, and thread title visible as you switch context.

- **Active status indicators**: sidebar rows distinguish primary reasoning (`orbit`), active subagents (`subagent`), running commands (`command`), waiting timers (`timer`), background waits (`bg-wait`), and pending approval locks.
- **Visibility caps & sorting**: keep long thread lists scannable with configurable per-project and global caps (`sidebarProjectCapEnabled`, `sidebarProjectMaxPerProject` default `4`, `sidebarProjectMaxTotal` default `8`), four sort modes (`sidebarProjectSortMode`: `recent`, `fixed`, `name`, `usage`), and a reorder cooldown (`sidebarProjectSortCooldownSec`, default `300` s) that prevents rows from jumping while you click.
- **Projects Hub & workspace hygiene**: open **Projects** to view active conversations, background tasks, and linked worktrees per repository, or review stale/merged sessions and orphan worktrees with 24-hour reversible archive undo (see [Worktrees & Governance](/projects/worktrees-and-governance) and [Working Memory & Hygiene](/workflows/lineage-and-learn)).

![Projects Hub overview](/images/projects-hub-v2.png)

---

## Quotas & Live Telemetry

The right-hand Overview panel and quota popover keep remaining capacity and session health visible in real time:

- **Quota pools (Gemini, Claude & optional Codex)**: displays independent **5-hour** and **Weekly** bars for **Gemini** and **Claude**, and adds a third emerald (`#10A37F`) **Codex** 5h/7d pool whenever a direct ChatGPT/Codex OAuth subscription is connected (keeping the two-pool layout otherwise). Each bar draws an elapsed-time pace tick so you can tell whether current usage is ahead of or behind the reset window.
- **Usage breakdown**: click any daily, weekly, or monthly column (`overviewUsageDefaultPeriod`: `day`, `week`, `month`) to inspect per-model token spend underneath.

| Signal | Where Shown | Config Key / Behavior |
| :--- | :--- | :--- |
| 5h & Weekly Quotas | Overview & quota popover | `quotaDisplayMode` (`used` / `remaining`); elapsed-time pace tick |
| Context Fill & Compact Cue | Context card | `cacheRead + uncached` vs. limit; urgency cues at `60%` / `75%` (`autoCompactThresholdPct`) |
| Prompt Cache Hit Rate | Context card | Live hit `%` + session average |
| Cumulative Output & Compactions | Overview & context card | Running session output tokens and compaction generation count |
| Throughput (`tok/s`) & TTFT | Composer dock capsule | Live generation speed and time-to-first-token across 4 width tiers |

---

## Model Menu, Orchestrator & Composer Ergonomics

The bottom two-row dock and model picker bring routing controls, reasoning effort, and stream ergonomics into one compact area (detailed themes and channels live under **Settings → Models & Agents**):

- **Integrated Orchestrator switch**: toggle Orchestrator mode directly above the Effort slider inside the model picker, choose custom sub-agents on new threads, and persist lightweight executor selections across restarts.
- **Model list & per-family effort memory**: fold unused model families, hide unused models (`customizeModelList`, `hiddenModels`) or promotional tags (`hideModelTags`), and remember default reasoning effort per model family (`defaultTierByFamily`, e.g. `Gemini 4 Neon` defaults to `high`).
- **Live subagent capsule & split view**: active subagents appear on a fixed-width footer capsule (`subagentFooterEnabled`) that clears completed runs immediately; full role labels and `50/50` parent/subagent split views remain available via tooltips and the side-panel composer.

![Model menu with integrated Orchestrator toggle and effort slider](/images/demo-model-menu-v2.webp)

Conversation reading and editing controls sit right alongside the composer:

- **Pinned Step Plan Bar (`#agy-step-plan-bar`)**: docks directly above the composer with a `done/total` counter, active step headline, expandable task checklist, and automatic hide once all steps finish (`stepPlanDockEnabled`).
- **Active Tool Auto-Collapse**: intercepts auto-expansion on `tool-group-collapsible` rows while tools run so tool calls stay on a single line, while keeping approval cards open and honoring manual clicks (`collapseToolDetails`).
- **Long code folding & inline edit/resend**: automatically folds code blocks longer than 40 lines (`uiModules.claudeUxCodeFold`), keeps phase summaries inside `Worked for`, and supports editing sent prompts in place while preserving downstream replies until you confirm **Resend**.

---

## Customizable Interface (Appearance Studio) & Chinese Localization

Customize the workspace under **AGY Studio Settings → Language & Appearance → Appearance Studio** while keeping text, diffs, and code legible:

- **10 built-in wallpapers + custom images**: switch between **Default Solid** (`none`), 10 dark and light presets (*Starlight Neon*, *Sakura Dusk*, *Quiet Study*, *Azure Breeze*, *Wisteria Moon*, *Aurora Snow*, *Morning Moss*, *Crimson Bamboo*, *Galaxy Express*, *Amber Cafe*), or supply a local **PNG, JPEG, or WebP** image up to **8 MB** via file picker, drag-and-drop, or clipboard paste (validated by image magic bytes and saved atomically under `~/.gemini/antigravity/anti-claude/wallpapers/`).
- **Glass & readability controls**: tune **Wallpaper Opacity** (`appearanceWallpaperOpacity`, `0–100%`, default `35%`), **Background Blur** (`appearanceWallpaperBlur`, `0–32px`, default `8px`), and **Contrast Scrim** (`appearanceWallpaperDim`, `0–85%`, default `35%`). Single-layer translucency clears nested opaque shells while keeping foreground prose, diffs, and code sharp; the composer omits `backdrop-filter` so `@`/`/` mention popups stay unclipped, and built-in wallpapers adapt scrim strength to light or dark tones.
- **7 accent palettes & 3 corner radii**: pick `appearanceAccent` from `default` (Blue), `terracotta`, `indigo`, `emerald`, `rose`, `amber`, or `mono`—each calibrated to **WCAG 2.1 AA** contrast (`>= 4.5:1`) in light and dark modes—and switch `appearanceRadiusScale` between `compact`, `default`, and `rounded`. All radiogroups support `Arrow` / `Home` / `End` keyboard navigation.
- **1-click Reset**: restore wallpaper, sliders, corner radius, and accent color to defaults immediately.

![Appearance Studio live customization](/images/demo-appearance-v2.webp)

- **Simplified Chinese & CJK typography**: enable full Simplified Chinese localization (`uiModules.i18n`) with independent CJK optical scaling (`cjkFontScale`: `94.5`, `95`, or `100`).
- **Windows Lite Mode**: on Windows (`win32`), Studio sets `data-agy-perf="lite"` to pause inner-SVG loops, hidden animations, and full-screen `backdrop-filter` blurs under a single root `MagaKernel` observer with zero CSS `:has()` rules.
