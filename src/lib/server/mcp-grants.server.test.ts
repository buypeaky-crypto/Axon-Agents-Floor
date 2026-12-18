import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import {
  createHostedMemoryProposal,\n  getHostedMemoryGrants,\n  getHostedResearchGrant,
  hostedMcpTenantId,
  loadHostedMcpPolicy,
  normalizeApprovedResearchHosts,\n  saveHostedMemoryGrants,\n  searchApprovedHostedMemory,
  recordHostedMcpAudit,
  saveHostedResearchGrant,
} from "./mcp-grants.server.ts";

async function setup() {
  const db = new PGlite();
  await db.waitReady;
  for (const path of ["0001_auth.sql", "0016_marketplace_memory.sql", "0023_hosted_mcp_grants.sql"]) {
    await db.exec(readFileSync(new URL("../../../migrations/" + path, import.meta.url), "utf8"));
  }
  await db.query(
    'insert into "user" ("id","name","email","emailVerified") values ($1,$2,$3,true),($4,$2,$5,true)',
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

test("hosted research grants default to deny and are scoped by user and surface", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());

  assert.equal(await getHostedResearchGrant(sql, "owner-1"), null);
  const emptyOwnerPolicy = await loadHostedMcpPolicy(sql, "owner-1", "owner");
  assert.equal(emptyOwnerPolicy.tenantId, "owner:owner-1");
  assert.deepEqual(emptyOwnerPolicy.agents, {});

  await saveHostedResearchGrant(sql, "owner-1", ["docs.example.com"], true);
  const grant = await getHostedResearchGrant(sql, "owner-1");
  assert.deepEqual(grant?.resources.hosts, ["docs.example.com"]);
  assert.equal(grant?.enabled, true);

  const ownerPolicy = await loadHostedMcpPolicy(sql, "owner-1", "owner");
  assert.equal(ownerPolicy.agents["research-gyre"]?.["browser.fetch_public_pages"]?.enabled, true);
  assert.deepEqual(ownerPolicy.agents["research-gyre"]?.["browser.fetch_public_pages"]?.resources?.hosts, ["docs.example.com"]);

  await sql.query(
    "insert into hosted_mcp_tool_grants (id,user_id,surface,agent_id,tool_name,enabled,resources,created_by_user_id) values ($1,$2,'customer','research-gyre','browser.fetch_public_pages',true,$3::jsonb,$2)",
    ["customer-forbidden-row", "owner-1", JSON.stringify({ hosts: ["docs.example.com"] })],
  );
  const customerPolicy = await loadHostedMcpPolicy(sql, "owner-1", "customer");
  const otherOwnerPolicy = await loadHostedMcpPolicy(sql, "owner-2", "owner");
  assert.deepEqual(customerPolicy.agents, {});
  assert.deepEqual(otherOwnerPolicy.agents, {});
});

test("hosted research grants reject unsafe host entries and require a host to enable", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());

  for (const invalid of [
    ["https://example.com"],
    ["*.example.com"],
    ["example.com:443"],
    ["127.0.0.1"],
    ["localhost"],
    ["example.local"],
    ["example.com/path"],
  ]) {
    assert.throws(() => normalizeApprovedResearchHosts(invalid));
  }
  await assert.rejects(saveHostedResearchGrant(sql, "owner-1", [], true), /at least one exact hostname/i);
});

test("hosted research grant disable is explicit and keeps the allowlist for later review", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());

  await saveHostedResearchGrant(sql, "owner-1", ["Example.com", "docs.example.com", "example.com"], true);
  const disabled = await saveHostedResearchGrant(sql, "owner-1", ["example.com", "docs.example.com"], false);
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.resources.hosts, ["docs.example.com", "example.com"]);
  assert.deepEqual((await loadHostedMcpPolicy(sql, "owner-1", "owner")).agents, {});
});

test("hosted tool audit stores only hashes and scoped execution metadata", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());

  await recordHostedMcpAudit(sql, "owner-1", "owner", {
    at: new Date("2026-12-18T00:00:00.000Z").toISOString(),
    event: "finished",
    tenantKey: "opaque",
    agentId: "research-gyre",
    runId: "run-1",
    toolName: "browser.fetch_public_pages",
    status: "success",
    durationMs: 25,
    inputHash: "input-hash",
    outputHash: "output-hash",
  });
  const rows = await sql.query<{ user_id: string; surface: string; input_hash: string; output_hash: string }>(
    "select user_id,surface,input_hash,output_hash from hosted_mcp_tool_audit",
  );
  assert.deepEqual(rows[0], {
    user_id: "owner-1",
    surface: "owner",
    input_hash: "input-hash",
    output_hash: "output-hash",
  });
});

test("hosted tenant IDs require a verified user identity", () => {
  assert.equal(hostedMcpTenantId("owner-1", "owner"), "owner:owner-1");
  assert.throws(() => hostedMcpTenantId("", "owner"));
});


