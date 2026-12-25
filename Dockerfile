# The npm that writes package-lock.json. The one that comes with Node 22 wants
# entries this one leaves out, and refuses to install without them.
ARG NPM_VERSION=11.7.0

# Build stage
FROM node:22-alpine AS builder
ARG NPM_VERSION
RUN npm install -g npm@$NPM_VERSION
WORKDIR /app
COPY package*.json ./
# ci, not i: installs exactly what the lockfile says, or fails.
RUN npm ci
COPY . .
RUN npm run build

# Production stage
FROM node:22-alpine
ARG NPM_VERSION
RUN npm install -g npm@$NPM_VERSION
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
# Nothing here needs root, so a flaw in the app should not come with it.
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
