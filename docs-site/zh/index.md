---
layout: home

hero:
  name: AGY Studio
  text: 并行开 Agent 很容易，放心合入很难。
  tagline: 给 Google Antigravity Desktop 补齐工作树隔离、真实退出码核验合入、并行子代理与手机远程审批。
  image:
    src: /images/icons/hero-emblem.png
    alt: AGY Studio 徽标
  actions:
    - theme: brand
      text: 快速开始
      link: /zh/guide/getting-started
    - theme: alt
      text: 核验与合入
      link: /zh/workflows/verify-and-land
    - theme: alt
      text: GitHub 仓库
      link: https://github.com/LiWithDream/agy-studio

features:
  - title: 真实退出码核验与冲突雷达
    details: 直接解析实跑退出码拆穿 || true 假绿灯，拦截删测或跳过断言，合入前扫描跨工作树冲突并一键导出 PR 摘要。
    link: /zh/workflows/verify-and-land
    linkText: 核验与合入
  - title: 独立工作树与项目护栏
    details: 按对话隔离 Git Worktree，为每个仓库选择 Git 工作流护栏。
    link: /zh/projects/worktrees-and-governance
    linkText: 工作树与规则
  - title: 并行子代理与跨模型门禁
    details: 分派 flash 只读调研与继承主模型的实现、修错及 AC 核验员，配合 300k/420k 两级接力与 Opus High | Codex 双审查员门禁。
    link: /zh/workflows/parallel-subagents
    linkText: 并行协同
  - title: 工作记忆、外观工坊与移动审批
    details: 跨压缩重锚高信号结论、按仓整理工作区、在桌面外观工坊定制壁纸与主题色，并通过本地回环 PWA 或原生 Android 一键审批。
    link: /zh/remote/remote-control
    linkText: 远程控制
---

<script setup>
import { withBase } from 'vitepress';
</script>

<div class="agy-home-band">
  <div class="agy-showcase-card">
    <img :src="withBase('/images/zh/demo-verify-land-v2.webp')" alt="AGY Studio 顶栏核验合入拦截被 npm test || true 掩盖的失败退出码与跨工作树冲突，变基复测通过后解锁合入 main" />
    <p class="agy-showcase-caption">
      <strong>工作树解决文件不打架，AGY Studio 解决“你敢不敢合入”。</strong>在会话顶栏直接拦截被 <code>|| true</code> 掩盖的失败测试与跨分支冲突，复测真实通过后才解锁合入 <code>main</code>（画面为演示数据）。
    </p>
  </div>
</div>

<div class="agy-home-band">
<div class="agy-quickstart-panel">
<div class="agy-quickstart-head">
<h2>一行提示词交给 Agent 自动安装</h2>
<span class="agy-quickstart-meta">macOS &amp; Windows 10/11 · Node.js ≥ 22 · Antigravity Desktop 2.0（2.33–2.39 基线 · macOS 2.39.0 实测通过）</span>
</div>

```text
阅读 https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md 并按步骤为我安装或更新 AGY Studio。
```

<div class="agy-trust-strip">
<div class="agy-trust-item">
<span class="agy-trust-label">不改官方安装包</span>
<span class="agy-trust-desc">通过本机守护进程与 CDP 运行时挂载，<code>Antigravity.app</code> 与 <code>Antigravity.exe</code> 保持原样。</span>
</div>
<div class="agy-trust-item">
<span class="agy-trust-label">宿主漂移安全模式</span>
<span class="agy-trust-desc">契约基线 2.33–2.39（macOS 2.39.0 实测通过）；若宿主升级破坏关键契约，连续两次探测失败即退回只读安全模式。</span>
</div>
<div class="agy-trust-item">
<span class="agy-trust-label">随时暂停与还原</span>
<span class="agy-trust-desc">运行 <code>npm run studio:off</code> / <code>studio:on</code> 停启，或用卸载脚本完整清理受管块。</span>
</div>
<div class="agy-trust-item">
<span class="agy-trust-label">本地计算与思考链脱敏</span>
<span class="agy-trust-desc">无遥测上报、绝不向远程传输原始思考链，分支合入严格限定在桌面端执行。</span>
</div>
</div>
</div>
</div>

<div class="agy-home-band">
<div class="agy-tour-header">
<h2>工作树 → 核验 → 合入</h2>
<p>按工作流场景进入对应的操作说明与边界参考。</p>
</div>
<div class="agy-tour-grid">
<a class="agy-tour-card" :href="withBase('/zh/projects/worktrees-and-governance')">
<div class="agy-tour-media">
<img :src="withBase('/images/zh/projects-hub-v2.png')" alt="AGY Studio 多仓库工作区中心：总览活跃工作树、子代理、后台命令与审批锁" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag is-rose">工作树与总览</span>
<h3 class="agy-tour-title">多仓库工作树隔离与项目护栏</h3>
<p class="agy-tour-desc">按对话隔离 Git Worktree，为仓库设置护栏，并在项目中心查看进度。</p>
</div>
</a>
<a class="agy-tour-card" :href="withBase('/zh/workflows/parallel-subagents')">
<div class="agy-tour-media">
<img :src="withBase('/images/zh/demo-autonomy-capsule-v2.webp')" alt="会话底部的 AGY Studio 自治胶囊" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag is-terra">并行协同</span>
<h3 class="agy-tour-title">分派并行子代理</h3>
<p class="agy-tour-desc">让调研与实现在各自的上下文中推进，再交由独立子代理核验。</p>
</div>
</a>
<a class="agy-tour-card" :href="withBase('/zh/remote/remote-control')">
<div class="agy-tour-media">
<img :src="withBase('/images/zh/demo-remote-phone-v2.png')" alt="AGY Studio 手机远程 PWA 审批收件箱与实时会话确认界面" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag">移动审批与接力</span>
<h3 class="agy-tour-title">离开工位也能在手机一键审批</h3>
<p class="agy-tour-desc">跨压缩钉住核心目标与文件锁，通过本地回环 PWA 或原生 Android 推送及时放行阻塞步骤。</p>
</div>
</a>
</div>
</div>
