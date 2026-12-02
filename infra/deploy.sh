#!/usr/bin/env bash
# Deploys MeetBot on the VPS with a prebuilt image from GHCR.
# Called by GitHub Actions over SSH (.github/workflows/deploy.yml), or by hand on the VPS:
#   /srv/bot/infra/deploy.sh <image-tag>     # e.g. 3f9c2a1b7d40 (first 12 chars of the commit)
#   /srv/bot/infra/deploy.sh <old-tag>       # rollback = deploy an older tag (kept in GHCR)
#
# Never touches the S2T stack, the shared Caddy or /srv/edge-sites.
set -euo pipefail

export IMAGE_TAG="${1:?usage: infra/deploy.sh <image-tag>}"
export IMAGE_REGISTRY="${IMAGE_REGISTRY:-ghcr.io/glinckio}"

cd "$(dirname "$0")/.."

[[ -f .env ]] || { echo "✖ missing $(pwd)/.env (copy .env.example and fill it in)"; exit 1; }
docker network inspect s2t-edge >/dev/null 2>&1 \
  || { echo "✖ docker network s2t-edge not found (the S2T edge stack creates it)"; exit 1; }
mkdir -p repos data

compose() { docker compose -f docker-compose.yml -p bot "$@"; }

echo "▶ deploying $IMAGE_REGISTRY/meetbot:$IMAGE_TAG"

# Download first, so the running version keeps serving if the pull fails.
compose pull bot
compose up -d --no-build --remove-orphans

# Wait for the container's own HEALTHCHECK.
status=""
for _ in $(seq 1 40); do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$(compose ps -q bot)" 2>/dev/null || true)"
  [[ "$status" == "healthy" ]] && break
  sleep 3
done
[[ "$status" == "healthy" ]] || { echo "✖ bot is not healthy ($status)"; compose logs --tail 50 bot; exit 1; }

compose ps
# Only our own old images (label set in the Dockerfile); a week stays on disk for quick rollbacks.
docker image prune -af --filter "until=168h" --filter "label=app=meetbot" >/dev/null
echo "✔ deployed ($IMAGE_TAG)"
