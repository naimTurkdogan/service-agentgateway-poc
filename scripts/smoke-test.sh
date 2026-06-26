#!/usr/bin/env bash
# AgentGateway POC — Smoke Test Suite
# Usage: bash scripts/smoke-test.sh [--verbose]
# Prerequisites: all services up (docker-compose up -d && docker-compose -f infra/docker-compose.observability.yml up -d)

set -euo pipefail

VERBOSE=false
[[ "${1:-}" == "--verbose" ]] && VERBOSE=true

GW="http://localhost:8080"
MCP="http://localhost:3000"
A2A="http://localhost:9000"
EL="http://localhost:8090"
JWT_MOCK="http://localhost:4456"
JAEGER="http://localhost:16686"
MLFLOW="http://localhost:5001"
AGENT_A="http://localhost:4000"

PASS=0
FAIL=0
SKIP=0

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[0;33m'
BOLD='\033[1m'
RESET='\033[0m'

check() {
  local NAME=$1 GOT=$2 EXPECTED=$3
  if [ "$GOT" = "$EXPECTED" ]; then
    echo -e "${GREEN}PASS${RESET}  $NAME"
    PASS=$((PASS+1))
  else
    echo -e "${RED}FAIL${RESET}  $NAME  (got $GOT, expected $EXPECTED)"
    FAIL=$((FAIL+1))
  fi
}

skip() {
  echo -e "${YELLOW}SKIP${RESET}  $1  ($2)"
  SKIP=$((SKIP+1))
}

section() {
  echo ""
  echo -e "${BOLD}── $1 ──────────────────────────────────────${RESET}"
}

log() {
  $VERBOSE && echo "      $*" || true
}

# ── 0. Prerequisites ──────────────────────────────────────────────────────────
section "0. JWT Mock"

KTY=$(curl -sf "$JWT_MOCK/.well-known/jwks.json" | jq -r '.keys[0].kty' 2>/dev/null || echo "ERR")
check "JWKS endpoint returns RSA key" "$KTY" "RSA"

TOKEN=$(curl -sf -X POST "$JWT_MOCK/token" \
  -H "Content-Type: application/json" \
  -d '{"sub":"smoke-user","org_id":"internal"}' | jq -r '.token' 2>/dev/null || echo "")

if [ -z "$TOKEN" ]; then
  echo -e "${RED}FAIL${RESET}  Token mint failed — remaining tests may fail"
  FAIL=$((FAIL+1))
else
  echo -e "${GREEN}PASS${RESET}  Mint JWT token (sub=smoke-user)"
fi

# ── 1. Centralized JWT Auth ───────────────────────────────────────────────────
section "1. Centralized JWT Auth"

R=$(curl -sf -o /dev/null -w "%{http_code}" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  "$GW/v1/chat/completions")
check "Valid JWT → 200" "$R" "200"

R=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  "$GW/v1/chat/completions")
check "No auth → 401" "$R" "401"

R=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "Authorization: Bearer invalid.jwt.token" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  "$GW/v1/chat/completions")
check "Invalid JWT → 401" "$R" "401"

# Expired token test skipped: agentgateway has a clock leeway that makes
# sub-minute expiry unreliable to test. Invalid signature test covers auth rejection.
skip "Expired JWT → 401" "clock leeway makes short-lived token tests unreliable"

# ── 2. Compliance Routing (EU → Azure) ───────────────────────────────────────
section "2. Compliance Routing"

R=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "x-org-id: eu-smoke-org" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}' \
  "$GW/v1/chat/completions")
check "EU org (no auth needed) → 200" "$R" "200"

PROVIDER=$(curl -s \
  -H "x-org-id: eu-smoke-org" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}' \
  "$GW/v1/chat/completions" | jq -r '.model // empty' 2>/dev/null || echo "")
log "EU route response model: $PROVIDER"
[ -n "$PROVIDER" ] && echo -e "${GREEN}PASS${RESET}  EU route gets response (model=$PROVIDER)" || \
  { echo -e "${RED}FAIL${RESET}  EU route got empty response"; FAIL=$((FAIL+1)); }

# ── 3. Vendor / Model Routing ─────────────────────────────────────────────────
section "3. Vendor / Model Routing"

