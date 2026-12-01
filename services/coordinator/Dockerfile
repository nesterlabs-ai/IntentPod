FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json vitest.workspace.ts ./
COPY packages ./packages
COPY services/coordinator ./services/coordinator
RUN npm ci --ignore-scripts --workspace @nester/coordinator --include-workspace-root=false
RUN npm run build --workspace @nester/coordinator -- --force \
    && npm prune --omit=dev --ignore-scripts --workspace @nester/coordinator --include-workspace-root=false
RUN node -e "const fs=require('node:fs'); if(fs.existsSync('node_modules/@hcengineering/api-client') || fs.existsSync('node_modules/@langchain/langgraph') || fs.existsSync('node_modules/undici')) throw new Error('Unexpected foundation dependency in coordinator runtime'); require.resolve('pg')"

FROM node:22-bookworm-slim AS runtime
WORKDIR /repo
ENV NODE_ENV=production COORDINATOR_HOST=0.0.0.0 COORDINATOR_PORT=3500
RUN groupadd --system --gid 10001 coordinator && useradd --system --uid 10001 --gid coordinator --home-dir /repo coordinator \
    && mkdir -p /var/lib/nesterai && chown coordinator:coordinator /var/lib/nesterai
COPY --from=build --chown=coordinator:coordinator /repo/node_modules ./node_modules
COPY --from=build --chown=coordinator:coordinator /repo/package.json /repo/package-lock.json ./
COPY --from=build --chown=coordinator:coordinator /repo/packages/delivery ./packages/delivery
COPY --from=build --chown=coordinator:coordinator /repo/packages/memory ./packages/memory
COPY --from=build --chown=coordinator:coordinator /repo/packages/wiki ./packages/wiki
COPY --from=build --chown=coordinator:coordinator /repo/packages/workflow-store ./packages/workflow-store
COPY --from=build --chown=coordinator:coordinator /repo/packages/board-mcp ./packages/board-mcp
COPY --from=build --chown=coordinator:coordinator /repo/packages/execution-hermes ./packages/execution-hermes
COPY --from=build --chown=coordinator:coordinator /repo/packages/communication ./packages/communication
COPY --from=build --chown=coordinator:coordinator /repo/services/coordinator ./services/coordinator
USER coordinator
EXPOSE 3500
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:3500/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "services/coordinator/dist/src/main.js"]
