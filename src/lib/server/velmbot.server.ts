import { randomUUID } from "node:crypto";
import { auth } from "@/lib/auth/server";
import { CrossSiteRequestError, assertSameSiteRequest } from "@/lib/auth/isolation.server";
import { getSql, type Sql } from "@/lib/db";
import { GuardError, guardRequest } from "@/lib/server/guard.server";
import { listMarketplaceMemoryProposals } from "@/lib/server/market-memory.server";
import { diagnoseInference } from "../../../server/agents/runtime-env.ts";
import { getHostedResearchGrant, getHostedMemoryGrants, listHostedAgentOptions, saveHostedResearchGrant, saveHostedMemoryGrants } from "@/lib/server/mcp-grants.server";
import { classifyFleetMessage, conversationalReply } from "../../../server/agents/fleet-control.ts";
import {
  FleetCapacityError,
  acceptFleetObjective,
  controlUserFleet,
  findUserFleet,
  fleetReplyForUser,
} from "@/lib/server/fleet-worker.server";

export type VelmBotSurface = "owner" | "customer";
export type VelmBotUser = { id: string; email: string; name: string };

export class VelmBotAccessError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "VelmBotAccessError";
    this.status = status;
  }
}

function env(key: string): string | undefined {
  const value = process.env[key]?.trim();
  return value || undefined;
}

function ownerEmails(): Set<string> {
  return new Set((env("AXON_OWNER_EMAILS") || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean));
}

/** Owner access is a second authorization boundary, in addition to a valid session. */
export async function requireVelmBotUser(
  request: Request,
  surface: VelmBotSurface,
): Promise<VelmBotUser> {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw new CrossSiteRequestError();
  }
  assertSameSiteRequest();

  const session = await auth.api.getSession({ headers: request.headers });
  const user = session?.user;
  if (!user?.id) throw new VelmBotAccessError("Sign in to continue.", 401);

  if (surface === "owner") {
    const allowed = ownerEmails();
    const email = (user.email || "").trim().toLowerCase();
    if (allowed.size === 0) {
      throw new VelmBotAccessError(
        "Owner access is not configured. Set AXON_OWNER_EMAILS to the exact verified account email in Vercel.",
        503,
      );
    }
    if (!user.emailVerified || !email || !allowed.has(email)) {
      throw new VelmBotAccessError("This account is not authorized for the owner workspace.", 403);
    }
  }

  return {
    id: user.id,
    email: user.email || "",
    name: user.name || user.email || "Axon member",
  };
}

export type InferenceStatus = {
  provider: string;
  model: string;
  configured: boolean;
  reason: string;
};

/** Keep the web surface honest about the providers the shared orchestrator can run. */
export function getVelmBotInferenceStatus(): InferenceStatus {
  const status = diagnoseInference();
  return {
    provider: status.provider,
    model: status.model,
    configured: status.configured,
    reason: status.reason,
  };
}

async function consumeDailyQuota(
  sql: Sql,
  userId: string,
  surface: VelmBotSurface,
): Promise<{ used: number; limit: number; remaining: number }> {
  const limit = surface === "owner" ? 300 : 25;
  const rows = await sql.query<{ request_count: number }>(
    [
      "insert into velmbot_usage (user_id,surface,usage_day,request_count)",
      "values ($1::text,$2::text,current_date,1)",
      "on conflict (user_id,surface,usage_day) do update",
      "set request_count=velmbot_usage.request_count+1",
      "where velmbot_usage.request_count < $3::integer",
      "returning request_count",
    ].join(" "),
    [userId, surface, limit],
  );
  if (!rows[0]) {
    throw new VelmBotAccessError(
      surface === "owner"
        ? "The owner daily run allowance has been reached."
        : "Daily chat limit reached. Try again tomorrow.",
      429,
    );
  }
  const used = Number(rows[0].request_count);
  return { used, limit, remaining: Math.max(0, limit - used) };
}

