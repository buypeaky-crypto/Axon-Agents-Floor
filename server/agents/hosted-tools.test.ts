import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../../src/lib/db.ts";
import {
  createHostedToolSession,
} from "./hosted-tools.ts";
import {
  saveHostedMemoryGrants,
} from "../../src/lib/server/mcp-grants.server.ts";

async function setup() {
  const db = new PGlite();
  await db.waitReady;
  for (const path of ["0001_auth.sql", "0016_marketplace_memory.sql", "0023_hosted_mcp_grants.sql"]) {
    await db.exec(readFileSync(new URL("../../migrations/" + path, import.meta.url), "utf8"));
  }
  await db.query(
    'insert into "user" ("id","name","email","emailVerified") values ($1,$2,$3,true),($4,$2,$5,false)',
    ["owner-1", "Owner", "owner1@example.com", "owner-2", "owner2@example.com"],
  );
  const sql = (async <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> => {
    let statement = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) statement += "$" + (i + 1) + (strings[i + 1] ?? "");
    return (await db.query<T>(statement, values)).rows;
  }) as unknown as Sql;
  sql.query = async <T = Record<string, unknown>>(statement: string, params: unknown[] = []): Promise<T[]> =>
    (await db.query<T>(statement, params)).rows;
  return { db, sql };
}

test("hosted tools expose only this owner's granted memory tools and write an audit trail", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());
  const previousAllowlist = process.env.AXON_OWNER_EMAILS;
  process.env.AXON_OWNER_EMAILS = "owner1@example.com";
  t.after(() => {
    if (previousAllowlist === undefined) delete process.env.AXON_OWNER_EMAILS;
    else process.env.AXON_OWNER_EMAILS = previousAllowlist;
  });

  await sql.query(
    "insert into marketplace_memory_notes (tenant_id,id,agent_id,agent_slug,skill_key,kind,title,body,status,version,provenance,last_proposal_id) values ($1,$2,'velmbot','velmbot','velmbot','note',$3,$4,'active',1,'[]'::jsonb,$5)",
    ["owner-1", "mem_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Owner operating rule", "Keep customer and owner workspaces isolated.", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
  );
  await saveHostedMemoryGrants(sql, "owner-1", [
    { agentId: "velmbot", searchEnabled: true, proposeEnabled: true },
  ]);

  const session = await createHostedToolSession({
    sql, userId: "owner-1", surface: "owner", agentId: "velmbot", runId: "task-1",
  });
  assert.ok(session);
  assert.deepEqual(
    session.definitions.map((item) => item.function.name).sort(),
    ["memory.propose_review", "memory.search_approved"],
  );

  const search = await session.execute("memory.search_approved", { query: "workspaces" }) as {
    results: { id: string; title: string }[];
  };
  assert.equal(search.results.length, 1);
  assert.equal(search.results[0].id, "mem_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

  const proposal = await session.execute("memory.propose_review", {
    title: "Tenant isolation checklist",
    body: "Verify owner and customer task grants are always loaded separately.",
    reason: "Capture the verified tenant boundary for owner approval.",
    sourceRef: "run-output:task-1",
  }) as { proposalId: string; status: string };
  assert.equal(proposal.status, "pending-owner-review");

  const audit = await sql.query<{ count: number }>(
    "select count(*)::int as count from hosted_mcp_tool_audit where user_id=$1::text and surface='owner'",
    ["owner-1"],
  );
  assert.equal(Number(audit[0].count), 4);

  const customer = await createHostedToolSession({
    sql, userId: "owner-1", surface: "customer", agentId: "velmbot", runId: "task-customer",
  });
  assert.equal(customer, null);

  const unverified = await createHostedToolSession({
    sql, userId: "owner-2", surface: "owner", agentId: "velmbot", runId: "task-unverified",
  });
  assert.equal(unverified, null);

  const otherOwner = await createHostedToolSession({
    sql, userId: "owner-2", surface: "owner", agentId: "velmbot", runId: "task-other",
  });
  assert.equal(otherOwner, null);
});
