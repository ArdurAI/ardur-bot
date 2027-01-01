#!/usr/bin/env bash
# Starts the API in its container. It is part of the image, so a new version brings its own start
# also to a server that keeps an older Compose file.
set -euo pipefail
cd "$(dirname "$0")/../../apps/api"
node --import tsx ../../packages/db/src/migrate-server.ts
exec node --import tsx src/index.ts
