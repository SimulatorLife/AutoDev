#!/usr/bin/env bash
set -euo pipefail

# Process-dispatch shim. opencli lifecycle and optional-provider policy live in the
# typed platform owner.
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
codex_home="${CODEX_HOME:-$HOME/.codex}"
source_root="${AUTODEV_REPO_ROOT:-$script_dir/..}"
module="${AUTODEV_OPENCLI_ENSURE_MODULE:-$codex_home/src/platform/opencli-ensure.ts}"
[[ -f "$module" ]] || module="$source_root/runtime/src/platform/opencli-ensure.ts"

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
node_bin="$(resolve_node)" || { echo "ensure-autodev-opencli-proxy: node not found" >&2; exit 127; }
[[ -f "$module" ]] || { echo "ensure-autodev-opencli-proxy: opencli-ensure module not found: $module" >&2; exit 1; }
exec "$node_bin" "$module"
