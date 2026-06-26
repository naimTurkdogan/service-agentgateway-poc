# AgentGateway POC — Test Scenarios & Test Cases

## Prerequisites

```bash
# 1. Copy env file and fill in real API keys
cp .env.example .env
# Edit .env: OPENAI_API_KEY, AZURE_OPENAI_API_KEY, GEMINI_API_KEY, ELEVENLABS_API_KEY

# 2. Start core services (gateway, agents, jwt-mock)
docker-compose up -d --build

# 3. Start observability stack (Jaeger, MLflow, OTEL Collector)
#    Must start AFTER core services so the shared network exists
docker-compose -f infra/docker-compose.observability.yml up -d --build

# 4. Restart gateway so it connects to the now-running OTEL Collector
docker-compose restart gateway

# 5. Verify all services are running
docker-compose ps
docker-compose -f infra/docker-compose.observability.yml ps
```

**Expected service status:**

| Service | Port | Notes |
|---|---|---|
| gateway | 8080 / 3000 / 9000 / 8090 | LLM + MCP + A2A + ElevenLabs |
| jwt-mock | 4456 | Local RSA token issuer |
| agent-a | 4000 | Orchestrator agent |
| agent-b | (internal) | A2A specialist |
| otel-collector | 4317 / 4318 | OTLP receiver |
| jaeger | 16686 | Trace UI |
| mlflow | 5001 | Experiment tracking UI |
| mlflow-bridge | (internal) | OTEL file → MLflow REST bridge |

---

## 1. Compliance-Driven Routing (EU → Azure OpenAI)

**Capability:** Orgs with `x-org-id` matching `eu-`* are automatically routed to Azure OpenAI regardless of what the client requests.

### 1.1 EU org routes to Azure

```bash
curl -s http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-org-id: eu-org-123" \
  -d '{
    "model": "gpt-4o-mini",
    "messages": [{"role": "user", "content": "Say hello from Azure"}]
  }' | jq '.model, .usage'
```

**Expected:** Response succeeds. `model` field in response reflects Azure gpt-4o deployment.

### 1.2 Non-EU org routes to OpenAI default

```bash
curl -s http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $(curl -s -X POST http://localhost:4456/token \
    -H 'Content-Type: application/json' \
    -d '{"sub":"user1","org_id":"us-org"}' | jq -r '.token)" \
  -d '{
    "model": "gpt-4o-mini",
    "messages": [{"role": "user", "content": "Say hello from OpenAI"}]
  }' | jq '.model'
```

**Expected:** Routes to OpenAI (not Azure). Response model is OpenAI.

### 1.3 EU route bypasses JWT auth requirement

```bash
# EU routes have no jwtAuth policy — no token needed
curl -s http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-org-id: eu-compliance-test" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"ping"}]}' \
  | jq '.choices[0].message.content'
```

**Expected:** `200 OK` with response, no auth header required.

---

## 2. Vendor / Model Routing

**Capability:** Specific org IDs are pinned to different LLM providers and models.

### 2.1 partner-a → Gemini 2.5 Flash

```bash
curl -s http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-org-id: partner-a" \
  -d '{
    "model": "gpt-4o-mini",
    "messages": [{"role": "user", "content": "What model are you?"}]
  }' | jq '.choices[0].message.content'
```

**Expected:** Response comes from Gemini (content will identify as Gemini model).

### 2.2 partner-b → OpenAI GPT-4o

```bash
curl -s http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-org-id: partner-b" \
  -d '{
    "model": "gpt-4o-mini",
    "messages": [{"role": "user", "content": "What model are you?"}]
  }' | jq '.choices[0].message.content'
```

**Expected:** Response from GPT-4o (not gpt-4o-mini — gateway overrides to gpt-4o).

---

## 3. Centralized JWT Auth

**Capability:** The default LLM route requires a valid JWT. The gateway validates it against the local JWT mock JWKS endpoint.

### 3.1 Mint a JWT token

