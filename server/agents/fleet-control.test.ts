import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createFleet } from "./fleet-machine.ts";
import {
  classifyFleetMessage,
  conversationalReply,
  describeTask,
  formatFleetReply,
  isFleetWorkerAuthorized,
  reportReadiness,
  selectRunnableTask,
  taskDisplayState,
} from "./fleet-control.ts";

test("fleet worker authorization fails closed without a bearer secret", () => {
  const open = new Request("https://axon.example/api/fleet/tick");
  const query = new Request("https://axon.example/api/fleet/tick?secret=shared-secret");
  const header = new Request("https://axon.example/api/fleet/tick", {
    headers: { "x-axon-fleet": "shared-secret" },
  });
  const bearer = new Request("https://axon.example/api/fleet/tick", {
    headers: { authorization: "Bearer shared-secret" },
  });
  assert.equal(isFleetWorkerAuthorized(open, ""), false);
  assert.equal(isFleetWorkerAuthorized(open, "shared-secret"), false);
  assert.equal(isFleetWorkerAuthorized(query, "shared-secret"), false);
  assert.equal(isFleetWorkerAuthorized(header, "shared-secret"), false);
  assert.equal(isFleetWorkerAuthorized(bearer, "shared-secret"), true);
  assert.equal(isFleetWorkerAuthorized(bearer, "other-secret"), false);
});

test("ordinary conversation does not become a workforce objective", () => {
  assert.equal(classifyFleetMessage("hi").intent, "chat");
  assert.equal(classifyFleetMessage("hello").intent, "chat");
  assert.equal(classifyFleetMessage("good morning").intent, "chat");
  assert.equal(classifyFleetMessage("what can you do?").intent, "chat");
  assert.equal(classifyFleetMessage("what is VelmBot?").intent, "chat");
  assert.equal(classifyFleetMessage("What is the team working on?").intent, "status");
  assert.equal(classifyFleetMessage("workforce status").intent, "status");
  assert.equal(classifyFleetMessage("the pricing page").intent, "clarify");
  assert.match(conversationalReply("hi", "chat"), /conversation, not a workforce run/);
  assert.equal(classifyFleetMessage("Research the pricing page and write the brief").intent, "work");
  assert.equal(classifyFleetMessage("start the workforce: research the pricing page").intent, "work");
  assert.equal(classifyFleetMessage("start the workforce: research the pricing page").objective, "research the pricing page");
  assert.equal(classifyFleetMessage("start the workforce").intent, "clarify");
});

test("a timeout is a retry, not a completed or merely queued task", () => {
  const fleet = createFleet({
    id: "wf-display",
    userId: "owner-1",
    surface: "owner",
    objective: "Research the pricing page, test the brief, and write the result",
    now: 0,
  });
  const task = {
    ...fleet.tasks.find((item) => item.agentId === "qa-nadir")!,
    state: "queued" as const,
    attempts: 1,
    leaseUntil: 500,
    lastAttemptAt: 100,
    error: "The operation was aborted due to timeout",
    result: null,
  };
  assert.equal(taskDisplayState(task, 1_500, fleet), "retrying");
  assert.match(describeTask(task, 1_500, fleet), /retrying/);
  assert.match(describeTask(task, 1_500, fleet), /timeout/);
  assert.doesNotMatch(describeTask(task, 1_500, fleet), /completed/);
  assert.equal(taskDisplayState({ ...task, state: "running", leaseUntil: 2_000 }, 1_500, fleet), "running");
  assert.equal(taskDisplayState({ ...task, state: "completed", result: "", error: null }, 1_500, fleet), "failed");
});

test("a final report waits until required work, including QA, is terminal", () => {
  const fleet = createFleet({
    id: "wf-report",
    userId: "owner-1",
    surface: "owner",
    objective: "Research the pricing page, test the brief, and write the result",
    now: 0,
  });
  const tasks = fleet.tasks.map((task) => {
    if (task.agentId === "qa-nadir") {
      return { ...task, state: "queued" as const, attempts: 1, error: "The operation was aborted due to timeout", leaseUntil: 500 };
    }
    if (task.role === "report") return task;
    return { ...task, state: "completed" as const, result: "done" };
  });
  const open = { ...fleet, tasks };
  assert.equal(reportReadiness(open), "not-ready");
  assert.notEqual(selectRunnableTask(open, 2_000)?.role, "report");
  const reply = formatFleetReply({
    intent: "status",
    workflows: [open],
    now: 2_000,
    lastAttempt: null,
    lastSuccess: null,
  });
  assert.match(reply, /provisional view only/);
  assert.match(reply, /No QA approval is claimed/);
  assert.match(reply, /The worker has not executed/);
  const done = {
    ...fleet,
    tasks: fleet.tasks.map((task) => task.role === "report"
      ? task
      : { ...task, state: "completed" as const, result: "done:" + task.agentId }),
  };
  assert.equal(reportReadiness(done), "final");
  assert.equal(selectRunnableTask(done, 2_000)?.role, "report");
});

test("the scout schedule stays beside the fleet schedule", () => {
  const config = JSON.parse(readFileSync(new URL("../../vercel.json", import.meta.url), "utf8")) as {
    schedules: Record<string, { schedule: string; path: string }>;
  };
  assert.equal(config.schedules["axon-scout-worker"].path, "/api/scout/tick?worker=1");
  assert.equal(config.schedules["axon-scout-worker"].schedule, "0 */6 * * *");
  assert.equal(config.schedules["axon-fleet-worker"].schedule, "*/15 * * * *");
  assert.equal(config.schedules["axon-fleet-worker"].path, "/api/fleet/tick");
});

test("chat acceptance does not call the synchronous orchestrator", () => {
  const source = readFileSync(new URL("../../src/lib/server/velmbot.server.ts", import.meta.url), "utf8");
  assert.equal(source.includes("runWeightedOrchestrator"), false);
  assert.equal(source.includes("acceptFleetObjective"), true);
  assert.equal(source.includes("runFleetTick"), false);
});
