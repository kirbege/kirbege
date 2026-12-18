# The Kirbege hub as a container: used by compose.yaml (local, Docker or Podman) and by Render (render.yaml).
# Build from the repository root:  docker build -f apps/hub/Dockerfile -t kirbege-hub .
#                                  podman build -f apps/hub/Dockerfile -t kirbege-hub .

# --- build: compile the hub and the workspace packages it uses ---
FROM docker.io/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /src
COPY . .
RUN npm ci --ignore-scripts --no-audit --no-fund \
 && npx tsc -b apps/hub \
 # Every workspace manifest, so the runtime stage's npm ci sees the same workspaces as the lockfile.
 && mkdir /manifests \
 && find packages apps -mindepth 2 -maxdepth 2 -name package.json -exec cp --parents {} /manifests \;

# --- runtime: production dependencies of the hub only, and the compiled output ---
FROM docker.io/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
# HUB_HOST=0.0.0.0 inside the container's own network namespace, so the published port reaches it; HUB_IN_CONTAINER=1
# says so (config.ts). Who can reach the hub is decided where the port is published: compose.yaml publishes it on
# 127.0.0.1 only; with `docker run`, publish it the same way and say so (-p 127.0.0.1:8787:8787 -e
# HUB_PUBLISH_ADDRESS=127.0.0.1): without HUB_PUBLISH_ADDRESS the hub refuses to start. A deployment that serves other
# machines sets HUB_REMOTE_ACCESS=1 and an https HUB_BASE_URL (render.yaml, docs/deploy.md).
ENV NODE_ENV=production PORT=8787 HUB_DATA_DIR=/data HUB_HOST=0.0.0.0 HUB_IN_CONTAINER=1
WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=build /manifests/ ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund -w @kirbege/hub \
 && npm cache clean --force \
 # npm and yarn (and their bundled dependencies) are not needed to run the hub: remove them, and what they could expose.
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /root/.npm \
    /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
# Debian security fixes published since the base image was built (the weekly Trivy job checks what is left).
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/packages/pricing-engine/dist packages/pricing-engine/dist
COPY --from=build /src/packages/core/dist packages/core/dist
COPY --from=build /src/packages/stripe/dist packages/stripe/dist
COPY --from=build /src/apps/hub/dist apps/hub/dist
COPY apps/hub/migrations apps/hub/migrations
COPY apps/hub/static apps/hub/static
# Not root. /data holds the embedded database when DATABASE_URL is not set (a quick local try only).
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "apps/hub/dist/server.js"]
