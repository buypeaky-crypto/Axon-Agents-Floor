import assert from "node:assert/strict";
import test from "node:test";
import { createLocalMcpToolRuntime } from "./registry.cloudflare.ts";

test("Cloudflare runtime does not expose local filesystem or browser tools", () => {
  const runtime = createLocalMcpToolRuntime("tenant-a");
  assert.deepEqual(runtime.listTools({ tenantId: "tenant-a", agentId: "research-gyre", runId: "test" }), []);
  assert.throws(() => {
    // The Worker runtime must not silently execute local-only tools.
    void runtime.execute("memory.search", {}, { tenantId: "tenant-a", agentId: "research-gyre", runId: "test" });
  }, undefined);
});
