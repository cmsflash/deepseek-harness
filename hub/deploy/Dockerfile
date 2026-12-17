# syntax=docker/dockerfile:1.7
# Agent Hub image. Build from the repo root:
#   docker build -f deploy/Dockerfile -t agent-hub .
# Targets:
#   hub      (default) the HTTP+WS hub server (apps/server); data in /data: hub.db, blobs/, vault.json.
#            It boots LOCKED until the owner signs in; no tokens are configured.
#   machine  the VPS as machine m_hub with claude + codex CLIs; its HOME and work live in the host's gocryptfs mount

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
WORKDIR /app

FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
# Each package builds with tsc -b; the web app builds with vite into apps/web/dist.
RUN pnpm -r --if-present build || echo 'workspace build incomplete; entrypoint falls back to src/*.ts via tsx'
RUN mkdir -p /out/web && (cp -r apps/web/dist/. /out/web/ 2>/dev/null || true)

# ---------- hub ----------
FROM base AS hub
RUN apt-get update && apt-get install -y --no-install-recommends sqlite3 ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /app /app
COPY --from=build /out/web /app/web-dist
COPY deploy/docker/entrypoint.sh /usr/local/bin/hub-entrypoint
RUN chmod +x /usr/local/bin/hub-entrypoint && mkdir -p /data && chown node:node /data && chmod 700 /data
ENV NODE_ENV=production HUB_PORT=8787 HUB_HOST=0.0.0.0 HUB_DATA_DIR=/data HUB_DB=/data/hub.db HUB_WEB_DIR=/app/web-dist
USER node
VOLUME ["/data"]
EXPOSE 8787
# /healthz answers while the hub is locked too; GET /api/auth/state tells locked from unlocked.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.HUB_PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["tini", "--", "hub-entrypoint"]
CMD ["hub"]

# ---------- machine (server as a device, m_hub) ----------
FROM hub AS machine
USER root
RUN apt-get update && apt-get install -y --no-install-recommends git ripgrep openssh-client curl procps \
 && rm -rf /var/lib/apt/lists/*
# Official CLIs. Their plan logins live under HOME, which compose points into the host's gocryptfs mount
# (/srv/agent-hub/work/home), never in the hub DB and never unencrypted on disk.
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} @openai/codex@${CODEX_VERSION} \
 && npm cache clean --force
USER node
WORKDIR /home/node
# The machine id comes from pairing (`hub-entrypoint hubd pair <code>`), not from the environment.
HEALTHCHECK NONE
CMD ["hubd"]
