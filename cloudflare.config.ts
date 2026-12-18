import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

const hyperdriveId = process.env.AXON_HYPERDRIVE_ID?.trim();
if (!hyperdriveId) {
  throw new Error(
    "AXON_HYPERDRIVE_ID is required. Create a dedicated Hyperdrive configuration for Axon's existing Neon database before building or deploying.",
  );
}

export default defineConfig({
  worker: {
    name: "axon-agents-floor",
    entrypoint,
    compatibilityDate: "2026-12-18",
    observability: { enabled: true },
    env: {
      AXON_RUNTIME_TARGET: "cloudflare",
      HYPERDRIVE: bindings.hyperdrive({ id: hyperdriveId }),
    },
    triggers: [
      triggers.scheduled({ schedule: "*/15 * * * *" }),
      triggers.scheduled({ schedule: "0 */6 * * *" }),
    ],
  },
});
