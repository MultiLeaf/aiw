# Changelog

All notable changes to this project are documented in this file. The format follows Keep a Changelog, and versions follow Semantic Versioning.

## [Unreleased]

## [1.7.0] - 2026-12-11

**Lifecycle Updates, Monorepo Intelligence, v1.6 Dashboard & Live Multi-Harness Validation**: unified update detection and safe upgrades (`aiw update <check|apply|config>` + `--prune`), full `v1.6+` observability and interactive updates in `aiw ui`, workspace-aware verification and alias/barrel-resolving `repo-map` v2, team skill authoring (`aiw skills init`) with `v1.6` pack contracts, internal command modularization (`<500` LOC) with `0` audit advisories, and a 16-run live coding-agent benchmark across Codex and Antigravity (`docs/live-agent-benchmark-v1.7.md`).

### Added

- **Unified Update Detection, Safe Upgrade & Configurable Auto-Check (`V170-001`, `#104`)**:
  - Added `src/packages/update-checker.ts` and `aiw update <check|apply|config>` detecting 4 update sources in one report: local offline workspace drift (running CLI vs `.aiw/manifest.yml`/`.aiw/lock.yml`, stale hooks/rules, orphaned legacy skills), latest `@multileaf/ai-workflow` on npm, newer stack pack versions, and external skills/packages in `.aiw/lock.yml`.
  - Persisted configurable update policy under `updates` in `.aiw/settings.yml` (`mode: auto-check | notify | manual | off`, default `auto-check`, `24h` TTL in gitignored `.aiw/update-cache.yml`, `1.5s` timeout, silent offline fallback, automatic suppression under `CI=true`, `AIW_NO_UPDATE_CHECK=1`, `--no-update-check`, or `--json`).
  - Added `--prune` cleanup in `aiw update apply` and `aiw sync` to remove orphaned legacy on-demand skills from target directories, plus discrete 1-line update/drift notices in `aiw status`, `aiw doctor`, and `aiw next`.
- **`aiw ui` v1.6+ Upgrade (`V170-002`, `#105`)**:
  - Added `src/ui/dashboard-hygiene-model.ts` and `src/ui/dashboard-hygiene.ts` surfacing Static Context Budget (`aiw context audit`), Scoped Skill Router catalog + active guard + `aiw skills test` health, Bounded Review Loops with path-confined `.aiw/logs/` raw log viewer (`GET /api/log?name=...`), and an interactive **Updates Available** badge/panel (`GET /api/updates`, CSRF/Origin-protected `POST /updates/check|preview|apply`) with zero inline JS and strict `default-src 'none'` CSP.
- **Monorepo / Multi-Package Awareness & `repo-map` v2 (`V170-003`, `#106`)**:
  - Added `src/intelligence/workspaces.ts` detecting `pnpm-workspace.yaml`, `package.json` `workspaces`, `turbo.json`, `nx.json`, and polyglot sub-app directories during `aiw scan`.
  - Upgraded `src/intelligence/repo-map.ts` to resolve JSONC `tsconfig.json` `paths` aliases, workspace package imports, and transitive barrel re-exports (`export * from`), computing `directPackages`, `dependentPackages`, and `crossPackage` blast radius.
  - Scoped `aiw verify --run` to packages affected by the active diff (with `--all-packages` opt-out) and wired cross-package blast radius into `aiw scope check`.
- **Team Skill Authoring Scaffolder & v1.6 Pack Contracts (`V170-004`, `#107`)**:
  - Added `src/sdd/skill-scaffolder.ts` and `aiw skills init <name> [--exposure=core|on-demand] [--mode=read-only|write] [--stages=...] [--paths=...]` scaffolding compliant neutral `SKILL.md` files plus trigger test suites in `.aiw/eval/skill-tests.yml`.
  - Extended `src/packages/pack-manager.ts`, `src/sdd/skill-router.ts`, and `src/eval/skill-eval.ts` so installed stack packs ship validated scoped `v1.6` skills and declarative trigger test suites.
- **Live End-to-End Coding-Agent Benchmark & Skill-Router Tuning (`V170-006`, `#109`)**:
  - Added reproducible live multi-harness benchmark runner (`scripts/live-agent-bench-v1.7.mjs`) and published `docs/live-agent-benchmark-v1.7.md` covering 16 live runs across Codex (`codex-cli`) and Antigravity (`agy`) plus a `PreToolUse` `--from-hook` enforcement probe (`6/6` pass, `0` FP, `0` FN).
  - Added a prompt-cache-stable `## Scoped skills (on-demand)` pointer in generated `root-context.md` (`src/intelligence/generator.ts`) and `renderAiInit` (`src/adapters/adapter.ts`), lifting T1 spontaneous `aiw skills load` recall from `0%` to `100%` across both harnesses while cutting total live tokens by `-29.5%` and wall-clock time by `-31.6%` vs Legacy `--all-skills`.

### Changed

- **Internal Command Modularization (`V170-005`, `#108`)**:
  - Split `src/commands/packages-policy.ts` (`1,078 → 356` LOC) with `src/commands/skills-cmd.ts` and `src/commands/policy-cmd.ts`, and split `src/commands/sdd-artifacts.ts` (`894 → 330` LOC) with `src/commands/verify-cmd.ts` and `src/commands/gate-cmd.ts`, bringing all command modules back under `<500` LOC while preserving all CLI behaviors and architecture boundaries.

### Fixed

- **Dependency Hygiene (`V170-005`, `#108`)**:
  - Resolved the low-severity `minimatch` advisory via `npm audit fix` (`npm audit` now reports `0` vulnerabilities).

## [1.6.0] - 2026-12-10

**Scoped Context Hygiene, Progressive Skill Router & Bounded Adversarial Orchestration**: progressive 4-core-skill exposure (`-81%` global startup index overhead), static context budget auditing (`aiw context audit`), deterministic failure-log output trimming (`aiw verify` / `aiw gate`), bounded clean-context adversarial review loops (`aiw orchestrate --review-loop`), automated skill regression testing (`aiw skills test`), lean onboarding docs, and Benchmark v3 validation (`docs/context-hygiene-benchmark-v1.6.md`).

### Added

- **Progressive Skill Exposure, Scoped Skill Router & Runtime Tool Guardrails (`V160-001`, `#97`)**:
  - Added `src/adapters/skill-compiler.ts` and enriched all 22 bundled skills with additive YAML frontmatter (`exposure: core | on-demand`, `scope: { lanes, stages, paths }`, `permissions: { mode, allowedTools, allowedMcp }`, `limits: { maxTokens }`).
  - Added `src/sdd/skill-router.ts`, `aiw skills <list|load|clear>`, `aiw policy check-tool`, optional `PreToolUse` skill guard hook (`aiw hooks install --with-skill-guard`), active-skill checkpointing (`.aiw/checkpoints/active-skill.yml`), stage-matched `recommendedSkills` in `aiw next`, and additive `aiw_load_skill` MCP tool.
  - Enabled progressive skill exposure by default (`4` core skills in harness target dirs, `19` on-demand in `.aiw/resources/skills/`), with `--all-skills` opt-in for full legacy materialization.
- **Static Context Budget Auditor & Prompt-Cache Stability (`V160-002`, `#98`)**:
  - Added `src/context/static-context-audit.ts` and `aiw context audit [--budget-pct=N] [--window=N] [--compact] [--json] [--strict]` measuring always-loaded root files, global vs path-scoped rules, harness-indexed skill metadata, and configured MCP schemas across 6 config formats.
  - Detects `static_budget_exceeded`, `static_budget_warning`, `oversized_global_rule` (>150 lines), `mechanical_rule_duplication`, `unscoped_on_demand_skills`, `redundant_cli_mcp`, and `cache_volatile_content`, and enforces byte-identical static file stability across repeated `aiw sync` runs.
- **Deterministic Output Trimming for Quality Gates & Verification (`V160-003`, `#99`)**:
  - Added `src/sdd/output-trimmer.ts` extracting structured failure diagnostics across `vitest`, `jest`, `node-test`, `pytest`, `go-test`, `eslint`, `tsc`, and `generic` runners while stripping ANSI noise, capping inline failures, cutting failure log tokens by `>=70%` (`-92.5%` to `-94.6%` in Benchmark v3), and archiving raw logs under `.aiw/logs/`.
  - Wired `--cmd`, `--run`, `--trim`, `--raw`, `--runner`, `--compact`, and `--json` into `aiw verify` and `--cmd` / `--trim` into `aiw gate`.
- **Bounded Adversarial Review Loop & Subtask Circuit Breakers (`V160-004`, `#100`)**:
  - Added `src/orchestration/review-loop.ts` implementing `Implementer -> Mechanical Pre-Filter -> Clean-Context Adversarial Reviewer (strict JSON) -> Fix` with distinct reviewer agent routing (`claude` <-> `codex`), `modelTier` routing (`fast`/`balanced`/`reasoning`), human escalation at `maxIterations`, and circuit breakers (`token_budget_exceeded`, `time_budget_exceeded`, `repetitive_failure_loop`, `review_iterations_exhausted`).
  - Wired `--review-loop`, `--max-iterations`, `--reviewer-agent`, `--gate-cmd`, `--max-tokens`, `--max-duration-ms`, and `--max-repeated-failures` into `aiw orchestrate` with `usage-sidecar.yml` recording.
- **Skill Evaluation & Regression Harness (`V160-005`, `#101`)**:
  - Added `src/eval/skill-eval.ts` and `aiw skills test [--skill=<id>] [--suite=<path>] [--compact] [--json]` validating frontmatter contracts, index token ceilings (`<=90`), body `limits.maxTokens`, 7-target adapter compilation parity & determinism, runtime permissions, declarative trigger precision/recall (`BUNDLED_SKILL_TRIGGER_SUITES` + `.aiw/eval/skill-tests.yml`), and `>=70%` startup index savings.
  - Added `skills:test` to `npm run check` and `--with-skills-test` (with automatic `.aiw/eval/skill-tests.yml` detection) to `aiw ci init`.
- **Lean Onboarding, GitHub Discoverability & Benchmark v3 (`V160-006`, `#102`)**:
  - Refreshed `README.md`, `docs/quickstart.md`, and `docs/README.md` around the 3-step human workflow (`aiw setup` -> 4 core skills + Scoped Skill Router -> `aiw ui` / `aiw approve`), framing the 30+ CLI subcommands as the agent internal engine.
  - Added reproducible Benchmark v3 (`scripts/context-hygiene-bench-v3.mjs`, `scripts/context-hygiene-bench-v3.node-test.mjs` in `npm run release:gate-test`) and empirical report `docs/context-hygiene-benchmark-v1.6.md`.

