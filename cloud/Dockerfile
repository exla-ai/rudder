FROM node:22-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm install

COPY tsconfig.json ./
COPY src ./src
COPY app ./app
COPY editor ./editor
COPY scripts ./scripts
RUN npm run build

# The release this image is, for /health and Settings > Production releases
# (src/releases.ts). The rudder-ship skill passes both; a build without them
# stops here.
ARG RUDDER_VERSION
ARG RUDDER_COMMIT
RUN test -n "$RUDDER_VERSION" && test -n "$RUDDER_COMMIT" \
  || { echo "build with --build-arg RUDDER_VERSION=<version> --build-arg RUDDER_COMMIT=<commit> (see the rudder-ship skill)" >&2; exit 1; }
ENV RUDDER_VERSION=$RUDDER_VERSION
ENV RUDDER_COMMIT=$RUDDER_COMMIT

ENV NODE_ENV=production
ENV PORT=3000
ENV RUDDER_CLOUD_DATA_DIR=/data

EXPOSE 3000

# Not npm start: npm does not pass a stop signal on, and the server saves its
# state on that signal.
CMD ["node", "dist/server.js"]
