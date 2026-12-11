# Release Backlog

## Version 0.1.0

- [x] **REL-001** Prepare a reproducible release candidate. _Acceptance:_ metadata, changelog, package allowlist, clean compilation, automated release checks, exact-tarball smoke tests, and provenance-ready CI are present and validated.
- [x] **REL-002** Approve the public package license and configure secure npm publishing for `MultiLeaf/aiw`. _Acceptance:_ MIT is approved, the granular bootstrap token is stored only as an environment secret, and the protected GitHub `npm` environment requires review, rejects administrative bypass, and accepts only version tags.
- [x] **REL-003** Publish and verify version `0.1.0`. _Acceptance:_ the signed Git tag, GitHub release, npm package, provenance statement, clean `npx` installation, and post-publication smoke tests all agree on the immutable version.

## Next (Post-0.21.0 Flow & Architecture Improvements)

### 1. Local Models Resilience & Incremental Semantic Indexing

- [x] **FLOW-001** Make local decision and embedding models resilient, incremental, and integrated into SDD stages.
  - Graceful fallback with a clear warning when Ollama is offline during `aiw recommend` or `aiw semantic` (instead of hard-failing with exit code 1).
  - Configurable `fetch` timeouts for `decision` and `semantic` providers, plus clearer default model guidance during onboarding.
  - Incremental semantic indexing (`aiw semantic index`) keyed by per-file content hash so unchanged files are not re-embedded on every run.
  - Optional semantic context injection into `technical-design`, `plan`, and `diagnosis` scaffolding, plus advisory pre-triage in `aiw gate review` / `aiw risk`.
  - _Acceptance:_ offline Ollama degrades cleanly with deterministic fallback and warning; unchanged files skip re-embedding; timeouts and fallback paths are covered by unit tests.

### 2. Telemetry Hygiene & Local Insights

- [x] **FLOW-002** Eliminate telemetry Git noise, keep the command whitelist complete, add local summary reporting, and wire multi-harness executable hooks (`claude-code`, `antigravity`, `gemini`, `cursor`, `pi`, `opencode`, `codex`) with best-effort transcript usage auto-import.
  - Ensure `.aiw/telemetry-buffer.jsonl` is ignored or stored cleanly so read-only commands (`status`, `doctor`) never dirty tracked Git state.
  - Sync `TELEMETRY_COMMANDS` with all registered CLI commands (including `prd`, `pr`, `orchestrate`, `usage-sidecar`) with a parity test so new commands never fall back to `"unknown"`.
  - Add `aiw telemetry summary` to report local command frequency and failure rates without external transmission.
  - _Acceptance:_ running `aiw status`/`aiw doctor` leaves `git status` clean; telemetry command parity test passes; `aiw telemetry summary` renders deterministic local metrics.

### 3. Artifact & Checkpoint Lifecycle Hygiene

- [x] **FLOW-003** Add checkpoint pruning and a unified active-workflow status view.
  - Add `aiw workflow prune` (with `--dry-run` and `--keep=<N>`) to archive or remove old closed `task-light-*.yml` and `workflow-*-approvals.yml` checkpoints under `.aiw/checkpoints/`.
  - Add `aiw workflow summary` (and enrich `aiw status`) to show the active workflow's stage tree, artifact paths, gate states, and next required action in one screen.
  - _Acceptance:_ `aiw workflow prune --dry-run` previews without mutating state and never touches active workflow checkpoints; `aiw workflow summary` accurately reflects ledger and artifact state.

### 4. Skills, Agents, Rules & Hooks Coverage

- [x] **FLOW-004** Close resource gaps across workflow stages, common stacks, and hook validation.
  - Add dedicated bundled skills for uncovered workflow stages: `product-requirements`, `bugfix-diagnosis`, and `release-management` (aligned with `resources/hooks/pre-release.md`).
  - Broaden bundled agent/skill coverage beyond NestJS/Prisma/Vite with stack-agnostic or high-demand roles (e.g., `bugfix-investigator`, Python/Go/React-Next.js specialists).
  - Extend `aiw doctor` to verify installed project hooks remain in sync with bundled hook contracts.
  - _Acceptance:_ new skills and agents pass `validatePackageContract`, adapter rendering across all 7 targets, and `npm run release:check`.