```bash
TOKEN=$(curl -s -X POST http://localhost:4456/token \
  -H "Content-Type: application/json" \
  -d '{"sub": "user-1", "org_id": "internal-org"}' | jq -r '.token')
echo $TOKEN
```

**Expected:** Returns a signed JWT string.

### 3.2 Request with valid JWT succeeds

```bash
TOKEN=$(curl -s -X POST http://localhost:4456/token \
  -H "Content-Type: application/json" \
  -d '{"sub":"user-1","org_id":"internal-org"}' | jq -r '.token')

curl -s http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}]}' \
  | jq '.choices[0].message.content'
```

**Expected:** `200 OK` with response content.

### 3.3 Request without token is rejected

```bash
curl -s -o /dev/null -w "%{http_code}" \
  http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}]}'
```

**Expected:** `401` (or `403`).

### 3.4 Request with expired token is rejected

```bash
EXPIRED=$(curl -s -X POST http://localhost:4456/token \
  -H "Content-Type: application/json" \
  -d '{"sub":"user-1","org_id":"internal-org","exp_seconds":1}' | jq -r '.token')

sleep 3

curl -s -o /dev/null -w "%{http_code}" \
  http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer $EXPIRED" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}]}'
```

**Expected:** `401`.

### 3.5 JWKS endpoint is reachable from host

```bash
curl -s http://localhost:4456/.well-known/jwks.json | jq '.keys[0].kty'
```

**Expected:** `"RSA"`

---

## 4. Tenant API Key Management (per-tenant vendor key isolation)

**Capability:** The platform issues opaque API keys to tenants. Behind each tenant key, the gateway holds one or more vendor API keys — clients never see vendor keys. A single tenant can be assigned multiple vendor keys (e.g. OpenAI + Azure).

**Request shape:** client sends `x-tenant-id: <tenant>` + `Authorization: Bearer <TENANT_API_KEY>`.  
The gateway validates the inbound key and injects the correct vendor key toward the upstream.

**Key isolation:**


| Tenant   | Platform key        | Vendor keys configured                                          |
| -------- | ------------------- | --------------------------------------------------------------- |
| tenant-a | `$TENANT_A_API_KEY` | `$TENANT_A_OPENAI_KEY` (OpenAI) + `$TENANT_A_AZURE_KEY` (Azure) |
| tenant-b | `$TENANT_B_API_KEY` | `$TENANT_B_OPENAI_KEY` (OpenAI)                                 |


### 4.1 Tenant A — authenticated with platform key, gateway uses tenant's OpenAI vendor key

```bash
curl -s http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: tenant-a" \
  -H "Authorization: Bearer ten-a-secret-key" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello from tenant A"}]}' \
  | jq '.choices[0].message.content'
```

**Expected:** `200 OK`. Gateway used `$TENANT_A_OPENAI_KEY` — client never sent or received a vendor key.

### 4.2 Tenant A — second vendor key (Azure) also assigned

```bash
# Tenant A has two backends: OpenAI + Azure.
# Both vendor keys belong to tenant-a; gateway selects based on model/routing.
curl -s http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: tenant-a" \
  -H "Authorization: Bearer ten-a-secret-key" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"which vendor handled this?"}]}' \
  | jq '.choices[0].message.content'
```

**Expected:** `200 OK`. Request routed through tenant-a's Azure backend (`$TENANT_A_AZURE_KEY`).

### 4.3 Tenant B — one vendor key, separate token budget

```bash
curl -s http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: tenant-b" \
  -H "Authorization: Bearer ten-b-secret-key" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello from tenant B"}]}' \
  | jq '.choices[0].message.content'
```

**Expected:** `200 OK`. Uses `$TENANT_B_OPENAI_KEY`. Tenant B's budget is separate from tenant A's.

### 4.4 Wrong tenant key rejected

```bash
curl -s -o /dev/null -w "%{http_code}" \
  http://localhost:8080/v1/chat/completions \
  -H "x-tenant-id: tenant-a" \
  -H "Authorization: Bearer wrong-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}]}'
```

**Expected:** `401`.

