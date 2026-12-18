import { createHash } from "node:crypto";
import type { Sql } from "../db.ts";
import { HOUSE_MEMORY_NOTE_LIMIT, houseLearningEventSchema } from "../../../server/agents/memory/learning-schemas.ts";
import { assertNoLikelySecrets, memoryProposalInputSchema, type MemoryProposalInput } from "../../../server/agents/memory/schemas.ts";
import { tenantStorageKey } from "../../../server/agents/tenant.ts";

type EventRow = {
  id: string; tenant_id: string; task_id: string; agent_id: string;
  agent_slug: string; agent_name: string; body: string;
};
export type MarketplaceMemoryNote = { id: string; title: string; body: string; version: number };
export type MarketplaceMemoryProposal = {
  id: string; agentSlug: string; kind: "skill" | "note"; action: "create";
  title: string; body: string; reason: string; sourceRef: string;
  status: "pending-owner-review" | "approved" | "rejected";
  createdAt: string; decidedAt: string | null; approvedMemoryId: string | null;
};

function proposalIdFor(tenantId: string, agentId: string, runId: string, input: MemoryProposalInput): string {
  return createHash("sha256").update(JSON.stringify({
    tenantKey: tenantStorageKey(tenantId), agentId, runId, input,
  })).digest("hex").slice(0, 32);
}

/** Atomically persist the task completion and its bounded learning event. */
export async function completeMarketplaceTaskWithMemory(
  sql: Sql,
  options: { taskId: string; tenantId: string; agentId: string; agentSlug: string; agentName: string; output: string },
): Promise<void> {
  let memoryBody = options.output.trim().slice(0, HOUSE_MEMORY_NOTE_LIMIT);
  try { assertNoLikelySecrets([options.agentName, memoryBody]); }
  catch { memoryBody = ""; }

  const statement = [
    "with completed as (",
    "  update api_tasks set status = 'completed', output = $1::text",
    "  where id = $2::text and user_id = $3::text and status = 'running'",
    "  returning id, user_id, agent_id",
    "), queued as (",
    "  insert into marketplace_memory_learning_events",
    "    (id, tenant_id, task_id, agent_id, agent_slug, agent_name, body)",
    "  select id, user_id, id, agent_id, $4::text, $5::text, $6::text from completed where $7::boolean = true",
    "  on conflict (tenant_id, task_id) do nothing returning id",
    ") select id from completed",
  ].join("\n");
  const completed = await sql.query<{ id: string }>(statement, [
    options.output, options.taskId, options.tenantId,
    options.agentSlug.toLowerCase(), options.agentName.slice(0, 120),
    memoryBody, memoryBody.length > 0,
  ]);
  if (!completed[0]) throw new Error("The marketplace task could not be marked completed.");

  if (memoryBody) {
    try { await processPendingMarketplaceMemoryEvents(sql, options.tenantId); }
    catch (error) {
      console.error("[memory] completion event retained for retry:", options.taskId,
        error instanceof Error ? error.message.slice(0, 160) : "processing failed");
    }
  }
}

async function createProposal(sql: Sql, event: EventRow, kind: "skill" | "note"): Promise<string | null> {
  const parsed = houseLearningEventSchema.parse({
    type: "marketplace_task_completed", eventId: event.task_id,
    skillKey: event.agent_slug, title: event.agent_name, body: event.body,
  });
  if (parsed.type !== "marketplace_task_completed") throw new Error("Unexpected marketplace learning event type.");
  const sourceRef = "axon-learning:marketplace_task_completed:" + parsed.eventId;
  const prefix = "[skill:" + parsed.skillKey + "] ";
  const title = kind === "skill"
    ? prefix + parsed.title.slice(0, Math.max(1, 150 - prefix.length))
    : "[note:" + parsed.skillKey + "] " + parsed.eventId.slice(0, 48);
  const body = kind === "skill" ? parsed.body :
    ("Observation for " + parsed.skillKey + ":\n" + parsed.body).slice(0, HOUSE_MEMORY_NOTE_LIMIT);
  const input = memoryProposalInputSchema.parse({
    action: "create", title, body,
    reason: kind === "skill"
      ? "Create the first owner-reviewed skill from a completed marketplace task."
      : "Record a later completed marketplace task without creating another skill.",
    provenance: { sourceType: "task_output", sourceRef },
  });
  assertNoLikelySecrets([input.title ?? "", input.body ?? "", input.reason, sourceRef]);
  const id = proposalIdFor(event.tenant_id, event.agent_id, event.task_id, input);
  const inserted = await sql.query<{ id: string }>(
    [
      "insert into marketplace_memory_proposals",
      " (id, tenant_id, agent_id, agent_slug, skill_key, kind, action, title, body, reason, source_type, source_ref, run_id, status)",
      " values ($1::text,$2::text,$3::text,$4::text,$5::text,$6::text,'create',$7::text,$8::text,$9::text,'task_output',$10::text,$11::text,'pending-owner-review')",
      " on conflict do nothing returning id",
    ].join("\n"),
    [id, event.tenant_id, event.agent_id, parsed.skillKey, parsed.skillKey, kind,
      input.title, input.body, input.reason, sourceRef, event.task_id],
  );
  return inserted[0]?.id ?? null;
}