### 5. SDD Workflow Ergonomics & Plan-to-Orchestrate Bridge

- [x] **FLOW-005** Reduce stage-to-stage friction and connect `plan` directly to multi-agent orchestration.
  - Add `aiw next` to inspect the active workflow and print (or guide) the exact next command: missing artifact, pending gate, or required human approval.
  - Support `aiw workflow start --skip=<stage1,stage2> --skip-reason=<reason>` to batch-skip optional stages (`brainstorming`, `product-requirements`, `technical-design`, `pr`) up front.
  - Add `aiw orchestrate --from-plan` to generate a draft `orchestration.yml` task graph from the active implementation plan's tasks and dependencies.
  - _Acceptance:_ `aiw next` deterministically identifies the next action across `feature`, `bugfix`, and `refactor` processes; batch `--skip` rejects required stages; `--from-plan` produces a valid schema-1 orchestration plan.

## Phase 1 (`v0.24.0`) — Cleanup, Contradictions & Universal Decision Driver

- [x] **V24-001** Ship a universal OpenAI-compatible JSON decision driver (`transport: auto | systemone | openai-json`) in `src/decision.ts` and update onboarding + `aiw decision status`.
  - Keep `/v1/systemone` for Clef models (`clef*`) and auto-select `/v1/chat/completions` structured JSON (`json_schema` with automatic `json_object` fallback) for all other local Ollama and external OpenAI-compatible models.
  - Validate decision models with a live 1-question decision probe during onboarding and show model-appropriate examples.
- [x] **V24-002** Align `ai-init`, legacy skills, orphan recommendations, MCP doctor checks, and onboarding prompts.
  - Update `brainstorming`, `requirements-specification`, and `implementation-planning` skills away from legacy fixed paths; deduplicate repeated widget boilerplate; bring `renderAiInit` up to date with `aiw next`, `--skip`, `light lane`, `bugfix`/`idea-assessment`, `aiw mcp`, and `aiw hooks`.
  - Connect orphan bundled resources (`adversarial-review`, `pr-submission`, `pr-readiness`, `documentation-maintenance`, `documentation-writer`) into `src/recommendations.ts`.
  - Validate project MCP config health in `aiw doctor` and offer `aiw mcp install` / `aiw hooks install` during interactive install.
- [x] **V24-003** Enrich local telemetry, consolidate `usage.yml` into `usage-sidecar.yml`, and modularize oversized command files.
  - Add local-only `durationMs`, `reasonCode`, and `target` fields to `TelemetryEvent` and p50/p95 + top-blocker reporting to `aiw telemetry summary`.
  - Consolidate token/usage persistence on `usage-sidecar.yml` (keeping backward-compatible reads of `usage.yml`).
  - Split `src/commands/intelligence.ts` (>800 LOC) and `src/commands/runtime-tools.ts` (>750 LOC) into focused `<450` LOC command modules.

## Phase 2 (`v0.25.0`) — Semantic Engine v2, Fast MCP & Token Efficiency

- [x] **V25-001** Upgrade semantic index to `schema: 2` with Base64 `Float32Array` vectors, pre-normalized norms, `startLine`/`endLine`, chunk overlap, and `--path` / `--exclude-tests` filters.
- [x] **V25-002** Upgrade `aiw mcp` with in-memory index caching (invalidated by file `mtimeMs`/`size`), `aiw_read_slice`, `aiw_stage_digest`, `aiw_gate_check`, `aiw_standards`, and MCP resources (`aiw://profile`, `aiw://workflow`, `aiw://standards`).
- [x] **V25-003** Add file-scoped `globs`/`paths` frontmatter rendering for Cursor, Claude Code, and Antigravity adapters and consolidate micro-rules (<200 B) into cohesive rule packs.

## Phase 3 (`v0.26.0`) — Concurrency, CLI Consolidation & Renewed Dashboard

