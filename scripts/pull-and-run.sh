#!/bin/bash
# Starts the production server from the published image, then keeps it up to
# date. Every POLL_INTERVAL seconds (an hour by default) it looks for a new
# commit on main, and once that commit's tests have passed and its image is
# published, deploys exactly that image. Runs until it is stopped; the server
# keeps running after that.
#
# Docker is run with sudo. The hourly checks can't ask for a password, so they
# need passwordless sudo (or run the whole script as root).

set -euo pipefail

REPO=kern/filepizza
IMAGE=kern/filepizza
POLL_INTERVAL=${POLL_INTERVAL:-3600}

log() {
  echo "[pull-and-run] $(date -u +%FT%TZ) $*"
}

compose() {
  sudo -n docker compose -f docker-compose.production.yml "$@"
}

# The commit the running server's image was built from (empty if unknown).
running_commit() {
  local container
  container=$(compose ps -q filepizza) || return 1
  [ -n "$container" ] || return 0
  sudo -n docker inspect --format \
    '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$container"
}

# Whether a workflow has succeeded on main for a commit.
workflow_passed() {
  local response
  response=$(curl -fsS --max-time 30 \
    "https://api.github.com/repos/$REPO/actions/workflows/$1/runs?head_sha=$2&branch=main&status=success&per_page=1") || return 1
  [[ $response =~ \"total_count\":\ *[1-9] ]]
}

# `set -e` is off in here, because the caller handles failure, so every step
# that matters checks for itself.
update() {
  local latest running workflow
  git fetch --quiet origin main || return 1
  latest=$(git rev-parse FETCH_HEAD) || return 1
  running=$(running_commit) || return 1
  [ "$latest" != "$running" ] || return 0

  # tests.yml is CI; main.yml publishes the image.
  for workflow in tests.yml main.yml; do
    if ! workflow_passed "$workflow" "$latest"; then
      log "${latest:0:7} is new, but $workflow has not passed for it yet"
      return 0
    fi
  done

  log "updating from ${running:-an unknown version} to $latest"
  # `latest` may already be a newer, untested commit, so pull this one by its
  # tag and give it the name the compose file uses.
  sudo -n docker pull "$IMAGE:${latest:0:7}" || return 1
  git merge --ff-only "$latest" || return 1
  sudo -n docker tag "$IMAGE:${latest:0:7}" "$IMAGE:latest" || return 1
  compose up -d --no-build || return 1
  log "now running $latest"
}

poll() {
  while true; do
    sleep "$POLL_INTERVAL"
    update || log 'update failed; trying again at the next check'
  done
}

# In a function, so bash has read all of it before an update replaces this file.
main() {
  git pull origin main
  sudo docker pull "$IMAGE:latest"
  sudo docker compose -f docker-compose.production.yml up -d

  if ! sudo -k -n true 2>/dev/null; then
    log 'WARNING: sudo needs a password here, so automatic updates will fail'
  fi

  poll &
  trap "kill $! 2>/dev/null || true" EXIT
  trap 'exit 130' INT

  # This keeps following when an update replaces the server's container. It only
  # ends if everything stops, in which case wait for it to come back.
  # Ctrl-C may only reach Docker, as sudo can give it a terminal of its own, so
  # its exit status has to be checked too.
  while true; do
    compose logs -f || [ $? -ne 130 ] || exit 130
    sleep 5
  done
}

main "$@"
