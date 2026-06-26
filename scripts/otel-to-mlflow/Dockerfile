FROM node:20-alpine AS build
WORKDIR /app
COPY scripts/otel-to-mlflow/package*.json ./
RUN npm ci
COPY scripts/otel-to-mlflow/tsconfig.json ./
COPY scripts/otel-to-mlflow/src ./src
RUN npm run build

FROM node:20-alpine
WORKDIR /app
COPY scripts/otel-to-mlflow/package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
CMD ["node", "dist/index.js"]
