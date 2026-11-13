# syntax=docker/dockerfile:1.7
# Boli in one image: the API, Socket.IO (live auctions) and the built web app, served by one Node process.
#   docker build -t boli .
# Production setup (Caddy for HTTPS, env file, backups): deploy/ and docs/GO-LIVE.md.

# ---- build: install everything, build the web app, then drop dev dependencies ----
FROM node:22-bookworm-slim AS build
WORKDIR /app
# Manifests first, so the dependency layer is reused when only source code changes.
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci --include=dev --no-audit --no-fund
COPY . .
RUN npm run build \
 && npm prune --omit=dev --no-audit --no-fund

# ---- runtime ----
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=8080 \
    UPLOADS_DIR=/data/uploads
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/server ./server
COPY --from=build --chown=node:node /app/web/package.json ./web/package.json
COPY --from=build --chown=node:node /app/web/dist ./web/dist
# deploy/ travels along for deploy/db-ca.pem: your database provider's CA certificate, if you saved one there
# (DATABASE_URL ...?sslmode=verify-full&sslrootcert=/app/deploy/db-ca.pem; docs/GO-LIVE.md step 2).
# production.env, deploy/.env and backups never enter the image (.dockerignore).
COPY --from=build --chown=node:node /app/deploy ./deploy
# Uploaded photos when S3/R2 isn't configured (mount a volume here; deploy/docker-compose.yml does).
RUN mkdir -p /data/uploads && chown -R node:node /data
USER node
# Same working directory as `npm start`: paths like ../web/dist resolve the same way.
WORKDIR /app/server
EXPOSE 8080
# /api/ready also checks the database.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Migrations run at boot (behind a lock). On SIGTERM the server drains and lets go of the auction engine.
CMD ["node", "--import", "tsx", "src/index.ts"]