async function markEventProcessed(sql: Sql, eventId: string, proposalId: string): Promise<void> {
  await sql.query(
    "update marketplace_memory_learning_events set status='processed', proposal_id=$2::text, processed_at=now(), processing_error='' where id=$1::text and status='pending'",
    [eventId, proposalId],
  );
}

/** Convert the durable outbox into proposals, idempotently and tenant-by-tenant. */
export async function processPendingMarketplaceMemoryEvents(
  sql: Sql, tenantId: string, limit = 20,
): Promise<{ processed: number; skipped: number }> {
  const events = await sql.query<EventRow>(
    "select id,tenant_id,task_id,agent_id,agent_slug,agent_name,body from marketplace_memory_learning_events where tenant_id=$1::text and status='pending' order by created_at asc limit $2::integer",
    [tenantId, Math.max(1, Math.min(50, Math.floor(limit)))],
  );
  let processed = 0;
  let skipped = 0;
  for (const event of events) {
    const parsed = houseLearningEventSchema.safeParse({
      type: "marketplace_task_completed", eventId: event.task_id,
      skillKey: event.agent_slug, title: event.agent_name, body: event.body,
    });
    if (!parsed.success) {
      await sql.query(
        "update marketplace_memory_learning_events set status='skipped', processing_error='Learning event validation failed.', processed_at=now() where id=$1 and status='pending'",
        [event.id],
      );
      skipped += 1;
      continue;
    }
    const sourceRef = "axon-learning:marketplace_task_completed:" + parsed.data.eventId;
    const prior = await sql.query<{ id: string }>(
      "select id from marketplace_memory_proposals where tenant_id=$1::text and source_ref=$2::text limit 1",
      [tenantId, sourceRef],
    );
    if (prior[0]) {
      await markEventProcessed(sql, event.id, prior[0].id);
      processed += 1;
      continue;
    }
    const approved = await sql.query<{ id: string }>(
      "select id from marketplace_memory_notes where tenant_id=$1::text and skill_key=$2::text and kind='skill' and status='active' limit 1",
      [tenantId, parsed.data.skillKey],
    );
    const pending = await sql.query<{ id: string }>(
      "select id from marketplace_memory_proposals where tenant_id=$1::text and skill_key=$2::text and kind='skill' and status='pending-owner-review' limit 1",
      [tenantId, parsed.data.skillKey],
    );
    let kind: "skill" | "note" = approved[0] || pending[0] ? "note" : "skill";
    let proposalId = await createProposal(sql, event, kind);
    if (!proposalId) {
      const duplicate = await sql.query<{ id: string }>(
        "select id from marketplace_memory_proposals where tenant_id=$1 and source_ref=$2 limit 1",
        [tenantId, sourceRef],
      );
      if (duplicate[0]) proposalId = duplicate[0].id;
      else if (kind === "skill") {
        kind = "note";
        proposalId = await createProposal(sql, event, kind);
      }
    }
    if (!proposalId) throw new Error("Marketplace memory proposal could not be persisted.");
    await markEventProcessed(sql, event.id, proposalId);
    processed += 1;
  }
  return { processed, skipped };
}

export async function listMarketplaceMemoryProposals(sql: Sql, tenantId: string): Promise<MarketplaceMemoryProposal[]> {
  const rows = await sql.query<{
    id: string; agent_slug: string; kind: "skill" | "note"; action: "create";
    title: string; body: string; reason: string; source_ref: string;
    status: "pending-owner-review" | "approved" | "rejected";
    created_at: string | Date; decided_at: string | Date | null; approved_memory_id: string | null;
  }>(
    "select id,agent_slug,kind,action,title,body,reason,source_ref,status,created_at,decided_at,approved_memory_id from marketplace_memory_proposals where tenant_id=$1 order by created_at desc limit 100",
    [tenantId],
  );
  return rows.map((row) => ({
    id: row.id, agentSlug: row.agent_slug, kind: row.kind, action: row.action,
    title: row.title, body: row.body, reason: row.reason, sourceRef: row.source_ref,
    status: row.status,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    decidedAt: row.decided_at ? (row.decided_at instanceof Date ? row.decided_at.toISOString() : String(row.decided_at)) : null,
    approvedMemoryId: row.approved_memory_id,
  }));
}

