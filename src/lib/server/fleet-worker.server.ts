import { randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import { fleetFromObjective, loadFleet, persistFleet } from "./fleet.server.ts";
import { type FleetTask, type FleetWorkflow } from "../../../server/agents/fleet-machine.ts";
import {
  FLEET_ACTIVE_WORKFLOW_CAP,
  FLEET_LEASE_MS,
  FLEET_QUOTA_PAUSE_MS,
  FLEET_TASKS_PER_TICK,
} from "../../../server/agents/fleet-schedule.ts";
import { formatFleetReply, reportReadiness, selectRunnableTask, type FleetIntent } from "../../../server/agents/fleet-control.ts";

export class FleetCapacityError extends Error {
  constructor() {
    super(`At most ${FLEET_ACTIVE_WORKFLOW_CAP} open workforce objectives are allowed.`);
  }
}

export type FleetExecutor = (task: FleetTask, workflow: FleetWorkflow) => Promise<
  { ok: true; result: string } | { ok: false; error: string; quota: boolean }
>;

export type FleetTickResult = {
  outcome: "idle" | "busy" | "completed" | "retry" | "failed" | "paused";
  taskId: string | null;
  workflowId: string | null;
  continuous: false;
};

type WorkerRun = { startedAt: number | null; outcome: string };

function iso(value: number): string {
  return new Date(value).toISOString();
}

export async function findUserFleet(
  sql: Sql,
  userId: string,
  surface: "owner" | "customer",
  objective: string,
): Promise<FleetWorkflow | null> {
  const draft = fleetFromObjective({ userId, surface, objective });
  const existing = await loadFleet(sql, draft.idempotencyKey);
  if (!existing || existing.userId !== userId || existing.surface !== surface) return null;
  return existing;
}

async function countOpenWorkflows(sql: Sql, userId: string, surface: string): Promise<number> {
  const rows = await sql.query<{ count: number }>(
    "select count(*)::int as count from fleet_workflows where user_id=$1::text and surface=$2::text and state in ('queued','running','pending','blocked')",
    [userId, surface],
  );
  return Number(rows[0]?.count ?? 0);
}

export async function acceptFleetObjective(
  sql: Sql,
  input: { userId: string; surface: "owner" | "customer"; objective: string },
): Promise<{ workflow: FleetWorkflow; created: boolean }> {
  const existing = await findUserFleet(sql, input.userId, input.surface, input.objective);
  if (existing) return { workflow: existing, created: false };
  if (await countOpenWorkflows(sql, input.userId, input.surface) >= FLEET_ACTIVE_WORKFLOW_CAP) {
    throw new FleetCapacityError();
  }
  const stored = await persistFleet(sql, fleetFromObjective(input));
  return { workflow: stored, created: true };
}

export async function controlUserFleet(
  sql: Sql,
  userId: string,
  surface: "owner" | "customer",
  action: Exclude<FleetIntent, "status" | "work">,
): Promise<void> {
  if (action === "cancel") {
    await sql.query(
      "update fleet_tasks set state='cancelled', lease_until=null where workflow_id in (select id from fleet_workflows where user_id=$1::text and surface=$2::text and state in ('queued','running','pending','blocked')) and state in ('queued','pending','running','blocked')",
      [userId, surface],
    );
    await sql.query(
      "update fleet_workflows set state='cancelled', paused_reason='Cancelled by the user.', paused_until=null, updated_at=now() where user_id=$1::text and surface=$2::text and state in ('queued','running','pending','blocked')",
      [userId, surface],
    );
    return;
  }
  if (action === "pause") {
    await sql.query(
      "update fleet_tasks set state='queued', lease_until=null where workflow_id in (select id from fleet_workflows where user_id=$1::text and surface=$2::text and state in ('queued','running','pending')) and state='running'",
      [userId, surface],
    );
    await sql.query(
      "update fleet_workflows set state='blocked', paused_reason='Paused by the user.', paused_until=null, updated_at=now() where user_id=$1::text and surface=$2::text and state in ('queued','running','pending')",
      [userId, surface],
    );
    return;
  }
  await sql.query(
    "update fleet_workflows set state='queued', paused_reason=null, paused_until=null, updated_at=now() where user_id=$1::text and surface=$2::text and state='blocked'",
    [userId, surface],
  );
}

async function recentWorkflows(sql: Sql, userId: string, surface: string): Promise<FleetWorkflow[]> {
  const rows = await sql.query<{ idempotency_key: string }>(
    "select idempotency_key from fleet_workflows where user_id=$1::text and surface=$2::text order by updated_at desc limit 3",
    [userId, surface],
  );
  const workflows: FleetWorkflow[] = [];
  for (const row of rows) {
    const workflow = await loadFleet(sql, row.idempotency_key);
    if (workflow && workflow.userId === userId) workflows.push(workflow);
  }
  return workflows;
}

async function latestWorkerRun(sql: Sql, outcome: string | null): Promise<WorkerRun | null> {
  const rows = await sql.query<{ started_at: string | Date; outcome: string }>(
    outcome
      ? "select started_at, outcome from fleet_worker_runs where outcome=$1::text order by started_at desc limit 1"
      : "select started_at, outcome from fleet_worker_runs order by started_at desc limit 1",
    outcome ? [outcome] : [],
  );
  const row = rows[0];
  if (!row) return null;
  const startedAt = row.started_at instanceof Date ? row.started_at.getTime() : Date.parse(row.started_at);
  return { startedAt: Number.isFinite(startedAt) ? startedAt : null, outcome: row.outcome };
}

export async function fleetReplyForUser(
  sql: Sql,
  userId: string,
  surface: "owner" | "customer",
  intent: "accepted" | "status" | "pause" | "resume" | "cancel",
  now: number,
  created?: boolean,
): Promise<string> {
  return formatFleetReply({
    intent,
    workflows: await recentWorkflows(sql, userId, surface),
    now,
    lastAttempt: await latestWorkerRun(sql, null),
    lastSuccess: await latestWorkerRun(sql, "completed"),
    created,
  });
}

async function recordRun(sql: Sql, now: number, outcome: string, taskId: string | null, note: string): Promise<void> {
  await sql.query(
    "insert into fleet_worker_runs (id, started_at, finished_at, outcome, task_id, note) values ($1::text,$2::timestamptz,$2::timestamptz,$3::text,$4::text,$5::text)",
    [randomUUID(), iso(now), outcome, taskId, note.slice(0, 240)],
  );
}

export async function recoverExpiredFleetLeases(sql: Sql, now: number): Promise<void> {
  await sql.query(
    [
      "update fleet_tasks set",
      "state = case when attempts >= max_attempts then 'failed' else 'queued' end,",
      "lease_until = null,",
      "error = case when attempts >= max_attempts",
      "then 'Lease expired after the maximum attempts. The task was not retried.'",
      "else 'Lease expired. The task returns to the queue.' end",
      "where state = 'running' and lease_until is not null and lease_until <= $1::timestamptz",
    ].join(" "),
    [iso(now)],
  );
}

async function liveLeaseExists(sql: Sql, now: number): Promise<boolean> {
  const rows = await sql.query<{ id: string }>(
    "select id from fleet_tasks where state='running' and lease_until > $1::timestamptz limit 1",
    [iso(now)],
  );
  return Boolean(rows[0]);
}

async function resumeExpiredQuotaPauses(sql: Sql, now: number): Promise<void> {
  await sql.query(
    "update fleet_workflows set state='queued', paused_reason=null, paused_until=null, updated_at=now() where state='blocked' and paused_until is not null and paused_until <= $1::timestamptz",
    [iso(now)],
  );
}

export async function claimNextFleetTask(sql: Sql, now: number): Promise<{ workflow: FleetWorkflow; task: FleetTask } | null> {
  if (await liveLeaseExists(sql, now)) return null;
  const rows = await sql.query<{ idempotency_key: string }>(
    "select idempotency_key from fleet_workflows where state in ('queued','running','pending') order by updated_at asc limit 20",
  );
  for (const row of rows) {
    const workflow = await loadFleet(sql, row.idempotency_key);
    if (!workflow) continue;
    const ready = selectRunnableTask(workflow, now);
    if (!ready) continue;
    const until = iso(now + FLEET_LEASE_MS);
    const claimed = await sql.query<{ id: string }>(
      [
        "update fleet_tasks set state='running', attempts=attempts+1, lease_until=$2::timestamptz, last_attempt_at=$3::timestamptz, error=null",
        "where id=$1::text and workflow_id=$4::text and state in ('queued','pending')",
        "and attempts < max_attempts and (lease_until is null or lease_until <= $3::timestamptz)",
        "returning id",
      ].join(" "),
      [ready.id, until, iso(now), workflow.id],
    );
    if (!claimed[0]) {
      // Another invocation may have won the conditional claim after our
      // initial lease check. Do not claim a different workflow while that
      // winner holds the global worker lease.
      if (await liveLeaseExists(sql, now)) return null;
      continue;
    }
    await sql.query(
      "update fleet_workflows set state='running', updated_at=now() where id=$1::text and state in ('queued','running','pending')",
      [workflow.id],
    );
    const stored = await loadFleet(sql, workflow.idempotencyKey);
    const task = stored?.tasks.find((item) => item.id === ready.id);
    if (!stored || !task) continue;
    return { workflow: stored, task };
  }
  return null;
}

async function refreshWorkflow(sql: Sql, workflowId: string, now: number): Promise<void> {
  const current = await sql.query<{ state: string; idempotency_key: string }>(
    "select state, idempotency_key from fleet_workflows where id=$1::text limit 1",
    [workflowId],
  );
  const state = current[0]?.state;
  if (!state || state === "cancelled" || state === "blocked") return;
  const workflow = await loadFleet(sql, current[0].idempotency_key);
  if (!workflow) return;
  const live = workflow.tasks.some((task) => task.state === "running" && task.leaseUntil !== null && task.leaseUntil > now);
  const retryScheduled = workflow.tasks.some((task) => (
    (task.state === "queued" || task.state === "pending")
    && task.attempts > 0
    && task.attempts < task.maxAttempts
    && task.leaseUntil !== null
    && task.leaseUntil > now
  ));
  const allDone = workflow.tasks.length > 0 && workflow.tasks.every((task) => task.state === "completed" && Boolean((task.result || "").trim()));
  let next = "queued";
  if (allDone) next = "completed";
  else if (live) next = "running";
  else if (!retryScheduled && workflow.tasks.some((task) => task.state === "failed") && !selectRunnableTask(workflow, now)) next = "failed";
  await sql.query(
    "update fleet_workflows set state=$2::text, paused_reason=case when $2::text='completed' then null else paused_reason end, updated_at=now() where id=$1::text and state not in ('cancelled','blocked')",
    [workflowId, next],
  );
}

async function finishClaim(
  sql: Sql,
  workflowId: string,
  taskId: string,
  now: number,
  outcome: { ok: true; result: string } | { ok: false; error: string; quota: boolean },
  attempts: number,
  maxAttempts: number,
): Promise<FleetTickResult["outcome"]> {
  if (outcome.ok) {
    const updated = await sql.query<{ id: string }>(
      "update fleet_tasks set state='completed', result=$2::text, error=null, lease_until=null where id=$1::text and state='running' returning id",
      [taskId, outcome.result.slice(0, 4_000)],
    );
    if (!updated[0]) return "idle";
    await refreshWorkflow(sql, workflowId, now);
    return "completed";
  }
  if (outcome.quota) {
    await sql.query(
      "update fleet_tasks set state='queued', attempts=greatest(attempts-1,0), lease_until=null, error=$2::text where id=$1::text and state='running'",
      [taskId, outcome.error.slice(0, 240)],
    );
    await sql.query(
      "update fleet_workflows set state='blocked', paused_reason=$2::text, paused_until=$3::timestamptz, updated_at=now() where id=$1::text and state <> 'cancelled'",
      [workflowId, "Free-model quota is exhausted. Work is paused. No paid model was used.", iso(now + FLEET_QUOTA_PAUSE_MS)],
    );
    return "paused";
  }
  if (attempts >= maxAttempts) {
    await sql.query(
      "update fleet_tasks set state='failed', error=$2::text, lease_until=null where id=$1::text and state='running'",
      [taskId, outcome.error.slice(0, 240)],
    );
    await refreshWorkflow(sql, workflowId, now);
    return "failed";
  }
  const delay = Math.min(15 * 60_000, 1_000 * 2 ** attempts);
  await sql.query(
    "update fleet_tasks set state='queued', error=$2::text, lease_until=$3::timestamptz where id=$1::text and state='running'",
    [taskId, outcome.error.slice(0, 240), iso(now + delay)],
  );
  await refreshWorkflow(sql, workflowId, now);
  return "retry";
}

export async function runFleetTick(
  sql: Sql,
  now: number,
  execute: FleetExecutor,
  maxTasks = FLEET_TASKS_PER_TICK,
): Promise<FleetTickResult> {
  await recoverExpiredFleetLeases(sql, now);
  await resumeExpiredQuotaPauses(sql, now);
  let last: FleetTickResult = { outcome: "idle", taskId: null, workflowId: null, continuous: false };
  const limit = Math.max(1, Math.min(maxTasks, 2));
  for (let index = 0; index < limit; index += 1) {
    const claimed = await claimNextFleetTask(sql, now);
    if (!claimed) {
      if (index === 0) {
        const busy = await liveLeaseExists(sql, now);
        last = { outcome: busy ? "busy" : "idle", taskId: null, workflowId: null, continuous: false };
        await recordRun(sql, now, last.outcome, null, last.outcome);
      }
      break;
    }
    let produced: { ok: true; result: string } | { ok: false; error: string; quota: boolean };
    try {
      produced = await execute(claimed.task, claimed.workflow);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Worker execution failed.";
      produced = { ok: false, error: message.slice(0, 240), quota: false };
    }
    if (produced.ok && !produced.result.trim()) {
      produced = { ok: false, error: "The task returned no result. It was not marked completed.", quota: false };
    }
    if (produced.ok && claimed.task.role === "report" && reportReadiness(claimed.workflow) !== "final") {
      const failed = claimed.workflow.tasks
        .filter((item) => item.role !== "report" && (item.state === "failed" || item.state === "cancelled"))
        .map((item) => item.agentId);
      produced = {
        ok: true,
        result: "PROVISIONAL REPORT:\nNo QA approval is claimed. Failed or unvalidated: "
          + (failed.join(", ") || "see the task record")
          + ".\n"
          + produced.result.trim(),
      };
    }
    const outcome = await finishClaim(
      sql,
      claimed.workflow.id,
      claimed.task.id,
      now,
      produced,
      claimed.task.attempts,
      claimed.task.maxAttempts,
    );
    last = { outcome, taskId: claimed.task.id, workflowId: claimed.workflow.id, continuous: false };
    await recordRun(sql, now, outcome, claimed.task.id, `${claimed.task.role}:${claimed.task.agentId}`);
    if (outcome !== "completed") break;
  }
  return last;
}
