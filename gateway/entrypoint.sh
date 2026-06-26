#!/bin/sh
# Start agentgateway, then relay the loopback-only admin UI to 0.0.0.0:15000
agentgateway "$@" &
AGW_PID=$!

# Wait for admin UI to be ready
until wget -qO- http://127.0.0.1:15000 >/dev/null 2>&1; do sleep 0.5; done

# Relay [::1]:15000 → 0.0.0.0:15001 so Docker port mapping can reach it
socat TCP-LISTEN:15001,fork,reuseaddr TCP6:[::1]:15000 &

wait $AGW_PID
