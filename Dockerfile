FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
ENV MCP_TRANSPORT=http HOST=0.0.0.0 PORT=3000 YACHTIME_STATE_DIR=/data
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s CMD wget -qO /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
USER node
CMD ["node", "src/index.js"]
