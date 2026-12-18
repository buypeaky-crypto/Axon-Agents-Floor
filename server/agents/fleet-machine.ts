import { createHash } from "node:crypto";
import { routeTask } from "./router.ts";
import { quotaExhausted } from "./runtime-env.ts";

export const FLEET_STATES = ["pending", "queued", "running", "blocked", "completed", "failed", "cancelled"] as const;
export type FleetState = (typeof FLEET_STATES)[number];

export type FleetTask = {
  id: string;
  workflowId: string;
  agentId: string;
  role: "chief" | "pm" | "specialist" | "report";
  title: string;
  instructions: string;
  state: FleetState;
  dependsOn: string[];
  attempts: number;
  maxAttempts: number;
  leaseUntil: number | null;
  lastAttemptAt?: number | null;
  result: string | null;
  error: string | null;
  idempotencyKey: string;
};

export type FleetWorkflow = {
  id: string;
  userId: string;
  surface: "owner" | "customer";
  objective: string;
  idempotencyKey: string;
  state: FleetState;
  pausedReason: string | null;
  tasks: FleetTask[];
};

export type TaskOutcome =
  | { ok: true; result: string }
  | { ok: false; error: string; retryable?: boolean };

const LEASE_MS = 60_000;

export function fleetIdempotencyKey(userId: string, objective: string): string {
  return createHash("sha256").update(`${userId}\n${objective.trim()}`).digest("hex").slice(0, 32);
}

export function createFleet(input: {
  id: string;
  userId: string;
  surface: "owner" | "customer";
  objective: string;
  now: number;
}): FleetWorkflow {
  const decision = routeTask(input.objective);
  const tasks: FleetTask[] = [];
  const chiefId = `${input.id}:chief`;
  tasks.push(task(
    input.id,
    chiefId,
    "velmbot",
    "chief",
    "Frame the objective",
    chiefInstructions(input.objective),
    [],
    0,
  ));
  if (decision.routeMode !== "direct") {
    const pmId = `${input.id}:pm`;
    const assigned = decision.selectedAgents;
    tasks.push(task(
      input.id,
      pmId,
      "project-manager",
      "pm",
      "Plan and assign",
      pmInstructions(input.objective, assigned),
      [chiefId],
      1,
    ));
    const implementation = assigned.filter((agentId) => agentId !== "qa-nadir");
    const implementationIds = implementation.map((agentId, index) => {
      const id = `${input.id}:${agentId}`;
      tasks.push(task(
        input.id,
        id,
        agentId,
        "specialist",
        `Execute ${agentId}`,
        specialistInstructions(agentId, input.objective),
        [pmId],
        index + 2,
      ));
      return id;
    });
    const specialistIds = [...implementationIds];
    if (assigned.includes("qa-nadir")) {
      const qaId = `${input.id}:qa-nadir`;
      tasks.push(task(
        input.id,
        qaId,
        "qa-nadir",
        "specialist",
        "Review persisted specialist results",
        specialistInstructions("qa-nadir", input.objective),
        implementationIds.length > 0 ? implementationIds : [pmId],
        implementationIds.length + 2,
      ));
      specialistIds.push(qaId);
    }
    tasks.push(task(
      input.id,
      `${input.id}:report`,
      "velmbot",
      "report",
      "Report persisted results",
      reportInstructions(input.objective),
      specialistIds.length > 0 ? specialistIds : [pmId],
      specialistIds.length + 3,
    ));
  }
  tasks[0].state = "queued";
  return {
    id: input.id,
    userId: input.userId,
    surface: input.surface,
    objective: input.objective,
    idempotencyKey: fleetIdempotencyKey(input.userId, input.objective),
    state: "queued",
    pausedReason: null,
    tasks,
  };
}

function chiefInstructions(objective: string): string {
  return [
    "Role: VelmBot, Chief of Staff. No specialist has been contacted.",
    "Frame the outcome, constraints, risks, and definition of done.",
    "Do not invent specialist results, tool receipts, or a claim that work is already complete.",
    `Objective: ${objective}`,
  ].join("\n");
}

function pmInstructions(objective: string, assigned: string[]): string {
  const team = assigned.length > 0
    ? `Assigned specialists already chosen (do not add, duplicate, or rename them): ${assigned.join(", ")}.`
    : "No specialist matched this objective. Do not invent a default team of Research Gyre, Code Meridian, or QA Nadir. State the missing capability and the owner decision required.";
  return [
    "Role: Northstar PM. Turn the Chief of Staff result into one plan for the assigned specialists only.",
    team,
    "Name the dependency, acceptance check, and blocker for each assigned specialist. Do not perform their work and do not mark it complete.",
    `Objective: ${objective}`,
  ].join("\n");
}

