# The Kirbege recording server as a container, for test suites in any language (and Testcontainers).
# Build from the repository root:  docker build -f packages/recorder/Dockerfile -t kirbege-recorder .
#
#   docker run --rm -p 127.0.0.1:12111:12111 -e KIRBEGE_RECORDER_TOKEN=<16+ characters> \
#     -v "$PWD/billing-tests.yml:/config/billing-tests.yml:ro" -v "$PWD/recordings:/recordings" kirbege-recorder
#
# Inside the container it listens on 0.0.0.0, so its control endpoints (/__kirbege/*) need the token
# (KIRBEGE_RECORDER_TOKEN; send "Authorization: Bearer <token>"). Without one it does not start, unless you pass
# --allow-remote-control for a network that is itself private (a compose network of one test run). Usage requests
# need no token, as with the provider's own test API. It never sends anything to a billing provider.

# --- build: compile the CLI and the workspace packages it uses ---
FROM docker.io/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /src
COPY . .
RUN npm ci --ignore-scripts --no-audit --no-fund \
 && npx tsc -b packages/cli \
 && mkdir /manifests \
 && find packages apps -mindepth 2 -maxdepth 2 -name package.json -exec cp --parents {} /manifests \;

# --- runtime: production dependencies of the CLI only, and the compiled output ---
FROM docker.io/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
ENV NODE_ENV=production PORT=12111
WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=build /manifests/ ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund -w kirbege \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /root/.npm \
    /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/packages/pricing-engine/dist packages/pricing-engine/dist
COPY --from=build /src/packages/core/dist packages/core/dist
COPY --from=build /src/packages/stripe/dist packages/stripe/dist
COPY --from=build /src/packages/metronome/dist packages/metronome/dist
COPY --from=build /src/packages/providers/dist packages/providers/dist
COPY --from=build /src/packages/recorder/dist packages/recorder/dist
COPY --from=build /src/packages/cli/dist packages/cli/dist
COPY packages/recorder/docker/entrypoint.sh /usr/local/bin/kirbege-recorder
RUN mkdir /recordings /config && chown node:node /recordings
USER node
EXPOSE 12111
# Ready when /__kirbege/health answers (with the token when one is set).
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "const t=process.env.KIRBEGE_RECORDER_TOKEN;fetch('http://127.0.0.1:'+(process.env.PORT||12111)+'/__kirbege/health',{headers:t?{authorization:'Bearer '+t}:{}}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["kirbege-recorder"]
