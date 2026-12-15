import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const tenantId = process.env.AXON_TENANT_ID?.trim();
if (!tenantId || tenantId.length > 200) {
  process.stderr.write("Set AXON_TENANT_ID to a stable local tenant key before initializing the MCP policy.\n");
  process.exitCode = 1;
} else {
  const key = createHash("sha256").update(tenantId).digest("hex").slice(0, 32);
  const directory = resolve(process.cwd(), ".axon", "tenants", key);
  const path = resolve(directory, "mcp-policy.json");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (existsSync(path)) {
    process.stderr.write("Policy already exists; refusing to overwrite tenant grants: " + path + "\n");
    process.exitCode = 1;
  } else {
    const policy = { schemaVersion: 1, tenantId, agents: {} };
    writeFileSync(path, JSON.stringify(policy, null, 2) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
    process.stdout.write("Created deny-by-default tenant policy at " + path + "\n");
    process.stdout.write("Edit this file to grant exact tools, agents, repositories, URL hosts and workspace paths.\n");
  }
}
