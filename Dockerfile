# syntax=docker/dockerfile:1

ARG NODE_VERSION=22
ARG PNPM_VERSION=11.8.0

# ---------- base: node + pnpm ----------
FROM node:${NODE_VERSION}-bookworm-slim AS base
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
RUN npm install -g pnpm@${PNPM_VERSION} && npm cache clean --force
WORKDIR /app

# ---------- build: all deps + tsc ----------
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/bot/package.json apps/bot/
COPY packages/mcp-business-rules/package.json packages/mcp-business-rules/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
COPY packages/mcp-business-rules packages/mcp-business-rules
COPY apps/bot apps/bot
# "bot..." = bot and the workspace packages it depends on, in dependency order
RUN pnpm --filter "bot..." build

# ---------- prod-deps: runtime deps only ----------
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/bot/package.json apps/bot/
COPY packages/mcp-business-rules/package.json packages/mcp-business-rules/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "bot..." && \
    mkdir -p apps/bot/node_modules packages/mcp-business-rules/node_modules

# ---------- runtime ----------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
# app=meetbot lets infra/deploy.sh prune only this project's images on the shared VPS.
LABEL app=meetbot \
      org.opencontainers.image.title=meetbot \
      org.opencontainers.image.description="Voice agent for Microsoft Teams meetings"
ENV NODE_ENV=production \
    PORT=8080 \
    KNOWLEDGE_DIR=/app/knowledge \
    REPOS_DIR=/repos
WORKDIR /app

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /app/apps/bot/node_modules ./apps/bot/node_modules
COPY --from=build --chown=node:node /app/apps/bot/dist ./apps/bot/dist
COPY --chown=node:node apps/bot/package.json ./apps/bot/package.json
COPY --from=prod-deps --chown=node:node /app/packages/mcp-business-rules/node_modules ./packages/mcp-business-rules/node_modules
COPY --from=build --chown=node:node /app/packages/mcp-business-rules/dist ./packages/mcp-business-rules/dist
COPY --chown=node:node packages/mcp-business-rules/package.json ./packages/mcp-business-rules/package.json
# Demo business rules (KNOWLEDGE_DIR). Project repos are mounted read-only at /repos.
COPY --chown=node:node knowledge ./knowledge

RUN mkdir -p /app/data && chown node:node /app/data

# Official image ships an unprivileged "node" user (uid 1000).
USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

WORKDIR /app/apps/bot
CMD ["node", "dist/index.js"]
