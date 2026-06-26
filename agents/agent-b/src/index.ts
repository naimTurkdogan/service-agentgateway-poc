/**
 * Agent B — Specialist A2A agent.
 *
 * Implements the Google A2A protocol:
 *   GET  /.well-known/agent.json  → AgentCard
 *   POST /                        → JSON-RPC 2.0 (tasks/send, tasks/get)
 *
 * agentgateway proxies all traffic to this service and rewrites
 * /.well-known/agent.json URLs so clients always route through the gateway.
 */

import express, { Request, Response } from "express";

const app = express();
app.use(express.json());

const PORT = Number(process.env.PORT ?? 9999);
const HOST = process.env.HOST ?? "agent-b";

// AgentCard — describes this agent's capabilities to A2A clients
app.get("/.well-known/agent.json", (req: Request, res: Response) => {
  res.json({
    name: "Agent B – Research Specialist",
    description: "Specialist agent for in-depth research, analysis, and structured report generation.",
    url: `http://${HOST}:${PORT}/`,
    version: "1.0.0",
    capabilities: {
      streaming: false,
      pushNotifications: false,
    },
    skills: [
      {
        id: "research",
        name: "Research",
        description: "Researches a topic and returns a structured report.",
        examples: ["Python vs Go performance comparison"],
      },
      {
        id: "summarize",
        name: "Summarize",
        description: "Summarizes long-form content into key points.",
      },
    ],
  });
});

// A2A JSON-RPC endpoint
app.post("/", async (req: Request, res: Response) => {
  const { jsonrpc, method, params, id } = req.body as {
    jsonrpc: string;
    method: string;
    params: Record<string, unknown>;
    id: string | number;
  };

  if (jsonrpc !== "2.0") {
    res.status(400).json(rpcError(id, -32600, "Invalid Request"));
    return;
  }

  console.log(`[agent-b] method=${method} id=${id}`);

  if (method === "tasks/send") {
    const taskId = (params.id as string) ?? `task-${Date.now()}`;
    const message = params.message as {
      role: string;
      parts: Array<{ type: string; text?: string }>;
    };
    const userText = message.parts.find((p) => p.type === "text")?.text ?? "";
    const result = await handleTask(userText);

    res.json({
      jsonrpc: "2.0",
      id,
      result: {
        id: taskId,
        status: { state: "completed" },
        artifacts: [
          {
            parts: [{ type: "text", text: result }],
          },
        ],
      },
    });
    return;
  }

  if (method === "tasks/get") {
    // This agent completes tasks synchronously, so all tasks are immediately done
    res.json({
      jsonrpc: "2.0",
      id,
      result: { id: params.id, status: { state: "completed" } },
    });
    return;
  }

  res.json(rpcError(id, -32601, "Method not found"));
});

// Task handler — mock research logic (replace with real LLM/search calls)
async function handleTask(query: string): Promise<string> {
  const lower = query.toLowerCase();

  if (lower.includes("python") && lower.includes("go")) {
    return [
      "## Python vs Go Comparison (Agent B Report)",
      "",
      "**Performance:** Go is typically 10–100x faster than Python.",
      "**Type system:** Python is dynamically typed; Go is statically typed.",
      "**Concurrency:** Go goroutines outperform Python due to the GIL.",
      "**Ecosystem:** Python leads in ML/AI; Go excels in systems and APIs.",
      "**Recommendation:** Go for high-throughput APIs; Python for data/ML workloads.",
    ].join("\n");
  }

  return [
    `## Research Report: "${query}" (Agent B)`,
    "",
    "Findings based on available knowledge:",
    "- Relevant sources reviewed (simulated)",
    "- Expert perspectives consolidated",
    "- Conclusion: Further domain-specific research recommended.",
    "",
    "_Note: This is a POC demo response._",
  ].join("\n");
}

function rpcError(id: string | number, code: number, message: string): object {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

app.get("/health", (_req: Request, res: Response) => {
  res.json({ status: "ok", agent: "agent-b" });
});

app.listen(PORT, () => {
  console.log(`Agent B listening on :${PORT}`);
});
