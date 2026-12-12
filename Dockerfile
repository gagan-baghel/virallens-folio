FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
ENV ONNXRUNTIME_NODE_INSTALL=skip
RUN npm ci
COPY api api
COPY ui ui
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build && npm prune --omit=dev
FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/ui/out ui/out
COPY api api
COPY package.json .
RUN mkdir runtime && chown node:node runtime
USER node
ENV HOST=0.0.0.0
CMD ["node","api/server.ts"]
