import { agentRegistry, MAX_SPECIALISTS_PER_TASK, TEAM_LEADERS } from "./registry.ts";
import type { RouterDecision } from "./types.ts";

const KEYWORDS: Record<string, string[]> = {
  "research-gyre": ["research","competitor","sources","evidence","market","benchmark","literature","compare"],
  "product-helix": ["product","roadmap","feature","discovery","user need","prioritize","kpi","mvp"],
  "code-meridian": ["architecture","refactor","typescript","code review","implementation","bug","codebase","system design"],
  "frontend-atlas": ["frontend","react","tanstack","component","ui","responsive","accessibility","interface"],
  "backend-forge": ["backend","api","endpoint","database","queue","webhook","server","persistence"],
  "qa-nadir": ["test","testing","regression","playwright","quality","acceptance","coverage","bug"],
  "security-assay": ["security","auth","oauth","permission","secret","threat","vulnerability","payment","checkout","webhook"],
  "data-silt": ["data","sql","migration","analytics","metrics","database","schema","warehouse"],
  "ops-conduit": ["deploy","vercel","cloudflare","production","ci","pipeline","incident","reliability","infrastructure"],
  "ux-lumen": ["ux","user journey","usability","friction","accessibility","onboarding","interaction"],
  "creative-vellum": ["creative","design direction","brand","identity","visual","campaign","art direction"],
  "content-orbit": ["content","blog","article","story","copy","editorial","landing page"],
  "seo-atlas": ["seo","aeo","search","schema","google","indexing","organic","structured data"],
  "growth-pulse": ["growth","conversion","funnel","acquisition","retention","experiment","campaign"],
  "sales-closer": ["sales","prospect","lead","outbound","icp","pipeline","discovery call"],
  "support-sable": ["support","customer","ticket","complaint","refund","customer success","help desk"],
  "ops-kestrel": ["operations","process","workflow","sop","handoff","operating cadence","incident"],
  "finance-ledger": ["finance","budget","pricing","revenue","cash flow","unit economics","margin","invoice"],
  "docs-keeper": ["documentation","docs","readme","runbook","guide","api reference"],
  "mcp-bridge": ["mcp","connector","integration","oauth","tool server","webhook","external app"],
};

const PAY_TASK = /\b(payment|payments|pay|invoice|checkout|billing|refund|wallet|payout|transaction)\b/i;
const WORKER_IDS = Object.keys(agentRegistry).filter((id) => !(TEAM_LEADERS as readonly string[]).includes(id));

