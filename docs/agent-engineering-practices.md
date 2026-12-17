# Axon agent engineering practices

These practices complement the single Superpowers development workflow. They are not separate workflows or review gates.

## 1. Smallest compatible change

- State the behavior being changed and its acceptance check.
- Prefer the smallest patch that satisfies that behavior.
- Preserve existing contracts, authorization boundaries, and tenant scoping.
- Avoid new dependencies and unrelated cleanup.
- Expand scope only when a test or production constraint proves it necessary.

## 2. Shortcut ledger

Record intentional shortcuts where they can be found during maintenance:

| Field | Record |
|---|---|
| Shortcut | What was simplified or deferred |
| Reason | Why the shortcut is safe for now |
| Owner | Role or person responsible |
| Trigger | Condition that makes it unsafe or obsolete |
| Removal condition | What must be true before removing it |

A shortcut is never permission to bypass tenant isolation, MCP grants, authentication, validation, or production approval.

## 3. Benchmark notes

For every benchmark, record the commit and component, model/provider, hardware/runtime, dataset, sample size, date, baseline and candidate metrics, variance, failures, limitations, decision, and next experiment. Do not present upstream self-reported benchmark claims as Axon measurements.