- [x] **V26-001** Support concurrent multi-workflow state keyed by Git branch / worktree alongside `orchestrate --isolate`.
- [x] **V26-002** Consolidate fragmented CLI top-level commands into grouped namespaces (`aiw usage`, `aiw context`, `aiw package`, `aiw policy`) with soft deprecation notices on legacy aliases, and retire unused island modules and passive markdown hooks.
- [x] **V26-003** Renew `aiw ui` (`src/dashboard.ts`) using real domain parsers (`parseManifest`, `parseProfile`, `buildWorkflowSummary`, `summarizeUsageSidecar`, `summarizeTelemetryEvents`, `inspectHarnessHooks`, `inspectMcpConfig`).

## Phase 4 (`v1.0.0`) — Stability, Matrix & Ecosystem

- [x] **V100-001** Raise `engines.node` to `>=20.19.0` and run CI across a Node 20 / 22 / 24 matrix.
- [x] **V100-002** Freeze `.aiw/*.yml` schemas, `BlockingError` reason codes, and public exports (`plugin-sdk`, `orchestration`, `mcp` tools), and remove deprecated CLI aliases.
- [x] **V100-003** Separate optional stack packs (NestJS, Prisma, Vite, Python, Go) into a curated remote registry.

## Version 1.1.0 — Radical Ergonomics (Post-1.0.0)

- [x] **V110-001** Add guided one-step `aiw setup` command chaining `install → scan → recommend → sync → optional MCP/hooks/semantic → doctor` in both interactive and `--yes` / `--dry-run` modes without manual fingerprint copy-paste.
- [x] **V110-002** Add `aiw next --run` (execute next step or prompt for human gate approval) and `aiw task start --auto` (automatic `light` vs `full` lane suggestion from repository/risk signals).
- [x] **V110-003** Add incremental lazy auto-refresh to MCP `aiw_semantic_query` so changed files are re-indexed automatically by content hash with graceful offline fallback.

## Version 1.2.0 — Remote Stack Pack Ecosystem & GitHub Bridge

- [x] **V120-001** Add `aiw pack <install|list|update|remove>` to install, verify (SHA-256), cache (`.aiw/packs/`), lock (`.aiw/lock.yml`), and resolve optional stack packs from the curated remote registry.
- [x] **V120-002** Add native GitHub bridge (`aiw task start --issue=<N>` and `aiw pr --open`) importing issue metadata into workflow start and opening/updating PRs with traceability, verification, and risk summaries.
- [x] **V120-003** Refresh `README.md` to lead with the modern `v1.1+` ergonomics flow (`aiw setup`, `aiw task start --auto`, `aiw next --run`, MCP auto-refresh, and curated stack packs).

## Version 1.3.0 — Teams & Interactive UX

- [x] **V130-001** Make `aiw ui` interactive on `127.0.0.1` with session-token-protected gate approve/reject actions, stage artifact inspection, and live `sync --preview` diff review.
- [x] **V130-002** Add `aiw ci init` to scaffold a turnkey GitHub Actions workflow running `aiw doctor`, `aiw policy check`, and detected repository quality commands on PRs.

## Version 1.4.0 — Lean Docs, Token Efficiency, Telemetry UX & Role-Based Agents

- [x] **V140-001** Slim down `README.md` into a concise landing page, split deep guides into focused `docs/*.md` files (`quickstart.md`, `sdd-workflow.md`, `local-ui-and-mcp.md`), and refresh all documentation to align with `v1.3+` commands and the modular domain architecture.
- [x] **V140-002** Review telemetry capture/visualization end-to-end and upgrade `aiw ui` to display rich telemetry & usage analytics (command frequency, latency distribution, top blockers, and token trends).
- [x] **V140-003** Build real benchmarks for embedding and decision models to measure token consumption and SDD impact; optimize token-bearing workflows (embeddings, heartbeat, checkpoints, digests) and evaluate CLI-first guidance vs MCP tool-schema overhead.
- [x] **V140-004** Actively integrate agents into SDD stages by modeling neutral role-based agents that each target adapter compiles into specialized native harness agents.

## Version 1.4.1 — Benchmark-Driven Efficiency & Low-Overhead Defaults

Derived from the 37-run empirical benchmark on `@multileaf/ai-workflow@1.4.0` ([Embedding & AIW Benchmark Report](embedding-benchmark-v1.4.md)):

