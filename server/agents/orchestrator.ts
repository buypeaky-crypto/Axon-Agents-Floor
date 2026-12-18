import "dotenv/config";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { agentRegistry } from "./registry.ts";
import { createExecutionGuard, getExecutionLimits, getModelCandidates, getMaxParallelSpecialists, runWithConcurrencyCap, mayRetryFailedWork, type ExecutionGuard } from "./execution-control.ts";
import { routeTask } from "./router.ts";
import { getLocalOllamaConfig } from "./local-runtime.ts";
import { describeEmptyOpenRouterCompletion, getOpenRouterFreeConfig, getOpenRouterMaxTokens } from "./hosted-runtime.ts";
import { diagnoseInference, runtimeProcessEnv } from "./runtime-env.ts";
import { collectPublicPageContext } from "./browser-research.ts";
import type { AgentCard, AgentRun, RouterDecision, WeightedMergeResult } from "./types.ts";
import { createLocalMcpToolRuntime, toOpenAIToolDefinitions, type TenantMcpToolRuntime, type ToolExecutionContext } from "./mcp/registry.ts";
import { buildQaReviewAssignment, getSpecialistExecutionBatches } from "./specialist-review.ts";
import { recordHouseLearningProposal } from "./memory/learning.ts";

type LeadershipStep = "intake" | "plan" | "synthesis";

type TeamCheckpoint = {
  schemaVersion: 1;
  id: string;
  input: string;
  routerDecision: RouterDecision;
  leadershipSteps: Partial<Record<LeadershipStep, AgentRun>>;
  specialistRuns: Record<string, AgentRun>;
  researchContext?: string;
  status: "running" | "completed";
  /** Cumulative inference requests for this checkpoint; never reset by resume. */
  modelCallsUsed?: number;
  created_at: string;
  updated_at: string;
};

const RUN_DIRECTORY = resolve(process.env.AXON_RUN_DIRECTORY?.trim() || (process.env.VERCEL ? "/tmp/axon/runs" : resolve(process.cwd(), ".axon", "runs")));
const MAX_PARALLEL_SPECIALISTS = getMaxParallelSpecialists();


