/**
 * Single Source of Truth for AGY Studio Install Surface, Boundaries & Dry-Run Plan (`--plan` / `-Plan`).
 * Drives CLI plan output, installer scripts (`install.sh`, `install.ps1`), and `INSTALL.md` drift tests.
 */

export const MANAGED_PLUGINS_DEFAULT = Object.freeze([
  'maga-opus-gate',
  'maga-auto-compact',
  'maga-git-workflow',
  'maga-anchors',
  'maga-fleet',
]);

export const MANAGED_PLUGIN_OPT_INS = Object.freeze({
  'maga-fast-io': '--with-rules / -WithRules',
  'maga-codex': 'codexPluginEnabled',
});

export const MANAGED_PLUGINS_OPTIONAL = Object.freeze(Object.keys(MANAGED_PLUGIN_OPT_INS));

export const INSTALL_MANIFEST = Object.freeze({
  schema: 1,
  managedPluginsDefault: MANAGED_PLUGINS_DEFAULT,
  managedPluginsOptional: MANAGED_PLUGINS_OPTIONAL,
  touchesByPlatform: Object.freeze({
    darwin: Object.freeze([
      Object.freeze({
        id: 'runtime-dir',
        path: '~/.gemini/antigravity/anti-claude/',
        purpose: 'AGY Studio runtime bundles (custom.js/css), prefs, and local state',
      }),
      Object.freeze({
        id: 'daemon-service',
        path: '~/Library/LaunchAgents/com.antigravity.anti-claude.daemon.plist',
        purpose: 'User-level LaunchAgent running core/daemon.mjs on loopback CDP',
      }),
      Object.freeze({
        id: 'managed-plugins',
        path: '~/.gemini/config/plugins/maga-{opus-gate,auto-compact,git-workflow,anchors,fleet}/',
        purpose: '5 managed Antigravity hook/skill/agent plugins (synced idempotently)',
      }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        id: 'runtime-dir',
        path: '%USERPROFILE%\\.gemini\\antigravity\\anti-claude\\',
        purpose: 'AGY Studio runtime bundles (custom.js/css), prefs, and local state',
      }),
      Object.freeze({
        id: 'daemon-service',
        path: 'Scheduled Task AGYStudioDaemon (Startup .vbs fallback on restricted GPOs)',
        purpose: 'User-level headless background daemon running core/daemon.mjs',
      }),
      Object.freeze({
        id: 'managed-plugins',
        path: '%USERPROFILE%\\.gemini\\config\\plugins\\maga-{opus-gate,auto-compact,git-workflow,anchors,fleet}\\',
        purpose: '5 managed Antigravity hook/skill/agent plugins (synced idempotently)',
      }),
      Object.freeze({
        id: 'start-menu-shortcut',
        path: '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Antigravity (AGY Studio).lnk',
        purpose: 'Optional launcher shortcut passing --remote-debugging-port=0 (skip via -NoShortcut)',
        optionalFlag: '-NoShortcut',
      }),
    ]),
  }),
  neverTouches: Object.freeze([
    Object.freeze({
      id: 'official-binaries',
      path: '/Applications/Antigravity.app · Antigravity.exe · app.asar',
      guarantee: '0 bytes modified; official signatures and auto-updates stay intact',
    }),
    Object.freeze({
      id: 'host-config-json',
      path: '~/.gemini/config/config.json',
      guarantee: 'Strictly read-only (never writes userSettings or permission grants)',
    }),
    Object.freeze({
      id: 'host-state-pbtxt',
      path: '~/.gemini/antigravity/antigravity_state.pbtxt',
      guarantee: 'Strictly read-only on install and upgrade',
    }),
    Object.freeze({
      id: 'global-agents-md',
      path: '~/.gemini/AGENTS.md',
      guarantee: 'Untouched on fresh install (optional fast-io rules install as plugin maga-fast-io; legacy block auto-stripped on upgrade/uninstall)',
    }),
    Object.freeze({
      id: 'chat-history',
      path: '~/.gemini/antigravity/conversations/*.db',
      guarantee: 'Read-only local telemetry; zero remote upload and zero CoT exfiltration',
    }),
  ]),
  runtimeNotes: Object.freeze([
    'Attaches to Antigravity Desktop at runtime via local CDP (--remote-debugging-port=0).',
    'Cold-boot auto-relaunch only touches fresh launches (<= 35s old, graceful close) and can be disabled persistently with --no-auto-relaunch / -NoAutoRelaunch.',
    'Cleanly reversible anytime via bash ./uninstall.sh (macOS) or .\\uninstall.ps1 (Windows).',
  ]),
});

