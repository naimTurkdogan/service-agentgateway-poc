/**
 * OTEL → MLflow Bridge
 *
 * Polls the OTEL Collector file export (traces.json) and converts
 * OpenTelemetry spans to MLflow trace format via the MLflow REST API.
 *
 * MLflow does not have a native OTLP receiver, so this bridge handles
 * the format translation:
 *   OTEL ResourceSpans → MLflow Trace + TraceData
 *
 * Docs: https://mlflow.org/docs/latest/rest-api.html#create-trace
 */

import fs from "fs";
import readline from "readline";

const MLFLOW_URL = process.env.MLFLOW_TRACKING_URI ?? "http://mlflow:5000";
const TRACES_FILE = process.env.OTEL_TRACES_FILE ?? "/var/otel/traces.json";
const POLL_MS = Number(process.env.POLL_INTERVAL_MS ?? 5000);
const EXPERIMENT_NAME = "agentgateway-poc";

let lastFileSize = 0;
let experimentId = "";

// MLflow span status mapping from OTEL
const OTEL_STATUS_TO_MLFLOW: Record<string, string> = {
  STATUS_CODE_OK: "OK",
  STATUS_CODE_ERROR: "ERROR",
  STATUS_CODE_UNSET: "OK",
};

interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: Array<{ key: string; value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean } }>;
  status?: { code?: string; message?: string };
}

interface OtelExport {
  resourceSpans?: Array<{
    resource?: { attributes?: OtelSpan["attributes"] };
    scopeSpans?: Array<{ spans?: OtelSpan[] }>;
  }>;
}

async function ensureExperiment(): Promise<string> {
  // Try to get existing experiment
  const res = await fetch(
    `${MLFLOW_URL}/api/2.0/mlflow/experiments/get-by-name?experiment_name=${encodeURIComponent(EXPERIMENT_NAME)}`
  );
  if (res.ok) {
    const data = (await res.json()) as { experiment: { experiment_id: string } };
    return data.experiment.experiment_id;
  }

  // Create it
  const create = await fetch(`${MLFLOW_URL}/api/2.0/mlflow/experiments/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: EXPERIMENT_NAME }),
  });
  const created = (await create.json()) as { experiment_id: string };
  return created.experiment_id;
}

function nanosToMillis(nanos: string): number {
  return Math.floor(Number(BigInt(nanos) / 1_000_000n));
}

function flattenAttributes(
  attrs?: OtelSpan["attributes"]
): Record<string, string> {
  if (!attrs) return {};
  return Object.fromEntries(
    attrs.map((a) => [
      a.key,
      String(
        a.value.stringValue ??
          a.value.intValue ??
          a.value.doubleValue ??
          a.value.boolValue ??
          ""
      ),
    ])
  );
}

async function pushSpansToMLflow(spans: OtelSpan[]): Promise<void> {
  if (!experimentId) experimentId = await ensureExperiment();

  // Group spans by traceId → create one MLflow run per trace
  const byTrace = new Map<string, OtelSpan[]>();
  for (const span of spans) {
    const list = byTrace.get(span.traceId) ?? [];
    list.push(span);
    byTrace.set(span.traceId, list);
  }

  for (const [traceId, traceSpans] of byTrace) {
    const rootSpan = traceSpans.find((s) => !s.parentSpanId) ?? traceSpans[0];
    const attrs = flattenAttributes(rootSpan.attributes);
    const startMs = nanosToMillis(rootSpan.startTimeUnixNano);
    const endMs = nanosToMillis(rootSpan.endTimeUnixNano);

    // Create MLflow run (one per trace)
    const runRes = await fetch(`${MLFLOW_URL}/api/2.0/mlflow/runs/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        experiment_id: experimentId,
        start_time: startMs,
        tags: [
          { key: "otel.trace_id", value: traceId },
          { key: "mlflow.runName", value: rootSpan.name },
          ...Object.entries(attrs).map(([k, v]) => ({ key: k, value: v })),
        ],
      }),
    });

    if (!runRes.ok) continue;
    const { run } = (await runRes.json()) as { run: { info: { run_id: string } } };
    const runId = run.info.run_id;

    // Log span count and latency as metrics
    const durationMs = endMs - startMs;
    await fetch(`${MLFLOW_URL}/api/2.0/mlflow/runs/log-batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        run_id: runId,
        metrics: [
          { key: "span_count", value: traceSpans.length, timestamp: startMs, step: 0 },
          { key: "duration_ms", value: durationMs, timestamp: startMs, step: 0 },
        ],
        tags: [],
        params: Object.entries(attrs)
          .slice(0, 10)
          .map(([k, v]) => ({ key: k, value: v.slice(0, 250) })),
      }),
    });

    // End the run
    await fetch(`${MLFLOW_URL}/api/2.0/mlflow/runs/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        run_id: runId,
        status: "FINISHED",
        end_time: endMs,
      }),
    });
  }
}

async function processNewLines(): Promise<void> {
  if (!fs.existsSync(TRACES_FILE)) return;

  const stat = fs.statSync(TRACES_FILE);
  if (stat.size <= lastFileSize) return;

  const stream = fs.createReadStream(TRACES_FILE, {
    start: lastFileSize,
    end: stat.size - 1,
    encoding: "utf8",
  });
  lastFileSize = stat.size;

  const rl = readline.createInterface({ input: stream });
  const allSpans: OtelSpan[] = [];

  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const export_ = JSON.parse(line) as OtelExport;
      for (const rs of export_.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          allSpans.push(...(ss.spans ?? []));
        }
      }
    } catch {
      // Skip malformed lines
    }
  }

  if (allSpans.length > 0) {
    console.log(`[mlflow-bridge] Processing ${allSpans.length} spans`);
    await pushSpansToMLflow(allSpans);
  }
}

async function poll(): Promise<void> {
  try {
    await processNewLines();
  } catch (err) {
    console.error("[mlflow-bridge] Error:", err);
  }
  setTimeout(poll, POLL_MS);
}

console.log(`[mlflow-bridge] Starting — polling ${TRACES_FILE} every ${POLL_MS}ms`);
console.log(`[mlflow-bridge] MLflow: ${MLFLOW_URL}`);

// Wait for MLflow to be ready
await new Promise((r) => setTimeout(r, 5000));
experimentId = await ensureExperiment().catch(() => "");
poll();
