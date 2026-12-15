#!/usr/bin/env bash
# Export only structured realtime records. Never dump raw application logs.
set -euo pipefail
umask 077
out=$(mktemp ./pubchat-rt-XXXXXXXX.jsonl)
trap 'rm -f -- "$out"' EXIT
journalctl -u pubchat-backend.service --since "${1:-20 minutes ago}" --no-pager -o cat |
  python3 -c '
import json, sys
count = 0
for line in sys.stdin:
    if not line.startswith("PUBCHAT_RT "):
        continue
    try:
        row = json.loads(line[11:])
    except ValueError:
        continue
    if isinstance(row, dict) and {"event", "pid", "ts"} <= row.keys():
        print(json.dumps(row, separators=(",", ":")))
        count += 1
if not count:
    sys.exit("Нет записей PUBCHAT_RT. Проверьте версию, unit, доступ к journal и PUBCHAT_RT_TRACE.")
' > "$out"
trap - EXIT
echo "$out"
