import { timingSafeEqual } from "node:crypto";
import { nextRunnable, type FleetTask, type FleetWorkflow } from "./fleet-machine.ts";
import { isDirectCoordinatorRequest, workSignals } from "./router.ts";
import { FLEET_SCHEDULE_EXPRESSION, nextScheduleWindow } from "./fleet-schedule.ts";

export type FleetIntent = "status" | "pause" | "resume" | "cancel" | "chat" | "clarify" | "work";
export type FleetDecision = { intent: FleetIntent; objective: string };
export type TaskDisplay = "queued" | "pending" | "running" | "retrying" | "paused" | "blocked" | "failed" | "completed" | "provisional" | "cancelled";
export type ReportReadiness = "not-ready" | "provisional" | "final";
export type WorkerRunMark = { startedAt: number | null; outcome: string };

const GREETING = /^(?:hi|hello|hey|hiya|yo|good morning|good afternoon|good evening|thanks|thank you)[!.?\s]*$/i;
const CAPABILITY = /\b(?:what can you do|what do you do|who are you|what is velmbot|what's velmbot|what is axon|what's axon|how does (?:the )?workforce work|what are your capabilities|tell me about (?:yourself|velmbot|axon|the workforce))\b/i;
const EXPLICIT_WORK = /^(?:please\s+)?(?:start|run|launch|open|begin)\s+(?:a\s+|the\s+)?(?:new\s+)?(?:workforce|workflow|team)\b[:\s-]*(.*)$/i;