### Changed

- **Progressive skill exposure default (`V160-001`, `#97`)**:
  - `aiw setup` and `aiw sync` now default to exposing only core skills (`4`) to harness startup indexes while routing `19` specialized skills on demand (`-77.3%` fixture / `-81%` global skill index overhead); pass `--all-skills` to restore full materialization.

## [1.5.0] - 2026-12-10

Evidence-driven **Adaptive Workflow Engine**, zero-Ollama **Structural Repo Map**, agent-oriented `--compact` CLI output mode, automatic upstream stage digest injection, and Benchmark v2 validation (`docs/adaptive-benchmark-v1.5.md`).

### Added

- **Hybrid Adaptive Scope Engine & Read-Only `scope-assessor` Agent (`V150-001`, `#91`)**:
  - Added `src/sdd/adaptive-scope.ts` with a 2-layer evaluator: Layer 1 deterministic (`<=2` source files / `1` module = `green` `stay`; `>=5` files / `>=3` modules / critical risk category / `>=2` repeated test failures = `red` `propose_escalation`; `3–4` files or `2` modules or ambiguous intake = `gray`) and Layer 2 gray-zone cascade (`aiw decision` → read-only `scope-assessor` `modelTier: fast` subagent directive → direct human fallback with deterministic evidence).
  - Extended schema-1 workflow ledgers/sessions additively with `adaptive` lane support (`activeStages`, `pendingEscalation`, `acknowledgedScope`, `scopeRevisions`) so human `keep` decisions establish a baseline and prevent repetitive escalation loops unless scope materially grows.
  - Bundled the read-only `resources/agents/scope-assessor.md` agent (`modelTier: fast`) compiled across all 7 target adapters.
- **`aiw scope <check|accept|keep>` CLI & Adaptive Workflow Wiring (`V150-002`, `#92`)**:
  - Added `src/commands/scope-cmd.ts` (`aiw scope check|accept|keep`) and wired adaptive scope re-evaluation across `aiw task start --auto` / `--lane=adaptive`, `aiw next`, `aiw gate`, risk-scaled review depth (`low` → verify only, `medium` → standard review, `high` → adversarial review + traceability), `aiw ui` (Scope Escalation Proposed banner + CSRF-protected `POST /workflow/scope-accept` and `/workflow/scope-keep`), and bundled skills (`ai-init`, `ticket`, `tdd-development`).
- **Zero-Ollama Structural Repo Map (`V150-003`, `#93`)**:
  - Added `src/intelligence/repo-map.ts` and `aiw map [--path=prefix] [--focus=file-or-module] [--query=terms] [--budget=chars] [--refresh] [--include-tests] [--json]` (`src/commands/map-cmd.ts`) extracting exported symbols and cross-module dependencies (`dependsOn`, `dependedOnBy`) across TS/JS, Python, Go, and Rust in `<200ms` without Ollama or embeddings (`123.0ms` cold CLI on this 161-file repo).
  - Automatically generates `.aiw/repo-map.yml` during `aiw scan`, computes cross-module `blastRadius` inside `aiw scope check`, and injects `## Structural Repo Map (Advisory — Zero-Ollama)` into `aiw plan` and `aiw diagnosis` (opt-out via `--no-map`).
- **Agent-Oriented `--compact` Mode & Automatic Stage Digest Injection (`V150-004`, `#94`)**:
  - Added `--compact` dense 1–2 line agent output across high-frequency commands: `aiw next --compact`, `aiw status --compact`, `aiw task status --compact`, `aiw workflow status --compact`, `aiw gate <stage> [--observe] --compact`, `aiw risk assess --compact`, and `aiw scope check ... --compact`.
  - Added `UPSTREAM_DIGEST_STAGES` and `buildStageDigestContext` in `src/sdd/digest.ts`, automatically injecting fingerprint-verified upstream stage digests into downstream scaffolds (`prd`, `spec`, `adr`, `plan`, `pr`), `aiw orchestrate --from-plan` subagent briefs, and gray-zone `scope-assessor` briefs (opt-out via `--no-digests`).
- **Adaptive Workflow Benchmark v2 & Empirical Report (`V150-005`, `#95`)**:
  - Added `scripts/adaptive-bench-v2.mjs`, `scripts/adaptive-bench-v2.node-test.mjs`, and `docs/adaptive-benchmark-v1.5.md` comparing Baseline vs AIW `adaptive` vs AIW `full` across multi-module features (-58.0% `--compact` cycle tokens), forced compaction recovery (-56.0% tokens vs verbose `full`, -68.3% vs Baseline at 100% continuity), seeded bugs/security defects (4/4 caught vs 0/4 Baseline), localized 1-file control (8 unnecessary stages avoided), and a live local Ollama `clef-flash:latest` gray-zone probe (215.6ms warm).

### Fixed

- **Post-edit repeated test-failure escalation (`V150-005`, `#95`)**:
  - Passed `repeatedTestFailures` into `computeSuggestedStages` in `src/sdd/adaptive-scope.ts` so repeated verification failures (`--test-failures=2`) on small 1-file diffs activate `plan` + `review` and set `requiresPlanRevision: true`.
- **Ignored AIW-managed paths in auto-lane classification (`V150-002`, `#92`)**:
  - Filtered AIW-managed directories (`.aiw/`, `.agents/`, `.claude/`, `.cursor/`, `.gemini/`, `.context/adrs/INDEX.md`) from `classifyAutoLane` and `normalizeFiles` so freshly installed repos do not misclassify untracked adapter files as user changes.

## [1.4.1] - 2026-12-07

Benchmark-driven efficiency and low-overhead defaults derived from the 37-run empirical benchmark on `v1.4.0` (`docs/embedding-benchmark-v1.4.md`).

### Added

- **Empirical benchmark report (`#85`)**:
  - Published `docs/embedding-benchmark-v1.4.md` summarizing 37 real coding-agent runs across 3 models (GLM 5.4, Claude Sonnet 5.5, GPT 6 Luna) and 3 conditions (Baseline, AIW BM25, AIW + `embeddinggemma-2:latest`) plus live Ollama retrieval micro-benchmarks.
- **Code-only default semantic indexing with `--include-docs` opt-in (`V141-001`, `#86`)**:
  - Added `semantic.includeDocs` (default: `false`), `aiw semantic index --include-docs`, and `isNonCodeDocFile` / `isDocPathFilter` / `shouldExcludeSemanticFile` helpers in `src/models/semantic-config.ts`.
  - Excluded non-code documentation, markdown, resource, and registry paths (`docs/`, `doc/`, `documentation/`, `resources/`, `registry/`, `.context/`, `*.md`, `*.mdx`, `*.rst`, `*.txt`, `CHANGELOG*`, `LICENSE`) by default across `buildSemanticIndex`, `inspectSemanticIndexFreshness`, and default offline BM25 chunking (`buildLexicalChunksFromFiles`), reducing indexed files by 30.8% and chunks by 20.4% on this repository while preserving tests and explicit doc `--path` filters.
  - Surfaced active indexing scope (`code-only` vs `code+docs`) in `aiw semantic index` and `aiw semantic status`.

### Changed

- **Tighter rule `globs` and slimmer standing root context (`V141-003`, `#88`)**:
  - Scoped `resources/rules/documentation-policy.md` strictly to `["docs/**", "README.md", "CHANGELOG.md"]` (removing `"**/*.md"`, which previously fired on `AGENTS.md`, `SKILL.md`, and generated spec files) and explicitly warned against unprompted doc/changelog churn on localized code-only tasks.
  - Scoped `resources/rules/security-policy.md` and dynamically generated `project-quality` / `semantic-retrieval` rules (`src/adapters/rule-frontmatter.ts`) by code/test/manifest `globs` (`alwaysApply: false`).
  - Slimmed generated `context/root-context.md` (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) by ~26–30% while adding task-proportionality guidance.
- **Honest opt-in positioning for local embeddings & lane proportionality (`V141-004`, `#89`)**:
  - Updated `aiw install` onboarding (`src/models/model-onboarding.ts`), `aiw setup` output/dry-run (`src/commands/setup-wizard.ts`), `README.md`, `docs/semantic-mapping.md`, `docs/token-efficiency.md`, `docs/sdd-workflow.md`, and `docs/quickstart.md` to position local embeddings explicitly as an advanced opt-in for large (>300–500 source files) or opaque legacy repos, defaulting small/medium repos to zero-cost BM25 + native search and guiding `light` vs `full` lane proportionality.

### Fixed

- **Eliminated bare `aiw` CLI assumptions in generated root context & rules (`V141-002`, `#87`)**:
  - Exported `AIW_CLI_INVOCATION` (`npx --yes --package=@multileaf/ai-workflow -- aiw`) in `src/intelligence/generator.ts` and replaced bare `aiw` commands across generated `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`, `rules/semantic-retrieval.md`, and Codex compiled role contracts (`src/adapters/agent-compiler.ts`) to prevent `exit=127` command-not-found recovery turns.

## [1.4.0] - 2026-12-04

Modular domain architecture, lean harness-first documentation, rich telemetry & token analytics in `aiw ui`, reproducible embedding & decision model benchmarks, CLI-first MCP defaults, and role-based agents compiled per harness adapter.

### Added

