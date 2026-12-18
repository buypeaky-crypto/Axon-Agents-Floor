#!/usr/bin/env node
/**
 * Cloudflare-only Vite runner.
 * Set AXON_TARGET before Vite loads vite.config.ts so this build selects the
 * Cloudflare adapter without changing the existing Nitro/Vercel path.
 */
process.env.AXON_TARGET = "cloudflare";
const command = process.argv[2];
if (!["dev", "build", "preview"].includes(command)) {
  console.error("usage: node scripts/cloudflare-vite.mjs <dev|build|preview>");
  process.exit(2);
}
const vite = await import("vite");
if (command === "build") {
  await vite.build();
} else if (command === "preview") {
  await vite.preview();
} else {
  const server = await vite.createServer();
  await server.listen();
  server.printUrls();
}
