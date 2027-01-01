FROM node:22-alpine AS build
WORKDIR /app

# Install build tools needed for node-pty native compilation
RUN apk add --no-cache python3 make g++

COPY package.json package-lock.json* ./
COPY packages/abstractions/package.json packages/abstractions/
COPY plugins/filesystem/package.json plugins/filesystem/
COPY plugins/filesystem-json/package.json plugins/filesystem-json/
COPY plugins/filesystem-sqlite/package.json plugins/filesystem-sqlite/
COPY plugins/filesystem-s3/package.json plugins/filesystem-s3/
COPY plugins/weather/package.json plugins/weather/
COPY plugins/jobs/package.json plugins/jobs/
COPY plugins/audit/package.json plugins/audit/
COPY plugins/users/package.json plugins/users/
COPY plugins/identity/package.json plugins/identity/
COPY plugins/identity-github/package.json plugins/identity-github/
COPY plugins/secrets-hashicorp/package.json plugins/secrets-hashicorp/
COPY plugins/secrets-azure/package.json plugins/secrets-azure/
COPY plugins/secrets-aws/package.json plugins/secrets-aws/
COPY plugins/databases/package.json plugins/databases/
COPY plugins/content/package.json plugins/content/
COPY plugins/site/package.json plugins/site/
COPY plugins/flows/package.json plugins/flows/
COPY plugins/tasks/package.json plugins/tasks/
COPY plugins/reports/package.json plugins/reports/
COPY plugins/reports-xlsx/package.json plugins/reports-xlsx/
COPY plugins/reports-pdf/package.json plugins/reports-pdf/
COPY plugins/ai/package.json plugins/ai/
COPY plugins/ai-anthropic/package.json plugins/ai-anthropic/
COPY plugins/ai-openai/package.json plugins/ai-openai/
COPY plugins/ai-ollama/package.json plugins/ai-ollama/
COPY plugins/messaging/package.json plugins/messaging/
COPY plugins/messaging-smtp/package.json plugins/messaging-smtp/
COPY plugins/messaging-resend/package.json plugins/messaging-resend/
COPY plugins/messaging-fcm/package.json plugins/messaging-fcm/
COPY plugins/messaging-telegram/package.json plugins/messaging-telegram/
COPY plugins/docker/package.json plugins/docker/
COPY plugins/admin/package.json plugins/admin/
COPY plugins/public-api/package.json plugins/public-api/
COPY plugins/docs/package.json plugins/docs/
COPY plugins/portal/package.json plugins/portal/
COPY plugins/data-explorer/package.json plugins/data-explorer/
COPY plugins/data-explorer-sql/package.json plugins/data-explorer-sql/
COPY plugins/data-explorer-mongo/package.json plugins/data-explorer-mongo/
COPY plugins/data-explorer-postgres/package.json plugins/data-explorer-postgres/
COPY plugins/data-explorer-mysql/package.json plugins/data-explorer-mysql/
COPY plugins/data-explorer-mssql/package.json plugins/data-explorer-mssql/
COPY plugins/data-explorer-redis/package.json plugins/data-explorer-redis/
COPY plugins/data-explorer-elasticsearch/package.json plugins/data-explorer-elasticsearch/
COPY plugins/aws/package.json plugins/aws/
COPY plugins/events-database/package.json plugins/events-database/
COPY plugins/events-rabbitmq/package.json plugins/events-rabbitmq/
COPY plugins/cache-redis/package.json plugins/cache-redis/
RUN npm install

COPY tsconfig.json ./
COPY packages/abstractions/ packages/abstractions/
RUN cd packages/abstractions && npx tsc