function specialistInstructions(agentId: string, objective: string): string {
  const boundary = agentId === "qa-nadir"
    ? "Review only persisted specialist results. Do not claim a test ran unless a tool receipt is in the context."
    : "Execute only your own discipline. Use the Chief of Staff frame and the PM plan. Do not speak for another specialist.";
  return [
    `Role: ${agentId}.`,
    boundary,
    "Return evidence, errors, and what is still unknown. Do not claim an action that has no receipt.",
    `Objective: ${objective}`,
  ].join("\n");
}

function reportInstructions(objective: string): string {
  return [
    "Role: VelmBot final report.",
    "Use only the evidence ledger. State what completed, what failed or is missing, and any blocker.",
    "Do not claim QA approval unless qa-nadir has a persisted completed result.",
    "Do not add a specialist who is absent from the ledger.",
    `Objective: ${objective}`,
  ].join("\n");
}

/** Persisted task records only. This is the evidence a later role is allowed to cite. */
export function fleetEvidenceLedger(workflow: FleetWorkflow, omitTaskId?: string): string {
  return workflow.tasks
    .filter((item) => item.id !== omitTaskId)
    .map((item) => {
      const body = (item.result || "").trim()
        ? "result=" + (item.result || "").trim().slice(0, 400)
        : item.error
          ? "error=" + item.error.slice(0, 200)
          : "result=none";
      return `${item.role}:${item.agentId} state=${item.state} attempts=${item.attempts} ${body}`;
    })
    .join("\n")
    .slice(0, 3_500);
}

function task(
  workflowId: string,
  id: string,
  agentId: string,
  role: FleetTask["role"],
  title: string,
  instructions: string,
  dependsOn: string[],
  order: number,
): FleetTask {
  return {
    id,
    workflowId,
    agentId,
    role,
    title,
    instructions,
    state: "pending",
    dependsOn,
    attempts: 0,
    maxAttempts: 3,
    leaseUntil: null,
    result: null,
    error: null,
    idempotencyKey: `${role}:${agentId}:${order}`,
  };
}

function upstreamSettled(workflow: FleetWorkflow, taskItem: FleetTask): boolean {
  return taskItem.dependsOn.every((id) => {
    const dependency = workflow.tasks.find((item) => item.id === id);
    if (!dependency) return false;
    if (dependency.state === "completed") return true;
    const mayUseTerminalFailure = taskItem.role === "report" || taskItem.agentId === "qa-nadir";
    return mayUseTerminalFailure && (dependency.state === "failed" || dependency.state === "cancelled");
  });
}

export function releaseStaleLeases(workflow: FleetWorkflow, now: number): FleetWorkflow {
  return {
    ...workflow,
    tasks: workflow.tasks.map((item) => {
      if (item.state !== "running" || item.leaseUntil === null || item.leaseUntil > now) return item;
      if (item.attempts >= item.maxAttempts) {
        return {
          ...item,
          state: "failed",
          leaseUntil: null,
          error: "Lease expired after the maximum attempts. The task was not retried.",
        };
      }
      return { ...item, state: "queued", leaseUntil: null, error: "Lease expired. The task returns to the queue." };
    }),
  };
}

export function recoverWorkflow(workflow: FleetWorkflow, now: number): FleetWorkflow {
  const released = releaseStaleLeases(workflow, now);
  if (released.state === "blocked" || released.state === "cancelled" || released.state === "completed") return released;
  if (released.tasks.some((item) => item.state === "failed") && !nextRunnable(released, now)) {
    return { ...released, state: "failed" };
  }
  return released;
}

export function nextRunnable(workflow: FleetWorkflow, now: number): FleetTask | null {
  if (workflow.state === "blocked" || workflow.state === "cancelled" || workflow.state === "completed" || workflow.state === "failed") return null;
  const released = releaseStaleLeases(workflow, now);
  const ready = released.tasks.filter((item) => (
    (item.state === "queued" || item.state === "pending")
    && upstreamSettled(released, item)
    && (item.leaseUntil === null || item.leaseUntil <= now)
  ));
  return ready.sort((a, b) => a.idempotencyKey.localeCompare(b.idempotencyKey))[0] ?? null;
}

export function claim(workflow: FleetWorkflow, taskId: string, now: number): FleetWorkflow {
  return {
    ...workflow,
    state: "running",
    tasks: workflow.tasks.map((item) => (
      item.id === taskId
        ? { ...item, state: "running", attempts: item.attempts + 1, leaseUntil: now + LEASE_MS, error: null }
        : item
    )),
  };
}

