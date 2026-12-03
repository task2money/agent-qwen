#!/usr/bin/env bash
# Container entrypoint: optional code-server, then the qwen-agent control plane.
set -euo pipefail

mkdir -p "${STATE_ROOT:-/app/onlineProject_state}" "${LAYERS_ROOT:-/app/onlineProject/layers}" "${QWEN_HOME:-/app/qwen-home}"

if [ "${CODE_SERVER_ENABLED:-0}" = "1" ] && command -v code-server >/dev/null 2>&1; then
  CODE_SERVER_PORT="${CODE_SERVER_PORT:-8888}"
  CODE_SERVER_WORKDIR="${CODE_SERVER_WORKDIR:-/app}"
  echo "[qwen-agent] starting code-server on 0.0.0.0:${CODE_SERVER_PORT}" >&2
  code-server \
    --bind-addr "0.0.0.0:${CODE_SERVER_PORT}" \
    --auth none \
    --disable-telemetry \
    "${CODE_SERVER_WORKDIR}" >&2 &
fi

exec node /app/src/server.mjs
