FROM node:22.24.0-bookworm-slim

RUN apt-get update --error-on=any \
  && DEBIAN_FRONTEND=noninteractive apt-get -y --no-install-recommends --no-remove upgrade \
  && rm -rf /var/lib/apt/lists/*
# Runtime commands use Node directly, including migration and provisioning jobs.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

ENV NODE_ENV=production PORT=8080 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --chown=node:node server.mjs ./server.mjs
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
