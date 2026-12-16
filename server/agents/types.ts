export type Discipline =
  | "management" | "research" | "product" | "engineering" | "qa" | "security"
  | "data" | "operations" | "design" | "creative" | "content" | "marketing"
  | "sales" | "support" | "finance" | "documentation" | "integrations";

export interface AgentCard {
  id: string;
  name: string;
  role: string;
  discipline: Discipline;
  /** Orchestration influence, not neural-network parameters. */
  weight: number;
  seniority: string;
  experienceStandard: string;
  model: { primary: string; fallback: string[] };
  description: string;
  skills: string[];
  toolScopes: string[];
  systemPrompt: string;
}

export interface RouterDecision {
  input: string;
  keywords: string[];
  isPayTask: boolean;
  coordinatorId: "velmbot";
  projectManagerId: "project-manager";
  selectedAgents: string[];
  weightedScores: Record<string, number>;
  reason: string;
  forcedInjection: string[];
  /** Direct coordinator path for simple identity/status/permission checks; optional for older checkpoints. */
  routeMode?: "direct" | "team";
}

export interface AgentRun {
  agentId: string;
  name: string;
  role: string;
  discipline: Discipline;
  weight: number;
  status: "completed" | "failed";
  modelUsed?: string;
  latencyMs: number;
  contribution?: string;
  error?: string;
}

export interface WeightedMergeResult {
  id: string;
  input: string;
  routerDecision: RouterDecision;
  leadershipSteps: AgentRun[];
  specialistRuns: AgentRun[];
  synthesis: string;
  /** Runtime counters are observational metadata, not answer-quality evaluation. */
  runtime?: {
    routeMode: "direct" | "team";
    modelCallsThisInvocation: number;
    totalModelCalls: number;
    modelCallLimit: number;
    invocationElapsedMs: number;
    runTimeoutMs: number;
    selectedSpecialists: number;
    completedSpecialists: number;
    failedSpecialists: number;
    retryFailed: boolean;
  };
  /** A model response is not proof of correctness; independent evals are not wired yet. */
  evaluationStatus: "not-run";
  adapterPack: {
    schemaVersion: "axon-specialist-pack/2";
    artifactKind: "prompt-and-skill-specialist-pack";
    agentIds: string[];
    weights: Record<string, number>;
    trainedWeightsIncluded: false;
    experienceStandard: "five-year-practitioner";
    evaluationStatus: "not-run";
  };
  created_at: string;
}
