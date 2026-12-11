#!/usr/bin/env bash
set -euo pipefail

# AGY Studio (formerly MAGA) one-command installer for macOS.
# Supports:
#   1) Prebuilt Release tarball (zero npm install, zero esbuild)
#   2) Local git clone (auto-runs `npm install` when node_modules/esbuild is missing)
#   3) Remote pipe (`curl -fsSL ... | bash`) cloning to $AGY_STUDIO_INSTALL_DIR

DRY_RUN=0
SHOW_PLAN=0
WITH_RULES=0
NO_RULES=0
NO_AUTO_RELAUNCH=0
AUTO_RELAUNCH=0
PREVIEW=0
FORCE=0
CHANNEL_RAW="${AGY_STUDIO_CHANNEL:-}"
CHANNEL_EXPLICIT=0
if [[ -n "$CHANNEL_RAW" ]]; then
  CHANNEL_EXPLICIT=1
fi
INSTALL_DIR="${AGY_STUDIO_INSTALL_DIR:-${MAGA_INSTALL_DIR:-$HOME/.local/share/agy-studio}}"
REPO_URL="${AGY_STUDIO_REPO_URL:-${MAGA_REPO_URL:-https://github.com/LiWithDream/agy-studio.git}}"

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --plan                Print every path/plugin managed and never touched, without modifying files
  --dry-run             Print resolved Node binary, mode, channel, and commands without modifying files
  --channel <name>      Release channel when syncing git clones: stable (default, latest Release tag) or edge (main)
  --dir <path>          Target directory when cloning via curl | bash (default: ~/.local/share/agy-studio)
  --with-rules          Enable optional fast-io rules plugin (~/.gemini/config/plugins/maga-fast-io)
  --no-rules            Disable/remove optional fast-io plugin and strip any legacy ~/.gemini/AGENTS.md block
  --no-auto-relaunch    Persistently disable daemon cold-boot auto-relaunch (manual --remote-debugging-port=0 only)
  --auto-relaunch       Re-enable daemon cold-boot auto-relaunch (clears a previous --no-auto-relaunch)
  --preview             Allow preview install from a non-main branch or linked worktree
  --force               Allow install from a dirty working tree (auto-stashes during channel switch)
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --plan)
      SHOW_PLAN=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --with-rules)
      WITH_RULES=1
      shift
      ;;
    --no-rules)
      NO_RULES=1
      shift
      ;;
    --no-auto-relaunch)
      NO_AUTO_RELAUNCH=1
      AUTO_RELAUNCH=0
      shift
      ;;
    --auto-relaunch)
      AUTO_RELAUNCH=1
      NO_AUTO_RELAUNCH=0
      shift
      ;;
    --preview)
      PREVIEW=1
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --channel)
      [[ $# -ge 2 ]] || { echo "Error: --channel requires stable or edge" >&2; exit 2; }
      CHANNEL_RAW="$2"
      CHANNEL_EXPLICIT=1
      shift 2
      ;;
    --channel=*)
      CHANNEL_RAW="${1#*=}"
      CHANNEL_EXPLICIT=1
      shift
      ;;
    --dir)
      [[ $# -ge 2 ]] || { echo "Error: --dir requires a path argument" >&2; exit 2; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

CHANNEL="$(printf '%s' "${CHANNEL_RAW:-stable}" | tr '[:upper:]' '[:lower:]')"
if [[ "$CHANNEL" != "stable" && "$CHANNEL" != "edge" ]]; then
  echo "Error: invalid --channel '$CHANNEL_RAW' (expected 'stable' or 'edge')." >&2
  usage >&2
  exit 2
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "AGY Studio install.sh supports macOS only (uses LaunchAgent + macOS CDP bootstrap)." >&2
  echo "On Windows 10/11, use install.ps1; Linux support is tracked on GitHub Issues." >&2
  exit 1
fi

node_major_of() {
  local bin="$1"
  local ver
  ver="$("$bin" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
  if [[ "$ver" =~ ^[0-9]+$ ]]; then
    echo "$ver"
  else
    echo 0
  fi
}

resolve_node() {
  local candidates=()
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  candidates+=("/opt/homebrew/bin/node" "/usr/local/bin/node")

  local glob_cand
  for glob_cand in \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \
    "$HOME"/.volta/bin/node; do
    if [[ -x "$glob_cand" ]]; then
      candidates+=("$glob_cand")
    fi
  done

  local cand major
  for cand in "${candidates[@]}"; do
    if [[ -x "$cand" ]]; then
      major="$(node_major_of "$cand")"
      if (( major >= 22 )); then
        echo "$cand"
        return 0
      fi
    fi
  done
  return 1
}

if ! NODE_BIN="$(resolve_node)"; then
  echo "Error: Node.js >= 22 is required on macOS." >&2
  echo "Install via Homebrew: brew install node" >&2
  exit 1
fi

NODE_DIR="$(dirname "$NODE_BIN")"
export PATH="$NODE_DIR:$PATH"

SCRIPT_SOURCE="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
if [[ -n "$SCRIPT_SOURCE" && -f "$SCRIPT_SOURCE" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_SOURCE")" && pwd)"
fi

TARGET_DIR=""
if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/studio/cli.mjs" ]]; then
  TARGET_DIR="$SCRIPT_DIR"
elif [[ -n "$SCRIPT_SOURCE" || -t 0 ]] && [[ -f "$PWD/studio/cli.mjs" ]]; then
  # Only trust $PWD when executed from a local file or interactive TTY, never when piped via `curl | bash`.
  TARGET_DIR="$PWD"
fi

if [[ -n "$TARGET_DIR" ]]; then
  if [[ -f "$TARGET_DIR/user/custom.js" && -f "$TARGET_DIR/studio/prebuilt/studio-entry.js" ]]; then
    MODE="prebuilt"
  elif [[ -d "$TARGET_DIR/node_modules/esbuild" ]]; then
    MODE="source"
  else
    MODE="source-bootstrap"
  fi
else
  MODE="remote-clone"
  TARGET_DIR="$INSTALL_DIR"
fi

CLI_ARGS=("install")
if [[ "$WITH_RULES" -eq 1 && "$NO_RULES" -eq 0 ]]; then
  CLI_ARGS+=("--with-rules")
fi
if [[ "$NO_RULES" -eq 1 ]]; then
  CLI_ARGS+=("--no-rules")
fi
if [[ "$NO_AUTO_RELAUNCH" -eq 1 ]]; then
  CLI_ARGS+=("--no-auto-relaunch")
elif [[ "$AUTO_RELAUNCH" -eq 1 ]]; then
  CLI_ARGS+=("--auto-relaunch")
fi
if [[ "$PREVIEW" -eq 1 ]]; then
  CLI_ARGS+=("--preview")
fi
if [[ "$FORCE" -eq 1 ]]; then
  CLI_ARGS+=("--force")
fi

resolve_stable_tag() {
  local target_dir="$1"
  local repo_url="$2"
  "$NODE_BIN" --input-type=module - "$target_dir" "$repo_url" <<'EOF'
import { execFileSync } from 'node:child_process';

const repoUrl = process.argv[3] || '';
const ENV_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const STABLE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

const envTag = String(process.env.AGY_STUDIO_RELEASE_TAG || '').trim();
if (ENV_TAG_RE.test(envTag)) {
  process.stdout.write(`${envTag}\n`);
  process.exit(0);
}

const ghMatch = repoUrl.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
if (ghMatch && typeof fetch === 'function') {
  try {
    const apiUrl = `https://api.github.com/repos/${ghMatch[1]}/${ghMatch[2]}/releases/latest`;
    const res = await fetch(apiUrl, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agy-studio-installer' },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const data = await res.json();
      const tag = String(data?.tag_name || '').trim();
      if (!data?.draft && !data?.prerelease && STABLE_TAG_RE.test(tag)) {
        process.stdout.write(`${tag}\n`);
        process.exit(0);
      }
    }
  } catch {}
}

let lsOut = '';
try {
  lsOut = execFileSync('git', ['ls-remote', '--tags', '--refs', repoUrl, 'refs/tags/v*'], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
} catch {}

const parsed = [];
for (const line of lsOut.split(/\r?\n/)) {
  const m = line.trim().match(/\trefs\/tags\/(v(\d+)\.(\d+)\.(\d+))$/);
  if (!m) continue;
  const tag = m[1];
  parsed.push({ tag, major: Number(m[2]), minor: Number(m[3]), patch: Number(m[4]) });
}
parsed.sort((a, b) => (b.major - a.major) || (b.minor - a.minor) || (b.patch - a.patch));
if (parsed[0]) {
  process.stdout.write(`${parsed[0].tag}\n`);
  process.exit(0);
}
process.exit(1);
EOF
}

sync_git_channel() {
  local target_dir="$1"
  local repo_url="$2"
  local channel="$3"
  if [[ -n "$(git -C "$target_dir" status --porcelain)" ]]; then
    if [[ "$FORCE" -eq 1 ]]; then
      echo "Stashing local uncommitted changes in $target_dir (--force)..."
      git -C "$target_dir" stash push -u -m "agy-studio-installer-autostash"
    else
      echo "Error: $target_dir has local uncommitted changes. Commit/stash them or re-run with --force." >&2
      exit 1
    fi
  fi
  git -C "$target_dir" fetch --prune origin main
  if [[ "$channel" == "edge" ]]; then
    echo "Switching $target_dir to edge channel (origin/main)..."
    git -C "$target_dir" checkout -B main origin/main
  else
    local stable_tag=""
    if ! stable_tag="$(resolve_stable_tag "$target_dir" "$repo_url")" || [[ -z "$stable_tag" ]]; then
      echo "Error: could not resolve latest stable release tag from $repo_url (pass --channel edge to track main)." >&2
      exit 1
    fi
    echo "Switching $target_dir to stable release $stable_tag..."
    git -C "$target_dir" fetch --prune origin "refs/tags/$stable_tag:refs/tags/$stable_tag"
    git -C "$target_dir" checkout --detach "refs/tags/$stable_tag"
  fi
}

if [[ "$SHOW_PLAN" -eq 1 ]]; then
  if [[ -f "$TARGET_DIR/studio/cli.mjs" ]]; then
    PLAN_ARGS=("plan" "--platform" "darwin" "--channel" "$CHANNEL" "--mode" "$MODE" "--dir" "$TARGET_DIR")
    if [[ "$WITH_RULES" -eq 1 && "$NO_RULES" -eq 0 ]]; then PLAN_ARGS+=("--with-rules"); fi
    if [[ "$NO_RULES" -eq 1 ]]; then PLAN_ARGS+=("--no-rules"); fi
    if [[ "$NO_AUTO_RELAUNCH" -eq 1 ]]; then PLAN_ARGS+=("--no-auto-relaunch"); fi
    "$NODE_BIN" "$TARGET_DIR/studio/cli.mjs" "${PLAN_ARGS[@]}"
  else
    FAST_IO_STATUS="off (opt-in)"
    if [[ "$WITH_RULES" -eq 1 && "$NO_RULES" -eq 0 ]]; then FAST_IO_STATUS="enabled"; fi
    RELAUNCH_STATUS="enabled"
    if [[ "$NO_AUTO_RELAUNCH" -eq 1 ]]; then RELAUNCH_STATUS="disabled (shortcut/manual CDP only)"; fi
    cat <<EOF
AGY Studio Install Plan (darwin, channel=$CHANNEL, mode=$MODE)
Install directory: $TARGET_DIR
Options: fast-io plugin=$FAST_IO_STATUS | codex plugin=off (opt-in) | auto-relaunch=$RELAUNCH_STATUS

Will create / manage:
  + ~/.gemini/antigravity/anti-claude/ — AGY Studio runtime bundles (custom.js/css), prefs, and local state
  + ~/Library/LaunchAgents/com.antigravity.anti-claude.daemon.plist — User-level LaunchAgent running core/daemon.mjs on loopback CDP
  + ~/.gemini/config/plugins/maga-{opus-gate,auto-compact,git-workflow,anchors,fleet}/ — 5 managed Antigravity hook/skill/agent plugins (synced idempotently)
EOF
    if [[ "$WITH_RULES" -eq 1 && "$NO_RULES" -eq 0 ]]; then
      echo "  + ~/.gemini/config/plugins/maga-fast-io/ — Optional fast-io & progress rhythm rules plugin (--with-rules / -WithRules)"
    fi
    cat <<EOF

Optional opt-in plugins (off by default):
  ? ~/.gemini/config/plugins/maga-fast-io/ — Opt-in via --with-rules / -WithRules ($([[ "$WITH_RULES" -eq 1 && "$NO_RULES" -eq 0 ]] && echo enabled || echo off))
  ? ~/.gemini/config/plugins/maga-codex/ — Opt-in via Settings (codexPluginEnabled; reuses ~/.codex/ auth without copying secrets) (off)
EOF
    cat <<'EOF'

Will NEVER modify:
  - /Applications/Antigravity.app · Antigravity.exe · app.asar — 0 bytes modified; official signatures and auto-updates stay intact
  - ~/.gemini/config/config.json — Strictly read-only (never writes userSettings or permission grants)
  - ~/.gemini/antigravity/antigravity_state.pbtxt — Strictly read-only on install and upgrade
  - ~/.gemini/AGENTS.md — Untouched on fresh install (optional fast-io rules install as plugin maga-fast-io; legacy block auto-stripped on upgrade/uninstall)
  - ~/.gemini/antigravity/conversations/*.db — Read-only local telemetry; zero remote upload and zero CoT exfiltration

Runtime & restart notes:
  * Attaches to Antigravity Desktop at runtime via local CDP (--remote-debugging-port=0).
  * Cold-boot auto-relaunch only touches fresh launches (<= 35s old, graceful close) and can be disabled persistently with --no-auto-relaunch / -NoAutoRelaunch.
  * Cleanly reversible anytime via bash ./uninstall.sh (macOS) or .\uninstall.ps1 (Windows).
EOF
  fi
  exit 0
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] os=Darwin"
  echo "[dry-run] channel=$CHANNEL"
  echo "[dry-run] node=$NODE_BIN ($("$NODE_BIN" -v))"
  echo "[dry-run] mode=$MODE"
  echo "[dry-run] targetDir=$TARGET_DIR"
  NPM_BOOT_CMD="npm install --no-audit --no-fund"
  if [[ "$MODE" == "remote-clone" || -f "$TARGET_DIR/package-lock.json" ]]; then
    NPM_BOOT_CMD="npm ci --no-audit --no-fund"
  fi
  CHANNEL_STEP="git -C \"$TARGET_DIR\" checkout --detach <latest-stable-tag>"
  if [[ "$CHANNEL" == "edge" ]]; then
    CHANNEL_STEP="git -C \"$TARGET_DIR\" checkout -B main origin/main"
  fi
  case "$MODE" in
    prebuilt)
      echo "[dry-run] exec: MAGA_USE_PREBUILT=1 \"$NODE_BIN\" studio/cli.mjs ${CLI_ARGS[*]}"
      ;;
    source)
      echo "[dry-run] exec: \"$NODE_BIN\" studio/cli.mjs ${CLI_ARGS[*]}"
      ;;
    source-bootstrap)
      echo "[dry-run] exec: $NPM_BOOT_CMD && \"$NODE_BIN\" studio/cli.mjs ${CLI_ARGS[*]}"
      ;;
    remote-clone)
      echo "[dry-run] exec: git clone \"$REPO_URL\" \"$TARGET_DIR\" && $CHANNEL_STEP && cd \"$TARGET_DIR\" && $NPM_BOOT_CMD && \"$NODE_BIN\" studio/cli.mjs ${CLI_ARGS[*]}"
      ;;
  esac
  exit 0
fi

if [[ "$MODE" == "remote-clone" ]]; then
  command -v git >/dev/null 2>&1 || { echo "Error: git is required for remote install." >&2; exit 1; }
  if [[ -d "$TARGET_DIR/.git" ]]; then
    echo "Updating existing AGY Studio clone at $TARGET_DIR..."
  else
    mkdir -p "$(dirname "$TARGET_DIR")"
    echo "Cloning AGY Studio into $TARGET_DIR..."
    git clone "$REPO_URL" "$TARGET_DIR"
  fi
  sync_git_channel "$TARGET_DIR" "$REPO_URL" "$CHANNEL"
  if [[ -f "$TARGET_DIR/user/custom.js" && -f "$TARGET_DIR/studio/prebuilt/studio-entry.js" ]]; then
    MODE="prebuilt"
  elif [[ -d "$TARGET_DIR/node_modules/esbuild" ]]; then
    MODE="source"
  else
    MODE="source-bootstrap"
  fi
elif [[ "$CHANNEL_EXPLICIT" -eq 1 && -d "$TARGET_DIR/.git" ]]; then
  command -v git >/dev/null 2>&1 || { echo "Error: git is required to switch release channels." >&2; exit 1; }
  sync_git_channel "$TARGET_DIR" "$REPO_URL" "$CHANNEL"
  if [[ -f "$TARGET_DIR/user/custom.js" && -f "$TARGET_DIR/studio/prebuilt/studio-entry.js" ]]; then
    MODE="prebuilt"
  elif [[ -d "$TARGET_DIR/node_modules/esbuild" ]]; then
    MODE="source"
  else
    MODE="source-bootstrap"
  fi
fi

cd "$TARGET_DIR"

if [[ "$MODE" == "prebuilt" ]]; then
  MAGA_USE_PREBUILT=1 "$NODE_BIN" studio/cli.mjs "${CLI_ARGS[@]}"
elif [[ "$MODE" == "source-bootstrap" ]]; then
  command -v npm >/dev/null 2>&1 || { echo "Error: npm is required to install build dependencies (esbuild)." >&2; exit 1; }
  echo "Installing build dependencies (esbuild)..."
  if [[ -f "$TARGET_DIR/package-lock.json" ]]; then
    npm ci --no-audit --no-fund
  else
    npm install --no-audit --no-fund
  fi
  "$NODE_BIN" studio/cli.mjs "${CLI_ARGS[@]}"
else
  "$NODE_BIN" studio/cli.mjs "${CLI_ARGS[@]}"
fi

if [[ "$NO_AUTO_RELAUNCH" -eq 1 ]]; then
  echo "Done. Auto-relaunch is disabled; launch Antigravity with --remote-debugging-port=0 when you want AGY Studio attached. Run 'node \"$TARGET_DIR/studio/cli.mjs\" doctor' to verify."
else
  echo "Done. Restart Antigravity once if it is already open without CDP (subsequent cold launches attach automatically). Run 'node \"$TARGET_DIR/studio/cli.mjs\" doctor' to verify."
fi