async function callModel(
  modelId: string,
  systemPrompt: string,
  userPrompt: string,
  toolRuntime: TenantMcpToolRuntime | undefined,
  toolContext: ToolExecutionContext | undefined,
  executionGuard: ExecutionGuard,
): Promise<{ answer: string; modelUsed: string }> {
  const diagnosis = diagnoseInference();
  if (!diagnosis.configured) {
    throw new Error(diagnosis.reason || "Inference is not configured.");
  }
  const provider = diagnosis.provider;
  let model: string;
  let chatCompletionsUrl: string;
  let headers: Record<string, string>;

  if (provider === "openrouter") {
    const config = getOpenRouterFreeConfig(runtimeProcessEnv());
    model = config.model;
    chatCompletionsUrl = config.chatCompletionsUrl;
    headers = config.headers;
  } else if (provider === "ollama") {
    const config = getLocalOllamaConfig(modelId);
    model = config.model;
    chatCompletionsUrl = config.chatCompletionsUrl;
    headers = { "Content-Type": "application/json" };

    const tagsResponse = await fetch(config.tagsUrl, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    });
    if (!tagsResponse.ok) {
      throw new Error("Local Ollama is unavailable (HTTP " + tagsResponse.status + "). Start Ollama and pull the selected model.");
    }
    const tagsPayload = await tagsResponse.json() as { models?: { name?: string; model?: string }[] };
    const installedModels = (tagsPayload.models ?? []).flatMap((item) => [item.name, item.model]).filter(Boolean);
    if (!installedModels.includes(config.model)) {
      throw new Error('Model "' + config.model + '" is not installed locally. Run: ollama pull ' + config.model);
    }
  } else {
    throw new Error('Unsupported AXON_MODEL_PROVIDER "' + provider + '". Supported providers: ollama, openrouter.');
  }

  const timeoutMs = Math.min(
    300_000,
    Math.max(15_000, Number.parseInt(process.env.AXON_MODEL_TIMEOUT_MS ?? "180000", 10) || 180_000),
  );
  const grantedTools = toolRuntime && toolContext ? toolRuntime.listTools(toolContext) : [];
  const openAITools = toOpenAIToolDefinitions(grantedTools);
  const messages: Record<string, unknown>[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];
  const maxToolCalls = 6;
  const maxRounds = 4;
  let toolCallsUsed = 0;

  for (let round = 0; round < maxRounds; round += 1) {
    const exposeTools = round < maxRounds - 1 && toolCallsUsed < maxToolCalls;
    const requestBody: Record<string, unknown> = {
      model,
      temperature: 0.2,
      max_tokens: provider === "openrouter" ? getOpenRouterMaxTokens() : 1400,
      stream: false,
      messages,
    };
    if (exposeTools && openAITools.length > 0) requestBody.tools = openAITools;

    executionGuard.claimModelCall();
    const remainingRunMs = executionGuard.remainingMs();
    if (remainingRunMs <= 0) throw new Error("Axon run time budget exhausted before inference.");
    const response = await fetch(chatCompletionsUrl, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, remainingRunMs))),
      body: JSON.stringify(requestBody),
    });
    const responseText = await response.text();
    if (!response.ok) {
      const providerName = provider === "openrouter" ? "OpenRouter" : "Local Ollama";
      throw new Error(providerName + " returned HTTP " + response.status + ": " + responseText.slice(0, 240));
    }

    let payload: {
      id?: string;
      model?: string;
      error?: { code?: number; message?: string };
      usage?: {
        completion_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
      choices?: {
        finish_reason?: string | null;
        error?: { code?: number; message?: string };
        message?: {
          content?: string | Array<{ type?: string; text?: string }> | null;
          refusal?: string | null;
          tool_calls?: {
            id?: string;
            type?: string;
            function?: { name?: string; arguments?: string | Record<string, unknown> };
          }[];
        };
      }[];
    };
    try { payload = JSON.parse(responseText) as typeof payload; }
    catch { throw new Error("The inference provider returned a non-JSON response."); }

    if (payload.error?.message) {
      throw new Error("OpenRouter reported an in-generation error: " + payload.error.message);
    }
    const choice = payload.choices?.[0];
    if (choice?.error?.message) {
      throw new Error("Inference provider reported an in-generation error: " + choice.error.message);
    }
    const message = choice?.message;
    if (!message) {
      if (provider === "openrouter") {
        throw new Error(describeEmptyOpenRouterCompletion(payload, getOpenRouterMaxTokens()));
      }
      throw new Error("The inference provider returned no assistant message.");
    }
    const requestedCalls = message.tool_calls ?? [];
    if (requestedCalls.length === 0) {
      const content = message.content;
      const contentText = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((part) => part?.type === "text" && typeof part.text === "string" ? part.text : "").join("")
          : "";
      const answer = (contentText || message.refusal || "").trim();
      if (!answer) {
        if (provider === "openrouter") {
          throw new Error(describeEmptyOpenRouterCompletion(payload, getOpenRouterMaxTokens()));
        }
        throw new Error("The inference provider returned an empty answer.");
      }
      return { answer, modelUsed: payload.model?.trim() || model };
    }
    if (!toolRuntime || !toolContext) {
      throw new Error("The model requested a tool but no tenant tool runtime is available.");
    }

    const normalizedCalls = requestedCalls.map((call, index) => ({
      ...call,
      id: call.id || ("axon-" + round + "-" + index),
      type: call.type || "function",
    }));
    messages.push({
      role: "assistant",
      content: message.content ?? null,
      tool_calls: normalizedCalls,
    });

    for (const call of normalizedCalls) {
      const callId = call.id as string;
      const name = call.function?.name ?? "";
      if (toolCallsUsed >= maxToolCalls || !exposeTools) {
        messages.push({
          role: "tool",
          tool_call_id: callId,
          content: JSON.stringify({ error: "The per-agent tool-call budget is exhausted; no action was run." }),
        });
        continue;
      }

      toolCallsUsed += 1;
      let args: unknown = call.function?.arguments ?? {};
      if (typeof args === "string") {
        try { args = JSON.parse(args) as unknown; }
        catch {
          messages.push({ role: "tool", tool_call_id: callId, content: JSON.stringify({ error: "Tool arguments were not valid JSON." }) });
          continue;
        }
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        messages.push({ role: "tool", tool_call_id: callId, content: JSON.stringify({ error: "Tool arguments must be a JSON object." }) });
        continue;
      }

      try {
        const result = await toolRuntime.execute(name, args, toolContext);
        const serialized = JSON.stringify(result);
        messages.push({
          role: "tool",
          tool_call_id: callId,
          content: serialized.length > 80_000 ? serialized.slice(0, 80_000) + "…[truncated]" : serialized,
        });
      } catch (error) {
        const errorText = error instanceof Error ? error.message : "Tool execution failed.";
        messages.push({ role: "tool", tool_call_id: callId, content: JSON.stringify({ error: errorText }) });
      }
    }
  }

  throw new Error("The inference provider did not produce a final response within the bounded tool-call loop.");
}

