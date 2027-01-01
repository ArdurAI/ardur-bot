# #199: CI supplies a public mirror prefix; local builds keep Docker Hub defaults.
ARG DOCKERHUB_LIBRARY_PREFIX=
FROM ${DOCKERHUB_LIBRARY_PREFIX}node:22-bookworm@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client ca-certificates && rm -rf /var/lib/apt/lists/*
# One place for the pnpm that the build downloads. In the default place only root finds it, and
# USER node would download it again at every new start: without internet the app would not start.
ENV COREPACK_HOME=/usr/local/share/corepack
RUN corepack enable
WORKDIR /app
# Normalize modes: a restrictive host umask (e.g. 077 on hardened hosts) would otherwise
# leave the copied tree unreadable to USER node at runtime.
COPY --chmod=755 . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @ardurbot/db generate
RUN ARDURBOT_ALLOW_DEV_SECRETS=1 pnpm --filter @ardurbot/web build
RUN install -d -m 750 -o node -g node /data /app/apps/web/node_modules/.vite-temp
ARG GIT_SHA
ENV NODE_ENV=production
ENV GIT_SHA=$GIT_SHA
# The services must never take this container for the owner's own computer.
ENV ARDURBOT_CONTAINER=1
EXPOSE 3100 5173 7091
USER node
CMD ["pnpm", "--filter", "@ardurbot/api", "start"]