export function buildInstallPlan({
  platform = process.platform,
  installDir = '',
  channel = 'stable',
  mode = 'source',
  withRules = false,
  noRules = false,
  codexPluginEnabled = false,
  noAutoRelaunch = false,
  noShortcut = false,
} = {}) {
  const plat = platform === 'win32' ? 'win32' : 'darwin';
  const baseTouches = INSTALL_MANIFEST.touchesByPlatform[plat] || INSTALL_MANIFEST.touchesByPlatform.darwin;
  const touches = baseTouches
    .filter((item) => !(noShortcut && item.id === 'start-menu-shortcut'))
    .map((item) => ({ ...item }));

  if (withRules && !noRules) {
    touches.push({
      id: 'optional-fast-io-plugin',
      path:
        plat === 'win32'
          ? '%USERPROFILE%\\.gemini\\config\\plugins\\maga-fast-io\\'
          : '~/.gemini/config/plugins/maga-fast-io/',
      purpose: 'Optional fast-io & progress rhythm rules plugin (--with-rules / -WithRules)',
    });
  }
  if (codexPluginEnabled) {
    touches.push({
      id: 'optional-codex-plugin',
      path:
        plat === 'win32'
          ? '%USERPROFILE%\\.gemini\\config\\plugins\\maga-codex\\'
          : '~/.gemini/config/plugins/maga-codex/',
      purpose: 'Optional Codex CLI MCP plugin (Settings: codexPluginEnabled; reuses local ~/.codex/ auth without copying secrets)',
    });
  }

  return {
    schema: INSTALL_MANIFEST.schema,
    platform: plat,
    channel,
    mode,
    ...(installDir ? { installDir } : {}),
    options: {
      withRules: Boolean(withRules && !noRules),
      noRules: Boolean(noRules),
      codexPlugin: Boolean(codexPluginEnabled),
      autoRelaunch: !noAutoRelaunch,
      createShortcut: plat === 'win32' ? !noShortcut : false,
    },
    plugins: {
      default: [...MANAGED_PLUGINS_DEFAULT],
      optionalAvailable: [...MANAGED_PLUGINS_OPTIONAL],
      optionalEnabled: [
        ...(withRules && !noRules ? ['maga-fast-io'] : []),
        ...(codexPluginEnabled ? ['maga-codex'] : []),
      ],
    },
    touches,
    neverTouches: INSTALL_MANIFEST.neverTouches.map((item) => ({ ...item })),
    runtimeNotes: [
      ...INSTALL_MANIFEST.runtimeNotes,
      noAutoRelaunch
        ? 'Auto-relaunch DISABLED (--no-auto-relaunch / -NoAutoRelaunch): daemon attaches only when Antigravity is started with --remote-debugging-port=0 (e.g. Start Menu shortcut).'
        : 'First-time activation: if Antigravity is already open without CDP, restart Antigravity once manually after install.',
    ],
  };
}

export function formatInstallPlanText(plan) {
  const lines = [];
  lines.push(`AGY Studio Install Plan (${plan.platform}, channel=${plan.channel}, mode=${plan.mode})`);
  if (plan.installDir) lines.push(`Install directory: ${plan.installDir}`);
  lines.push(
    `Options: fast-io plugin=${plan.options.withRules ? 'enabled' : 'off (opt-in)'} | codex plugin=${plan.options.codexPlugin ? 'enabled' : 'off (opt-in)'} | auto-relaunch=${plan.options.autoRelaunch ? 'enabled' : 'disabled (shortcut/manual CDP only)'}${plan.platform === 'win32' ? ` | start-menu shortcut=${plan.options.createShortcut ? 'enabled' : 'skipped'}` : ''}`
  );
  lines.push('');
  lines.push('Will create / manage:');
  for (const item of plan.touches) {
    lines.push(`  + ${item.path} — ${item.purpose}`);
  }
  lines.push('');
  lines.push('Optional opt-in plugins (off by default):');
  lines.push(
    `  ? ${plan.platform === 'win32' ? '%USERPROFILE%\\.gemini\\config\\plugins\\maga-fast-io\\' : '~/.gemini/config/plugins/maga-fast-io/'} — Opt-in via --with-rules / -WithRules (${plan.options.withRules ? 'enabled' : 'off'})`
  );
  lines.push(
    `  ? ${plan.platform === 'win32' ? '%USERPROFILE%\\.gemini\\config\\plugins\\maga-codex\\' : '~/.gemini/config/plugins/maga-codex/'} — Opt-in via Settings (codexPluginEnabled; reuses ~/.codex/ auth without copying secrets) (${plan.options.codexPlugin ? 'enabled' : 'off'})`
  );
  lines.push('');
  lines.push('Will NEVER modify:');
  for (const item of plan.neverTouches) {
    lines.push(`  - ${item.path} — ${item.guarantee}`);
  }
  lines.push('');
  lines.push('Runtime & restart notes:');
  for (const note of plan.runtimeNotes) {
    lines.push(`  * ${note}`);
  }
  return `${lines.join('\n')}\n`;
}
