FROM node:22.24.0-bookworm-slim

RUN apt-get update --error-on=any \
  && DEBIAN_FRONTEND=noninteractive apt-get -y --no-install-recommends --no-remove upgrade \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY prisma ./prisma
RUN npm run prisma:generate

COPY tsconfig.json ./
COPY src ./src
COPY assets ./assets
RUN npm run build

# Runtime commands use Node directly, including migration and provisioning jobs.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
RUN node --check dist/src/server.js \
  && node --check dist/src/scripts/deploy-schema.js \
  && node --check dist/src/scripts/provision-tenant.js \
  && node node_modules/prisma/build/index.js --version

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

CMD ["node", "dist/src/server.js"]