- [x] **V141-001** Scope `aiw semantic index` to code paths by default (exclude non-code markdown/doc/registry directories such as `docs/`, `CHANGELOG.md`, `resources/`, and `registry/` unless opted in via `--include-docs` / `semantic.includeDocs: true`), cutting index build tokens, latency, and disk size by ~40% while improving code retrieval precision.
- [x] **V141-002** Eliminate bare `aiw` CLI assumptions in generated root context files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`), using `npx --no-install aiw` / `npx @multileaf/ai-workflow` so harnesses without a global `aiw` binary never waste turns on `exit=127` recovery errors.
- [x] **V141-003** Scope standing rules with tighter `globs` (especially `documentation-policy` scoped to `docs/**`, `README.md`, `CHANGELOG.md`) and slim standing root context for small/localized tasks so thorough agents do not incur unprompted doc/changelog churn or token overhead on code-only tasks.
- [x] **V141-004** Position local embeddings explicitly as an advanced opt-in for large repositories (>300–500 source files) or opaque legacy codebases, defaulting medium/small repos to zero-cost BM25 lexical search + native harness search while guiding clear `light` vs `full` lane proportionality.

## Version 1.5.0 — Adaptive Workflow Engine & Structural Context

Replaces static upfront lane guessing with an evidence-driven **adaptive workflow engine**, complemented by zero-Ollama structural context and agent-efficient execution:

- [x] **V150-001** Build the hybrid adaptive scope evaluation engine (`src/sdd/adaptive-scope.ts`), additive `adaptive` ledger/session state (`activeStages`, `pendingEscalation`, `acknowledgedScope`, `scopeRevisions`), gray-zone cascade (`aiw decision` → `scope-assessor` `modelTier: fast` subagent → direct human fallback), and the bundled read-only `resources/agents/scope-assessor.md` agent.
- [x] **V150-002** Add `aiw scope <check|accept|keep>` CLI commands and wire adaptive scope re-evaluation across `aiw task start --auto`/`--lane=adaptive`, `aiw next`, `aiw gate`, risk-scaled review depth (`low` → verify only, `medium` → standard review, `high` → adversarial review + traceability), `aiw ui`, and skills (`ai-init`, `ticket`, `tdd-development`).
- [x] **V150-003** Add a zero-Ollama structural Repo Map (`aiw map`, `.aiw/repo-map.yml` built during `aiw scan`) extracting module exports, signatures, and cross-module dependencies in `<200ms` to inform `aiw scope check`, `plan`, and `diagnosis` without embedding overhead.
- [x] **V150-004** Add `--compact` agent-oriented output mode on high-frequency commands (`next`, `status`, `gate`, `risk assess`, `scope check`) and automatic stage digest injection across scaffolds and subagent briefs to cut multi-stage token usage.
- [x] **V150-005** Run Benchmark v2 evaluating Baseline vs AIW `adaptive` vs AIW `full` on ambiguous multi-module features (6–12 files), forced compaction recovery sessions, and seeded bugs/security defects to empirically validate quality gains and token savings. ([Adaptive Benchmark Report v1.5](adaptive-benchmark-v1.5.md))

## Version 1.6.0 — Scoped Context Hygiene, Skill Router & Bounded Orchestration

Eliminates startup static context rot across harnesses, turns skills into scoped/testable on-demand capabilities, trims verbose verification output deterministically, and closes the bounded adversarial review loop inside `aiw orchestrate`:

- [x] **V160-001** Progressive Skill Exposure & Scoped Skill Router (`aiw skills load` / `aiw skills list`).
  - Extend neutral skill frontmatter with additive declarative metadata (`scope: { lanes, stages, paths }`, `permissions: { mode: read-only | write, allowedTools, allowedMcp }`, `exposure: core | on-demand`, `limits: { maxTokens }`), compiled per target so unsupported keys are stripped cleanly before reaching plain-context harnesses.
  - Shrink default harness-installed skill index from ~19–22 always-loaded skills to 3–4 core entry skills (`ai-init`, `ticket`, `bugfix-diagnosis`, `research`), keeping stage/specialist skills in the internal `.aiw/skills/` catalog loaded on demand via `aiw skills load <name>` / `aiw skills list --stage=<stage> --path=<glob>` and surfaced selectively by `aiw next --compact` (plus `aiw_load_skill` in MCP when enabled), with an explicit opt-in flag (`--all-skills`) for backward compatibility.
  - Enforce declared skill permissions (`read-only`, `allowedTools`, path boundaries) at runtime through `aiw policy` and executable harness hooks (`PreToolUse` / wrappers).
  - _Acceptance:_ default `aiw sync` cuts harness-indexed skill prompt overhead by `>=70%`; `aiw skills load` filters deterministically by active lane/stage/paths; all 7 target adapters strip unsupported frontmatter cleanly without raw YAML leakage.
- [x] **V160-002** Static Context Budget Auditor (`aiw context audit`) & Prompt-Cache Stability.
  - Add `aiw context audit [--json] [--compact] [--budget-pct=<N>]` to measure the repository's fixed startup context tax across root files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`), active standing rules, harness-indexed skill frontmatter, and configured MCP server schemas.
  - Flag context-rot anti-patterns: static tax exceeding budget threshold (default `5–10%` of model window), rules duplicating mechanical linter/typecheck/`aiw gate` checks (0-token principle), redundant MCP servers where a CLI already exists (`gh`, `git`, `aiw`), and oversized global rules (`>150` lines) that should be path-scoped.
  - Audit and enforce prompt-cache stability across all generated static files (`AGENTS.md`, compiled rules, skill indexes, digests) by removing volatile timestamps, run counters, or non-deterministic ordering that invalidates provider prompt caches.
  - _Acceptance:_ `aiw context audit` outputs deterministic per-layer token estimates and prioritized remediation advice; repeated `aiw sync` runs produce byte-identical static files verified by automated tests.
- [x] **V160-003** Deterministic Output Trimming for Quality Gates & Verification (`aiw gate` / `aiw verify`).
  - Add deterministic failure extraction and log trimming (`--trim`, enabled by default with `--compact`) for common test runners (`vitest`, `jest`, `node --test`, `pytest`, `go test`), linters (`eslint`), and typecheckers (`tsc`).
  - Return compact structured summaries (failing test names, `file:line` locations, assertion diffs, and concise stack traces) to the agent while persisting full raw logs under `.aiw/` for deep debugging.
  - _Acceptance:_ failing multi-suite test/lint runs reduce agent-facing log tokens by `>=70%` while preserving exact failing file/line/assertion evidence and full raw log access.
- [x] **V160-004** Bounded Adversarial Review Loop & Circuit Breakers in `aiw orchestrate`.
  - Add a bounded `Implementer → Mechanical Pre-Filter (aiw gate) → Clean-Context Adversarial Reviewer → Fix` execution loop (`--review-loop`, `--max-iterations=2|3`) where the reviewer receives only the approved spec, standards/policies, `git diff`, and gate output (never the implementer's chat history) and emits structured JSON findings (`file`, `line`, `specCriterion`, `severity: blocker | warning | nit`).
  - Short-circuit mechanical `aiw gate` failures back to the implementer before spending reviewer tokens; loop only on `blocker` findings and automatically escalate to human approval (`aiw approve` / `aiw ui`) when `maxIterations` is reached.
  - Wire per-subtask token/time budgets (`aiw usage`), repetitive-failure circuit breakers (`aiw heartbeat`, aborting after 3 identical failing edit/test cycles), and per-role model tier routing (`fast` for research/digests, `balanced`/`reasoning` for implementation and distinct-model adversarial review).
  - _Acceptance:_ mechanical gate failures never invoke the reviewer; clean-context review loops deterministically up to `maxIterations` and escalates with structured findings; circuit breakers halt stuck subtasks with explicit reason codes.
- [x] **V160-005** Skill Evaluation & Regression Harness (`aiw skills test`).
  - Add `aiw skills test [skill-name]` backed by declarative test cases validating skill trigger precision/recall, token footprint budgets, frontmatter/adapter compilation parity across all 7 targets, and declared read-only/tool permission contracts.
  - Wire `aiw skills test` into `npm run check` and `aiw ci init` templates so bundled and project-authored skills cannot silently bloat startup context or regress activation boundaries.
  - _Acceptance:_ bundled core and on-demand skills pass deterministic offline trigger, budget, and contract checks (with optional live model-backed trigger probes).
- [x] **V160-006** Lean Onboarding, `v1.5+`/`v1.6` README Refresh, GitHub Discoverability & Benchmark v3. ([Context Hygiene & Skill Router Benchmark v1.6](context-hygiene-benchmark-v1.6.md))
  - Refresh `README.md` and `docs/quickstart.md` to lead with the adaptive workflow engine (`aiw task start --auto`, `aiw scope`, `aiw map`, `--compact`, Scoped Skill Router), presenting a minimal 3-step human surface (`aiw setup` → chat skills `/ticket`, `/bugfix-diagnosis`, `/research` → approve in `aiw ui` / `aiw approve`) while clearly framing the 30+ subcommands as the agent's internal engine.
  - Configure GitHub repository metadata (`About` description, homepage, and discovery topics: `ai-agents`, `spec-driven-development`, `mcp`, `claude-code`, `cursor`, `codex`, `agent-skills`).
  - Run Benchmark v3 comparing `v1.5.0` vs `v1.6.0` on startup static context tax, skill-router savings, trimmed gate failure loops, and bounded adversarial review defect detection.
  - _Acceptance:_ `README.md` accurately reflects `v1.5+`/`v1.6` in a concise landing layout; GitHub metadata/topics are live; empirical Benchmark v3 report documents measurable startup and loop token reductions with zero quality regression.

## Version 1.7.0 — Lifecycle Updates, Monorepo Intelligence, v1.6 Dashboard & Live Validation

Closes the post-`v1.6.0` adoption, visibility, and scale gaps: unified configurable update detection & safe upgrades across CLI/skills/packs, full `v1.6` observability in `aiw ui`, monorepo & alias-aware `repo-map` v2, team skill authoring (`aiw skills init`), internal modularization, and live multi-harness agent benchmarking:

- [x] **V170-001** Unified Update Detection, Safe Upgrade & Configurable Auto-Check (`aiw update <check|apply|config>` + `--prune` migration).
  - Add an update engine (`src/packages/update-checker.ts`) detecting 4 sources in one report: (1) local offline workspace drift (running CLI version & bundled resource hashes vs `.aiw/manifest.yml` / `.aiw/lock.yml`, stale hooks/rules, and orphaned `on-demand` skills from `v1.4/v1.5`), (2) latest `@multileaf/ai-workflow` version on npm, (3) newer stack pack versions for `.aiw/packs/`, and (4) external skills / private packages in `.aiw/lock.yml`.
  - Persist configurable policy under `updates` in `.aiw/settings.yml` (`mode: auto-check | notify | manual | off`, default `auto-check`; `checkIntervalHours: 24`; `channel: stable | prerelease`; per-target toggles), caching read-only remote version metadata in gitignored `.aiw/update-cache.yml` with a short `1.5s` timeout, silent offline fallback, zero telemetry/user payload, and automatic suppression under `CI=true`, `AIW_NO_UPDATE_CHECK=1`, `--no-update-check`, or `--json`.
  - Keep mutating remote downloads (`aiw update apply --remote`) gated behind explicit `network:external`, SHA-256 verification, and organization policy; add safe `--prune` cleanup in `aiw update apply` / `aiw sync` and dogfood it on this repository so `aiw context audit --strict` passes with `0 findings`.
  - Surface a discrete 1-line notice in `aiw status` and `aiw doctor`, and a compact local drift hint in `aiw next` whenever synced skills/hooks lag behind the running CLI.
  - _Acceptance:_ offline drift detection works in `0ms` network; remote `auto-check` respects `24h` TTL, `--no-update-check`, `AIW_NO_UPDATE_CHECK=1`, and `CI=true`; `aiw update apply --dry-run` previews without mutating; dogfooding leaves this repo at `aiw context audit --strict` PASS (`0 findings`).
- [x] **V170-002** `aiw ui` v1.6+ Upgrade (Context Hygiene, Skill Router, Bounded Reviews, Raw Logs & Interactive Updates).
  - Extend `src/ui/dashboard-model.ts` and `src/ui/dashboard-render.ts` (preserving zero inline JS, strict `default-src 'none'` CSP, loopback-only binding, and CSRF tokens) with panels for: Static Context Budget (`aiw context audit` gauge, layer breakdown, findings, estimated savings), Scoped Skill Router (core vs on-demand catalog, active skill checkpoint, skill guard status, `aiw skills test` health), Bounded Review Loops & `.aiw/logs/` trimmed raw log viewer, and an interactive **Updates Available** badge/panel (`POST /updates/check`, `POST /updates/preview`, `POST /updates/apply`).
  - _Acceptance:_ all new panels render deterministically from domain parsers with zero inline scripts, full CSRF/Host/Origin validation, and path-confined `.aiw/logs/` reading covered by unit and HTTP tests.
- [x] **V170-003** Monorepo / Multi-Package Awareness & `repo-map` v2.
  - Detect workspace layouts (`pnpm-workspace.yaml`, `package.json` `workspaces`, `turbo.json`, `nx.json`, and polyglot sub-app directories) during `aiw scan` and store workspace metadata additively in `.aiw/profile.yml`.
  - Scope `aiw verify --run` and `aiw gate --cmd` to packages affected by the active diff (with `--all-packages` opt-out) and teach `aiw scope check` to distinguish intra-package changes from cross-package blast radius (`shared/` → downstream apps).
  - Upgrade `src/intelligence/repo-map.ts` (`aiw map`) to resolve `tsconfig.json` `paths` aliases, barrel re-exports (`export * from`), and workspace package imports while staying `<250ms` offline with zero Ollama dependency.
  - _Acceptance:_ monorepo fixtures correctly scope verification to affected packages, compute cross-package blast radius accurately, and resolve `tsconfig` path aliases + barrel re-exports in unit and CLI integration tests.
- [x] **V170-004** Team Skill Authoring Scaffolder (`aiw skills init`) & v1.6 Pack Contracts.
  - Add `aiw skills init <name> [--exposure=core|on-demand] [--mode=read-only|write] [--stages=...] [--paths=...]` generating a compliant neutral `SKILL.md` with valid v1.6 frontmatter plus matching trigger test cases in `.aiw/eval/skill-tests.yml`.
  - Extend `aiw pack` validation and `aiw skills test` so curated and team-authored stack packs can ship scoped v1.6 skills with verified trigger suites and permission contracts.
  - _Acceptance:_ newly scaffolded skills immediately pass `aiw skills test --compact` and compile cleanly across all 7 target adapters without manual edits.
- [x] **V170-005** Internal Modularization & Dependency Hygiene.
  - Split oversized command modules back under the `<500` LOC maintainability threshold (`src/commands/packages-policy.ts` → `skills-cmd.ts`, `policy-cmd.ts`, `packages-cmd.ts`; `src/commands/sdd-artifacts.ts` → `verify-gate-cmd.ts`, `sdd-artifacts.ts`) while preserving all CLI behaviors and `src/architecture.test.ts` boundaries.
  - Resolve the low-severity `minimatch` advisory (`npm audit fix`) and verify `npm audit` reports `0` vulnerabilities.
  - _Acceptance:_ refactored modules stay `<500` LOC each, `npm run check` and `src/architecture.test.ts` pass with zero regressions, and `npm audit` is clean.
- [x] **V170-006** Live End-to-End Coding-Agent Benchmark (`v1.6/v1.7` vs `v1.4` vs Baseline). ([Live Coding-Agent Benchmark Report v1.7](live-agent-benchmark-v1.7.md))
  - Run a reproducible multi-task live benchmark across real coding harnesses measuring spontaneous `aiw skills load` discovery rate under 4 core skills, `PreToolUse` skill-guard false positives/negatives, real provider `cache-read` vs `fresh-input` USD cost, and defect detection.
  - Tune `ai-init` / `aiw next` skill-router pointers based on empirical findings and publish the report in `docs/live-agent-benchmark-v1.7.md`.
  - _Acceptance:_ live benchmark data documents real-harness skill-load recall, cache-hit stability, and cost deltas, with any discovered prompt/routing friction fixed and covered by regression tests.
