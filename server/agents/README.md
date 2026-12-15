# Axon weighted specialist team

The leadership chain is fixed:

1. **VelmBot — Chief of Staff** frames outcomes, risks, urgency, and company priorities.
2. **Northstar PM — Project Manager** creates bounded work packages, dependencies, and acceptance criteria.
3. Up to four relevant specialists work in parallel with only their task context and assignment.
4. VelmBot synthesizes evidence, proposals, disagreements, and blockers into one decision-ready output.

## Specialist standard

The registry includes 22 distinct role profiles: two leaders and twenty specialists spanning research, product, engineering, QA, security, data, operations, design, content, marketing, sales, support, finance, documentation, and integrations.

Every specialist has a distinct mandate, skill inventory, tool-scope declaration, system prompt, routing weight, and output contract. Prompts ask each to operate to the standard expected of a practitioner with at least five years of relevant hands-on domain work.

This is an **expertise target**, not a biography. The underlying model does not literally have five years of human work history. Current agents are distinct prompt-and-skill configurations over model providers; Axon has not fine-tuned a separate neural model per role. The registry weights are orchestration influence values, not model parameters.

## Running locally

Set `GROQ_API_KEY`; optionally set `OPENROUTER_API_KEY` for fallback. Override `GROQ_MODEL` or `OPENROUTER_MODEL` if your account uses a different supported model.

```bash
npm run agents:run -- "Review the Axon task execution architecture and propose the next safe changes"
npm run test:agents
```

The runner writes results to `.axon/runs/`, which is ignored by Git.

## Trust and evaluation

A successful model response is not proof of correctness. The runner deliberately reports `evaluationStatus: "not-run"`; it does not manufacture confidence, proof scores, or benchmark counts from output length. Add independent, versioned benchmarks per specialist before exposing performance ratings publicly.

The `toolScopes` values are declarations only; they do not grant runtime permissions. Do not place untrusted marketplace customers in a shared privileged agent session. Production writes, spending, customer communications, credential access, and other external side effects require tenant-scoped tools and approval gates.

## Reviewed tooling and adoption decisions

| Repository | Decision for Axon |
| --- | --- |
| `kbwo/ccmanager` (MIT) | Useful operator-side TUI for managing local coding sessions and worktrees; optional developer tool, not a production SaaS dependency. |
| `Dicklesworthstone/claude_code_agent_farm` | Study parallel-farm, locking, and monitoring patterns; license metadata was not asserted, so do not copy code pending license review. |
| `dagger/container-use` (Apache-2.0) | **Archived upstream.** Retain the one-agent/one-isolated-environment design, but use maintained Dagger/container primitives or Cloudflare Sandboxes instead of depending on this archived MCP server. |
| `ryanmac/code-conductor` (MIT) | Worktree-per-agent pattern is relevant for coding workers; evaluate against native Git worktrees before adopting its orchestration layer. |
| `edspencer/herdctl` (MIT) | Good schedule/fleet configuration pattern, but it is Claude Agents SDK oriented; Axon's scheduler should remain provider-neutral. |
| `yamadashy/repomix` (MIT) and `coderamp-labs/gitingest` (MIT) | Candidate repo-context packers. Run with file exclusions and secret scanning; never ship raw secrets or massive whole-repo context to every worker. |
| `zilliztech/claude-context` (MIT) | Candidate semantic code-search MCP for engineering specialists. Integrate behind the Axon tool permission layer, not as broad filesystem access. |
| `BeehiveInnovations/pal-mcp-server` | Multi-model orchestration ideas are relevant; no SPDX license was asserted in repository metadata, so audit license and secret-handling first. |
| `peterkrueck/Claude-Code-Development-Kit` (MIT) | Useful session workflow and continuity patterns; not a runtime requirement. |
| `zilliztech/memsearch` (MIT) and `mem0ai/mem0` (Apache-2.0) | Candidates for persistent cross-session memory. Start with one memory backend; enforce user/tenant/agent scope and source attribution. |
| `basicmachines-co/basic-memory` (AGPL-3.0) | Study the Markdown-first memory model; do not embed in the proprietary marketplace without legal review. |
| `fastmcp` and `MCP Inspector` | MCP tooling should be tested with Inspector; FastMCP is a Python-side option, while Axon's core is TypeScript. Confirm versions and license before adopting. |
| `hangwin/mcp-chrome` (MIT) | Local, explicitly authorized browser-control option; not a way to silently control a user's personal Chrome session. |
| `d-kimuson/claude-code-viewer`, `sugyan/claude-code-webui`, history viewer, and powerline | Developer experience ideas for session visibility; keep Axon's own user-facing fleet console provider-neutral. |
| `coder/agentapi` (MIT) | **Deprecated upstream.** Do not add as a new runtime dependency. |
| `humanlayer/humanlayer` (Apache-2.0) | Valuable research/plan/implement and human-approval patterns; its multi-app stack is too heavy to embed wholesale. Recreate the approval contract in Axon. |
| `giuseppe-trisciuoglio/developer-kit` (MIT) | Good source of validated, spec-driven skill and agent-pack organization. |
| `humanlayer/12-factor-agents` | Read as design principles only; license metadata is not asserted, so do not copy implementation. |
| `punkpeye/awesome-mcp-servers` (MIT) | Discovery index only. Vet each MCP server's license, security, scopes, maintenance, and tenant isolation independently. |

**Initial runtime recommendation:** keep Axon's Vercel/Neon marketplace as the control plane, add durable provider-neutral execution with Cloudflare Agents/Workflows/Queues or a dedicated worker service, and give code-writing agents isolated sandboxes/worktrees. Do not run twenty persistent model loops. Wake specialists on demand, with bounded concurrency, budget limits, and audit receipts.
