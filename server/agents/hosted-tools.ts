import type { Sql } from "../../src/lib/db.ts";
import {
  loadHostedMcpPolicy,
  recordHostedMcpAudit,
  type HostedMcpSurface,
} from "../../src/lib/server/mcp-grants.server.ts";
import { fetchApprovedPublicPages } from "./https-research.ts";
import {
  TenantMcpToolRuntime,
  toOpenAIToolDefinitions,
} from "./mcp/registry.ts";

export type HostedResearchToolSession = {
  definitions: ReturnType<typeof toOpenAIToolDefinitions>;
  execute: (name: string, argumentsValue: unknown) => Promise<unknown>;
};

/**
 * Build a request-scoped runtime from persisted grants for this verified user
 * and surface. It never loads the protected local JSON policy or shared tokens.
 */
export async function createHostedResearchToolSession(input: {
  sql: Sql;
  userId: string;
  surface: HostedMcpSurface;
  runId: string;
}): Promise<HostedResearchToolSession | null> {
  const ownerAllowlist = new Set((process.env.AXON_OWNER_EMAILS ?? "")
    .split(",").map((email) => email.trim().toLowerCase()).filter(Boolean));
  if (ownerAllowlist.size === 0) return null;
  const userRows = await input.sql.query<{ email: string; email_verified: boolean }>(
    'select "email" as email, "emailVerified" as email_verified from "user" where "id"=$1::text limit 1',
    [input.userId],
  );
  const owner = userRows[0];
  if (!owner?.email_verified || !ownerAllowlist.has(owner.email.trim().toLowerCase())) return null;

  const policy = await loadHostedMcpPolicy(input.sql, input.userId, input.surface);
  const tenantId = policy.tenantId;
  const researchHosts =
    policy.agents["research-gyre"]?.["browser.fetch_public_pages"]?.resources?.hosts ?? [];
  if (researchHosts.length === 0) return null;

  const context = {
    tenantId,
    agentId: "research-gyre",
    runId: input.runId,
  };
  const runtime = new TenantMcpToolRuntime({
    tenantId,
    policy,
    // Hosted Research Gyre receives no workspace filesystem or local memory grants.
    workspaceRoot: "/tmp/axon-hosted-workspace",
    stateRoot: "/tmp/axon-hosted-state",
    browserResearch: async (urls) => {
      if (urls.length !== 1) {
        throw new Error("Hosted Research Gyre is limited to one approved URL per worker run.");
      }
      return fetchApprovedPublicPages(urls, researchHosts);
    },
    audit: async (record) => {
      await recordHostedMcpAudit(input.sql, input.userId, input.surface, record);
    },
  });
  const descriptors = runtime.listTools(context);
  if (descriptors.length === 0) return null;

  const definitions = toOpenAIToolDefinitions(descriptors);
  for (const definition of definitions) {
    if (definition.function.name === "browser.fetch_public_pages") {
      const parameters = definition.function.parameters;
      const properties = parameters.properties as Record<string, unknown> | undefined;
      const urls = properties?.urls as Record<string, unknown> | undefined;
      if (urls) urls.maxItems = 1;
    }
  }
  return {
    definitions,
    execute: (name, argumentsValue) => runtime.execute(name, argumentsValue, context),
  };
}
