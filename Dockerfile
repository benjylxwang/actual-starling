# syntax=docker/dockerfile:1

# better-sqlite3 (used by Actual) compiles here: the full image has the tools.
FROM node:24-bookworm AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    PORT=3011 \
    DATA_DIR=/data \
    ACTUAL_DATA_DIR=/data/actual-cache \
    TZ=Europe/London

WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
RUN node -e "new (require('better-sqlite3'))(':memory:')"
COPY index.mjs ./
COPY lib ./lib

# /data is writable by any user, for Unraid's --user 99:100.
RUN mkdir -p /data && chown node:node /data && chmod 0777 /data
# Watchtower, where it only updates labelled containers, may update this one.
LABEL com.centurylinklabs.watchtower.enable="true"
USER node
VOLUME /data
EXPOSE 3011

HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3011)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "index.mjs", "serve"]
