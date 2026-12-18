import { createHash, randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import { assertNoLikelySecrets, memoryProposalInputSchema } from "../../../server/agents/memory/schemas.ts";
import { agentRegistry } from "../../../server/agents/registry.ts";

export const HOSTED_RESEARCH_AGENT_ID = "research-gyre" as const;
export const HOSTED_RESEARCH_TOOL_NAME = "browser.fetch_public_pages" as const;
export const HOSTED_MEMORY_SEARCH_TOOL = "memory.search_approved" as const;
export const HOSTED_MEMORY_PROPOSE_TOOL = "memory.propose_review" as const;
const HOSTED_MEMORY_TOOLS = [HOSTED_MEMORY_SEARCH_TOOL, HOSTED_MEMORY_PROPOSE_TOOL] as const;

export type HostedMcpSurface = "owner" | "customer";
export type HostedMcpResources = { hosts: string[] };
export type HostedMcpGrant = {
  agentId: typeof HOSTED_RESEARCH_AGENT_ID;
  toolName: typeof HOSTED_RESEARCH_TOOL_NAME;
  enabled: boolean;
  resources: HostedMcpResources;
  updatedAt: string;
};
export type HostedMemoryGrant = {
  agentId: string;
  agentName: string;
  role: string;
  searchEnabled: boolean;
  proposeEnabled: boolean;
};

export type HostedMcpAuditRecord = {
  at: string;
  event: "started" | "finished";
  tenantKey: string;
  agentId: string;
  runId: string;
  toolName: string;
  status?: "success" | "denied" | "error";
  durationMs?: number;
  inputHash: string;
  outputHash?: string;
  reasonCode?: string;
};

export function hostedMcpTenantId(userId: string, surface: HostedMcpSurface): string {
  if (!userId.trim() || userId.length > 200) throw new Error("A valid user identity is required.");
  return surface + ":" + userId;
}

function isIpLiteral(host: string): boolean {
  // Approved hosts are DNS names only. Reject IPv6 literals and dotted IPv4
  // literals without importing node:net, which is not available in Workers.
  return host.startsWith("[") || host.includes(":") || /^(?:\\d{1,3}\\.){3}\\d{1,3}$/.test(host);
}

export function normalizeApprovedResearchHosts(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 20) {
    throw new Error("Provide up to 20 exact public hostnames.");
  }
  const hosts = new Set<string>();
  for (const value of input) {
    if (typeof value !== "string" || value.trim().length > 253) {
      throw new Error("Each approved host must be a hostname no longer than 253 characters.");
    }
    const host = value.trim().toLowerCase().replace(/\.$/, "");
    if (!host || host.includes("*") || host.includes("/") || host.includes("@") || host.includes(":")) {
      throw new Error("Use an exact hostname only; wildcards, ports, paths and URLs are not accepted.");
    }
    let parsed: URL;
    try { parsed = new URL("https://" + host); }
    catch { throw new Error("An approved host is not a valid DNS hostname."); }
    if (parsed.hostname !== host || parsed.pathname !== "/" || parsed.search || parsed.hash || isIpLiteral(host)) {
      throw new Error("Only exact DNS hostnames are accepted; IP addresses and URL components are blocked.");
    }
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
      throw new Error("Private and local hostnames cannot be approved.");
    }
    hosts.add(host);
  }
  return [...hosts].sort();
}

function parseHosts(value: unknown): string[] {
  if (Array.isArray(value)) return normalizeApprovedResearchHosts(value);
  if (typeof value === "string") {
    try { return normalizeApprovedResearchHosts(JSON.parse(value)); } catch { return []; }
  }
  return [];
}

