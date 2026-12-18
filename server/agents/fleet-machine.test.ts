import assert from "node:assert/strict";
import test from "node:test";
import { SPECIALIST_COUNT, agentRegistry } from "./registry.ts";
import { applyOrchestratorResult, applyOutcome, claim, createFleet, fleetEvidenceLedger, leaseOutstanding, nextRunnable, releaseStaleLeases } from "./fleet-machine.ts";
import { fleetAssignmentText } from "./fleet-execute.ts";

test("the registry has at least twenty distinct specialists", () => {
  assert.ok(SPECIALIST_COUNT >= 20);
  const ids = Object.keys(agentRegistry);
  assert.equal(new Set(ids).size, ids.length);
  for (const agent of Object.values(agentRegistry)) {
    assert.ok(agent.systemPrompt.includes("Unique mandate"));
    assert.ok(agent.toolScopes.length > 0);
    assert.ok(agent.systemPrompt.includes("Hard boundaries"));
  }
});

test("VelmBot delegates through the PM to a specialist and records the report once", () => {
  let fleet = createFleet({
    id: "wf-1",
    userId: "owner-1",
    surface: "owner",
    objective: "Research the pricing page and write the brief",
    now: 1_000,
  });
  const seen: string[] = [];
  for (let step = 0; step < 12 && fleet.state !== "completed"; step += 1) {
    const runnable = nextRunnable(fleet, 1_000 + step);
    assert.ok(runnable, "expected a runnable task");
    seen.push(runnable.role + ":" + runnable.agentId);
    fleet = claim(fleet, runnable.id, 1_000 + step);
    fleet = applyOutcome(fleet, runnable.id, { ok: true, result: "evidence:" + runnable.agentId }, 1_000 + step);
  }
  assert.equal(fleet.state, "completed");
  assert.equal(seen[0], "chief:velmbot");
  assert.equal(seen[1], "pm:project-manager");
  assert.equal(seen.at(-1), "report:velmbot");
  assert.ok(seen.some((item) => item.startsWith("specialist:research-gyre")));
  assert.equal(nextRunnable(fleet, 9_000), null);
  assert.equal(fleet.tasks.filter((item) => item.agentId === "research-gyre").length, 1);
});

test("a failed specialist retries once and does not create a second task", () => {
  let fleet = createFleet({
    id: "wf-2",
    userId: "owner-1",
    surface: "owner",
    objective: "literature",
    now: 0,
  });
  const first = nextRunnable(fleet, 0)!;
  fleet = claim(fleet, first.id, 0);
  fleet = applyOutcome(fleet, first.id, { ok: true, result: "framed" }, 0);
  const pm = nextRunnable(fleet, 10)!;
  fleet = claim(fleet, pm.id, 10);
  fleet = applyOutcome(fleet, pm.id, { ok: true, result: "planned" }, 10);
  const specialist = nextRunnable(fleet, 20)!;
  const before = fleet.tasks.length;
  fleet = claim(fleet, specialist.id, 20);
  fleet = applyOutcome(fleet, specialist.id, { ok: false, error: "tool timed out", retryable: true }, 20);
  assert.equal(fleet.tasks.length, before);
  assert.equal(nextRunnable(fleet, 21), null);
  const retried = nextRunnable(fleet, 20 + 8_000);
  assert.equal(retried?.id, specialist.id);
  fleet = claim(fleet, retried!.id, 30_000);
  fleet = applyOutcome(fleet, retried!.id, { ok: true, result: "recovered" }, 30_000);
  assert.equal(fleet.tasks.find((item) => item.id === specialist.id)?.attempts, 2);
});

test("quota exhaustion pauses the workflow and does not mark it complete", () => {
  let fleet = createFleet({
    id: "wf-3",
    userId: "owner-1",
    surface: "owner",
    objective: "status",
    now: 0,
  });
  const only = nextRunnable(fleet, 0)!;
  fleet = claim(fleet, only.id, 0);
  fleet = applyOutcome(fleet, only.id, { ok: false, error: "OpenRouter HTTP 429 rate limit" }, 0);
  assert.equal(fleet.state, "blocked");
  assert.match(fleet.pausedReason || "", /No paid model/);
  assert.equal(nextRunnable(fleet, 10_000), null);
});

test("an expired lease returns a running task to the queue", () => {
  let fleet = createFleet({
    id: "wf-4",
    userId: "owner-1",
    surface: "owner",
    objective: "status",
    now: 0,
  });
  const only = nextRunnable(fleet, 0)!;
  fleet = claim(fleet, only.id, 0);
  fleet = releaseStaleLeases(fleet, 120_000);
  assert.equal(fleet.tasks[0].state, "queued");
  assert.equal(nextRunnable(fleet, 120_000)?.id, only.id);
});

test("an expired lease stops after the maximum attempts", () => {
  let fleet = createFleet({
    id: "wf-5",
    userId: "owner-1",
    surface: "owner",
    objective: "status",
    now: 0,
  });
  const id = nextRunnable(fleet, 0)!.id;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const runnable = nextRunnable(fleet, attempt * 120_000);
    assert.equal(runnable?.id, id);
    fleet = claim(fleet, id, attempt * 120_000);
    fleet = releaseStaleLeases(fleet, attempt * 120_000 + 120_000);
  }
  assert.equal(fleet.tasks[0].state, "failed");
  assert.match(fleet.tasks[0].error || "", /maximum attempts/i);
  assert.equal(nextRunnable(fleet, 1_000_000), null);
});

