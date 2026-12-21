#!/usr/bin/env bash
# Start or stop the real open-source app the acceptance check maps: the FastAPI team's
# full-stack-fastapi-template (MIT), at a fixed commit. Only its backend runs: the API on
# 127.0.0.1:8020 and its Postgres in Docker on 127.0.0.1:5447. Needs git, uv and Docker.
#
#   e2e/realapp/app.sh start    clone (once), start the database and the API, seed the first superuser
#   e2e/realapp/app.sh stop     stop the API this script started and remove its database container
#
# Every start makes fresh random test values (secret key, database and superuser passwords)
# in .app/app.env, which the check reads. Nothing secret is kept in this repository.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
app="$here/.app"
repo="https://github.com/fastapi/full-stack-fastapi-template.git"
commit="19245037d83a87900fa78a23940a315cc98c8cc4"
port="${REALAPP_PORT:-8020}"
db_port="${REALAPP_DB_PORT:-5447}"
db="sentinly-realapp-db"

stop() {
  if [ -f "$app/server.pid" ]; then
    kill "$(cat "$app/server.pid")" 2>/dev/null || true
    rm -f "$app/server.pid"
  fi
  docker rm -f "$db" >/dev/null 2>&1 || true
}

start() {
  if [ ! -d "$app/backend" ]; then
    rm -rf "$app"
    git init -q "$app"
    git -C "$app" fetch -q --depth 1 "$repo" "$commit"
    git -C "$app" -c advice.detachedHead=false checkout -q FETCH_HEAD
  fi
  stop

  local secret db_pass admin_pass
  secret="$(openssl rand -hex 24)"
  db_pass="$(openssl rand -hex 12)"
  admin_pass="$(openssl rand -hex 12)"
  cat > "$app/app.env" <<EOF
FASTAPI_ENV=development
PROJECT_NAME="Full Stack FastAPI Project"
SECRET_KEY=$secret
FIRST_SUPERUSER=admin@example.com
FIRST_SUPERUSER_PASSWORD=$admin_pass
EMAILS_FROM_EMAIL=info@example.com
DATABASE_URL=postgresql://postgres:$db_pass@127.0.0.1:$db_port/app
REALAPP_URL=http://127.0.0.1:$port
EOF
  set -a
  # shellcheck disable=SC1091
  . "$app/app.env"
  set +a

  docker run -d --name "$db" -e POSTGRES_PASSWORD="$db_pass" -e POSTGRES_DB=app -p "127.0.0.1:$db_port:5432" postgres:18 >/dev/null
  for _ in $(seq 1 60); do
    docker exec "$db" pg_isready -q -U postgres -d app 2>/dev/null && break
    sleep 1
  done

  (cd "$app" && uv sync -q --frozen --package app)
  cd "$app/backend"
  ../.venv/bin/alembic upgrade head >/dev/null 2>&1
  ../.venv/bin/python app/initial_data.py >/dev/null 2>&1
  # The app serves its built frontend from here; the API doesn't need it, so it stays empty.
  mkdir -p app/frontend
  nohup ../.venv/bin/fastapi run --host 127.0.0.1 --port "$port" > "$app/server.log" 2>&1 &
  echo $! > "$app/server.pid"
  for _ in $(seq 1 60); do
    curl -sf "http://127.0.0.1:$port/api/v1/utils/health-check/" >/dev/null && { echo "The real app is up on http://127.0.0.1:$port"; return 0; }
    sleep 1
  done
  echo "The real app didn't come up. Its log: $app/server.log" >&2
  return 1
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  *) echo "Usage: $0 start|stop" >&2; exit 2 ;;
esac
