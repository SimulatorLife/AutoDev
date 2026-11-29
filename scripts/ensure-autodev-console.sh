#!/usr/bin/env bash
# ensure-autodev-console.sh — Process-dispatch shim for the Console LaunchAgent.
#
# All readiness, restart, ownership, and fallback policy lives in the typed
# Runtime platform owner (runtime/src/platform/console-ensure.ts); this shell
# layer only resolves a Node binary and exec()s the typed ensure module.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
codex_home="${CODEX_HOME:-$HOME/.codex}"
source_root="${AUTODEV_REPO_ROOT:-$script_dir/..}"
module="${AUTODEV_CONSOLE_ENSURE_MODULE:-$codex_home/src/platform/console-ensure.ts}"
[[ -f "$module" ]] || module="$source_root/runtime/src/platform/console-ensure.ts"

resolve_node() {
  # LaunchAgents carry the installer's selected binary; direct starts use pnpm's Node shim.
  if [[ -n "${AUTODEV_NODE_BIN:-}" && -x "$AUTODEV_NODE_BIN" ]]; then
    printf '%s\n' "$AUTODEV_NODE_BIN"
    return 0
  fi
  local pnpm_home="${PNPM_HOME:-$HOME/Library/pnpm}"
  if [[ -x "$pnpm_home/bin/node" ]]; then
    printf '%s\n' "$pnpm_home/bin/node"
    return 0
  fi
  return 1
}

node_bin="$(resolve_node)" || { echo "ensure-autodev-console: node not found" >&2; exit 127; }
[[ -f "$module" ]] || { echo "ensure-autodev-console: console-ensure module not found: $module" >&2; exit 1; }
exec "$node_bin" "$module"
