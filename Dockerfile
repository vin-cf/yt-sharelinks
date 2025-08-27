FROM node:20-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm config set fetch-retries 5 \
 && npm config set fetch-retry-factor 2 \
 && npm config set fetch-retry-mintimeout 20000 \
 && npm config set fetch-retry-maxtimeout 120000 \
 && npm ci --no-audit --progress=false

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:20-slim AS runner
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --progress=false

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src/public ./src/public

RUN useradd -m app && mkdir -p /data && chown -R app:app /data /app
USER app

ENV PORT=9191 DATA_DIR=/data
EXPOSE 9191
CMD ["node", "dist/server.js"]

