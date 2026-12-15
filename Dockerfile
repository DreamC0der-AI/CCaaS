# CCaaS: Claude Code + the CCaaS server in one sandbox image.
# Builds for linux/arm64 and linux/amd64 (see ./ccaas build-multiarch).

FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY scripts ./scripts
COPY server ./server
COPY console ./console
COPY applications ./applications
RUN npm run typecheck && npm run build

FROM node:22-bookworm-slim
# Tools Claude Code commonly reaches for inside a session. pip installs go to the
# home volume (PIP_USER), since the root filesystem is read-only.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git jq less openssh-client procps ripgrep unzip zip \
      python3 python3-pip python3-venv \
      bubblewrap socat \
 && rm -rf /var/lib/apt/lists/*

# A headless browser, so a session can render a page or chart to an image or PDF and
# look at its own work. Fonts: Latin, Chinese/Japanese/Korean, emoji.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium fonts-liberation fonts-noto-cjk fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && npm cache clean --force

COPY --from=build /src/dist /opt/ccaas
COPY docker/entrypoint.sh /opt/ccaas/entrypoint.sh

# The users. The server runs as "ccaas" and keeps /data to itself. Claude Code runs as
# "node" (uid 1000) for the owner's sessions, with /home/node and /workspace, and as a
# user of its own for each client token (c20001 ... c24999, given out by the server),
# with a home and a workspace under /spaces. "claude-login" keeps the Claude Code login
# in /spaces/login, where no turn can read it. The entrypoint starts as root only to set
# this up (see entrypoint.sh). The five directories are the only writable places;
# compose mounts volumes on them.
RUN useradd --system --uid 990 --user-group --home-dir /data --shell /usr/sbin/nologin ccaas \
 && useradd --system --uid 991 --user-group --home-dir /spaces/login --shell /bin/bash claude-login \
 && for id in $(seq 20001 24999); do \
      echo "c$id:x:$id:$id::/spaces/c$id/home:/bin/bash" >> /etc/passwd; \
      echo "c$id:x:$id:" >> /etc/group; \
    done \
 && mkdir -p /data /backups /workspace /spaces/login \
 && chown ccaas:ccaas /data /backups /spaces && chmod 700 /data /backups && chmod 771 /spaces \
 && chown claude-login:claude-login /spaces/login && chmod 700 /spaces/login \
 && chown node:node /workspace && chmod 700 /workspace /home/node
COPY docker/claude-login.sh docker/owner-shell.sh docker/restore.sh docker/apparmor-ccaas docker/seccomp-ccaas.json /opt/ccaas/
ENV HOME=/home/node \
    NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    CCAAS_DATA_DIR=/data \
    CCAAS_BACKUP_DIR=/backups \
    CCAAS_WORKSPACE_DIR=/workspace \
    CCAAS_SPACES_DIR=/spaces \
    CCAAS_APPS_DIR=/apps \
    CCAAS_WEB_DIR=/opt/ccaas/web \
    DISABLE_AUTOUPDATER=1 \
    CHROME_BIN=/usr/bin/chromium \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_SKIP_DOWNLOAD=1 \
    PIP_USER=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    PATH=/home/node/.local/bin:$PATH
WORKDIR /workspace
VOLUME ["/home/node", "/data", "/backups", "/workspace", "/spaces"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD curl -fsS http://127.0.0.1:8787/api/v1/health || exit 1
ENTRYPOINT ["/opt/ccaas/entrypoint.sh"]
CMD ["node", "/opt/ccaas/server.js"]