### 4.5 Missing x-tenant-id falls through to default route (JWT required)

```bash
# No x-tenant-id → falls to default route which requires JWT, not API key
curl -s -o /dev/null -w "%{http_code}" \
  http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer ten-a-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}]}'
```

**Expected:** `401` (tenant key fails JWT validation on default route).

### 4.6 Provision a new tenant key (simulate key management)

```bash
npx ts-node scripts/provision-key.ts
```

**Expected:** Prints a new hex key and the YAML config snippet + `.env` line to add it.

---

## 5. Token Usage Tracking & Rate Limiting

**Capability:** The default route enforces a 100,000 token/hour budget per client. Tokens are counted by agentgateway and tracked in OTEL traces.

### 5.1 Normal request records token usage

```bash
TOKEN=$(curl -s -X POST http://localhost:4456/token \
  -H "Content-Type: application/json" \
  -d '{"sub":"user-1","org_id":"internal-org"}' | jq -r '.token')

curl -s http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Count to 5"}]}' \
  | jq '.usage'
```

**Expected:** `usage.prompt_tokens` and `usage.completion_tokens` are present and non-zero.

### 5.2 Token rate limit is enforced

```bash
# This script sends large requests repeatedly until a 429 appears.
# Adjust the content size or loop count if needed.
TOKEN=$(curl -s -X POST http://localhost:4456/token \
  -H "Content-Type: application/json" \
  -d '{"sub":"user-1","org_id":"internal-org"}' | jq -r '.token')

for i in {1..20}; do
  STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
    http://localhost:8080/v1/chat/completions \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Write a 500 word essay on cloud computing."}]}')
  echo "Request $i: HTTP $STATUS"
  if [ "$STATUS" = "429" ]; then
    echo "Rate limit hit — token budget enforced."
    break
  fi
done
```

**Expected:** Eventually returns `429 Too Many Requests` once 100k tokens are consumed.

---

## 5b. Cost Tracking & Management

**Capability overview:**

| Feature | Native support | Notes |
|---|---|---|
| Per-request cost calculation | ✅ Native | Uses model catalog (USD/1M tokens) |
| Cost in OTEL traces | ✅ Native | `input_cost`, `output_cost`, `total_cost` attributes on every span |
| Cost in Jaeger / MLflow | ✅ Via OTEL | Visible in span attributes once catalog is configured |
| Dollar-based budget enforcement | ❌ Not native | `localRateLimit` only supports `type: tokens` and `type: requests` |
| Indirect cost control via token budget | ✅ Native | Token limits proxy dollar limits (e.g. 100k tokens ≈ $0.06 for gpt-4o-mini) |

**Model catalog configured** (`gateway/config.yaml` → `config.modelCatalog`):

| Provider | Model | Input ($/1M tokens) | Output ($/1M tokens) |
|---|---|---|---|
| openai | gpt-4o-mini | $0.15 | $0.60 |
| openai | gpt-4o | $2.50 | $10.00 |
| azure | gpt-4o | $2.50 | $10.00 |
| gcp.gemini | gemini-2.5-flash | $0.15 | $0.60 |

### 5b.1 Cost attributes appear in OTEL span

Send a request and inspect the span in Jaeger:

```bash
TOKEN=$(curl -s -X POST http://localhost:4456/token \
  -H "Content-Type: application/json" \
  -d '{"sub":"user-1","org_id":"internal-org"}' | jq -r '.token')

curl -s http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Count to 10 slowly"}]}' \
  | jq '.usage'
```