test("hosted memory grants are individually scoped and default deny", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());

  const initial = await getHostedMemoryGrants(sql, "owner-1");
  assert.equal(initial.every((grant) => !grant.searchEnabled && !grant.proposeEnabled), true);

  const saved = await saveHostedMemoryGrants(sql, "owner-1", [
    { agentId: "velmbot", searchEnabled: true, proposeEnabled: false },
    { agentId: "project-manager", searchEnabled: false, proposeEnabled: true },
  ]);
  const velmbot = saved.find((grant) => grant.agentId === "velmbot");
  const pm = saved.find((grant) => grant.agentId === "project-manager");
  const research = saved.find((grant) => grant.agentId === "research-gyre");
  assert.deepEqual(velmbot && [velmbot.searchEnabled, velmbot.proposeEnabled], [true, false]);
  assert.deepEqual(pm && [pm.searchEnabled, pm.proposeEnabled], [false, true]);
  assert.deepEqual(research && [research.searchEnabled, research.proposeEnabled], [false, false]);

  const policy = await loadHostedMcpPolicy(sql, "owner-1", "owner");
  assert.equal(policy.agents.velmbot?.["memory.search_approved"]?.enabled, true);
  assert.equal(policy.agents.velmbot?.["memory.propose_review"], undefined);
  assert.equal(policy.agents["project-manager"]?.["memory.propose_review"]?.enabled, true);
  assert.equal(policy.agents["project-manager"]?.["memory.search_approved"], undefined);

  const customerPolicy = await loadHostedMcpPolicy(sql, "owner-1", "customer");
  const otherOwnerPolicy = await loadHostedMcpPolicy(sql, "owner-2", "owner");
  assert.deepEqual(customerPolicy.agents, {});
  assert.deepEqual(otherOwnerPolicy.agents, {});

  await assert.rejects(saveHostedMemoryGrants(sql, "owner-1", [
    { agentId: "unknown-agent", searchEnabled: true, proposeEnabled: true },
  ]), /registered agents/i);
  const revoked = await saveHostedMemoryGrants(sql, "owner-1", []);
  assert.equal(revoked.every((grant) => !grant.searchEnabled && !grant.proposeEnabled), true);
});

test("hosted memory search returns only active approved notes within the current tenant", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());

  await sql.query(
    "insert into marketplace_memory_notes (tenant_id,id,agent_id,agent_slug,skill_key,kind,title,body,status,version,provenance,last_proposal_id) values ($1,$2,$3,$4,$5,'note',$6,$7,'active',1,'[]'::jsonb,$8),($9,$10,$3,$4,$5,'note',$6,$7,'archived',1,'[]'::jsonb,$8),($11,$12,$3,$4,$5,'note',$6,$7,'active',1,'[]'::jsonb,$8)",
    ["owner:owner-1", "mem_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "velmbot", "velmbot", "velmbot", "Research policy", "Only public sources may be used.", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "owner:owner-1", "mem_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "owner:owner-2", "mem_cccccccccccccccccccccccccccccccc"],
  );
  const result = await searchApprovedHostedMemory(sql, "owner-1", "owner", "public sources");
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].id, "mem_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

  const customerResult = await searchApprovedHostedMemory(sql, "owner-1", "customer", "public sources");
  assert.deepEqual(customerResult.results, []);
});

test("hosted memory proposals are pending review and never modify approved memory", async (t) => {
  const { db, sql } = await setup();
  t.after(async () => db.close());

  const input = {
    userId: "owner-1",
    surface: "owner" as const,
    agentId: "docs-keeper",
    runId: "task_001",
    title: "Deployment recovery notes",
    body: "Confirm the preview build and CI run before requesting production deployment.",
    reason: "Capture a verified workflow lesson for owner review.",
    sourceRef: "task-output:deployment-check",
  };
  const first = await createHostedMemoryProposal(sql, input);
  const second = await createHostedMemoryProposal(sql, input);
  assert.equal(first.status, "pending-owner-review");
  assert.equal(second.proposalId, first.proposalId);

  const proposals = await sql.query<{ status: string; title: string }>(
    "select status,title from marketplace_memory_proposals where tenant_id=$1::text",
    ["owner:owner-1"],
  );
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].status, "pending-owner-review");
  assert.match(proposals[0].title, /docs-keeper/);

  const notes = await sql.query<{ id: string }>(
    "select id from marketplace_memory_notes where tenant_id=$1::text",
    ["owner:owner-1"],
  );
  assert.equal(notes.length, 0);

  await assert.rejects(createHostedMemoryProposal(sql, { ...input, surface: "customer" }), /Customer tasks/i);
  await assert.rejects(createHostedMemoryProposal(sql, { ...input, body: "api_key=sk-12345678901234567890" }), /credential or private key/i);
});
