import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import { GuardError, guardRequest, recordAuthFailure } from "@/lib/server/guard.server";
import { runFleetTick } from "@/lib/server/fleet-worker.server";
import { executeFleetTask } from "../../../../server/agents/fleet-execute.ts";
import { fleetEvidenceLedger } from "../../../../server/agents/fleet-machine.ts";
import { isFleetWorkerAuthorized } from "../../../../server/agents/fleet-control.ts";
import { FLEET_SCHEDULE_EXPRESSION } from "../../../../server/agents/fleet-schedule.ts";
import { readRuntimeEnv, runtimeProcessEnv } from "../../../../server/agents/runtime-env.ts";

export const maxDuration = 60;

export const Route = createFileRoute("/api/fleet/tick")({
  server: {
    handlers: {
      GET: ({ request }) => handleTick(request),
      POST: ({ request }) => handleTick(request),
    },
  },
});

async function handleTick(request: Request): Promise<Response> {
  try {
    await guardRequest(request, "fleet");
    const env = runtimeProcessEnv();
    const expected = readRuntimeEnv("CRON_SECRET", env) || readRuntimeEnv("SCOUT_SECRET", env) || "";
    if (!expected) {
      return Response.json({ error: "Fleet worker secret is not configured.", continuous: false }, { status: 503 });
    }
    if (!isFleetWorkerAuthorized(request, expected)) {
      await recordAuthFailure(request, "fleet");
      return Response.json({ error: "Unauthorized.", continuous: false }, { status: 401 });
    }
    const sql = await getSql();
    const result = await runFleetTick(sql, Date.now(), (task, workflow) => executeFleetTask({
      userId: workflow.userId,
      taskId: task.id,
      agentId: task.agentId,
      role: task.role,
      instructions: task.instructions,
      objective: workflow.objective,
      surface: workflow.surface,
      prior: workflow.tasks
        .filter((item) => item.state === "completed" && item.result && item.id !== task.id)
        .map((item) => ({ role: item.role, agentId: item.agentId, result: item.result || "" })),
      ledger: fleetEvidenceLedger(workflow, task.id),
    }, sql));
    return Response.json({
      ok: true,
      ...result,
      schedule: FLEET_SCHEDULE_EXPRESSION,
      jitterMinutes: 15,
    });
  } catch (error) {
    if (error instanceof GuardError) return Response.json({ error: error.message }, { status: error.status });
    return Response.json({ error: "Fleet worker failed.", continuous: false }, { status: 500 });
  }
}
