# Axon weighted specialist team

Axon has 22 distinct role profiles: VelmBot (Chief of Staff), Northstar PM (Project Manager), and twenty domain specialists. Each role has its own mandate, specialist skills, tool-scope declaration, system prompt, routing weight, and output contract.

## Local-only inference at $0 API cost

The runner is restricted to **locally installed Ollama models**. It has no Groq/OpenRouter fallback, no remote model route, and no automatic paid provider switch. Before a generation it checks Ollama's local model list; the local runtime rejects cloud model tags and non-loopback endpoints.

```powershell
ollama pull qwen3:4b
npm run test:agents
npm run agents:run -- "Review Axon's architecture and list its three biggest risks"
```

The default model is `qwen3:4b`. Override it with `$env:AXON_OLLAMA_MODEL="your-installed-local-model"`; override the loopback address with `$env:AXON_OLLAMA_BASE_URL="http://127.0.0.1:11434"`. The host computer must remain powered on, awake, connected, and running Ollama for overnight work.

## Checkpoint and resume

Every completed leadership or specialist step is atomically saved to `.axon/runs/<run-id>.checkpoint.json`. The final output is `.axon/runs/<run-id>.axonwgt.json`. If a run is interrupted, resume it with:

```powershell
npm run agents:resume -- team_1234567890_ab12cd34
```

Completed steps are reused; only unfinished/failed steps are retried. A model call that was interrupted before its result was saved may be repeated.

## Autonomous local daemon

```powershell
npm run agents:daemon
```

The daemon processes task JSON files from `.axon/inbox/`, writes outputs under `.axon/daemon-results/`, archives successes under `.axon/processed/`, and moves failures under `.axon/failed/`. It recovers interrupted queue files and resumes a matching in-progress checkpoint when restarting. Recurring schedules can be defined in the local-only `.axon/schedules.json`; the daemon processes one task at a time.

A task file looks like:

```json
{
  "id": "nightly-competitor-research",
  "task": "Compare these public competitor pricing pages. Capture plan names, amounts, currencies, billing intervals, source URLs and retrieval time. Flag unavailable details rather than guessing.",
  "disciplines": ["research", "qa"]
}
```

A schedule file is a JSON array with `id`, `enabled`, `intervalMinutes`, `task`, and optional `disciplines`. Failed tasks do not retry forever; inspect the failure before placing the task back in the inbox.

## Specialist standard and weights

Every prompt asks the model to work to the standard expected of a practitioner with at least five years of relevant hands-on experience. This is an **expertise bar**, not a claim that the model has a human employment history or that each role is a separately fine-tuned neural network.

Registry weights sum to 1.0 and influence specialist routing. They are not neural-network parameters, confidence scores, or proof of quality. VelmBot and the PM always participate; up to four specialists are selected per task. The local default concurrency is one model generation at a time.

## Safety and evaluation

- Registry tool scopes are declarations only; this version does not grant broad tool access or execute arbitrary shell commands.
- No browser actions, emails, payments, deployments or production writes are performed by the local runner.
- A successful model response is not proof of correctness. Evaluation remains `not-run` until independent benchmark cases actually execute.
- Keep all `.axon/` data local. The directory contains private tasks, checkpoints, research results and outputs.
- For adoption decisions and the wider free/open-source architecture, see [OPEN_SOURCE_STACK.md](./OPEN_SOURCE_STACK.md).
