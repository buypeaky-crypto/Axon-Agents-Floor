import "dotenv/config";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { agentRegistry } from "./registry.ts";
import { routeTask } from "./router.ts";
import type { AgentCard, AgentRun, RouterDecision, WeightedMergeResult } from "./types.ts";

type Provider = "groq" | "openrouter" | "ollama";

type ProviderConfig = {
  provider: Provider;
  model: string;
  url: string;
  key?: string;
};

type LeadershipStep = "intake" | "plan" | "synthesis";

type TeamCheckpoint = {
  schemaVersion: 1;
  id: string;
  input: string;
  routerDecision: RouterDecision;
  leadershipSteps: Partial<Record<LeadershipStep, AgentRun>>;
  specialistRuns: Record<string, AgentRun>;
  status: "running" | "completed";
  created_at: string;
  updated_at: string;
};

const RUN_DIRECTORY = resolve(process.cwd(), ".axon", "runs");
const MAX_PARALLEL_SPECIALISTS = Math.min(
  4,
  Math.max(1, Number.parseInt(process.env.AXON_MAX_PARALLEL ?? "1", 10) || 1),
);

function getProviderConfig(modelId: string): ProviderConfig {
  const separator = modelId.indexOf(":");
  if (separator < 1) throw new Error(`Invalid model route: ${modelId}`);
  const provider = modelId.slice(0, separator) as Provider;
  const model = modelId.slice(separator + 1);

  if (provider === "ollama") {
    const configuredBase = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
    const base = configuredBase.replace(/\/$/, "");
    const url = base.endsWith("/api/chat") ? base : `${base}/api/chat`;
    return {
      provider,
      model: process.env.OLLAMA_MODEL?.trim() || model,
      url,
    };
  }

  if (provider === "groq") {
    const key = process.env.GROQ_API_KEY?.trim();
    if (!key) throw new Error("GROQ_API_KEY is not configured.");
    return {
      provider,
      model: process.env.GROQ_MODEL?.trim() || model,
      url: "https://api.groq.com/openai/v1/chat/completions",
      key,
    };
  }

  if (provider === "openrouter") {
    const key = process.env.OPENROUTER_API_KEY?.trim();
    if (!key) throw new Error("OPENROUTER_API_KEY is not configured.");
    return {
      provider,
      model: process.env.OPENROUTER_MODEL?.trim() || model,
      url: "https://openrouter.ai/api/v1/chat/completions",
      key,
    };
  }

  throw new Error(`Unsupported provider: ${provider}`);
}

async function callModel(modelId: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const config = getProviderConfig(modelId);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.key) headers.Authorization = `Bearer ${config.key}`;
  if (config.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://agentsfloor.grok.me";
    headers["X-Title"] = "Axon local-first specialist runtime";
  }

  const timeoutMs = Math.min(
    300_000,
    Math.max(15_000, Number.parseInt(process.env.AXON_MODEL_TIMEOUT_MS ?? "120000", 10) || 120_000),
  );
  const body =
    config.provider === "ollama"
      ? {
          model: config.model,
          stream: false,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          options: { temperature: 0.2, num_predict: 1400 },
        }
      : {
          model: config.model,
          temperature: 0.2,
          max_tokens: 1400,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        };

  const response = await fetch(config.url, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify(body),
  });
  const responseText = await response.text();
  if (!response.ok) {
    throw new Error(`${config.provider} returned HTTP ${response.status}: ${responseText.slice(0, 240)}`);
  }

  let payload: {
    message?: { content?: string | null };
    choices?: { message?: { content?: string | null } }[];
  };
  try {
    payload = JSON.parse(responseText) as typeof payload;
  } catch {
    throw new Error(`${config.provider} returned a non-JSON response.`);
  }

  const answer =
    config.provider === "ollama"
      ? payload.message?.content?.trim()
      : payload.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error(`${config.provider} returned an empty answer.`);
  return answer;
}

