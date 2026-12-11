import { defineConfig } from 'vitepress';

const GITHUB_URL = 'https://github.com/LiWithDream/agy-studio';
const RELEASES_URL = 'https://github.com/LiWithDream/agy-studio/releases';

export default defineConfig({
  base: '/agy-studio/',
  cleanUrls: true,
  appearance: 'dark',
  lastUpdated: true,

  head: [
    ['link', { rel: 'icon', type: 'image/png', href: '/agy-studio/images/icons/hero-emblem.png' }],
    ['meta', { name: 'theme-color', content: '#111110' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'AGY Studio' }],
    ['meta', { property: 'og:image', content: 'https://liwithdream.github.io/agy-studio/images/icons/hero-emblem.png' }],
  ],

  locales: {
    root: {
      label: 'English',
      lang: 'en-US',
      title: 'AGY Studio',
      description: 'Enhanced desktop workbench for Google Antigravity Desktop: multi-repo organization, isolated Git worktrees, automatic pre-merge verification, long-session autonomy, and mobile remote control.',
      themeConfig: {
        nav: [
          { text: 'Quick Start', link: '/guide/getting-started', activeMatch: '^/guide/getting-started' },
          { text: 'Workbench', link: '/cockpit/overview-and-dock', activeMatch: '^/cockpit/' },
          {
            text: 'Branches',
            activeMatch: '^/(projects/|workflows/verify-and-land)',
            items: [
              { text: 'Worktrees & Governance', link: '/projects/worktrees-and-governance' },
              { text: 'Verify & Land', link: '/workflows/verify-and-land' },
            ],
          },
          {
            text: 'Autonomy',
            activeMatch: '^/workflows/(autonomy-and-gates|parallel-subagents|lineage-and-learn)',
            items: [
              { text: 'Autonomy & Review Gates', link: '/workflows/autonomy-and-gates' },
              { text: 'Parallel Subagents', link: '/workflows/parallel-subagents' },
              { text: 'Working Memory & Learn', link: '/workflows/lineage-and-learn' },
            ],
          },
          { text: 'Remote', link: '/remote/remote-control', activeMatch: '^/remote/' },
          {
            text: 'Reference',
            activeMatch: '^/reference/',
            items: [
              { text: 'Managed Plugins (7)', link: '/reference/managed-plugins' },
              { text: 'CLI, Shortcuts & Prefs', link: '/reference/cli-shortcuts-and-prefs' },
              { text: 'Architecture & Troubleshooting', link: '/reference/architecture-and-troubleshooting' },
              { text: 'Releases', link: RELEASES_URL },
            ],
          },
        ],
        sidebar: [
          {
            text: 'Quick Start',
            items: [
              { text: 'Getting Started', link: '/guide/getting-started' },
            ],
          },
          {
            text: 'Desktop Workbench',
            items: [
              { text: 'Overview, Quotas, Appearance & Dock', link: '/cockpit/overview-and-dock' },
            ],
          },
          {
            text: 'Parallel Branches',
            items: [
              { text: 'Worktrees & Governance', link: '/projects/worktrees-and-governance' },
              { text: 'Verify & Land', link: '/workflows/verify-and-land' },
            ],
          },
          {
            text: 'Autonomy & Evolution',
            items: [
              { text: 'Autonomy, Auto-Compact & Review Gates', link: '/workflows/autonomy-and-gates' },
              { text: 'Parallel Subagents', link: '/workflows/parallel-subagents' },
              { text: 'Working Memory, Hygiene & Learn', link: '/workflows/lineage-and-learn' },
            ],
          },
          {
            text: 'Remote Control',
            items: [
              { text: 'Web PWA, Android & Remote Access', link: '/remote/remote-control' },
            ],
          },
          {
            text: 'Reference',
            items: [
              { text: 'Managed Plugins (7)', link: '/reference/managed-plugins' },
              { text: 'CLI, Shortcuts & Prefs', link: '/reference/cli-shortcuts-and-prefs' },
              { text: 'Architecture & Troubleshooting', link: '/reference/architecture-and-troubleshooting' },
            ],
          },
        ],
        outline: { level: [2, 3], label: 'On this page' },
        docFooter: { prev: 'Previous', next: 'Next' },
        footer: {
          message: 'Independent community open-source project (not affiliated with Google) · MIT License',
          copyright: 'AGY Studio (formerly MAGA)',
        },
        editLink: {
          pattern: 'https://github.com/LiWithDream/agy-studio/edit/main/docs-site/:path',
          text: 'Edit this page on GitHub',
        },
      },
    },
    zh: {
      label: '简体中文',
      lang: 'zh-CN',
      link: '/zh/',
      title: 'AGY Studio',
      description: 'Google Antigravity Desktop 增强工作台：多项目桌面体验、独立 Git worktree 并行开发、合入前自动核验、长任务自治与手机远程接管。',
      themeConfig: {
        nav: [
          { text: '快速开始', link: '/zh/guide/getting-started', activeMatch: '^/zh/guide/getting-started' },
          { text: '桌面工作台', link: '/zh/cockpit/overview-and-dock', activeMatch: '^/zh/cockpit/' },
          {
            text: '多分支并行',
            activeMatch: '^/zh/(projects/|workflows/verify-and-land)',
            items: [
              { text: 'Worktree 与仓库治理', link: '/zh/projects/worktrees-and-governance' },
              { text: '合入前核验', link: '/zh/workflows/verify-and-land' },
            ],
          },
          {
            text: '自治与进化',
            activeMatch: '^/zh/workflows/(autonomy-and-gates|parallel-subagents|lineage-and-learn)',
            items: [
              { text: '自治模式与跨模型复核', link: '/zh/workflows/autonomy-and-gates' },
              { text: '并行子代理', link: '/zh/workflows/parallel-subagents' },
              { text: '长期记忆、整理与 Learn', link: '/zh/workflows/lineage-and-learn' },
            ],
          },
          { text: '远程接管', link: '/zh/remote/remote-control', activeMatch: '^/zh/remote/' },
          {
            text: '参考手册',
            activeMatch: '^/zh/reference/',
            items: [
              { text: '受管插件（7 个）', link: '/zh/reference/managed-plugins' },
              { text: 'CLI、快捷键与配置项', link: '/zh/reference/cli-shortcuts-and-prefs' },
              { text: '架构边界与排障', link: '/zh/reference/architecture-and-troubleshooting' },
              { text: '版本发布', link: RELEASES_URL },
            ],
          },
        ],
        sidebar: [
          {
            text: '快速开始',
            items: [
              { text: '安装、上手与卸载', link: '/zh/guide/getting-started' },
            ],
          },
          {
            text: '桌面工作台',
            items: [
              { text: '多项目总览、额度、外观工坊与底栏', link: '/zh/cockpit/overview-and-dock' },
            ],
          },
          {
            text: '多分支并行',
            items: [
              { text: 'Worktree 与仓库治理', link: '/zh/projects/worktrees-and-governance' },
              { text: '合入前核验与冲突检查', link: '/zh/workflows/verify-and-land' },
            ],
          },
          {
            text: '自治与进化',
            items: [
              { text: '自治模式、趁热压缩与跨模型复核', link: '/zh/workflows/autonomy-and-gates' },
              { text: '并行子代理', link: '/zh/workflows/parallel-subagents' },
              { text: '长期记忆、工作区整理与 Learn', link: '/zh/workflows/lineage-and-learn' },
            ],
          },
          {
            text: '远程接管',
            items: [
              { text: 'Web PWA、原生 Android 与外网接入', link: '/zh/remote/remote-control' },
            ],
          },
          {
            text: '参考手册',
            items: [
              { text: '受管插件矩阵（7 个）', link: '/zh/reference/managed-plugins' },
              { text: 'CLI、快捷键与配置项', link: '/zh/reference/cli-shortcuts-and-prefs' },
              { text: '架构边界、限制与排障', link: '/zh/reference/architecture-and-troubleshooting' },
            ],
          },
        ],
        outline: { level: [2, 3], label: '本页目录' },
        docFooter: { prev: '上一页', next: '下一页' },
        darkModeSwitchLabel: '外观切换',
        lightModeSwitchTitle: '切换浅色模式',
        darkModeSwitchTitle: '切换深色模式',
        sidebarMenuLabel: '菜单',
        returnToTopLabel: '回到顶部',
        langMenuLabel: '语言切换',
        lastUpdatedText: '最后更新',
        footer: {
          message: '社区独立开源项目（非 Google 官方产品）· MIT 开源协议',
          copyright: 'AGY Studio（早期曾用名 MAGA）',
        },
        editLink: {
          pattern: 'https://github.com/LiWithDream/agy-studio/edit/main/docs-site/:path',
          text: '在 GitHub 上编辑此页',
        },
      },
    },
  },

  themeConfig: {
    logo: '/images/icons/hero-emblem.png',
    siteTitle: 'AGY Studio',
    socialLinks: [{ icon: 'github', link: GITHUB_URL }],
    search: {
      provider: 'local',
      options: {
        locales: {
          zh: {
            translations: {
              button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
              modal: {
                noResultsText: '未找到相关内容',
                resetButtonTitle: '清除查询条件',
                footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' },
              },
            },
          },
        },
      },
    },
  },
});
