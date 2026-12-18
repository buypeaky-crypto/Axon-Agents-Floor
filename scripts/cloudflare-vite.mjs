#!/usr/bin/env node
/**
 * Cloudflare-only Vite CLI runner.
 *
 * Set AXON_TARGET before Vite loads vite.config.ts so this build selects the
 * Cloudflare adapter without changing the existing Nitro/Vercel path.
 *
 * Use the Vite CLI (not the programmatic build() API): Vite 8's CLI coordinates
 * all configured environments, including the TanStack SSR Worker environment.
 */
import { spawn } from "node:child_process";
import { resolve } from "node:path";

process.env.AXON_TARGET = "cloudflare";

const command = process.argv[2];
if (!["dev", "build", "preview"].includes(command)) {
  console.error("usage: node scripts/cloudflare-vite.mjs <dev|build|preview>");
  process.exit(2);
}

const viteCli = resolve("node_modules/vite/bin/vite.js");
const args = command === "dev" ? [viteCli] : [viteCli, command];

const child = spawn(process.execPath, args, {
  stdio: "inherit",
  env: process.env,
});

child.on("error", (error) => {
  console.error("[cloudflare-vite] Failed to start Vite CLI:", error);
  process.exitCode = 1;
});

child.on("exit", (code, signal) => {
  if (signal) {
    console.error("[cloudflare-vite] Vite CLI exited from signal:", signal);
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});