/** Approve/reject using the signed-in tenant owner's explicit confirmation. */
export async function decideMarketplaceMemoryProposal(
  sql: Sql,
  options: { tenantId: string; proposalId: string; decision: "approve" | "reject"; confirmation: string; approvedBy: string },
): Promise<{ proposalId: string; status: "approved" | "rejected"; memoryId?: string; version?: number }> {
  const phrase = (options.decision === "approve" ? "APPROVE " : "REJECT ") + options.proposalId;
  if (options.confirmation !== phrase) throw new Error("Owner confirmation did not match. No memory was changed.");
  if (!options.approvedBy.trim() || options.approvedBy.length > 100) throw new Error("A valid owner identity is required.");

  const rows = await sql.query<{
    id: string; status: "pending-owner-review" | "approved" | "rejected";
    title: string; body: string; approved_memory_id: string | null;
  }>(
    "select id,status,title,body,approved_memory_id from marketplace_memory_proposals where tenant_id=$1::text and id=$2::text limit 1",
    [options.tenantId, options.proposalId],
  );
  const proposal = rows[0];
  if (!proposal) throw new Error("Memory proposal not found for this tenant.");
  if (proposal.status === "approved") {
    if (options.decision !== "approve" || !proposal.approved_memory_id) throw new Error("Only pending memory proposals can be changed.");
    const note = await sql.query<{ version: number }>(
      "select version from marketplace_memory_notes where tenant_id=$1::text and id=$2::text limit 1",
      [options.tenantId, proposal.approved_memory_id],
    );
    return { proposalId: proposal.id, status: "approved", memoryId: proposal.approved_memory_id, ...(note[0] ? { version: Number(note[0].version) } : {}) };
  }
  if (proposal.status === "rejected") {
    if (options.decision === "reject") return { proposalId: proposal.id, status: "rejected" };
    throw new Error("Only pending memory proposals can be changed.");
  }
  if (options.decision === "reject") {
    const rejected = await sql.query<{ id: string }>(
      "update marketplace_memory_proposals set status='rejected',decided_at=now(),approved_by=$3::text where tenant_id=$1::text and id=$2::text and status='pending-owner-review' returning id",
      [options.tenantId, options.proposalId, options.approvedBy],
    );
    if (!rejected[0]) throw new Error("The proposal was already decided.");
    return { proposalId: proposal.id, status: "rejected" };
  }

  assertNoLikelySecrets([proposal.title, proposal.body]);
  const approved = await sql.query<{ id: string; approved_memory_id: string; version: number }>(
    [
      "with candidate as (",
      " select * from marketplace_memory_proposals where tenant_id=$1::text and id=$2::text and status='pending-owner-review' for update",
      "), inserted_note as (",
      " insert into marketplace_memory_notes",
      " (tenant_id,id,agent_id,agent_slug,skill_key,kind,title,body,status,version,provenance,last_proposal_id)",
      " select p.tenant_id,'mem_' || p.id,p.agent_id,p.agent_slug,p.skill_key,p.kind,p.title,p.body,'active',1,",
      " jsonb_build_array(jsonb_build_object('sourceType',p.source_type,'sourceRef',p.source_ref,",
      " 'submittedByAgentId',p.agent_id,'runId',p.run_id,'approvedBy',$3::text,'approvedAt',now(),",
      " 'verification','owner-approved')),p.id from candidate p",
      " on conflict (tenant_id,id) do nothing returning id,version",
      "), decision as (",
      " update marketplace_memory_proposals p set status='approved',decided_at=now(),approved_by=$3::text,approved_memory_id=inserted_note.id",
      " from candidate c cross join inserted_note where p.tenant_id=c.tenant_id and p.id=c.id and p.status='pending-owner-review'",
      " returning p.id,p.approved_memory_id,inserted_note.version",
      ") select id,approved_memory_id,version from decision",
    ].join("\n"),
    [options.tenantId, options.proposalId, options.approvedBy],
  );
  if (!approved[0]) throw new Error("The proposal could not be approved. It may have been decided concurrently.");
  return { proposalId: approved[0].id, status: "approved", memoryId: approved[0].approved_memory_id, version: Number(approved[0].version) };
}

export async function loadApprovedMarketplaceMemory(sql: Sql, tenantId: string, agentSlug: string): Promise<MarketplaceMemoryNote[]> {
  const rows = await sql.query<MarketplaceMemoryNote>(
    "select id,title,body,version from marketplace_memory_notes where tenant_id=$1::text and agent_slug=$2::text and status='active' order by case when kind='skill' then 0 else 1 end,updated_at desc limit 6",
    [tenantId, agentSlug.toLowerCase()],
  );
  return rows.map((row) => ({ id: row.id, title: row.title, body: row.body.slice(0, HOUSE_MEMORY_NOTE_LIMIT), version: Number(row.version) }));
}
