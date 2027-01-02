# #199: CI supplies a public mirror prefix; local builds keep Docker Hub defaults.
ARG DOCKERHUB_LIBRARY_PREFIX=
FROM ${DOCKERHUB_LIBRARY_PREFIX}node:22-bookworm@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client ca-certificates && rm -rf /var/lib/apt/lists/*
# The Board of a server runs this program. It belongs to root, so nothing in the running container
# can replace it. Its license is next to it, and so are those of the libraries inside it: after a
# new version run "node scripts/beads-notices.mjs".
ARG BEADS_VERSION=1.2.2
RUN set -eu; \
  arch=$(dpkg --print-architecture); \
  case "$arch" in \
    amd64) sum=8140098a51d3b81d5548d1c5e6db1a2d9930e5d141efe2a4bff7d079c4d321e8 ;; \
    arm64) sum=501f38a1070d4b9b3b6261a86a3c92c4a52366869021560430a4bb0036afd83a ;; \
    *) echo "There is no Beads for $arch." >&2; exit 1 ;; \
  esac; \
  curl -fsSL --retry 3 --retry-all-errors --connect-timeout 20 --max-time 300 -o /tmp/beads.tar.gz \
    "https://github.com/gastownhall/beads/releases/download/v$BEADS_VERSION/beads_${BEADS_VERSION}_linux_$arch.tar.gz"; \
  echo "$sum  /tmp/beads.tar.gz" | sha256sum -c -; \
  install -d /usr/local/share/beads; \
  tar -xzf /tmp/beads.tar.gz -C /usr/local/share/beads --no-same-owner bd LICENSE; \
  rm /tmp/beads.tar.gz; \
  ln -s /usr/local/share/beads/bd /usr/local/bin/bd; \
  HOME=$(mktemp -d) bd version
COPY --chmod=644 infra/compose/beads-notices.txt /usr/local/share/beads/NOTICES.txt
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
