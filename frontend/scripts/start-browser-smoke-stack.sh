#!/usr/bin/env bash
set -euo pipefail

(
  cd backend
  nohup python -m uvicorn app:app --host 127.0.0.1 --port 9000 >/tmp/pubchat-browser-backend.log 2>&1 &
  echo $! >/tmp/pubchat-browser-backend.pid
)
(
  cd frontend
  nohup npm run preview -- --host 127.0.0.1 --port 4173 >/tmp/pubchat-browser-frontend.log 2>&1 &
  echo $! >/tmp/pubchat-browser-frontend.pid
)
for i in $(seq 1 60); do
  if curl --fail --silent http://127.0.0.1:9000/health/ready >/dev/null               && curl --fail --silent http://127.0.0.1:4173/registration >/dev/null; then
    exit 0
  fi
  sleep 1
done
echo "Browser stack did not become ready"
cat /tmp/pubchat-browser-backend.log || true
cat /tmp/pubchat-browser-frontend.log || true
exit 1
