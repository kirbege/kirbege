# The Kirbege command line as a container, for a job that has no Node: CI of a Python or Go repository, a cron host.
# Build from the repository root:  docker build -f packages/cli/Dockerfile -t kirbege .
#
#   docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -e STRIPE_SECRET_KEY kirbege assure --period closing
#
# It runs in /work: mount the folder that holds kirbege.yml and your usage export there, and run it as your own user so
# the files it writes (-o report.json, --evidence) are yours. Keys are passed by name (-e NAME takes the value from
# your environment) and are never part of the image. It publishes no port and listens on nothing: to stand in for a
# billing provider while tests run (`kirbege record`), use the recorder image (packages/recorder/Dockerfile).
# `ledger export` reads Postgres; the BigQuery and Snowflake drivers are not in the image.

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
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=build /manifests/ ./
# With the optional Postgres driver, which `ledger export` uses.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund -w kirbege \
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
RUN mkdir /work && chown node:node /work
USER node
WORKDIR /work
ENTRYPOINT ["node", "/app/packages/cli/dist/bin.js"]
CMD ["--help"]
