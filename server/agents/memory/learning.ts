import { z } from "zod";
import { createMemoryProposal, listMemoryProposals, listTenantMemoryNotes } from "./store.ts";

export const HOUSE_MEMORY_NOTE_LIMIT = 2_200;

const eventBase = {
  eventId: z.string().trim().min(8).max(200),
  skillKey: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
};

export const houseLearningEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("listing_closed"), ...eventBase,
    title: z.string().trim().min(2).max(120),
    body: z.string().trim().min(1).max(HOUSE_MEMORY_NOTE_LIMIT),
  }).strict(),
  z.object({
    type: z.literal("marketplace_task_completed"), ...eventBase,
    title: z.string().trim().min(2).max(120),
    body: z.string().trim().min(1).max(HOUSE_MEMORY_NOTE_LIMIT),
  }).strict(),
  z.object({
    type: z.literal("correction"), ...eventBase,
    body: z.string().trim().min(1).max(HOUSE_MEMORY_NOTE_LIMIT),
    reason: z.string().trim().min(1).max(500),
  }).strict(),
  z.object({
    type: z.literal("error_recovered"), ...eventBase,
    body: z.string().trim().min(1).max(HOUSE_MEMORY_NOTE_LIMIT),
    reason: z.string().trim().min(1).max(500),
  }).strict(),
]);

export type HouseLearningEvent = z.infer<typeof houseLearningEventSchema>;
export type HouseLearningResult = {
  type: HouseLearningEvent["type"];
  kind: "skill" | "note" | "instinct" | "skill-patch";
  status: "pending-owner-review" | "already-recorded";
  proposalId?: string;
  memoryId?: string;
  action?: "create" | "correct" | "archive";
};

function boundedAppend(existing: string, addition: string): string {
  const suffix = "\n\n## Recovered error\n" + addition.trim();
  if (suffix.length >= HOUSE_MEMORY_NOTE_LIMIT) return suffix.slice(-HOUSE_MEMORY_NOTE_LIMIT);
  return existing.slice(0, HOUSE_MEMORY_NOTE_LIMIT - suffix.length).trimEnd() + suffix;
}

/**
 * Converts verified house events into owner-review proposals. It never writes
 * canonical memory; approval remains in store.ts / the owner approval CLI.
 */
export function recordHouseLearningProposal(options: {
  stateRoot: string; tenantId: string; agentId: string; runId: string; event: unknown;
}): HouseLearningResult {
  const event = houseLearningEventSchema.parse(options.event);
  const sourceRef = "axon-learning:" + event.type + ":" + event.eventId;
  const previousProposal = listMemoryProposals(options.stateRoot, options.tenantId)
    .find((item) => item.provenance.sourceRef === sourceRef);
  if (previousProposal) {
    return {
      type: event.type,
      kind: event.type === "listing_closed" || event.type === "marketplace_task_completed" ? "skill" : event.type === "correction" ? "instinct" : "skill-patch",
      status: previousProposal.status === "pending-owner-review" ? "pending-owner-review" : "already-recorded",
      proposalId: previousProposal.id,
      ...(previousProposal.approvedMemoryId ? { memoryId: previousProposal.approvedMemoryId } : {}),
      action: previousProposal.action,
    };
  }

  const notes = listTenantMemoryNotes(options.stateRoot, options.tenantId);
  const skillMarker = "[skill:" + event.skillKey + "] ";
  const skill = notes.find((note) => note.title.startsWith(skillMarker));
  const recorded = notes.find((note) => note.provenance.some((p) => p.sourceRef === sourceRef));
  if (recorded) return { type: event.type, kind: "skill", status: "already-recorded", memoryId: recorded.id };

  let kind: HouseLearningResult["kind"];
  let input: Record<string, unknown>;
  if (event.type === "listing_closed" || event.type === "marketplace_task_completed") {
    if (skill) {
      kind = "note";
      input = {
        action: "create",
        title: "[note:" + event.skillKey + "] " + event.eventId.slice(0, 48),
        body: ("Observation for " + event.skillKey + ":\n" + event.body).slice(0, HOUSE_MEMORY_NOTE_LIMIT),
        reason: "Record a later closed outcome without creating another skill.",
      };
    } else {
      kind = "skill";
      input = {
        action: "create",
        title: skillMarker + event.title,
        body: event.body,
        reason: "Create the first owner-reviewed skill from a completed marketplace outcome.",
      };
    }
  } else if (event.type === "correction") {
    kind = "instinct";
    input = {
      action: "create",
      title: "[instinct:" + event.skillKey + "] " + event.eventId.slice(0, 48),
      body: ("Correction instinct for " + event.skillKey + ":\n" + event.body).slice(0, HOUSE_MEMORY_NOTE_LIMIT),
      reason: event.reason,
    };
  } else {
    if (!skill) throw new Error("A recovered error can patch only an existing approved skill.");
    kind = "skill-patch";
    input = {
      action: "correct",
      targetId: skill.id,
      body: boundedAppend(skill.body, event.body),
      reason: event.reason,
    };
  }

  const proposal = createMemoryProposal({
    stateRoot: options.stateRoot,
    tenantId: options.tenantId,
    agentId: options.agentId,
    runId: options.runId,
    input: {
      ...input,
      provenance: { sourceType: event.type === "correction" ? "owner_note" : "task_output", sourceRef },
    },
  });
  return { type: event.type, kind, status: "pending-owner-review", proposalId: proposal.proposalId, action: proposal.action };
}
