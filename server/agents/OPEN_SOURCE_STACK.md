# Axon zero-paid-spend agent stack and repository adoption

## Hard constraints

- No paid LLM API, paid model gateway, paid browser service, or automatic paid fallback.
- Inference runs only against locally installed Ollama models on loopback. The runner checks the local model list before generating and rejects cloud-model tags.
- No concurrent model generations by default. The local daemon processes one task at a time so a normal desktop or laptop is not saturated by a 20-agent fan-out.
- Scheduled tasks pause when the host machine or Ollama is offline. The machine must stay powered on, awake, and connected for overnight work.
- Free cloud tiers are quotas, not guarantees. A provider changing its free tier must not silently create a charge.

The current default model is `qwen3:4b`. Set `AXON_OLLAMA_MODEL` to another model that is already installed locally. Start Ollama, then run:

```powershell
ollama pull qwen3:4b
npm run test:agents
npm run agents:run -- "Review the agent team and list its top three engineering risks"
npm run agents:daemon
```

Place tasks in `.axon/inbox/*.json`. Example:

```json
{
  "id": "nightly-competitor-research",
  "task": "Compare the public pricing pages of these supplied URLs. Record plan names, amounts, currencies, billing intervals, source URLs, and retrieval time. Flag anything not visible instead of guessing.",
  "disciplines": ["research", "qa"]
}
```

Optional recurring schedules go in `.axon/schedules.json` as an array:

```json
[
  {
    "id": "daily-market-scan",
    "enabled": true,
    "intervalMinutes": 1440,
    "task": "Review the supplied list of public competitors and prepare an evidence-led change report.",
    "disciplines": ["research", "product", "qa"]
  }
]
```

The daemon stores queue state and outputs under `.axon/`. A failed task goes to `.axon/failed/`; retry it deliberately by moving its JSON back to `.axon/inbox/`. It recovers tasks interrupted in `.axon/processing/` after a restart. It does not run arbitrary shell commands, send messages, spend money, change production, or call remote model APIs.

## Current implementation status

The current local worker does **not** import LangGraph.js, the MCP SDK, Graphiti, Langfuse, or Qdrant. Its checkpoint implementation is a small atomic JSON journal under `.axon/runs/`; its browser collector uses the Playwright library directly rather than starting a Playwright MCP server; and its source history is a local JSON version log, not a temporal knowledge graph. Tool-scope labels are descriptive declarations, not a general permission-enforced MCP registry. Promptfoo cases are present, but the independent evaluation suite has not yet been executed in this environment, so agent quality remains unverified. These distinctions prevent an architecture plan from being mistaken for shipped integrations.

## Architecture decisions by layer

