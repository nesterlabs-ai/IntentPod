#!/usr/bin/env bash
# Optional local-test installation from the upstream Attendee source.
set -euo pipefail
umask 077
revision=a37069bdeee168ff3aed2b28d312b7f88e229906
provider_dir="${NESTERAI_PROVIDER_DIRECTORY:-$PWD/.nesterai/providers}/attendee"
mode="${1:-prepare}"
case "$mode" in prepare|start|status|account-help) ;; *) echo 'Usage: bash nesterai-attendee-setup.sh prepare|start|status|account-help' >&2; exit 2;; esac
for command in git docker; do command -v "$command" >/dev/null || { echo "Install $command first." >&2; exit 1; }; done
mkdir -p "$provider_dir"
if [ ! -d "$provider_dir/source/.git" ]; then
  git clone --no-checkout https://github.com/attendee-labs/attendee.git "$provider_dir/source"
  git -C "$provider_dir/source" checkout --detach "$revision"
fi
[ "$(git -C "$provider_dir/source" rev-parse HEAD)" = "$revision" ] || { echo 'Existing source has another revision; inspect it before updating.' >&2; exit 1; }
provider_dir="$(cd "$provider_dir" && pwd -P)"
project="nesterai-attendee-$(printf '%s' "$provider_dir" | cksum | cut -d' ' -f1)"
cd "$provider_dir/source"
cat > "$provider_dir/compose.local.yml" <<'COMPOSE'
services:
  attendee-app-local:
    ports: !override ['127.0.0.1:8000:8000']
COMPOSE
compose=(docker compose --project-name "$project" -f dev.docker-compose.yaml -f "$provider_dir/compose.local.yml")
case "$mode" in
  prepare)
    docker info >/dev/null
    "${compose[@]}" build
    if [ ! -f .env ]; then
      "${compose[@]}" run --rm --no-deps attendee-app-local python init_env.py > .env.pending
      mv .env.pending .env
    fi
    echo "Prepared a local test installation. Fill in the AWS values in $provider_dir/source/.env privately."
    echo 'Then run this script with start. Review the upstream license and deployment guide before use.'
    echo 'Production meeting bots require the upstream isolated Kubernetes deployment; this local-test stack uses Celery.'
    ;;
  start)
    [ -f .env ] || { echo 'Run prepare and configure the private .env file first.' >&2; exit 1; }
    "${compose[@]}" up -d --wait --wait-timeout 300
    "${compose[@]}" exec -T attendee-app-local python manage.py migrate
    echo 'Attendee test services started. Open http://127.0.0.1:8000, create and verify your account, then create a project API key.'
    echo "The local confirmation link appears in: docker compose --project-name $project -f dev.docker-compose.yaml logs attendee-app-local"
    echo 'Enter the API URL/key in Pod Integrations > Attendee. Configure its signed public callback before enabling attendance in Meetings.'
    ;;
  account-help) "${compose[@]}" logs --tail 100 attendee-app-local ;;
  status) "${compose[@]}" ps ;;
esac
