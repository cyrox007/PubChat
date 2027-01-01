#!/usr/bin/env bash
# CI-only: each browser profile is a separate synthetic PostgreSQL/Redis world.
set -Eeuo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
PLAYWRIGHT=/tmp/pubchat-playwright/node_modules/.bin/playwright
# The four P1 retry races create additional accounts in quick succession.
# Give them their own synthetic fixture without relaxing the product's 30/min budget.
SESSION_RETRY_PATTERN='Session mutation retry remains bound to originating login \((different-account|same-account-new-session|same-session|refresh-in-flight)\)$'
# The standard multi-account UI specs alone consume roughly half the full
# profile's registration budget. Keep them separate from the other specs.
MULTI_ACCOUNT_PATTERN='(?:activity-ux-01|call-overlay-ux-01|chat-photo-attachment|device-sessions-ux-01|people-ux-01)\.spec\.mjs'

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
assert profile.removesuffix('-session-retry').removesuffix('-multi-account') in {'chromium', 'firefox', 'webkit', 'mobile-chromium', 'chrome', 'edge', 'iphone-webkit'}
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
    minute = {kind: int(client.get(f'pubchat:identity:{kind}_preflight:60:{peer}') or 0)
              for kind in ('registration', 'login', 'handle')}
    print('BROWSER_PROFILE_CURRENT_MINUTE_BUDGET:', sys.argv[1], minute)
finally:
    client.close()
PY
}

verify_profile_selection() {
  local config=$1 profile=$2 lists
  lists=$(mktemp -d)
  (cd "$ROOT/frontend" && "$PLAYWRIGHT" test --config="$config" --project="$profile" --list --reporter=json) >"$lists/all.json"
  (cd "$ROOT/frontend" && "$PLAYWRIGHT" test --config="$config" --project="$profile" --grep-invert="$MULTI_ACCOUNT_PATTERN|$SESSION_RETRY_PATTERN" --list --reporter=json) >"$lists/standard.json"
  (cd "$ROOT/frontend" && "$PLAYWRIGHT" test --config="$config" --project="$profile" --grep="$MULTI_ACCOUNT_PATTERN" --grep-invert="$SESSION_RETRY_PATTERN" --list --reporter=json) >"$lists/multi.json"
  (cd "$ROOT/frontend" && "$PLAYWRIGHT" test --config="$config" --project="$profile" --grep="$SESSION_RETRY_PATTERN" --list --reporter=json) >"$lists/retry.json"
  python - "$lists" "$profile" <<'PY'
import json
import sys
from collections import Counter
from pathlib import Path

root = Path(sys.argv[1])
profile = sys.argv[2]

def read(name):
    report = json.loads((root / (name + '.json')).read_text())
    assert not report['errors']
    def walk(suites):
        for suite in suites:
            for spec in suite.get('specs', []):
                for test in spec['tests']:
                    assert test['projectName'] == profile
                    yield (spec['id'], spec['file'], spec['title'], test['projectName'])
            yield from walk(suite.get('suites', []))
    return Counter(walk(report['suites']))

full, standard, multi, retry = (read(name) for name in ('all', 'standard', 'multi', 'retry'))
expected = {'Session mutation retry remains bound to originating login (' + mode + ')'
            for mode in ('different-account', 'same-account-new-session', 'same-session', 'refresh-in-flight')}
assert sum(retry.values()) == 4 and len(retry) == 4
assert all(Path(item[1]).name == 'device-sessions-ux-01.spec.mjs' for item in retry)
assert {item[2] for item in retry} == expected
multi_files = {'activity-ux-01.spec.mjs', 'call-overlay-ux-01.spec.mjs',
               'chat-photo-attachment.spec.mjs', 'device-sessions-ux-01.spec.mjs',
               'people-ux-01.spec.mjs'}
assert standard and multi
assert {Path(item[1]).name for item in multi} == multi_files
assert not ({Path(item[1]).name for item in standard} & multi_files)
assert not (standard & multi or standard & retry or multi & retry)
assert standard + multi + retry == full
print('BROWSER_PROFILE_SELECTION:', profile, {'all': sum(full.values()), 'standard': sum(standard.values()), 'multi_account': sum(multi.values()), 'session_retry': sum(retry.values())})
PY
  rm -f "$lists/all.json" "$lists/standard.json" "$lists/multi.json" "$lists/retry.json"
  rmdir "$lists"
}

run_profile_batch() {
  local config=$1 profile=$2 batch=$3 index=$4 status=0
  shift 4
  start_profile "$batch" "$index"
  # The same config, project, retries and assertions run exactly once across
  # the disjoint selections verified above; a failure remains a job failure.
  (cd "$ROOT/frontend" && "$PLAYWRIGHT" test --config="$config" --project="$profile" "$@" --output="test-results/$batch") || status=$?
  report_budget "$batch"
  stop_backend
  cat "/tmp/pubchat-browser-backend-$batch.log" >> /tmp/pubchat-browser-backend.log
  if (( status != 0 )); then
    # Do not place this function in an OR-list: setup and fixture rotation
    # must keep errexit. Only Playwright's own nonzero result is accumulated.
    failed=1
    echo "Browser profile batch failed: $batch" >&2
    tail -n 200 "/tmp/pubchat-browser-backend-$batch.log" >&2 || true
  fi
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
  local failed=0 index profile multi_batch retry_batch
  for index in "${!profiles[@]}"; do
    profile=${profiles[$index]}
    multi_batch="$profile-multi-account"
    retry_batch="$profile-session-retry"
    verify_profile_selection "$config" "$profile"
    run_profile_batch "$config" "$profile" "$profile" "$index" "--grep-invert=$MULTI_ACCOUNT_PATTERN|$SESSION_RETRY_PATTERN"
    rotate_database "$profile"
    run_profile_batch "$config" "$profile" "$multi_batch" "$((index + ${#profiles[@]}))" "--grep=$MULTI_ACCOUNT_PATTERN" "--grep-invert=$SESSION_RETRY_PATTERN"
    rotate_database "$multi_batch"
    run_profile_batch "$config" "$profile" "$retry_batch" "$((index + 2 * ${#profiles[@]}))" "--grep=$SESSION_RETRY_PATTERN"
    if (( index + 1 < ${#profiles[@]} )); then rotate_database "$retry_batch"; fi
  done
  (( failed == 0 )) || return 1
  # Only the existing temporary UX-before screenshot job needs another stack.
  # Give its extra fixture a clean DB as well; do not reuse another profile's rates.
  if [[ ${PUBCHAT_KEEP_BROWSER_STACK:-false} == true ]]; then
    rotate_database "${profiles[${#profiles[@]}-1]}-session-retry"
    start_profile ux-before "$((3 * ${#profiles[@]}))"
    keep_stack=true
  fi
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
