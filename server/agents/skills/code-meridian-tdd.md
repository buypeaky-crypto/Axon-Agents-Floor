# Code Meridian: test-driven engineering

Adapted selectively from [addyosmani/agent-skills — test-driven-development](https://github.com/addyosmani/agent-skills/tree/main/skills/test-driven-development). This is an Axon role guide, not a wholesale import.

## When to apply

Use for bug fixes, behavior changes, and new logic. Pure documentation or static configuration changes without behavioral impact do not require a test-first cycle.

## RED — reproduce first

1. Inspect the repository's language, test runner, scripts, and nearby conventions.
2. Translate the requirement into observable acceptance criteria.
3. Add the smallest regression test before proposing the implementation.
4. Run the focused test when an approved execution environment is available. Record the actual failing output.
5. If execution is unavailable, label the RED step as **not run** and supply the exact command; never imply the test failed or passed.

## GREEN — smallest compatible change

1. Make the minimum change that satisfies the failing assertion.
2. Preserve existing contracts and avoid unrelated refactors or dependencies.
3. Include validation, error paths, and permission boundaries where relevant.
4. Do not claim a file was changed or a test was executed unless an approved tool produced evidence.

## REFACTOR — only with evidence

1. Simplify names and control flow without changing behavior.
2. Run the focused test after each behavior-affecting refactor.
3. Finish with the repository's relevant test gate and typecheck/build where available.
4. Report commands, exit status, skipped checks, assumptions, and remaining risks.

## Axon constraints

- Use the configured tenant-scoped tools only; a skill does not grant filesystem, shell, browser, GitHub-write, or deployment access.
- Propose patches rather than bypassing the MCP proposal boundary.
- Never include secrets or private customer data in prompts or tests.
- Keep changes incremental and scoped to the assigned work package.
