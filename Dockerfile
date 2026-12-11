FROM oven/bun:1.3.14-debian AS build

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
ARG SELFBENCH_BUILD_COMMIT
RUN if [ -f tsconfig.build.json ]; then bun run build; else test -f dist/api/main.js; fi
RUN rm -rf node_modules && bun install --frozen-lockfile --production

FROM docker:29.4.0-cli AS docker-cli

# Slim runtime for the API and model gateway: Bun + Node only, no Python/Harbor/Docker CLI.
FROM node:22-bookworm-slim AS api

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
# The API and gateway run on Bun; Node remains available for maintenance scripts and worker.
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

# Full Temporal worker runtime: extends `api` with Python/Harbor, Modal CLI, and Docker CLI.
# Kept as the final stage so default `docker build .` stays backward-compatible with combined deploys.
FROM api AS worker

USER root
ARG HARBOR_VERSION=0.25.0
COPY src/harnesses/harbor/harbor-constraints.txt /tmp/harbor-constraints.txt
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash gh git jq ripgrep tar \
  && rm -rf /var/lib/apt/lists/* \
  && curl -LsSf https://astral.sh/uv/0.11.3/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh \
  && env UV_PYTHON_INSTALL_DIR=/opt/uv-python UV_TOOL_DIR=/opt/uv-tools UV_TOOL_BIN_DIR=/usr/local/bin uv tool install --python 3.12 --constraints /tmp/harbor-constraints.txt --with-executables-from modal "harbor[e2b,daytona,modal,vercel]==${HARBOR_VERSION}" \
  && modal --version \
  && chmod -R a+rX /opt/uv-python /opt/uv-tools \
  && rm -f /tmp/harbor-constraints.txt
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins
COPY --from=build /app/src/harnesses/pi/extensions ./src/harnesses/pi/extensions

USER node
CMD ["node", "dist/temporal/worker-main.js"]