export async function listVelmBotConversations(
  request: Request,
  surface: VelmBotSurface,
): Promise<Response> {
  try {
    const user = await requireVelmBotUser(request, surface);
    const sql = await getSql();
    const conversationId = new URL(request.url).searchParams.get("id");

    if (conversationId) {
      const owned = await sql.query<{ id: string; title: string }>(
        "select id,title from velmbot_conversations where id=$1::text and user_id=$2::text and surface=$3::text limit 1",
        [conversationId, user.id, surface],
      );
      if (!owned[0]) return Response.json({ error: "Conversation not found." }, { status: 404 });

      const messages = await sql.query<{
        id: string; role: string; content: string; created_at: string | Date;
      }>(
        "select id,role,content,created_at from velmbot_messages where conversation_id=$1::text and user_id=$2::text order by created_at asc limit 100",
        [conversationId, user.id],
      );
      return Response.json({
        conversation: owned[0],
        messages: messages.map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          createdAt: message.created_at instanceof Date ? message.created_at.toISOString() : String(message.created_at),
        })),
      }, { headers: { "Cache-Control": "no-store" } });
    }

    const rows = await sql.query<{
      id: string; title: string; updated_at: string | Date; message_count: number;
    }>(
      [
        "select c.id,c.title,c.updated_at,count(m.id)::int as message_count",
        "from velmbot_conversations c left join velmbot_messages m on m.conversation_id=c.id",
        "where c.user_id=$1::text and c.surface=$2::text",
        "group by c.id order by c.updated_at desc limit 30",
      ].join(" "),
      [user.id, surface],
    );
    return Response.json({
      conversations: rows.map((row) => ({
        id: row.id,
        title: row.title,
        messageCount: Number(row.message_count),
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      })),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return accessErrorResponse(error);
  }
}