async function runAgent(
  agent: AgentCard,
  task: string,
  context: string,
  assignment: string,
  toolRuntime: TenantMcpToolRuntime | undefined,
  tenantId: string | undefined,
  runId: string | undefined,
  executionGuard: ExecutionGuard,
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
  const provider = (process.env.AXON_MODEL_PROVIDER || "ollama").trim().toLowerCase();
  const modelCandidates = getModelCandidates(provider, agent.model.primary, agent.model.fallback);
  for (const modelId of modelCandidates) {
    try {
      const toolContext = toolRuntime && tenantId ? { tenantId, agentId: agent.id, runId: runId ?? "local-run" } : undefined;
      const modelResult = await callModel(modelId, agent.systemPrompt, userPrompt, toolRuntime, toolContext, executionGuard);
      return {
        agentId: agent.id,
        name: agent.name,
        role: agent.role,
        discipline: agent.discipline,
        weight: agent.weight,
        status: "completed",
        modelUsed: modelResult.modelUsed,
        latencyMs: Date.now() - startedAt,
        contribution: modelResult.answer,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Unknown model error.";
      if (error instanceof Error && error.name === "ExecutionBudgetError") break;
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
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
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
  toolRuntime: TenantMcpToolRuntime | undefined,
  tenantId: string | undefined,
  executionGuard: ExecutionGuard,
  retryFailed: boolean,
): Promise<AgentRun> {
  const saved = checkpoint.leadershipSteps[key];
  if (saved?.status === "completed") return saved;
  if (!mayRetryFailedWork(saved?.status, retryFailed)) {
    throw new Error(`${agent.name} ${key} previously failed. Inspect the checkpoint, then pass --retry-failed to retry it intentionally.`);
  }

  const result = await runAgent(agent, checkpoint.input, context, assignment, toolRuntime, tenantId, checkpoint.id, executionGuard);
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
  toolRuntime: TenantMcpToolRuntime | undefined,
  tenantId: string | undefined,
  executionGuard: ExecutionGuard,
  retryFailed: boolean,
): Promise<void> {
  const ids = checkpoint.routerDecision.selectedAgents;
  const batches = getSpecialistExecutionBatches(ids);
  const implementationIds = ids.filter((id) => id !== "qa-nadir");

  for (const batch of batches) {
    await runWithConcurrencyCap(batch, MAX_PARALLEL_SPECIALISTS, async (agentId) => {
      const previous = checkpoint.specialistRuns[agentId];
      if (previous?.status === "completed" || !mayRetryFailedWork(previous?.status, retryFailed)) return;

      const assignment = agentId === "qa-nadir"
        ? buildQaReviewAssignment(
            implementationIds
              .map((id) => checkpoint.specialistRuns[id])
              .filter((run): run is AgentRun => Boolean(run)),
          )
        : "Complete only your domain work package from the Project Manager plan. Return concrete findings or proposed artifacts, assumptions, dependencies, risks, and acceptance checks. If evidence or tools are unavailable, say so instead of inventing results.";

      const result = await runAgent(
        agentRegistry[agentId],
        checkpoint.input,
        context,
        assignment,
        toolRuntime,
        tenantId,
        checkpoint.id,
        executionGuard,
      );
      checkpoint.specialistRuns[agentId] = result;
      checkpoint.status = "running";
      saveCheckpoint(checkpoint);

      if (previous?.status === "failed" && retryFailed && result.status === "completed" && tenantId) {
        try {
          recordHouseLearningProposal({
            stateRoot: resolve(process.cwd(), ".axon"),
            tenantId,
            agentId,
            runId: checkpoint.id,
            event: {
              type: "error_recovered",
              eventId: checkpoint.id + ":" + agentId + ":recovered",
              skillKey: agentId,
              body: [previous.error ?? "Previous attempt failed.", result.contribution ?? "Recovered run completed."].join("\n\n").slice(0, 2_200),
              reason: "A retry completed after the previous specialist attempt failed.",
            },
          });
        } catch (error) {
          process.stderr.write("[memory-learning] recovered-error proposal skipped: " + (error instanceof Error ? error.message : String(error)).slice(0, 180) + "\n");
        }
      }
    });
  }
}

export type OrchestratorRunOptions = {
  /** Explicit null disables all MCP tenant access for this run. */
  tenantId?: string | null;
  /** Disable automatic browsing when the caller owns the research policy. */
  collectPublicResearch?: boolean;
  /** Route from the user message when the model prompt contains extra instructions. */
  routeInput?: string;
};

export async function runWeightedOrchestrator(
  input: string,
  explicit?: string[],
  resumeRunId?: string,
  retryFailed = false,
  options: OrchestratorRunOptions = {},
): Promise<WeightedMergeResult> {
  if (retryFailed && !resumeRunId) throw new Error("--retry-failed is only valid when resuming a saved run.");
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
      routerDecision: routeTask((options.routeInput || task).trim(), explicit),
      leadershipSteps: {},
      specialistRuns: {},
      researchContext: "",
      status: "running",
      modelCallsUsed: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    saveCheckpoint(checkpoint);
  }

  const executionGuard = createExecutionGuard({
    limits: getExecutionLimits(),
    initialModelCalls: checkpoint.modelCallsUsed ?? 0,
    onModelCall: (totalUsed) => {
      checkpoint.modelCallsUsed = totalUsed;
      saveCheckpoint(checkpoint);
    },
  });
  const tenantId = options.tenantId === null ? undefined : options.tenantId?.trim() || process.env.AXON_TENANT_ID?.trim();
  const toolRuntime = tenantId ? createLocalMcpToolRuntime(tenantId) : undefined;

  if (checkpoint.routerDecision.routeMode === "direct") {
    const provider = (process.env.AXON_MODEL_PROVIDER || "ollama").trim().toLowerCase();
    const configuredModel = provider === "openrouter"
      ? (process.env.AXON_OPENROUTER_MODEL?.trim() || "openrouter/free")
      : agentRegistry.velmbot.model.primary;
    const grantedTools = tenantId && toolRuntime
      ? toolRuntime.listTools({ tenantId, agentId: "velmbot", runId: checkpoint.id })
      : [];
    const permissionFact = !tenantId || !toolRuntime
      ? "No tenant-scoped MCP runtime is configured; no MCP tools are available to this run."
      : grantedTools.length
        ? "Tenant policy grants these MCP tools to VelmBot: " + grantedTools.map((tool) => tool.name).join(", ") + "."
        : "The loaded tenant MCP policy grants no MCP tools to VelmBot.";

    const runtimeFacts = [
      "TRUSTED AXON RUNTIME FACTS (source: this process and the loaded tenant policy):",
      "Agent identity: velmbot (VelmBot, Chief of Staff).",
      "Inference provider: " + provider + ".",
      "Configured model route: " + configuredModel + ". The actual model selected for this response will be reported by the inference provider after completion.",
      permissionFact,
      "Safety: this introspection path does not attach tools to the model and cannot execute tool calls.",
      "Routing: direct coordinator path; Project Manager, specialists, public-page collection, and synthesis stages are skipped.",
    ].join("\n");

    const coordinator = await runLeadershipStep(
      checkpoint,
      "intake",
      agentRegistry.velmbot,
      runtimeFacts,
      "Answer the user's identity, status, or permission question directly as VelmBot. Use only the trusted runtime facts supplied in context for claims about the current provider, model route, and tool grants. Do not invent access, capabilities, tool grants, actions, or system health. Do not delegate, create a project plan, or ask the Project Manager for input. Keep the answer concise.",
      undefined,
      undefined,
      executionGuard,
      retryFailed,
    );

    const directAnswer = [
      coordinator.contribution ?? "",
      "### Runtime-verified details",
      "Execution path: direct VelmBot; Project Manager and specialist stages were not run.",
      "Inference model reported by the provider: " + (coordinator.modelUsed ?? "not reported") + ".",
      permissionFact,
      "No MCP tools were attached to or executed during this introspection request.",
    ].filter(Boolean).join("\n\n");

    const result: WeightedMergeResult = {
      id: checkpoint.id,
      input: task,
      routerDecision: checkpoint.routerDecision,
      leadershipSteps: [coordinator],
      specialistRuns: [],
      synthesis: directAnswer,
      runtime: {
        routeMode: "direct",
        modelCallsThisInvocation: executionGuard.snapshot().modelCallsThisInvocation,
        totalModelCalls: checkpoint.modelCallsUsed ?? 0,
        modelCallLimit: executionGuard.snapshot().modelCallLimit,
        invocationElapsedMs: executionGuard.snapshot().elapsedMs,
        runTimeoutMs: executionGuard.snapshot().runTimeoutMs,
        selectedSpecialists: 0,
        completedSpecialists: 0,
        failedSpecialists: 0,
        retryFailed,
      },
      evaluationStatus: "not-run",
      adapterPack: {
        schemaVersion: "axon-specialist-pack/2",
        artifactKind: "prompt-and-skill-specialist-pack",
        agentIds: ["velmbot"],
        weights: { velmbot: agentRegistry.velmbot.weight },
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

  if (checkpoint.researchContext === undefined) {
    checkpoint.researchContext = options.collectPublicResearch === false
      ? "Automatic public-page research was disabled by the authenticated chat surface."
      : await collectPublicPageContext(task);
    saveCheckpoint(checkpoint);
  }

  const sourceContext = checkpoint.researchContext || "No supplied public URLs were fetched by the local browser.";
  const intake = await runLeadershipStep(
    checkpoint,
    "intake",
    agentRegistry.velmbot,
    sourceContext,
    "Act as Chief of Staff. Frame the outcome, urgency, constraints, risks, and definition of success. Identify the smallest useful team. Do not solve the task yet. Return a concise decision brief.",
    toolRuntime,
    tenantId,
    executionGuard,
    retryFailed,
  );

  const assigned = checkpoint.routerDecision.selectedAgents;
  const planAssignment = assigned.length > 0
    ? `Turn the Chief of Staff brief into a delivery plan. Define scope, work packages and assignments for: ${assigned.join(", ")}. Do not add specialists who were not selected.`
    : "Turn the Chief of Staff brief into a delivery plan. No specialist matched. Do not invent a default team. State the missing capability and the owner decision required.";
  const plan = await runLeadershipStep(
    checkpoint,
    "plan",
    agentRegistry["project-manager"],
    intake.contribution ?? "",
    `${planAssignment} Include dependencies, acceptance criteria, assumptions, blockers, and approval gates. Do not claim work is complete.`,
    toolRuntime,
    tenantId,
    executionGuard,
    retryFailed,
  );

  const context = ["SUPPLIED PUBLIC PAGE EXTRACTS:", sourceContext, "CHIEF OF STAFF BRIEF:", intake.contribution ?? "", "PROJECT PLAN:", plan.contribution ?? ""].join(
    "\n\n",
  );
  await runSpecialists(checkpoint, context, toolRuntime, tenantId, executionGuard, retryFailed);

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
    toolRuntime,
    tenantId,
    executionGuard,
    retryFailed,
  );

  const specialistRuns = checkpoint.routerDecision.selectedAgents.map((id) => checkpoint.specialistRuns[id]);
  const allIds = [...new Set(["velmbot", "project-manager", ...checkpoint.routerDecision.selectedAgents])];
  const completedSpecialists = specialistRuns.filter((run) => run.status === "completed").length;
  const failedSpecialists = specialistRuns.filter((run) => run.status === "failed").length;
  const executionSnapshot = executionGuard.snapshot();
  const result: WeightedMergeResult = {
    id: checkpoint.id,
    input: task,
    routerDecision: checkpoint.routerDecision,
    leadershipSteps: [intake, plan, synthesis],
    specialistRuns,
    synthesis: synthesis.contribution ?? "",
    runtime: {
      routeMode: "team",
      modelCallsThisInvocation: executionSnapshot.modelCallsThisInvocation,
      totalModelCalls: checkpoint.modelCallsUsed ?? 0,
      modelCallLimit: executionSnapshot.modelCallLimit,
      invocationElapsedMs: executionSnapshot.elapsedMs,
      runTimeoutMs: executionSnapshot.runTimeoutMs,
      selectedSpecialists: specialistRuns.length,
      completedSpecialists,
      failedSpecialists,
      retryFailed,
    },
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
      "Usage:\n  npm run agents:run -- \"Describe a task\"\n  npm run agents:run -- --resume <run-id> [--retry-failed]\n",
    );
  } else {
    const retryFailed = args.includes("--retry-failed");
    const filteredArgs = args.filter((arg) => arg !== "--retry-failed");
    const resumeIndex = filteredArgs.indexOf("--resume");
    const resumeRunId = resumeIndex >= 0 ? filteredArgs[resumeIndex + 1] : undefined;
    const task = resumeIndex >= 0 ? "" : filteredArgs.join(" ");
    if (retryFailed && resumeIndex < 0) {
      process.stderr.write("--retry-failed can only be used with --resume.\n");
      process.exitCode = 1;
    } else if (resumeIndex >= 0 && !resumeRunId) {
      process.stderr.write("Provide the saved run ID after --resume.\n");
      process.exitCode = 1;
    } else {
      const explicit = process.env.AXON_EXPLICIT_DISCIPLINES
        ?.split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      runWeightedOrchestrator(task, explicit, resumeRunId, retryFailed)
        .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
        .catch((error) => {
          process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
          process.exitCode = 1;
        });
    }
  }
}
