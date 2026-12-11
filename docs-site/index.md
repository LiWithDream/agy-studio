---
layout: home

hero:
  name: AGY Studio
  text: Gemini 4 is strong. The workbench around it should be too.
  tagline: AGY Studio redesigns Google Antigravity Desktop's interface and engineering workflow — multi-repo organization, isolated Git worktrees, automatic pre-merge checks, long-session autonomy, and mobile remote control.
  image:
    src: /images/icons/hero-emblem.png
    alt: AGY Studio Emblem
  actions:
    - theme: brand
      text: Quick Start
      link: /guide/getting-started
    - theme: alt
      text: Desktop Workbench
      link: /cockpit/overview-and-dock
    - theme: alt
      text: GitHub
      link: https://github.com/LiWithDream/agy-studio

features:
  - title: Desktop Workbench
    details: Keep dozens of repos and conversations organized in one sidebar and Projects overview, track 5h/weekly quotas, context, cache hit rate, and tok/s live, and tailor the interface in Appearance Studio.
    link: /cockpit/overview-and-dock
    linkText: Desktop Workbench
  - title: Parallel Branches
    details: Give every session its own isolated Git worktree so parallel edits against the same repo stay clear of each other and main stays clean, with automatic exit-code, test-integrity, and conflict checks before merging.
    link: /projects/worktrees-and-governance
    linkText: Parallel Branches
  - title: Autonomy & Evolution
    details: Auto-resume interrupted runs, compact before prompt cache expires while keeping your decisions intact, call in Opus or Codex for cross-model review, and feed recurring lessons back into project rules.
    link: /workflows/autonomy-and-gates
    linkText: Autonomy & Evolution
  - title: Remote Control
    details: Step away without pausing long jobs — approve commands, inspect diffs and rendered math formulas, upload files, and steer sessions from the Web PWA or native Android app.
    link: /remote/remote-control
    linkText: Remote Control
---

<script setup>
import { withBase } from 'vitepress';
</script>

<div class="agy-home-band">
  <div class="agy-showcase-card">
    <img :src="withBase('/images/compare-vanilla-vs-studio-v2.webp')" alt="Side-by-side comparison of vanilla Antigravity Desktop and AGY Studio" />
    <p class="agy-showcase-caption">
      <strong>Vanilla Antigravity vs. AGY Studio.</strong> Multi-repo sidebar, live quotas and cache telemetry, streamlined model controls, per-session Git worktrees, and customizable surfaces in one workspace.
    </p>
  </div>
</div>

<div class="agy-home-band">
<div class="agy-quickstart-panel">
<div class="agy-quickstart-head">
<h2>Quick Start</h2>
<span class="agy-quickstart-meta">macOS &amp; Windows 10/11 · Node.js 22+ · Antigravity Desktop 2.0 (2.33–2.39 · macOS 2.39.0 verified)</span>
</div>

```text
Read https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md and follow the steps to install or update AGY Studio for me.
```

<div class="agy-trust-strip">
<div class="agy-trust-item">
<span class="agy-trust-label">Non-invasive local runtime</span>
<span class="agy-trust-desc">Runs via a local daemon, runtime injection scripts, and standalone plugins; official Antigravity updates continue normally.</span>
</div>
<div class="agy-trust-item">
<span class="agy-trust-label">Instant toggle &amp; clean uninstall</span>
<span class="agy-trust-desc">Return to vanilla anytime with <code>npm run studio:off</code> / <code>studio:on</code>, or remove cleanly with one script.</span>
</div>
<div class="agy-trust-item">
<span class="agy-trust-label">macOS verified · Windows CI</span>
<span class="agy-trust-desc">Daily-tested on macOS with Antigravity <code>2.39.0</code> (<code>2.33–2.39</code>); Windows passes automated CI.</span>
</div>
<div class="agy-trust-item">
<span class="agy-trust-label">MIT open-source</span>
<span class="agy-trust-desc">Independent community project with full source, CLI tools, and documentation on GitHub.</span>
</div>
</div>
</div>
</div>

<div class="agy-home-band">
<div class="agy-tour-header">
<h2>Explore the Workspace</h2>
<p>Four views across daily workflows — jump straight to the guide you need.</p>
</div>
<div class="agy-tour-grid">
<a class="agy-tour-card" :href="withBase('/cockpit/overview-and-dock')">
<div class="agy-tour-media">
<img :src="withBase('/images/demo-appearance-v2.webp')" alt="AGY Studio Appearance Studio customizing wallpapers, translucent surfaces, accents, and corner styles" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag">Desktop Workbench</span>
<h3 class="agy-tour-title">Appearance Studio</h3>
<p class="agy-tour-desc">Choose built-in wallpapers or drop in your own, combine translucent surfaces, accent themes, and corner styles, and reset anytime.</p>
</div>
</a>
<a class="agy-tour-card" :href="withBase('/projects/worktrees-and-governance')">
<div class="agy-tour-media">
<img :src="withBase('/images/projects-hub-v2.png')" alt="AGY Studio Projects overview tracking repositories, isolated Git worktrees, and active sessions" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag is-rose">Parallel Branches</span>
<h3 class="agy-tour-title">Multi-Repo &amp; Worktrees</h3>
<p class="agy-tour-desc">Keep repositories and active branches organized in Projects, bind each session to its own Git worktree, and set per-repo protection rules.</p>
</div>
</a>
<a class="agy-tour-card" :href="withBase('/workflows/verify-and-land')">
<div class="agy-tour-media">
<img :src="withBase('/images/demo-verify-land-v2.webp')" alt="AGY Studio topbar verifying real exit codes, test integrity, and cross-worktree conflicts before merge" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag is-terra">Parallel Branches</span>
<h3 class="agy-tour-title">Pre-Merge Verification</h3>
<p class="agy-tour-desc">Read real exit codes from local command logs, check test integrity, and scan sibling worktrees for conflicts before unlocking merge.</p>
</div>
</a>
<a class="agy-tour-card" :href="withBase('/remote/remote-control')">
<div class="agy-tour-media">
<img :src="withBase('/images/demo-remote-phone-v2.png')" alt="AGY Studio Remote Control showing approvals, diffs, and rendered math formulas on a phone" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag is-emerald">Remote Control</span>
<h3 class="agy-tour-title">Remote Control</h3>
<p class="agy-tour-desc">Approve commands, inspect diffs and rendered math formulas, upload files, and steer running sessions from Web PWA or Android.</p>
</div>
</a>
</div>
</div>
