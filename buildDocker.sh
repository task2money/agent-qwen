#!/usr/bin/env bash
# Build (and optionally push) the qwen-agent image.
#
# Usage:
#   ./buildDocker.sh                                   # local load: qwen-ide:local
#   DOCKER_PUSH=1 ./buildDocker.sh                     # push linux/amd64 to the default ACR repo
#   DOCKER_PUSH=1 DOCKER_PLATFORMS=all ./buildDocker.sh  # amd64 + arm64
#   DOCKER_REGISTRY_REPOSITORY=registry.example.com/ns/qwen-ide DOCKER_PUSH=1 ./buildDocker.sh
#
# Env:
#   DOCKER_PUSH=1              push instead of --load
#   DOCKER_PLATFORMS           default linux/amd64; "all" expands to linux/amd64,linux/arm64
#   DOCKER_REGISTRY_REPOSITORY default crpi-...cn-hongkong.personal.cr.aliyuncs.com/daydaymoney/qwen-ide
#   DOCKER_IMAGE               local image ref (default qwen-ide:local)
#   DOCKER_TAG                 explicit version suffix (default UTC timestamp)
#   QWEN_CODE_VERSION          npm version of @qwen-code/qwen-code (default Dockerfile ARG)
#   NPM_REGISTRY               optional npm mirror
#   ENABLE_CODE_SERVER         1 to bundle code-server
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

DO_PUSH="${DOCKER_PUSH:-0}"
for arg in "$@"; do
  case "$arg" in
    --push) DO_PUSH=1 ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  esac
done

IMAGE="${DOCKER_IMAGE:-qwen-ide:local}"
REGISTRY_REPO="${DOCKER_REGISTRY_REPOSITORY:-crpi-072yxtdg2bzlynb0.cn-hongkong.personal.cr.aliyuncs.com/daydaymoney/qwen-ide}"
RAW_PLATFORMS="${DOCKER_PLATFORMS:-linux/amd64}"
case "$(printf '%s' "$RAW_PLATFORMS" | tr '[:upper:]' '[:lower:]')" in
  all) PLATFORMS="linux/amd64,linux/arm64" ;;
  *) PLATFORMS="$RAW_PLATFORMS" ;;
esac

command -v docker >/dev/null 2>&1 || { echo "[buildDocker] docker not found" >&2; exit 1; }
docker buildx version >/dev/null 2>&1 || { echo "[buildDocker] docker buildx required" >&2; exit 1; }

TS="${DOCKER_TAG:-$(date -u +%Y-%m-%d_%H-%M)}"
BUILD_ARGS=( -f "$SCRIPT_DIR/Dockerfile" --build-arg "BASE_IMAGE=${DOCKER_BASE_IMAGE:-public.ecr.aws/docker/library/node:22-bookworm-slim}" )
[[ -n "${QWEN_CODE_VERSION:-}" ]] && BUILD_ARGS+=( --build-arg "QWEN_CODE_VERSION=${QWEN_CODE_VERSION}" )
[[ -n "${NPM_REGISTRY:-}" ]] && BUILD_ARGS+=( --build-arg "NPM_REGISTRY=${NPM_REGISTRY}" )
[[ -n "${ENABLE_CODE_SERVER:-}" ]] && BUILD_ARGS+=( --build-arg "ENABLE_CODE_SERVER=${ENABLE_CODE_SERVER}" )
BX=( docker buildx build --provenance=false --sbom=false )

if [ "$DO_PUSH" = "1" ]; then
  base="${REGISTRY_REPO%/}"
  IFS=',' read -ra PLAT_ARR <<< "$PLATFORMS"
  for plat in "${PLAT_ARR[@]}"; do
    plat="$(printf '%s' "$plat" | tr -d '[:space:]')"
    case "$plat" in
      linux/amd64) slug=x86_64 ;;
      linux/arm64) slug=arm64 ;;
      *) echo "[buildDocker] unsupported platform: $plat" >&2; exit 1 ;;
    esac
    ref_ts="${base}:${slug}-${TS}"
    ref_latest="${base}:${slug}-latest"
    echo "[buildDocker] build+push: $ref_ts and $ref_latest ($plat)" >&2
    "${BX[@]}" "${BUILD_ARGS[@]}" --platform "$plat" -t "$ref_ts" -t "$ref_latest" --push "$SCRIPT_DIR"
  done
  echo "[buildDocker] pushed: ${base}:<arch>-${TS} and <arch>-latest" >&2
  exit 0
fi

if [[ "$PLATFORMS" == *","* ]]; then
  echo "[buildDocker] multiple platforms without push; falling back to the host platform" >&2
  case "$(uname -m)" in
    arm64|aarch64) PLATFORMS=linux/arm64 ;;
    *) PLATFORMS=linux/amd64 ;;
  esac
fi
echo "[buildDocker] local build: $IMAGE ($PLATFORMS)" >&2
"${BX[@]}" "${BUILD_ARGS[@]}" --platform "$PLATFORMS" -t "$IMAGE" --load "$SCRIPT_DIR"
echo "[buildDocker] built: $IMAGE" >&2
