#!/usr/bin/env bash
# For the "Server install" workflow: runs the commands of docs/self-host.md as they stand there.
#   images <folder with .env> <empty folder>   backs up, removes, and restores into the empty folder
#   production                                 removes, and restores the last nightly backup; as root
#   upgrade <checkout> <new version>           backs up and upgrades Docker Compose on a single machine
#   go-back <checkout> <old version>           puts the old version and that backup in its place
# The guide's commands delete the installation named "ardurbot" or "ardurbot-prod" on this machine,
# whatever folder is given here, so the script only runs in CI.
set -euo pipefail
[[ "${CI:-}" == "true" ]] || { echo "This deletes a server. It only runs in CI." >&2; exit 1; }
kind="${1:?usage: restore-from-guide.sh images <folder> <empty folder> | production |
  upgrade <checkout> <new version> | go-back <checkout> <old version>}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
guide="$root/docs/self-host.md"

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
# Changes a command as the guide tells its reader to. Fails when there is nothing to change.
change() {
  [[ "$1" == *"$2"* ]] || { echo "The guide has no: $2" >&2; exit 1; }
  printf '%s\n' "${1//"$2"/"$3"}"
}
# Checks that the installation is gone, with the computers of its bots.
gone() {
  local left
  left="$(docker volume ls -q --filter "name=$1_"; docker ps -aq --filter label=ardurbot.managed=true)"
  [[ -z "$left" ]] || { echo "Left behind: $left" >&2; exit 1; }
}
private() {
  local others
  others="$(find "$1" -perm /077)"
  [[ -z "$others" ]] || { echo "Other people can read the backup: $others" >&2; exit 1; }
}

if [[ "$kind" == upgrade || "$kind" == go-back ]]; then
  cd "${2:?the checkout is missing}"
  version="${3:?the version is missing}"
  if [[ "$kind" == upgrade ]]; then
    run "Upgrade" "$(change "$(block Upgrade 2)" 'git pull' "git checkout -q $version")"
  else
    stamp="$(basename "$(ls -d backups/*)")"
    back="$(change "$(block Upgrade 3)" '<old version>' "$version")"
    run "Go back" "$(change "$back" '<stamp>' "$stamp")"
  fi
  exit
fi

remove="$(block 'Remove an installation' 1)"
restore="$(block Restore 1)"
placeholder='from="backups/<stamp>"'

if [[ "$kind" == images ]]; then
  cd "${2:?the folder with .env is missing}"
  restored="${3:?the empty folder is missing}"
  run "Stop the app and the bots' computers" "$(block Backup 1)"
  run "Back up" "$(block Backup 2)"
  from="$(ls -d "$PWD"/backups/*)"
  for file in env docker-compose.images.yml ardurbot.dump appdata.tgz; do
    [[ -s "$from/$file" ]] || { echo "The backup has no $file." >&2; exit 1; }
  done
  private "$from"
  run "Remove the installation" "$remove"
  gone ardurbot
  mkdir -p "$restored"
  cd "$restored"
  cp "$from/docker-compose.images.yml" .
  cp "$from/env" .env
elif [[ "$kind" == production ]]; then
  cd "$root"
  from="$(ls -d /var/backups/ardurbot/* | tail -1)"
  private "$from"
  images='-f docker-compose.images.yml'
  production='-f infra/compose/docker-compose.prod.yml'
  remove="$(change "$(change "$remove" "$images" "$production")" name=ardurbot name=ardurbot-prod)"
  run "Remove the installation" "$remove"
  gone ardurbot-prod
  files='  ardur run --rm -T --no-deps data-init tar -xzf - -C /data < "$from/appdata.tgz"'
  restore="$(change "$(change "$restore" "$images" "$production")" "$files" "$(block Restore 2)")"
  restore="$(change "$restore" 'ardur up -d --wait
)' 'ardur up -d --wait --pull never
)')"
else
  echo "Unknown kind: $kind" >&2
  exit 1
fi
run "Restore" "$(change "$restore" "$placeholder" "from=\"$from\"")"
