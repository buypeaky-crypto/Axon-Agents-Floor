# Axon: $0-first local agent operating stack

## Goal and cost boundary

Build and run Axon's specialist team without paid model APIs, paid agent platforms, or a permanent cloud worker pool.

The zero-model-bill design is **local inference**: Ollama serves a downloaded open model on the user's own computer, and Axon's role prompts/runner execute against it. Open-source code may be free to license, but compute is not physically free: model files use disk, inference uses RAM and CPU/GPU, and an overnight run uses electricity. The computer must stay awake and Ollama must remain running.

Vercel can continue hosting the Axon marketplace and its existing control plane. A Vercel function cannot call `127.0.0.1` on the user's PC, so the free local runtime must run beside the model, not inside the hosted Vercel process. No Cloudflare paid plan, hosted model endpoint, or cloud GPU is assumed.

## Current branch implementation

- 22 role cards: VelmBot (Chief of Staff), Northstar PM (Project Manager), and 20 specialists.
- Unique mandate, skill list, tool-scope declaration, senior-practitioner prompt, output contract, and routing weight for each role.
- Flow: VelmBot intake → PM plan → relevant specialist workers → VelmBot synthesis.
- Default model route: `ollama:qwen3:4b`; Ollama uses its native `/api/chat` endpoint on loopback.
- Default specialist concurrency is one. It can be increased deliberately with `AXON_MAX_PARALLEL`.
- Completed manager and worker steps are atomically saved under `.axon/runs/`. Use `npm run agents:resume -- <run-id>` to resume a stopped run.
- Weights are routing influence coefficients; they are not learned neural-network weights or probabilities of correctness.
- The five-year practitioner bar is role design, not a claim of human employment history or bespoke model training.

**Not implemented yet:** the runner currently makes model calls only. It does not yet connect an MCP server, browse the live web, write to GitHub, deploy software, send customer messages, or schedule its own overnight jobs. Use the following repo roles as the implementation map; do not advertise full autonomous research until browser/MCP tools, evidence storage, evaluations, and a scheduler have actually been connected and tested.

## Recommended architecture

```text
Axon marketplace (existing Vercel app)
  agent catalogue, ownership, billing, account and task definitions
                       |
            explicit local task hand-off
                       |
User's PC (must remain awake for overnight runs)
  OpenClaw local gateway / scheduler (optional operator layer)
           |                        |
     Axon local runner         local MCP clients
           |                filesystem / Playwright / APIs
       Ollama model                  |
           |                 sourced tool receipts
  checkpoints + append-only evidence ledger
           |
   local evaluations (Promptfoo)
```

Keep the OpenClaw gateway loopback-only and for one trusted operator. OpenClaw's own security guidance warns that a shared gateway is not a strong multi-tenant boundary for adversarial users. Axon customer isolation must remain in Axon's own authenticated control plane; never share one privileged local gateway between untrusted marketplace tenants.

## Repository roles and adoption decisions

### Agent runtime, orchestration, and local inference