COPY plugins/ plugins/
# The site plugin has dependencies of its own (the site engine, from npm): install them as the workflows do, and pack the ten bundled themes (from the installed engine) into the plugin,
# so the image runs the site builder with its themes. The abstractions come from this repository
RUN cd plugins/site && npm install --omit=dev --no-save ../../packages/abstractions && node scripts/pack-themes.js
# files of the plugin compiled with the server (dist/plugins/site, demo/dist/plugins/site) look for the engine from the root
RUN mkdir -p node_modules/@qodalis && ln -sfn ../../plugins/site/node_modules/@qodalis/site-engine node_modules/@qodalis/site-engine
RUN cd plugins/filesystem && node scripts/copy-console.js && npx tsc \
    && cd ../filesystem-json && npx tsc \
    && cd ../filesystem-sqlite && (npx tsc || true) \
    && cd ../filesystem-s3 && (npx tsc || true) \
    && cd ../weather && node scripts/copy-console.js && npx tsc \
    && cd ../jobs && node scripts/copy-console.js && npx tsc \
    && cd ../audit && node scripts/copy-console.js && npx tsc \
    && cd ../users && node scripts/copy-console.js && npx tsc \
    && cd ../identity && npx tsc \
    && cd ../identity-github && npx tsc \
    && cd ../secrets-hashicorp && npx tsc \
    && cd ../secrets-azure && npx tsc \
    && cd ../secrets-aws && npx tsc \
    && cd ../databases && node scripts/copy-console.js && npx tsc \
    && cd ../docker && node scripts/copy-console.js && npx tsc \
    && cd ../content && node scripts/copy-console.js && npx tsc \
    && cd ../site && node scripts/copy-console.js && npx tsc \
    && cd ../flows && node scripts/copy-console.js && npx tsc \
    && cd ../tasks && node scripts/copy-console.js && npx tsc \
    && cd ../reports && node scripts/copy-console.js && npx tsc \
    && cd ../reports-xlsx && npx tsc \
    && cd ../reports-pdf && npx tsc \
    && cd ../ai && node scripts/copy-console.js && npx tsc \
    && cd ../ai-anthropic && npx tsc \
    && cd ../ai-openai && npx tsc \
    && cd ../ai-ollama && npx tsc \
    && cd ../messaging && node scripts/copy-console.js && npx tsc \
    && cd ../messaging-smtp && npx tsc \
    && cd ../messaging-resend && npx tsc \
    && cd ../messaging-fcm && npx tsc \
    && cd ../messaging-telegram && npx tsc \
    && cd ../data-explorer && node scripts/copy-console.js && npx tsc \
    && cd ../data-explorer-sql && npx tsc \
    && cd ../data-explorer-mongo && npx tsc \
    && cd ../data-explorer-postgres && npx tsc \
    && cd ../data-explorer-mysql && npx tsc \
    && cd ../data-explorer-mssql && npx tsc \
    && cd ../data-explorer-redis && npx tsc \
    && cd ../data-explorer-elasticsearch && npx tsc \
    && cd ../events-database && npx tsc \
    && cd ../events-rabbitmq && npx tsc \
    && cd ../cache-redis && npx tsc \
    && cd ../public-api && npx tsc \
    && cd ../docs && npx tsc \
    && cd ../portal && npm install && node scripts/copy-portal.js && npx tsc \
    && cd ../aws && npm install && npx tsc \
    && cd ../admin && npm install && node scripts/copy-console.js && npx tsc

COPY src/ src/
RUN npm run build

WORKDIR /app/demo
COPY demo/package.json demo/tsconfig.json ./
COPY demo/src/ src/
COPY demo/docs/ docs/
RUN npm install
RUN npx tsc

# Providers import their host plugin (a peer dependency) at runtime; node resolves it from the provider's real path
# (/app/plugins/<provider>), so the host plugins must be reachable from /app/node_modules
# (every plugin, not a list of four: the users plugin imports the audit plugin, the site plugin the filesystem and databases plugins, and so on)
RUN for dir in /app/plugins/*/; do name=$(basename "$dir"); [ -e "/app/node_modules/@qodalis/server-plugin-$name" ] || ln -sfn "../../plugins/$name" "/app/node_modules/@qodalis/server-plugin-$name"; done

FROM node:22-alpine
WORKDIR /app

# node-pty needs these at runtime
RUN apk add --no-cache python3 make g++

COPY --from=build /app/dist/ dist/
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules/ node_modules/
COPY --from=build /app/packages/abstractions/dist/ packages/abstractions/dist/
COPY --from=build /app/packages/abstractions/package.json packages/abstractions/

COPY --from=build /app/plugins/ plugins/
COPY --from=build /app/demo/dist/ demo/dist/
COPY --from=build /app/demo/package.json demo/
COPY --from=build /app/demo/docs/ demo/docs/
COPY demo/reports/ demo/reports/
COPY demo/flows/ demo/flows/
COPY demo/jobs/ demo/jobs/
COPY --from=build /app/demo/node_modules/ demo/node_modules/

ENV PORT=8047
EXPOSE 8047

CMD ["node", "demo/dist/demo/src/index.js"]
