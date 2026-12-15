import "dotenv/config";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { agentRegistry } from "./registry.ts";
import { routeTask } from "./router.ts";
import type { AgentCard, AgentRun, WeightedMergeResult } from "./types.ts";

type Provider = "groq" | "openrouter";

function getProviderConfig(modelId: string) {
  const separator = modelId.indexOf(":");
  if (separator < 1) throw new Error(`Invalid model route: ${modelId}`);
  const provider = modelId.slice(0, separator) as Provider;
  const model = modelId.slice(separator + 1);
  if (provider === "groq") {
    const key = process.env.GROQ_API_KEY?.trim();
    if (!key) throw new Error("GROQ_API_KEY is not configured.");
    return { provider, model: process.env.GROQ_MODEL?.trim() || model, url:"https://api.groq.com/openai/v1/chat/completions", key };
  }
  if (provider === "openrouter") {
    const key = process.env.OPENROUTER_API_KEY?.trim();
    if (!key) throw new Error("OPENROUTER_API_KEY is not configured.");
    return { provider, model: process.env.OPENROUTER_MODEL?.trim() || model, url:"https://openrouter.ai/api/v1/chat/completions", key };
  }
  throw new Error(`Unsupported provider: ${provider}`);
}

async function callModel(modelId: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const config = getProviderConfig(modelId);
  const headers: Record<string,string> = { Authorization:`Bearer ${config.key}`, "Content-Type":"application/json" };
  if (config.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://agentsfloor.grok.me";
    headers["X-Title"] = "Axon specialist runtime";
  }
  const response = await fetch(config.url, {
    method:"POST", headers, signal:AbortSignal.timeout(45_000),
    body:JSON.stringify({
      model:config.model, temperature:0.2, max_tokens:1400,
      messages:[{role:"system",content:systemPrompt},{role:"user",content:userPrompt}]
    })
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`${config.provider} returned HTTP ${response.status}: ${body.slice(0,240)}`);
  let payload: { choices?: { message?: { content?: string | null } }[] };
  try { payload = JSON.parse(body) as typeof payload; }
  catch { throw new Error(`${config.provider} returned a non-JSON response.`); }
  const answer = payload.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error(`${config.provider} returned an empty answer.`);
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
  const specialistRuns = await Promise.all(routerDecision.selectedAgents.map((id) =>
    runAgent(agentRegistry[id], task, context,
      `Complete only your domain work package from the Project Manager plan. Return concrete findings or proposed artifacts, assumptions, dependencies, risks, and acceptance checks. If evidence or tools are unavailable, say so instead of inventing results.`)
  ));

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
  runWeightedOrchestrator(task)
    .then((result)=>process.stdout.write(`${JSON.stringify(result,null,2)}\n`))
    .catch((error)=>{process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);process.exitCode=1;});
}
