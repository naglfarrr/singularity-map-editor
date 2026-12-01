# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# 构建期地址：不进仓库，由 deploy workflow 作为 build-arg 传入。
ARG VITE_HOST_ORIGIN
ARG VITE_PLAYER_ORIGIN
ARG VITE_SERVER_URL
ENV VITE_HOST_ORIGIN=$VITE_HOST_ORIGIN \
    VITE_PLAYER_ORIGIN=$VITE_PLAYER_ORIGIN \
    VITE_SERVER_URL=$VITE_SERVER_URL
RUN test -n "$VITE_HOST_ORIGIN" && test -n "$VITE_PLAYER_ORIGIN" \
 && case "$VITE_SERVER_URL" in wss://*) ;; *) echo "VITE_SERVER_URL must be wss://" >&2; exit 1 ;; esac
RUN npm run build:split && npm run build:server

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

RUN apt-get update \
 && apt-get install -y --no-install-recommends nginx ca-certificates \
 && rm -f /etc/nginx/sites-enabled/default \
 && rm -rf /var/lib/apt/lists/*

COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist-host /var/www/host
COPY --from=build /app/dist-player /var/www/player
COPY --from=build /app/dist-server /app/dist-server
COPY deploy/smoke.mjs /app/smoke.mjs

EXPOSE 8081 8082 18787
CMD ["nginx", "-g", "daemon off;"]
