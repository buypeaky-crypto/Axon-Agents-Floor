import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { createFleet, recoverWorkflow } from "../../../server/agents/fleet-machine.ts";
import { loadFleet, persistFleet, recordFleetResult } from "./fleet.server.ts";

async function setup() {
  const db = new PGlite();
  await db.waitReady;
  await db.exec(readFileSync(new URL("../../../migrations/0019_fleet.sql", import.meta.url), "utf8"));
  await db.exec(readFileSync(new URL("../../../migrations/0020_fleet_lease.sql", import.meta.url), "utf8"));
  await db.exec(readFileSync(new URL("../../../migrations/0022_fleet_attempt_time.sql", import.meta.url), "utf8"));
  const sql = (async <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> => {
    let statement = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) statement += "$" + (i + 1) + (strings[i + 1] ?? "");
    return (await db.query<T>(statement, values)).rows;
  }) as unknown as Sql;
  sql.query = async <T = Record<string, unknown>>(statement: string, params: unknown[] = []): Promise<T[]> =>
    (await db.query<T>(statement, params)).rows;
  return { db, sql };
}

test("a completed orchestrator run is stored on the same fleet rows", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  const fleet = createFleet({
    id: "wf-persist",
    userId: "owner-1",
    surface: "owner",
    objective: "Research the pricing page and write the brief",
    now: 1_000,
  });
  const leased = await persistFleet(sql, fleet);
  const specialists = leased.tasks.filter((task) => task.role === "specialist");
  const recorded = await recordFleetResult(sql, leased, {
    leadership: [
      { agentId: "velmbot", status: "completed", contribution: "framed" },
      { agentId: "project-manager", status: "completed", contribution: "planned" },
      { agentId: "velmbot", status: "completed", contribution: "reported" },
    ],
    specialists: specialists.map((task) => ({
      agentId: task.agentId,
      status: "completed" as const,
      contribution: "evidence:" + task.agentId,
    })),
  }, 2_000);

  assert.equal(recorded.state, "completed");
  const loaded = await loadFleet(sql, fleet.idempotencyKey);
  assert.ok(loaded);
  assert.equal(loaded.state, "completed");
  assert.equal(loaded.tasks.find((task) => task.role === "chief")?.result, "framed");
  assert.equal(loaded.tasks.find((task) => task.role === "pm")?.result, "planned");
  assert.equal(loaded.tasks.find((task) => task.role === "report")?.result, "reported");
  assert.ok(loaded.tasks.some((task) => task.role === "specialist" && task.result?.startsWith("evidence:")));

  const replay = createFleet({
    id: "wf-other",
    userId: "owner-1",
    surface: "owner",
    objective: "Research the pricing page and write the brief",
    now: 3_000,
  });
  await persistFleet(sql, { ...replay, state: recorded.state, pausedReason: null, tasks: recorded.tasks });
  const counts = await sql.query<{ workflows: number; tasks: number }>(
    "select (select count(*)::int from fleet_workflows) as workflows, (select count(*)::int from fleet_tasks) as tasks",
  );
  assert.equal(Number(counts[0]?.workflows), 1);
  assert.equal(Number(counts[0]?.tasks), loaded.tasks.length);
});

test("a stored lease stops retrying after the maximum attempts", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  const fleet = createFleet({
    id: "wf-lease",
    userId: "owner-1",
    surface: "owner",
    objective: "status",
    now: 0,
  });
  const running = {
    ...fleet,
    state: "running" as const,
    tasks: fleet.tasks.map((task, index) => index === 0
      ? { ...task, state: "running" as const, attempts: task.maxAttempts, leaseUntil: 1_000 }
      : task),
  };
  await persistFleet(sql, running);
  const loaded = await loadFleet(sql, fleet.idempotencyKey);
  assert.ok(loaded);
  assert.equal(loaded.tasks[0]?.leaseUntil, 1_000);
  const recovered = recoverWorkflow(loaded, 120_000);
  assert.equal(recovered.tasks[0]?.state, "failed");
  assert.match(recovered.tasks[0]?.error || "", /maximum attempts/i);
  await persistFleet(sql, recovered);
  const again = await loadFleet(sql, fleet.idempotencyKey);
  assert.equal(again?.tasks[0]?.state, "failed");
  assert.equal(again?.tasks[0]?.leaseUntil, null);
});
