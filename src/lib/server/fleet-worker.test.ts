import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { loadFleet } from "./fleet.server.ts";
import {
  acceptFleetObjective,
  claimNextFleetTask,
  controlUserFleet,
  recoverExpiredFleetLeases,
  runFleetTick,
} from "./fleet-worker.server.ts";

async function setup() {
  const db = new PGlite();
  await db.waitReady;
  for (const name of ["0019_fleet.sql", "0020_fleet_lease.sql", "0021_fleet_worker.sql", "0022_fleet_attempt_time.sql"]) {
    await db.exec(readFileSync(new URL("../../../migrations/" + name, import.meta.url), "utf8"));
  }
  const sql = (async <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> => {
    let statement = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) statement += "$" + (i + 1) + (strings[i + 1] ?? "");
    return (await db.query<T>(statement, values)).rows;
  }) as unknown as Sql;
  sql.query = async <T = Record<string, unknown>>(statement: string, params: unknown[] = []): Promise<T[]> =>
    (await db.query<T>(statement, params)).rows;
  return { db, sql };
}

const OBJECTIVE = "Research the pricing page and write the brief";

test("accepting an objective queues work and does not execute it", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  const accepted = await acceptFleetObjective(sql, { userId: "owner-1", surface: "owner", objective: OBJECTIVE });
  assert.equal(accepted.created, true);
  assert.equal(accepted.workflow.tasks.some((task) => task.state === "running"), false);
  assert.equal(accepted.workflow.tasks.some((task) => task.state === "completed"), false);
  const replay = await acceptFleetObjective(sql, { userId: "owner-1", surface: "owner", objective: OBJECTIVE });
  assert.equal(replay.created, false);
  assert.equal(replay.workflow.id, accepted.workflow.id);
  const counts = await sql.query<{ workflows: number }>("select count(*)::int as workflows from fleet_workflows");
  assert.equal(Number(counts[0]?.workflows), 1);
});

test("separate worker invocations advance dependencies and do not repeat completed work", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  await acceptFleetObjective(sql, { userId: "owner-1", surface: "owner", objective: OBJECTIVE });
  const calls: string[] = [];
  const execute = async (task: { role: string; agentId: string }) => {
    calls.push(task.role + ":" + task.agentId);
    return { ok: true as const, result: "done:" + task.role };
  };
  const first = await runFleetTick(sql, 1_000, execute);
  assert.equal(first.outcome, "completed");
  assert.equal(calls.length, 1);
  let stored = await loadFleet(sql, (await acceptFleetObjective(sql, { userId: "owner-1", surface: "owner", objective: OBJECTIVE })).workflow.idempotencyKey);
  assert.equal(stored?.tasks.find((task) => task.role === "chief")?.state, "completed");
  assert.equal(stored?.tasks.find((task) => task.role === "specialist")?.state, "pending");
  const second = await runFleetTick(sql, 2_000, execute);
  assert.equal(second.outcome, "completed");
  assert.equal(calls[1]?.startsWith("pm:"), true);
  let guard = 0;
  while (guard < 8) {
    const step = await runFleetTick(sql, 3_000 + guard, execute);
    if (step.outcome === "idle") break;
    guard += 1;
  }
  stored = await loadFleet(sql, stored!.idempotencyKey);
  assert.equal(stored?.state, "completed");
  assert.ok(stored?.tasks.every((task) => task.state === "completed" && task.result));
  const completedCalls = calls.length;
  const extra = await runFleetTick(sql, 9_000, execute);
  assert.equal(extra.outcome, "idle");
  assert.equal(calls.length, completedCalls);
});

test("a crashed lease is recovered once and a completed task is not run again", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  const accepted = await acceptFleetObjective(sql, { userId: "owner-1", surface: "owner", objective: OBJECTIVE });
  const claimed = await claimNextFleetTask(sql, 1_000);
  assert.equal(claimed?.task.role, "chief");
  assert.equal(claimed?.task.attempts, 1);
  await recoverExpiredFleetLeases(sql, 1_000 + 90_000);
  const recovered = await loadFleet(sql, accepted.workflow.idempotencyKey);
  assert.equal(recovered?.tasks.find((task) => task.role === "chief")?.state, "queued");
  const calls: string[] = [];
  await runFleetTick(sql, 1_000 + 90_000, async (task) => {
    calls.push(task.id);
    return { ok: true, result: "recovered" };
  });
  const stored = await loadFleet(sql, accepted.workflow.idempotencyKey);
  const chief = stored?.tasks.find((task) => task.role === "chief");
  assert.equal(chief?.state, "completed");
  assert.equal(chief?.result, "recovered");
  assert.equal(calls.length, 1);
  const rows = await sql.query<{ count: number }>(
    "select count(*)::int as count from fleet_tasks where workflow_id=$1::text and role='chief'",
    [accepted.workflow.id],
  );
  assert.equal(Number(rows[0]?.count), 1);
});

