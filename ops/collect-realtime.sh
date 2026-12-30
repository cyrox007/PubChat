#!/usr/bin/env bash
# Export only strict, bounded incident records, never raw service logs.
set -euo pipefail
umask 077
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
out="$(mktemp ./pubchat-rt-XXXXXXXX.jsonl)"
trap 'rm -f -- "$out"' EXIT
journalctl -u pubchat-backend.service --since "35 minutes ago" --no-pager -o cat --grep '^PUBCHAT_RT_DIAG ' |
  python3 "$script_dir/../backend/utils/realtime_trace.py" --export > "$out"
trap - EXIT
printf '%s\n' "$out"
