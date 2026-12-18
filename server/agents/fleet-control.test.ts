import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createFleet } from "./fleet-machine.ts";
import {
  classifyFleetMessage,
  describeTask,
  formatFleetReply,
  isFleetWorkerAuthorized,
  taskDisplayState,
} from "./fleet-control.ts";
import { nextScheduleWindow } from "./fleet-schedule.ts";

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

test("status questions are not treated as new objectives", () => {
  assert.equal(classifyFleetMessage("What is the team working on?"), "status");
  assert.equal(classifyFleetMessage("workforce status"), "status");
  assert.equal(classifyFleetMessage("pause the workforce"), "pause");
  assert.equal(classifyFleetMessage("resume the team"), "resume");
  assert.equal(classifyFleetMessage("cancel the workforce"), "cancel");
  assert.equal(classifyFleetMessage("Research the pricing page and write the brief"), "work");
});

test("an expired lease is not reported as executing", () => {
  const fleet = createFleet({
    id: "wf-display",
    userId: "owner-1",
    surface: "owner",
    objective: "status",
    now: 0,
  });
  const task = { ...fleet.tasks[0], state: "running" as const, leaseUntil: 1_000, attempts: 1 };
  assert.equal(taskDisplayState(task, 1_500), "queued");
  assert.equal(taskDisplayState({ ...task, leaseUntil: 2_000 }, 1_500), "executing");
  assert.match(describeTask(task, 1_500), /queued/);
  assert.doesNotMatch(describeTask(task, 1_500), /executing/);
});

test("the schedule disclosure does not claim an always-on process", () => {
  const fleet = createFleet({
    id: "wf-copy",
    userId: "owner-1",
    surface: "owner",
    objective: "Research the pricing page and write the brief",
    now: 0,
  });
  const reply = formatFleetReply({
    intent: "accepted",
    workflows: [fleet],
    now: 1_000,
    lastRun: null,
    created: true,
  });
  assert.match(reply, /not an always-on process/);
  assert.match(reply, /15 minutes/);
  assert.match(reply, /none recorded yet/);
  const window = nextScheduleWindow(1_000);
  assert.ok(window.latest - window.earliest === 15 * 60 * 1000);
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