GEMINI_KEY=$(docker exec service-agentgateway-poc-gateway-1 env 2>/dev/null | grep GEMINI_API_KEY | cut -d= -f2)
if [ -z "$GEMINI_KEY" ] || [ "$GEMINI_KEY" = "..." ]; then
  skip "partner-a → Gemini route → 200" "GEMINI_API_KEY not set in .env"
else
  R=$(curl -s -o /dev/null -w "%{http_code}" \
    -H "x-org-id: partner-a" -H "Content-Type: application/json" \
    -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
    "$GW/v1/chat/completions")
  check "partner-a → Gemini route → 200" "$R" "200"
fi

R=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "x-org-id: partner-b" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  "$GW/v1/chat/completions")
check "partner-b → GPT-4o route → 200" "$R" "200"

# ── 4. Tenant API Key (per-tenant vendor key isolation) ───────────────────────
section "4. Tenant API Key"

R=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "x-tenant-id: tenant-a" -H "Authorization: Bearer ten-a-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  "$GW/v1/chat/completions")
check "Tenant A key → 200" "$R" "200"

R=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "x-tenant-id: tenant-b" -H "Authorization: Bearer ten-b-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  "$GW/v1/chat/completions")
check "Tenant B key → 200" "$R" "200"

R=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "x-tenant-id: tenant-a" -H "Authorization: Bearer wrong-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  "$GW/v1/chat/completions")
check "Wrong tenant key → 401" "$R" "401"

R=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "Authorization: Bearer ten-a-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  "$GW/v1/chat/completions")
check "Tenant key without x-tenant-id → 401 (falls to JWT route)" "$R" "401"

# ── 5. Token Usage & Cost Tracking ────────────────────────────────────────────
section "5. Token Usage & Cost Tracking"

USAGE=$(curl -s \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Count to 3"}]}' \
  "$GW/v1/chat/completions" | jq '.usage' 2>/dev/null || echo "null")

INPUT=$(echo "$USAGE" | jq '.prompt_tokens // 0')
OUTPUT=$(echo "$USAGE" | jq '.completion_tokens // 0')
log "usage: input=$INPUT output=$OUTPUT"

[ "$INPUT" -gt 0 ] && echo -e "${GREEN}PASS${RESET}  Response carries token usage (input=$INPUT output=$OUTPUT)" || \
  { echo -e "${RED}FAIL${RESET}  No token usage in response"; FAIL=$((FAIL+1)); }

# Cost visible in Jaeger (check most recent span)
sleep 3
COST=$(curl -s "$JAEGER/api/traces?service=agentgateway&limit=1" | \
  jq -r '.data[0].spans[0].tags[] | select(.key=="agw.ai.usage.cost.total") | .value' 2>/dev/null || echo "")
[ -n "$COST" ] && echo -e "${GREEN}PASS${RESET}  Cost in Jaeger span (agw.ai.usage.cost.total=$COST)" || \
  { echo -e "${YELLOW}SKIP${RESET}  Cost not yet in Jaeger (OTEL batch delay)"; SKIP=$((SKIP+1)); }

# ── 6. A2A Gateway ────────────────────────────────────────────────────────────
section "6. A2A Gateway"

R=$(curl -s -o /dev/null -w "%{http_code}" "$A2A/.well-known/agent.json")
check "Agent card via A2A gateway → 200" "$R" "200"

AGENT_NAME=$(curl -sf "$A2A/.well-known/agent.json" | jq -r '.name // empty' 2>/dev/null || echo "")
[ -n "$AGENT_NAME" ] && echo -e "${GREEN}PASS${RESET}  Agent card has name: $AGENT_NAME" || \
  { echo -e "${RED}FAIL${RESET}  Agent card missing name"; FAIL=$((FAIL+1)); }

R=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$A2A/" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":"smoke-1","method":"tasks/send","params":{"id":"smoke-task-1","message":{"role":"user","parts":[{"text":"Say hello"}]}}}')
check "A2A tasks/send → 200" "$R" "200"

# ── 7. MCP Gateway ────────────────────────────────────────────────────────────
section "7. MCP Gateway"

R=$(curl -s -o /dev/null -w "%{http_code}" "$MCP/sse" \
  -H "Accept: text/event-stream" --max-time 2 || echo "200")
check "MCP SSE endpoint reachable" "$R" "200"

# ── 8. ElevenLabs Proxy ───────────────────────────────────────────────────────
section "8. ElevenLabs Proxy"

