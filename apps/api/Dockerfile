FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Tahan jaringan tidak stabil: retry + timeout lebih longgar, cache mount npm,
# dan opsi mirror registry via build-arg NPM_REGISTRY.
ARG NPM_REGISTRY=
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi && \
    npm config set fetch-retries 5 && \
    npm config set fetch-retry-mintimeout 15000 && \
    npm config set fetch-retry-maxtimeout 120000 && \
    npm config set fetch-timeout 300000 && \
    npm config set maxsockets 3 && \
    npm ci --no-audit --no-fund

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Build offline: binaries.prisma.sh tidak selalu terjangkau — pakai schema-engine
# lokal yang disalin dari image sebelumnya (lihat prisma-engines/).
ENV PRISMA_SCHEMA_ENGINE_BINARY=/app/prisma-engines/schema-engine-linux-musl-openssl-3.0.x
RUN npx prisma generate
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
# pg_dump/psql untuk fitur backup & restore database (halaman Pengaturan).
# Pakai client Postgres terbaru yang tersedia di Alpine — pg_dump versi baru
# tetap bisa membaca server Postgres yang lebih lama, sedangkan client lama
# gagal saat server managed (Railway/dsb.) memakai Postgres versi lebih baru.
RUN apk add --no-cache postgresql17-client
ENV NODE_ENV=production
ENV PRISMA_SCHEMA_ENGINE_BINARY=/app/prisma-engines/schema-engine-linux-musl-openssl-3.0.x
COPY --from=build /app/prisma-engines ./prisma-engines
RUN chmod +x ./prisma-engines/*
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/prisma7.config.ts ./prisma7.config.ts
COPY --from=build /app/package.json ./package.json
COPY docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh && \
    rm -rf /usr/local/lib/node_modules/npm \
    /usr/local/bin/npm \
    /usr/local/bin/npx \
    /usr/local/bin/corepack

EXPOSE 3000
ENTRYPOINT ["./docker-entrypoint.sh"]
