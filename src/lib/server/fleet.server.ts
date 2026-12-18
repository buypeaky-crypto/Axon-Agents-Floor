import { randomUUID } from "node:crypto";
import { getSql } from "@/lib/db";
import { createFleet, type FleetState, type FleetWorkflow } from "../../../server/agents/fleet-machine.ts";

export async function saveFleet(workflow: FleetWorkflow): Promise<string> {
  const sql = await getSql();
  const existing = await sql.query<{ id: string }>(
    "select id from fleet_workflows where idempotency_key=$1::text limit 1",
    [workflow.idempotencyKey],
  );
  if (existing[0]) return existing[0].id;
  await sql.query(
    "insert into fleet_workflows (id,user_id,surface,objective,idempotency_key,state,paused_reason) values ($1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text)",
    [workflow.id, workflow.userId, workflow.surface, workflow.objective, workflow.idempotencyKey, workflow.state, workflow.pausedReason],
  );
  for (const task of workflow.tasks) {
    await sql.query(
      [
        "insert into fleet_tasks",
        "(id,workflow_id,agent_id,role,title,instructions,state,depends_on,attempts,max_attempts,result,error,idempotency_key)",
        "values ($1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::int,$10::int,$11::text,$12::text,$13::text)",
      ].join(" "),
      [
        task.id, workflow.id, task.agentId, task.role, task.title, task.instructions, task.state,
        JSON.stringify(task.dependsOn), task.attempts, task.maxAttempts, task.result, task.error, task.idempotencyKey,
      ],
    );
  }
  return workflow.id;
}

export function fleetFromObjective(input: {
  userId: string;
  surface: "owner" | "customer";
  objective: string;
  state?: FleetState;
  pausedReason?: string | null;
}): FleetWorkflow {
  const fleet = createFleet({
    id: randomUUID(),
    userId: input.userId,
    surface: input.surface,
    objective: input.objective,
    now: Date.now(),
  });
  if (input.state) fleet.state = input.state;
  if (input.pausedReason) fleet.pausedReason = input.pausedReason;
  return fleet;
}

export async function fleetSummary(): Promise<{
  workflows: { id: string; state: string; objective: string; pausedReason: string | null }[];
  tasks: { id: string; agentId: string; role: string; state: string; title: string; error: string | null }[];
}> {
  const sql = await getSql();
  const workflows = await sql.query<{ id: string; state: string; objective: string; paused_reason: string | null }>(
    "select id,state,objective,paused_reason from fleet_workflows order by updated_at desc limit 20",
  );
  const tasks = await sql.query<{ id: string; agent_id: string; role: string; state: string; title: string; error: string | null }>(
    "select id,agent_id,role,state,title,error from fleet_tasks order by id desc limit 40",
  );
  return {
    workflows: workflows.map((row) => ({
      id: row.id,
      state: row.state,
      objective: row.objective,
      pausedReason: row.paused_reason,
    })),
    tasks: tasks.map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      role: row.role,
      state: row.state,
      title: row.title,
      error: row.error,
    })),
  };
}