test("orchestrator results are written onto the chief, PM, specialist, and report", () => {
  const fleet = createFleet({
    id: "wf-6",
    userId: "owner-1",
    surface: "owner",
    objective: "Research the pricing page and write the brief",
    now: 0,
  });
  const recorded = applyOrchestratorResult(fleet, {
    leadership: [
      { agentId: "velmbot", status: "completed", contribution: "framed" },
      { agentId: "project-manager", status: "completed", contribution: "planned" },
      { agentId: "velmbot", status: "completed", contribution: "reported" },
    ],
    specialists: fleet.tasks.filter((task) => task.role === "specialist").map((task) => ({
      agentId: task.agentId,
      status: "completed" as const,
      contribution: "evidence:" + task.agentId,
    })),
  }, 1_000);
  assert.equal(recorded.state, "completed");
  assert.equal(recorded.tasks.find((item) => item.role === "chief")?.result, "framed");
  assert.equal(recorded.tasks.find((item) => item.role === "pm")?.result, "planned");
  assert.equal(recorded.tasks.find((item) => item.agentId === "research-gyre")?.result, "evidence:research-gyre");
  assert.equal(recorded.tasks.find((item) => item.role === "report")?.result, "reported");
  assert.equal(recorded.tasks.length, fleet.tasks.length);
});

test("unmatched work is planned without a default specialist team", () => {
  const fleet = createFleet({
    id: "wf-unmatched",
    userId: "owner-1",
    surface: "owner",
    objective: "Prepare the weekly note.",
    now: 0,
  });
  assert.deepEqual(
    fleet.tasks.map((item) => item.role + ":" + item.agentId),
    ["chief:velmbot", "pm:project-manager", "report:velmbot"],
  );
  assert.deepEqual(fleet.tasks.find((item) => item.role === "report")?.dependsOn, ["wf-unmatched:pm"]);
  assert.match(fleet.tasks.find((item) => item.role === "chief")?.instructions || "", /No specialist has been contacted/);
  assert.match(fleet.tasks.find((item) => item.role === "pm")?.instructions || "", /No specialist matched/);
  assert.equal(fleet.tasks.some((item) => item.agentId === "research-gyre"), false);
});

test("QA reviews persisted results after another specialist fails", () => {
  let fleet = createFleet({
    id: "wf-qa",
    userId: "owner-1",
    surface: "owner",
    objective: "Review TypeScript API implementation and add regression tests.",
    now: 0,
  });
  const qa = fleet.tasks.find((item) => item.agentId === "qa-nadir");
  const others = fleet.tasks.filter((item) => item.role === "specialist" && item.agentId !== "qa-nadir");
  assert.ok(qa);
  assert.ok(others.length >= 1);
  assert.deepEqual(qa.dependsOn, others.map((item) => item.id));
  assert.ok(fleet.tasks.find((item) => item.role === "report")?.dependsOn.includes(qa.id));

  const seen: string[] = [];
  for (let step = 0; step < 8; step += 1) {
    const runnable = nextRunnable(fleet, 1_000 + step);
    assert.ok(runnable, "expected " + seen.join(","));
    seen.push(runnable.agentId);
    fleet = claim(fleet, runnable.id, 1_000 + step);
    const failThis = runnable.role === "specialist" && runnable.agentId !== "qa-nadir" && !seen.includes("failed");
    if (failThis) seen.push("failed");
    fleet = applyOutcome(
      fleet,
      runnable.id,
      failThis
        ? { ok: false, error: "tool timed out", retryable: false }
        : { ok: true, result: "evidence:" + runnable.agentId },
      1_000 + step,
    );
    if (runnable.agentId === "qa-nadir") break;
  }
  assert.equal(seen.at(-1), "qa-nadir");
  assert.ok(seen.indexOf("qa-nadir") > seen.indexOf("project-manager"));
  const failed = fleet.tasks.find((item) => item.state === "failed");
  assert.ok(failed);
  const ledger = fleetEvidenceLedger(fleet, fleet.tasks.find((item) => item.role === "report")?.id);
  assert.match(ledger, new RegExp(failed.agentId));
  assert.match(ledger, /state=failed/);
  assert.match(ledger, /tool timed out/);
  const prompt = fleetAssignmentText({
    userId: fleet.userId,
    taskId: "report",
    agentId: "velmbot",
    role: "report",
    instructions: fleet.tasks.find((item) => item.role === "report")?.instructions || "",
    objective: fleet.objective,
    surface: "owner",
    prior: [],
    ledger,
  });
  assert.match(prompt, /EVIDENCE LEDGER/);
  assert.match(prompt, /did not happen/);
  assert.match(prompt, /Do not mark missing work complete/);
  assert.notEqual(nextRunnable(fleet, 2_000)?.agentId, "qa-nadir");
});

test("a queued task still inside its backoff is not leased again", () => {
  const fleet = createFleet({
    id: "wf-7",
    userId: "owner-1",
    surface: "owner",
    objective: "status",
    now: 0,
  });
  const waiting = {
    ...fleet,
    state: "running" as const,
    tasks: fleet.tasks.map((task, index) => index === 0
      ? { ...task, state: "queued" as const, attempts: 1, leaseUntil: 60_000, error: "retry later" }
      : task),
  };
  const leased = leaseOutstanding(waiting, 1_000);
  assert.equal(leased.tasks[0]?.state, "queued");
  assert.equal(leased.tasks[0]?.attempts, 1);
  assert.equal(leased.tasks[0]?.leaseUntil, 60_000);
});