Then open Jaeger ([http://localhost:16686](http://localhost:16686)) → find the span.

**Expected:** Span contains `agw.ai.usage.cost.input`, `agw.ai.usage.cost.output`, `agw.ai.usage.cost.total` attributes with decimal dollar values (e.g. `total=0.00003255` for 9 input + 52 output tokens on gpt-4o-mini).

### 5b.2 More expensive model shows higher cost in trace

```bash
# EU route → Azure gpt-4o (higher cost than gpt-4o-mini default)
curl -s http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-org-id: eu-org-cost-test" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"Count to 10"}]}' \
  | jq '.usage'
```

Check Jaeger: same prompt length → gpt-4o span's `input_cost` is ~16× higher than gpt-4o-mini.

### 5b.3 Cost Control Options

agentgateway provides cost **visibility** natively but not dollar-based **enforcement**. Below are the three realistic options for production cost control, from simplest to most complete.

---

#### Option 1 — Token budget as cost ceiling (built-in, already active)

`localRateLimit type: tokens` is the only native enforcement mechanism. Since token consumption directly maps to cost, a token budget functions as an approximate dollar cap.

| Model | Token budget | Effective hourly cap |
|---|---|---|
| gpt-4o-mini | 100k tokens/hour | ≈ $0.06 |
| gpt-4o | 100k tokens/hour | ≈ $1.00 |
| gpt-4o (tenant-b) | 50k tokens/hour | ≈ $0.50 |

**Tradeoff:** Coarse-grained. The cap is per-route and per-hour, not per-user or per-calendar-month. A tenant using a cheaper model gets more headroom than one using a premium model under the same token limit.

**Config already in place** — no changes needed.

---

#### Option 2 — Datadog monitor → alert → config change (reactive)

OTEL spans with `agw.ai.usage.cost.total`, `user`, `tenant_id`, `org_id` attributes flow into Datadog (see observability notes). A Datadog monitor can alert when cumulative cost exceeds a threshold.

To enforce (not just alert): an automated script or webhook receiver can update `gateway/config.yaml` to set a tenant's token budget to `0`, which agentgateway hot-reloads without restart.

**Flow:**
```
Datadog monitor fires (cost > $X)
  → webhook → script
    → edit gateway/config.yaml (set tokensPerFill: 0 for that tenant)
      → agentgateway hot-reloads → tenant blocked
```

**Tradeoff:** Reactive (the tenant can overspend until the monitor fires, typically 1–5 min delay). Requires external automation glue. Good for monthly budget guardrails, not real-time enforcement.

---

#### Option 3 — External cost-control sidecar (real-time enforcement)

Place a lightweight service in front of (or alongside) agentgateway that maintains a running cost counter per tenant/user in Redis. On each request it checks the counter; if the budget is exhausted it returns `429` before the request reaches agentgateway.

**Architectural fit:**
```
Client
  → Cost-control proxy (Redis counter check)
    → agentgateway (8080)
      → LLM vendor
  ← cost-control proxy (increment counter from span/response)
```

The counter can be fed either from the response body (`usage.total_tokens`) or by subscribing to the OTEL stream.

**Tradeoff:** Accurate and real-time, but requires building and operating an additional service. This is the standard approach for production multi-tenant LLM platforms where per-user billing or hard spend caps are required.

---

### 5b.4 Verify effective cost cap via token budget

Token budget acts as a cost ceiling. With 100k token/hour limit:

| Model | Effective hourly cap |
|---|---|
| gpt-4o-mini | ≈ $0.06 (100k × $0.60/1M output) |
| gpt-4o | ≈ $1.00 (100k × $10.00/1M output) |

Tenant B has a 50k token/hour budget:
```bash
# Tenant B — lower budget, lower cost ceiling
curl -s -o /dev/null -w "%{http_code}" \
  http://localhost:8080/v1/chat/completions \
  -H "x-tenant-id: tenant-b" \
  -H "Authorization: Bearer ten-b-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'
```

**Expected:** `200`. After budget exhaustion → `429`. Max spend for tenant B: ≈ $0.03/hour.

---

## 6. Observability — Jaeger Traces

**Capability:** All LLM traffic produces distributed traces visible in Jaeger.

### 6.1 Verify Jaeger is running

Open in browser: [http://localhost:16686](http://localhost:16686)

**Expected:** Jaeger UI loads. Service list should include `agentgateway`.

### 6.2 Send a request and find the trace

```bash
TOKEN=$(curl -s -X POST http://localhost:4456/token \
  -H "Content-Type: application/json" \
  -d '{"sub":"user-1","org_id":"internal-org"}' | jq -r '.token')

curl -s http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Trace test"}]}'
```

Then in Jaeger UI: search for service `agentgateway`, click a trace.

**Expected:** Span contains these attributes (confirmed in Jaeger):

| Attribute | Example value |
|---|---|
| `gen_ai.provider.name` | `openai` |
| `gen_ai.request.model` | `gpt-4o-mini` |
| `gen_ai.usage.input_tokens` | `9` |
| `gen_ai.usage.output_tokens` | `52` |
| `agw.ai.usage.cost.input` | `0.00000135` |
| `agw.ai.usage.cost.output` | `0.0000312` |
| `agw.ai.usage.cost.total` | `0.00003255` |

---

## 7. Observability — MLflow Traces

**Capability:** LLM call spans are exported from OTEL Collector → JSON file → MLflow bridge → MLflow tracking server.

### 7.1 Verify MLflow is running

Open in browser: [http://localhost:5001](http://localhost:5001)

**Expected:** MLflow UI loads.

### 7.2 Verify bridge is polling

```bash
docker-compose -f infra/docker-compose.observability.yml logs mlflow-bridge
```

**Expected:** Logs show polling interval and any processed trace IDs.

### 7.3 Verify experiments appear in MLflow

After sending an LLM request (see 6.2), wait ~10 seconds, then open [http://localhost:5001](http://localhost:5001) → Experiments.

**Expected:** An experiment named `agentgateway-traces` with runs corresponding to LLM calls.

---

## 8. ElevenLabs Proxy

**Capability:** The gateway acts as an authenticated HTTP → HTTPS proxy for ElevenLabs. The API key is injected server-side — clients don't need to know it.

> Requires `ELEVENLABS_API_KEY` to be set in `.env`.

### 8.1 List available voices (no client API key needed)

```bash
curl -s http://localhost:8090/v1/voices | jq '.voices[0].name'
```

**Expected:** A voice name from ElevenLabs API. No `xi-api-key` header needed on the client.

### 8.2 Text-to-speech request

```bash
curl -s -X POST http://localhost:8090/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM \
  -H "Content-Type: application/json" \
  -o /tmp/speech.mp3 \
  -d '{"text": "AgentGateway proxy test.", "model_id": "eleven_multilingual_v2"}'
file /tmp/speech.mp3
```

**Expected:** Audio file saved. `file` command identifies it as MPEG audio.

---

## 9. MCP Gateway (Tool Use)

**Capability:** agentgateway multiplexes multiple MCP servers (server-everything + custom-tools) behind a single SSE endpoint on port 3000.

### 9.1 List available tools via SSE

```bash
curl -s -N -H "Accept: text/event-stream" \
  http://localhost:3000/sse 2>&1 | head -50
```

**Expected:** SSE stream begins. Tools from `server-everything` (e.g., `fetch`, `echo`) and custom tools (`get_weather`, `calculate`) are listed.

### 9.2 Call custom weather tool via Agent A

```bash
curl -s -X POST http://localhost:4000/query \
  -H "Content-Type: application/json" \
  -d '{"query": "What is the weather in Istanbul?"}' | jq '.answer'
```

**Expected:** Agent A calls `get_weather` via the MCP gateway and returns a response incorporating the (mock) weather data.

### 9.3 Call custom calculate tool via Agent A

```bash
curl -s -X POST http://localhost:4000/query \
  -H "Content-Type: application/json" \
  -d '{"query": "What is 123 times 456?"}' | jq '.answer'
```

**Expected:** Agent A uses the `calculate` MCP tool and returns the correct result (56088).

---

## 10. A2A Gateway (Agent-to-Agent)

**Capability:** The A2A gateway on port 9000 proxies to Agent B using the Google A2A protocol. Agent A uses it to delegate tasks.

### 10.1 Verify Agent B's agent card is accessible via gateway

```bash
curl -s http://localhost:9000/.well-known/agent.json | jq '.name'
```

**Expected:** Returns Agent B's name (e.g., `"Agent B"`).

### 10.2 Send A2A task directly to gateway

```bash
curl -s -X POST http://localhost:9000/ \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": "test-1",
    "method": "tasks/send",
    "params": {
      "id": "task-test-1",
      "message": {
        "role": "user",
        "parts": [{"text": "Summarize: agentgateway is a Rust proxy for LLM traffic."}]
      }
    }
  }' | jq '.result.status'
```

**Expected:** `"completed"` with a summary from Agent B.

### 10.3 End-to-end: Agent A delegates to Agent B via A2A gateway

```bash
curl -s -X POST http://localhost:4000/query \
  -H "Content-Type: application/json" \
  -d '{"query": "Use Agent B to summarize what agentgateway does."}' | jq '.answer'
```

**Expected:** Agent A detects this requires Agent B, calls `call_agent_b` tool, which sends an A2A request through the gateway to Agent B, and returns Agent B's response.

---

## Quick Smoke Test (all capabilities in sequence)

```bash
#!/bin/bash
set -e

BASE=http://localhost
FAIL=0

check() {
  local name=$1; local status=$2; local expected=$3
  if [ "$status" = "$expected" ]; then
    echo "PASS  $name"
  else
    echo "FAIL  $name (got $status, expected $expected)"
    FAIL=$((FAIL+1))
  fi
}

# Mint JWT
TOKEN=$(curl -s -X POST $BASE:4456/token \
  -H "Content-Type: application/json" \
  -d '{"sub":"smoke","org_id":"internal"}' | jq -r '.token')

# 1. Compliance routing (EU → Azure, no auth needed)
S=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "x-org-id: eu-smoke" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}' \
  $BASE:8080/v1/chat/completions)
check "EU compliance routing" "$S" "200"

# 2. Default route with JWT
S=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  $BASE:8080/v1/chat/completions)
check "Default route + JWT auth" "$S" "200"

# 3. Default route without auth — should fail
S=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  $BASE:8080/v1/chat/completions)
check "Reject unauthenticated request" "$S" "401"

# 4. Tenant key auth (per-tenant vendor key isolation)
S=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "x-tenant-id: tenant-a" \
  -H "Authorization: Bearer ten-a-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' \
  $BASE:8080/v1/chat/completions)
check "Tenant API key auth" "$S" "200"

# 5. A2A agent card via gateway
S=$(curl -s -o /dev/null -w "%{http_code}" $BASE:9000/.well-known/agent.json)
check "A2A agent card via gateway" "$S" "200"

# 6. JWKS endpoint
S=$(curl -s -o /dev/null -w "%{http_code}" $BASE:4456/.well-known/jwks.json)
check "JWT mock JWKS endpoint" "$S" "200"

# 7. Jaeger UI
S=$(curl -s -o /dev/null -w "%{http_code}" $BASE:16686)
check "Jaeger UI reachable" "$S" "200"

# 8. MLflow UI
S=$(curl -s -o /dev/null -w "%{http_code}" $BASE:5000)
check "MLflow UI reachable" "$S" "200"

echo ""
if [ "$FAIL" = "0" ]; then
  echo "All smoke tests passed."
else
  echo "$FAIL test(s) failed."
  exit 1
fi
```

---

## Troubleshooting


| Symptom                         | Likely Cause                                | Fix                                                                               |
| ------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------- |
| `401` on default route with JWT | JWT mock not healthy yet                    | `docker-compose ps jwt-mock` — check healthcheck passes                           |
| Azure route returns error       | `AZURE_OPENAI_RESOURCE_NAME` or key not set | Check `.env`, `docker-compose up -d --build`                                      |
| Gemini route returns error      | `GEMINI_API_KEY` not set                    | Check `.env`                                                                      |
| `lstat .../infra/scripts` error | Compose file run from wrong directory       | Run from repo root: `docker-compose -f infra/docker-compose.observability.yml up` |
| No traces in Jaeger             | OTEL Collector not running or wrong host    | Check `docker-compose -f infra/docker-compose.observability.yml ps`               |
| MLflow bridge not posting       | `otel-traces` volume empty or bridge crash  | `docker-compose -f infra/docker-compose.observability.yml logs mlflow-bridge`     |
| ElevenLabs proxy `403`          | API key not set                             | Check `ELEVENLABS_API_KEY` in `.env`                                              |
| MCP tools not found             | Gateway Dockerfile missing node_modules     | `docker-compose build --no-cache gateway`                                         |

---

## POC Summary

### What was validated

| Capability | Status | Notes |
|---|---|---|
| Compliance-driven routing (EU → Azure) | ✅ Native | `x-org-id: eu-*` → Azure, config only |
| Vendor/model routing (org → provider) | ✅ Native | `x-org-id: partner-a/b` → Gemini/GPT-4o |
| Centralized JWT auth | ✅ Native | `jwtAuth mode: strict`, local RSA mock |
| Tenant API key isolation (LLM) | ✅ Native | Platform key → vendor key, client never sees vendor key |
| Tenant API key isolation (ElevenLabs) | ✅ Native | Same pattern on port 8090 |
| Token-based rate limiting | ✅ Native | Per-route, per-hour token budget |
| Per-request cost calculation | ✅ Native | Model catalog, `agw.ai.usage.cost.*` on every span |
| Cost visibility (Jaeger) | ✅ Native | All spans carry cost attributes |
| Cost visibility (MLflow) | ✅ Via bridge | OTEL file → bridge → MLflow REST |
| Cost breakdown by user/org/tenant | ✅ Via CEL | `frontendPolicies.tracing.attributes` + CEL expressions |
| A2A Gateway | ✅ Native | Google A2A protocol, port 9000 |
| MCP Gateway | ✅ Native | Multi-server multiplexing, port 3000 |
| ElevenLabs proxy | ✅ Partial | Generic HTTP proxy with per-tenant key injection |
| Datadog export | ✅ Config ready | Activates when `DD_API_KEY` is set |

### Limitations and production requirements

| Topic | Limitation | Production approach |
|---|---|---|
| Cost enforcement | No dollar-based rate limiting, token budget only | Cost-control sidecar in front of agentgateway (Redis counter) |
| ElevenLabs cost tracking | `character-cost` response header not captured | Sidecar: intercept response, read header, emit OTEL span |
| Rate limit persistence | In-memory, resets on pod restart | Redis-backed rate limiting (not native in agentgateway, built in sidecar) |
| Tenant key management | Static YAML config | Key management service + config hot-reload |
| ElevenLabs cost rate | Cannot be calculated at a fixed rate (varies by plan) | External cost service RPC (same pattern as swiftgate) |

### Architectural decision: sidecar pattern for cost control

agentgateway can run policies at request time (auth, rate-limit) but:
- Does not inspect responses on generic HTTP proxy routes → `character-cost` header cannot be read
- Has no extension point to query external state ("does this tenant still have budget?") → cannot check accumulated cost in Redis

Real dollar-based cost control therefore requires the following architecture:

```
Client
  → Cost Sidecar  (Redis: check budget → 429 or forward)
    → agentgateway  (auth, routing, vendor key injection)
      → LLM / ElevenLabs
  ← Cost Sidecar  (read cost from response → increment Redis counter → emit OTEL span)
```

In this setup agentgateway remains the auth/routing/key-injection layer; cost enforcement and tracking move to the sidecar. The client still sends requests to the sidecar port — agentgateway becomes an internal component.

### Architectural decision: key management at scale

agentgateway's key management model is static YAML — every tenant key, vendor key, and cost configuration lives in `config.yaml` and is loaded at startup (or on hot-reload). There is no admin API to create, rotate, or delete keys at runtime.

**How this POC handles it:**

Each tenant requires a dedicated route block in `config.yaml` plus environment variables for every key:

```yaml
# Adding one new tenant = one new route block + new env vars
- matches:
    - headers:
        - name: x-tenant-id
          value: {exact: "tenant-c"}
  policies:
    apiKey:
      mode: strict
      keys:
        - key: $TENANT_C_API_KEY
```

**Comparison with the AIMAS key management model:**

| Operation | AIMAS | agentgateway |
|---|---|---|
| Issue a key to a new user | API call → DB write | Edit config.yaml + hot-reload |
| Assign vendor keys to a user | DB write | New env vars + config entry |
| Per-user cost configuration | DB row | Per-route YAML block |
| Rotate a key | API call | Change env var + `docker-compose up -d` |
| List / audit keys | Admin UI / API | Read config.yaml |
| Scale to 10,000 users | Transparent | 10,000 route blocks — does not scale |

**Production approach — auth sidecar (same pattern as swiftgate):**

Rather than encoding every user into `config.yaml`, a dedicated auth sidecar sits in front of agentgateway. It owns all key management logic and translates a user's platform key into the routing headers agentgateway expects:

```
Client  →  Auth Sidecar                          →  agentgateway  →  LLM / ElevenLabs
           ├─ validate platform key (DB lookup)
           ├─ fetch vendor key + cost config
           ├─ set x-tenant-id, x-org-id headers
           └─ forward to agentgateway
```

In this model agentgateway config becomes static and minimal — it routes on headers that the sidecar has already resolved. Key management, vendor key storage, and cost configuration all live in the sidecar's database, not in YAML. This is structurally identical to what swiftgate does today.

### Solo.io Enterprise evaluation

Solo.io offers a commercial version of agentgateway with additional capabilities. Research findings below are based on public documentation as of June 2026.

**Pricing:** Not publicly disclosed. "Contact sales" — Solo.io states pricing depends on environment and use case.

**What enterprise adds over open-source:**

| Feature | Open-source | Solo Enterprise |
|---|---|---|
| Key management | Static YAML / env vars | Virtual API keys (Kubernetes Secrets) |
| Dynamic config | Hot-reload on file change | xDS — routes update at runtime via Kubernetes Gateway API, no restart |
| Cost control (LLM) | Token budget only, in-memory | Pre-request reservation + post-response settlement, dollar-based, real-time 429 enforcement, PostgreSQL backend |
| Per-tenant budgets | Per-route token limit | Nested rate limits by org / team / user / API key |
| Auth | JWT / API key | JWT + OAuth 2.1 + OIDC + Auth0 / Keycloak integration |
| RBAC | None | Tool-level RBAC, principle of least privilege per tenant |
| Audit trail | OTEL spans | Cryptographic audit trails + real-time logging |
| Admin UI | Config inspection only | Cost dashboards, budget administration, spend forecasting |

**Key management reality check:** "Virtual keys" are stored in Kubernetes Secrets — declarative config, not a runtime key management API. Adding a new tenant still requires updating a manifest and applying it. There is no key lifecycle API (create/rotate/delete via HTTP). This does not match the AIMAS dynamic key issuance model.

**Cost control reality check:** LLM cost control is genuinely strong in enterprise — pre/post settlement pattern with real-time enforcement is production-grade. However it requires setting up ExtProc + a PostgreSQL backend, which adds operational complexity.

**ElevenLabs cost tracking — not supported in any version:**

agentgateway's entire cost system is purpose-built for token-based LLM providers. ElevenLabs (character-based TTS pricing) is not supported in either open-source or enterprise:

| | Open-source | Solo Enterprise |
|---|---|---|
| ElevenLabs in model catalog | ❌ | ❌ |
| Response header capture (`character-cost`) | ❌ | ❌ (ExtProc can read it but cannot feed it into cost tracking) |
| Budget enforcement for ElevenLabs | ❌ | ❌ |

ExtProc in Solo Enterprise can technically intercept the `character-cost` response header, but the captured value cannot be wired into the cost tracking or budget enforcement system — it is a traffic management tool, not a cost accounting one.

**Conclusion:** For LLM cost control, enterprise is a significant upgrade. For ElevenLabs cost tracking and for dynamic key management at the scale of the AIMAS model, a custom sidecar remains necessary regardless of which agentgateway tier is used.