const DIRECT_INTROSPECTION_PATTERNS = [
  /\b(?:who are you|introduce yourself|identify yourself|what(?:'s| is) your name|inference model|what model (?:are you|do you use|are you using|is powering you|powers you)|which model (?:are you|do you use)|what is powering you)\b/i,
  /\b(?:status check|health check|runtime status|system status|current status|your status|are you (?:currently )?(?:running|online|available)|is axon (?:currently )?(?:running|online|healthy)|what(?:'s| is) (?:the )?(?:current )?(?:runtime )?status)\b/i,
  /\b(?:tool permissions?|current permissions?|your permissions?|what (?:are|is) your (?:current )?(?:tool )?permissions?|what permissions? (?:do you have|are available to you|are granted to you)|what tools (?:can you|do you) (?:access|use)|what tools do you have access to|which tools (?:are available to you|do you have access to)|what do you have access to|what access do you have|what are you allowed to do|what can you access|what capabilities do you have)\b/i,
  /^\s*(?:status|health|runtime status|system status|permissions|tool permissions)\s*[?.!]*\s*$/i,
];

const ACTION_INTENT_PATTERN = /\b(?:build|create|implement|add|fix|change|update|remove|delete|deploy|write|send|research|compare|analy[sz]e|review|test|configure|integrate|design|run|execute|investigate|audit|refactor|migrate|generate|draft|prepare|produce|plan|estimate|calculate|summarize|translate|classify|extract)\b/i;

function normalizeMatchText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$()|[\]\\]/g, "\\const ACTION_INTENT_PATTERN = /\b(?:build|create|implement|add|fix|change|update|remove|delete|deploy|write|send|research|compare|analy[sz]e|review|test|configure|integrate|design|run|execute|investigate|audit|refactor|migrate|generate|draft|prepare|produce|plan|estimate|calculate|summarize|translate|classify|extract)\b/i;
");
}

/** Match whole words and phrases, including a simple singular/plural form. */
function keywordMatches(normalizedInput: string, keyword: string): boolean {
  const normalizedKeyword = normalizeMatchText(keyword);
  const variants = [normalizedKeyword];
  if (normalizedKeyword.endsWith("s") && !/(?:ss|us|is)$/.test(normalizedKeyword)) {
    variants.push(normalizedKeyword.slice(0, -1));
  } else if (!normalizedKeyword.endsWith("s")) {
    variants.push(normalizedKeyword + "s");
  }
  const alternatives = variants
    .map((variant) => variant.split(" ").map(escapeRegExp).join("\\s+"))
    .join("|");
  const pattern = "(?:^|[^\\p{L}\\p{N}_])(?:" + alternatives + ")(?=$|[^\\p{L}\\p{N}_])";
  return new RegExp(pattern, "iu").test(normalizedInput);
}

function keywordsFor(input: string, agentId: string): string[] {
  const normalizedInput = normalizeMatchText(input);
  return (KEYWORDS[agentId] ?? []).filter((keyword) => keywordMatches(normalizedInput, keyword));
}


export function workSignals(input: string): { action: boolean; specialists: string[] } {
  const action = ACTION_INTENT_PATTERN.test(input) || PAY_TASK.test(input);
  const specialists: string[] = [];
  for (const id of WORKER_IDS) {
    const matches = keywordsFor(input, id);
    if (matches.length > 0) specialists.push(id);
  }
  return { action, specialists };
}

/**
 * Narrow control-plane fast path. Explicit specialist overrides and actionable
 * work requests always retain the normal team workflow.
 */
export function isDirectCoordinatorRequest(input: string, explicit?: string[]): boolean {
  if (explicit?.length || PAY_TASK.test(input) || ACTION_INTENT_PATTERN.test(input)) return false;
  return DIRECT_INTROSPECTION_PATTERNS.some((pattern) => pattern.test(input));
}

export function routeTask(input: string, explicit?: string[]): RouterDecision {
  if (isDirectCoordinatorRequest(input, explicit)) {
    return {
      input,
      keywords: [],
      isPayTask: false,
      coordinatorId: "velmbot",
      projectManagerId: "project-manager",
      selectedAgents: [],
      weightedScores: {},
      reason: "Direct coordinator route: identity, status, or permission introspection; no PM or specialist fan-out.",
      forcedInjection: [],
      routeMode: "direct",
    };
  }

  const keywords: string[] = [];
  const weightedScores: Record<string, number> = {};

  for (const id of WORKER_IDS) {
    const agent = agentRegistry[id];
    const matches = keywordsFor(input, id);
    keywords.push(...matches);
    const isExplicit = explicit?.some((value) => value === id || value === agent.discipline) ?? false;
    weightedScores[id] = matches.length * agent.weight + (isExplicit ? 10 : 0);
  }

  const isPayTask = PAY_TASK.test(input);
  const forcedInjection: string[] = [];
  if (isPayTask) {
    weightedScores["security-assay"] = Math.max(weightedScores["security-assay"] ?? 0, 10.06);
    forcedInjection.push("security-assay");
  }

  let selectedAgents = Object.entries(weightedScores)
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id]) => id);

  selectedAgents = selectedAgents.slice(0, MAX_SPECIALISTS_PER_TASK);

  if (isPayTask && !selectedAgents.includes("security-assay")) {
    selectedAgents = ["security-assay", ...selectedAgents].slice(0, MAX_SPECIALISTS_PER_TASK);
  }

  const uniqueKeywords = [...new Set(keywords)];
  const assignment = selectedAgents.length === 0
    ? " (no specialist matched; no default team was assigned)"
    : uniqueKeywords.length
      ? ` (matched: ${uniqueKeywords.join(", ")})`
      : " (explicit assignment)";
  return {
    input, keywords: uniqueKeywords, isPayTask,
    coordinatorId: "velmbot", projectManagerId: "project-manager",
    selectedAgents,
    weightedScores: Object.fromEntries(Object.entries(weightedScores).filter(([, score]) => score > 0)),
    reason:
      `VelmBot coordinates; Project Manager scopes; specialists ranked by keyword relevance × registry weight` +
      (isPayTask ? "; Security Assay mandatory for payment/billing work" : "") +
      assignment,
    forcedInjection,
    routeMode: "team",
  };
}
