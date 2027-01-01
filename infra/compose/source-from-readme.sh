#!/usr/bin/env bash
# For the "Server install" workflow: "Run from source" with the commands of the README.
#   prepare   makes .env and runs everything before "pnpm dev"
#   start     starts "pnpm dev" in the background; stops it first, as Ctrl+C does, when it runs
set -euo pipefail
[[ "${CI:-}" == "true" ]] || { echo "This replaces .env. It only runs in CI." >&2; exit 1; }
cd "$(dirname "$0")/../.."
state="${RUNNER_TEMP:?}"

case "${1:-}" in
  prepare)
    commands="$(awk '
      /site-facts:from-source:start/ { on = 1 }
      /site-facts:from-source:end/ { on = 0 }
      on && $0 == "```sh" { take = (++n == 2); next }
      $0 == "```" { take = 0 }
      take
    ' README.md)"
    [[ "$commands" == *$'\n'"pnpm dev" ]] || { echo "The README ends differently." >&2; exit 1; }
    cp .env.example .env
    password="$(openssl rand -hex 16)"
    sed -i -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$password|" \
      -e "s|REPLACE_WITH_POSTGRES_PASSWORD|$password|" .env
    for name in BETTER_AUTH_SECRET ENCRYPTION_KEY SCREEN_PROXY_SECRET SANDBOX_SUPERVISOR_TOKEN; do
      sed -i "s|^$name=.*|$name=$(openssl rand -hex 32)|" .env
    done
    printf '%s\n' "${commands%pnpm dev}"
    bash -euo pipefail -c "${commands%pnpm dev}"
    ;;
  start)
    if [[ -f "$state/dev.pid" ]]; then
      group="$(cat "$state/dev.pid")"
      kill -INT -- "-$group"
      for _ in $(seq 60); do
        kill -0 -- "-$group" 2>/dev/null || break
        sleep 1
      done
      if kill -0 -- "-$group" 2>/dev/null; then
        ps -o pid,pgid,args -g "$group" >&2 || true
        echo "pnpm dev still runs a minute after Ctrl+C." >&2
        exit 1
      fi
    fi
    # Job control gives the program a process group of its own, as in a terminal.
    set -m
    pnpm dev >> "$state/dev.log" 2>&1 < /dev/null &
    echo "$!" > "$state/dev.pid"
    for _ in $(seq 60); do
      if curl -fsS http://127.0.0.1:3100/health &&
        curl -fsS -o /dev/null http://127.0.0.1:5173/; then exit 0; fi
      sleep 3
    done
    echo "The server does not answer." >&2
    exit 1
    ;;
  *)
    echo "usage: source-from-readme.sh prepare | start" >&2
    exit 1
    ;;
esac
