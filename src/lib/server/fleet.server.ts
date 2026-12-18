import { randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import {
  applyOrchestratorResult,
  createFleet,
  leaseOutstanding,
  type FleetState,
  type FleetTask,
  type FleetWorkflow,
  type RecordedRun,
} from "../../../server/agents/fleet-machine.ts";

type TaskRow = {
  id: string;
  workflow_id: string;
  agent_id: string;
  role: FleetTask["role"];
  title: string;
  instructions: string;
  state: FleetState;
  depends_on: string;
  attempts: number;
  max_attempts: number;
  result: string | null;
  error: string | null;
  idempotency_key: string;
  lease_until: string | Date | null;
  last_attempt_at?: string | Date | null;
};

function epoch(value: string | Date | null): number | null {
  if (!value) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function taskFromRow(row: TaskRow): FleetTask {
  let dependsOn: string[] = [];
  try {
    const parsed = JSON.parse(row.depends_on) as unknown;
    if (Array.isArray(parsed)) dependsOn = parsed.filter((item) => typeof item === "string");
  } catch { /* keep the empty list */ }
  return {
    id: row.id,
    workflowId: row.workflow_id,
    agentId: row.agent_id,
    role: row.role,
    title: row.title,
    instructions: row.instructions,
    state: row.state,
    dependsOn,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    leaseUntil: epoch(row.lease_until),
    lastAttemptAt: epoch(row.last_attempt_at ?? null),
    result: row.result,
    error: row.error,
    idempotencyKey: row.idempotency_key,
  };
}

/** Insert or update the workflow and its tasks in one statement. Replays keep the same rows. */
export async function persistFleet(sql: Sql, workflow: FleetWorkflow): Promise<FleetWorkflow> {
  const payload = workflow.tasks.map((task) => ({
    id: task.id,
    agent_id: task.agentId,
    role: task.role,
    title: task.title,
    instructions: task.instructions,
    state: task.state,
    depends_on: JSON.stringify(task.dependsOn),
    attempts: task.attempts,
    max_attempts: task.maxAttempts,
    result: task.result,
    error: task.error,
    idempotency_key: task.idempotencyKey,
    lease_until: task.leaseUntil === null ? null : new Date(task.leaseUntil).toISOString(),
  }));
  const rows = await sql.query<{ id: string }>(
    [
      "with wf as (",
      "insert into fleet_workflows (id,user_id,surface,objective,idempotency_key,state,paused_reason,updated_at)",
      "values ($1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,now())",
      "on conflict (idempotency_key) do update set",
      "state=excluded.state, paused_reason=excluded.paused_reason, updated_at=now()",
      "returning id",
      "), upserted as (",
      "insert into fleet_tasks",
      "(id,workflow_id,agent_id,role,title,instructions,state,depends_on,attempts,max_attempts,result,error,idempotency_key,lease_until)",
      "select t.id, wf.id, t.agent_id, t.role, t.title, t.instructions, t.state, t.depends_on,",
      "t.attempts, t.max_attempts, t.result, t.error, t.idempotency_key, t.lease_until",
      "from wf",
      "cross join jsonb_to_recordset($8::jsonb) as t(",
      "id text, agent_id text, role text, title text, instructions text, state text, depends_on text,",
      "attempts int, max_attempts int, result text, error text, idempotency_key text, lease_until timestamptz",
      ")",
      "on conflict (workflow_id, idempotency_key) do update set",
      "state=excluded.state, attempts=excluded.attempts, max_attempts=excluded.max_attempts,",
      "result=excluded.result, error=excluded.error, lease_until=excluded.lease_until",
      "returning workflow_id",
      ")",
      "select id from wf",
    ].join(" "),
    [
      workflow.id, workflow.userId, workflow.surface, workflow.objective, workflow.idempotencyKey,
      workflow.state, workflow.pausedReason, JSON.stringify(payload),
    ],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error("Fleet workflow was not stored.");
  return {
    ...workflow,
    id,
    tasks: workflow.tasks.map((task) => ({ ...task, workflowId: id })),
  };
}

export async function loadFleet(sql: Sql, idempotencyKey: string): Promise<FleetWorkflow | null> {
  const workflows = await sql.query<{
    id: string;
    user_id: string;
    surface: "owner" | "customer";
    objective: string;
    idempotency_key: string;
    state: FleetState;
    paused_reason: string | null;
  }>(
    "select id,user_id,surface,objective,idempotency_key,state,paused_reason from fleet_workflows where idempotency_key=$1::text limit 1",
    [idempotencyKey],
  );
  const workflow = workflows[0];
  if (!workflow) return null;
  const tasks = await sql.query<TaskRow>(
    [
      "select id,workflow_id,agent_id,role,title,instructions,state,depends_on,attempts,max_attempts,",
      "result,error,idempotency_key,lease_until,last_attempt_at",
      "from fleet_tasks where workflow_id=$1::text",
    ].join(" "),
    [workflow.id],
  );
  return {
    id: workflow.id,
    userId: workflow.user_id,
    surface: workflow.surface,
    objective: workflow.objective,
    idempotencyKey: workflow.idempotency_key,
    state: workflow.state,
    pausedReason: workflow.paused_reason,
    tasks: tasks.map(taskFromRow),
  };
}

export async function saveFleet(workflow: FleetWorkflow): Promise<string> {
  const { getSql } = await import("../db.ts");
  const stored = await persistFleet(await getSql(), workflow);
  return stored.id;
}

export async function leaseAndStoreFleet(sql: Sql, workflow: FleetWorkflow, now: number): Promise<FleetWorkflow> {
  const existing = await loadFleet(sql, workflow.idempotencyKey);
  return persistFleet(sql, leaseOutstanding(existing ?? workflow, now));
}

export async function recordFleetResult(
  sql: Sql,
  workflow: FleetWorkflow,
  runs: { leadership: RecordedRun[]; specialists: RecordedRun[] },
  now: number,
): Promise<FleetWorkflow> {
  return persistFleet(sql, applyOrchestratorResult(workflow, runs, now));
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
  const { getSql } = await import("../db.ts");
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
