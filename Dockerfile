# Apna Gmail — single-container production build
# Runs Express 5 + built React/Vite frontend + persistent IMAP IDLE engine + SQLite (node:sqlite)

FROM node:24-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html tsconfig.json vite.config.ts ./
COPY public ./public
COPY src ./src
COPY server ./server
RUN npm run build

FROM node:24-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    COOKIE_SECURE=1 \
    TRUST_PROXY=1 \
    APNA_DATA_DIR=/var/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /var/data && chown -R node:node /app /var/data

COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node server ./server

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--import", "tsx", "server/index.ts", "--prod"]