export async function sendVelmBotMessage(request: Request): Promise<Response> {
  let surface: VelmBotSurface = "customer";
  let user: VelmBotUser | undefined;
  let conversationId = "";

  try {
    const raw = await request.text();
    if (raw.length > 8_000) return Response.json({ error: "Request is too large." }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(raw) as unknown; }
    catch { return Response.json({ error: "Invalid JSON." }, { status: 400 }); }
    const input = body && typeof body === "object" ? body as Record<string, unknown> : {};

    if (input.surface !== "owner" && input.surface !== "customer") {
      return Response.json({ error: "Choose a supported chat surface." }, { status: 400 });
    }
    surface = input.surface;
    user = await requireVelmBotUser(request, surface);
    await guardRequest(request, "chat", user.id, raw);

    const message = typeof input.message === "string" ? input.message.trim() : "";
    if (!message || message.length > 1_800) {
      return Response.json({ error: "Write a message between 1 and 1,800 characters." }, { status: 400 });
    }

    const sql = await getSql();
    const requestedId = typeof input.conversationId === "string" ? input.conversationId : "";
    if (requestedId) {
      const existing = await sql.query<{ id: string }>(
        "select id from velmbot_conversations where id=$1::text and user_id=$2::text and surface=$3::text limit 1",
        [requestedId, user.id, surface],
      );
      if (!existing[0]) return Response.json({ error: "Conversation not found." }, { status: 404 });
      conversationId = requestedId;
    } else {
      conversationId = randomUUID();
      await sql.query(
        "insert into velmbot_conversations (id,user_id,surface,title) values ($1::text,$2::text,$3::text,$4::text)",
        [conversationId, user.id, surface, message.slice(0, 80)],
      );
    }

    const decision = classifyFleetMessage(message);
    const intent = decision.intent;
    const now = Date.now();
    let quota: { used: number; limit: number; remaining: number } | undefined;
    let reply: string;
    let workflowId: string | null = null;

    if (intent === "chat" || intent === "clarify") {
      reply = conversationalReply(message, intent);
    } else if (intent === "work") {
      const existingFleet = await findUserFleet(sql, user.id, surface, decision.objective);
      let created = false;
      if (!existingFleet) {
        const inference = getVelmBotInferenceStatus();
        if (!inference.configured) {
          return Response.json({
            error: "VelmBot inference is not configured on this deployment.",
            detail: inference.reason,
          }, { status: 503 });
        }
        try {
          quota = await consumeDailyQuota(sql, user.id, surface);
          const accepted = await acceptFleetObjective(sql, { userId: user.id, surface, objective: decision.objective });
          created = accepted.created;
          workflowId = accepted.workflow.id;
        } catch (error) {
          if (error instanceof FleetCapacityError) throw new VelmBotAccessError(error.message, 429);
          throw error;
        }
      } else {
        workflowId = existingFleet.id;
      }
      reply = await fleetReplyForUser(sql, user.id, surface, "accepted", now, created);
    } else if (intent === "pause" || intent === "resume" || intent === "cancel") {
      await controlUserFleet(sql, user.id, surface, intent);
      reply = await fleetReplyForUser(sql, user.id, surface, intent, now);
    } else {
      reply = await fleetReplyForUser(sql, user.id, surface, "status", now);
    }

    await sql.query(
      "insert into velmbot_messages (id,conversation_id,user_id,role,content) values ($1::text,$2::text,$3::text,'user',$4::text)",
      [randomUUID(), conversationId, user.id, message],
    );
    await sql.query(
      "insert into velmbot_messages (id,conversation_id,user_id,role,content,metadata) values ($1::text,$2::text,$3::text,'assistant',$4::text,$5::jsonb)",
      [randomUUID(), conversationId, user.id, reply.slice(0, 10_000), JSON.stringify({
        fleetWorkflowId: workflowId,
        routeMode: "fleet",
        intent,
        continuesWithoutChat: intent === "work",
      })],
    );
    await sql.query(
      [
        "insert into velmbot_activity",
        "(id,user_id,surface,conversation_id,status,route_mode,model_calls,model_provider,error)",
        "values ($1::text,$2::text,$3::text,$4::text,'completed','fleet',0,'',$5::text)",
      ].join(" "),
      [randomUUID(), user.id, surface, conversationId, intent === "work" ? "" : intent],
    );
    await sql.query(
      "update velmbot_conversations set updated_at=now() where id=$1::text and user_id=$2::text and surface=$3::text",
      [conversationId, user.id, surface],
    );

    return Response.json({
      conversationId,
      reply,
      usage: quota ?? null,
      fleet: {
        id: workflowId,
        accepted: intent === "work",
        continuesWithoutChat: intent === "work",
        continuous: false,
      },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (user) {
      try {
        const sql = await getSql();
        await sql.query(
          [
            "insert into velmbot_activity",
            "(id,user_id,surface,conversation_id,status,route_mode,error)",
            "values ($1::text,$2::text,$3::text,$4::text,'failed','team',$5::text)",
          ].join(" "),
          [randomUUID(), user.id, surface, conversationId || null, (error instanceof Error ? error.message : "VelmBot run failed.").slice(0, 240)],
        );
      } catch { /* do not mask the original failure */ }
    }
    return accessErrorResponse(error);
  }
}

function accessErrorResponse(error: unknown): Response {
  if (error instanceof CrossSiteRequestError) return Response.json({ error: "Forbidden." }, { status: 403 });
  if (error instanceof VelmBotAccessError) return Response.json({ error: error.message }, { status: error.status });
  if (error instanceof GuardError) return Response.json({ error: error.message }, { status: error.status });
  const message = error instanceof Error ? error.message : "VelmBot request failed.";
  if (/API key is missing|provider is not configured|No hosted inference|Ollama is unavailable|Local Ollama is unavailable/i.test(message)) {
    return Response.json({
      error: "VelmBot inference is unavailable. Configure the OpenRouter free route in Vercel or start local Ollama for development.",
      detail: message.slice(0, 180),
    }, { status: 503 });
  }
  return Response.json({ error: "VelmBot could not complete this run.", detail: message.slice(0, 180) }, { status: 502 });
}

export async function getAdminOverview(request: Request): Promise<Response> {
  try {
    const user = await requireVelmBotUser(request, "owner");
    const sql = await getSql();
    const [counts, users, conversations, activity, usage, proposals] = await Promise.all([
      sql.query<{ users: number; conversations: number; messages: number; runs_24h: number }>(
        [
          "select",
          "(select count(*)::int from \"user\") as users,",
          "(select count(*)::int from velmbot_conversations) as conversations,",
          "(select count(*)::int from velmbot_messages) as messages,",
          "(select count(*)::int from velmbot_activity where created_at > now() - interval '24 hours') as runs_24h",
        ].join(" "),
      ),
      sql.query<{ id: string; name: string; email: string; emailVerified: boolean; createdAt: string | Date }>(
        "select \"id\",\"name\",\"email\",\"emailVerified\",\"createdAt\" from \"user\" order by \"createdAt\" desc limit 50",
      ),
      sql.query<{
        id: string; title: string; surface: string; user_email: string;
        updated_at: string | Date; message_count: number;
      }>(
        [
          "select c.id,c.title,c.surface,u.email as user_email,c.updated_at,count(m.id)::int as message_count",
          "from velmbot_conversations c join \"user\" u on u.id=c.user_id",
          "left join velmbot_messages m on m.conversation_id=c.id",
          "group by c.id,u.email order by c.updated_at desc limit 30",
        ].join(" "),
      ),
      sql.query<{
        id: string; email: string; surface: string; status: string;
        route_mode: string; selected_agents: unknown; model_calls: number;
        model_provider: string; created_at: string | Date; error: string;
      }>(
        [
          "select a.id,u.email,a.surface,a.status,a.route_mode,a.selected_agents,a.model_calls,a.model_provider,a.created_at,a.error",
          "from velmbot_activity a join \"user\" u on u.id=a.user_id",
          "order by a.created_at desc limit 30",
        ].join(" "),
      ),
      sql.query<{ surface: string; requests: number }>(
        "select surface,coalesce(sum(request_count),0)::int as requests from velmbot_usage where usage_day=current_date group by surface",
      ),
      listMarketplaceMemoryProposals(sql, user.id),
    ]);

    let ownerToolNames: string[] = [];
    const ownerTenantId = env("AXON_OWNER_TENANT_ID");
    // Keep the local/Vercel tools for the existing Node runtime. The Cloudflare
    // build statically removes this branch so filesystem and Playwright modules
    // are never included in the Worker bundle.
    if (ownerTenantId && import.meta.env?.MODE !== "cloudflare") {
      try {
        const localMcp = await import("../../../server/agents/mcp/registry.ts");
        const runtime = localMcp.createLocalMcpToolRuntime(ownerTenantId);
        for (const agentId of Object.keys(localMcp.agentRegistry)) {
          ownerToolNames.push(...runtime.listTools({ tenantId: ownerTenantId, agentId, runId: "admin-status" }).map((tool) => tool.name));
        }
      } catch { ownerToolNames = []; }
    }
    const [hostedResearchGrant, hostedMemoryGrants] = await Promise.all([
      getHostedResearchGrant(sql, user.id),
      getHostedMemoryGrants(sql, user.id),
    ]);
    const inference = getVelmBotInferenceStatus();
    return Response.json({
      summary: counts[0] || { users: 0, conversations: 0, messages: 0, runs_24h: 0 },
      users: users.map((row) => ({
        id: row.id, name: row.name, email: row.email, emailVerified: Boolean(row.emailVerified),
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      })),
      conversations: conversations.map((row) => ({
        id: row.id, title: row.title, surface: row.surface, userEmail: row.user_email,
        messageCount: Number(row.message_count), updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      })),
      activity: activity.map((row) => ({
        id: row.id, email: row.email, surface: row.surface, status: row.status,
        routeMode: row.route_mode, selectedAgents: row.selected_agents,
        modelCalls: Number(row.model_calls), model: row.model_provider,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        error: row.error,
      })),
      usage: usage.map((row) => ({ surface: row.surface, requestsToday: Number(row.requests) })),
      memoryProposals: proposals,
      system: {
        database: "connected",
        authentication: {
          productionBrokerConfigured: Boolean(env("GROK_AUTH_CLIENT_ID") && env("GROK_AUTH_CLIENT_SECRET")),
          stableSessionSecretConfigured: Boolean(env("BETTER_AUTH_SECRET")),
          canonicalUrlConfigured: env("BETTER_AUTH_URL") === "https://axon.velmmotions.me",
          ownerAllowlistConfigured: ownerEmails().size > 0,
        },
        inference,
        ownerTenantConfigured: Boolean(ownerTenantId),
        ownerToolCount: new Set(ownerToolNames).size,
        ownerTools: [...new Set(ownerToolNames)].sort(),
        hostedResearchGrant,
        hostedMemoryGrants,
        hostedAgentOptions: listHostedAgentOptions(),
      },
      owner: { id: user.id, email: user.email },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return accessErrorResponse(error);
  }
}


export async function updateAdminResearchGrant(request: Request): Promise<Response> {
  try {
    const user = await requireVelmBotUser(request, "owner");
    const raw = await request.text();
    if (raw.length > 8_000) return Response.json({ error: "Request is too large." }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(raw) as unknown; }
    catch { return Response.json({ error: "Invalid JSON." }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ error: "Invalid grant payload." }, { status: 400 });
    }
    const input = body as Record<string, unknown>;
    const sql = await getSql();
    if (input.kind === "memory") {
      if (!Array.isArray(input.grants)) {
        return Response.json({ error: "A memory grant list is required." }, { status: 400 });
      }
      const memoryGrants = await saveHostedMemoryGrants(sql, user.id, input.grants);
      return Response.json({ memoryGrants }, {
        headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      });
    }
    if (input.kind !== "research" || typeof input.enabled !== "boolean" || !Array.isArray(input.hosts)) {
      return Response.json({ error: "Provide a supported grant kind and its explicit permission values." }, { status: 400 });
    }
    const grant = await saveHostedResearchGrant(sql, user.id, input.hosts, input.enabled);
    return Response.json({ grant }, {
      headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    return accessErrorResponse(error);
  }
}
