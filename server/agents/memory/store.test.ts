import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  approveMemoryProposal,
  createMemoryProposal,
  getMemoryProposal,
  listMemoryProposals,
  rejectMemoryProposal,
  searchTenantMemory,
  type MemoryProposalInput,
} from "./store.ts";
import { tenantStorageKey } from "../tenant.ts";

const tenantId = "memory-tenant-alpha";
const otherTenantId = "memory-tenant-beta";
const agentId = "velmbot";
const runId = "memory_test_run_01";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "axon-memory-test-"));
  const stateRoot = resolve(root, ".axon");
  return { root, stateRoot };
}
function input(overrides: Partial<MemoryProposalInput> = {}): MemoryProposalInput {
  return {
    action: "create",
    title: "Deployment decision",
    body: "The staging release remains blocked until the acceptance tests pass.",
    reason: "Preserve an owner-confirmed project decision.",
    provenance: { sourceType: "user_prompt", sourceRef: "conversation:run-17" },
    ...overrides,
  };
}
function submit(stateRoot: string, value: unknown = input()) {
  return createMemoryProposal({ stateRoot, tenantId, agentId, runId, input: value });
}
function approve(stateRoot: string, proposalId: string) {
  return approveMemoryProposal({
    stateRoot, tenantId, proposalId, confirmation: "APPROVE " + proposalId,
    approvedBy: "local-owner", now: () => new Date("2026-12-16T12:00:00.000Z"),
  });
}

test("agent proposals are pending only and never write canonical memory", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const proposal = submit(env.stateRoot);
  assert.equal(proposal.status, "pending-owner-review");
  assert.equal(proposal.action, "create");
  assert.equal(listMemoryProposals(env.stateRoot, tenantId).length, 1);
  const tenantMemory = resolve(env.stateRoot, "memory", tenantStorageKey(tenantId), "notes");
  assert.equal(readdirSync(tenantMemory).length, 0);
});

test("canonical memory is written only after exact owner confirmation", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const proposal = submit(env.stateRoot);
  assert.throws(() => approveMemoryProposal({
    stateRoot: env.stateRoot, tenantId, proposalId: proposal.proposalId,
    confirmation: "yes", approvedBy: "local-owner",
  }), /confirmation did not match/);
  assert.equal(readdirSync(resolve(env.stateRoot, "memory", tenantStorageKey(tenantId), "notes")).length, 0);
  const applied = approve(env.stateRoot, proposal.proposalId);
  assert.equal(applied.status, "approved");
  const notePath = resolve(env.stateRoot, "memory", tenantStorageKey(tenantId), "notes", applied.memoryId + ".md");
  const markdown = readFileSync(notePath, "utf8");
  assert.match(markdown, /"verification": "owner-approved"/);
  assert.match(markdown, /"sourceRef": "conversation:run-17"/);
  assert.match(markdown, /acceptance tests pass/);
});

test("corrections create versioned Markdown history with provenance and hashes", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const created = submit(env.stateRoot);
  const note = approve(env.stateRoot, created.proposalId);
  const correction = submit(env.stateRoot, input({
    action: "correct",
    targetId: note.memoryId,
    title: "Deployment decision",
    body: "The staging release is approved after the acceptance tests pass.",
    reason: "Owner corrected the earlier status.",
    provenance: { sourceType: "owner_note", sourceRef: "approval:change-42" },
  }));
  assert.equal(correction.expectedVersion, 1);
  const updated = approve(env.stateRoot, correction.proposalId);
  assert.equal(updated.version, 2);
  const root = resolve(env.stateRoot, "memory", tenantStorageKey(tenantId));
  const historyPath = resolve(root, "history", note.memoryId, "v2.md");
  const history = readFileSync(historyPath, "utf8");
  assert.match(history, /Previous body SHA-256/);
  assert.match(history, /Approved body SHA-256/);
  assert.match(history, /Owner corrected the earlier status/);
  assert.match(history, /remains blocked/);
  assert.match(history, /is approved/);
  const results = searchTenantMemory({ stateRoot: env.stateRoot, tenantId, query: "staging release approved" });
  assert.equal(results[0].version, 2);
  assert.match(results[0].snippet, /approved/);
});

test("stale corrections are rejected instead of overwriting a newer version", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const created = submit(env.stateRoot);
  const note = approve(env.stateRoot, created.proposalId);
  const first = submit(env.stateRoot, input({ action: "correct", targetId: note.memoryId, body: "First correction." }));
  const second = submit(env.stateRoot, input({ action: "correct", targetId: note.memoryId, body: "Second correction." }));
  approve(env.stateRoot, first.proposalId);
  assert.throws(() => approve(env.stateRoot, second.proposalId), /stale/);
});

test("archive proposals make notes undiscoverable but preserve history", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const created = submit(env.stateRoot);
  const note = approve(env.stateRoot, created.proposalId);
  const archive = submit(env.stateRoot, input({ action: "archive", targetId: note.memoryId, title: undefined, body: undefined }));
  const result = approve(env.stateRoot, archive.proposalId);
  assert.equal(result.version, 2);
  assert.deepEqual(searchTenantMemory({ stateRoot: env.stateRoot, tenantId, query: "deployment decision" }), []);
  assert.ok(existsSync(resolve(env.stateRoot, "memory", tenantStorageKey(tenantId), "history", note.memoryId, "v2.md")));
});

test("memory data is isolated by tenant identity", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const proposal = submit(env.stateRoot);
  approve(env.stateRoot, proposal.proposalId);
  assert.equal(searchTenantMemory({ stateRoot: env.stateRoot, tenantId, query: "deployment decision" }).length, 1);
  assert.deepEqual(searchTenantMemory({ stateRoot: env.stateRoot, tenantId: otherTenantId, query: "deployment decision" }), []);
  assert.notEqual(tenantStorageKey(tenantId), tenantStorageKey(otherTenantId));
});

test("proposal content that resembles credentials is rejected", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  assert.throws(() => submit(env.stateRoot, input({
    body: "api_key=sk-abcdefghijklmnopqrstuvwx",
  })), /credential or private key/);
});

test("rejected proposals cannot become durable memory", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const proposal = submit(env.stateRoot);
  const rejected = rejectMemoryProposal({
    stateRoot: env.stateRoot, tenantId, proposalId: proposal.proposalId,
    confirmation: "REJECT " + proposal.proposalId,
  });
  assert.equal(rejected.status, "rejected");
  assert.throws(() => approve(env.stateRoot, proposal.proposalId), /Only pending/);
  assert.equal(readdirSync(resolve(env.stateRoot, "memory", tenantStorageKey(tenantId), "notes")).length, 0);
});

test("repeated approval is idempotent and does not duplicate versions", (t) => {
  const env = setup(); t.after(() => rmSync(env.root, { recursive: true, force: true }));
  const proposal = submit(env.stateRoot);
  const first = approve(env.stateRoot, proposal.proposalId);
  const second = approve(env.stateRoot, proposal.proposalId);
  assert.equal(second.memoryId, first.memoryId);
  assert.equal(second.version, first.version);
  assert.equal(readdirSync(resolve(env.stateRoot, "memory", tenantStorageKey(tenantId), "notes")).length, 1);
});
