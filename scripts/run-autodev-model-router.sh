#!/usr/bin/env bash
set -euo pipefail

codex_home="${CODEX_HOME:-$HOME/.codex}"

# Resolve the publication link once so ingress and worker come from one release.
release_router="$(cd -P -- "$codex_home/src/router" 2>/dev/null && pwd -P || true)"
resolved_codex_home="$(cd -P -- "$codex_home" 2>/dev/null && pwd -P || true)"
release_dir="${release_router%/router}"
generation_dir="${release_dir##*/}"
server_script="$release_router/server.ts"
ingress_script="$release_router/ingress-main.ts"
if [[ -z "$resolved_codex_home" || "$release_router" != "$resolved_codex_home/$generation_dir/router" ]] \
  || [[ ! "$generation_dir" =~ ^\.src-[0-9a-f]{16}$ ]] \
  || [[ ! -f "$server_script" || -L "$server_script" || ! -f "$ingress_script" || -L "$ingress_script" ]]; then
  echo "run-autodev-model-router: no complete published Runtime release under $codex_home/src; run the AutoDev installer" >&2
  exit 1
fi

resolve_ingress_dir() {
  local LC_ALL=C
  local preferred="$codex_home/run/router-ingress"
  if [[ ${#preferred} -le 76 ]]; then
    printf '%s\n' "$preferred"
    return 0
  fi
  local digest=""
  if command -v shasum >/dev/null 2>&1; then
    digest="$(printf '%s' "$preferred" | shasum -a 256 | awk '{print substr($1, 1, 16)}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    digest="$(printf '%s' "$preferred" | sha256sum | awk '{print substr($1, 1, 16)}')"
  fi
  if [[ -n "$digest" ]]; then
    printf '/tmp/autodev-router-ingress-%s\n' "$digest"
    return 0
  fi
  printf '%s\n' "$preferred"
}

ingress_dir="$(resolve_ingress_dir)"
ingress_token_file="$ingress_dir/control-token"
if [[ ! -f "$ingress_token_file" || -L "$ingress_token_file" || ! -r "$ingress_token_file" ]]; then
  echo "run-autodev-model-router: the installer-provisioned Router control secret is missing or invalid; run the AutoDev installer" >&2
  exit 1
fi

# Load router settings and out-of-repository OpenLIT secrets. The generated
# secret file contains only shell-safe hex values and is mode 0600.
explicit_minimax_api_key="${MINIMAX_API_KEY:-}"
if [[ -f "$codex_home/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$codex_home/.env"
  set +a
fi
if [[ -n "$explicit_minimax_api_key" ]]; then
  export MINIMAX_API_KEY="$explicit_minimax_api_key"
elif [[ -z "${MINIMAX_API_KEY:-}" && "${AUTODEV_DISABLE_KEYCHAIN:-0}" != "1" ]] \
  && [[ "$(uname -s)" == "Darwin" && -x /usr/bin/security ]]; then
  keychain_account="${USER:-$(id -un)}"
  minimax_keychain_value="$(
    /usr/bin/security find-generic-password -a "$keychain_account" -s MINIMAX_API_KEY -w ${AUTODEV_KEYCHAIN_FILE:+"$AUTODEV_KEYCHAIN_FILE"} 2>/dev/null ||
      /usr/bin/security find-generic-password -s MINIMAX_API_KEY -w ${AUTODEV_KEYCHAIN_FILE:+"$AUTODEV_KEYCHAIN_FILE"} 2>/dev/null ||
      true
  )"
  if [[ -n "$minimax_keychain_value" ]]; then
    export MINIMAX_API_KEY="$minimax_keychain_value"
  fi
  unset minimax_keychain_value keychain_account
fi
unset explicit_minimax_api_key
openlit_secret_file="${AUTODEV_OPENLIT_SECRET_FILE:-$codex_home/openlit-secrets.env}"
unset AUTODEV_PLAYTEST_CONTROL_API_TOKEN
if [[ -f "$openlit_secret_file" ]]; then
  read_openlit_secret() {
    local name="$1"
    awk -F= -v key="$name" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$openlit_secret_file"
  }
  OPENLIT_OTLP_API_KEY="$(read_openlit_secret OPENLIT_OTLP_API_KEY)"
  AUTODEV_CONTROL_API_TOKEN="$(read_openlit_secret AUTODEV_CONTROL_API_TOKEN)"
  AUTODEV_PLAYTEST_CONTROL_API_TOKEN="$(read_openlit_secret AUTODEV_PLAYTEST_CONTROL_API_TOKEN)"
  export AUTODEV_CONTROL_API_TOKEN
fi

# The Playtesting service credential is deliberately separate from the
# Console's general Control API credential. Keep it in the router process only,
# bound to the run-control role the operator configured in
# AUTODEV_PLAYTEST_CONTROL_API_ROLE (validator, root or operator); without one
# it is not exported at all. The player never holds it. Never publish it to the
# launchd user environment or the Console.
if [[ "${AUTODEV_PLAYTEST_CONTROL_API_TOKEN:-}" =~ ^[0-9a-f]{64}$ && "${AUTODEV_PLAYTEST_CONTROL_API_ROLE:-}" =~ ^(validator|root|operator)$ ]]; then
  export AUTODEV_PLAYTEST_CONTROL_API_TOKEN
  export AUTODEV_PLAYTEST_CONTROL_API_ROLE
  export AUTODEV_PLAYTEST_CONTROL_API_ACTOR="autodev-playtesting-runtime"
  export AUTODEV_CONTROL_API_BASE_URL="${AUTODEV_CONTROL_API_BASE_URL:-http://127.0.0.1:${AUTODEV_CONTROL_API_LISTEN_PORT:-4101}}"
else
  unset AUTODEV_PLAYTEST_CONTROL_API_TOKEN
  unset AUTODEV_PLAYTEST_CONTROL_API_ACTOR
  unset AUTODEV_PLAYTEST_CONTROL_API_ROLE
fi

export AUTODEV_CONTROL_API_LISTEN_HOST="${AUTODEV_CONTROL_API_LISTEN_HOST:-0.0.0.0}"
export AUTODEV_CONTROL_API_LISTEN_PORT="${AUTODEV_CONTROL_API_LISTEN_PORT:-4101}"

# The agents export their telemetry to OpenLIT. Publish the same endpoint and
# key to the router and the GUI launchd domain so both Codex's exporters and
# the router's own spans reach the protected first-party receiver. No secret
# is written into config.toml/plist.
otlp_api_key="${OPENLIT_OTLP_API_KEY:-}"
if [[ ${#otlp_api_key} -lt 32 ]]; then
  echo "run-autodev-model-router: the OpenLIT OTLP key is required" >&2
  exit 1
fi
export OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:4318"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20${otlp_api_key}"
export AUTODEV_OPENLIT_OTLP_AUTH="1"
if [[ "${AUTODEV_SKIP_LAUNCHCTL:-0}" != "1" ]] \
  && command -v launchctl >/dev/null 2>&1; then
  launchctl setenv OTEL_EXPORTER_OTLP_ENDPOINT "$OTEL_EXPORTER_OTLP_ENDPOINT" 2>/dev/null || \
    echo "run-autodev-model-router: could not publish OpenLIT OTLP endpoint to launchd" >&2
  launchctl setenv OTEL_EXPORTER_OTLP_HEADERS "$OTEL_EXPORTER_OTLP_HEADERS" 2>/dev/null || \
    echo "run-autodev-model-router: could not publish OpenLIT OTLP auth to launchd" >&2
  launchctl setenv AUTODEV_OPENLIT_OTLP_AUTH "1" 2>/dev/null || \
    echo "run-autodev-model-router: could not publish OpenLIT ingress marker to launchd" >&2
fi

# launchd uses a minimal PATH; resolve the pnpm-managed Node directly.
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

NODE_BIN="$(resolve_node || true)"
if [[ -z "${NODE_BIN:-}" ]]; then
  echo "run-autodev-model-router: could not locate a node binary" >&2
  exit 127
fi

# The managed gateway derives the public XACPX socket from the installed
# CODEX_HOME. Do not let sourced dotenv or inherited test/discovery overrides
# silently move or disable the Router endpoint independently of the gateway.
export CODEX_HOME="$codex_home"
unset XACPX_ORCHESTRATION_SOCKET AUTODEV_XACPX_ORCHESTRATION_SOCKET
export AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET="$ingress_dir/control.sock"
export AUTODEV_ROUTER_RELEASES_DIRECTORY="$resolved_codex_home"
export AUTODEV_ROUTER_INITIAL_GENERATION_ID="${generation_dir#.}"
export AUTODEV_ROUTER_INITIAL_WORKER_ENTRY="$server_script"
exec "$NODE_BIN" "$ingress_script"
