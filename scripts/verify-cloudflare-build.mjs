#!/usr/bin/env node
/**
 * Verify the Cloudflare Vite plugin emitted a real TanStack SSR Worker build.
 * This is a build-time CI assertion, not Worker runtime code.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

const configPath = resolve("dist/server/wrangler.json");
if (!existsSync(configPath)) {
  throw new Error("Cloudflare build did not emit dist/server/wrangler.json.");
}

const config = JSON.parse(readFileSync(configPath, "utf8"));
if (config.name !== "axon-agents-floor" && config.name !== "axon-agents-floor-native-staging") {
  throw new Error("Unexpected Cloudflare Worker name: " + String(config.name));
}

if (typeof config.main !== "string" || !config.main.trim()) {
  throw new Error("Generated Wrangler config has no Worker main entry.");
}

const outputRoot = dirname(configPath);
const entryPath = isAbsolute(config.main)
  ? config.main
  : resolve(outputRoot, config.main);
const entryRelative = relative(outputRoot, entryPath);

if (entryRelative.startsWith("..") || isAbsolute(entryRelative)) {
  throw new Error("Worker entry must remain inside dist/server.");
}
if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
  throw new Error("Generated Worker entry does not exist: " + entryPath);
}

const hyperdrive = Array.isArray(config.hyperdrive) ? config.hyperdrive : [];
if (!hyperdrive.some((binding) =>
  binding?.binding === "HYPERDRIVE" &&
  typeof binding.id === "string" &&
  /^[a-f0-9]{32}$/i.test(binding.id)
)) {
  throw new Error("Generated Worker config is missing Axon's HYPERDRIVE binding.");
}

if (config.triggers?.crons?.length) {
  throw new Error("Staging Worker must not enable Cron Triggers while Vercel production schedules are active.");
}

if (config.assets?.directory) {
  const assetsPath = isAbsolute(config.assets.directory)
    ? config.assets.directory
    : resolve(outputRoot, config.assets.directory);
  if (!existsSync(assetsPath) || !statSync(assetsPath).isDirectory()) {
    throw new Error("Generated Worker assets directory does not exist: " + assetsPath);
  }
}

console.log("[cloudflare-verify] Worker entry:", entryRelative);
console.log("[cloudflare-verify] Generated Wrangler config:", relative(process.cwd(), configPath));
console.log("[cloudflare-verify] HYPERDRIVE binding present; staging Cron Triggers disabled.");