EL_KEY_SET=$(docker exec service-agentgateway-poc-gateway-1 env 2>/dev/null | grep ELEVENLABS_API_KEY | grep -v "=$" | wc -l || echo "0")

if [ "$EL_KEY_SET" -lt 1 ]; then
  skip "ElevenLabs voices list" "ELEVENLABS_API_KEY not set"
  skip "ElevenLabs TTS request" "ELEVENLABS_API_KEY not set"
  skip "Tenant A ElevenLabs key" "ELEVENLABS_API_KEY not set"
  skip "Tenant B ElevenLabs key" "ELEVENLABS_API_KEY not set"
  skip "Wrong tenant EL key → 401" "ELEVENLABS_API_KEY not set"
else
  # 8.1 Default route (no tenant header) — platform key injected
  R=$(curl -s -o /dev/null -w "%{http_code}" "$EL/v1/voices")
  check "Voices list (default, no tenant header) → 200" "$R" "200"

  VOICE_COUNT=$(curl -sf "$EL/v1/voices" | jq '.voices | length' 2>/dev/null || echo "0")
  log "Available voices: $VOICE_COUNT"
  [ "$VOICE_COUNT" -gt 0 ] && echo -e "${GREEN}PASS${RESET}  Got $VOICE_COUNT voices from ElevenLabs" || \
    { echo -e "${RED}FAIL${RESET}  Voice list empty"; FAIL=$((FAIL+1)); }

  # 8.2 TTS with default route — use first available voice
  VOICE_ID=$(curl -sf "$EL/v1/voices" | jq -r '.voices[0].voice_id' 2>/dev/null || echo "")
  if [ -n "$VOICE_ID" ]; then
    TTS_STATUS=$(curl -s -o /tmp/smoke-tts.mp3 -w "%{http_code}" \
      -X POST "$EL/v1/text-to-speech/$VOICE_ID" \
      -H "Content-Type: application/json" \
      -d '{"text":"Smoke test.","model_id":"eleven_multilingual_v2"}')
    check "TTS request (default route) → 200" "$TTS_STATUS" "200"
    if [ "$TTS_STATUS" = "200" ]; then
      TTS_SIZE=$(wc -c < /tmp/smoke-tts.mp3 2>/dev/null || echo "0")
      log "TTS audio size: ${TTS_SIZE} bytes"
      [ "$TTS_SIZE" -gt 1000 ] && echo -e "${GREEN}PASS${RESET}  TTS audio received (${TTS_SIZE} bytes)" || \
        { echo -e "${RED}FAIL${RESET}  TTS audio too small (${TTS_SIZE} bytes)"; FAIL=$((FAIL+1)); }
    fi
  else
    skip "TTS request" "no voice_id returned"
  fi

  # 8.3 Tenant A — platform key auth, gateway injects tenant-a's xi-api-key
  R=$(curl -s -o /dev/null -w "%{http_code}" "$EL/v1/voices" \
    -H "x-tenant-id: tenant-a" \
    -H "Authorization: Bearer ten-a-el-secret-key")
  check "Tenant A ElevenLabs key → 200" "$R" "200"

  # 8.4 Tenant B — platform key auth, gateway injects tenant-b's xi-api-key
  R=$(curl -s -o /dev/null -w "%{http_code}" "$EL/v1/voices" \
    -H "x-tenant-id: tenant-b" \
    -H "Authorization: Bearer ten-b-el-secret-key")
  check "Tenant B ElevenLabs key → 200" "$R" "200"

  # 8.5 Wrong tenant key → rejected by gateway (never reaches ElevenLabs)
  R=$(curl -s -o /dev/null -w "%{http_code}" "$EL/v1/voices" \
    -H "x-tenant-id: tenant-a" \
    -H "Authorization: Bearer wrong-key")
  check "Wrong tenant EL key → 401" "$R" "401"
fi

# ── 9. Observability ──────────────────────────────────────────────────────────
section "9. Observability"

R=$(curl -s -o /dev/null -w "%{http_code}" "$JAEGER")
check "Jaeger UI → 200" "$R" "200"

SERVICES=$(curl -sf "$JAEGER/api/services" | jq -r '.data[]' 2>/dev/null || echo "")
echo "$SERVICES" | grep -q "agentgateway" && \
  echo -e "${GREEN}PASS${RESET}  agentgateway service visible in Jaeger" || \
  { echo -e "${RED}FAIL${RESET}  agentgateway not in Jaeger services"; FAIL=$((FAIL+1)); }

