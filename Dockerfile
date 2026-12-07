# CCaaS: Claude Code + the CCaaS server in one sandbox image.
# Builds for linux/arm64 and linux/amd64 (see ./ccaas build-multiarch).

FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY scripts ./scripts
COPY server ./server
COPY web ./web
RUN npm run typecheck && npm run build

FROM node:22-bookworm-slim
# Tools Claude Code commonly reaches for inside a session. pip installs go to the
# home volume (PIP_USER), since the root filesystem is read-only.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git jq less openssh-client procps ripgrep unzip zip \
      python3 python3-pip python3-venv \
 && rm -rf /var/lib/apt/lists/*

ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && npm cache clean --force

COPY --from=build /src/dist /opt/ccaas

# Everything runs as the unprivileged "node" user (uid 1000). The three
# directories below are the only writable places; compose mounts volumes on them.
RUN mkdir -p /data /workspace && chown node:node /data /workspace
USER node
ENV HOME=/home/node \
    NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    CCAAS_DATA_DIR=/data \
    CCAAS_WORKSPACE_DIR=/workspace \
    CCAAS_WEB_DIR=/opt/ccaas/web \
    DISABLE_AUTOUPDATER=1 \
    PIP_USER=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    PATH=/home/node/.local/bin:$PATH
WORKDIR /workspace
VOLUME ["/home/node", "/data", "/workspace"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD curl -fsS http://127.0.0.1:8787/api/health || exit 1
CMD ["node", "/opt/ccaas/server.js"]
