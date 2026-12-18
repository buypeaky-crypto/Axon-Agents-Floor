import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import { agentRegistry } from "../../../server/agents/registry.ts";

export const HOSTED_RESEARCH_AGENT_ID = "research-gyre" as const;
export const HOSTED_RESEARCH_TOOL_NAME = "browser.fetch_public_pages" as const;

export type HostedMcpSurface = "owner" | "customer";
export type HostedMcpResources = { hosts: string[] };
export type HostedMcpGrant = {
  agentId: typeof HOSTED_RESEARCH_AGENT_ID;
  toolName: typeof HOSTED_RESEARCH_TOOL_NAME;
  enabled: boolean;
  resources: HostedMcpResources;
  updatedAt: string;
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
    if (parsed.hostname !== host || parsed.pathname !== "/" || parsed.search || parsed.hash || isIP(host) !== 0) {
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
  // No customer-facing hosted tools are enabled by this first rollout.
  if (surface !== "owner") return { schemaVersion: 1, tenantId, agents: {} };
  const rows = await sql.query<{ agent_id: string; tool_name: string; enabled: boolean; resources: unknown }>(
    "select agent_id,tool_name,enabled,resources from hosted_mcp_tool_grants where user_id=$1::text and surface=$2::text and enabled=true",
    [userId, surface],
  );
  const agents: Record<string, Record<string, { enabled: boolean; resources?: { hosts: string[] } }>> = {};
  for (const row of rows) {
    // Hosted execution deliberately exposes only the public, read-only research tool.
    if (row.agent_id !== HOSTED_RESEARCH_AGENT_ID || row.tool_name !== HOSTED_RESEARCH_TOOL_NAME) continue;
    const hosts = parseHosts((row.resources as { hosts?: unknown } | null)?.hosts);
    if (hosts.length === 0) continue;
    agents[row.agent_id] = {
      ...(agents[row.agent_id] ?? {}),
      [row.tool_name]: { enabled: true, resources: { hosts } },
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
