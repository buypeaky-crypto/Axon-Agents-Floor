import "dotenv/config";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { agentRegistry } from "./registry.ts";
import { routeTask } from "./router.ts";
import { getLocalOllamaConfig } from "./local-runtime.ts";
import type { AgentCard, AgentRun, WeightedMergeResult } from "./types.ts";

async function callModel(modelId: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const config = getLocalOllamaConfig(modelId);

  // Confirm the model exists in this local Ollama instance. A tag alone is
  // not enough: this prevents accidentally routing to a cloud-only model.
  const tagsResponse = await fetch(config.tagsUrl, {
    method: "GET",
    signal: AbortSignal.timeout(10_000),
  });
  if (!tagsResponse.ok) {
    throw new Error(`Local Ollama is unavailable (HTTP ${tagsResponse.status}). Start Ollama and pull the selected model.`);
  }
  const tagsPayload = await tagsResponse.json() as { models?: { name?: string; model?: string }[] };
  const installedModels = (tagsPayload.models ?? []).flatMap((item) => [item.name, item.model]).filter(Boolean);
  if (!installedModels.includes(config.model)) {
    throw new Error(`Model "${config.model}" is not installed locally. Run: ollama pull ${config.model}`);
  }

  const response = await fetch(config.chatCompletionsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({
      model: config.model,
      temperature: 0.2,
      max_tokens: 1400,
      stream: false,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Local Ollama returned HTTP ${response.status}: ${body.slice(0, 240)}`);

  let payload: { choices?: { message?: { content?: string | null } }[] };
  try { payload = JSON.parse(body) as typeof payload; }
  catch { throw new Error("Local Ollama returned a non-JSON response."); }

  const answer = payload.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error("Local Ollama returned an empty answer.");
  return answer;
}

async function runAgent(agent: AgentCard, task: string, context: string, assignment: string): Promise<AgentRun> {
  const userPrompt = [
    `ORIGINAL REQUEST:\n${task}`,
    context ? `\nTEAM CONTEXT:\n${context}` : "",
    `\nYOUR SPECIFIC ASSIGNMENT:\n${assignment}`,
    "\nDo not claim external actions, code changes, deployments, messages, or purchases happened unless a tool receipt proves it."
  ].filter(Boolean).join("\n");
  const startedAt = Date.now();
  let lastError = "No model route was attempted.";
  for (const modelId of [agent.model.primary, ...agent.model.fallback]) {
    try {
      const contribution = await callModel(modelId, agent.systemPrompt, userPrompt);
      return {
        agentId:agent.id, name:agent.name, role:agent.role, discipline:agent.discipline,
        weight:agent.weight, status:"completed", modelUsed:modelId,
        latencyMs:Date.now()-startedAt, contribution
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Unknown model error.";
    }
  }
  return {
    agentId:agent.id, name:agent.name, role:agent.role, discipline:agent.discipline,
    weight:agent.weight, status:"failed", latencyMs:Date.now()-startedAt, error:lastError
  };
}

export async function runWeightedOrchestrator(input: string, explicit?: string[]): Promise<WeightedMergeResult> {
  const task = input.trim();
  if (!task) throw new Error("Provide a task for the VelmBot team.");
  if (task.length > 5000) throw new Error("Keep the team task under 5,000 characters.");
  const routerDecision = routeTask(task, explicit);

  const velmbot = agentRegistry.velmbot;
  const pm = agentRegistry["project-manager"];
  const intake = await runAgent(velmbot, task, "",
    "Act as Chief of Staff. Frame the outcome, urgency, constraints, risks, and definition of success. Identify the smallest useful team. Do not solve the task yet. Return a concise decision brief.");
  if (intake.status !== "completed") throw new Error(`VelmBot intake failed: ${intake.error}`);

  const plan = await runAgent(pm, task, intake.contribution ?? "",
    `Turn the Chief of Staff brief into a delivery plan. Define scope, work packages and assignments for: ${routerDecision.selectedAgents.join(", ")}. Include dependencies, acceptance criteria, assumptions, blockers, and approval gates. Do not claim work is complete.`);
  if (plan.status !== "completed") throw new Error(`Project Manager planning failed: ${plan.error}`);

  const context = ["CHIEF OF STAFF BRIEF:",intake.contribution ?? "","PROJECT PLAN:",plan.contribution ?? ""].join("\n\n");
  const specialistRuns: AgentRun[] = [];
  // Run one local inference at a time so modest hardware is not overloaded.
  for (const id of routerDecision.selectedAgents) {
    specialistRuns.push(await runAgent(
      agentRegistry[id], task, context,
      `Complete only your domain work package from the Project Manager plan. Return concrete findings or proposed artifacts, assumptions, dependencies, risks, and acceptance checks. If evidence or tools are unavailable, say so instead of inventing results.`
    ));
  }

  const report = specialistRuns.map((run) =>
    [`SPECIALIST: ${run.name} (${run.agentId}; weight ${run.weight.toFixed(2)}; ${run.status})`,
      run.status === "completed" ? run.contribution : `BLOCKED: ${run.error}`].join("\n")
  ).join("\n\n---\n\n");

  const synthesis = await runAgent(velmbot, task, [context,"SPECIALIST OUTPUTS:",report].join("\n\n"),
    "Synthesize the team output into one decision-ready response. Distinguish verified facts, assumptions, proposals, and unresolved blockers. Resolve disagreements explicitly. Prioritize next actions. Never state that an action was executed without verifiable evidence.");
  if (synthesis.status !== "completed") throw new Error(`VelmBot synthesis failed: ${synthesis.error}`);

  const allIds = [...new Set(["velmbot","project-manager",...routerDecision.selectedAgents])];
  const result: WeightedMergeResult = {
    id:`team_${Date.now()}_${randomUUID().slice(0,8)}`,
    input:task, routerDecision, leadershipSteps:[intake,plan,synthesis], specialistRuns,
    synthesis:synthesis.contribution ?? "", evaluationStatus:"not-run",
    adapterPack:{
      schemaVersion:"axon-specialist-pack/2",
      artifactKind:"prompt-and-skill-specialist-pack",
      agentIds:allIds,
      weights:Object.fromEntries(allIds.map((id)=>[id,agentRegistry[id].weight])),
      trainedWeightsIncluded:false,
      experienceStandard:"five-year-practitioner",
      evaluationStatus:"not-run"
    },
    created_at:new Date().toISOString()
  };
  const outputDirectory = resolve(process.cwd(),".axon","runs");
  mkdirSync(outputDirectory,{recursive:true});
  writeFileSync(resolve(outputDirectory,`${result.id}.axonwgt.json`),JSON.stringify(result,null,2));
  return result;
}

if (process.argv[1]?.replaceAll("\\","/").endsWith("/orchestrator.ts")) {
  const task = process.argv.slice(2).join(" ") || "Prepare a launch plan for the Velm Motions AI services platform.";
  const explicit = process.env.AXON_EXPLICIT_DISCIPLINES?.split(",").map((value) => value.trim()).filter(Boolean);
  runWeightedOrchestrator(task, explicit)
    .then((result)=>process.stdout.write(`${JSON.stringify(result,null,2)}\n`))
    .catch((error)=>{process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);process.exitCode=1;});
}
