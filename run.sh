#!/usr/bin/env bash
# Run agent-qwen locally in Docker.
#
#   ./run.sh                                  # build if needed, start on :8765
#   ACCESS_TOKEN=dev-local-token ./run.sh
#   STATE_DIR=/tmp/qwen-state ./run.sh
#
# For a real SaaS boot, also pass TaskApiEndPoint / COMMENT_ID / PUBLIC_IP:
#   TaskApiEndPoint='https://…/api/tenant/t/workspace/w/task/k/comment/c/cloud' \
#   ACCESS_TOKEN=… PUBLIC_IP=<host public ip> ./run.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

IMAGE="${QWEN_AGENT_IMAGE:-qwen-ide:local}"
PORT="${PORT:-8765}"
STATE_DIR="${STATE_DIR:-$SCRIPT_DIR/.run-state}"
mkdir -p "$STATE_DIR/state" "$STATE_DIR/layers" "$STATE_DIR/qwen-home"

if ! docker image inspect "$IMAGE" >/dev/null 2>&1 || [ "${QWEN_AGENT_REBUILD:-0}" = "1" ]; then
  DOCKER_IMAGE="$IMAGE" "$SCRIPT_DIR/buildDocker.sh"
fi

ARGS=(
  docker run --rm -it --init
  -p "${PORT}:8765"
  -e "ACCESS_TOKEN=${ACCESS_TOKEN:-dev-local-token}"
  -e "PORT=8765"
  -v "$STATE_DIR/state:/app/onlineProject_state"
  -v "$STATE_DIR/layers:/app/onlineProject/layers"
  -v "$STATE_DIR/qwen-home:/app/qwen-home"
)
for name in TaskApiEndPoint TASK_API_ENDPOINT BusinessApiEndPoint BUSINESS_API_ENDPOINT \
            COMMENT_ID CONTAINER_NAME PUBLIC_IP CODE_SERVER_ENABLED; do
  if [ -n "${!name:-}" ]; then ARGS+=( -e "$name=${!name}" ); fi
done
ARGS+=( "$IMAGE" )

echo "[run.sh] ${ARGS[*]}" >&2
exec "${ARGS[@]}"
