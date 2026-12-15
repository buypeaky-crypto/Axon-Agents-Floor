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

## Local public-page research

Install the free local Chromium browser once:

```powershell
npx playwright install chromium
```

When a task contains explicit public HTTP(S) URLs, Axon opens up to three pages in a fresh headless browser context and extracts title, final URL, retrieval time and a bounded text excerpt. It blocks localhost, IP-literal, private/reserved DNS destinations and unsafe redirects/subresources. It does not use personal browser profiles, stored cookies, forms, clicks, logins, or arbitrary browser commands. It does not invent URLs or automatically search the web.

Extracted source text is saved inside the task checkpoint so a resumed run does not fetch the same pages again. A local append-only history under `.axon/sources/` stores each distinct page-content version and retrieval time; unchanged observations update the last-seen time, while changed pages retain the prior excerpt for comparison. If Chromium is unavailable or a site blocks extraction, the model is told that browsing was unavailable and must not claim it completed research.

## Local regression evaluation\n\nA Promptfoo suite is included for pricing extraction cases (missing prices, currencies and source evidence). It uses only local Ollama:\n\n```powershell\n$env:PROMPTFOO_DISABLE_TELEMETRY="1"\nnpx --yes promptfoo eval -c server/agents/eval/pricing-research.promptfooconfig.yaml -j 1\n```\n\nThe CLI may be downloaded to the local npm cache on first use; it does not call a hosted model API.\n\n## Checkpoint and resume

Every completed leadership or specialist step is atomically saved to `.axon/runs/<run-id>.checkpoint.json`. The final output is `.axon/runs/<run-id>.axonwgt.json`. If a run is interrupted, resume it with:

```powershell
npm run agents:resume -- team_1234567890_ab12cd34
```

Completed steps are reused; only unfinished/failed steps are retried. A model call interrupted before its result is saved may be repeated.

## Autonomous local daemon

```powershell
npm run agents:daemon
```

The daemon processes task JSON files from `.axon/inbox/`, writes outputs under `.axon/daemon-results/`, archives successes under `.axon/processed/`, and moves failures under `.axon/failed/`. It recovers interrupted queue files and resumes a matching in-progress checkpoint when restarting. Recurring schedules can be defined in the local-only `.axon/schedules.json`; the daemon processes one task at a time.

A task file looks like:

```json
{
  "id": "nightly-competitor-research",
  "task": "Research these public competitor pricing pages: https://example.com/pricing and https://example.org/plans. Capture plan names, amounts, currencies, billing intervals, source URLs and retrieval time. Flag unavailable details rather than guessing.",
  "disciplines": ["research", "qa"]
}
```

A schedule file is a JSON array with `id`, `enabled`, `intervalMinutes`, `task`, and optional `disciplines`. Failed tasks do not retry forever; inspect the failure before placing the task back in the inbox.

## Specialist standard and weights

Every prompt asks the model to work to the standard expected of a practitioner with at least five years of relevant hands-on experience. This is an **expertise bar**, not a claim that the model has a human employment history or that each role is a separately fine-tuned neural network.

Registry weights sum to 1.0 and influence specialist routing. They are not neural-network parameters, confidence scores, or proof of quality. VelmBot and the PM always participate; up to four specialists are selected per task. The local default concurrency is one model generation at a time.

## Safety and evaluation

- Registry tool scopes are declarations only; this version exposes only the bounded, read-only supplied-URL browser collector.
- No shell commands, emails, payments, deployments or production writes are performed by the local runner.
- A successful model response is not proof of correctness. Evaluation remains `not-run` until independent benchmark cases actually execute.
- Keep all `.axon/` data local. The directory contains private tasks, checkpoints, research results and outputs.
- For adoption decisions and the wider free/open-source architecture, see [OPEN_SOURCE_STACK.md](./OPEN_SOURCE_STACK.md).
