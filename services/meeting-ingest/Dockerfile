FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json vitest.workspace.ts ./
COPY packages ./packages
COPY services/meeting-ingest ./services/meeting-ingest
RUN npm ci
RUN npm run build --workspace @nester/meeting-ingest && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo
RUN groupadd --system --gid 10001 meeting-ingest \
  && useradd --system --uid 10001 --gid meeting-ingest --home-dir /repo meeting-ingest \
  && mkdir -p /repo/.data \
  && chown meeting-ingest:meeting-ingest /repo/.data
COPY --from=build --chown=meeting-ingest:meeting-ingest /repo/package.json /repo/package-lock.json ./
COPY --from=build --chown=meeting-ingest:meeting-ingest /repo/node_modules ./node_modules
COPY --from=build --chown=meeting-ingest:meeting-ingest /repo/packages ./packages
COPY --from=build --chown=meeting-ingest:meeting-ingest /repo/services/meeting-ingest ./services/meeting-ingest
COPY --chown=meeting-ingest:meeting-ingest scripts/reindex-wiki.mjs ./scripts/reindex-wiki.mjs
USER meeting-ingest
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "services/meeting-ingest/dist/src/main.js"]
