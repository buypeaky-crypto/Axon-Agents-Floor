import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import { GuardError, guardRequest, recordAuthFailure } from "@/lib/server/guard.server";
import { enqueueScoutWakeup, isScoutWorkerAuthorized } from "@/lib/server/scout-queue.server";

export const Route = createFileRoute("/api/scout/tick")({
  server: {
    handlers: {
      GET: ({ request }) => handleTick(request),
      POST: ({ request }) => handleTick(request),
    },
  },
});

/** Durable wake-up only: enqueue quickly, never run discovery in this request. */
async function handleTick(request: Request): Promise<Response> {
  try {
    await guardRequest(request, "scout");
    const expected = process.env.SCOUT_SECRET?.trim() ?? "";
    if (!isScoutWorkerAuthorized(request, expected, process.env.NODE_ENV === "production")) {
      if (expected) await recordAuthFailure(request, "scout");
      return Response.json(
        { error: expected ? "Unauthorized." : "Scout secret is not configured." },
        { status: expected ? 401 : 503 },
      );
    }
    const job = await enqueueScoutWakeup(await getSql());
    return Response.json({ ok: true, queued: true, job }, { status: 202 });
  } catch (error) {
    if (error instanceof GuardError) return Response.json({ error: error.message }, { status: error.status });
    return Response.json({ error: "Scout wake-up failed." }, { status: 500 });
  }
}
