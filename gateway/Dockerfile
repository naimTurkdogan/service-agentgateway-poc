# Stage 1: Build custom MCP server
FROM node:20-alpine AS mcp-build
WORKDIR /build
COPY tools/mcp-server/package*.json ./
RUN npm ci
COPY tools/mcp-server/tsconfig.json ./
COPY tools/mcp-server/src ./src
RUN npm run build

# Stage 2: Pull agentgateway binary (musl build = Alpine compatible)
FROM ghcr.io/agentgateway/agentgateway:latest-dev-musl AS agw

# Stage 3: Final image — Node.js runtime + agentgateway binary + MCP server
FROM node:20-alpine

# Copy the agentgateway binary from the official image.
# To verify the binary path: docker run --rm --entrypoint="" ghcr.io/agentgateway/agentgateway:latest-dev-musl ls /app
COPY --from=agw /app/agentgateway /usr/local/bin/agentgateway
RUN chmod +x /usr/local/bin/agentgateway

# Pre-install public MCP server to avoid npx download at runtime
RUN npm install -g @modelcontextprotocol/server-everything && \
    apk add --no-cache socat

# Copy custom MCP server build output + node_modules (required for ESM imports)
COPY --from=mcp-build /build/dist /tools
COPY --from=mcp-build /build/node_modules /tools/node_modules

COPY gateway/config.yaml /config.yaml
COPY gateway/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 3000 8080 9000 15001

ENTRYPOINT ["/entrypoint.sh"]
CMD ["-f", "/config.yaml"]
