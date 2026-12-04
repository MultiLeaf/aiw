# Quality and Testing

Development follows TDD:

```text
Red → Green → Refactor → Verify
```

## Test organization

Tests are organized by scope and domain, never by release version or ticket number:

- **Unit tests (`src/**/*.test.ts`)**: Co-located beside the module under test (for example, `src/decision.test.ts`, `src/contracts.test.ts`, `src/ci-init.test.ts`). Fast, deterministic, and focused on pure functions and domain modules. Run individually with `npm run test:unit`.
- **Integration tests (`tests/integration/<area>/*.integration.test.ts`)**: Separated into a dedicated root directory grouped by subsystem (`adapters/`, `cli/`, `mcp/`, `tooling/`, `ui/`, `workflow/`). Covers real filesystem/Git workflows, HTTP servers, MCP request handling, and multi-command CLI lifecycles. Run individually with `npm run test:integration`.
- **Full suite (`npm test`)**: Runs both unit and integration suites via `vitest.config.ts`.

## Required checks

- Unit tests for pure functions and domain services.
- Integration tests for filesystem and package workflows.
- Contract tests for every adapter.
- End-to-end tests for install, init, sync, migration, and rollback.
- ESLint for code quality.
- Prettier for formatting.
- TypeScript strict compilation.
- Dependency and code security scans.

No feature is complete without tests for its happy path, invalid input, conflicts, and safe failure behavior.

## Emission is not usability

A test that verifies a message was emitted does not verify it is usable. Any user-facing message, gate output, skill instruction, or generated prompt that names an `aiw` command must be covered by a test that executes that command in the state the message describes and asserts it resolves or advances that state. Emission-only assertions are insufficient for messages that name commands.

`src/sdd/command-evidence.ts` extracts command mentions from shipped artifacts; a ratchet test in `src/sdd/command-evidence.test.ts` executes every command named by the generated skills and the READMEs and fails when a named command is not real. Blocking continuations follow the stronger rule from [OPP-004](opportunities/OPP-004-exact-continuation-commands.md): a message may name a command only when running that command resolves the block it was printed for — verified by executing the printed continuation.

## Friction budget

`scripts/friction-bench.mjs` drives packaged-CLI journeys (happy paths and adversarial states) and classifies every non-success exit as in-band (the printed continuation, executed, resolves or advances the block), out-of-band (guidance without the typed reason contract), or dead end (the printed continuation fails and names no way out). The budget is **zero dead ends**; CI fails on any. Out-of-band is the honest baseline to shrink over time. Runs are deterministic; the release gate re-verifies the budget and determinism via `scripts/friction-bench.node-test.mjs`.

## Completion validation

A feature is complete only when all affected layers are validated: domain, module integration, CLI or adapter integration, generated artifacts, end-to-end behavior, documentation, traceability, and security. Domain tests alone are insufficient for changes that affect external behavior or generated project state.

Externally visible tasks also require an isolated integration run by an AI subagent in a separate worktree. That run must use the packaged or executable workflow, record its outcomes, and leave the validation worktree clean.

Every launched subagent must be instructed to send a direct Orca orchestration message to the coordinator terminal when it finishes; a mailbox-only notification is insufficient. The message must include its status, validation summary, failures, and worktree cleanliness.

## Behavioral evaluation (OPP-016)

Text invariants (OPP-011) prove generated artifacts say the right things; the
behavioral scenario registry in `resources/evals/scenarios/` checks that real
coding agents do them: `aiw eval run --scenarios` replays each fixture against
a real harness CLI and asserts deterministic state outcomes (approval boundary
pending, light lane without durable artifacts, escalation after risk, bugfix
process entry, rejection → re-gate). Missing harness CLIs mark scenarios
`skipped-harness-unavailable`; usage is recorded only when harnesses report
it; pooled token budgets come from `.aiw/budgets.yml` (`evals.tokenCeiling`).
Scenarios are advisory-first (report-only) for two release cycles before the
approval-boundary family becomes a CI gate — the ratchet is declared up front.
See `resources/evals/README.md`; the registry doubles as the canonical
behavioral contract examples.

## Self-validation

AI Workflow must use itself to validate changes whenever the current capabilities support the task. Changes affecting installation, scanning, generation, migration, adapters, or project configuration must be executed against this repository and their generated output must be inspected. Unit tests alone are not sufficient for these changes.
