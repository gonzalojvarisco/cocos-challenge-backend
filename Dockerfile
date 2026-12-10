# syntax=docker/dockerfile:1

# Base images are pinned to exact version tags (hardening plan, unit H2): the
# versions the project was verified with. Change them deliberately, together
# with docker-compose.yml and test/support/postgres-global-setup.ts.

# Build stage: install all dependencies and compile TypeScript.
FROM node:24.23.0-alpine3.25 AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Runtime stage: production dependencies only, non-root user.
FROM node:24.23.0-alpine3.25 AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY database/migrations ./database/migrations
USER node
EXPOSE 3000
# Stack traces point to the TypeScript sources (audit finding OPS-02).
CMD ["node", "--enable-source-maps", "dist/main.js"]
