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
      description: 'Local companion layer for Google Antigravity Desktop: isolated Git worktrees, verified topbar merges, parallel subagents, long-thread relay, and mobile approvals.',
      themeConfig: {
        nav: [
          { text: 'Getting Started', link: '/guide/getting-started', activeMatch: '/guide/getting-started' },
          { text: 'Cockpit', link: '/cockpit/overview-and-dock', activeMatch: '/cockpit/' },
          {
            text: 'Workflows',
            activeMatch: '/workflows/',
            items: [
              { text: 'Verify & Land', link: '/workflows/verify-and-land' },
              { text: 'Parallel Subagents', link: '/workflows/parallel-subagents' },
              { text: 'Autonomy & Review Gates', link: '/workflows/autonomy-and-gates' },
              { text: 'Working Memory & Hygiene', link: '/workflows/lineage-and-learn' },
            ],
          },
          { text: 'Projects', link: '/projects/worktrees-and-governance', activeMatch: '/projects/' },
          { text: 'Remote', link: '/remote/remote-control', activeMatch: '/remote/' },
          {
            text: 'Reference',
            activeMatch: '/reference/',
            items: [
              { text: 'Managed Plugins (7)', link: '/reference/managed-plugins' },
              { text: 'CLI, Shortcuts & Prefs', link: '/reference/cli-shortcuts-and-prefs' },
              { text: 'Architecture & Troubleshooting', link: '/reference/architecture-and-troubleshooting' },
            ],
          },
          { text: 'Releases', link: RELEASES_URL },
        ],
        sidebar: [
          {
            text: 'Getting Started',
            items: [
              { text: 'Install, Workflow & Uninstall', link: '/guide/getting-started' },
            ],
          },
          {
            text: 'Desktop Cockpit',
            items: [
              { text: 'Overview, Appearance Studio, Quotas & Dock', link: '/cockpit/overview-and-dock' },
            ],
          },
          {
            text: 'Multi-Repo & Long Sessions',
            items: [
              { text: 'Topbar Verify & Land + Receipts', link: '/workflows/verify-and-land' },
              { text: 'maga-fleet Subagents', link: '/workflows/parallel-subagents' },
              { text: 'Autonomy, Auto-Compact & Review Gates', link: '/workflows/autonomy-and-gates' },
              { text: 'Working Memory v4, Hygiene & Learn', link: '/workflows/lineage-and-learn' },
            ],
          },
          {
            text: 'Projects & Remote',
            items: [
              { text: 'Worktrees, Guardrails & Locks', link: '/projects/worktrees-and-governance' },
              { text: 'PWA, Android & Reverse Proxy', link: '/remote/remote-control' },
            ],
          },
          {
            text: 'Reference & Operations',
            items: [
              { text: 'Managed Plugins Matrix', link: '/reference/managed-plugins' },
              { text: 'CLI, Shortcuts & Prefs Schema', link: '/reference/cli-shortcuts-and-prefs' },
              { text: 'Architecture, Limits & Troubleshooting', link: '/reference/architecture-and-troubleshooting' },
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
      description: 'Google Antigravity Desktop 本地增强层：对话级 Git Worktree、顶栏测试回执合入、无感并行子代理、长会话接力与手机远程审批。',
      themeConfig: {
        nav: [
          { text: '快速开始', link: '/zh/guide/getting-started', activeMatch: '/zh/guide/getting-started' },
          { text: '桌面驾驶舱', link: '/zh/cockpit/overview-and-dock', activeMatch: '/zh/cockpit/' },
          {
            text: '协作与长任务',
            activeMatch: '/zh/workflows/',
            items: [
              { text: '顶栏核验与合入', link: '/zh/workflows/verify-and-land' },
              { text: '并行子代理', link: '/zh/workflows/parallel-subagents' },
              { text: '自治、压缩与审查门禁', link: '/zh/workflows/autonomy-and-gates' },
              { text: '工作记忆、工作区整理与提炼', link: '/zh/workflows/lineage-and-learn' },
            ],
          },
          { text: '项目与隔离', link: '/zh/projects/worktrees-and-governance', activeMatch: '/zh/projects/' },
          { text: '远程控制', link: '/zh/remote/remote-control', activeMatch: '/zh/remote/' },
          {
            text: '插件与参考',
            activeMatch: '/zh/reference/',
            items: [
              { text: '7 个受管插件矩阵', link: '/zh/reference/managed-plugins' },
              { text: 'CLI、快捷键与配置项', link: '/zh/reference/cli-shortcuts-and-prefs' },
              { text: '架构边界与故障排查', link: '/zh/reference/architecture-and-troubleshooting' },
            ],
          },
          { text: '版本发布', link: RELEASES_URL },
        ],
        sidebar: [
          {
            text: '快速上手',
            items: [
              { text: '安装、10 分钟上手与卸载', link: '/zh/guide/getting-started' },
            ],
          },
          {
            text: '桌面界面',
            items: [
              { text: '概览、外观工坊、三池额度与底栏', link: '/zh/cockpit/overview-and-dock' },
            ],
          },
          {
            text: '多仓协作与长任务',
            items: [
              { text: '顶栏核验合入与碰撞雷达', link: '/zh/workflows/verify-and-land' },
              { text: '并行子代理与升级', link: '/zh/workflows/parallel-subagents' },
              { text: '自治档位、趁热压缩与审查门禁', link: '/zh/workflows/autonomy-and-gates' },
              { text: '工作记忆、工作区整理与提炼', link: '/zh/workflows/lineage-and-learn' },
            ],
          },
          {
            text: '项目隔离与远程',
            items: [
              { text: 'Worktree、项目护栏与文件锁', link: '/zh/projects/worktrees-and-governance' },
              { text: 'PWA、原生 Android 与反代接入', link: '/zh/remote/remote-control' },
            ],
          },
          {
            text: '参考与运维',
            items: [
              { text: '7 个受管插件矩阵', link: '/zh/reference/managed-plugins' },
              { text: 'CLI、快捷键与配置项参考', link: '/zh/reference/cli-shortcuts-and-prefs' },
              { text: '架构边界、已知限制与排障', link: '/zh/reference/architecture-and-troubleshooting' },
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
