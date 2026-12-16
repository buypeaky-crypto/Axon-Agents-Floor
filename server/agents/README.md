# Axon weighted specialist team

Axon has 22 distinct role profiles: VelmBot (Chief of Staff), Northstar PM (Project Manager), and twenty domain specialists. Each role has its own mandate, specialist skills, tool-scope declaration, system prompt, routing weight, and output contract.

## $0 inference providers

Axon supports local Ollama and hosted OpenRouter free inference. The hosted adapter permits only the zero-priced openrouter/free router or explicit model IDs ending in :free; paid model routes are rejected. It does not fall back to paid models. Free capacity and model availability are controlled by the provider and can change.

### Hosted free inference with OpenRouter

No Ollama installation is required in hosted mode. OpenRouter's Free Models Router selects from free models and filters for request capabilities such as tool calling.

```powershell
$env:AXON_MODEL_PROVIDER = "openrouter"
$env:OPENROUTER_API_KEY = (New-Object System.Net.NetworkCredential("", (Read-Host "OpenRouter API key" -AsSecureString))).Password
$env:AXON_TENANT_ID = "local-owner"
npm run agents:run -- "Review Axons architecture and identify its three highest-priority risks."
```

The API key stays in the process environment; do not commit it, paste it into chat, or place it in frontend code. The free-model allowance is rate-limited (currently 20 requests per minute and 50 per day for free variants without purchased credits). An Axon team task uses several model requests, so reserve this tier for development and early validation.

### Local Ollama inference

Set AXON_MODEL_PROVIDER=ollama (or leave it unset) to use only locally installed models. There is no automatic cloud fallback in local mode. Before a generation it checks Ollama's local model list; the local runtime rejects cloud model tags and non-loopback endpoints.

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


## Tenant-scoped MCP tools

The local agent runner can call registered tools through the same policy-enforced registry exposed as a standards-based MCP stdio server. Tools are denied by default. Every grant is specific to one local tenant, one Axon agent, one tool name and an explicit resource allowlist.

Initialize a local owner policy once:

\`\`\`powershell
$env:AXON_TENANT_ID = "local-owner"
npm run agents:mcp:policy
\`\`\`

The generated file is under \`.axon/tenants/<tenant-key>/mcp-policy.json\`. Edit its \`agents\` object to grant only the required capabilities. Example (replace the hostnames and repository with resources you have approved):

\`\`\`json
{
  "schemaVersion": 1,
  "tenantId": "local-owner",
  "agents": {
    "code-meridian": {
      "filesystem.list_directory": {
        "enabled": true,
        "resources": { "paths": ["src/", "server/", "package.json"] }
      },
      "filesystem.read_file": {
        "enabled": true,
        "resources": { "paths": ["src/", "server/", "package.json", "package-lock.json"] }
      },
      "filesystem.propose_patch": {
        "enabled": true,
        "resources": { "paths": ["src/", "server/"] }
      },
      "github.read_file": {
        "enabled": true,
        "resources": {
          "repositories": ["buypeaky-crypto/Axon-Agents-Floor"],
          "paths": ["server/", "package.json"]
        }
      }
    },
    "research-gyre": {
      "browser.fetch_public_pages": {
        "enabled": true,
        "resources": { "hosts": ["docs.example.com", "example.com"] }
      }
    }
  }
}
\`\`\`

Run the autonomous team with the same trusted tenant identity:

\`\`\`powershell
$env:AXON_TENANT_ID = "local-owner"
npm run agents:run -- "Inspect the approved repository and propose the smallest safe next change"
\`\`\`

Available tools are intentionally limited:
- \`filesystem.list_directory\` and \`filesystem.read_file\` read only granted paths. Private state, \`.env*\`, \`.git\`, dependency folders, keys and credential-like files are blocked.
- \`filesystem.propose_patch\` saves a diff under \`.axon/proposals/<tenant-key>/\`; it never changes the target file or applies the patch.
- \`browser.fetch_public_pages\` fetches up to three explicitly supplied public URLs, only for exact approved hostnames, using DNS/private-network checks, GET-only requests and isolated Playwright contexts.
- \`github.read_file\` is read-only and limited to exact repositories and paths. A local \`AXON_GITHUB_TOKEN\` may be supplied for private repository reads; use a dedicated token/process per tenant.

The MCP stdio server runs for one tenant and one agent per process. Set \`AXON_TENANT_ID\` and \`AXON_AGENT_ID\` in the trusted MCP host launcher, then run \`npm run agents:mcp\`. Neither identity is accepted as a tool argument. The local Ollama orchestrator uses the same registry and exposes only tools granted to the current agent. Tool use is capped at six calls per agent turn and four model rounds. Each attempt records a tenant-keyed JSONL audit event with hashes, not raw file or page content.

This is a local single-operator tenant boundary. Do not run multiple customers in one shared process with a global GitHub token or shared \`AXON_WORKSPACE_ROOT\`. A hosted multi-tenant deployment must bind tenant identity to a verified Better Auth session, use a per-tenant connector credential provider and workspace root, and persist grants/audit records in the application database. Email, messaging, payments, deployments, GitHub writes and shell execution are not registered.
