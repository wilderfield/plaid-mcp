# --- Build stage ---
# better-sqlite3 is a native addon; the build image needs python3 + a C++ toolchain.
FROM node:22-alpine AS build

RUN apk add --no-cache python3 make g++

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ src/
RUN npm run build

# --- Runtime stage ---
FROM node:22-alpine

# libstdc++ is the only runtime dep better-sqlite3 actually needs at run time;
# python3/make/g++ are only needed when (re)compiling node_modules.
RUN apk add --no-cache libstdc++ tini

WORKDIR /app

COPY package.json package-lock.json ./
# Reinstall production deps so we end up with a slimmer node_modules. This
# also recompiles better-sqlite3 against the same image's libc/libstdc++.
RUN apk add --no-cache --virtual .build-deps python3 make g++ \
 && npm ci --omit=dev \
 && apk del .build-deps \
 && npm cache clean --force

COPY --from=build /app/dist/ dist/
COPY healthcheck.mjs ./
COPY entrypoint.sh ./
RUN chmod +x entrypoint.sh

# Persistent volume mountpoint. Map a host/cluster volume here so SQLite
# survives container restarts (this is the whole point of running plaid-mcp
# externally to the ephemeral agent container).
RUN mkdir -p /data && chown -R node:node /data
ENV DB_PATH=/data/plaid-mcp.sqlite

ENV NODE_ENV=production
ENV PORT=3333
EXPOSE 3333

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node healthcheck.mjs

USER node
ENTRYPOINT ["/sbin/tini", "--", "sh", "entrypoint.sh"]