export async function getHostedResearchGrant(sql: Sql, userId: string): Promise<HostedMcpGrant | null> {
  const rows = await sql.query<{
    agent_id: string; tool_name: string; enabled: boolean; resources: unknown; updated_at: string | Date;
  }>(
    "select agent_id,tool_name,enabled,resources,updated_at from hosted_mcp_tool_grants where user_id=$1::text and surface='owner' and agent_id=$2::text and tool_name=$3::text limit 1",
    [userId, HOSTED_RESEARCH_AGENT_ID, HOSTED_RESEARCH_TOOL_NAME],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    agentId: HOSTED_RESEARCH_AGENT_ID,
    toolName: HOSTED_RESEARCH_TOOL_NAME,
    enabled: Boolean(row.enabled),
    resources: { hosts: parseHosts((row.resources as { hosts?: unknown } | null)?.hosts) },
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

export async function saveHostedResearchGrant(
  sql: Sql,
  ownerUserId: string,
  rawHosts: unknown,
  enabled: boolean,
): Promise<HostedMcpGrant> {
  if (!agentRegistry[HOSTED_RESEARCH_AGENT_ID]) throw new Error("Research Gyre is not registered.");
  const hosts = normalizeApprovedResearchHosts(rawHosts);
  if (enabled && hosts.length === 0) throw new Error("Add at least one exact hostname before enabling public research.");
  const isEnabled = enabled && hosts.length > 0;
  const rows = await sql.query<{ updated_at: string | Date }>(
    [
      "insert into hosted_mcp_tool_grants",
      "(id,user_id,surface,agent_id,tool_name,enabled,resources,created_by_user_id)",
      "values ($1::text,$2::text,'owner',$3::text,$4::text,$5::boolean,$6::jsonb,$2::text)",
      "on conflict (user_id,surface,agent_id,tool_name) do update set",
      "enabled=excluded.enabled, resources=excluded.resources, updated_at=now()",
      "returning updated_at",
    ].join(" "),
    [randomUUID(), ownerUserId, HOSTED_RESEARCH_AGENT_ID, HOSTED_RESEARCH_TOOL_NAME, isEnabled, JSON.stringify({ hosts })],
  );
  const updatedAt = rows[0]?.updated_at;
  if (!updatedAt) throw new Error("Hosted research grant was not stored.");
  return {
    agentId: HOSTED_RESEARCH_AGENT_ID,
    toolName: HOSTED_RESEARCH_TOOL_NAME,
    enabled: isEnabled,
    resources: { hosts },
    updatedAt: updatedAt instanceof Date ? updatedAt.toISOString() : String(updatedAt),
  };
}

export function listHostedAgentOptions(): { id: string; name: string; role: string }[] {
  return Object.values(agentRegistry)
    .map((agent) => ({ id: agent.id, name: agent.name, role: agent.role }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function getHostedMemoryGrants(sql: Sql, userId: string): Promise<HostedMemoryGrant[]> {
  const rows = await sql.query<{ agent_id: string; tool_name: string; enabled: boolean }>(
    "select agent_id,tool_name,enabled from hosted_mcp_tool_grants where user_id=$1::text and surface='owner' and tool_name=any($2::text[])",
    [userId, [...HOSTED_MEMORY_TOOLS]],
  );
  const byAgent = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!agentRegistry[row.agent_id] || !row.enabled) continue;
    const current = byAgent.get(row.agent_id) ?? new Set<string>();
    current.add(row.tool_name);
    byAgent.set(row.agent_id, current);
  }
  return listHostedAgentOptions().map((agent) => ({
    agentId: agent.id,
    agentName: agent.name,
    role: agent.role,
    searchEnabled: byAgent.get(agent.id)?.has(HOSTED_MEMORY_SEARCH_TOOL) ?? false,
    proposeEnabled: byAgent.get(agent.id)?.has(HOSTED_MEMORY_PROPOSE_TOOL) ?? false,
  }));
}

export async function saveHostedMemoryGrants(
  sql: Sql,
  ownerUserId: string,
  rawGrants: unknown,
): Promise<HostedMemoryGrant[]> {
  if (!Array.isArray(rawGrants) || rawGrants.length > Object.keys(agentRegistry).length) {
    throw new Error("Provide a valid memory permission list for registered agents.");
  }
  const parsed = new Map<string, { search: boolean; propose: boolean }>();
  for (const item of rawGrants) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Each memory permission must identify a registered agent.");
    }
    const value = item as Record<string, unknown>;
    const agentId = typeof value.agentId === "string" ? value.agentId : "";
    if (!agentRegistry[agentId]) throw new Error("Memory permissions can only target registered agents.");
    if (typeof value.searchEnabled !== "boolean" || typeof value.proposeEnabled !== "boolean") {
      throw new Error("Memory permissions must explicitly set both access switches.");
    }
    if (parsed.has(agentId)) throw new Error("Duplicate agent memory permission.");
    parsed.set(agentId, { search: value.searchEnabled, propose: value.proposeEnabled });
  }

  // Revoke old grants first. A later insert failure therefore fails closed.
  await sql.query(
    "update hosted_mcp_tool_grants set enabled=false,updated_at=now() where user_id=$1::text and surface='owner' and tool_name=any($2::text[])",
    [ownerUserId, [...HOSTED_MEMORY_TOOLS]],
  );
  const enabledRows = [...parsed.entries()].flatMap(([agentId, flags]) => [
    ...(flags.search ? [{ agentId, tool: HOSTED_MEMORY_SEARCH_TOOL }] : []),
    ...(flags.propose ? [{ agentId, tool: HOSTED_MEMORY_PROPOSE_TOOL }] : []),
  ]);
  if (enabledRows.length > 0) {
    const params: unknown[] = [];
    const values = enabledRows.map((row, index) => {
      const offset = index * 6;
      params.push(randomUUID(), ownerUserId, row.agentId, row.tool, JSON.stringify({}), ownerUserId);
      return "($" + (offset + 1) + "::text,$" + (offset + 2) + "::text,'owner',$" +
        (offset + 3) + "::text,$" + (offset + 4) + "::text,true,$" +
        (offset + 5) + "::jsonb,$" + (offset + 6) + "::text)";
    });
    await sql.query(
      "insert into hosted_mcp_tool_grants (id,user_id,surface,agent_id,tool_name,enabled,resources,created_by_user_id) values " +
      values.join(",") +
      " on conflict (user_id,surface,agent_id,tool_name) do update set enabled=true,resources=excluded.resources,updated_at=now()",
      params,
    );
  }
  return getHostedMemoryGrants(sql, ownerUserId);
}

export async function searchApprovedHostedMemory(
  sql: Sql,
  userId: string,
  surface: HostedMcpSurface,
  query: string,
  limit = 5,
): Promise<{ results: { id: string; agentSlug: string; title: string; body: string; version: number; updatedAt: string }[] }> {
  if (surface !== "owner") return { results: [] };
  const normalized = query.trim();
  if (normalized.length < 2 || normalized.length > 300) throw new Error("Memory search query must be between 2 and 300 characters.");
  const safeLimit = Math.max(1, Math.min(6, Math.floor(limit)));
  // Marketplace memory uses the verified Better Auth user ID as its tenant key.
  const tenantId = userId;
  const rows = await sql.query<{
    id: string; agent_slug: string; title: string; body: string; version: number; updated_at: string | Date;
  }>(
    [
      "select id,agent_slug,title,body,version,updated_at from marketplace_memory_notes",
      "where tenant_id=$1::text and status='active'",
      "and position(lower($2::text) in lower(title || ' ' || body)) > 0",
      "order by updated_at desc limit $3::integer",
    ].join(" "),
    [tenantId, normalized, safeLimit],
  );
  return {
    results: rows.map((row) => ({
      id: row.id,
      agentSlug: row.agent_slug,
      title: row.title.slice(0, 160),
      body: row.body.slice(0, 1_800),
      version: Number(row.version),
      updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    })),
  };
}

export async function createHostedMemoryProposal(
  sql: Sql,
  input: {
    userId: string;
    surface: HostedMcpSurface;
    agentId: string;
    runId: string;
    title: string;
    body: string;
    reason: string;
    sourceRef: string;
  },
): Promise<{ proposalId: string; status: "pending-owner-review"; message: string }> {
  if (input.surface !== "owner") throw new Error("Customer tasks cannot propose owner memory.");
  const agent = agentRegistry[input.agentId];
  if (!agent) throw new Error("Unknown Axon agent identity.");
  const sourceRef = ("axon-hosted-task:" + input.runId + ":" + input.sourceRef).slice(0, 1_000);
  const parsed = memoryProposalInputSchema.parse({
    action: "create",
    title: ("[note:" + input.agentId + "] " + input.title.trim()).slice(0, 160),
    body: input.body.trim(),
    reason: input.reason.trim(),
    provenance: { sourceType: "task_output", sourceRef },
  });
  assertNoLikelySecrets([parsed.title ?? "", parsed.body ?? "", parsed.reason, sourceRef]);
  // Keep proposals in the same tenant namespace already consumed by the owner review UI.
  const tenantId = input.userId;
  const id = createHash("sha256").update(JSON.stringify({
    tenantId, agentId: input.agentId, runId: input.runId, parsed,
  })).digest("hex").slice(0, 32);
  const rows = await sql.query<{ id: string }>(
    [
      "insert into marketplace_memory_proposals",
      "(id,tenant_id,agent_id,agent_slug,skill_key,kind,action,title,body,reason,source_type,source_ref,run_id,status)",
      "values ($1::text,$2::text,$3::text,$4::text,$5::text,'note','create',$6::text,$7::text,$8::text,'task_output',$9::text,$10::text,'pending-owner-review')",
      "on conflict (tenant_id,source_ref) do nothing returning id",
    ].join(" "),
    [id, tenantId, input.agentId, input.agentId, input.agentId, parsed.title, parsed.body, parsed.reason, sourceRef, input.runId],
  );
  const proposalId = rows[0]?.id;
  if (!proposalId) {
    const prior = await sql.query<{ id: string }>(
      "select id from marketplace_memory_proposals where tenant_id=$1::text and source_ref=$2::text limit 1",
      [tenantId, sourceRef],
    );
    if (!prior[0]) throw new Error("Hosted memory proposal could not be stored.");
    return { proposalId: prior[0].id, status: "pending-owner-review", message: "This task already submitted the same memory proposal for owner review." };
  }
  return {
    proposalId,
    status: "pending-owner-review",
    message: "Saved as an owner-review proposal. Approved memory was not changed.",
  };
}

export async function loadHostedMcpPolicy(
  sql: Sql,
  userId: string,
  surface: HostedMcpSurface,
): Promise<{
  schemaVersion: 1;
  tenantId: string;
  agents: Record<string, Record<string, { enabled: boolean; resources?: { hosts: string[] } }>>;
}> {
  const tenantId = hostedMcpTenantId(userId, surface);
  // No customer-facing hosted tools are enabled by this rollout.
  if (surface !== "owner") return { schemaVersion: 1, tenantId, agents: {} };
  const rows = await sql.query<{ agent_id: string; tool_name: string; enabled: boolean; resources: unknown }>(
    "select agent_id,tool_name,enabled,resources from hosted_mcp_tool_grants where user_id=$1::text and surface=$2::text and enabled=true",
    [userId, surface],
  );
  const agents: Record<string, Record<string, { enabled: boolean; resources?: { hosts: string[] } }>> = {};
  for (const row of rows) {
    if (!agentRegistry[row.agent_id]) continue;
    if (row.agent_id === HOSTED_RESEARCH_AGENT_ID && row.tool_name === HOSTED_RESEARCH_TOOL_NAME) {
      const hosts = parseHosts((row.resources as { hosts?: unknown } | null)?.hosts);
      if (hosts.length === 0) continue;
      agents[row.agent_id] = {
        ...(agents[row.agent_id] ?? {}),
        [row.tool_name]: { enabled: true, resources: { hosts } },
      };
      continue;
    }
    if (!HOSTED_MEMORY_TOOLS.includes(row.tool_name as typeof HOSTED_MEMORY_TOOLS[number])) continue;
    agents[row.agent_id] = {
      ...(agents[row.agent_id] ?? {}),
      [row.tool_name]: { enabled: true },
    };
  }
  return { schemaVersion: 1, tenantId, agents };
}

export async function recordHostedMcpAudit(
  sql: Sql,
  userId: string,
  surface: HostedMcpSurface,
  record: HostedMcpAuditRecord,
): Promise<void> {
  await sql.query(
    [
      "insert into hosted_mcp_tool_audit",
      "(id,user_id,surface,agent_id,run_id,tool_name,event,status,duration_ms,input_hash,output_hash,reason_code,created_at)",
      "values ($1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::integer,$10::text,$11::text,$12::text,$13::timestamptz)",
    ].join(" "),
    [
      randomUUID(), userId, surface, record.agentId, record.runId, record.toolName, record.event,
      record.status ?? null, Math.max(0, Math.trunc(record.durationMs ?? 0)),
      record.inputHash, record.outputHash ?? null, record.reasonCode ?? null, record.at,
    ],
  );
}
