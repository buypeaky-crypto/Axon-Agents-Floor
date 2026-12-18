import assert from "node:assert/strict";
import test from "node:test";
import { agentRegistry, SPECIALIST_COUNT, TEAM_LEADERS } from "./registry.ts";
import { routeTask, workSignals } from "./router.ts";
import { mayRetryFailedWork } from "./execution-control.ts";

test("identity, status, and permissions questions route directly to VelmBot", () => {
  const result = routeTask(
    "Introduce yourself as VelmBot. Confirm the inference model and explain your current tool permissions.",
  );
  assert.equal(result.routeMode, "direct");
  assert.deepEqual(result.selectedAgents, []);
  assert.deepEqual(result.weightedScores, {});
  assert.equal(result.coordinatorId, "velmbot");
  assert.match(result.reason, /no PM or specialist fan-out/i);
});

test("simple identity, status and permissions wording never fans out", () => {
  for (const prompt of ["What permissions do you have?","Which tools are available to you?","What is your current runtime status?","What model is powering you?","Are you online?"]) {
    const result = routeTask(prompt);
    assert.equal(result.routeMode, "direct", prompt);
    assert.deepEqual(result.selectedAgents, [], prompt);
  }
});

test("common coordinator introspection prompts do not trigger specialist keyword routing", () => {
  for (const prompt of [
    "Who are you?",
    "What model are you using?",
    "Is Axon running?",
    "Give me a status check.",
    "What tools do you have access to?",
    "What are your current permissions?",
  ]) {
    const result = routeTask(prompt);
    assert.equal(result.routeMode, "direct", prompt);
    assert.deepEqual(result.selectedAgents, [], prompt);
  }
});

test("actionable permission and payment work keeps the team workflow", () => {
  const permissionWork = routeTask("Implement role-based permissions and add regression tests.");
  assert.equal(permissionWork.routeMode, "team");
  assert.ok(permissionWork.selectedAgents.includes("security-assay"));
  assert.ok(permissionWork.selectedAgents.includes("qa-nadir"));

  const paymentStatusWork = routeTask("Implement a payment status endpoint.");
  assert.equal(paymentStatusWork.routeMode, "team");
  assert.equal(paymentStatusWork.isPayTask, true);
  assert.ok(paymentStatusWork.selectedAgents.includes("security-assay"));
});

test("explicit specialist overrides bypass the direct coordinator shortcut", () => {
  const result = routeTask("What are your permissions?", ["security"]);
  assert.equal(result.routeMode, "team");
  assert.ok(result.selectedAgents.includes("security-assay"));
});

test("failed checkpoint work is not retried unless explicitly requested", () => {
  assert.equal(mayRetryFailedWork("failed", false), false);
  assert.equal(mayRetryFailedWork("failed", true), true);
  assert.equal(mayRetryFailedWork("completed", false), true);
  assert.equal(mayRetryFailedWork(undefined, false), true);
});

test("registry has 20+ distinct specialists and weights total one", () => {
  assert.ok(SPECIALIST_COUNT >= 20);
  assert.equal(Object.keys(agentRegistry).length, 22);
  const sum = Object.values(agentRegistry).reduce((total, agent) => total + agent.weight, 0);
  assert.ok(Math.abs(sum - 1) < 0.000001);
  assert.ok(TEAM_LEADERS.includes("velmbot"));
  assert.ok(TEAM_LEADERS.includes("project-manager"));
});

test("all profiles have distinct skills and system prompts", () => {
  const prompts = new Set<string>();
  for (const agent of Object.values(agentRegistry)) {
    assert.ok(agent.skills.length >= 4, agent.id);
    assert.ok(agent.toolScopes.length > 0, agent.id);
    assert.ok(agent.systemPrompt.includes("five years"), agent.id);
    assert.ok(!prompts.has(agent.systemPrompt), agent.id);
    prompts.add(agent.systemPrompt);
  }
});

test("engineering request chooses engineering and QA specialists", () => {
  const result = routeTask("Review TypeScript API implementation and add regression tests.");
  assert.ok(result.selectedAgents.includes("code-meridian"));
  assert.ok(result.selectedAgents.includes("backend-forge"));
  assert.ok(result.selectedAgents.includes("qa-nadir"));
});

