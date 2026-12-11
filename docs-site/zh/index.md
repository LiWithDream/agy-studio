---
layout: home

hero:
  name: AGY Studio
  text: Gemini 4 很强，工作台也该配得上。
  tagline: 重新设计 Google Antigravity Desktop 的桌面体验与工程工作流：多项目统一管理、独立 Git worktree 并行、合入前自动核验、长任务自治与手机远程接管。
  image:
    src: /images/icons/hero-emblem.png
    alt: AGY Studio 徽标
  actions:
    - theme: brand
      text: 快速开始
      link: /zh/guide/getting-started
    - theme: alt
      text: 桌面工作台
      link: /zh/cockpit/overview-and-dock
    - theme: alt
      text: GitHub
      link: https://github.com/LiWithDream/agy-studio

features:
  - title: 桌面工作台
    details: 几十个仓库和对话按项目归类进统一侧栏与总览页，5 小时与周额度、上下文占比、缓存命中率与生成速度实时可见，还能用外观工坊自由定制整套界面。
    link: /zh/cockpit/overview-and-dock
    linkText: 桌面工作台
  - title: 多分支并行
    details: 每场对话自动分配独立 Git worktree，多任务改同一仓库互不干扰，合入 main 前自动完成真实退出码、测试完整度与跨 worktree 冲突核验。
    link: /zh/projects/worktrees-and-governance
    linkText: 多分支并行
  - title: 自治与进化
    details: 断线自动续跑、在 Prompt Cache 过期前趁热压缩并保留长期记忆，关键节点拉起 Opus 或 Codex 交叉复核，跑过的经验还能沉淀回项目规则。
    link: /zh/workflows/autonomy-and-gates
    linkText: 自治与进化
  - title: 远程接管
    details: 离开电脑也能继续推进长任务，通过 Web PWA 或原生 Android 客户端随时审批命令、发消息调整方向、查看 diff 与原生渲染的数学公式。
    link: /zh/remote/remote-control
    linkText: 远程接管
---

<script setup>
import { withBase } from 'vitepress';
</script>

<div class="agy-home-band">
  <div class="agy-showcase-card">
    <img :src="withBase('/images/zh/compare-vanilla-vs-studio-v2.webp')" alt="原版 Antigravity 与 AGY Studio 桌面界面对比" />
    <p class="agy-showcase-caption">
      <strong>原版 Antigravity 与 AGY Studio 对比。</strong>多项目侧栏、实时额度与缓存遥测、精简模型菜单、会话级 Git worktree 与可定制界面集成在同一套工作台里。
    </p>
  </div>
</div>

<div class="agy-home-band">
<div class="agy-quickstart-panel">
<div class="agy-quickstart-head">
<h2>快速开始</h2>
<span class="agy-quickstart-meta">macOS / Windows 10/11 · Node.js 22+ · Antigravity Desktop 2.0（兼容 2.33–2.39 · macOS 2.39.0 实测）</span>
</div>

```text
阅读 https://raw.githubusercontent.com/LiWithDream/agy-studio/main/INSTALL.md 并按步骤为我安装或更新 AGY Studio。
```

<div class="agy-trust-strip">
<div class="agy-trust-item">
<span class="agy-trust-label">非侵入式本地运行</span>
<span class="agy-trust-desc">通过本机后台进程、启动后注入脚本与独立插件运行，不改动官方安装包，官方更新照常进行。</span>
</div>
<div class="agy-trust-item">
<span class="agy-trust-label">随时开关与干净卸载</span>
<span class="agy-trust-desc">用 <code>npm run studio:off</code> / <code>studio:on</code> 随时切回原版或重开，卸载脚本一键还原。</span>
</div>
<div class="agy-trust-item">
<span class="agy-trust-label">macOS 实测 · Windows CI</span>
<span class="agy-trust-desc">macOS 在 Antigravity <code>2.39.0</code> 上日常实测（兼容 <code>2.33–2.39</code>）；Windows 自动化 CI 全绿。</span>
</div>
<div class="agy-trust-item">
<span class="agy-trust-label">MIT 开源</span>
<span class="agy-trust-desc">社区独立开源项目，完整源码、CLI 工具与全部文档托管在 GitHub。</span>
</div>
</div>
</div>
</div>

<div class="agy-home-band">
<div class="agy-tour-header">
<h2>核心场景一览</h2>
<p>从日常开发的四个高频切入点直接进入对应文档。</p>
</div>
<div class="agy-tour-grid">
<a class="agy-tour-card" :href="withBase('/zh/cockpit/overview-and-dock')">
<div class="agy-tour-media">
<img :src="withBase('/images/zh/demo-appearance-v2.webp')" alt="AGY Studio 外观工坊实时定制壁纸、通透质感、强调色与圆角方案" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag">桌面工作台</span>
<h3 class="agy-tour-title">自由定制界面</h3>
<p class="agy-tour-desc">内置多套壁纸，也支持拖入、粘贴或上传自己的图片，自由搭配通透质感、强调色与圆角方案，随时一键还原。</p>
</div>
</a>
<a class="agy-tour-card" :href="withBase('/zh/projects/worktrees-and-governance')">
<div class="agy-tour-media">
<img :src="withBase('/images/zh/projects-hub-v2.png')" alt="AGY Studio Projects 总览页管理多个仓库、独立 Git worktree 与活跃会话" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag is-rose">多分支并行</span>
<h3 class="agy-tour-title">多项目与独立工作树</h3>
<p class="agy-tour-desc">在总览页统一管理多个仓库与分支，为每场对话分配独立 Git worktree，按仓库设置保护策略。</p>
</div>
</a>
<a class="agy-tour-card" :href="withBase('/zh/workflows/verify-and-land')">
<div class="agy-tour-media">
<img :src="withBase('/images/zh/demo-verify-land-v2.webp')" alt="AGY Studio 顶栏在合入 main 前自动核对真实退出码、测试完整度与并行冲突" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag is-terra">多分支并行</span>
<h3 class="agy-tour-title">合入前自动核验</h3>
<p class="agy-tour-desc">直接读取本机日志核对真实退出码，检查删测与新增 skip，扫描同仓库其他 worktree 冲突后再解锁合入。</p>
</div>
</a>
<a class="agy-tour-card" :href="withBase('/zh/remote/remote-control')">
<div class="agy-tour-media">
<img :src="withBase('/images/zh/demo-remote-phone-v2.png')" alt="AGY Studio 手机远程接管界面：审批命令、查看 diff 与原生数学公式渲染" />
</div>
<div class="agy-tour-body">
<span class="agy-tour-tag is-emerald">远程接管</span>
<h3 class="agy-tour-title">远程接管</h3>
<p class="agy-tour-desc">通过 Web PWA 或原生 Android 客户端随时审批命令、查看 diff 与数学公式、上传文件并继续推进长任务。</p>
</div>
</a>
</div>
</div>
