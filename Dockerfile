FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --no-audit --no-fund || npm ci --omit=dev --no-audit --no-fund

# OCR language files (English + Tamil, Apache-2.0) are fetched at build time, not at run time.
FROM deps AS ocr
COPY src/scripts/fetchOcrLanguages.js ./src/scripts/
RUN node src/scripts/fetchOcrLanguages.js || (echo "OCR language files not fetched: photo entry will be off" && mkdir -p data/tessdata)

FROM node:22-bookworm-slim
ENV NODE_ENV=production
# MongoDB Database Tools (mongodump / mongorestore, Apache-2.0) for encrypted backups and restore tests.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && curl -fsSL https://pgp.mongodb.com/server-8.0.asc | gpg --dearmor -o /usr/share/keyrings/mongodb-server-8.0.gpg \
 && echo "deb [ signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] http://repo.mongodb.org/apt/debian bookworm/mongodb-org/8.0 main" > /etc/apt/sources.list.d/mongodb-org-8.0.list \
 && apt-get update && apt-get install -y --no-install-recommends mongodb-database-tools \
 && apt-get purge -y curl gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=ocr /app/data ./data
COPY package.json ./
COPY src ./src
RUN mkdir -p /data/uploads /data/backups && chown -R node:node /data && chmod 700 /data/backups
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
