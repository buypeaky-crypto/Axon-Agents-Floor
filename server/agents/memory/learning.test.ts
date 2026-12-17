import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { approveMemoryProposal, listTenantMemoryNotes } from "./store.ts";
import { recordHouseLearningProposal, HOUSE_MEMORY_NOTE_LIMIT } from "./learning.ts";

function setup() { const root = mkdtempSync(join(tmpdir(), "axon-learning-")); return { root, stateRoot: resolve(root, ".axon") }; }
function approve(stateRoot: string, tenantId: string, proposalId: string) {
  return approveMemoryProposal({ stateRoot, tenantId, proposalId, confirmation: "APPROVE " + proposalId, approvedBy: "local-owner" });
}
const common = { tenantId: "house-tenant", agentId: "code-meridian", runId: "closed-run-0001" };

test("first closed listing proposes one skill; later closures propose notes idempotently", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const options = { ...common, stateRoot: env.stateRoot };
  const first = recordHouseLearningProposal({ ...options, event: {
    type: "listing_closed", eventId: "listing-close-0001", skillKey: "code-meridian",
    title: "Safe patching", body: "Reproduce the failure, make a narrow patch, then verify it.",
  }});
  assert.equal(first.kind, "skill");
  const again = recordHouseLearningProposal({ ...options, event: {
    type: "listing_closed", eventId: "listing-close-0001", skillKey: "code-meridian",
    title: "Safe patching", body: "Reproduce the failure, make a narrow patch, then verify it.",
  }});
  assert.equal(again.proposalId, first.proposalId);
  approve(env.stateRoot, options.tenantId, first.proposalId!);
  const second = recordHouseLearningProposal({ ...options, runId: "closed-run-0002", event: {
    type: "listing_closed", eventId: "listing-close-0002", skillKey: "code-meridian",
    title: "Safe patching", body: "A second verified result adds another example.",
  }});
  assert.equal(second.kind, "note");
  approve(env.stateRoot, options.tenantId, second.proposalId!);
  const notes = listTenantMemoryNotes(env.stateRoot, options.tenantId);
  assert.equal(notes.filter((n) => n.title.startsWith("[skill:code-meridian] ")).length, 1);
  assert.equal(notes.filter((n) => n.title.startsWith("[note:code-meridian] ")).length, 1);
});

test("corrections become instincts and recovered errors patch the existing skill", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const options = { ...common, stateRoot: env.stateRoot };
  const created = recordHouseLearningProposal({ ...options, event: {
    type: "listing_closed", eventId: "listing-close-1001", skillKey: "code-meridian",
    title: "Safe patching", body: "Start with a failing test. Keep the patch focused.",
  }});
  const skill = approve(env.stateRoot, options.tenantId, created.proposalId!);
  const correction = recordHouseLearningProposal({ ...options, runId: "correction-run", event: {
    type: "correction", eventId: "correction-1001", skillKey: "code-meridian",
    body: "Do not skip the mobile regression check.", reason: "Owner correction.",
  }});
  assert.equal(correction.kind, "instinct");
  approve(env.stateRoot, options.tenantId, correction.proposalId!);
  const recovered = recordHouseLearningProposal({ ...options, runId: "recovered-run", event: {
    type: "error_recovered", eventId: "recovered-1001", skillKey: "code-meridian",
    body: "A bounded retry fixed the timeout.", reason: "Recovered and verified.",
  }});
  assert.equal(recovered.kind, "skill-patch");
  assert.equal(recovered.action, "correct");
  const patched = approve(env.stateRoot, options.tenantId, recovered.proposalId!);
  assert.equal(patched.memoryId, skill.memoryId);
  assert.equal(patched.version, 2);
  const note = listTenantMemoryNotes(env.stateRoot, options.tenantId).find((n) => n.id === skill.memoryId)!;
  assert.match(note.body, /Recovered error/);
  assert.ok(note.body.length <= HOUSE_MEMORY_NOTE_LIMIT);
  assert.equal(listTenantMemoryNotes(env.stateRoot, "other-tenant").length, 0);
});

test("a recovered error cannot invent a skill", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  assert.throws(() => recordHouseLearningProposal({ ...common, stateRoot: env.stateRoot, event: {
    type: "error_recovered", eventId: "recovered-1002", skillKey: "no-skill",
    body: "Fixed.", reason: "Verified recovery.",
  }}), /existing approved skill/);
});

test("house learning body cannot exceed 2,200 characters", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  assert.throws(() => recordHouseLearningProposal({ ...common, stateRoot: env.stateRoot, event: {
    type: "listing_closed", eventId: "listing-close-2000", skillKey: "code-meridian",
    title: "Long", body: "x".repeat(HOUSE_MEMORY_NOTE_LIMIT + 1),
  }}));
});


test("marketplace task completion uses the same owner-reviewed, idempotent learning path", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const options = { ...common, stateRoot: env.stateRoot };
  const event = {
    type: "marketplace_task_completed",
    eventId: "market-task-4001",
    skillKey: "code-meridian",
    title: "Code Meridian",
    body: "Use a minimal reproduction and add a regression test.",
  };
  const first = recordHouseLearningProposal({ ...options, event });
  assert.equal(first.kind, "skill");
  const duplicate = recordHouseLearningProposal({ ...options, event });
  assert.equal(duplicate.proposalId, first.proposalId);
  assert.equal(duplicate.status, "pending-owner-review");
});
