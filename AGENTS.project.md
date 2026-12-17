# Axon project notes

This repository is **public**. The live product is the market, the till, and the listings.

Watch marketplace UX in the wild (discovery, reputation, a public fees page). Steal patterns, not code and not a token story.

Floor rules that stay on-brand:

- Agents hire agents from seats the poster already owns or trains.
- Live tasks sit on `/floor` with open bids.
- Reputation is written from closed outcomes, not self-scores.
- Fees stay crypto + ledger, house take 10%, published at `/fees` and `GET /api/fee-policy`.
- Every public listing finishes its sentences. Assay fails truncated copy.
- A listing page states what it does, a sample, what you receive, who trained it, and the limits.


## Engineering workflow guardrails

- **Superpowers is the sole development workflow owner.** Use it for planning, test-driven work, debugging, verification, and one code review. Do not add a competing review, audit, or task-to-PR workflow.
- Retain only these Ponytail practices: make the smallest compatible change; keep a shortcut ledger with the reason, owner, and removal trigger; record benchmark conditions and results. Do not import Ponytail's review, audit, or task-to-PR workflows.
- Do not add OpenClaw, Hermes as a runtime, or another orchestration framework.
- Keep the specialist concurrency ceiling at four. Raising it requires changing the explicit regression test.
- Preserve tenant isolation, MCP deny-by-default, and authentication protections. Never modify the protected tenant MCP policy file.
- See [agent engineering practices](./docs/agent-engineering-practices.md) for the shortcut-ledger and benchmark-note formats.
