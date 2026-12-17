import { createFileRoute } from "@tanstack/react-router";
import { auth } from "@/lib/auth/server";
import { CrossSiteRequestError, assertSameSiteRequest } from "@/lib/auth/isolation.server";
import { getSql } from "@/lib/db";
import {
  decideMarketplaceMemoryProposal,
  listMarketplaceMemoryProposals,
  processPendingMarketplaceMemoryEvents,
} from "@/lib/server/market-memory.server";

export const Route = createFileRoute("/api/memory/proposals")({
  server: {
    handlers: {
      GET: ({ request }) => handleGet(request),
      POST: ({ request }) => handlePost(request),
    },
  },
});

async function requireOwner(request: Request): Promise<string> {
  assertSameSiteRequest();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user?.id) throw new Error("Unauthorized");
  return session.user.id;
}

async function handleGet(request: Request): Promise<Response> {
  try {
    const tenantId = await requireOwner(request);
    const sql = await getSql();
    await processPendingMarketplaceMemoryEvents(sql, tenantId);
    const proposals = await listMarketplaceMemoryProposals(sql, tenantId);
    return Response.json({ proposals }, {
      headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    if (error instanceof CrossSiteRequestError) {
      return Response.json({ error: "Forbidden." }, { status: 403 });
    }
    const unauthorized = error instanceof Error && error.message === "Unauthorized";
    return Response.json(
      { error: unauthorized ? "Unauthorized." : "Memory proposals are unavailable." },
      { status: unauthorized ? 401 : 500 },
    );
  }
}

async function handlePost(request: Request): Promise<Response> {
  try {
    const tenantId = await requireOwner(request);
    const raw = await request.text();
    if (raw.length > 1500) return Response.json({ error: "Request is too large." }, { status: 413 });
    let body: unknown;
    try { body = JSON.parse(raw) as unknown; }
    catch { return Response.json({ error: "Invalid JSON." }, { status: 400 }); }

    const input = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const proposalId = typeof input.proposalId === "string" ? input.proposalId : "";
    const decision = input.decision;
    const confirmation = typeof input.confirmation === "string" ? input.confirmation : "";
    if (!/^[a-f0-9]{32}$/.test(proposalId)) {
      return Response.json({ error: "Invalid proposal ID." }, { status: 400 });
    }
    if (decision !== "approve" && decision !== "reject") {
      return Response.json({ error: "Decision must be approve or reject." }, { status: 400 });
    }
    const result = await decideMarketplaceMemoryProposal(await getSql(), {
      tenantId, proposalId, decision, confirmation, approvedBy: tenantId,
    });
    return Response.json({ result }, {
      headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    if (error instanceof CrossSiteRequestError) {
      return Response.json({ error: "Forbidden." }, { status: 403 });
    }
    const unauthorized = error instanceof Error && error.message === "Unauthorized";
    return Response.json(
      { error: unauthorized ? "Unauthorized." : error instanceof Error ? error.message : "Memory decision failed." },
      { status: unauthorized ? 401 : 400 },
    );
  }
}
