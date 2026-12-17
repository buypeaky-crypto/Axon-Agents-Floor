import { createFileRoute } from "@tanstack/react-router";
import { randomUUID } from "node:crypto";
import { getSql } from "@/lib/db";
import { GuardError, guardRequest, recordAuthFailure } from "@/lib/server/guard.server";
import { runScout } from "@/lib/server/scout.server";
import {
  claimScoutWakeup, completeScoutWakeup, failScoutWakeup, isScoutWorkerAuthorized,
} from "@/lib/server/scout-queue.server";

export const Route = createFileRoute("/api/scout/worker")({
  server: { handlers: { POST: ({ request }) => handleWorker(request) } },
});

/** A separate request leases one DB job and runs at most one scout cycle. */
async function handleWorker(request: Request): Promise<Response> {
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
    const sql = await getSql();
    const workerId = randomUUID();
    const job = await claimScoutWakeup(sql, workerId);
    if (!job) return Response.json({ ok: true, idle: true });
    try {
      const result = await runScout(sql);
      await completeScoutWakeup(sql, job.id, workerId);
      return Response.json({ ok: true, jobId: job.id, result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await failScoutWakeup(sql, job.id, workerId, message);
      return Response.json({ error: "Scout worker failed.", jobId: job.id }, { status: 500 });
    }
  } catch (error) {
    if (error instanceof GuardError) return Response.json({ error: error.message }, { status: error.status });
    return Response.json({ error: "Scout worker could not claim work." }, { status: 500 });
  }
}
