FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json vitest.workspace.ts ./
COPY packages ./packages
COPY services/slack-connector ./services/slack-connector
RUN npm ci --ignore-scripts --workspace @nester/slack-connector --include-workspace-root=false
RUN npm run build --workspace @nester/slack-connector -- --force \
    && npm prune --omit=dev --ignore-scripts --workspace @nester/slack-connector --include-workspace-root=false
RUN node -e "const fs=require('node:fs'); if(fs.existsSync('node_modules/@hcengineering/api-client') || fs.existsSync('node_modules/@langchain/langgraph') || fs.existsSync('node_modules/vitest')) throw new Error('Unexpected foundation/build dependency in Slack runtime'); require.resolve('pg'); require.resolve('undici')"

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3100
WORKDIR /repo
RUN groupadd --system --gid 10002 slack-connector \
  && useradd --system --uid 10002 --gid slack-connector --home-dir /repo slack-connector \
  && mkdir -p /repo/.data \
  && chown slack-connector:slack-connector /repo/.data
COPY --from=build --chown=slack-connector:slack-connector /repo/package.json /repo/package-lock.json ./
COPY --from=build --chown=slack-connector:slack-connector /repo/node_modules ./node_modules
COPY --from=build --chown=slack-connector:slack-connector /repo/packages/core ./packages/core
COPY --from=build --chown=slack-connector:slack-connector /repo/packages/transcript ./packages/transcript
COPY --from=build --chown=slack-connector:slack-connector /repo/packages/communication ./packages/communication
COPY --from=build --chown=slack-connector:slack-connector /repo/packages/delivery ./packages/delivery
COPY --from=build --chown=slack-connector:slack-connector /repo/packages/memory ./packages/memory
COPY --from=build --chown=slack-connector:slack-connector /repo/services/slack-connector ./services/slack-connector
USER slack-connector
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3100/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "services/slack-connector/dist/src/main.js"]
