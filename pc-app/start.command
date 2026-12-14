#!/bin/sh
# Runs GestureOS from source on macOS or Linux. Needs Node installed.
cd "$(dirname "$0")" || exit 1

if [ ! -d node_modules ]; then
  echo "Installing dependencies. This happens once and takes a minute..."
  npm install --omit=optional || { echo "npm install failed. Is Node installed?"; exit 1; }
fi

# Open the browser only once the server answers. A fixed sleep either opens too
# early, onto a connection error, or wastes time on every later run.
(
  i=0
  while [ "$i" -lt 30 ]; do
    if curl -s -o /dev/null -m 1 http://localhost:8080/api/health 2>/dev/null; then
      open http://localhost:8080 2>/dev/null || xdg-open http://localhost:8080 2>/dev/null
      exit 0
    fi
    i=$((i + 1))
    sleep 1
  done
  echo "The server did not come up on port 8080. Something else may be using it."
) &

node server/index.js