async function runAgent(
  agent: AgentCard,
  task: string,
  context: string,
  assignment: string,
): Promise<AgentRun> {
  const userPrompt = [
    `ORIGINAL REQUEST:\n${task}`,
    context ? `\nTEAM CONTEXT:\n${context}` : "",
    `\nYOUR SPECIFIC ASSIGNMENT:\n${assignment}`,
    "\nDo not claim external actions, code changes, deployments, messages, or purchases happened unless a tool receipt proves it.",
  ]
    .filter(Boolean)
    .join("\n");

  const startedAt = Date.now();
  let lastError = "No model route was attempted.";
  for (const modelId of [agent.model.primary, ...agent.model.fallback]) {
    try {
      const contribution = await callModel(modelId, agent.systemPrompt, userPrompt);
      return {
        agentId: agent.id,
        name: agent.name,
        role: agent.role,
        discipline: agent.discipline,
        weight: agent.weight,
        status: "completed",
        modelUsed: modelId,
        latencyMs: Date.now() - startedAt,
        contribution,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Unknown model error.";
    }
  }

  return {
    agentId: agent.id,
    name: agent.name,
    role: agent.role,
    discipline: agent.discipline,
    weight: agent.weight,
    status: "failed",
    latencyMs: Date.now() - startedAt,
    error: lastError,
  };
}

function checkpointPath(id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error("Invalid run ID.");
  return resolve(RUN_DIRECTORY, `${id}.checkpoint.json`);
}

function saveCheckpoint(checkpoint: TeamCheckpoint): void {
  mkdirSync(RUN_DIRECTORY, { recursive: true });
  checkpoint.updated_at = new Date().toISOString();
  const destination = checkpointPath(checkpoint.id);
  const temporary = `${destination}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(checkpoint, null, 2), "utf8");
  renameSync(temporary, destination);
}

function loadCheckpoint(id: string): TeamCheckpoint {
  const path = checkpointPath(id);
  if (!existsSync(path)) {
    throw new Error(`No saved run ${id} was found in .axon/runs.`);
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as TeamCheckpoint;
  if (
    parsed.schemaVersion !== 1 ||
    parsed.id !== id ||
    typeof parsed.input !== "string" ||
    !parsed.routerDecision ||
    !parsed.leadershipSteps ||
    !parsed.specialistRuns
  ) {
    throw new Error("The saved run checkpoint has an unsupported or invalid format.");
  }
  return parsed;
}

async function runLeadershipStep(
  checkpoint: TeamCheckpoint,
  key: LeadershipStep,
  agent: AgentCard,
  context: string,
  assignment: string,
): Promise<AgentRun> {
  const saved = checkpoint.leadershipSteps[key];
  if (saved?.status === "completed") return saved;

  const result = await runAgent(agent, checkpoint.input, context, assignment);
  checkpoint.leadershipSteps[key] = result;
  checkpoint.status = "running";
  saveCheckpoint(checkpoint);
  if (result.status !== "completed") {
    throw new Error(`${agent.name} ${key} failed: ${result.error}`);
  }
  return result;
}

async function runSpecialists(
  checkpoint: TeamCheckpoint,
  context: string,
): Promise<void> {
  const ids = checkpoint.routerDecision.selectedAgents;
  let cursor = 0;
  const workerCount = Math.min(MAX_PARALLEL_SPECIALISTS, ids.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < ids.length) {
        const agentId = ids[cursor++];
        if (checkpoint.specialistRuns[agentId]?.status === "completed") continue;

        const result = await runAgent(
          agentRegistry[agentId],
          checkpoint.input,
          context,
          "Complete only your domain work package from the Project Manager plan. Return concrete findings or proposed artifacts, assumptions, dependencies, risks, and acceptance checks. If evidence or tools are unavailable, say so instead of inventing results.",
        );
        checkpoint.specialistRuns[agentId] = result;
        checkpoint.status = "running";
        saveCheckpoint(checkpoint);
      }
    }),
  );
}

export async function runWeightedOrchestrator(
  input: string,
  explicit?: string[],
  resumeRunId?: string,
): Promise<WeightedMergeResult> {
  let task = input.trim();
  let checkpoint: TeamCheckpoint;

  if (resumeRunId) {
    checkpoint = loadCheckpoint(resumeRunId);
    if (task && task !== checkpoint.input) {
      throw new Error("The supplied task does not match the saved run. Resume without a new task string.");
    }
    task = checkpoint.input;
    if (checkpoint.status === "completed") {
      const completedPath = resolve(RUN_DIRECTORY, `${checkpoint.id}.axonwgt.json`);
      if (existsSync(completedPath)) {
        return JSON.parse(readFileSync(completedPath, "utf8")) as WeightedMergeResult;
      }
    }
  } else {
    if (!task) throw new Error("Provide a task for the VelmBot team.");
    if (task.length > 5000) throw new Error("Keep the team task under 5,000 characters.");
    checkpoint = {
      schemaVersion: 1,
      id: `team_${Date.now()}_${randomUUID().slice(0, 8)}`,
      input: task,
      routerDecision: routeTask(task, explicit),
      leadershipSteps: {},
      specialistRuns: {},
      status: "running",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    saveCheckpoint(checkpoint);
  }

  const intake = await runLeadershipStep(
    checkpoint,
    "intake",
    agentRegistry.velmbot,
    "",
    "Act as Chief of Staff. Frame the outcome, urgency, constraints, risks, and definition of success. Identify the smallest useful team. Do not solve the task yet. Return a concise decision brief.",
  );

  const plan = await runLeadershipStep(
    checkpoint,
    "plan",
    agentRegistry["project-manager"],
    intake.contribution ?? "",
    `Turn the Chief of Staff brief into a delivery plan. Define scope, work packages and assignments for: ${checkpoint.routerDecision.selectedAgents.join(", ")}. Include dependencies, acceptance criteria, assumptions, blockers, and approval gates. Do not claim work is complete.`,
  );

  const context = ["CHIEF OF STAFF BRIEF:", intake.contribution ?? "", "PROJECT PLAN:", plan.contribution ?? ""].join(
    "\n\n",
  );
  await runSpecialists(checkpoint, context);

  const specialistReport = checkpoint.routerDecision.selectedAgents
    .map((id) => {
      const run = checkpoint.specialistRuns[id];
      return [
        `SPECIALIST: ${run?.name ?? agentRegistry[id].name} (${id}; weight ${agentRegistry[id].weight.toFixed(2)}; ${run?.status ?? "not-run"})`,
        run?.status === "completed" ? run.contribution : `BLOCKED: ${run?.error ?? "No result recorded."}`,
      ].join("\n");
    })
    .join("\n\n---\n\n");

  const synthesis = await runLeadershipStep(
    checkpoint,
    "synthesis",
    agentRegistry.velmbot,
    [context, "SPECIALIST OUTPUTS:", specialistReport].join("\n\n"),
    "Synthesize the team output into one decision-ready response. Distinguish verified facts, assumptions, proposals, and unresolved blockers. Resolve disagreements explicitly. Prioritize next actions. Never state that an action was executed without verifiable evidence.",
  );

  const specialistRuns = checkpoint.routerDecision.selectedAgents.map((id) => checkpoint.specialistRuns[id]);
  const allIds = [...new Set(["velmbot", "project-manager", ...checkpoint.routerDecision.selectedAgents])];
  const result: WeightedMergeResult = {
    id: checkpoint.id,
    input: task,
    routerDecision: checkpoint.routerDecision,
    leadershipSteps: [intake, plan, synthesis],
    specialistRuns,
    synthesis: synthesis.contribution ?? "",
    evaluationStatus: "not-run",
    adapterPack: {
      schemaVersion: "axon-specialist-pack/2",
      artifactKind: "prompt-and-skill-specialist-pack",
      agentIds: allIds,
      weights: Object.fromEntries(allIds.map((id) => [id, agentRegistry[id].weight])),
      trainedWeightsIncluded: false,
      experienceStandard: "five-year-practitioner",
      evaluationStatus: "not-run",
    },
    created_at: checkpoint.created_at,
  };

  mkdirSync(RUN_DIRECTORY, { recursive: true });
  writeFileSync(
    resolve(RUN_DIRECTORY, `${result.id}.axonwgt.json`),
    JSON.stringify(result, null, 2),
    "utf8",
  );
  checkpoint.status = "completed";
  saveCheckpoint(checkpoint);
  return result;
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("/orchestrator.ts")) {
  const args = process.argv.slice(2);
  if (args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(
      "Usage:\n  npm run agents:run -- \"Describe a task\"\n  npm run agents:run -- --resume <run-id>\n",
    );
  } else {
    const resumeIndex = args.indexOf("--resume");
    const resumeRunId = resumeIndex >= 0 ? args[resumeIndex + 1] : undefined;
    const task = resumeIndex >= 0 ? "" : args.join(" ");
    if (resumeIndex >= 0 && !resumeRunId) {
      process.stderr.write("Provide the saved run ID after --resume.\n");
      process.exitCode = 1;
    } else {
      runWeightedOrchestrator(task, undefined, resumeRunId)
        .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
        .catch((error) => {
          process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
          process.exitCode = 1;
        });
    }
  }
}