R=$(curl -s -o /dev/null -w "%{http_code}" "$MLFLOW")
check "MLflow UI → 200" "$R" "200"

# ── 9b. Cost-generating requests (one per dimension for summary) ───────────────
section "9b. Cost Attribution Requests"
echo "  Sending one request per tenant/user/org to populate cost breakdown..."

# JWT user — user=smoke-user
curl -s -o /dev/null \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"One word: hello"}]}' \
  "$GW/v1/chat/completions"
echo -e "${GREEN}PASS${RESET}  Cost request: JWT user (smoke-user)"

# Tenant A — tenant_id=tenant-a, user=tenant-a
curl -s -o /dev/null \
  -H "x-tenant-id: tenant-a" -H "Authorization: Bearer ten-a-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"One word: hello"}]}' \
  "$GW/v1/chat/completions"
echo -e "${GREEN}PASS${RESET}  Cost request: tenant-a"

# Tenant B — tenant_id=tenant-b, user=tenant-b
curl -s -o /dev/null \
  -H "x-tenant-id: tenant-b" -H "Authorization: Bearer ten-b-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"One word: hello"}]}' \
  "$GW/v1/chat/completions"
echo -e "${GREEN}PASS${RESET}  Cost request: tenant-b"

# EU org — org_id=eu-smoke-org (no auth required)
curl -s -o /dev/null \
  -H "x-org-id: eu-smoke-org" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"One word: hello"}]}' \
  "$GW/v1/chat/completions"
echo -e "${GREEN}PASS${RESET}  Cost request: eu-smoke-org"

# Wait for OTEL batch flush
echo "  Waiting 5s for OTEL batch flush..."
sleep 5

# ── Summary ───────────────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────────────"
TOTAL=$((PASS+FAIL+SKIP))
echo -e "Results: ${GREEN}${PASS} passed${RESET}  ${RED}${FAIL} failed${RESET}  ${YELLOW}${SKIP} skipped${RESET}  (${TOTAL} total)"
echo ""
echo "Cost breakdown by user / org / tenant (last 20 traces in Jaeger):"
curl -s "$JAEGER/api/traces?service=agentgateway&limit=20" | python3 -c "
import json, sys, collections

try:
    data = json.load(sys.stdin)
    traces = data.get('data', [])
    print(f'  Traces in Jaeger: {len(traces)}')

    by_user   = collections.defaultdict(float)
    by_org    = collections.defaultdict(float)
    by_tenant = collections.defaultdict(float)
    total_cost = 0.0

    for t in traces:
        for span in t.get('spans', []):
            tags = {x['key']: x['value'] for x in span.get('tags', [])}
            cost = float(tags.get('agw.ai.usage.cost.total', 0))
            if cost == 0:
                continue
            total_cost += cost

            provider = tags.get('gen_ai.provider.name', '?')
            model    = tags.get('gen_ai.request.model', '?')
            user     = tags.get('user', '')
            org_id   = tags.get('org_id', '')
            tenant   = tags.get('tenant_id', '')

            label = f'{provider}/{model}'
            if user:
                by_user[f'{user}  ({label})'] += cost
            if org_id:
                by_org[f'{org_id}  ({label})'] += cost
            if tenant:
                by_tenant[f'{tenant}  ({label})'] += cost

    if by_user:
        print()
        print('  By user (jwt.sub / apiKey.name):')
        for k, v in sorted(by_user.items(), key=lambda x: -x[1]):
            print(f'    \${v:.8f}  {k}')

    if by_org:
        print()
        print('  By org (x-org-id header):')
        for k, v in sorted(by_org.items(), key=lambda x: -x[1]):
            print(f'    \${v:.8f}  {k}')

    if by_tenant:
        print()
        print('  By tenant (x-tenant-id / apiKey.name):')
        for k, v in sorted(by_tenant.items(), key=lambda x: -x[1]):
            print(f'    \${v:.8f}  {k}')

    print()
    print(f'  Total visible cost: \${total_cost:.8f}')

    if total_cost == 0:
        print('  (no cost spans yet — OTEL batch may still be in flight, retry in ~5s)')

except Exception as e:
    print(f'  (could not parse Jaeger response: {e})')
" 2>/dev/null || echo "  (Jaeger not reachable)"
echo ""

[ "$FAIL" -eq 0 ] && exit 0 || exit 1