test("payment requests always include Security Assay", () => {
  const result = routeTask("Implement checkout and payment webhooks with refunds.");
  assert.equal(result.isPayTask, true);
  assert.ok(result.selectedAgents.includes("security-assay"));
});

test("fan-out is bounded to four specialists and leaders are separate", () => {
  const result = routeTask("Research competitors, design product, implement frontend/backend, test security, improve SEO and growth, write docs.");
  assert.ok(result.selectedAgents.length <= 4);
  assert.ok(result.selectedAgents.length > 0);
  assert.ok(!result.selectedAgents.includes("velmbot"));
  assert.ok(!result.selectedAgents.includes("project-manager"));
});

test("an actionable request with no specialist match does not invent a default team", () => {
  const result = routeTask("Prepare the weekly note.");
  assert.equal(result.routeMode, "team");
  assert.deepEqual(result.selectedAgents, []);
  assert.match(result.reason, /no default team was assigned/i);
  assert.equal(result.reason.includes("general-task fallback"), false);
});

test("explicit discipline can force a specialist", () => {
  const result = routeTask("Plan the rollout.", ["security"]);
  assert.ok(result.selectedAgents.includes("security-assay"));
});


test("zero-cost runner is restricted to local Ollama and rejects cloud providers", async () => {
  const { getLocalOllamaConfig } = await import("./local-runtime.ts");
  const local = getLocalOllamaConfig("ollama:qwen3:4b", {});
  assert.equal(local.model, "qwen3:4b");
  assert.equal(local.chatCompletionsUrl, "http://127.0.0.1:11434/v1/chat/completions");
  assert.throws(() => getLocalOllamaConfig("groq:some-model", {}), /local-only mode/);
  assert.throws(() => getLocalOllamaConfig("ollama:qwen3:4b", {
    AXON_OLLAMA_BASE_URL: "https://api.example.com",
  }), /loopback/);
  assert.throws(() => getLocalOllamaConfig("ollama:cloud-model", {}), /cloud model/);
});


test("Code Meridian and QA Nadir carry focused engineering skill guidance", () => {
  assert.ok(agentRegistry["code-meridian"].skills.includes("test-driven development"));
  assert.match(agentRegistry["code-meridian"].systemPrompt, /RED-GREEN-REFACTOR/);
  assert.ok(agentRegistry["qa-nadir"].skills.includes("independent code review"));
  assert.match(agentRegistry["qa-nadir"].systemPrompt, /correctness, readability, architecture, security, and performance/);
  assert.match(agentRegistry["qa-nadir"].systemPrompt, /Critical, Required, Optional, Nit/);
});


test("short keywords match standalone tokens, not substrings inside other words", () => {
  for (const phrase of ["Prepare a decision memo.", "Plan civic projects.", "Review the decisive trade-off."]) {
    const signals = workSignals(phrase);
    assert.equal(signals.specialists.includes("ops-conduit"), false, phrase);
    assert.equal(signals.specialists.includes("sales-closer"), false, phrase);
  }

  const decision = routeTask("Prepare a decision memo.");
  assert.deepEqual(decision.selectedAgents, []);
  assert.equal(decision.keywords.includes("ci"), false);
});

test("recognized short abbreviations and whole-word matches remain usable", () => {
  const ci = routeTask("Fix CI.");
  assert.ok(ci.selectedAgents.includes("ops-conduit"));
  assert.ok(ci.keywords.includes("ci"));

  const civic = routeTask("Implement a civic onboarding screen.");
  assert.equal(civic.selectedAgents.includes("ops-conduit"), false);
});

test("multiword phrases and ordinary plurals still match specialist capabilities", () => {
  const codeReview = routeTask("Review the code review checklist.");
  assert.ok(codeReview.selectedAgents.includes("code-meridian"));

  const signals = workSignals("CI pipeline regression tests");
  assert.ok(signals.specialists.includes("ops-conduit"));
  assert.ok(signals.specialists.includes("qa-nadir"));

  const combined = routeTask("Fix the CI pipeline and add regression tests.");
  assert.ok(combined.selectedAgents.includes("ops-conduit"));
  assert.ok(combined.selectedAgents.includes("qa-nadir"));
  assert.equal(combined.selectedAgents.includes("sales-closer"), false);

  const salesPipeline = routeTask("Improve the sales pipeline and outbound sequence.");
  assert.ok(salesPipeline.selectedAgents.includes("sales-closer"));
});
