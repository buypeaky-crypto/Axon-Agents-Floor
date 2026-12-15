import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { agentRegistry } from "../registry.ts";
import { createLocalMcpToolRuntime, type ToolExecutionContext } from "./registry.ts";

async function main(): Promise<void> {
  const tenantId = process.env.AXON_TENANT_ID?.trim();
  const agentId = process.env.AXON_AGENT_ID?.trim();

  if (!tenantId) throw new Error("AXON_TENANT_ID is required. Tenant identity must come from the trusted process launcher.");
  if (!agentId || !agentRegistry[agentId]) throw new Error("AXON_AGENT_ID must be a registered Axon agent ID.");

  const runtime = createLocalMcpToolRuntime(tenantId);
  const context: ToolExecutionContext = {
    tenantId,
    agentId,
    runId: process.env.AXON_RUN_ID?.trim() || "mcp-session",
  };
  const server = new McpServer({ name: "axon-tenant-tools", version: "0.1.0" });
  const granted = runtime.listTools(context);

  for (const tool of granted) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          readOnlyHint: tool.risk === "read",
          destructiveHint: false,
          openWorldHint: tool.openWorld,
        },
      },
      async (input) => {
        try {
          const result = await runtime.execute(tool.name, input, context);
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Tool execution failed.";
          return { isError: true, content: [{ type: "text", text: message }] };
        }
      },
    );
  }

  process.stderr.write("Axon MCP server started for " + agentId + "; " + granted.length + " tenant-granted tool(s) registered.\n");
  await serveStdio(() => server);
}

main().catch((error) => {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
