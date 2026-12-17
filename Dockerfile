# Official Node.js 26.15.0 slim image (Active LTS, Lithium, released 9 December 2026).
# https://hub.docker.com/_/node tag 26.15.0-slim, also published as lts-slim.
FROM node:26.15.0-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/local-server/package.json packages/local-server/package.json
RUN npm ci

COPY packages/sdk packages/sdk
COPY packages/local-server packages/local-server
RUN npm run build

FROM node:26.15.0-slim

RUN groupadd --gid 1001 agentsmcp \
  && useradd --uid 1001 --gid agentsmcp --create-home --shell /usr/sbin/nologin agentsmcp

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/local-server/package.json packages/local-server/package.json
COPY --from=build /app/packages/sdk/dist packages/sdk/dist
COPY --from=build /app/packages/local-server/dist packages/local-server/dist
RUN npm ci --omit=dev \
  && npm cache clean --force \
  && mkdir -p /home/agentsmcp/data \
  && chown -R agentsmcp:agentsmcp /app /home/agentsmcp/data

ENV NODE_ENV=production \
    AGENTSMCP_HOME=/home/agentsmcp/data \
    HOST=0.0.0.0 \
    PORT=8787

USER agentsmcp

EXPOSE 8787

# Default is stdio, which is what a directory check starts.
# `docker run image serve`, or AGENTSMCP_TRANSPORT=http, selects streamable HTTP.
ENTRYPOINT ["node", "packages/local-server/dist/cli.js"]
CMD ["stdio"]
