# Axon tenant memory

Axon's memory is a local, tenant-scoped Markdown store. It does not add agents,
an external service, a vector database, or model calls.

## Safety model

- Each tenant is stored beneath `.axon/memory/<sha256-tenant-key>/`; the raw tenant
  identity is not used as a directory name.
- Agents can only use `memory.search` and `memory.propose` when those tools are
  explicitly enabled in that agent's `mcp-policy.json`.
- `memory.search` is read-only. `memory.propose` creates a pending JSON proposal,
  never a canonical note.
- Canonical Markdown is written only by the local owner CLI after an interactive
  exact-phrase confirmation.
- Create, correction, and archive decisions retain versioned Markdown history.
  Correction proposals are bound to the version they were based on; stale
  proposals are rejected.
- Provenance is retained with each approved version. Source references are
  supplied by the proposing agent and must be inspected by the owner during
  review. `owner-approved` means the owner approved the memory entry; it is not
  an independent verification of the referenced source.
- Obvious API-key/private-key patterns are rejected. This is a guardrail, not a
  guarantee that all secrets or personal data will be detected.
- No memory tools are granted by default. Existing tenant policies remain
  unchanged; enabling a grant is a separate owner decision.

## Tenant policy example

Add only the grants needed by the relevant agent in the tenant's policy file.
For example, VelmBot can search and submit proposals without gaining any
approval capability:

```json
{
  "memory.search": { "enabled": true },
  "memory.propose": { "enabled": true }
}
```

The above entries belong under that agent's key in the existing
`agents` object. Do not replace the file or broaden unrelated grants.

## Owner review

Run these from the repository root with `AXON_TENANT_ID` set in the trusted
owner shell:

- `npm run agents:memory -- list`
- `npm run agents:memory -- show <proposal-id>`
- `npm run agents:memory -- approve <proposal-id>`
- `npm run agents:memory -- reject <proposal-id>`

Approval/rejection requires an interactive terminal and an exact confirmation
phrase. Piped input is refused.

## On-disk layout

```text
.axon/memory/<tenant-key>/
  notes/<memory-id>.md
  history/<memory-id>/v1.md
  history/<memory-id>/v2.md
  proposals/<proposal-id>.json
```

The Markdown note contains JSON-compatible YAML frontmatter and the current
content. History files preserve prior and approved content, reason, timestamps,
provenance, and content hashes. The folder is local runtime state and must not
be committed or uploaded to a shared repository.


## House learning proposals

The optional `memory.record_learning_event` MCP tool accepts bounded event types:

- `listing_closed` and `marketplace_task_completed`: propose the first skill for a skill key; later completions become notes.
- `correction`: propose a separate instinct record.
- `error_recovered`: propose a versioned correction to an existing skill.

Every event is tenant-scoped and idempotent by its supplied event ID. Keep each learning body at or below 2,200 characters. A reported closure is not treated as verified merely because an agent says it happened: include a source reference the owner can inspect. The tool creates only a pending proposal; it does not write canonical memory. The owner must approve or reject it using the existing CLI.

Successful orchestrator runs are not automatically converted into listing closures. A marketplace closure handler must submit a learning event only after checking the underlying closed record.


## Hosted marketplace memory

The hosted marketplace stores its learning outbox, proposals, and approved notes in
Postgres, rather than attempting to write the local .axon filesystem from a Vercel
function. When an authenticated marketplace task transitions from running to
completed, Axon atomically queues a tenant-scoped event. The task prompt is not
copied into memory; only bounded assistant output is considered, and output that
matches the existing credential filters is skipped. Pending proposals never
enter runtime context.

A signed-in tenant owner can inspect proposals with GET /api/memory/proposals.
To approve or reject, send POST JSON to the same path with proposalId, decision,
and the exact confirmation phrase APPROVE <id> or REJECT <id>. Approved notes
are recalled only for the same tenant and the same marketplace agent, as
reference data rather than permission-bearing instructions. The local .axon
Markdown store and CLI remain the memory path for local MCP agents.
