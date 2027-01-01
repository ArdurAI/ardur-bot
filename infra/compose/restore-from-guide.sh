#!/usr/bin/env bash
# For the "Server install" workflow: runs the commands of docs/self-host.md exactly as they stand
# there. It backs up the installation in the given folder, removes it, and restores it into an
# empty folder. The guide's commands delete the installation named "ardurbot" on this machine,
# whatever folder is given here, so the script only runs in CI.
set -euo pipefail
[[ "${CI:-}" == "true" ]] || { echo "This deletes a server. It only runs in CI." >&2; exit 1; }
server="${1:?usage: restore-from-guide.sh <folder with .env> <empty folder>}"
restored="${2:?usage: restore-from-guide.sh <folder with .env> <empty folder>}"
guide="$(cd "$(dirname "$0")/../.." && pwd)/docs/self-host.md"

# Prints the nth bash block of a section.
block() {
  local found
  found="$(awk -v heading="## $1" -v want="$2" '
    $0 == heading { on = 1; next }
    /^## / { on = 0 }
    on && $0 == "```bash" { take = (++n == want); next }
    $0 == "```" { take = 0 }
    take
  ' "$guide")"
  [[ -n "$found" ]] || { echo "No command $2 under \"$1\" in the guide." >&2; exit 1; }
  printf '%s\n' "$found"
}
run() { printf '%s\n' "==> $1" "$2"; bash -euo pipefail -c "$2"; }

cd "$server"
run "Stop the app and the bots' computers" "$(block Backup 1)"
run "Back up" "$(block Backup 2)"
from="$(ls -d "$PWD"/backups/*)"
for file in env docker-compose.images.yml ardurbot.dump appdata.tgz; do
  [[ -s "$from/$file" ]] || { echo "The backup has no $file." >&2; exit 1; }
done
others="$(find "$from" -perm /077)"
[[ -z "$others" ]] || { echo "Other people can read the backup: $others" >&2; exit 1; }

run "Remove the installation" "$(block 'Remove an installation' 1)"
left="$(docker volume ls -q --filter name=ardurbot_; docker ps -aq --filter label=ardurbot.managed=true)"
[[ -z "$left" ]] || { echo "Left behind: $left" >&2; exit 1; }

mkdir -p "$restored"
cd "$restored"
cp "$from/docker-compose.images.yml" .
cp "$from/env" .env
restore="$(block Restore 1)"
placeholder='from="backups/<stamp>"'
[[ "$restore" == *"$placeholder"* ]] || { echo "The guide has no $placeholder." >&2; exit 1; }
chosen="from=\"$from\""
run "Restore" "${restore/"$placeholder"/$chosen}"
