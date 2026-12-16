import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMemoryProposal, getMemoryProposal } from "./store.ts";

const tenantId = "memory-cli-test-tenant";
const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), "cli.ts");

function setup(t: Parameters<Parameters<typeof test>[1]>[0]) {
  const root = mkdtempSync(join(tmpdir(), "axon-memory-cli-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, stateRoot: resolve(root, ".axon") };
}

function submit(stateRoot: string): string {
  return createMemoryProposal({
    stateRoot,
    tenantId,
    agentId: "velmbot",
    runId: "memory-cli-test-run",
    input: {
      action: "create",
      title: "CLI confirmation test",
      body: "This note is only a temporary CLI test fixture.",
      reason: "Verify owner CLI preflight validation.",
      provenance: { sourceType: "user_prompt", sourceRef: "test:memory-cli" },
    },
  }).proposalId;
}

function runCli(cwd: string, command: "approve" | "reject", proposalId: string) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, command, proposalId], {
    cwd,
    env: { ...process.env, AXON_TENANT_ID: tenantId },
    encoding: "utf8",
    input: "",
  });
}

test("approve rejects a missing proposal before any owner confirmation prompt", (t) => {
  const env = setup(t);
  const result = runCli(env.root, "approve", "a".repeat(32));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Memory proposal not found/);
  assert.doesNotMatch(result.stdout, /Review the proposal/);
});

test("reject rejects a missing proposal before any owner confirmation prompt", (t) => {
  const env = setup(t);
  const result = runCli(env.root, "reject", "b".repeat(32));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Memory proposal not found/);
  assert.doesNotMatch(result.stdout, /Review the proposal/);
});

test("a real pending proposal still requires an interactive owner terminal", (t) => {
  const env = setup(t);
  const proposalId = submit(env.stateRoot);
  const result = runCli(env.root, "approve", proposalId);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires an interactive terminal/);
  assert.equal(getMemoryProposal(env.stateRoot, tenantId, proposalId).status, "pending-owner-review");
});
