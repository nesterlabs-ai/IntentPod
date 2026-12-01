FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json vitest.workspace.ts ./
COPY packages ./packages
COPY services/meeting-ingest ./services/meeting-ingest
COPY services/answering ./services/answering
RUN npm ci
RUN npm run build --workspace @nester/answering && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3200
WORKDIR /repo
RUN groupadd --system --gid 10003 answering \
  && useradd --system --uid 10003 --gid answering --home-dir /repo answering \
  && mkdir -p /repo/.data \
  && chown answering:answering /repo/.data
COPY --from=build --chown=answering:answering /repo/package.json /repo/package-lock.json ./
COPY --from=build --chown=answering:answering /repo/node_modules ./node_modules
COPY --from=build --chown=answering:answering /repo/packages ./packages
COPY --from=build --chown=answering:answering /repo/services/answering ./services/answering
USER answering
EXPOSE 3200
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3200/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "services/answering/dist/src/main.js"]
