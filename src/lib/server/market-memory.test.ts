import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import {
  completeMarketplaceTaskWithMemory,
  decideMarketplaceMemoryProposal,
  listMarketplaceMemoryProposals,
  loadApprovedMarketplaceMemory,
  processPendingMarketplaceMemoryEvents,
} from "./market-memory.server.ts";

async function setup() {
  const db = new PGlite();
  await db.waitReady;
  const migration = readFileSync(new URL("../../../migrations/0016_marketplace_memory.sql", import.meta.url), "utf8");
  await db.exec(migration);
  await db.exec("create table api_tasks (id text primary key,user_id text not null,agent_id text not null,input text not null,output text not null default '',status text not null)");
  const sql = (async <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> => {
    let statement = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) statement += "$" + (i + 1) + (strings[i + 1] ?? "");
    return (await db.query<T>(statement, values)).rows;
  }) as unknown as Sql;
  sql.query = async <T = Record<string, unknown>>(statement: string, params: unknown[] = []): Promise<T[]> =>
    (await db.query<T>(statement, params)).rows;
  return { db, sql };
}

async function insertTask(sql: Sql, id: string, tenantId = "tenant-a") {
  await sql.query(
    "insert into api_tasks (id,user_id,agent_id,input,status) values ($1,$2,'agent-id-1','private prompt','running')",
    [id, tenantId],
  );
}

test("task completion creates durable tenant proposals and recalls only approved agent memory", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  await insertTask(sql, "market-task-0001");
  await completeMarketplaceTaskWithMemory(sql, {
    taskId: "market-task-0001", tenantId: "tenant-a", agentId: "agent-id-1",
    agentSlug: "code-meridian", agentName: "Code Meridian",
    output: "Use the smallest reproducible test before changing the implementation.",
  });
  const proposals = await listMarketplaceMemoryProposals(sql, "tenant-a");
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0]?.kind, "skill");
  assert.equal(proposals[0]?.status, "pending-owner-review");
  assert.equal(proposals[0]?.sourceRef, "axon-learning:marketplace_task_completed:market-task-0001");
  assert.equal((await loadApprovedMarketplaceMemory(sql, "tenant-a", "code-meridian")).length, 0);
  const task = await sql.query<{ status: string }>("select status from api_tasks where id=$1", ["market-task-0001"]);
  assert.equal(task[0]?.status, "completed");

  const approved = await decideMarketplaceMemoryProposal(sql, {
    tenantId: "tenant-a", proposalId: proposals[0]!.id, decision: "approve",
    confirmation: "APPROVE " + proposals[0]!.id, approvedBy: "tenant-a",
  });
  assert.equal(approved.status, "approved");
  assert.equal(approved.version, 1);
  const memory = await loadApprovedMarketplaceMemory(sql, "tenant-a", "code-meridian");
  assert.equal(memory.length, 1);
  assert.match(memory[0]!.body, /smallest reproducible test/);
  assert.equal((await loadApprovedMarketplaceMemory(sql, "tenant-b", "code-meridian")).length, 0);
  assert.equal((await loadApprovedMarketplaceMemory(sql, "tenant-a", "other-agent")).length, 0);

  await insertTask(sql, "market-task-0002");
  await completeMarketplaceTaskWithMemory(sql, {
    taskId: "market-task-0002", tenantId: "tenant-a", agentId: "agent-id-1",
    agentSlug: "code-meridian", agentName: "Code Meridian",
    output: "Add a regression test for the edge case before refactoring.",
  });
  const afterSecond = await listMarketplaceMemoryProposals(sql, "tenant-a");
  const second = afterSecond.find((p) => p.sourceRef.endsWith("market-task-0002"));
  assert.ok(second);
  assert.equal(second.kind, "note");
  assert.equal((await processPendingMarketplaceMemoryEvents(sql, "tenant-a")).processed, 0);
  const rejected = await decideMarketplaceMemoryProposal(sql, {
    tenantId: "tenant-a", proposalId: second.id, decision: "reject",
    confirmation: "REJECT " + second.id, approvedBy: "tenant-a",
  });
  assert.equal(rejected.status, "rejected");
  assert.equal((await loadApprovedMarketplaceMemory(sql, "tenant-a", "code-meridian")).length, 1);
});

test("credential-like marketplace output is not queued as memory and does not undo completion", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  await insertTask(sql, "market-task-secret");
  await completeMarketplaceTaskWithMemory(sql, {
    taskId: "market-task-secret", tenantId: "tenant-a", agentId: "agent-id-1",
    agentSlug: "code-meridian", agentName: "Code Meridian",
    output: "api_key=ABCDEFGHIJKLMNOPQRSTUV",
  });
  const events = await sql.query<{ count: number }>(
    "select count(*)::int as count from marketplace_memory_learning_events where tenant_id=$1",
    ["tenant-a"],
  );
  const task = await sql.query<{ status: string }>("select status from api_tasks where id=$1", ["market-task-secret"]);
  assert.equal(Number(events[0]?.count ?? 0), 0);
  assert.equal(task[0]?.status, "completed");
});
