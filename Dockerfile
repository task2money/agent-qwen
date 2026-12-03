# Qwen Agent SaaS container image.
#
# Ships:
#   - Node 22 runtime (qwen-code requires >= 22)
#   - qwen-code CLI from npm (headless agent runtime)
#   - Express control plane on :8765 (src/)
#   - /app/imageSkills.yaml + /app/autoRunStep.md extracted by the provider market
#
# Build/push:
#   DOCKER_PUSH=1 ./buildDocker.sh
#   DOCKER_REGISTRY_REPOSITORY=<registry>/<ns>/qwen-ide DOCKER_PUSH=1 ./buildDocker.sh

ARG BASE_IMAGE=public.ecr.aws/docker/library/node:22-bookworm-slim
FROM ${BASE_IMAGE}

ARG DEBIAN_FRONTEND=noninteractive
# Optional npm mirror for mainland builds (e.g. https://registry.npmmirror.com).
ARG NPM_REGISTRY=
ARG QWEN_CODE_VERSION=0.29.3
# Optional code-server (IDE). Leave 0 for the agent-only image.
ARG ENABLE_CODE_SERVER=0
ARG CODE_SERVER_VERSION=4.96.4

RUN set -eux; \
    if [ -n "${NPM_REGISTRY}" ]; then npm config set registry "${NPM_REGISTRY}"; fi; \
    npm config set fetch-retries 10; \
    npm config set fetch-retry-mintimeout 20000; \
    npm config set fetch-retry-maxtimeout 180000; \
    npm install -g "@qwen-code/qwen-code@${QWEN_CODE_VERSION}"; \
    qwen --version

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ca-certificates curl git openssh-client ripgrep diffutils \
    ; \
    apt-get clean; rm -rf /var/lib/apt/lists/*

# code-server is optional. Fetch the release tarball when explicitly enabled.
RUN set -eux; \
    if [ "${ENABLE_CODE_SERVER}" = "1" ]; then \
      arch="$(dpkg --print-architecture)"; \
      case "$arch" in amd64) cs_arch=amd64 ;; arm64) cs_arch=arm64 ;; *) echo "unsupported arch $arch"; exit 1 ;; esac; \
      mkdir -p /opt/code-server; \
      curl -fsSL "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-${cs_arch}.tar.gz" \
        | tar xz -C /opt/code-server --strip-components=1; \
      ln -sf /opt/code-server/bin/code-server /usr/local/bin/code-server; \
      code-server --version; \
    fi

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY imageSkills.yaml /app/imageSkills.yaml
COPY autoRunStep.md /app/autoRunStep.md
COPY docker/qwen-entrypoint.sh /usr/local/bin/qwen-entrypoint.sh
RUN chmod 0755 /usr/local/bin/qwen-entrypoint.sh

ENV NODE_ENV=production \
    PORT=8765 \
    QWEN_HOME=/app/qwen-home \
    STATE_ROOT=/app/onlineProject_state \
    LAYERS_ROOT=/app/onlineProject/layers \
    QWEN_CODE_UNATTENDED_RETRY=1 \
    CODE_SERVER_ENABLED=0

RUN mkdir -p /app/qwen-home /app/onlineProject_state /app/onlineProject/layers
WORKDIR /app

EXPOSE 8765
ENTRYPOINT ["/usr/local/bin/qwen-entrypoint.sh"]
