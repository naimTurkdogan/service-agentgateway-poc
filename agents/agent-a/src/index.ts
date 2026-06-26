/**
 * Agent A — Orchestrator agent.
 *
 * Uses three channels through agentgateway:
 *   1. LLM Gateway  (agentgateway :8080) → proxies to OpenAI
 *   2. MCP Gateway  (agentgateway :3000) → access to all registered tools
 *   3. A2A Gateway  (agentgateway :9000) → routes to Agent B
 *
 * API:  POST /query  { "query": "..." }
 *       GET  /health
 */

import OpenAI from "openai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import express, { Request, Response } from "express";

const GATEWAY_LLM = process.env.GATEWAY_LLM_URL ?? "http://localhost:8080";
const GATEWAY_MCP = process.env.GATEWAY_MCP_URL ?? "http://localhost:3000";
const GATEWAY_A2A = process.env.GATEWAY_A2A_URL ?? "http://localhost:9000";
const PORT = Number(process.env.PORT ?? 4000);

// LLM client routed through the gateway — no direct OpenAI connection
const llm = new OpenAI({
  baseURL: `${GATEWAY_LLM}/v1`,
  apiKey: process.env.OPENAI_API_KEY ?? "unused",
});

// MCP client connected to the gateway's multiplexed tool endpoint
const mcp = new Client({ name: "agent-a", version: "1.0.0" });

async function initMCP(): Promise<void> {
  const transport = new SSEClientTransport(new URL(`${GATEWAY_MCP}/sse`));
  await mcp.connect(transport);
  console.log("[agent-a] MCP gateway connected");
}

// Send a task to Agent B via the A2A gateway
async function callAgentB(query: string): Promise<string> {
  const body = {
    jsonrpc: "2.0",
    id: `a2a-${Date.now()}`,
    method: "tasks/send",
    params: {
      id: `task-${Date.now()}`,
      message: {
        role: "user",
        parts: [{ type: "text", text: query }],
      },
    },
  };

  const res = await fetch(`${GATEWAY_A2A}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const data = (await res.json()) as {
    result?: { artifacts?: Array<{ parts: Array<{ type: string; text?: string }> }> };
    error?: { message: string };
  };

  if (data.error) throw new Error(`Agent B error: ${data.error.message}`);

  return (
    data.result?.artifacts?.[0]?.parts?.find((p) => p.type === "text")?.text ??
    "Agent B returned an empty response"
  );
}

// Simple agentic loop: LLM decides which tools to call, we execute them
async function runAgent(userQuery: string): Promise<string> {
  const { tools: mcpTools } = await mcp.listTools();

  const tools: OpenAI.ChatCompletionTool[] = [
    // Expose all MCP tools to the LLM
    ...mcpTools.map((t) => ({
      type: "function" as const,
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: (t.inputSchema as Record<string, unknown>) ?? {},
      },
    })),
    // Expose Agent B as a callable tool
    {
      type: "function" as const,
      function: {
        name: "call_agent_b",
        description:
          "Call Agent B for deep research and analysis tasks. " +
          "Use when the query requires specialized knowledge or detailed investigation.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "The research question to send to Agent B",
            },
          },
          required: ["query"],
        },
      },
    },
  ];

  const messages: OpenAI.ChatCompletionMessageParam[] = [
    {
      role: "system",
      content:
        "You are a helpful orchestrator agent. " +
        "Use available tools and Agent B to answer user questions accurately.",
    },
    { role: "user", content: userQuery },
  ];

  for (let i = 0; i < 5; i++) {
    const response = await llm.chat.completions.create({
      model: "gpt-4o-mini",
      messages,
      tools,
    });

    const choice = response.choices[0];
    messages.push(choice.message);

    if (choice.finish_reason === "stop") {
      return choice.message.content ?? "";
    }

    if (choice.finish_reason === "tool_calls" && choice.message.tool_calls) {
      for (const call of choice.message.tool_calls) {
        const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
        let result: string;

        if (call.function.name === "call_agent_b") {
          console.log(`[agent-a] Calling Agent B: ${args.query}`);
          result = await callAgentB(args.query as string);
        } else {
          console.log(`[agent-a] Calling MCP tool: ${call.function.name}`);
          const mcpResult = await mcp.callTool({
            name: call.function.name,
            arguments: args,
          });
          const content = mcpResult.content as Array<{ type: string; text?: string }>;
          result = content
            .filter((c) => c.type === "text")
            .map((c) => c.text ?? "")
            .join("\n");
        }

        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: result,
        });
      }
    }
  }

  return "Max iterations reached.";
}

const app = express();
app.use(express.json());

app.post("/query", async (req: Request, res: Response) => {
  const { query } = req.body as { query?: string };
  if (!query) {
    res.status(400).json({ error: "query field is required" });
    return;
  }
  console.log(`[agent-a] Query: ${query}`);
  try {
    const result = await runAgent(query);
    res.json({ result });
  } catch (err) {
    console.error("[agent-a] Error:", err);
    res.status(500).json({ error: String(err) });
  }
});

app.get("/health", (_req: Request, res: Response) => {
  res.json({ status: "ok", agent: "agent-a" });
});

initMCP()
  .then(() => {
    app.listen(PORT, () => console.log(`Agent A listening on :${PORT}`));
  })
  .catch((err) => {
    console.error("[agent-a] MCP connection failed:", err);
    process.exit(1);
  });
