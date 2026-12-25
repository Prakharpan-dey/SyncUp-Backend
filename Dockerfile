# Build stage
FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
# ci, not i: installs exactly what the lockfile says, or fails.
RUN npm ci
COPY . .
RUN npm run build

# Production stage
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
# Nothing here needs root, so a flaw in the app should not come with it.
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
