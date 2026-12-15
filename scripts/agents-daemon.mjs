import { spawn } from "node:child_process";
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AXON = join(ROOT, ".axon");
const INBOX = join(AXON, "inbox");
const PROCESSING = join(AXON, "processing");
const PROCESSED = join(AXON, "processed");
const FAILED = join(AXON, "failed");
const RESULTS = join(AXON, "daemon-results");
const SCHEDULES = join(AXON, "schedules.json");
const SCHEDULE_STATE = join(AXON, "schedule-state.json");
const POLL_MS = Number(process.env.AXON_DAEMON_POLL_MS || 15000);
const MAX_TASK_LENGTH = 5000;
let stopping = false;

function ensureDirectories() {
  for (const path of [AXON, INBOX, PROCESSING, PROCESSED, FAILED, RESULTS]) {
    mkdirSync(path, { recursive: true });
  }
}
function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
}
function writeJsonAtomic(path, value) {
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2));
  renameSync(temp, path);
}
function safeId(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 80) || "task";
}
function move(source, targetDirectory, targetName = source.split(/[\\/]/).pop()) {
  const target = join(targetDirectory, targetName);
  renameSync(source, target);
  return target;
}
function recoverInterruptedTasks() {
  for (const name of readdirSync(PROCESSING)) {
    if (!name.endsWith(".json")) continue;
    const source = join(PROCESSING, name);
    const target = join(INBOX, name);
    if (!existsSync(target)) renameSync(source, target);
    else move(source, FAILED, `recovered-duplicate-${name}`);
  }
}
function loadSchedules() {
  if (!existsSync(SCHEDULES)) return [];
  const parsed = readJson(SCHEDULES, null);
  if (!Array.isArray(parsed)) throw new Error(".axon/schedules.json must contain a JSON array.");
  return parsed;
}
function queueScheduledTasks() {
  const schedules = loadSchedules();
  const state = readJson(SCHEDULE_STATE, {});
  const now = Date.now();
  let changed = false;

  for (const schedule of schedules) {
    if (!schedule || schedule.enabled !== true) continue;
    const id = safeId(schedule.id);
    const task = typeof schedule.task === "string" ? schedule.task.trim() : "";
    const intervalMinutes = Number(schedule.intervalMinutes);
    if (!id || !task || task.length > MAX_TASK_LENGTH || !Number.isFinite(intervalMinutes) || intervalMinutes < 1) continue;

    const nextRunAt = Number(state[id]?.nextRunAt || 0);
    if (nextRunAt > now) continue;

    const period = Math.floor(now / (intervalMinutes * 60_000));
    const taskId = `schedule-${id}-${period}`;
    const fileName = `${taskId}.json`;
    const queuePath = join(INBOX, fileName);

    // Deterministic name makes scheduling idempotent across daemon restarts.
    if (!existsSync(queuePath)) {
      writeJsonAtomic(queuePath, {
        id: taskId,
        scheduleId: id,
        task,
        disciplines: Array.isArray(schedule.disciplines) ? schedule.disciplines : [],
        queuedAt: new Date(now).toISOString(),
      });
    }

    state[id] = {
      lastQueuedAt: new Date(now).toISOString(),
      nextRunAt: (period + 1) * intervalMinutes * 60_000,
    };
    changed = true;
  }

  if (changed) writeJsonAtomic(SCHEDULE_STATE, state);
}
function findResumableRunId(taskText) {
  const runDirectory = join(AXON, "runs");
  if (!existsSync(runDirectory)) return undefined;
  const matches = [];
  for (const name of readdirSync(runDirectory)) {
    if (!name.endsWith(".checkpoint.json")) continue;
    const checkpoint = readJson(join(runDirectory, name), null);
    if (checkpoint?.status === "running" && checkpoint.input === taskText && typeof checkpoint.id === "string") {
      matches.push(checkpoint);
    }
  }
  matches.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  return matches[0]?.id;
}

function runTask(task) {
  return new Promise((resolvePromise) => {
    const resumeRunId = findResumableRunId(task.task);
    const childArgs = [
      "--experimental-strip-types",
      join(ROOT, "server", "agents", "orchestrator.ts"),
      ...(resumeRunId ? ["--resume", resumeRunId] : [task.task]),
    ];
    const child = spawn(process.execPath, childArgs, {
      cwd: ROOT,
      windowsHide: true,
      env: {
        ...process.env,
        AXON_EXPLICIT_DISCIPLINES: (task.disciplines || []).join(","),
        AXON_LOCAL_ONLY: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (part) => { if (stdout.length < 3_000_000) stdout += part.slice(0, 3_000_000 - stdout.length); });
    child.stderr.setEncoding("utf8").on("data", (part) => { if (stderr.length < 30_000) stderr += part.slice(0, 30_000 - stderr.length); });
    child.on("error", (error) => resolvePromise({ ok: false, error: error.message, stdout, stderr }));
    child.on("close", (code) => resolvePromise({
      ok: code === 0,
      code,
      stdout,
      stderr,
      error: code === 0 ? null : (stderr.trim() || `Agent process exited with code ${code}`),
    }));
  });
}
async function processOne() {
  const candidate = readdirSync(INBOX).filter((name) => name.endsWith(".json")).sort()[0];
  if (!candidate) return false;

  const source = join(INBOX, candidate);
  const processingPath = move(source, PROCESSING);
  const task = readJson(processingPath, null);
  if (!task || typeof task.task !== "string" || !task.task.trim() || task.task.length > MAX_TASK_LENGTH) {
    move(processingPath, FAILED);
    return true;
  }

  const id = safeId(task.id || candidate.replace(/\.json$/i, ""));
  const startedAt = new Date().toISOString();
  const result = await runTask(task);
  const finishedAt = new Date().toISOString();

  let parsedOutput = null;
  if (result.ok) {
    try { parsedOutput = JSON.parse(result.stdout); } catch { parsedOutput = { raw: result.stdout }; }
  }
  writeJsonAtomic(join(RESULTS, `${id}.json`), {
    id, status: result.ok ? "completed" : "failed",
    task: task.task, startedAt, finishedAt, exitCode: result.code ?? null,
    result: parsedOutput, error: result.error, stderr: result.stderr,
    executionMode: "local-ollama-only",
  });
  move(processingPath, result.ok ? PROCESSED : FAILED);
  process.stdout.write(`[${result.ok ? "done" : "failed"}] ${id}\n`);
  return true;
}

async function sleep(ms) {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}
async function main() {
  ensureDirectories();
  recoverInterruptedTasks();
  process.stdout.write("Axon local agent daemon started. Local Ollama only; one model task at a time.\n");
  while (!stopping) {
    try {
      queueScheduledTasks();
      const didWork = await processOne();
      if (!didWork) await sleep(POLL_MS);
    } catch (error) {
      process.stderr.write(`[daemon-error] ${error instanceof Error ? error.message : String(error)}\n`);
      await sleep(Math.max(POLL_MS, 30000));
    }
  }
}
process.on("SIGINT", () => { stopping = true; });
process.on("SIGTERM", () => { stopping = true; });

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