test("exhausted retries fail the task and do not start dependent work", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  const accepted = await acceptFleetObjective(sql, { userId: "owner-1", surface: "owner", objective: OBJECTIVE });
  let now = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const step = await runFleetTick(sql, now, async () => ({ ok: false, error: "model unavailable", quota: false }));
    assert.equal(step.outcome, attempt === 2 ? "failed" : "retry");
    now += 20 * 60_000;
  }
  const stored = await loadFleet(sql, accepted.workflow.idempotencyKey);
  assert.equal(stored?.tasks.find((task) => task.role === "chief")?.state, "failed");
  assert.equal(stored?.tasks.find((task) => task.role === "specialist")?.attempts, 0);
  assert.equal(stored?.state, "failed");
  const again = await runFleetTick(sql, now, async () => ({ ok: true, result: "should-not-run" }));
  assert.equal(again.outcome, "idle");
});

test("free-provider quota pauses work without another model call", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  const accepted = await acceptFleetObjective(sql, { userId: "owner-1", surface: "owner", objective: OBJECTIVE });
  let calls = 0;
  const paused = await runFleetTick(sql, 1_000, async () => {
    calls += 1;
    return { ok: false, error: "HTTP 429 rate limit", quota: true };
  });
  assert.equal(paused.outcome, "paused");
  const held = await runFleetTick(sql, 2_000, async () => {
    calls += 1;
    return { ok: true, result: "paid-fallback" };
  });
  assert.equal(held.outcome, "idle");
  assert.equal(calls, 1);
  const stored = await loadFleet(sql, accepted.workflow.idempotencyKey);
  assert.equal(stored?.state, "blocked");
  assert.match(stored?.pausedReason || "", /No paid model/);
  const resumed = await runFleetTick(sql, 1_000 + 60 * 60 * 1000, async () => ({ ok: true, result: "after-quota" }));
  assert.equal(resumed.outcome, "completed");
  assert.equal(calls, 1);
});

test("one user cannot cancel another user's workforce", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  const owner = await acceptFleetObjective(sql, { userId: "owner-1", surface: "owner", objective: OBJECTIVE });
  const other = await acceptFleetObjective(sql, { userId: "owner-2", surface: "owner", objective: OBJECTIVE });
  await controlUserFleet(sql, "owner-1", "owner", "cancel");
  const first = await loadFleet(sql, owner.workflow.idempotencyKey);
  const second = await loadFleet(sql, other.workflow.idempotencyKey);
  assert.equal(first?.state, "cancelled");
  assert.equal(second?.state, "queued");
  await controlUserFleet(sql, "owner-2", "owner", "pause");
  const paused = await loadFleet(sql, other.workflow.idempotencyKey);
  assert.equal(paused?.state, "blocked");
  await controlUserFleet(sql, "owner-2", "owner", "resume");
  const resumed = await loadFleet(sql, other.workflow.idempotencyKey);
  assert.equal(resumed?.state, "queued");
});


test("concurrent worker claims across workflows honor the single live lease", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());

  await acceptFleetObjective(sql, {
    userId: "owner-1",
    surface: "owner",
    objective: "Research the pricing page and write the brief",
  });
  await acceptFleetObjective(sql, {
    userId: "owner-2",
    surface: "owner",
    objective: "Research competitors and write a market comparison",
  });

  const claims = await Promise.all([
    claimNextFleetTask(sql, 1_000),
    claimNextFleetTask(sql, 1_000),
  ]);

  assert.equal(claims.filter(Boolean).length, 1);
  const running = await sql.query<{ count: number }>(
    "select count(*)::int as count from fleet_tasks where state='running' and lease_until > $1::timestamptz",
    [new Date(1_000).toISOString()],
  );
  assert.equal(Number(running[0]?.count), 1);
});
