#!/bin/zsh
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is required to run this local dashboard."
  read -r "?Press Return to close..."
  exit 1
fi
node server.mjs &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null' EXIT
for attempt in {1..40}; do
  if curl -fsS "http://127.0.0.1:8787/api/health" >/dev/null 2>&1; then
    open "http://127.0.0.1:8787"
    break
  fi
  sleep 0.25
done
wait "$SERVER_PID"
