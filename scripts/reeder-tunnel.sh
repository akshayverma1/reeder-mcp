#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
credentials="$PWD/build/reeder-credentials"
case "${1:-}" in
  build-credentials)
    mkdir -p build
    xcrun swiftc -module-cache-path "$PWD/build/module-cache" native/TunnelCredentials.swift -o "$credentials"
    exit
    ;;
esac
if [[ ! -x "$credentials" ]]; then
    printf 'Build the credentials utility with %s build-credentials.\n' "$0" >&2
    exit 1
fi
read_runtime_key() {
  local runtime_key
  printf 'OpenAI runtime API key (hidden): ' >&2
  IFS= read -rs runtime_key
  printf '\n' >&2
  printf '%s' "$runtime_key" | "$credentials" save-runtime
}

case "${1:-}" in
  configure)
    printf 'Reeder tunnel ID from OpenAI Platform: ' >&2
    IFS= read -r tunnel_id
    if [[ ! "$tunnel_id" =~ ^tunnel_[A-Za-z0-9_]+$ ]]; then
      printf 'Enter the full tunnel ID shown in OpenAI Platform. It starts with tunnel_.\n' >&2
      exit 2
    fi
    umask 077
    config="$HOME/Library/Application Support/ReederMCP"
    mkdir -p "$config"
    temporary="$(mktemp "$config/.tunnel-id.XXXXXXXX")"
    trap 'rm -f "$temporary"' EXIT
    printf '%s\n' "$tunnel_id" > "$temporary"
    read_runtime_key
    mv "$temporary" "$config/tunnel-id"
    printf 'Reeder tunnel configuration saved.\n'
    ;;
  save-runtime-key)
    read_runtime_key
    ;;
  serve)
    export REEDER_MCP_TOKEN
    REEDER_MCP_TOKEN="$("$credentials" local)"
    if [[ -f "$HOME/Library/Application Support/ReederMCP/management-enabled" ]]; then
      export REEDER_ENABLE_MANAGEMENT="${REEDER_ENABLE_MANAGEMENT:-1}"
    fi
    exec "${REEDER_NODE:-node}" src/server.js
    ;;
  run|doctor)
    tunnel_id="${2:-}"
    if [[ -z "$tunnel_id" && -r "$HOME/Library/Application Support/ReederMCP/tunnel-id" ]]; then
      IFS= read -r tunnel_id < "$HOME/Library/Application Support/ReederMCP/tunnel-id"
    fi
    if [[ -z "$tunnel_id" && -r build/reeder.tunnel-id ]]; then
      IFS= read -r tunnel_id < build/reeder.tunnel-id
    fi
    if [[ ! "$tunnel_id" =~ ^tunnel_[A-Za-z0-9_]+$ ]]; then
      printf 'Pass the Reeder tunnel ID from OpenAI Platform.\n' >&2
      exit 2
    fi
    export CONTROL_PLANE_API_KEY REEDER_MCP_AUTHORIZATION
    CONTROL_PLANE_API_KEY="$("$credentials" runtime)"
    REEDER_MCP_AUTHORIZATION="Bearer $("$credentials" local)"
    health_port="${REEDER_TUNNEL_HEALTH_PORT:-38472}"
    # Doctor opens a test listener while the real service may still be
    # running. Let macOS pick an available loopback port for its check.
    if [[ "$1" == doctor ]]; then health_port=0; fi
    options=(--control-plane.tunnel-id "$tunnel_id"
      --mcp.server-url="http://127.0.0.1:${REEDER_MCP_PORT:-38471}/mcp"
      --mcp.extra-headers="Authorization: env:REEDER_MCP_AUTHORIZATION"
      --mcp.discovery-extra-headers="Authorization: env:REEDER_MCP_AUTHORIZATION"
      --mcp.oauth-discovery=disabled --health.listen-addr="127.0.0.1:$health_port")
    if [[ "$1" == doctor ]]; then
      exec "${REEDER_TUNNEL_CLIENT:-tunnel-client}" doctor "${options[@]}" --explain
    fi
    exec "${REEDER_TUNNEL_CLIENT:-tunnel-client}" run "${options[@]}" \
      --mcp.startup-wait-timeout=2m --log.format=struct-text \
      --log.level="${REEDER_TUNNEL_LOG_LEVEL:-warn}"
    ;;
  *)
    printf 'Usage: %s build-credentials | configure | save-runtime-key | serve | doctor [TUNNEL_ID] | run [TUNNEL_ID]\n' "$0" >&2
    exit 2
    ;;
esac
