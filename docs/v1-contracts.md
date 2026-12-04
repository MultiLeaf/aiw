# AI Workflow v1.0.0 Stability Contracts

This document records the frozen v1.0.0 compatibility contracts enforced by `src/contracts.ts` and `src/contracts.test.ts`. Within the `1.x` release line, changes to these surfaces are strictly additive; breaking removals or renames require a `2.0.0` major release.

## 1. `.aiw/` State Schemas

| File                                                            | Frozen Schema | Backward Compatibility                                                                 |
| --------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------- |
| `.aiw/manifest.yml`                                             | `schema: 1`   | Additive fields only                                                                   |
| `.aiw/profile.yml`                                              | `schema: 1`   | Additive fields only                                                                   |
| `.aiw/workflow.yml` and `.aiw/workflows/<scope>/workflow.yml`   | `schema: 1`   | Optional `branch`/`scopeKey`; legacy root supported                                    |
| `.aiw/approvals.yml` and `.aiw/workflows/<scope>/approvals.yml` | `schema: 1`   | Additive stage records                                                                 |
| `.aiw/ownership.yml`                                            | `schema: 1`   | Additive metadata only                                                                 |
| `.aiw/settings.yml`                                             | `schema: 1`   | Section-scoped (`telemetry`, `semantic`, `decision`, `ai`)                             |
| `.aiw/organization.yml`                                         | `schema: 1`   | Additive path rules                                                                    |
| `orchestration.yml`                                             | `schema: 1`   | Additive task/result fields                                                            |
| `.aiw/telemetry-buffer.jsonl`                                   | `schema: 1`   | Local-only allowlisted fields (`durationMs`, `reasonCode`, `target`)                   |
| `.aiw/checkpoints/usage-sidecar.yml`                            | `schema: 1`   | Unified token/usage ledger                                                             |
| `.aiw/digests/*.yml`                                            | `schema: 1`   | Fingerprint-bound stage digests                                                        |
| `.aiw/standards/index.yml`                                      | `schema: 1`   | Human-confirmed standards index                                                        |
| `.aiw/semantic/index.json`                                      | `schema: 2`   | Float32 Base64 vectors (`vectorB64`), `startLine`/`endLine`; reads `schema: 1` cleanly |

## 2. `BlockingError` Reason Codes

All 23 reason codes in `BLOCKING_REASON_CODES` (`src/core/blocking-reasons.ts`) are frozen for v1.x. Every blocking exit returns a machine-readable reason code (and JSON payload when `--json` is passed) alongside either an exact runnable continuation command or an explicit terminal human decision.

## 3. Public Package Exports (`package.json`)

- `@multileaf/ai-workflow` (`.`): CLI entry point (`dist/cli.js`)
- `@multileaf/ai-workflow/plugin-sdk`: Plugin authoring and validation SDK
- `@multileaf/ai-workflow/orchestration`: Multi-agent task DAG execution, CLI runner, worktree isolation, and integration forecasting
- `@multileaf/ai-workflow/mcp`: Local stdio MCP JSON-RPC 2.0 server, tools, resources, in-memory index cache, and multi-target config installers
- `@multileaf/ai-workflow/contracts`: Frozen v1.0.0 contract constants and verification helpers

## 4. MCP Tools & Resources (`aiw mcp`)

- **Tools (9):** `aiw_semantic_query`, `aiw_next`, `aiw_status`, `aiw_workflow_summary`, `aiw_risk_assess`, `aiw_read_slice`, `aiw_stage_digest`, `aiw_gate_check`, `aiw_standards`
- **Resources (3):** `aiw://profile`, `aiw://workflow`, `aiw://standards`

## 5. Removed v0.x CLI Aliases

Legacy top-level commands deprecated in `v0.26.0` are removed in `v1.0.0` and return an actionable migration error pointing to the canonical grouped command:

| Removed v0.x Command      | Canonical v1.0.0 Command             |
| ------------------------- | ------------------------------------ |
| `aiw token-usage`         | `aiw usage tokens`                   |
| `aiw task-usage`          | `aiw usage tasks`                    |
| `aiw cost-report`         | `aiw usage cost`                     |
| `aiw usage-sidecar`       | `aiw usage <record\|report\|import>` |
| `aiw context-bench`       | `aiw context bench`                  |
| `aiw context-summary`     | `aiw context summary`                |
| `aiw context-quality`     | `aiw context quality`                |
| `aiw audit-package`       | `aiw package audit`                  |
| `aiw verify-package`      | `aiw package verify`                 |
| `aiw organization-policy` | `aiw policy init`                    |
| `aiw policy-check`        | `aiw policy check`                   |
| `aiw parity`              | Removed (unused island module)       |
| `aiw routing`             | Removed (unused island module)       |

## 6. Curated Stack Packs Registry

Core bundled resources (`resources/package.yaml`) are stack-agnostic in `v1.0.0`. Optional stack packs live as standalone `schema: 1` packages under `registry/packs/<stack>/package.yaml`, indexed by `registry/index.json` and discoverable via `aiw registry --stacks` or remotely over HTTPS via `aiw registry --remote`:

- `multileaf/pack-nestjs` (`skills/nestjs-development`, `agents/nestjs-engineer`)
- `multileaf/pack-prisma` (`skills/prisma-data-access`, `agents/prisma-engineer`, `rules/data-access-policy`)
- `multileaf/pack-vite` (`skills/vite-frontend`)
- `multileaf/pack-python` (`skills/python-development`, `agents/python-engineer`)
- `multileaf/pack-go` (`skills/go-development`, `agents/go-engineer`)
