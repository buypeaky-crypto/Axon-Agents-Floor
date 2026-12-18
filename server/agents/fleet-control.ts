import { timingSafeEqual } from "node:crypto";
import type { FleetTask, FleetWorkflow } from "./fleet-machine.ts";
import { FLEET_SCHEDULE_EXPRESSION, nextScheduleWindow } from "./fleet-schedule.ts";

export type FleetIntent = "status" | "pause" | "resume" | "cancel" | "work";
export type TaskDisplay = "queued" | "pending" | "executing" | "retrying" | "paused" | "failed" | "completed" | "cancelled";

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

export function classifyFleetMessage(message: string): FleetIntent {
  const text = message.trim().toLowerCase();
  if (/^(pause|pause the workforce|pause the team|pause work)\b/.test(text)) return "pause";
  if (/^(resume|resume the workforce|resume the team|resume work)\b/.test(text)) return "resume";
  if (/^(cancel|cancel the workforce|cancel the team|stop the workforce|stop the team)\b/.test(text)) return "cancel";
  if (
    /^(status|workforce status|fleet status|team status)\b/.test(text)
    || /\b(what is the team working on|which tasks are queued|which tasks are running|what is blocking progress|what has been completed|what remains|last worker execution|next scheduled execution)\b/.test(text)
  ) return "status";
  return "work";
}

/** A task is executing only while a worker holds an unexpired lease. */
export function taskDisplayState(task: FleetTask, now: number): TaskDisplay {
  if (task.state === "running") {
    return task.leaseUntil !== null && task.leaseUntil > now ? "executing" : "queued";
  }
  if (task.state === "queued" && task.leaseUntil !== null && task.leaseUntil > now) return "retrying";
  if (task.state === "blocked") return "paused";
  if (task.state === "pending") return "pending";
  if (task.state === "failed") return "failed";
  if (task.state === "completed") return "completed";
  if (task.state === "cancelled") return "cancelled";
  return "queued";
}

export function describeTask(task: FleetTask, now: number): string {
  const display = taskDisplayState(task, now);
  const parts = [`${task.role} ${task.agentId}: ${display}`];
  if (display === "executing" && task.leaseUntil !== null) {
    parts.push(`lease until ${new Date(task.leaseUntil).toISOString()}`);
  }
  if (task.error && display !== "completed") parts.push(task.error.slice(0, 160));
  if (task.result && display === "completed") parts.push(task.result.slice(0, 280));
  return parts.join(" — ");
}

export function scheduleDisclosure(now: number, lastRun: { startedAt: number | null; outcome: string } | null): string {
  const window = nextScheduleWindow(now);
  const last = lastRun?.startedAt
    ? `Last worker execution: ${new Date(lastRun.startedAt).toISOString()} (${lastRun.outcome}).`
    : "Last worker execution: none recorded yet.";
  return [
    last,
    `Next scheduled window: ${new Date(window.earliest).toISOString()} to ${new Date(window.latest).toISOString()} (${FLEET_SCHEDULE_EXPRESSION}).`,
    "This is a scheduled wake, not an always-on process. On the free Hobby plan the worker runs at most every 15 minutes, and Vercel may place that wake anywhere inside a 15-minute jitter window. No fleet task runs between wakes.",
  ].join(" ");
}

export function formatFleetReply(input: {
  intent: "accepted" | "status" | "pause" | "resume" | "cancel";
  workflows: FleetWorkflow[];
  now: number;
  lastRun: { startedAt: number | null; outcome: string } | null;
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
      const tasks = workflow.tasks.map((task) => describeTask(task, input.now)).join("\n");
      return `Objective: ${workflow.objective.slice(0, 180)}\nWorkflow ${workflow.id} is ${workflow.state}.\n${tasks}`;
    }).join("\n\n");
  return [lead, body, scheduleDisclosure(input.now, input.lastRun)].join("\n\n");
}