export function applyOutcome(workflow: FleetWorkflow, taskId: string, outcome: TaskOutcome, now: number): FleetWorkflow {
  const current = workflow.tasks.find((item) => item.id === taskId);
  if (!current) return workflow;
  let nextTask: FleetTask;
  let pausedReason = workflow.pausedReason;
  let state = workflow.state;
  if (outcome.ok) {
    nextTask = { ...current, state: "completed", result: outcome.result, error: null, leaseUntil: null };
  } else if (quotaExhausted(outcome.error)) {
    nextTask = { ...current, state: "blocked", error: outcome.error, leaseUntil: null };
    pausedReason = "Free-model quota is exhausted. Work is paused. No paid model was used.";
    state = "blocked";
  } else if (outcome.retryable !== false && current.attempts < current.maxAttempts) {
    const delay = Math.min(15 * 60_000, 1_000 * 2 ** current.attempts);
    nextTask = { ...current, state: "queued", error: outcome.error, leaseUntil: now + delay };
  } else {
    nextTask = { ...current, state: "failed", error: outcome.error, leaseUntil: null };
  }
  const tasks = workflow.tasks.map((item) => (item.id === taskId ? nextTask : item));
  const refreshed = { ...workflow, tasks, pausedReason, state };
  if (state === "blocked") return refreshed;
  if (tasks.every((item) => item.state === "completed")) return { ...refreshed, state: "completed", pausedReason: null };
  if (tasks.some((item) => item.state === "failed") && !nextRunnable(refreshed, now)) {
    return { ...refreshed, state: "failed" };
  }
  return { ...refreshed, state: tasks.some((item) => item.state === "running" || item.state === "queued") ? "running" : refreshed.state };
}

export function backoffReady(taskItem: FleetTask, now: number): boolean {
  return taskItem.leaseUntil === null || taskItem.leaseUntil <= now;
}

export type RecordedRun = {
  agentId: string;
  status: "completed" | "failed";
  contribution?: string;
  error?: string;
};

/** Lease every unfinished task for this invocation. Completed work is not leased again. */
export function leaseOutstanding(workflow: FleetWorkflow, now: number): FleetWorkflow {
  const recovered = recoverWorkflow(workflow, now);
  if (recovered.state === "completed" || recovered.state === "cancelled" || recovered.state === "blocked" || recovered.state === "failed") {
    return recovered;
  }
  const tasks = recovered.tasks.map((item) => {
    if (item.state !== "queued" && item.state !== "pending") return item;
    if (item.leaseUntil !== null && item.leaseUntil > now) return item;
    if (item.attempts >= item.maxAttempts) {
      return { ...item, state: "failed" as const, leaseUntil: null, error: "Maximum attempts reached. The task was not leased again." };
    }
    return { ...item, state: "running" as const, attempts: item.attempts + 1, leaseUntil: now + LEASE_MS, error: null };
  });
  const leased = { ...recovered, state: "running" as const, tasks };
  if (
    tasks.some((item) => item.state === "failed")
    && !tasks.some((item) => item.state === "running" || item.state === "queued" || item.state === "pending")
  ) {
    return { ...leased, state: "failed" };
  }
  return leased;
}

/** Write the orchestrator result onto the matching fleet tasks. Does not create a second task. */
export function applyOrchestratorResult(
  workflow: FleetWorkflow,
  input: { leadership: RecordedRun[]; specialists: RecordedRun[] },
  now: number,
): FleetWorkflow {
  const velmbot = input.leadership.filter((run) => run.agentId === "velmbot");
  const pm = input.leadership.find((run) => run.agentId === "project-manager");
  let next = workflow;
  for (const task of workflow.tasks) {
    const run = task.role === "chief"
      ? velmbot[0]
      : task.role === "pm"
        ? pm
        : task.role === "report"
          ? (velmbot.length > 1 ? velmbot[velmbot.length - 1] : undefined)
          : input.specialists.find((item) => item.agentId === task.agentId);
    if (!run) {
      next = applyOutcome(next, task.id, {
        ok: false,
        error: "No orchestrator result was recorded for this task.",
        retryable: true,
      }, now);
      continue;
    }
    const text = (run.contribution || "").trim();
    if (run.status === "completed" && text) {
      next = applyOutcome(next, task.id, { ok: true, result: text }, now);
    } else {
      const error = run.error || "The orchestrator recorded a failed result.";
      next = applyOutcome(next, task.id, { ok: false, error, retryable: !quotaExhausted(error) }, now);
    }
  }
  return next;
}
