import assert from "node:assert/strict";
import test from "node:test";
import { createLocalMcpToolRuntime } from "./registry.cloudflare.ts";

test("Cloudflare runtime does not expose local filesystem or browser tools", async () => {
  const runtime = createLocalMcpToolRuntime("tenant-a");
  const context = { tenantId: "tenant-a", agentId: "research-gyre", runId: "test" };
  assert.deepEqual(runtime.listTools(context), []);
  await assert.rejects(
    runtime.execute("memory.search", {}, context),
    /unavailable in the Cloudflare Worker runtime/,
  );
});