export function secretMatches(supplied: string, expected: string): boolean {
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Bearer token only. Missing or wrong secrets never run the worker. */
export function isFleetWorkerAuthorized(request: Request, expectedSecret: string): boolean {
  const authorization = request.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim() ?? "";
  if (!expectedSecret || !bearer) return false;
  return secretMatches(bearer, expectedSecret);
}

/** Conversation stays in chat unless the existing router sees an actionable objective. */
export function classifyFleetMessage(message: string): FleetDecision {
  const text = message.trim();
  const lower = text.toLowerCase();
  if (/^(?:pause|pause the workforce|pause the team|pause work)\b/.test(lower)) return { intent: "pause", objective: text };
  if (/^(?:resume|resume the workforce|resume the team|resume work)\b/.test(lower)) return { intent: "resume", objective: text };
  if (/^(?:cancel|cancel the workforce|cancel the team|stop the workforce|stop the team)\b/.test(lower)) return { intent: "cancel", objective: text };
  if (
    /^(?:status|workforce status|fleet status|team status)\b/.test(lower)
    || /\b(?:what is the team working on|which tasks are queued|which tasks are running|what is blocking progress|what has been completed|what remains|last worker execution|next scheduled execution|how is the workforce|how's the workforce)\b/.test(lower)
  ) return { intent: "status", objective: text };
  const explicit = EXPLICIT_WORK.exec(text);
  if (explicit) {
    const objective = explicit[1].trim();
    return objective ? { intent: "work", objective } : { intent: "clarify", objective: text };
  }
  if (GREETING.test(text) || CAPABILITY.test(text) || isDirectCoordinatorRequest(text)) {
    return { intent: "chat", objective: text };
  }
  const signals = workSignals(text);
  if (signals.action) return { intent: "work", objective: text };
  return { intent: "clarify", objective: text };
}

export function conversationalReply(message: string, kind: "chat" | "clarify"): string {
  if (kind === "clarify") {
    return "I need a clearer objective before I start the workforce. This message does not launch the project manager or specialists. Say \"start the workforce:\" followed by the outcome you want, or ask for workforce status.";
  }
  if (GREETING.test(message.trim())) {
    return "Hello. I'm VelmBot. This is a conversation, not a workforce run. Ask me about Axon, ask for workforce status, or say \"start the workforce:\" and the objective when you want the team to keep working after you leave.";
  }
  return "I'm VelmBot, Axon's chief of staff. I can explain the workforce, read its saved status, or accept an explicit objective. A greeting or a question about what I can do does not create specialist tasks.";
}

export function isTerminalTask(task: FleetTask): boolean {
  if (task.state === "failed" || task.state === "cancelled") return true;
  return task.state === "completed" && Boolean((task.result || "").trim());
}

export function reportReadiness(workflow: FleetWorkflow): ReportReadiness {
  const others = workflow.tasks.filter((task) => task.role !== "report");
  if (others.length === 0) return "final";
  if (others.some((task) => !isTerminalTask(task))) return "not-ready";
  const qa = others.find((task) => task.agentId === "qa-nadir");
  const allSucceeded = others.every((task) => task.state === "completed" && Boolean((task.result || "").trim()));
  if (allSucceeded && (!qa || qa.state === "completed")) return "final";
  return "provisional";
}

export function selectRunnableTask(workflow: FleetWorkflow, now: number): FleetTask | null {
  if (workflow.state === "blocked" || workflow.state === "cancelled" || workflow.state === "completed" || workflow.state === "failed") {
    return null;
  }
  const candidate = nextRunnable(workflow, now);
  if (candidate && candidate.role !== "report") return candidate;
  const report = workflow.tasks.find((task) => task.role === "report");
  if (!report || report.role !== "report") return candidate?.role === "report" ? null : candidate;
  if (report.state !== "pending" && report.state !== "queued") return null;
  if (report.attempts >= report.maxAttempts) return null;
  if (report.leaseUntil !== null && report.leaseUntil > now) return null;
  if (reportReadiness(workflow) === "not-ready") return candidate?.role === "report" ? null : candidate;
  return report;
}

/** A task is running only while a worker holds an unexpired lease. */
export function taskDisplayState(task: FleetTask, now: number, workflow?: FleetWorkflow): TaskDisplay {
  if (task.state === "completed") {
    if (!(task.result || "").trim()) return "failed";
    if (task.role === "report" && ((task.result || "").startsWith("PROVISIONAL") || (workflow && reportReadiness(workflow) !== "final"))) {
      return "provisional";
    }
    return "completed";
  }
  if (task.state === "failed") return "failed";
  if (task.state === "cancelled") return "cancelled";
  if (task.state === "blocked") return "paused";
  if (task.state === "running") {
    if (task.leaseUntil !== null && task.leaseUntil > now) return "running";
    return task.attempts > 0 ? "retrying" : "queued";
  }
  const attempted = task.attempts > 0 || Boolean(task.error);
  if (attempted && task.attempts >= task.maxAttempts) return "failed";
  if (attempted) return "retrying";
  if (task.state === "pending" && workflow) {
    const unmet = task.dependsOn.some((id) => workflow.tasks.find((item) => item.id === id)?.state !== "completed");
    if (unmet) return "blocked";
  }
  if (task.state === "pending") return "pending";
  return "queued";
}

export function describeTask(task: FleetTask, now: number, workflow?: FleetWorkflow): string {
  const display = taskDisplayState(task, now, workflow);
  const parts = [`${task.role} ${task.agentId}: ${display}`];
  if (display === "running" && task.leaseUntil !== null) parts.push(`lease until ${new Date(task.leaseUntil).toISOString()}`);
  if (display === "retrying") {
    parts.push(task.leaseUntil !== null && task.leaseUntil > now
      ? `next retry ${new Date(task.leaseUntil).toISOString()}`
      : "eligible at the next scheduled wake");
    parts.push(`attempt ${task.attempts} of ${task.maxAttempts}`);
  }
  if (task.lastAttemptAt) parts.push(`last attempt ${new Date(task.lastAttemptAt).toISOString()}`);
  if (task.error && display !== "completed" && display !== "provisional") parts.push(task.error.slice(0, 180));
  if (task.result && (display === "completed" || display === "provisional")) parts.push(task.result.slice(0, 280));
  return parts.join(" — ");
}

export function workflowDisplayState(workflow: FleetWorkflow, now: number): TaskDisplay | FleetWorkflow["state"] {
  if (workflow.state === "cancelled") return "cancelled";
  if (workflow.state === "blocked") return "paused";
  const displays = workflow.tasks.map((task) => taskDisplayState(task, now, workflow));
  if (displays.some((item) => item === "running")) return "running";
  if (displays.length > 0 && displays.every((item) => item === "completed")) return "completed";
  if (displays.some((item) => item === "retrying")) return "retrying";
  if (displays.some((item) => item === "failed") && !displays.some((item) => item === "queued" || item === "pending" || item === "blocked" || item === "running" || item === "retrying")) {
    return "failed";
  }
  return "queued";
}

export function scheduleDisclosure(
  now: number,
  runs: { lastAttempt: WorkerRunMark | null; lastSuccess: WorkerRunMark | null },
): string {
  const window = nextScheduleWindow(now);
  const prediction = `Next scheduled wake is a prediction, not a recorded execution: ${new Date(window.earliest).toISOString()} to ${new Date(window.latest).toISOString()} (${FLEET_SCHEDULE_EXPRESSION}). The worker is not an always-on process.`;
  if (!runs.lastAttempt?.startedAt) {
    return `Last attempted worker execution: none. The worker has not executed. ${prediction}`;
  }
  const attempted = `Last attempted worker execution: ${new Date(runs.lastAttempt.startedAt).toISOString()} (${runs.lastAttempt.outcome}).`;
  const meaning = runs.lastAttempt.outcome === "idle"
    ? "That execution found no eligible task."
    : runs.lastAttempt.outcome === "completed"
      ? "That execution claimed and processed a task."
      : runs.lastAttempt.outcome === "failed"
        ? "That execution failed before a result was saved."
        : runs.lastAttempt.outcome === "retry"
          ? "That execution recorded a retryable failure."
          : runs.lastAttempt.outcome === "paused"
            ? "That execution paused work for free-provider quota."
            : "That execution did not claim a task.";
  const success = runs.lastSuccess?.startedAt
    ? `Last successful task processing: ${new Date(runs.lastSuccess.startedAt).toISOString()}.`
    : "Last successful task processing: none recorded.";
  return [attempted, meaning, success, prediction].join(" ");
}

function reportLines(workflow: FleetWorkflow, now: number): string {
  const readiness = reportReadiness(workflow);
  const report = workflow.tasks.find((task) => task.role === "report");
  if (readiness === "not-ready") {
    const open = workflow.tasks
      .filter((task) => task.role !== "report" && !isTerminalTask(task))
      .map((task) => `${task.agentId} ${taskDisplayState(task, now, workflow)}`);
    return `Report: provisional view only. Not a final deliverable. Unresolved: ${open.join(", ") || "none"}. No QA approval is claimed.`;
  }
  if (readiness === "provisional") {
    const failed = workflow.tasks.filter((task) => task.role !== "report" && task.state === "failed").map((task) => task.agentId);
    return `Report: provisional. Failed or unvalidated: ${failed.join(", ") || "see tasks"}. No QA approval is claimed unless qa-nadir completed. ${report ? describeTask(report, now, workflow) : "The report has not been written yet."}`;
  }
  return `Report: final. ${report ? describeTask(report, now, workflow) : "No report task."}`;
}

export function formatFleetReply(input: {
  intent: "accepted" | "status" | "pause" | "resume" | "cancel";
  workflows: FleetWorkflow[];
  now: number;
  lastAttempt: WorkerRunMark | null;
  lastSuccess: WorkerRunMark | null;
  created?: boolean;
}): string {
  const lead = input.intent === "accepted"
    ? (input.created
      ? "Accepted. The workforce has this objective. You can close the chat; queued work stays in the database."
      : "This objective is already stored. I did not start a second copy.")
    : input.intent === "pause"
      ? "Paused. No further tasks will be claimed until you resume the workforce."
      : input.intent === "resume"
        ? "Resumed. Eligible tasks return to the queue for the next worker wake."
        : input.intent === "cancel"
          ? "Cancelled. Open workforce objectives for this chat surface were stopped."
          : "Workforce status.";
  const body = input.workflows.length === 0
    ? "No workforce objectives are stored for this surface."
    : input.workflows.map((workflow) => {
      const displays = workflow.tasks.map((task) => taskDisplayState(task, input.now, workflow));
      const count = (name: TaskDisplay) => displays.filter((item) => item === name).length;
      const assigned = workflow.tasks.filter((task) => task.role === "specialist").map((task) => task.agentId);
      const hasPm = workflow.tasks.some((task) => task.role === "pm");
      const tasks = workflow.tasks.map((task) => describeTask(task, input.now, workflow)).join("\n");
      return [
        `Objective: ${workflow.objective.slice(0, 180)}`,
        `Workflow ${workflow.id} is ${workflowDisplayState(workflow, input.now)}.`,
        hasPm
          ? (assigned.length > 0
            ? `Assigned specialists: ${assigned.join(", ")}.`
            : "Assigned specialists: none. No default team was created.")
          : "Direct VelmBot task. No project manager or specialist was assigned.",
        `Completed ${count("completed")}. Queued ${count("queued")}. Running ${count("running")}. Retrying ${count("retrying")}. Paused ${count("paused")}. Blocked ${count("blocked")}. Failed ${count("failed")}.`,
        reportLines(workflow, input.now),
        tasks,
      ].join("\n");
    }).join("\n\n");
  return [lead, body, scheduleDisclosure(input.now, { lastAttempt: input.lastAttempt, lastSuccess: input.lastSuccess })].join("\n\n");
}