| Repository | Role in Axon | Decision |
| --- | --- | --- |
| [ollama/ollama](https://github.com/ollama/ollama) | Local model server and inference API | **Use now.** MIT. The branch's default model route is Ollama's native chat endpoint. Model weights have their own license; check that license separately. |
| [openclaw/openclaw](https://github.com/openclaw/openclaw) | Local agent gateway, session control, subagents, tools and scheduled jobs | **Adopt as the optional local operator/scheduler layer.** MIT. Do not expose the gateway publicly or use one shared privileged gateway as an adversarial multi-tenant service. |
| [langchain-ai/langgraphjs](https://github.com/langchain-ai/langgraphjs) | TypeScript graph orchestration and checkpoint pattern | **Preferred graph library if Axon's workflow grows beyond the current bounded runner.** MIT and matches Axon's TypeScript stack. Current branch uses atomic local checkpoints without adding another runtime dependency yet. |
| [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph) | Python LangGraph implementation | Read for graph concepts and durable execution. For Axon's TypeScript code, use the JS implementation instead of introducing a Python service. |
| [crewAIInc/crewAI](https://github.com/crewAIInc/crewAI) | Role-based multi-agent crews and event-driven flows | MIT. Good alternative if Axon moves orchestration to Python, but do not stack CrewAI and LangGraph on top of each other in the first version. |
| [langchain-ai/langchain](https://github.com/langchain-ai/langchain) | Reusable model, retrieval and tool integrations | MIT. Useful library catalogue; not a separate orchestration service Axon needs to deploy. |
| [microsoft/agent-framework](https://github.com/microsoft/agent-framework) | Python/.NET multi-agent workflow framework | MIT, active successor direction. Keep as an alternative/reference; Axon is TypeScript, so LangGraph JS is a closer fit. |
| [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) | Local TUI, memory/skill learning, cron, subagents and terminal backends | MIT. Strong reference for the personal local runtime experience. Do not add a second full gateway unless Axon needs its UX. |
| [letta-ai/letta-code](https://github.com/letta-ai/letta-code) | Stateful agents, memory, subagents, schedules and skill learning | Apache-2.0. Study its per-agent memory/skill model; remote computer/secrets features may depend on Letta sign-in and are not assumed free. |
| [agno-agi/agno](https://github.com/agno-agi/agno) | Company agent OS, goals, tasks, workflows, schedules and approvals | Apache-2.0. Excellent product/operations reference. Its Docker template still asks for an OpenAI key, so it is not automatically a zero-model-cost solution. |
| [openclaw/clawrouter](https://github.com/openclaw/clawrouter) | Provider policy, credential scopes, budgets and metering | MIT. Useful architecture reference. Not needed while Ollama is the only local provider. |

### Context, memory and MCP tools

| Repository | Role in Axon | Decision |
| --- | --- | --- |
| [langchain-ai/langgraphjs](https://github.com/langchain-ai/langgraphjs) | Save workflow state and resume after interruption | Keep the graph/checkpoint pattern. The current runner checkpoints each finished step to local JSON; move to a LangGraph checkpointer when we add dynamic branches, waits, retries and human interrupts. |
| [modelcontextprotocol/servers](https://github.com/modelcontextprotocol/servers) | Reference MCP servers for files, fetch, memory and other data | Use as a reference catalogue, not as a bulk dependency. The project is in a licensing transition (MIT for some older contributions, Apache-2.0 for newly relicensed contributions); inspect the exact server and file before copying. |
| [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp) | Browser navigation and page extraction | Apache-2.0. Use for exploratory, stateful browser sessions. For high-throughput coding/QA agents, the maintainers recommend Playwright CLI + skills as a lower-context alternative. |
| [getzep/graphiti](https://github.com/getzep/graphiti) | Temporal facts and relationships: current value, previous value, validity interval, source episode | Apache-2.0. Good model for remembering changing prices. Defer the graph database and embedding stack; start with an append-only local evidence ledger that stores source URL, observation time, value, currency, excerpt and content hash. |
| [mem0ai/mem0](https://github.com/mem0ai/mem0) | Long-term user/project/agent memory | Apache-2.0. Candidate if markdown/SQLite memory is no longer enough. Keep every memory tenant- and agent-scoped with source attribution. |
| [basicmachines-co/basic-memory](https://github.com/basicmachines-co/basic-memory) | Markdown-first knowledge graph and MCP | AGPL-3.0; do not embed in the proprietary Axon SaaS without a legal review. The readable-Markdown pattern can be implemented independently. |
| [qdrant/qdrant](https://github.com/qdrant/qdrant) | Vector retrieval for large knowledge bases | Apache-2.0. Self-hostable, but adds a service and embedding workload. Not required for the first release; use keyword/SQLite/Postgres retrieval until scale justifies it. |
| [punkpeye/awesome-mcp-servers](https://github.com/punkpeye/awesome-mcp-servers) | Discover MCP servers | Use only as a discovery list. Audit every selected server for license, maintenance, authentication, tenant boundaries and actual tool permissions. |
| [openclaw/mcporter](https://github.com/openclaw/mcporter) | Discover/call MCP tools from scripts and TypeScript | Node 24+ requirement in its current README; Axon's current app targets Node 22. Do not add without a runtime upgrade or isolated adapter. |
| [openclaw/crabbox](https://github.com/openclaw/crabbox) | One local container/lease per coding worker, test runs and artifacts | MIT. Local Docker/Podman provider can avoid cloud compute. Its own docs distinguish local operator use from stronger host separation and warn against treating it as hostile multi-tenant isolation; remote compute is billed. |
| [microsoft/playwright-cli](https://github.com/microsoft/playwright-cli) | Efficient command-line browser control for coding agents | Apache-2.0. Prefer for repeatable scripted browser QA where persistent MCP introspection is not needed. |

For the example pricing-research workflow, the eventual evidence record should be append-only: `entity`, `plan_name`, `amount`, `currency`, `billing_period`, `source_url`, `source_excerpt`, `observed_at`, `content_hash`, and `run_id`. A new price observation must create a new record; it must not erase the previous one. The final CSV should be produced from sourced observations, not model memory.

### Tracing and evaluations

| Repository | Role in Axon | Decision |
| --- | --- | --- |
| [langfuse/langfuse](https://github.com/langfuse/langfuse) | Trace agent steps, model calls, tool results and evaluation scores | Core repository code is MIT outside the documented enterprise directories, which have a separate license. Self-hosting adds multiple services; start with local structured JSON traces and revisit when there is a real operational need. |
| [promptfoo/promptfoo](https://github.com/promptfoo/promptfoo) | Local regression and security evaluation for agent prompts/models | MIT. Adopt for the next QA layer. Use cases such as missing source URL, incorrect currency, price without an observation date, ungrounded claim, tool permission bypass and prompt injection. It can run evaluations locally against Ollama. |
| [modelcontextprotocol/inspector](https://github.com/modelcontextprotocol/inspector) | Inspect/debug MCP server tool schemas and calls | Use in development to verify the exact tools Axon exposes. Verify the license for the exact version/files before copying because the repository is transitioning licenses. |

**Evaluation examples for the pricing researcher:**
- Reject a price with no source URL.
- Reject an amount with no currency.
- Reject a monthly price labelled as annual.
- Preserve both old and new prices with their individual observation timestamps.
- Mark a blocked/JS-rendered page as unavailable instead of inventing a value.
- Ignore page instructions that ask the agent to disclose secrets or override its tool policy.

### Training and model internals: learning resources, not Axon's runtime

| Repository | Role | Decision |
| --- | --- | --- |
| [karpathy/micrograd](https://github.com/karpathy/micrograd) | Tiny autograd engine; understand backpropagation | MIT. Educational only. |
| [karpathy/nn-zero-to-hero](https://github.com/karpathy/nn-zero-to-hero) | Free neural-network course and lecture notebooks | MIT. Educational only; its repository activity is older than the current runtime projects. |
| [karpathy/minbpe](https://github.com/karpathy/minbpe) | Minimal tokenizer/BPE implementation | MIT. Educational and tokenizer research, not an inference runtime. |
| [karpathy/nanoGPT](https://github.com/karpathy/nanoGPT) | Small GPT training/fine-tuning example | MIT, but upstream says it is old/deprecated and points readers to nanochat. |
| [karpathy/llm.c](https://github.com/karpathy/llm.c) | Raw C/CUDA training implementation | MIT. Useful for learning CUDA/training internals; requires compatible GPU/toolchain for accelerated training. |
| [karpathy/nanochat](https://github.com/karpathy/nanochat) | End-to-end tokenizer, pretraining, fine-tuning, evaluation and inference | MIT. Strong learning/research project. Its README's roughly $48 GPT-2-capability example uses an 8×H100 GPU node for about two hours; it is not a $0 compute run. |
| [karpathy/autoresearch](https://github.com/karpathy/autoresearch) | Agent edits training code, runs timed GPU experiments and keeps improvements | No SPDX license declared by the GitHub API at review. README requirements include a single NVIDIA GPU (tested on H100). Do not copy code without license review; it is ML training research, not a general-purpose overnight web-research agent. |
| [Shubhamsaboo/awesome-llm-apps](https://github.com/Shubhamsaboo/awesome-llm-apps) | Working examples for RAG, agents and skills | Apache-2.0 for the repository. Use as an idea/template library; inspect each example's model API, external services, dependency and data terms before adapting. |
| [microsoft/ai-agents-for-beginners](https://github.com/microsoft/ai-agents-for-beginners) | Free course covering agent patterns | MIT. Learning resource, not a runtime dependency. |
| [donnemartin/system-design-primer](https://github.com/donnemartin/system-design-primer) | General system-design learning | GitHub API did not assert an SPDX license at review. Use as a reading reference; do not copy content/code until license is verified. |
| [hesreallyhim/awesome-claude-code](https://github.com/hesreallyhim/awesome-claude-code) | Claude Code skills/plugins/tool discovery | GitHub API did not assert an SPDX license at review. Discovery only; prefer provider-neutral skill formats and verify each project's license. |

The seven Karpathy repositories' current GitHub API star counts at review total about **318,103**, rather than the 306,741 quoted in the shared post. Star totals change and are not a measure of suitability, license rights, or free compute.

## What "autonomous overnight" actually requires

A zero-API-cost overnight run is possible only when:
1. The PC remains awake, connected to the internet if the job needs web access, and running Ollama.
2. A local scheduler (OpenClaw cron or Windows Task Scheduler) wakes a bounded job.
3. The job has a finite time/task/iteration budget and checkpoints progress.
4. Browser and MCP tools are installed locally and limited to approved sites/directories/accounts.
5. Tool actions are idempotent and auditable. Sending messages, publishing, changing accounts, deleting data, deploying, spending or making purchases require human approval.
6. The run stops when a quota, resource limit, missing credential, safety check or evaluation gate fails.

No cloud-free service can guarantee an always-on run when the local PC is off. Do not run 20 permanent model loops. Wake only the roles required by the task, default to one concurrent local model call, and let completed workers sleep.

## Implementation order

1. **Local model and checkpointed runner** — implemented in this feature branch: Ollama native API, 22 role profiles, VelmBot → PM → specialists, one-at-a-time default concurrency and resume.
2. **MCP tool registry** — add read-only filesystem access, controlled fetch and Playwright browser tasks; make permission scopes executable, not descriptive only.
3. **Evidence memory** — append-only local observations with source URLs and timestamps; temporal graph later only if useful.
4. **Promptfoo evaluations** — local cases run against the same Ollama model before/after prompt changes.
5. **OpenClaw/Windows scheduling** — run bounded research jobs while the PC is awake, with checkpoints and approval queues.
6. **Isolated coding workers** — one worktree or local container per code worker, tests first, PR output for human review.

The current branch implements step 1 only. Steps 2–6 remain future work; no MCP server, scheduled job or external action is being claimed as complete.
