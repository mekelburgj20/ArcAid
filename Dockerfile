# Stage 1: Build React Admin UI
FROM node:20-alpine AS frontend-build
WORKDIR /app/admin-ui
COPY admin-ui/package*.json ./
RUN npm ci
COPY admin-ui/ ./
RUN npm run build

# Stage 2: Build Node Backend
FROM node:20-alpine AS backend-build
WORKDIR /app
COPY package*.json ./
# X6: this stage only runs tsc, and its node_modules never reach the image, so
# no package's install script runs here: sqlite3's would fetch a native binary
# from GitHub's CDN, and a failed fetch failed the whole deploy.
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# Stage 3: Production Image
FROM mcr.microsoft.com/playwright:v1.64.1-noble AS production

# The Playwright noble base ships Node 24; pin it explicitly via NodeSource so the
# app's runtime Node version is independent of the base image's bundled Node.
# curl is also required by the HEALTHCHECK below.
RUN apt-get update && apt-get install -y curl \
    && curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy backend dependencies. X6: sqlite3's native binary comes from vendor/
# (the release's own file, checked by src/__tests__/vendor-sqlite3.test.ts), so
# this install never fetches it from GitHub's CDN (prebuild-install reads
# npm_config_sqlite3_local_prebuilds before it downloads anything).
COPY package*.json ./
COPY vendor/sqlite3 /tmp/sqlite3-prebuilds
RUN npm_config_sqlite3_local_prebuilds=/tmp/sqlite3-prebuilds npm ci --omit=dev     && rm -rf /tmp/sqlite3-prebuilds

# Copy built backend
COPY --from=backend-build /app/dist ./dist

# Copy built frontend
COPY --from=frontend-build /app/admin-ui/dist ./admin-ui/dist

# The Witness cabinet kit's static files (W102): WitnessKitService zips them
# with the stable release ELF. Byte-exact (`-text` in .gitattributes).
COPY witness-kit ./witness-kit

# The arcade list a room admin searches in Add a game (C20.2.1), built from
# MAME by tools/build-arcade-list.mjs: ArcadeListService reads it from here.
COPY arcade-list ./arcade-list

# Ensure data and backups directories exist
RUN mkdir -p data backups

# Add non-root user for security. Pin arcaid to uid 999 to MATCH the jammy image's
# arcaid UID (999): the bind-mounted /app/data and the existing arcaid.db carry that
# ownership from prod's jammy history, and the CMD's chown of /app/data is
# non-recursive (deliberately, to avoid walking catalogue-images). Without this pin,
# noble's default arcaid (997) can't write the 999-owned DB -> SQLITE_READONLY crash
# on boot. (gid is left auto: 999 is taken by systemd-journal on noble, but owner-UID
# governs file writes regardless of gid.)
RUN groupadd -r arcaid && useradd -r -u 999 -g arcaid -d /app arcaid \
    && chown -R arcaid:arcaid /app

# Build metadata (S10 in-app version display). Passed as build-args by
# deploy.yml; surfaced at runtime via getVersionInfo() -> GET /api/version and
# the admin health card. NOT the SW CACHE_NAME.
ARG GIT_SHA=""
ARG BUILT_AT=""
ENV APP_GIT_SHA=$GIT_SHA
ENV APP_BUILT_AT=$BUILT_AT

# X4 (docs/infrastructure-improvement-plan.md section 6): which copy of Arcaid
# this image is. Anything but "production" switches off every outbound edge
# (Discord posts and DMs, web push, iScored, AtGames) and shows the
# environment banner. deploy.yml passes ARCAID_ENV=production, so the image
# production pulls is production with no setting on the server; a local
# `docker compose up --build` gets "development" and can never post with the
# repo .env's production Discord token. A server's .env value beats this
# (a staging server sets ARCAID_ENV=staging; ARCAID_OUTBOUND_ALLOW opens edges).
ARG ARCAID_ENV=development
ENV ARCAID_ENV=$ARCAID_ENV

# Expose the API/Frontend port
EXPOSE 3001

# Health check — verify API is responding
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD curl -f http://localhost:3001/api/status || exit 1

# Fix ownership of mounted volumes at startup, then drop to non-root user.
# Only chowns the top-level data/backups dirs (not recursively) to avoid slow
# walks over large directories like catalogue-images on bind-mounted volumes.
# Writable subdirs are created by the app on demand.
CMD ["/bin/bash", "-c", "chown arcaid:arcaid /app/data /app/backups 2>/dev/null; exec su -s /bin/bash arcaid -c 'npm start'"]
