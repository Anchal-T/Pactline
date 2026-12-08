#!/usr/bin/env bash
# Runs on the EC2 host, started over SSH by .github/workflows/deploy-backend.yml. Not for local use.
#
#   remote-deploy.sh <deploy-dir> <image-ref> <registry-user>
#
# The registry token is read from the first line of stdin so it never appears in argv or the environment.
# <deploy-dir> is absolute, or relative to the SSH user's home (the workflow passes "Pactline"). It is resolved to an
# absolute path once, below, and only that absolute path is used afterwards. It holds the server's .env (never read
# or written here, only handed to Compose). The workflow uploads
# docker-compose.yml and this script to <deploy-dir>/.pactline-deploy/, which also keeps the state files:
#   .deploy-image           image of the last deploy that passed its health checks
#   .deploy-image.previous  the image that deploy replaced (the rollback target)
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "usage: remote-deploy.sh <deploy-dir> <image-ref> <registry-user>" >&2
  exit 64
fi
deploy_dir_arg=$1
image=$2
registry_user=$3

readonly project_name=pactline
readonly min_free_mib=600
readonly health_timeout_s=180
readonly up_timeout_s=300

IFS= read -r registry_token || true
if [ -z "$registry_token" ]; then
  echo "::error::No registry token on stdin" >&2
  exit 64
fi

# Resolve once, relative to $HOME. Every later path is built from the absolute result; re-using the argument after the
# cd would resolve it a second time (Pactline/Pactline).
case $deploy_dir_arg in
  /*) deploy_dir=$deploy_dir_arg ;;
  *) deploy_dir=$HOME/$deploy_dir_arg ;;
esac
if ! resolved_dir=$(cd -- "$deploy_dir" 2>/dev/null && pwd); then
  echo "::error::Deploy directory '$deploy_dir_arg' does not exist on the server (looked for $deploy_dir)" >&2
  exit 1
fi
deploy_dir=$resolved_dir
state_dir="$deploy_dir/.pactline-deploy"
cd "$deploy_dir"

# Same project name as the containers already running (docker-compose.yml also sets name: pactline), so Compose
# replaces them in place instead of starting a second project. The project directory is the deploy directory, which
# is also where Compose looks for .env.
compose_cmd=(docker compose -p "$project_name" --project-directory "$deploy_dir" --env-file "$deploy_dir/.env"
  -f "$state_dir/docker-compose.yml")
compose() {
  "${compose_cmd[@]}" "$@"
}

docker_config=$(mktemp -d)
previous=""

# The registry credential lives only in a throwaway client config, never in ~/.docker/config.json.
cleanup() {
  status=$?
  rm -rf "$docker_config"
  if [ "$status" -ne 0 ]; then
    echo "--- deploy failed (exit $status); diagnostics ---"
    compose ps -a || true
    compose logs --no-color --tail 60 migrate api worker || true
    if [ -n "$previous" ]; then
      echo "Rollback target (last known good): $previous"
      echo "Re-run the workflow with that commit, or on the host:"
      echo "  cd $deploy_dir && PACTLINE_IMAGE=$previous docker compose -p $project_name --project-directory . --env-file .env -f .pactline-deploy/docker-compose.yml up -d --pull never api worker"
    fi
  fi
}
trap cleanup EXIT

[ -f "$deploy_dir/.env" ] || { echo "::error::$deploy_dir/.env not found on the server" >&2; exit 1; }
[ -f "$state_dir/docker-compose.yml" ] || { echo "::error::compose file was not uploaded" >&2; exit 1; }

if [ -f "$state_dir/.deploy-image" ]; then
  previous=$(<"$state_dir/.deploy-image")
else
  api_container=$(compose ps -q api 2>/dev/null | head -n 1 || true)
  if [ -n "$api_container" ]; then
    previous=$(docker inspect -f '{{.Config.Image}}' "$api_container" 2>/dev/null || true)
  fi
fi
echo "Deploying: $image"
echo "Replacing: ${previous:-<none found>}"

docker image prune -f >/dev/null
free_mib=$(df --output=avail -BM / | tail -n 1 | tr -dc '0-9')
echo "Free disk on /: ${free_mib} MiB"
if [ "$free_mib" -lt "$min_free_mib" ]; then
  echo "::error::Less than ${min_free_mib} MiB free on /; free space by hand before deploying" >&2
  exit 1
fi

registry=${image%%/*}
printf '%s\n' "$registry_token" | docker --config "$docker_config" login "$registry" -u "$registry_user" --password-stdin >/dev/null
docker --config "$docker_config" pull --quiet "$image" >/dev/null
unset registry_token
echo "Pulled $image"

# Shell environment outranks .env in Compose, so this selects the image without editing the server's .env.
# --pull never and --no-build make sure Compose can only run the image pulled above. Only migrate (a dependency),
# api and worker are named, which leaves Caddy exactly as it is. migrate must exit 0 before api and worker start.
export PACTLINE_IMAGE=$image
timeout "$up_timeout_s" "${compose_cmd[@]}" up -d --no-build --pull never api worker

wait_healthy() {
  local service=$1 deadline=$((SECONDS + health_timeout_s)) container state running_image running_project
  while [ "$SECONDS" -lt "$deadline" ]; do
    container=$(compose ps -q "$service" | head -n 1)
    if [ -n "$container" ]; then
      state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container")
      running_image=$(docker inspect -f '{{.Config.Image}}' "$container")
      running_project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$container")
      if [ "$running_project" != "$project_name" ]; then
        echo "::error::$service belongs to Compose project '$running_project', expected '$project_name'" >&2
        return 1
      fi
      if [ "$running_image" != "$image" ]; then
        echo "::error::$service runs $running_image, expected $image" >&2
        return 1
      fi
      case $state in
        healthy) echo "$service: healthy"; return 0 ;;
        unhealthy | exited | dead) echo "::error::$service is $state" >&2; return 1 ;;
        *) ;;
      esac
    fi
    sleep 3
  done
  echo "::error::$service did not become healthy within ${health_timeout_s}s" >&2
  return 1
}
wait_healthy api
wait_healthy worker

api_addr=$(compose port api 3001)
local_url="http://127.0.0.1:${api_addr##*:}/health"
curl -fsS --max-time 10 --retry 5 --retry-delay 3 --retry-connrefused -o /dev/null -w "local health: HTTP %{http_code}\n" "$local_url"

printf '%s\n' "$image" >"$state_dir/.deploy-image.tmp"
mv "$state_dir/.deploy-image.tmp" "$state_dir/.deploy-image"
if [ -n "$previous" ] && [ "$previous" != "$image" ]; then
  printf '%s\n' "$previous" >"$state_dir/.deploy-image.previous"
fi

# Prune only after the new image passed its checks. Keep the new and the previous backend image (rollback without a
# registry login); remove older ones. Nothing else is touched, and no build cache exists on this host.
docker image ls --format '{{.Repository}}:{{.Tag}}' | while IFS= read -r ref; do
  case $ref in
    *:\<none\>) continue ;;
    pactline-backend:* | */pactline-backend:*) ;;
    *) continue ;;
  esac
  if [ "$ref" = "$image" ] || [ "$ref" = "$previous" ]; then
    continue
  fi
  docker image rm "$ref" >/dev/null || echo "kept $ref (still in use)"
done
docker image prune -f >/dev/null

echo "--- result ---"
compose ps
docker image ls --format 'table {{.Repository}}:{{.Tag}}\t{{.Size}}' | grep -E 'REPOSITORY|pactline-backend' || true
free -m | head -n 2
df -h / | tail -n 1
