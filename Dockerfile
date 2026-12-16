FROM oven/bun:1.3.14-debian AS base

WORKDIR /app
COPY package.json bun.lock ./

FROM base AS compile
RUN bun install --frozen-lockfile
COPY . .
ARG SELFBENCH_BUILD_COMMIT
RUN if [ -f tsconfig.build.json ]; then bun run build; else test -f dist/api/main.js; fi

# Install runtime dependencies in parallel with compilation, cached independently of source.
FROM base AS build
RUN bun install --frozen-lockfile --production
COPY --from=compile /app/dist ./dist
COPY drizzle ./drizzle
COPY assets ./assets
COPY Dockerfile.sandbox ./
COPY src/generation/extensions ./src/generation/extensions

FROM docker:29.4.0-cli AS docker-cli

# Slim runtime for the API and model gateway: Bun + Node only, no Python/Harbor/Docker CLI.
FROM node:22-bookworm-slim AS api

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*
# The API and gateway run on Bun; Node remains available for the worker.
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun

ENV NODE_ENV=production
ENV PATH=/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin
WORKDIR /app
RUN mkdir -p /var/lib/selfbench/artifacts && chown -R node:node /var/lib/selfbench
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/drizzle ./drizzle
# The fonts the results site draws its link preview images with.
COPY --from=build /app/assets ./assets
COPY package.json ./package.json
# Managed export sandboxes built from the API read Dockerfile.sandbox.
COPY --from=build /app/Dockerfile.sandbox ./Dockerfile.sandbox

USER node
CMD ["bun", "dist/api/main.js"]

# Full Temporal worker runtime: extends `api` with Docker CLI and shell utilities (no Python/Harbor CLI).
# Kept as the final stage so default `docker build .` stays backward-compatible with combined deploys.
FROM api AS worker

USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash gh git jq patchelf ripgrep tar \
  && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins
COPY --from=build /app/src/generation/extensions ./src/generation/extensions

USER node
CMD ["node", "dist/temporal/worker-main.js"]
