# CMD совпадает с npm start: node dist/index.js
# Каталог /data принадлежит root и остаётся доступным на запись после монтирования тома.
FROM node:22-bookworm-slim AS build

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build \
    && if [ -f webapp/vite.config.ts ]; then \
         ./node_modules/.bin/vite build --config webapp/vite.config.ts; \
       fi \
    && npm prune --omit=dev \
    && mkdir -p /export/dist /export/webapp \
    && cp -a dist/. /export/dist/ \
    && cp -a node_modules /export/node_modules \
    && if [ -d webapp/dist ]; then cp -a webapp/dist /export/webapp/dist; fi

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    NODE_EXTRA_CA_CERTS=/app/certs/russian_trusted_ca.pem

WORKDIR /app

COPY package.json package-lock.json ./
COPY --from=build /export/node_modules ./node_modules
COPY --from=build /export/dist ./dist
COPY --from=build /export/webapp ./webapp
# Публичная цепочка НУЦ Минцифры. Файл из репозитория, не скачивается при сборке.
COPY certs/russian_trusted_ca.pem /app/certs/russian_trusted_ca.pem

RUN mkdir -p /data

EXPOSE 3000

# Fails when /healthz reports the poll loop stalled (HTTP 503). Restart of an
# unhealthy container is not done by HEALTHCHECK itself: the process watchdog
# exits 1 after a longer stall, and restart: unless-stopped starts it again.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
