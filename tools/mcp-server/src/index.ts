import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "custom-tools", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "get_weather",
      description: "Get current weather for a city (mock data for demo purposes)",
      inputSchema: {
        type: "object",
        properties: {
          city: { type: "string", description: "City name" },
        },
        required: ["city"],
      },
    },
    {
      name: "calculate",
      description: "Evaluate a basic mathematical expression",
      inputSchema: {
        type: "object",
        properties: {
          expression: {
            type: "string",
            description: "Math expression, e.g. '2 + 2' or '10 * 5'",
          },
        },
        required: ["expression"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (name === "get_weather") {
    const city = args?.city as string;
    const mockData: Record<string, string> = {
      istanbul: "18°C, partly cloudy",
      ankara: "15°C, clear",
      london: "12°C, rainy",
      berlin: "14°C, overcast",
    };
    const weather = mockData[city.toLowerCase()] ?? "22°C, sunny";
    return {
      content: [{ type: "text", text: `${city}: ${weather} (mock data)` }],
    };
  }

  if (name === "calculate") {
    const expression = args?.expression as string;
    // Only allow digits and basic operators — safe eval
    if (!/^[\d\s+\-*/().%^]+$/.test(expression)) {
      return {
        content: [{ type: "text", text: "Error: invalid expression" }],
        isError: true,
      };
    }
    try {
      const result = Function(`"use strict"; return (${expression})`)();
      return {
        content: [{ type: "text", text: `${expression} = ${result}` }],
      };
    } catch {
      return {
        content: [{ type: "text", text: "Error: could not evaluate expression" }],
        isError: true,
      };
    }
  }

  throw new Error(`Unknown tool: ${name}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);
