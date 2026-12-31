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
COPY plugins/databases/package.json plugins/databases/
COPY plugins/data-explorer/package.json plugins/data-explorer/
COPY plugins/docs/package.json plugins/docs/
COPY plugins/jobs/package.json plugins/jobs/
COPY plugins/public-api/package.json plugins/public-api/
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
RUN cd plugins/filesystem && npx tsc \
    && cd ../filesystem-json && npx tsc \
    && cd ../filesystem-sqlite && (npx tsc || true) \
    && cd ../filesystem-s3 && (npx tsc || true) \
    && cd ../weather && npx tsc \
    && cd ../databases && npx tsc \
    && cd ../data-explorer && npx tsc \
    && cd ../docs && npx tsc \
    && cd ../jobs && npx tsc \
    && cd ../public-api && npx tsc

# Plugins import each other by package name (the weather plugin, the databases plugin ...); node resolves them from the importing plugin's real path (/app/plugins/<name>),
# so every plugin must be reachable from /app/node_modules
RUN for dir in /app/plugins/*/; do name=$(basename "$dir"); [ -e "/app/node_modules/@qodalis/server-plugin-$name" ] || ln -sfn "../../plugins/$name" "/app/node_modules/@qodalis/server-plugin-$name"; done

COPY src/ src/
RUN npm run build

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

ENV PORT=8047
EXPOSE 8047

CMD ["node", "dist/src/server.js"]
