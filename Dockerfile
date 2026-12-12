# Single-container image (API + web) for hosts that run one service, e.g. Render.
# Local multi-container setup: see docker-compose.yml.
FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY apps/api apps/api
COPY apps/web apps/web
# The web server proxies /api/* to the API inside the same container.
ENV API_INTERNAL_URL=http://127.0.0.1:4000 NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w apps/api && npm run build -w apps/web && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 STORAGE_DRIVER=postgres
WORKDIR /app
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/apps/api/package.json ./api/package.json
COPY --from=build /repo/apps/api/dist ./api/dist
COPY --from=build /repo/apps/web/.next/standalone ./web
COPY --from=build /repo/apps/web/.next/static ./web/apps/web/.next/static
COPY docker/start.mjs ./start.mjs
USER node
EXPOSE 3000
CMD ["node", "start.mjs"]