- **Modular documentation guides & lean README (`V140-001`, #80)**:
  - Slimmed `README.md` (483 → 62 lines) around the harness-first daily workflow and quickstart, splitting deep guides into `docs/quickstart.md`, `docs/sdd-workflow.md`, and `docs/local-ui-and-mcp.md`.
  - Refreshed technical docs to match `v1.3+` commands and the modular `src/` layout, fixed 18 broken relative links in `docs/backlog.md`, and expanded `src/sdd/command-evidence.test.ts` across the new guides.
- **Rich local telemetry & multi-tier usage analytics in `aiw ui` (`V140-002`, #81)**:
  - Extracted `src/ui/dashboard-analytics.ts` (zero inline JavaScript, strict `default-src 'none'` CSP) with a 4-card telemetry KPI strip, split success/failure command volume bars (`avgMs`/`maxMs`), friction hotspots, top blocking reasons, target breakdown (`byTarget`), collapsible recent events table, `GET /api/telemetry`, and CSRF-protected `POST /telemetry/toggle` + `POST /telemetry/purge`.
  - Upgraded the Usage & Tokens panel with a 4-tier stacked billing breakdown (`cache-read`, `fresh-input`, `cache-write`, `output`) and proportional breakdowns by model, harness/provider, and workflow/command (`byCommand`, `byWorkflow`).
- **Reproducible embedding & decision model benchmarks (`V140-003`, #82)**:
  - Added `src/models/model-benchmark.ts`, `aiw semantic bench [--live] [--top-k=N] [--json]`, `aiw decision bench [--live] [--json]`, and `npm run bench:models`.
  - Captured real `measured` token usage from Ollama `/api/embed` (`prompt_eval_count`), OpenAI `/v1/embeddings` (`usage.prompt_tokens`), and `/v1/chat/completions` (`usage`), comparing `full-read`, `lexical-bm25`, and `hybrid-rrf` retrieval plus incremental re-index savings and SDD decision frontier-token impact.
  - Added `aiw context bench --with-mcp` and `measureMcpToolOverhead()` to quantify MCP standing schema token cost vs CLI-first (`0` standing tokens/turn).
- **Role-based agent compiler & active SDD stage integration (`V140-004`, #83)**:
  - Added `src/adapters/agent-compiler.ts` wired into `renderResourceContentForTarget` so all 10 bundled neutral role agents (`resources/agents/*.md`) compile into native harness formats across all 7 targets (Claude Code subagents with `tools`, `disallowedTools` for `read-only` roles, and `model`; GitHub Copilot custom agents; Gemini CLI `kind: local` agents; portable Role Contracts for Codex, Cursor, and Antigravity).
  - Added `src/sdd/stage-roles.ts` mapping all 12 SDD stages to primary/supporting role agents, surfaced in `aiw next`, `aiw workflow summary`, `aiw ui`, `ai-init`, and inferred automatically per `TASK-###` in `aiw orchestrate --from-plan` (`role:` field, backward-compatible with 4-line schema-1 plans).

### Changed

- **Modular domain architecture & test separation (#75, #76, #77, #78, #79)**:
  - Reorganized `src/` into explicit layers (`src/core/`, domain directories `adapters/`, `context/`, `eval/`, `intelligence/`, `models/`, `observability/`, `orchestration/`, `packages/`, `sdd/`, and delivery layers `commands/`, `mcp/`, `ui/`) with architectural boundary enforcement in `src/architecture.test.ts` and thin v1.x SemVer compatibility shims (`src/mcp.ts`, `src/orchestration.ts`, `src/plugin-sdk.ts`).
  - Separated unit tests (`src/**/*.test.ts`, `npm run test:unit`) from integration suites (`tests/integration/<area>/*.integration.test.ts`, `npm run test:integration`) and split oversized >700 LOC modules into focused files.
- **CLI-first default in `aiw setup` & token process optimizations (`V140-003`, #82)**:
  - `aiw setup` now defaults to CLI-first (`0` standing tokens/turn); MCP is opt-in via `--with-mcp` or `[y/N]` interactively, and concise `MCP_TOOLS` descriptions reduce standing MCP schema overhead by ~24.7% (~1,209 → ~911 est. tokens/turn) while keeping v1.x schemas frozen.
  - Bounded oversized `buildEvidenceTriageRequest` payloads (12,000 chars preserving head + tail), deduplicated shared context in recommendation/rerank decision prompts, parsed `semantic/index.json` once in `semantic judge-context`, capped `.aiw/heartbeats.yml` to 50 recent sessions + 3 newest checkpoints per session with active-workflow recovery pointers, and displayed estimated token savings in `aiw digest`.

### Fixed

- **Telemetry capture accuracy (`V140-002`, #81)**:
  - Captured allowlisted `reason_code` values from `--json` blocking responses as well as `[reason: ...]` error text.
  - Tracked `unrecordedOutcome` separately when `--outcomes=exclude` is configured instead of inflating `success` / `successRate`.
  - Skipped recording a self-event on `aiw telemetry purge` so the local buffer cleanly empties to `0`.

## [1.3.0] - 2026-12-03

Teams & interactive UX release: interactive local `aiw ui` dashboard with CSRF-protected gate approvals, artifact inspection, and live sync diff review, plus turnkey `aiw ci init` GitHub Actions scaffolding.

### Added

- **Interactive local `aiw ui` dashboard (`V130-001`, #72)**:
  - Kept loopback-only (`127.0.0.1`) binding, zero inline JavaScript, strict `default-src 'none'` CSP, and `Host`/`Origin`/`Content-Type` validation while adding per-session 32-byte CSRF tokens verified with `timingSafeEqual`.
  - Added interactive workflow gate controls (`POST /workflow/gate`, `POST /workflow/approve`, `POST /workflow/reject` with single-line reason validation) and path-confined stage artifact inspection (inline collapsible `<details>` previews + `GET /api/artifact?stage=<stage>` JSON endpoint).
  - Added on-demand `POST /sync/preview`, `GET /api/sync-preview`, and fingerprint-verified (`sha256-<hex>`) `POST /sync/apply` diff review right in the local browser.
- **Turnkey `aiw ci init` GitHub Actions scaffolder (`V130-002`, #73)**:
  - Added `src/ci-init.ts` and `aiw ci init [--out=.github/workflows/ai-workflow-ci.yml] [--node=20,22,24] [--with-policy|--no-policy] [--with-verify] [--dry-run] [--force] [--json]`.
  - Generates least-privilege (`permissions: contents: read`), concurrency-enabled GitHub Actions workflows using `actions/checkout@v5` and `actions/setup-node@v5`, tailored to the detected project profile (`npm`/`pnpm`/`yarn`/`bun`, Python, Go, lint/typecheck/test, converting `prettier --write` to `--check` automatically), running `aiw doctor`, optional `aiw policy check` (auto-enabled when `.aiw/organization.yml` exists), and optional `aiw verify`.

## [1.2.0] - 2026-12-03

Remote stack pack ecosystem, native GitHub issue & PR bridge, and refreshed `v1.1+` onboarding documentation.

### Added

- **Remote & local stack pack manager (`V120-001`, #68)**:
  - Added `src/pack-manager.ts` and `aiw pack <list|install|update|remove> [stack|pack-id] [--remote[=url]] [--allow=network:external] [--json]`.
  - Downloads curated stack packs over HTTPS with strict origin/path confinement, organization policy enforcement, SHA-256 manifest verification, local caching under `.aiw/packs/<slug>/`, and snapshot integrity pinning in `.aiw/lock.yml`.
  - Added `loadInstalledProjectPacks` wired into `aiw sync` and `aiw update --add=...` so newly published remote stack packs (not bundled in the npm tarball) render across all 7 targets immediately.
- **Native GitHub issue & PR bridge (`V120-002`, #69)**:
  - Added `src/github-bridge.ts` (injectable `GitHubBridgeClient` defaulting to `gh` CLI via `execFileSync` with zero shell interpolation) and `composeWorkflowPrSummary`.
  - Added `aiw task start --issue=<N>` importing issue title, labels, URL, state, and body into ticket `GH-<N>`, saving a local snapshot at `.aiw/generated/artifacts/<workflowId>/github-issue-<N>.md`, and feeding title + labels into `--auto` lane classification.
  - Added `aiw pr --open [--base=branch] [--draft] [--dry-run] [--title=...]` to create or update the GitHub PR with risk assessment, traceability counts, SDD stage table, verification evidence, and `Closes #<N>`.

### Changed

- **Refreshed `README.md` (`V120-003`, #70)**: Updated quickstart and workflow docs to lead with one-step `aiw setup`, `aiw task start --auto` / `--issue=<N>`, `aiw next --run`, `aiw pr --open`, MCP v2 auto-refresh, curated stack packs, and canonical v1 grouped CLI namespaces (removing stale v0.x examples).

## [1.1.0] - 2026-12-03

Radical ergonomics release for the `1.x` line: single-step guided onboarding, executable `aiw next --run` with automatic lane classification, and lazy incremental semantic auto-refresh in MCP.

### Added

- **Guided one-step `aiw setup` wizard (`V110-001`, #64)**:
  - Added `aiw setup [target | --target=target] [--yes] [--dry-run] [--select=id,id] [--with-mcp|--no-mcp] [--with-hooks|--no-hooks] [--with-semantic] [--json]` chaining `install → scan → recommend → sync preview & approval → optional MCP/hooks/semantic index → doctor` without manual fingerprint copy-paste.
  - Preserves safety invariants: zero disk writes on `--dry-run`, fails closed on sync conflicts or non-interactive terminals without `--yes`/`--dry-run`, and never auto-enables `network:external` skills unless explicitly selected.
- **Executable `aiw next --run` & automatic lane selection (`V110-002`, #65)**:
  - Added `aiw next --run [--dry-run] [--json]` to execute deterministic next steps (artifact scaffolding, quality gates, workflow completion) and prompt interactively for human decisions (`approve`/`reject`, optional stage skips, light-lane evidence, escalation retry) while refusing to auto-approve human gates in non-interactive mode.
  - Added `aiw task start --auto` (`classifyAutoLane`) to choose `light` vs `full` automatically from working-tree risk signals and scope heuristics, biased safely toward `full` when risk is medium/high or uncertain.
- **Lazy incremental semantic auto-refresh in MCP (`V110-003`, #66)**:
  - Enabled `autoRefreshIfStale` by default in MCP `aiw_semantic_query` (opt-out via `refresh: false`), lazily building missing indexes, incrementally re-embedding only changed/added files (and pruning deleted files) by content hash, and updating `SemanticIndexCache` for immediate warm cache hits with graceful offline/error fallback.

### Changed

- **Tokenless npm OIDC Trusted Publishing (#63)**: Consolidated auto-tagging directly into the single top-level `.github/workflows/release.yml` workflow and removed `NODE_AUTH_TOKEN` / `NPM_TOKEN` and `registry-url` injection so releases publish directly via GitHub Actions OIDC with Sigstore provenance.

## [1.0.0] - 2026-12-03

First stable major release of `@multileaf/ai-workflow`, freezing `.aiw/` file schemas, `BlockingError` reason codes, public package exports, and the MCP v2 tool/resource contract across Node.js 20, 22, and 24.

### Added

- **Node.js 20 / 22 / 24 CI matrix (`V100-001`, #59)**:
  - Enabled a multi-version GitHub Actions CI matrix across Node.js `20`, `22`, and `24` (`fail-fast: false`) validating formatting, linting, typechecking, build, tests, friction benchmarks, policy gates, and package smoke checks on every release line.
- **Frozen v1.0.0 public contracts & exports (`V100-002`, #60)**:
  - Added `src/contracts.ts` (`V1_CONTRACT_VERSION`, `V1_SCHEMA_VERSIONS`, `V1_BLOCKING_REASON_CODES`, `V1_MCP_TOOLS`, `V1_MCP_RESOURCES`, `V1_PUBLIC_EXPORTS`, `verifyV1McpSurface`) and `docs/v1-contracts.md` documenting all SemVer stability guarantees.
  - Exposed `@multileaf/ai-workflow/mcp` and `@multileaf/ai-workflow/contracts` subpath exports alongside `.`, `@multileaf/ai-workflow/plugin-sdk`, and `@multileaf/ai-workflow/orchestration`.
- **Curated stack packs registry (`V100-003`, #61)**:
  - Separated optional stack packs (**NestJS**, **Prisma**, **Vite**, **Python**, **Go**) from core `resources/package.yaml` into standalone `schema: 1` packages under `registry/packs/<stack>/package.yaml`, indexed by `registry/index.json` with verified SHA-256 checksums and HTTPS `remoteUrl` references.
  - Extended `aiw registry` with `--stacks` filtering and HTTPS-validated `--remote[=url]` curated registry fetching (enforcing configured organization policies), and added `loadStackPackResources` / `loadAllStackPackResources` for seamless capability resolution in `aiw sync` and `aiw update`.

### Changed

- **Minimum Node.js version (`V100-001`, #59)**: Raised `engines.node` from `>=20.0.0` to `>=20.19.0` to align with ESLint 10 and modern ESM runtime requirements.
- **Stack-agnostic core bundle (`V100-003`, #61)**: `loadBundledResources` now loads only core stack-agnostic workflow resources (`resources/package.yaml`), while stack recommendations carry explicit `pack: multileaf/pack-*` references.

### Removed (Breaking Changes)

- **Removed deprecated v0.x top-level CLI aliases (`V100-002`, #60)**: Removed the 13 legacy top-level commands deprecated in `v0.26.0` (`token-usage`, `task-usage`, `cost-report`, `usage-sidecar`, `context-bench`, `context-summary`, `context-quality`, `audit-package`, `verify-package`, `organization-policy`, `policy-check`, `parity`, `routing`). Invoking a removed alias now exits with code `1` and prints the exact canonical grouped command (see `docs/v1-contracts.md`).

## [0.26.0] - 2026-12-02

### Added

- **Concurrent multi-workflow state keyed by Git branch & worktree (`V26-001`, #55)**:
  - Added `src/workflow-scope.ts` (`branchToScopeKey`, `detectWorkflowScope`, `resolveWorkflowFiles`, `listWorkflowSessions`) reading `.git/HEAD` and linked Git worktree `gitdir:` pointers (used by `orchestrate --isolate`) with zero subprocess overhead.
  - Stored per-branch sessions and approval ledgers under `.aiw/workflows/<scopeKey>/workflow.yml` and `approvals.yml` in Git repositories, while preserving backward compatibility with legacy `.aiw/workflow.yml` and non-Git workspaces.
  - Added `aiw workflow list [--json]` to inspect all concurrent branch/worktree workflows, coordinated `LOCAL-###` ticket allocation across scopes, and protected active checkpoints from all branches in `aiw workflow prune`.
- **Grouped CLI namespaces & soft deprecation notices (`V26-002`, #56)**:
  - Consolidated fragmented top-level commands into four canonical namespaces: `aiw usage <record|import|report|tasks|cost|tokens>`, `aiw context [get|set|bench|summary|quality|digest]`, `aiw package <validate|resolve|audit|verify>`, and `aiw policy <init|check|approve>`.
  - Added `DEPRECATED_COMMAND_ALIASES` and `CommandResult.deprecation` (emitted to `stderr` by the CLI binary without polluting stdout/JSON/YAML) for legacy aliases and unused island commands (`parity`, `routing`), scheduled for removal in `v1.0.0`.
- **Renewed `aiw ui` dashboard powered by real domain parsers (`V26-003`, #57)**:
  - Replaced manual regex parsers in `src/dashboard.ts` with real domain parsers (`parseManifest`, `parseProjectProfile`, `parseTraceabilityGraph`, `listWorkflowSessions`, `buildWorkflowSummary`, `summarizeUsageSidecar`, `summarizeTelemetryEvents`, `inspectHarnessHooks`, `inspectMcpConfig`, `parseSemanticIndex`).
  - Added `src/dashboard-render.ts` with dedicated panels for Active & Concurrent Workflows, Usage & Tokens, Local Telemetry (latency & top blockers), and Integrations (hooks, MCP, semantic index v2).

### Removed

- Retired the 5 passive prose markdown hooks (`resources/hooks/*.md`) from `resources/package.yaml` and `src/recommendations.ts` so executable harness hooks (`aiw hooks install`) are the single source of truth (#56).

## [0.25.0] - 2026-12-02

### Added

- **Semantic Index `schema: 2`, line ranges, chunk overlap & path filters (`V25-001`, #51)**:
  - Upgraded `.aiw/semantic/index.json` to `schema: 2` storing unit-normalized Float32 vectors encoded in Base64 (`vectorB64`) for smaller disk footprint and fast dot-product scoring, while retaining full read compatibility with `schema: 1`.
  - Added `chunkTextWithLines` with 1-based inclusive `startLine`/`endLine` metadata and 4-line boundary overlap (capped at 25% of `chunkChars`), propagated across lexical, vector, hybrid, CLI (`file:start-end`), JSON, and MCP outputs.
  - Added `--path=<prefix-or-glob>` and `--exclude-tests` filters to `aiw semantic query` and `aiw_semantic_query`.
- **MCP v2 in-memory caching, read-only tools & native MCP resources (`V25-002`, #52)**:
  - Added `src/mcp-cache.ts` (`createSemanticIndexCache`) providing in-memory parsed `SemanticIndex` caching invalidated by file `mtimeMs`/`size` plus a bounded LRU query-vector cache enabled automatically in `runMcpStdioServer`.
  - Added 4 read-only MCP tools: `aiw_read_slice` (project-confined 1-based line slicing rejecting path traversal, absolute paths, and symlink escapes), `aiw_stage_digest`, `aiw_gate_check` (`--observe`), and `aiw_standards`.
  - Advertised `capabilities.resources` in MCP `initialize` and added `resources/list` and `resources/read` handlers for `aiw://profile`, `aiw://workflow`, and `aiw://standards`.
- **Target-native file-scoped rule frontmatter & consolidated rule packs (`V25-003`, #53)**:
  - Added `src/rule-frontmatter.ts` (`parseRuleDocument`, `renderRuleForTarget`, `renderResourceContentForTarget`) emitting native file-scoped frontmatter for Cursor (`.cursor/rules/*.mdc` with `description`, `globs`, `alwaysApply`), Claude Code (`.claude/rules/*.md` with `paths:` for scoped rules), and Antigravity (`.agents/rules/*.md` with `trigger: glob`/`always_on` and `globs`), while keeping neutral/Codex/Gemini/Copilot rules clean markdown.
  - Wired target-native rule rendering through `aiw sync` and `aiw update` so ownership checksums stay drift-free across targets.
  - Consolidated micro-rules (`<200` B) into cohesive rule packs (`core-workflow-standards`, `security-and-dependencies`), updated `src/recommendations.ts` to recommend consolidated packs, and preserved legacy rule IDs as backward-compatible aliases.

### Fixed

- Increased the `tsc` compilation test timeout in `src/release.test.ts` to prevent flaky CI timeouts on contended runners (#51).
- Guarded `normalizeVectorFloat32` against empty/missing vectors from stubbed embedding providers (#51).

## [0.24.0] - 2026-12-02

### Added

- **Universal OpenAI-compatible decision model driver (`V24-001`, #47)**:
  - Added `decision.transport: auto | systemone | openai-json` in `src/decision.ts`: Clef models (`clef*`) keep `/v1/systemone`, while all other local Ollama and external OpenAI-compatible models (e.g. `qwen2.5:3b`, `llama3.2:3b`, `gpt-4o-mini`, `claude-3-5-haiku`) automatically use `/v1/chat/completions` with strict `json_schema` and automatic fallback to `json_object` on `400`/`422`.
  - Upgraded `validateDecision` onboarding to run a live 1-question `decide()` probe, updated manual model prompts, and surfaced resolved `transport` in `aiw decision status`.
- **Workflow alignment, recommendations, MCP doctor checks & onboarding (`V24-002`, #48)**:
  - Connected previously unrecommended bundled resources in `src/recommendations.ts`: `adversarial-review` (`review-judge-a/b`, `review-refuter`), `pr-readiness` (`pr-submission`, `templates/pr-readiness`), `documentation-maintenance` (`documentation-maintenance`, `documentation-policy`, `documentation-writer`), plus `templates/code-review` and `templates/implementation-evidence`.
  - Extended `aiw doctor` to fail on malformed project MCP configs and advise when semantic mapping is enabled without MCP configured for the active target; interactive `aiw install` now offers opt-in MCP server and harness hooks setup (`offerMcpAndHooksOnboarding`).
- **Enriched local telemetry, unified usage reporting & modularized commands (`V24-003`, #49)**:
  - Added allowlisted local-only telemetry fields (`durationMs`, `reasonCode`, `target`) plus `p50`/`p95`/`max` latency, per-command `avgMs`, and `Top blocking reasons` in `aiw telemetry summary [--json]` (remote telemetry clients remain strictly limited to aggregate `command`/`outcome`).
  - Mirrored `aiw token-usage --stage=... --used=...` into `.aiw/checkpoints/usage-sidecar.yml` and displayed unified sidecar summaries in `aiw token-usage`.
  - Split `src/commands/intelligence.ts` and `src/commands/runtime-tools.ts` into focused `<450` LOC command modules (`scan.ts`, `decision-cmd.ts`, `semantic-query.ts`, `semantic-cmd.ts`, `orchestrate-cmd.ts`, `telemetry-cmd.ts`, `hooks-heartbeat.ts`, `ui-plugin.ts`).

### Changed

- Updated `renderAiInit` (`src/adapter.ts`) and stage skills (`brainstorming`, `requirements-specification`, `implementation-planning`) to reference workflow-scoped artifact paths (`.aiw/generated/<kind>/<workflowId>/...`), `aiw next`, batch `--skip`, `light lane`, `bugfix`/`idea-assessment` processes, `aiw mcp install`, and `aiw hooks install` (#48).

### Fixed

- Fixed `aiw install --target=<target>` (equals-sign syntax) to match `aiw install --target <target>` (#48).
- Normalized OpenAI-compatible `baseUrl` handling in `src/decision.ts` so endpoints ending in `/v1` never produce `/v1/v1/...` URLs (#47).

## [0.23.0] - 2026-12-02

### Added

- **Hybrid BM25 + vector semantic search (`src/semantic-search.ts`, #45)**:
  - Code-aware tokenizer (`camelCase`/`snake_case`/compound identifiers), BM25 lexical scoring with file-path and exact-match boosts, and Reciprocal Rank Fusion (`k = 60`) combining vector similarity and BM25 rankings.
  - Upgraded `aiw semantic query <terms> [--text=<query>] [--mode=hybrid|vector|lexical] [--top-k=N] [--refresh] [--rerank] [--json]` to accept positional queries, default to `hybrid`, degrade gracefully to live-disk BM25 lexical fallback when Ollama is offline, and refresh changed files incrementally on demand with `--refresh`.
- **Zero-dependency local stdio MCP server (`aiw mcp`, #45)**:
  - Standard JSON-RPC 2.0 MCP server over stdio exposing 5 tools: `aiw_semantic_query` (hybrid BM25 + vector with zero-config lexical fallback), `aiw_next`, `aiw_status`, `aiw_workflow_summary`, and `aiw_risk_assess`.
  - Added `aiw mcp [serve]`, `aiw mcp config [--target=...]`, `aiw mcp install [--target=...] [--dry-run]` (non-destructive merge for `claude`, `cursor`, `codex`, `gemini`, `antigravity`/`agy`, `copilot`, and `universal`), and `aiw mcp status`.
- **Root-context semantic guidance & index freshness diagnostics (#45)**:
  - Injected a managed `## Semantic search (managed by AI Workflow)` section into `root-context.md` (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) and aligned `rules/semantic-retrieval.md` with `aiw_semantic_query` and `aiw semantic query "<terms>" --refresh`.
  - Added offline index freshness inspection (`inspectSemanticIndexFreshness`) reported in `aiw semantic status`, `aiw semantic query`, and `aiw doctor`.

### Fixed

- Fixed `loadSemanticConfig` and `loadDecisionConfig` so an `.aiw/settings.yml` containing only unrelated sections (such as `telemetry`) no longer shadows legacy `.aiw/semantic.yml` or `.aiw/decision.yml` (#45).

## [0.22.0] - 2026-12-02

### Added

- **Local models resilience, incremental semantic indexing & SDD integration (`FLOW-001`, #39)**:
  - Configurable `timeoutMs` with `AbortSignal.timeout` on Ollama/external decision & embedding requests, `:latest` tag normalization in `/api/tags` matching, and `AIW_DEBUG=models` diagnostics.
  - Incremental semantic indexing (`buildSemanticIndex`) keyed by per-file `sha256` `fileHashes` and `chunkChars` (backward-compatible `schema: 1`) plus `aiw semantic index [--full]`.
  - Graceful advisory degradation in `aiw scan`, `aiw recommend`, and `aiw semantic query --rerank` when local models are offline.
  - Optional advisory semantic context injection (`## Relevant Context (Semantic Retrieval — Advisory)`) in `aiw plan`, `aiw diagnosis`, and `aiw adr` (skip with `--no-semantic`), plus opt-in `aiw gate <verification|review> --triage`.
- **Telemetry hygiene, local insights & 7-harness executable hooks (`FLOW-002`, #40)**:
  - Exported `TELEMETRY_COMMANDS` synced with all registered CLI commands (with a CI parity test), untracked `.aiw/telemetry-buffer.jsonl`, added automatic `.aiw/.gitignore` management and `aiw uninstall` cleanup, and made buffer parsing resilient to malformed JSONL lines.
  - Added `aiw telemetry summary [--json] [--with-usage]` and `aiw telemetry purge`.
  - Expanded `aiw hooks install [--target=...]` and added `aiw hooks status` across 7 harnesses (`claude-code`/`claude`, `antigravity`/`agy`, `gemini`, `cursor`, `pi`/`pi.dev`, `opencode`, `codex`), and upgraded `aiw heartbeat` to accept multi-harness stdin payloads, `--json`, and best-effort idempotent transcript usage auto-import into `usage-sidecar.yml`.
- **Artifact & checkpoint lifecycle hygiene (`FLOW-003`, #41)**:
  - Added `aiw workflow prune [--dry-run] [--keep=N] [--include-heartbeats]` protecting active workflows and static checkpoints while safely removing recursive archived artifact trees.
  - Added `aiw workflow summary [--json]` and enriched `aiw status` with process, lane, ticket, and stage progress.
- **Stage/stack bundled resources & hook validation in `doctor` (`FLOW-004`, #42)**:
  - Added bundled skills (`product-requirements`, `bugfix-diagnosis`, `release-management`, `python-development`, `go-development`), agents (`bugfix-investigator`, `frontend-engineer`, `python-engineer`, `go-engineer`), and template (`diagnosis`), wired into `resources/package.yaml` and `recommendCapabilities`.
  - Extended `aiw doctor` to validate installed project harness hooks and repair partial hooks with `aiw doctor --fix`.
- **SDD workflow ergonomics & plan-to-orchestrate bridge (`FLOW-005`, #43)**:
  - Added `aiw next [--json]` for deterministic next-command guidance across all workflow states and processes.
  - Added batch optional stage skipping (`--skip=s1,s2 --skip-reason=<reason>`) on `aiw workflow start` and `aiw task start`.
  - Added `aiw orchestrate --from-plan [--source=path] [--out=path] [--agent=...] [--id=...] [--force]` to synthesize validated schema-1 orchestration plans directly from implementation plans.

### Fixed

- Fixed `workflowNextAction` and `aiw task status` to iterate `processStages(ledger)` instead of `APPROVAL_STAGES` so `bugfix` and `idea-assessment` workflows suggest `diagnosis`/`assessment` rather than `brainstorming` (#41).
- Resolved the `cross-spawn` advisory (`GHSA-ghv9-86vm-4v8m`) via `npm audit fix` (`0` vulnerabilities) (#41).

## [0.21.0] - 2026-11-28

### Added

- Categorized `aiw help` output covering all 67 registered CLI commands with a CI parity test, plus `aiw --version` / `-v` reporting the installed package version.
- Automatic `antigravity` target detection in `detectTarget` when `.agents` and `GEMINI.md` coexist (while preserving `.agents`-only repositories as `codex`).
- Opt-in `AIW_DEBUG` diagnostics (`AIW_DEBUG=1` or comma-separated scopes like `AIW_DEBUG=onboarding,orchestration,workflow,setup`) writing to `stderr` only for 21 previously silent `catch` fallbacks across `model-onboarding`, `orchestration`, `workflow-state`, and `setup`/`migration`.
- Dedicated unit test suites for `src/files.ts`, `src/settings.ts`, `src/hook-installer.ts`, `src/bundled-resources.ts`, and `src/debug.ts` (`114/114` test files, `875/875` tests).

### Changed

- Updated `README.md` multi-agent orchestration documentation to reflect `--runner=cli` and `--timeout-ms`.
- Split `src/commands/setup-migration.ts` and `src/commands/intelligence.ts` into four cohesive `<500` LOC command modules (`setup.ts`, `migration.ts`, `intelligence.ts`, `generation.ts`).

## [0.20.1] - 2026-11-27

### Added

- Opt-in CLI harness runner (`--runner=cli`, `--timeout-ms=<ms>`) for `aiw orchestrate --execute` (`codex exec`, `claude -p`, `gemini -p`, `agy -p` via `execFile` with no shell interpolation, honoring `task.worktree` as `cwd` under `--isolate`, and exported from `@multileaf/ai-workflow/orchestration`).
- Full `antigravity` (`agy`) ecosystem integration: added `antigravity` to `ORCHESTRATION_AGENTS`, added `usage-sidecar import --from=antigravity|agy` (`parseAntigravityTranscript`, `harness: "antigravity-cli"`), and documented the 7-target path matrix in `docs/adapter-model.md`.
- Expanded behavioral evaluation scenario registry (`resources/evals/scenarios/`) to 9 scenarios across 8 families by adding `antigravity-approval-boundary`, `pr-readiness-gate`, and `policy-path-rules-enforcement`, and promoted `--filter=approval` to a CI gate in `.github/workflows/behavioral-evals.yml` on Node 24.

## [0.19.0] - 2026-11-27

### Added

- `antigravity` target (with `agy` alias) rendering skills to `.agents/skills/<id>/SKILL.md`, rules to `.agents/rules/<id>.md`, compatibility resources under `.agents/`, and root context to `GEMINI.md`, while preserving the `gemini` target in `.gemini/` for Gemini CLI (#15).
- Positional target support in `aiw install <target>` (e.g., `aiw install gemini` or `aiw install agy`).

### Fixed

- Ollama model onboarding checks the installed Ollama server version (`/api/version`) before pulling `embeddinggemma*`, surfaces HTTP `412` / pull `stderr` details with upgrade instructions instead of a generic failure, and allows interactive reinstalls (`aiw install` / `aiw install --configure-models`) to finish model setup without deleting `.aiw/` (#15).
- Resolved all 9 moderate `devDependencies` vulnerabilities via `npm audit fix` (`0` vulnerabilities reported by `npm audit`).

## [0.18.0] - 2026-11-27

### Added

- End-to-end flow from idea to merge-ready PR: two new optional feature-process stages — `product-requirements` (PRD; `aiw prd` with a five-section gate) and `pr` (`aiw pr` scaffolds the PR-readiness report and prints host-side `gh`/git instructions the CLI never executes; the gate requires CI evidence, unresolved review comments = 0, a clean conflict check, and a fully-checked merge-ready checklist, auto-consuming the orchestration merge forecast when a checkpoint exists). `workflow complete` is blocked until the `pr` stage is approved or explicitly skipped, and the completion report gains a PR readiness section. New `pr-submission` skill.
- QA test matrix: the plan gate requires `TC-###` cases linked to `REQ-###` requirements, the verification gate requires executed-case evidence (result + command per case), and TC links flow into the traceability graph. Legacy plans/reports without the new sections pass unchanged (ratchet).
- ADR enforcement: the technical-design gate requires a Consequential Decisions section; every declared decision must link an existing `.context/adrs/ADR-*.md` file (verified on disk); an explicit `None` passes.
- Post-PR automation patterns: gate observe mode (`aiw gate <stage> --observe` logs would-be decisions without state changes), bounded rejection budgets with escalation (`aiw reject` cycles block the gate after N consecutive rejections — default 3, `aiw workflow start --rejection-budget=` — until `aiw resolve --stage=` records a human decision), rejection-reason candidates (`aiw rules-candidates` clusters recurring rejection reasons into human-activated rule/skill candidates), finding triage (`triage: auto-fixable | judgment-required` guidance with a warn-level gate advisory), trust-boundary documentation (`docs/trust-boundaries.md`), and policy conflict semantics (strictest-rule-wins resolver where automated results never override `always-require-human`/`deny`).
- `aiw doctor` diagnoses stage-list drift: workflows started with an older process stage list are reported with the drifted stages and unresolved prerequisites, and `aiw doctor --fix` repairs them by recording skips for the new optional prerequisites — decided stages are never modified and no approval is invented; required new prerequisites are refused with an actionable message.
- Organization policy path rules with strictest-wins enforcement: `organization.yml` accepts an optional `rules:` list (id, paths, decision, always-require-human; validated, ≤64 rules); `aiw policy-check` resolves the change's paths through the strictest-match resolver — `deny` blocks unconditionally, `require-approval`/`always-require-human` pass only with a scoped recorded approval (`aiw policy approve --paths=…`, fingerprinted to the exact change), non-git repositories fall back to package manifest paths, and `--advisory=<decision>` reports what an automated signal would change without ever altering the verdict or overriding deny/always-require-human. Flat policies behave exactly as before.

### Fixed

- Hardening follow-ups (AIW-002): the `pr`-stage gate consumes the orchestration merge forecast only from the plan whose task branches match the PR's declared branch (no-match falls back to recorded evidence — no false conflict blocks); the plan gate accepts REQ links on wrapped (indented) TC lines; PR-readiness section extraction tolerates `##` lines inside fenced code blocks; the observe-decision checkpoint is YAML like its siblings, migrating legacy JSON logs losslessly; `aiw rules-candidates` rescans preserve manually added entries and dismissed statuses.
- Synchronized `resources/package.yaml` (`pr-submission`, `product-requirements`, `pr-readiness`, and `provides:` parity), aligned `README.md`/`docs/architecture.md` with the `product-requirements` and `pr` stages, removed duplicate historical changelog entries, and untracked `node_modules/` via `.gitignore`.

### Changed

- The feature process stage list now includes `product-requirements` (after brainstorming) and `pr` (after traceability). In-flight feature workflows may hit stage-list drift after upgrading: run `aiw doctor` for the diagnosis and `aiw doctor --fix` (or record the skips yourself) to continue. `aiw workflow complete` now requires the `pr` stage to resolve before completing.

## [0.17.0] - 2026-11-27

### Added

- Bounded `research` skill (RES-001): evidence-first, budget-capped investigations from a single question — scope gate with human confirmation, stop conditions and escalation, verifiable citations (`file:line` / log line / URL + consultation date) with fact/hypothesis/unverified states, secret redaction before host-side external queries, and a durable workflow-scoped `research.md` artifact recorded through light-lane evidence. Offered as the advisory `bounded-research` recommendation; covered by the packaged-skill eval contracts.
- Bundled-resource update command (UPD-001): `aiw update [--dry-run] [--add=type/id,...]` diffs installed resources against the CLI's catalog (updated/new/unchanged), replaces only files whose ownership checksum proves they are unmodified (manual edits are preserved as typed `update_conflict` blocks with continuations), installs catalog resources additively via `--add` without re-running the recommendation wizard, and is non-interactive, deterministic, and idempotent.
- `aiw adr` now defaults to monotonic unix-time (millisecond) ids — chronological, collision-resistant numbering for parallel or rapid ADR creation; explicit `--id=` is unchanged.

### Fixed

- Blocking errors from the new update flow are returned as typed results like every other blocking path (latent `return` vs `return await` in the update branch).

## [0.16.0] - 2026-11-18

### Added

- Adaptive resource evaluator: dynamic skill/agent/rule proposals from deterministic project signals — signal collection into `.aiw/eval/signals.yml`, a lifecycle-managed anti-spam proposal store, `aiw eval` brief emitter, session-boundary monitor, and human-gated approval with provenance-marked generation under `generated/`.
- Workflow friction review (dogfooding fixes): a semantic-retrieval-first rule is generated when semantic mapping is enabled (FRIC-001); `task start` works without a ticket, self-serving local `LOCAL-###` identifiers sequenced across archived sessions (FRIC-002); interactive `doctor` offers telemetry consent once when unset, with the privacy summary and reversible enable/disable (FRIC-004); `workflow complete` (full and light lanes) prints a usage/cost summary and writes `.aiw/generated/reports/usage-<workflowId>.md` from sidecar/traceability data, degrading to advisories when absent (FRIC-003).
- Per-workflow generated artifacts (FRIC-005): stage artifacts live under `generated/<kind>/<workflowId>/` so sequential workflows never overwrite each other; gates, approval fingerprints, verification pairs, traceability, and the dashboard resolve the scoped path first and read legacy fixed paths with an advisory; completion archives the workflow's artifacts to `checkpoints/workflow-<id>-artifacts/` (ADR-002).
- Decision-model findings triage and lane scope-watch (OPP-007, advisory-only): `aiw decision findings-triage --findings=<path>` runs the deterministic shape check always and, when enabled, one batched evidence-supported question per severe finding (the refuter still owns corroboration); light-lane completion records the tier-vs-lane mismatch advisory and an optional semantic scope-watch line. Routing categories `review.findings-triage` and `workflow.lane-watch` follow the evidence-linked contract.
- Embedding covering-test detection and judge context scoping (OPP-008, fail-safe): `aiw risk assess` consults the semantic index before asserting `untested_regression` — retrieval can only prevent false flags (`covering: semantic-retrieval` audit label; tiers stay rule-based; no config/`index` or an unreachable model keeps the deterministic sibling heuristic byte-identical); `aiw semantic judge-context --paths=…` renders bounded, labeled context aids for review judges and the refuter.

## [0.15.0] - 2026-11-04

### Added

- Behavioral evaluation phase 2 (OPP-016): the scenario registry in `resources/evals/scenarios/` — five fixture scenarios covering the core behavioral contract (approval boundary, light-lane artifact skip, risk escalation, bugfix process entry, rejection → re-gate) — replayed against real harness CLIs with `aiw eval run --scenarios`. Deterministic state-outcome assertions only (no prose, no LLM-as-judge); missing harness CLIs mark scenarios `skipped-harness-unavailable` (never silent passes); one retry on transport failure reports `flaky-suspect`; per-scenario wall-clock and token ceilings plus pooled nightly budgets from `.aiw/budgets.yml` (`evals.tokenCeiling`); usage sidecar records tokens only when harnesses report them. Results serialize as `aiw.scenario-results/v1` to `.aiw/generated/evals/`. Advisory-first: report-only for two release cycles before the approval-boundary family gates (ratchet declared up front). The registry doubles as the canonical behavioral contract examples (`resources/evals/README.md`).
- New `behavioral-evals` CI workflow: nightly + PR (registry/runner paths), advisory mode.

## [0.14.0] - 2026-11-04

### Added

- Orchestration depth (OPP-017): `aiw orchestrate integrate --plan=<path>` prints the wave-ordered integration forecast — a deterministic `git merge-tree` dry run per isolated task branch against the current branch, reporting conflicts before any human merge. Isolated executions now record per-task duration, diff stat, and plan wall-clock time in the checkpoint, and `aiw doctor` reports leaked managed worktrees with the cleanup continuation (`worktrees_leaked` typed reason).
- `docs/orchestration.md` gains the per-harness worktree honor matrix and the minimal adapter contract for `task.worktree`.

### Fixed

- `orchestrate integrate` works before option parsing (previously subcommand form collided with `--plan` validation).

## [0.13.0] - 2026-11-03

### Added

- `aiw migrate [--dry-run|--rollback]` (OPP-018): supported migration path for legacy pre-ownership installations — snapshots everything touched under `.aiw/checkpoints/migration-<ts>/original/` for atomic rollback, rebuilds the ownership inventory with drift-safe checksum semantics (diverging legacy files are preserved by sync as conflicts for manual review, never silently overwritten), normalizes legacy manifests to the modern artifact-language policy, and writes a migration report. Doctor and install detect the legacy signature (`migration_required` typed reason) and point at the command; ambiguous entries fail closed as manual actions.
- `docs/release-process.md` now documents the working release chain (Auto-tag → reusable-workflow Release call; npm environment trusting `v*.*.*` tags and `main`).

## [0.12.0] - 2026-11-01

### Added

- **Read-Optimized Artifacts (OPP-013)**: approving a stage computes a fingerprint-bound digest (requirement/task/decision ids, criteria count, decision line) under `.aiw/digests/`; the new `aiw digest` command serves digests fresh-or-stale (stale fails safe toward full reads) and `aiw context --stage` prepends them, so downstream stages stop re-ingesting full artifacts (~80% of artifact lifetime token cost, measured).
- **Processes as entry points (OPP-009)**: `task start --process=bugfix|idea-assessment` — independent entry points composed from shared stage primitives. Bugfix: diagnosis → implementation → verification → review. Idea-assessment: a validated go/clarify/stop outcome. Feature stays the default and unchanged; stage commands outside the active process block with `stage_not_in_process`.
- **Paired Verification Contract (OPP-014)**: plan tasks declare `Validation: <command> → <expected>`; implementation/verification reports record `<command> → <observed>`; gates compare the pairs deterministically (`verification_pair_missing` / `verification_pair_mismatch` markers naming the task). Legacy plans accepted unchanged; gates never execute commands.
- **Worktree isolation (OPP-010)**: `orchestrate --isolate` creates branch-per-task worktrees, hands the path to adapters, records base/final commit evidence in the checkpoint, removes passed-task worktrees, keeps failed ones for diagnosis; `--cleanup` lists/removes managed worktrees.
- **Token & recovery governance (OPP-015)**: enforced context ceilings (`.aiw/budgets.yml`, `context_budget_exceeded` typed block with explicit override), a context-recovery managed block in root context files (post-compaction: read task status and declared artifacts, never compacted chat), advisory lane suggestion on `task start`, and regression-pinning advisory in `verify`.
- **Evals + red-team layer (OPP-011)**: deterministic invariant and injection suites over shipped skills — approval-waiting invariants per stage skill, permission-gating and honest no-execution markers for the refuter, and a payload corpus proving bypass endorsements are detected.
- **Standards discovery, deterministic floor (OPP-012)**: `aiw standards extract|list|confirm|reject` — offline extraction of test-layout, error-class, and naming conventions into evidence-cited standards under `.aiw/standards/`; every standard is inferred until a human confirms or rejects it.

### Fixed

- Two latent ledger bugs the sweep exposed: `withStage` and `invalidateStageAndDescendants` rebuilt ledger objects without lane/process provenance, silently stripping them on every stage transition (found because bugfix workflows gated like feature ones).
- `aiw verify`'s acceptance-criteria check was case-sensitive against the canonical template spelling, failing valid specifications.
- All remaining blocking exits are typed (OPP-004 complete): installation guards (`installation_required`) and state mismatches (`state_mismatch`) across the CLI.

## [0.11.0] - 2026-10-31

### Added

- `aiw workflow abandon --reason=<why>` archives an obsolete active workflow: the session (with `status: abandoned` and the recorded reason) and the approval ledger move under `.aiw/checkpoints/`, the active slot is freed, and a new workflow can start immediately. Reason is required and audited.
- Typed blocking reasons for workflow lifecycle: `workflow_still_active` (starting over an active workflow now names `aiw workflow complete` **or** `aiw workflow abandon --reason=...` as the way out — previously a prose-only dead end found during field testing), `workflow_not_active`, and `workflow_complete`.

### Fixed

- Release automation now actually releases: the Auto-tag workflow creates the version tag **and invokes the Release workflow directly** (reusable-workflow call). Previously the tag was created through the API with the default `GITHUB_TOKEN`, whose events do not trigger other workflows — so merging a version bump silently published nothing. This swallowed the v0.9.1 release (never published to npm) and delayed v0.10.0 until a manual tag re-push.

## [0.10.0] - 2026-10-30

### Added

- Typed blocking reasons with exact continuations (OPP-004): every workflow, gate, and approval blocking exit emits a stable reason code plus either an exact runnable `aiw` continuation or an explicit terminal statement. With `--json`, blocks return machine-readable `reason_code` and `next_command`/`next_action`/`terminal` fields. `docs/continuation-inventory.md` maps every code and is kept in parity with the registry by a CI test.
- `aiw risk assess` (OPP-002): read-only, content-based risk classification for working-tree or `--base-ref` changes. Six high-risk categories (data/irreversible, security, consumed contracts, concurrency, delivery/environment, untested regression) classify by what changed, never by size: documentation-only diffs are `passive`; size never decides. Deterministic and offline by default; `--escalate-item 1-6 --escalate-reason` raises and never lowers a tier; `risk_due: yes` names an exact runnable next command (`aiw.risk-assessment/v1` JSON envelope).
- Light lane (OPP-001): a human-chosen `aiw task start --lane=light --lane-reason=...` for small, understood work — the resume test decides (resumable from the request plus `git diff`). No durable spec/plan artifacts; validation evidence is recorded via `aiw task evidence` and completion requires at least one entry; the lane and rationale are written into the session and approval ledger for audit. Stage commands block with `lane_escalation_required`; `aiw task escalate --reason` moves the workflow to the full lane (one-way, evidence preserved). The full lane remains the default and unchanged.
- Emission ≠ usability policy and command ratchet (OPP-006): messages naming an `aiw` command must have a test that executes it. A ratchet test executes every command named by the generated skills and READMEs and fails on unknown commands.
- Friction benchmark (OPP-005): `scripts/friction-bench.mjs` drives packaged-CLI journeys and classifies every non-success exit as in-band / out-of-band / dead-end, executing printed continuations to verify they resolve. CI enforces a zero-dead-end budget; the release gate re-verifies budget and determinism. Baseline: in-band 5, out-of-band 5, dead-end 0.
- Adversarial review skills (OPP-003): `review-judge-a`, `review-judge-b`, and `review-refuter` ship in the self-hosting package. Two blind judges review independently; severe findings require a reproducing command or self-proving `file:line` citations and otherwise degrade to advisory; only corroborated severe findings block. Refuter command execution is permission-gated (default: evidence reading with an explicit no-command-executed marker, isolated directory, no network). Human acceptance of the review outcome is unchanged.
- Workflow proportionality documentation: [ADR-001](.context/adrs/ADR-001-odd-rdd-proportionality-scope.md) records the ODD/RDD analysis — six implemented opportunities plus advisory-only model-integration opportunities (OPP-007/008) deliberately deferred until field exposure.

### Fixed

- `aiw risk assess` no longer truncates paths of tracked-modified files (the porcelain fixed-width column was destroyed by line trimming) and no longer flags `.aiw/` managed state (for example `lock.yml`) as concurrency risk.
- `aiw risk` without a subcommand now prints its own typed usage instead of the general command dump.

## [0.9.1] - 2026-10-24

### Fixed

- Workflow capabilities are always recommended: the seven SDD capabilities (brainstorming, ticket-driven-development, requirements-specification, implementation-planning, technical-design, code-review, verification) are marked universal and are recommended for any project, including scans with no detected signals. Previously a project without languages, frameworks, package manager, tests, linter, or CI received zero recommendations; stack-dependent capabilities still require their evidence.

## [0.9.0] - 2026-10-21

## [0.8.0] - 2026-10-20

### Added

- Standing-context benchmark: `aiw context-bench` measures the persistent context AI Workflow renders into every agent session (root context file, neutral resources under `.aiw/resources/`, `.aiw/context/` layers) per category, offline and deterministically. Byte and file counts are measured; tokens are estimated (characters/4) and labeled as such; a content hash pins the fixture and the report contains no timestamps. `--save` records a checkpoint under `.aiw/checkpoints/` and `--baseline=<path>` exits nonzero on any token regression, giving context changes a cost gate.
- Task parity suite: `aiw parity [--tasks=directory]` runs YAML parity tasks (`.aiw/parity/` by default) that pin quality constraints on context assembly. Each task compares the full composed context against the just-in-time task-retrieval assembler and fails, naming the exact fact, when a critical fact or completion marker does not survive retrieval. Exit nonzero on any failure makes it a CI gate for context changes; estimated token cost is reported but never gates here. Inter-stage tasks load real artifacts via `sources` (project-relative paths into any layer) and enforce `required_patterns` — every extracted identifier (e.g. `REQ-\d+` from the approved specification) must survive assembly, guarding the identifiers traceability links depend on.
- Usage sidecar: `aiw usage-sidecar record/report` maintains a versioned ledger at `.aiw/checkpoints/usage-sidecar.yml` with per-run tokens split into billing tiers (cache-read, fresh-input, cache-write, output), a `measured`/`estimated` label that propagates pessimistically to aggregates, and attribution by model and harness (with version). The report exposes `cache_hit_rate` (cache-read over billable input); dollar conversion is intentionally left out. `aiw scan` auto-records interpreter and embedding usage into the ledger with their real measurement label.
- Cost attribution: `aiw cost-report` joins the usage sidecar with the traceability graph (`aiw trace`) to report tokens per verified requirement — the outcome-denominated cost metric — with attributed and unattributed tokens shown side by side. Sidecar entries accept `--requirement=REQ-###`, and `parseTraceabilityGraph` round-trips the serialized graph.
- Model routing table: `aiw routing init|show|resolve --category=name` maintains a static, evidence-linked table at `.aiw/routing.yml`. Rules map task categories to models deterministically; each rule names its evidence, and the resolver reports its advisory level (`evidenced`, `unevidenced-rule`, `default-fallback`, `default-unset`). Routing is advisory only and never invokes a model.
- Task-lifecycle token usage: `aiw task-usage [--workflow=id-or-ticket]` aggregates sidecar entries correlated by `--workflow` into one task's totals — input tokens (all billing tiers), output tokens, cache hit rate, per-stage breakdown with models, requirements touched, and harness attribution. Tokens are the model-invariant metric, so lifecycle totals stay comparable across model routing changes; `usage-sidecar record` accepts `--workflow` for correlation.
- Harness log import: `aiw usage-sidecar import --from=claude-code|codex|gemini|pi` turns local harness session logs into measured ledger entries with all billing tiers, model, and harness attribution. Claude Code imports deduplicate stream chunks by message id; Codex sessions are scoped to the project via `session_meta.cwd` with cached input separated from fresh; Gemini planner responses are imported without project scoping (transcripts record no working directory); Pi imports per-message usage with provider attribution and dedicated usage entries (for example cache warming), scoped by project directory. Import is idempotent via stable per-event identities, so reruns never double-count. Sidecar entries and reports now attribute tokens by provider alongside model and harness, and the docs ship a harness support matrix declaring per-harness capabilities (with Pi recommended as the fullest experience).
- Session heartbeat: `aiw heartbeat` records beats from harness hooks (`aiw hooks install --target=claude-code` wires Stop and UserPromptSubmit) and decides by idle gap — inside the warn window (default 4 min) it saves a compact checkpoint while the provider cache is still warm; past the TTL it saves one so the next gap resumes cheap. No timers or keep-alive pings: the gap is measured on the next beat, guaranteeing a session never pays the full-price prefix rebuild twice in a row. Thresholds are configurable, state lives in `.aiw/heartbeats.yml`, and hook installation is project-scoped, merge-safe, and idempotent.

## [0.7.0] - 2026-10-13

### Added

- Ticket-driven task entry point: `aiw task start --ticket=TEAM-123 [--title=text]` starts an SDD session that records the ticket, and `aiw task status` reports the ticket, stage statuses, and the next pending step with ticket-aware guidance. `aiw spec --ticket=TEAM-123` links the specification scaffold to the ticket. A new `ticket` skill (recommended as the `ticket-driven-development` capability) drives the flow in the host agent, keeping the brainstorming skip an explicit human decision.
- `aiw telemetry show` summarizes buffered events by command and outcome (fill level against the retention cap, per-command success/failure counts); `--verbose` adds each event verbatim. `telemetry status` keeps reporting configuration only.
- Per-model token usage: `usage.yml` records carry model attribution (`stage|budget|used|model`; legacy three-column rows still parse) and `aiw token-usage` summarizes total consumption by model. The OpenAI-compatible provider reports the response usage block, so interpreter usage is measured (marked `(measured)`) when the endpoint provides it and estimated otherwise; `scan.embedding`, `scan.interpreter`, and `recommend.decision` all record their model.

## [0.6.1] - 2026-10-13

### Added

- Root context rendering: syncing a non-empty resource selection now writes the generated project context to the active target's root file (`AGENTS.md` for Codex/Cursor, `CLAUDE.md` for Claude Code, `GEMINI.md` for Gemini CLI), and `aiw target` migrates it between targets. The file is owned by AI Workflow, listed in the sync preview, and an existing hand-written root context is reported as a conflict instead of being overwritten.
- Decision-model usage in `aiw recommend` is now recorded in `.aiw/usage.yml` (`recommend.decision`) alongside the scan stages.

### Changed

- Release workflows require a single protected-environment approval: the `github-release` job no longer declares the `npm` environment it did not need.

### Added

- Root context rendering: syncing a non-empty resource selection now writes the generated project context to the active target's root file (`AGENTS.md` for Codex/Cursor, `CLAUDE.md` for Claude Code, `GEMINI.md` for Gemini CLI), and `aiw target` migrates it between targets. The file is owned by AI Workflow, listed in the sync preview, and an existing hand-written root context is reported as a conflict instead of being overwritten.

## [0.6.0] - 2026-10-13

### Added

- Guided provider onboarding during interactive `aiw install`: each capability (semantic embedding, then decision triage) asks whether to configure it, offers Ollama or an external OpenAI-compatible provider (external only when Ollama is unreachable), lists the locally available models (embedding-only filtering for semantic), asks permission to run `ollama pull embeddinggemma-2` when no embedding models exist, collects endpoint URL, model name, and an optional token environment variable for external providers, and validates the setup with a live request before saving — with retry or skip on failure.
- External provider support: `semantic` and `decision` settings accept `apiKeyEnv` (an uppercase environment variable name); the token is read from the environment at call time and never stored. Semantic requests go to `<baseUrl>/v1/embeddings` with bearer authentication and decision requests send `Authorization` headers.
- Model usage reporting: every `aiw scan` states which models were actually used — embedding (chunks indexed or retrieval queries, batch request count, estimated tokens) and interpreter (model, facts inferred, scoped files, estimated tokens) — or reports `Models used: none (deterministic scan).`
- Per-stage token estimates recorded in `.aiw/usage.yml` (`scan.embedding`, `scan.interpreter`) and inspectable with `aiw token-usage`. Token counts are local project state; telemetry never carries them.

### Fixed

- Interactive onboarding messages shortened to single-line prompts.
- Embedding-model classification during onboarding now requires positive evidence (model name contains "embed" or Ollama family "embedding"); the previous heuristic misclassified `gpt-oss:20b` as an embedding model.

## [0.5.0] - 2026-10-08

### Added

- Batched semantic indexing: embedding requests now use the Ollama batch endpoint (`POST /api/embed`) with up to 64 chunks per request instead of one request per chunk, and lockfiles and generated vendor manifests (`package-lock.json`, `yarn.lock`, `go.sum`, and others) are excluded from the index by default (`semantic.excludeLockfiles` overrides).
- Optional decision-model re-ranking for `aiw semantic query --rerank`: when a decision model is enabled, each retrieved candidate is scored 0-1 for query relevance and the output is reordered with a reported ranking influence; cosine recall without a decision model is unchanged.
- Semantic interpreter scoping during `aiw scan`: when semantic mapping is enabled and an index exists, the AI interpreter receives deterministic key files plus the top semantically relevant files for a profile-derived query instead of the alphabetically ordered file list, reducing token usage.
- Built-in OpenAI-compatible `AiProvider` configured through an `ai` section in `.aiw/settings.yml` (for example Ollama `gpt-oss:20b`), so the scoped interpreter works without a host-injected provider; secrets redaction, token ceilings, and scoped-context validation apply unchanged, and missing configuration keeps scans deterministic and offline.
- Advisory decision-model ranking for `aiw recommend`: when a decision model is enabled, recommendations are ordered by relevance to the confirmed profile and serialized with `decision_relevance` / `decision_confidence`; evidence states never change.
- Telemetry consent during interactive `aiw install`, asked after the optional model questions with an explicit default of No, stating the exact event payload (command name and outcome only); the decision is recorded in `.aiw/settings.yml` and reversible through `aiw telemetry enable/disable`. Non-interactive installs skip the prompt.
- Local telemetry buffer: when telemetry is enabled and no host client is present, events accumulate in a rotated `.aiw/telemetry-buffer.jsonl` (retention cap of 200 events); `aiw telemetry status --verbose` displays buffered events and `aiw telemetry disable` purges the buffer. No network transport was added.
- Local model detection during interactive install: the installer probes the configured Ollama endpoint (`/api/tags`), lists the embedding and decision models actually available, and records the user's selection in `.aiw/settings.yml`; when no server or models are found it continues with defaults.

### Changed

- GitHub Actions now use Node 24-native `actions/checkout@v5` and `actions/setup-node@v5`, and CI runs on Node 24.

## [0.4.1] - 2026-10-08

### Fixed

- Approving an SDD stage that never passed its quality gate now reports an actionable `Run aiw gate <stage> before approving` error instead of a misleading stale-approval message.
- `aiw semantic status` and `aiw decision status` now point to the `.aiw/settings.yml` sections instead of the legacy standalone files.

## [0.4.0] - 2026-10-08

### Changed

- Unified user-local settings into a single `.aiw/settings.yml` with `semantic`, `decision`, `telemetry`, and `overrides` sections. The file is local user state, not committed project state. Interactive onboarding and the `telemetry`/`confirm` commands write to it, and legacy `.aiw/semantic.yml`, `.aiw/decision.yml`, `.aiw/telemetry.yml`, and `.aiw/overrides.yml` files are still read for backward compatibility. `uninstall` removes `settings.yml` and all four legacy files.

## [0.3.1] - 2026-10-08

### Added

- Interactive optional-model onboarding during `aiw install`: in an interactive terminal, the installer asks whether to enable semantic mapping and advisory decision triage and writes `.aiw/semantic.yml` / `.aiw/decision.yml` with defaults before `/ai-init` runs. Non-interactive installs skip the prompts, and existing configuration files are never overwritten.

## [0.3.0] - 2026-10-08

### Added

- Optional semantic mapping in `aiw scan`: when `.aiw/semantic.yml` enables a local embedding model (for example Ollama `embeddinggemma-2`), the scan verifies model availability, embeds line-aligned file chunks, and writes a versioned index to `.aiw/semantic/index.json`.
- `aiw semantic query` and `aiw semantic status` commands for cosine-similarity retrieval over the semantic index, gated by the same configuration flag.
- Advisory decision triage via a local decision model (`jev/clef-flash` through Ollama `/v1/systemone`): flag-gated by `.aiw/decision.yml`, `aiw decision status` and `aiw decision triage --artifact=<path>` return advisory evidence-completeness and gate decisions with confidence, never replacing human approval.
- Documentation for semantic mapping and an evaluation of the `jev/clef` decision model for advisory flow decisions.

### Fixed

- Removed high-severity transitive vulnerabilities (`brace-expansion`, `source-map-js`) reported by `npm audit`.

## [0.2.1] - 2026-09-13

### Changed

- Require host-native blocking question widgets for onboarding decisions and every SDD approval gate when available, with explicit unselected choices and a safe chat fallback.
- Clarify that the CLI persists approval state but cannot prove that a host widget was used or verify respondent identity.

## [0.2.0] - 2026-09-13

### Added

- Persisted human approval gates for every SDD stage, with explicit optional-stage skips and invalidation when reviewed evidence changes.
- Reviewable, fingerprint-bound installation previews with conflict detection and rollback on failed syncs.
- Reusable implementation evidence and code review templates, plus completeness checks for every workflow stage.

### Changed

- Require an active workflow, ordered stage evidence, a passing quality gate, and explicit human approval before advancing SDD work.
- Align generated bootstrap and stage skills with the enforced approval and installation flows.

## [0.1.5] - 2026-09-12

### Fixed

- Connect SDD capability recommendations through explicit prerequisites so custom selections include required earlier workflow stages.
- Recommend verification for supported project profiles and test runners, including test commands discovered in monorepo workspaces.
- Align brainstorming, specification, planning, and verification gates with their matching artifacts; remove references to a nonexistent review gate command.
- Clarify skill handoffs across brainstorming, requirements, design, planning, implementation, verification, and code review.
- Correct the project profile path referenced by the project initialization skill.

## [0.1.4] - 2026-09-12

### Added

- Guided `/ai-init` onboarding with model-cost guidance, parallel project analysis, monorepo-aware profiles, selectable resource blocks, and project-specific resource personalization.
- NestJS, Prisma, and Vite capability recommendations with matching skills, agents, and data-access guidance.

### Changed

- Allow recommendation selection by individual resource, including an explicit select-all option.
- Expand project profiles with workspace-level technologies, quality tools, test runners, architecture, patterns, and evidence.

### Documentation

- Specify onboarding flow, host capabilities, MCP recommendations, safety expectations, and acceptance criteria.

## [0.1.3] - 2026-09-12

### Fixed

- Invoke AI Workflow through `npx` in the generated `ai-init` instructions so fresh projects do not need a globally installed `aiw` binary.

## [0.1.2] - 2026-09-12

### Fixed

- Keep first install limited to the `ai-init` bootstrap and neutral AI Workflow state; install optional capabilities only after the project scan and explicit user selection.
- Materialize only selected skills, rules, agents, hooks, and templates, and personalize supported rules with detected project commands.
- Allow non-interactive recommendation previews without silently selecting or installing capabilities.

## [0.1.1] - 2026-09-12

### Fixed

- Activate the complete bundled workflow package during installation instead of installing only `ai-init`.
- Preserve user edits during migration rollback and remove migration checkpoints during uninstall.
- Match Git ignore rules consistently when scanning projects.

### Security

- Validate package manifests and resource paths, verify local package integrity, and redact credentials from scanned context.
- Track installed-file ownership so uninstall and migration only remove unchanged AI Workflow files.
- Require organization approval and explicit consent before loading remote package sources.

### Changed

- Update runtime and development dependencies and expand install, migration, rollback, and security coverage.

## [0.1.0] - 2026-09-04

### Added

- Portable installation and migration across Codex, Claude Code, Cursor, Gemini CLI, GitHub Copilot, and a universal target.
- Hybrid deterministic and AI-assisted project scanning, recommendations, personalization, and confirmation workflows.
- Spec-driven brainstorming, requirements, decisions, implementation planning, verification, quality gates, and traceability.
- Versioned packages, registries, Vercel Skills integration, policy enforcement, integrity verification, and update workflows.
- Layered context, token budgets, opt-in telemetry, plugin SDK, local dashboard, and provider-neutral multi-agent orchestration.

### Security

- Path confinement, symlink protection, explicit permission gates, secret redaction, strict parsers, atomic migrations, and immutable execution checkpoints.

[Unreleased]: https://github.com/MultiLeaf/aiw/compare/v0.1.5...HEAD
[0.1.5]: https://github.com/MultiLeaf/aiw/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/MultiLeaf/aiw/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/MultiLeaf/aiw/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/MultiLeaf/aiw/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/MultiLeaf/aiw/releases/tag/v0.1.1
[0.1.0]: https://github.com/MultiLeaf/aiw/releases/tag/v0.1.0
