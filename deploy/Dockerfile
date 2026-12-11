FROM docker:29-cli@sha256:1a4c7cb63513f349bdad01fcc6e0f3f2f67d37b9da86f14dc0d4a0942eecda00 AS project-docker-cli
# Collect workspace metadata separately so source edits reuse the dependency layer.
FROM node:24-bookworm-slim@sha256:2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553 AS manifests
WORKDIR /inputs
COPY apps apps
COPY packages packages
COPY src src
RUN mkdir /manifests && find apps packages src -name package.json -exec cp --parents {} /manifests/ \;

FROM node:24-bookworm-slim@sha256:2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553 AS build
WORKDIR /app
ENV NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
# Optional build-only registry override; lockfile versions and integrity stay enforced.
ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org
# Linux node-pty builds its native binding; toolchain stays in the builder stage.
COPY --from=project-docker-cli /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ARG DEBIAN_MIRROR=https://deb.debian.org
RUN sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources && apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json .npmrc ./
COPY tsconfig.json tsconfig.base.json ./
COPY vendor vendor
COPY --from=manifests /manifests/ ./
COPY scripts/prepare-terminal-runtime.mjs scripts/prepare-terminal-runtime.mjs
# Native add-ons compile against the headers shipped in this pinned Node image.
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
COPY apps apps
COPY packages packages
COPY src src
COPY public public
COPY migrations migrations
COPY migrations-sqlite migrations-sqlite
COPY deploy/container.yaml deploy/container.yaml
COPY deploy/Dockerfile deploy/Dockerfile
COPY deploy/project-runtime.Dockerfile deploy/project-runtime.Dockerfile
COPY .dockerignore .prettierrc.json ./
COPY scripts/release-manifest.mjs scripts/check-container.mjs scripts/check-plugin-platforms.mjs scripts/build-model-services.mjs scripts/build-plugin-bundles.mjs scripts/reconcile-plugin-releases.mjs scripts/
# CI typechecks the system in its required source-checks job. Both modes build
# the complete shipped bundle. Standalone images also run the full client typecheck.
ARG KEECO_IMAGE_BUILD=build
RUN NODE_OPTIONS=--max-old-space-size=4096 npm run "${KEECO_IMAGE_BUILD}"
# The client is bundled by now. Only the packages the server entry points
# resolve stay installed; native add-ons keep the binaries npm ci built.
RUN node scripts/check-container.mjs --prune-packages
# Compiler by-products and outputs the server never loads go before the
# receipt, so its artifacts are exactly the built files that ship. Sealed
# plugin releases are verified by digest and stay untouched.
RUN find apps packages -name node_modules -prune -o -type f -name '*.tsbuildinfo' -exec rm -f {} + \
  && find apps/*/dist packages/*/dist -path packages/plugins/dist/releases -prune -o -type f \( -name '*.map' -o -name '*.d.ts' \) -exec rm -f {} + \
  && rm -rf apps/desktop/dist apps/mobile/dist apps/device-host/dist dist/plugins
RUN node scripts/check-container.mjs --prune-links
# The source receipt is generated here, inside the image, from the files this
# build actually contains. It is never committed, so no PR can conflict on it.
RUN node scripts/release-manifest.mjs --with-artifacts && node scripts/release-manifest.mjs --verify-artifacts
# No server workspace depends on these. Their sources stay in the receipt
# above, so they go after it, together with their workspace links.
RUN rm -rf apps/desktop apps/mobile apps/device-host && node scripts/check-container.mjs --prune-links

FROM node:24-bookworm-slim@sha256:2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553 AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=project-docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
# node_modules keeps npm's workspace symlinks (@keeco/* -> packages/*);
# apps/ and packages/ are copied too, so every remaining link resolves
# inside /app (the src/client link is pruned by the build step above).
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/apps ./apps
COPY --from=build --chown=node:node /app/packages ./packages
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/migrations ./migrations
COPY --from=build --chown=node:node /app/migrations-sqlite ./migrations-sqlite
COPY --from=build --chown=node:node /app/deploy/container.yaml ./deploy/container.yaml
COPY --from=build --chown=node:node /app/release-manifest.json ./release-manifest.json
USER node
EXPOSE 4310
# Readiness requires the configured PostgreSQL database and migrated schema.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4310/health/ready').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/api/dist/index.js", "--config", "deploy/container.yaml"]
