import { createHash } from "node:crypto";

/** Stable opaque directory key; the raw tenant identity is never used as a path. */
export function tenantStorageKey(tenantId: string): string {
  if (!tenantId.trim() || tenantId.length > 200) {
    throw new Error("A valid tenant identity is required.");
  }
  return createHash("sha256").update(tenantId).digest("hex").slice(0, 32);
}
