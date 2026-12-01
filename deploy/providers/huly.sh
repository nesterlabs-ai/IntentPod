#!/usr/bin/env bash
# Optional upstream Huly + pinned Huly MCP installation. Run on a Linux host.
set -euo pipefail
umask 077
revision=ca3808a57c83518b971343df7d073753f38796ed
provider_dir="${NESTERAI_PROVIDER_DIRECTORY:-$PWD/.nesterai/providers}/huly"
mode="${1:-prepare}"
case "$mode" in prepare|start|status) ;; *) echo 'Usage: bash nesterai-huly-setup.sh prepare|start|status' >&2; exit 2;; esac
if [ "$(uname -s)" != Linux ]; then echo 'Run this installer on Linux. Connect the resulting Huly and MCP HTTPS addresses from your Pod console.' >&2; exit 1; fi
for command in git docker openssl envsubst; do command -v "$command" >/dev/null || { echo "Install $command first." >&2; exit 1; }; done
mkdir -p "$provider_dir"
provider_dir="$(cd "$provider_dir" && pwd -P)"
project="nesterai-huly-mcp-$(printf '%s' "$provider_dir" | cksum | cut -d' ' -f1)"
if [ ! -d "$provider_dir/source/.git" ]; then
  git clone --no-checkout https://github.com/hcengineering/huly-selfhost.git "$provider_dir/source"
  git -C "$provider_dir/source" checkout --detach "$revision"
fi
[ "$(git -C "$provider_dir/source" rev-parse HEAD)" = "$revision" ] || { echo 'Existing source has another revision; inspect it before updating.' >&2; exit 1; }
if [ ! -f "$provider_dir/mcp.env" ]; then
  printf 'MCP_AUTH_TOKEN=%s\n' "$(openssl rand -hex 32)" > "$provider_dir/mcp.env"
fi
cat > "$provider_dir/Dockerfile.mcp" <<'DOCKERFILE'
FROM node:22-bookworm-slim
RUN npm install --global --ignore-scripts @firfi/huly-mcp@0.55.0
USER node
CMD ["huly-mcp"]
DOCKERFILE
cat > "$provider_dir/compose.mcp.yml" <<'COMPOSE'
services:
  huly-mcp:
    build:
      context: .
      dockerfile: Dockerfile.mcp
    restart: unless-stopped
    env_file: mcp.env
    environment:
      MCP_TRANSPORT: http
      MCP_HTTP_HOST: 0.0.0.0
      MCP_HTTP_PORT: 3000
      HULY_TOOL_MODE: native
      HULY_MCP_TELEMETRY: '0'
      DO_NOT_TRACK: '1'
    ports: ['127.0.0.1:3087:3000']
    cap_drop: [ALL]
    security_opt: ['no-new-privileges:true']
COMPOSE
case "$mode" in
  prepare)
    echo "Prepared pinned upstream source and private MCP settings in $provider_dir"
    echo 'Next: run this script with start. Huly asks for its domain, TLS and storage settings.'
    ;;
  start)
    docker info >/dev/null
    # Upstream interactive setup owns Huly domain, storage and version migrations.
    (cd "$provider_dir/source" && bash setup.sh)
    docker compose --project-name "$project" -f "$provider_dir/compose.mcp.yml" up -d --build
    echo 'Huly setup completed and the MCP container was started. Connection health is not yet verified.'
    echo "MCP bearer credential: read MCP_AUTH_TOKEN from $provider_dir/mcp.env privately."
    echo 'Route an HTTPS MCP address to 127.0.0.1:3087. Keep that bearer credential in Pod, then add the Huly URL, workspace and account token.'
    echo 'Return to Integrations > Boards, discover tools and verify live access before starting a project.'
    ;;
  status)
    (cd "$provider_dir/source" && docker compose ps)
    docker compose --project-name "$project" -f "$provider_dir/compose.mcp.yml" ps
    ;;
esac
