/**
 * Cloudflare-safe replacement for the local filesystem/Playwright MCP runtime.
 *
 * Local workspace tools require filesystem and TCP capabilities that Workers
 * do not provide. Returning no grants is deliberate: hosted, owner-approved
 * database tools remain a separate runtime and tenant policy stays deny-first.
 */
export type ToolExecutionContext = {
  tenantId: string;
  agentId: string;
  runId: string;
};

export type TenantMcpToolRuntime = {
  listTools(context: ToolExecutionContext): Array<{ name: string }>;
  execute(name: string, input: unknown, context: ToolExecutionContext): Promise<never>;
};

export function createLocalMcpToolRuntime(_tenantId: string): TenantMcpToolRuntime {
  return {
    listTools: () => [],
    async execute(): Promise<never> {
      throw new Error("Local filesystem and browser MCP tools are unavailable in the Cloudflare Worker runtime.");
    },
  };
}
