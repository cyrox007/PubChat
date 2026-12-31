#!/usr/bin/env bash
# CI-only: each browser profile is a separate synthetic PostgreSQL/Redis world.
set -Eeuo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
PLAYWRIGHT=/tmp/pubchat-playwright/node_modules/.bin/playwright

require_browser_ci() {
  # The fixture SQL is never safe against a developer or production database.
  [[ ${GITHUB_ACTIONS:-} == true && ${DB_HOST:-} == 127.0.0.1 &&
     ${DB_NAME:-} == chat_browser_ci && ${DB_USER:-} == pubchat &&
     ${DB_PORT:-} =~ ^[0-9]+$ && ${REDIS_URL:-} =~ ^redis://127\.0\.0\.1:[0-9]+/0$ &&
     ${DEBUG:-} == True && ${SERVER_HTTP_PROTOCOL:-} == http:// &&
     ${SERVER_ADDR:-} == 127.0.0.1 && ${SERVER_PORT:-} =~ ^[0-9]+$ &&
     ${PUBCHAT_BROWSER_BASE_URL:-} =~ ^http://127\.0\.0\.1:[0-9]+$ &&
     ${FRONTEND_URL:-} == "${PUBCHAT_BROWSER_BASE_URL}" &&
     ${PUBCHAT_DEV_BACKEND:-} == "http://127.0.0.1:${SERVER_PORT}" ]] || {
    echo 'Refusing to rotate browser fixtures outside the isolated GitHub Actions services' >&2
    return 1
  }
  redis_base=${REDIS_URL%/0}
  frontend_port=${PUBCHAT_BROWSER_BASE_URL##*:}
}

rotate_database() {
  # Keep the completed profile's DB for diagnosis; never clear or drop it.
  # The new DB retains the exact name checked by existing fixture guards.
  python - "$1" <<'PY'
import os
import sys
import psycopg2
from psycopg2 import sql

profile = sys.argv[1]
assert profile in {'chromium', 'firefox', 'webkit', 'mobile-chromium', 'chrome', 'edge', 'iphone-webkit'}
assert os.environ['GITHUB_ACTIONS'] == 'true'
assert os.environ['DB_HOST'] == '127.0.0.1'
assert os.environ['DB_NAME'] == 'chat_browser_ci' and os.environ['DB_USER'] == 'pubchat'
archive = 'chat_browser_ci_' + profile.replace('-', '_')
conn = psycopg2.connect(host='127.0.0.1', port=os.environ['DB_PORT'], dbname='postgres',
                        user='pubchat', password=os.environ['DB_PASSWORD'])
try:
    conn.autocommit = True
    with conn.cursor() as cur:
        cur.execute("SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'chat_browser_ci'")
        if cur.fetchone() != ('pubchat',):
            raise RuntimeError('Browser fixture database owner mismatch')
        cur.execute("SELECT 1 FROM pg_database WHERE datname = %s", (archive,))
        if cur.fetchone():
            raise RuntimeError('Browser profile archive already exists')
        cur.execute(sql.SQL('ALTER DATABASE {} RENAME TO {}').format(
            sql.Identifier('chat_browser_ci'), sql.Identifier(archive)))
        cur.execute('CREATE DATABASE chat_browser_ci OWNER pubchat')
finally:
    conn.close()
PY
}

stop_backend() {
  if [[ -n ${backend_pid:-} ]]; then
    kill "$backend_pid" 2>/dev/null || true
    wait "$backend_pid" 2>/dev/null || true
    backend_pid=''
  fi
}

cleanup() {
  if [[ ${keep_stack:-false} == true ]]; then return; fi
  stop_backend
  if [[ -n ${frontend_pid:-} ]]; then
    kill "$frontend_pid" 2>/dev/null || true
    wait "$frontend_pid" 2>/dev/null || true
  fi
}

start_profile() {
  local profile=$1 index=$2
  export REDIS_URL="$redis_base/$index"
  python - "$profile" <<'PY'
import os
import sys
import redis
client = redis.Redis.from_url(os.environ['REDIS_URL'])
try:
    if client.dbsize() != 0:
        raise RuntimeError('Browser profile Redis DB is not fresh')
finally:
    client.close()
print('BROWSER_PROFILE_FRESH_REDIS:', sys.argv[1])
PY
  (cd "$ROOT/backend" && alembic upgrade head)
  local log="/tmp/pubchat-browser-backend-$profile.log"
  (cd "$ROOT/backend" && exec nohup python -m uvicorn app:app --host 127.0.0.1 --port "$SERVER_PORT") > "$log" 2>&1 &
  backend_pid=$!
  echo "$backend_pid" >/tmp/pubchat-browser-backend.pid
  for _ in $(seq 1 60); do
    if kill -0 "$backend_pid" 2>/dev/null && kill -0 "$frontend_pid" 2>/dev/null &&
       curl --fail --silent "http://127.0.0.1:$SERVER_PORT/health/ready" >/dev/null &&
       curl --fail --silent "$PUBCHAT_BROWSER_BASE_URL/registration" >/dev/null; then
      return
    fi
    sleep 1
  done
  tail -n 200 "$log" >&2 || true
  echo "Browser stack did not become ready: $profile" >&2
  return 1
}

report_budget() {
  python - "$1" <<'PY'
import hashlib
import hmac
import os
import sys
import redis
# Aggregate counts only, never raw IPs, credentials or Redis key names.
client = redis.Redis.from_url(os.environ['REDIS_URL'])
try:
    peer = hmac.new(os.environ['CSRF_SECRET_KEY'].encode(), b'127.0.0.1', hashlib.sha256).hexdigest()[:32]
    counts = {kind: int(client.get(f'pubchat:identity:{kind}_preflight:3600:{peer}') or 0)
              for kind in ('registration', 'login', 'handle')}
    print('BROWSER_PROFILE_HOURLY_BUDGET:', sys.argv[1], counts)
finally:
    client.close()
PY
}

main() {
  local config
  local -a profiles
  case ${1:-} in
    baseline) config=playwright.config.mjs; profiles=(chromium firefox webkit mobile-chromium) ;;
    extended) config=playwright.extended.config.mjs; profiles=(chrome edge iphone-webkit) ;;
    *) echo 'Expected baseline or extended browser matrix' >&2; return 1 ;;
  esac
  [[ $# == 1 ]] || return 1
  require_browser_ci
  [[ -x "$PLAYWRIGHT" ]] || { echo 'Playwright installation missing' >&2; return 1; }
  backend_pid='' frontend_pid='' keep_stack=false
  trap cleanup EXIT
  : > /tmp/pubchat-browser-backend.log
  (cd "$ROOT/frontend" && exec nohup node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port "$frontend_port") >/tmp/pubchat-browser-frontend.log 2>&1 &
  frontend_pid=$!
  echo "$frontend_pid" >/tmp/pubchat-browser-frontend.pid
  local failed=0 index profile status
  for index in "${!profiles[@]}"; do
    profile=${profiles[$index]}
    start_profile "$profile" "$index"
    status=0
    # The original config, project selection, retries and assertions are intact.
    (cd "$ROOT/frontend" && "$PLAYWRIGHT" test --config="$config" --project="$profile" --output="test-results/$profile") || status=$?
    report_budget "$profile"
    stop_backend
    cat "/tmp/pubchat-browser-backend-$profile.log" >> /tmp/pubchat-browser-backend.log
    if (( status != 0 )); then
      failed=1
      echo "Browser profile failed: $profile" >&2
      tail -n 200 "/tmp/pubchat-browser-backend-$profile.log" >&2 || true
    fi
    if (( index + 1 < ${#profiles[@]} )); then rotate_database "$profile"; fi
  done
  (( failed == 0 )) || return 1
  # Only the existing temporary UX-before screenshot job needs another stack.
  # Give its extra fixture a clean DB as well; do not reuse another profile's rates.
  if [[ ${PUBCHAT_KEEP_BROWSER_STACK:-false} == true ]]; then
    rotate_database "${profiles[${#profiles[@]}-1]}"
    start_profile ux-before "${#profiles[@]}"
    keep_stack=true
  fi
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
