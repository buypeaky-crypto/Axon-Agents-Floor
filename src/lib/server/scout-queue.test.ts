import assert from "node:assert/strict";
import test from "node:test";
import { isScoutWorkerAuthorized, scoutWakeupId, SCOUT_INTERVAL_MS } from "./scout-queue.server.ts";

test("scout wake-up IDs deduplicate requests within a six-hour window", () => {
  const first = new Date("2026-12-17T00:01:00.000Z").getTime();
  const second = first + 5 * 60 * 60 * 1000;
  const next = first + SCOUT_INTERVAL_MS + 1;
  assert.equal(scoutWakeupId(first), scoutWakeupId(second));
  assert.notEqual(scoutWakeupId(first), scoutWakeupId(next));
});

test("scout worker authorization fails closed in production without a secret", () => {
  const open = new Request("https://axon.example/api/scout/worker");
  assert.equal(isScoutWorkerAuthorized(open, "", true), false);
  assert.equal(isScoutWorkerAuthorized(open, "", false), true);
  const signed = new Request("https://axon.example/api/scout/worker", { headers: { "x-axon-scout": "correct-secret" } });
  assert.equal(isScoutWorkerAuthorized(signed, "correct-secret", true), true);
  assert.equal(isScoutWorkerAuthorized(signed, "wrong-secret", true), false);
});


test("scout worker accepts the legacy query secret and scheduler Bearer authorization", () => {
  const legacy = new Request("https://axon.example/api/scout/tick?secret=shared-secret");
  assert.equal(isScoutWorkerAuthorized(legacy, "shared-secret", true), true);
  const scheduler = new Request("https://axon.example/api/scout/worker", {
    headers: { authorization: "Bearer shared-secret" },
  });
  assert.equal(isScoutWorkerAuthorized(scheduler, "shared-secret", true), true);
});
