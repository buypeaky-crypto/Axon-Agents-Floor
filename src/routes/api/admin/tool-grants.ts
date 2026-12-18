import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import { CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireVelmBotUser } from "@/lib/server/velmbot.server";
import {
  getHostedResearchGrant,
  saveHostedResearchGrant,
} from "@/lib/server/mcp-grants.server";

export const Route = createFileRoute("/api/admin/tool-grants")({
  server: {
    handlers: {
      GET: ({ request }) => handleGet(request),
      PUT: ({ request }) => handlePut(request),
    },
  },
});

async function handleGet(request: Request): Promise<Response> {
  try {
    const user = await requireVelmBotUser(request, "owner");
    const grant = await getHostedResearchGrant(await getSql(), user.id);
    return Response.json({ grant }, {
      headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    return accessError(error);
  }
}

async function handlePut(request: Request): Promise<Response> {
  try {
    const user = await requireVelmBotUser(request, "owner");
    const raw = await request.text();
    if (raw.length > 4_000) return Response.json({ error: "Request is too large." }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(raw) as unknown; }
    catch { return Response.json({ error: "Invalid JSON." }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ error: "Invalid grant payload." }, { status: 400 });
    }
    const input = body as Record<string, unknown>;
    if (typeof input.enabled !== "boolean" || !Array.isArray(input.hosts)) {
      return Response.json({ error: "A boolean enabled flag and hostname array are required." }, { status: 400 });
    }
    const grant = await saveHostedResearchGrant(await getSql(), user.id, input.hosts, input.enabled);
    return Response.json({ grant }, {
      headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    return accessError(error);
  }
}

function accessError(error: unknown): Response {
  const message = error instanceof Error ? error.message : "Owner tool grants are unavailable.";
  if (message === "Sign in to continue.") return Response.json({ error: message }, { status: 401 });
  if (message === "This account is not authorized for the owner workspace.") return Response.json({ error: message }, { status: 403 });
  if (message.startsWith("Owner access is not configured.")) return Response.json({ error: message }, { status: 503 });
  if (error instanceof CrossSiteRequestError) return Response.json({ error: "Forbidden." }, { status: 403 });
  return Response.json({ error: message.slice(0, 240) }, { status: 400 });
}
