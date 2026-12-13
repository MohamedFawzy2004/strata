# One recipe, five images: docker build -f deploy/docker/Dockerfile --build-arg SERVICE=<name> -t strata/<name>:<tag> .
# Node 24 runs the TypeScript sources directly (type stripping), so there is no compile stage to ship.
ARG NODE_IMAGE=node:24.19-alpine

# 1. Production dependencies of exactly one workspace (+ the shared kit, linked by npm).
FROM ${NODE_IMAGE} AS deps
ARG SERVICE
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/kit/package.json packages/kit/
COPY services/auth/package.json services/auth/
COPY services/metadata/package.json services/metadata/
COPY services/registry/package.json services/registry/
COPY services/replication/package.json services/replication/
COPY services/storage/package.json services/storage/
RUN test -n "$SERVICE" && npm ci --omit=dev --workspace "services/${SERVICE}" --no-audit --no-fund \
 && npm cache clean --force

# 2. Runtime: no npm cache, no tests, no dev tools; runs as the unprivileged "node" user.
FROM ${NODE_IMAGE}
ARG SERVICE
ARG REVISION=unknown
LABEL org.opencontainers.image.title="strata-${SERVICE}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.description="Strata ${SERVICE} service"
ENV NODE_ENV=production \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY packages/kit/package.json packages/kit/
COPY packages/kit/src packages/kit/src
COPY services/${SERVICE}/package.json services/${SERVICE}/
COPY services/${SERVICE}/src services/${SERVICE}/src
COPY services/${SERVICE}/migrations services/${SERVICE}/migrations
# Storage keeps chunk files and its catalog under /data (a PVC in Kubernetes); nothing else is writable.
RUN mkdir -p /data && chown node:node /data && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
USER node
WORKDIR /app/services/${SERVICE}
STOPSIGNAL SIGTERM
CMD ["node", "src/main.ts"]