| Layer | Repository / project | Axon decision | Why / constraint |
| --- | --- | --- | --- |
| Local inference | [Ollama](https://github.com/ollama/ollama) (MIT) | **Adopt now** | Local open models, local HTTP API, no paid inference key. Model quality and speed depend on the user's hardware. |
| Workflow/checkpoints | [LangGraph.js](https://github.com/langchain-ai/langgraphjs) (MIT) | **Preferred next orchestration layer** | TypeScript matches Axon's stack. Use its checkpoint APIs with an existing database or local SQLite. Do not add the Python LangGraph runtime to the TypeScript app. |
| Tool protocol | [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | **Adopt the protocol/SDK** | Register explicit tools with JSON schemas, scopes, per-tenant authorization, timeouts and audit receipts. The official reference-server repository warns its samples are educational, not production-ready; each server must be audited independently. |
| Browser research | [Playwright](https://github.com/microsoft/playwright) / [Playwright MCP](https://github.com/microsoft/playwright-mcp) (Apache-2.0) | **Read-only supplied-URL collection is implemented with local Playwright** | Fresh headless browser context, no cookies, up to three pages, destination checks and bounded text. Add MCP later only for general persistent tool sessions; do not expose personal Chrome profiles or unrestricted browser control. |
| Memory | [Graphiti](https://github.com/getzep/graphiti) (Apache-2.0), [Mem0](https://github.com/mem0ai/mem0) (Apache-2.0), [MemSearch](https://github.com/zilliztech/memsearch) (MIT) | **Do not add a second database yet** | Graphiti requires a graph database and LLM/embedding integration; Mem0/MemSearch add their own storage/retrieval choices. The current browser worker keeps source URL, retrieval time and each distinct page-text version in a local append-only history, retaining the previous excerpt when content changes. Add Graphiti only when entity/relationship traversal justifies a Python runtime and graph DB. |
| Tracing | [Langfuse](https://github.com/langfuse/langfuse) (MIT) | **Defer full self-hosting** | Powerful traces/evals, but its full stack is heavyweight for a zero-cost laptop. Keep structured local traces first; integrate OpenTelemetry-compatible export later. |
| Prompt/agent evaluation | [Promptfoo](https://github.com/promptfoo/promptfoo) (MIT) | **Adopt evaluation principles; run against Ollama locally** | A Promptfoo config now covers missing prices, wrong currencies, bare numbers without currency and source URLs. Run with Ollama locally after prompt/model changes; expand it with human-reviewed golden cases. No hosted judge or dashboard is required. |
| Skill registry | [ClawHub](https://github.com/openclaw/clawhub) (MIT), [awesome-openclaw-skills](https://github.com/VoltAgent/awesome-openclaw-skills) (MIT index) | **Use for discovery, not blind installation** | Skill files are executable instructions and may include tools. Pin versions, inspect source, license, permissions and provenance before import. |
| Agent gateway / isolation | [OpenClaw](https://github.com/openclaw/openclaw) (MIT), [OpenClaw Enterprise](https://github.com/openclaw/openclaw-enterprise) (MIT), [Crabbox](https://github.com/openclaw/crabbox) (MIT) | **Borrow control-plane and isolation patterns; use local containers only** | Do not host untrusted customer sessions in a shared privileged gateway. Crabbox supports local containers; its cloud-box providers are not part of the $0 baseline. |
| Developer workspaces | [CCManager](https://github.com/kbwo/ccmanager) (MIT), [Code Conductor](https://github.com/ryanmac/code-conductor) (MIT), [gstack](https://github.com/garrytan/gstack) (MIT) | **Optional owner-side tools** | Worktrees and a visible session TUI help supervise coding workers. Claude-specific local tools are not Axon's production runtime. |
| Repository context | [Repomix](https://github.com/yamadashy/repomix) (MIT), [Gitingest](https://github.com/coderamp-labs/gitingest) (MIT), [Claude Context](https://github.com/zilliztech/claude-context) (MIT) | **Adopt selectively** | Package or search only the relevant repository context; exclude secrets, environment files, generated assets and private customer data. |
| Multi-model development | [PAL MCP Server](https://github.com/BeehiveInnovations/pal-mcp-server), [MCPorter](https://github.com/openclaw/mcporter) (MIT) | **Defer** | Useful compatibility ideas, but verify PAL's license and secret-handling before use. MCPorter needs Node 24; Axon's current package/runtime targets older Node 22 in places. |
| Vector search | [Qdrant](https://github.com/qdrant/qdrant) (Apache-2.0) | **Optional later** | Self-hosting is free software, not free compute. Axon already has Postgres; start with that and add Qdrant only when semantic retrieval volume warrants another service. |
| Self-optimizing research | [autoresearch](https://github.com/karpathy/autoresearch), [nanochat](https://github.com/karpathy/nanochat) (MIT nanochat) | **Borrow the experiment loop, not LLM training** | autoresearch requires a single NVIDIA GPU and its repository has no asserted SPDX license; do not copy its code until licensing is confirmed. nanochat's published GPT-2 reproduction uses an 8×H100 node and quotes ~$48, so it is not a $0 training path. Axon can instead test prompt/skill variants against fixed local evals and keep only measured improvements. |
| Learning only | [micrograd](https://github.com/karpathy/micrograd) (MIT), [nn-zero-to-hero](https://github.com/karpathy/nn-zero-to-hero) (MIT), [minbpe](https://github.com/karpathy/minbpe) (MIT), [nanoGPT](https://github.com/karpathy/nanoGPT) (MIT), [llm.c](https://github.com/karpathy/llm.c) (MIT) | **Reference / education** | Useful to understand autograd, tokenization and training, but unnecessary for running Axon's specialist agents. |
| App patterns | [Awesome LLM Apps](https://github.com/Shubhamsaboo/awesome-llm-apps) (Apache-2.0) | **Reuse ideas after per-example review** | Useful end-to-end patterns and agent skills. Verify each example's own dependencies, provider calls and license before copying. |
| Agent framework alternative | [CrewAI](https://github.com/crewAIInc/crewAI) (MIT), [LangChain](https://github.com/langchain-ai/langchain) (MIT) | **Do not stack multiple orchestrators** | CrewAI's Python role/team abstraction is useful to compare, but Axon is TypeScript and LangGraph.js is the cleaner checkpointing fit. Use one owner for graph state and routing. |
| Education / discovery | [AI Agents for Beginners](https://github.com/microsoft/AI-Agents-for-Beginners) (MIT), [awesome-mcp-servers](https://github.com/punkpeye/awesome-mcp-servers), [awesome-claude-code](https://github.com/hesreallyhim/awesome-claude-code), [system-design-primer](https://github.com/donnemartin/system-design-primer) | **Learning / discovery only** | The MCP server list is an index, not a production guarantee. The latter two repositories had no SPDX license asserted at audit time; do not copy code/content until license is confirmed. |
| UI capture | [Peekaboo](https://github.com/openclaw/Peekaboo) (MIT) | **Not for the current Windows baseline** | macOS 15+ CLI/MCP UI automation; not suitable for the user's Windows machine. |
| Inference cache | [LMCache](https://github.com/LMCache/LMCache) (Apache-2.0) | **Defer** | Optimizes KV-cache reuse in compatible serving stacks; it does not make model weights or GPU inference free and is not the first bottleneck for one local Ollama process. |

## How the seven-layer research loop maps to Axon

1. **Checkpoint** each task/step with a stable run ID and an idempotent step key. The current local JSON journal supports restart/resume; LangGraph.js is the preferred next graph/checkpointer layer when Axon moves task state into its existing Postgres store.
2. **Expose tools** through an allowlisted MCP registry with explicit read/write scopes, timeouts and audit receipts.
3. **Browse** public research pages with Playwright in a local isolated browser context; capture source URL, retrieved time and extracted evidence.
4. **Remember** claims with provenance and valid-time history; never overwrite a prior observation without retaining the previous value.
5. **Trace** model prompts, selected agent, model tag, tool input/output hashes, latency and errors. Do not log secrets or full sensitive page content by default.
6. **Evaluate** every important specialist with deterministic cases and a local model judge only as a secondary signal. Human-reviewed golden cases stay authoritative.
7. **Optimize** one prompt, routing weight or skill at a time in a throwaway branch. Keep the change only when local evaluation improves without breaking guardrails.

## Specialist learning / optimization protocol

The 20 specialist profiles are currently role-specialized configurations over one locally installed model, not 20 independently fine-tuned neural networks. Their "five-year practitioner" standard is a quality target written into their role prompts, not a factual biography. Axon does not claim they have real-world employment histories.

For continuous improvement, use a bounded experiment record:

- baseline prompt hash, model name, model digest, test-suite version;
- one proposed change and one stated hypothesis;
- fixed eval set and exact output metrics;
- regression checks (security, evidence, tool boundaries, cost);
- accept/reject decision plus complete diff;
- max experiments per session and automatic stop on any budget/guardrail failure.

Do not run an unbounded self-modifying agent overnight. A safe $0 loop can optimize prompts, examples and routing rules using local inference. Training/fine-tuning a quality model is a separate compute project and is not included in the $0 plan.
