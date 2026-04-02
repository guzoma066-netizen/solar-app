#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ ! -f "$ROOT_DIR/apps/backend/.env" ]; then
  cp "$ROOT_DIR/apps/backend/.env.example" "$ROOT_DIR/apps/backend/.env"
fi

docker compose -f "$ROOT_DIR/docker-compose.dev.yml" up -d

npm install
