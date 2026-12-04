# Playwright base image ships Chromium, Firefox and WebKit with their system dependencies.
FROM mcr.microsoft.com/playwright:v1.65.0-noble AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
RUN npm ci
COPY packages/core packages/core
COPY apps/api apps/api
RUN npm run build -w @m10/bea-core && npm run build -w @m10/bea-api && npm prune --omit=dev

FROM mcr.microsoft.com/playwright:v1.65.0-noble
ENV NODE_ENV=production PORT=4007
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages/core/package.json packages/core/
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/apps/api/package.json apps/api/
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/api/drizzle apps/api/drizzle
# Microsoft Edge is not part of the Playwright image; install it so EDGE_CHANNEL=msedge works.
RUN npx playwright install --with-deps msedge && rm -rf /var/lib/apt/lists/*
# Artifacts volume mount point, owned by the runtime user (new volumes copy this ownership).
RUN mkdir -p /data/storage && chown pwuser:pwuser /data/storage
USER pwuser
EXPOSE 4007
CMD ["node", "apps/api/dist/index.js"]
