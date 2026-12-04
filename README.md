# AI Workflow

AI Workflow is a portable, spec-driven development system for AI coding agents. It gives a repository a repeatable path from discovery and brainstorming to requirements, implementation plans, code, and verification evidence without coupling the project to one AI provider.

It can configure Codex, Claude Code, Cursor, Gemini CLI, Antigravity (`agy`), GitHub Copilot, or a provider-neutral layout from the same canonical project state.

## Why AI Workflow

AI-assisted development often relies on implicit prompts, duplicated configuration, and tool-specific files that drift over time. AI Workflow makes that process explicit and reviewable:

- project facts are detected before recommendations are made;
- inferred conventions require confirmation before they drive generation;
- specifications and decisions remain the source of truth;
- skills, rules, agents, hooks, and templates are versioned resources;
- target-specific files are generated through adapters;
- quality gates and checkpoints provide completion evidence;
- ceremony scales with the consequence of the change — risk-based lanes instead of uniform ceremony;
- context is filtered and loaded only when needed to reduce token usage;
- package-declared sensitive capabilities are evaluated by policy boundaries.

## Installation & Quickstart

The published package requires Node.js 20.19.0 or newer. CI validates the complete lint, typecheck, test, friction-benchmark, and policy pipeline across Node.js 20, 22, and 24; tagged releases publish via GitHub Actions OIDC Trusted Publishing with npm provenance on Node.js 24.

### Recommended: one-step guided setup (`v1.1+`)

```bash
npx @multileaf/ai-workflow setup --target claude
```

`aiw setup` chains installation, deterministic project scanning, evidence-backed capability & stack-pack recommendations, drift-safe resource sync, optional local MCP server (`aiw mcp`) and harness hooks (`aiw hooks`), and a final `aiw doctor` check in a single session — without copying sync fingerprints by hand.

- Preview without modifying disk: `npx @multileaf/ai-workflow setup --target claude --dry-run`
- Non-interactive CI / dotfiles setup: `npx @multileaf/ai-workflow setup --target claude --yes`

### Granular installation

If you prefer to run each stage manually or drive onboarding from your coding agent via `/ai-init`:

```bash
npx @multileaf/ai-workflow install --target codex
```

Then run `/ai-init` in Codex (or `aiw scan`, `aiw recommend`, and `aiw sync`). During an interactive install, AI Workflow also offers optional local or external OpenAI-compatible models for embeddings and advisory decisions (validating with a live probe before recording `.aiw/settings.yml`), MCP/hook setup, and opt-in telemetry consent with an explicit default of No (see [Privacy and security](#privacy-and-security)). Non-interactive installs skip every prompt.

Supported targets are `codex`, `claude`, `cursor`, `gemini`, `antigravity` (alias `agy`), `copilot`, and `universal`. Every command uses the same entry point:

```bash
npx @multileaf/ai-workflow <command> <options>
```

The initial installation creates workflow state and a target-specific `ai-init` skill. Run it in a repository that does not already use the reserved bootstrap paths shown below: first installation currently writes the base ADR index and target `ai-init` file at those paths. Reinstallation detects existing AI Workflow state and preserves it.

## What gets created

For a Codex installation, the base layout is:

```text
.agents/
└── skills/
    └── ai-init/SKILL.md
.context/
└── adrs/
    └── INDEX.md
.aiw/
├── checkpoints/
├── context/
├── generated/
│   ├── artifacts/
│   ├── docs/
│   ├── plans/
│   └── specs/
├── lock.yml
├── manifest.yml
└── profile.yml
```

`.aiw/` stores the provider-neutral manifest, profile, lockfile, checkpoints, bootstrap skill, selected resources, and generated working artifacts. ADRs are stored under `.context/adrs/`. The installer intentionally adds only `ai-init` and the base project state.

Run `/ai-init` in the selected coding agent to scan the project and review evidence-based recommendations for skills, rules, agents, hooks, and templates. AI Workflow installs only the resources the user selects, then generates project-specific quality guidance from the detected stack and tools. Among the packaged skills, `research` runs a bounded, evidence-first investigation from a single question (logs, errors, code, or host-side external sources) and records a durable workflow-scoped artifact for later stages. Syncing a non-empty selection also renders a root context file for the active target — `AGENTS.md` (Codex/Cursor), `CLAUDE.md` (Claude Code), `GEMINI.md` (Gemini CLI / Antigravity) — with the confirmed profile, quality commands, and pointers to `.aiw/` state; `aiw target` migrates it between targets. An existing hand-written root context file is reported as a conflict and never overwritten. Existing user files are preserved; conflicts are reported instead of overwritten. Hook resources are rendered according to each adapter's native or compatibility support.

The installer does not modify `.gitignore`. Add `.aiw/generated/` yourself if generated specifications, plans, and artifacts should remain local. Versioned files under `.aiw/checkpoints/` are designed to remain reviewable project history.

### Installation and configuration flow

```mermaid
flowchart TD
    A[Run aiw install] --> B{Target provided?}
    B -->|Yes| C[Validate selected target]
    B -->|No| D[Detect installed AI tools]
    D --> E{One supported target?}
    E -->|Yes| C
    E -->|No| F[Request or require target selection]
    F --> C

    C --> G[Create base directories]
    G --> H[Write manifest, profile, and lock state]
    H --> I[Create ADR index]
    I --> J[Render ai-init through target adapter]
    J --> K[Installed project]

    K --> L[Run ai-init or aiw scan]
    L --> M[Ignore-aware deterministic scan]
    M --> N[Optional filtered AI interpretation]
    N --> O[Write confirmed and inferred facts to profile.yml]
    O --> P[Generate recommendations.yml]
    P --> Q{User selection and confirmation}
    Q -->|Accept or edit| R[Resolve packages and resources]
    Q -->|Reject| S[Persist override decision]
    R --> T[Update lock.yml]
    T --> U[Generate project-specific resources]
    U --> V[Render resources through active adapter]
    V --> W[Record applicable checkpoint evidence]

    K --> X[Run aiw target TARGET]
    X --> Y[Dry-run and conflict review]
    Y --> Z[Write migration checkpoint]
    Z --> AA[Render destination resources]
    AA --> AB[Update active target in manifest.yml]
    AB --> AC{Rollback requested?}
    AC -->|Yes| AD[Restore files and manifest from checkpoint]
    AC -->|No| AE[Continue with new target]

    H -. project state .-> STATE[(.aiw/*.yml)]
    W -. session and validation history .-> LOGS[(.aiw/checkpoints/)]
    I -. decisions index .-> ADRS[(.context/adrs/INDEX.md)]
```

## The SDD workflow

AI Workflow supports an end-to-end specification-driven development cycle. Ceremony is proportional: `aiw risk assess` classifies each change by content, and small, understood work may run in a human-chosen light lane (evidence entries instead of durable artifacts) while substantial work runs the staged sequence below. The current end-to-end flow, both lanes, and the CI enforcement layer are diagrammed in [Architecture — Current flow](docs/architecture.md#current-flow).

```mermaid
flowchart TD
    A[Project request] --> B[Scan repository]
    B --> C[(.aiw/profile.yml)]
    C --> D[Recommend capabilities]
    D --> E[(.aiw/recommendations.yml)]
    E --> F{User confirms scope}
    F -->|Revise| B
    F -->|Proceed| G{Clarification needed?}

    G -->|Yes| H[Brainstorm]
    H --> I[(generated/specs/brainstorm.md)]
    I --> J{Brainstorm quality gate}
    J -->|Incomplete| H
    J -->|Complete| JH{Human approves brainstorm?}
    JH -->|Revise| H
    JH -->|Approve| PRD_Q{Product requirements needed?}
    G -->|No| PRD_Q

    PRD_Q -->|Yes| PRD[Write product requirements]
    PRD --> PRDA[(generated/specs/product-requirements.md)]
    PRDA --> PRDG{PRD quality gate}
    PRDG -->|Incomplete| PRD
    PRDG -->|Complete| PRDH{Human approves PRD?}
    PRDH -->|Revise| PRD
    PRDH -->|Approve| K[Write specification]
    PRD_Q -->|Skip with reason| K

    K --> L[(generated/specs/specification.md)]
    L --> M{Specification quality gate}
    M -->|Incomplete| K
    M -->|Complete| MH{Human approves requirements?}
    MH -->|Revise| K
    MH -->|Approve| N{Architecture decision needed?}

    N -->|Yes| O[Create ADR]
    O --> P[(.context/adrs/ADR-NNN-title.md)]
    P --> Q[Update ADR index]
    Q --> R[(.context/adrs/INDEX.md)]
    R --> RH{Human approves design?}
    RH -->|Revise| O
    RH -->|Approve| S[Create implementation plan]
    N -->|No| S

    S --> T[(generated/plans/implementation-plan.md)]
    T --> U{Plan quality gate}
    U -->|Incomplete| S
    U -->|Ready| UH{Human approves plan?}
    UH -->|Revise| S
    UH -->|Approve| V[Implement tasks with TDD]

    V --> W[Write code and tests]
    W --> X[Run task validation commands]
    X --> Y{Validation passes?}
    Y -->|No| V
    Y -->|Yes| Z[Record completion evidence]

    Z --> AA[(generated/artifacts and checkpoint evidence)]
    AA --> AAH{Human accepts implementation?}
    AAH -->|Revise| V
    AAH -->|Approve| AB[Write verification report]
    AB --> AC{Verification quality gate}
    AC -->|Missing evidence| V
    AC -->|Complete| ACH{Human approves verification?}
    ACH -->|Revise| V
    ACH -->|Approve| AG[Run code-review skill when installed]
    AG --> AH{Review findings?}
    AH -->|Changes required| V
    AH -->|Clear| AHR{Human accepts review outcome?}
    AHR -->|Address findings| V
    AHR -->|Approve| AD[Build final traceability graph]
    AD --> AE[Requirement → ADR → Task → Code → Test → Evidence]
    AE --> AF[(generated artifacts and trace output)]
    AF --> AFH{Human approves traceability?}
    AFH -->|Revise| AD
    AFH -->|Approve| PR_Q{Pull request readiness needed?}

    PR_Q -->|Yes| PR[Prepare PR readiness report]
    PR --> PRA[(generated/reports/pr-readiness.md)]
    PRA --> PRG{PR readiness quality gate}
    PRG -->|Incomplete| PR
    PRG -->|Complete| PRH{Human approves PR readiness?}
    PRH -->|Revise| PR
    PRH -->|Approve| WFC[Complete workflow]
    PR_Q -->|Skip with reason| WFC

    WFC --> AI[Run repository self-validation]
    AI --> AJ[(.aiw/checkpoints/self-validation-TICKET.yml)]
    AJ --> AK[Commit and independent integration validation]

    B -. command history and evidence .-> LOGS[(.aiw/checkpoints/)]
    D -. command history and evidence .-> LOGS
    U -. implementation session evidence .-> LOGS
    AI -. final validation result .-> LOGS
```

```bash
# Detect the repository stack, tools, scripts, and conventions.
npx @multileaf/ai-workflow scan

# Review recommendations interactively in a TTY.
npx @multileaf/ai-workflow recommend

# In CI, provide comma-separated recommendation IDs detected for that project.
npx @multileaf/ai-workflow recommend --select=typescript-quality,verification

# Bring installed bundled resources to the current CLI version, drift-safe
# (manual edits are preserved as conflicts), and add catalog resources
# additively without re-running the recommendation wizard.
npx @multileaf/ai-workflow update --dry-run
npx @multileaf/ai-workflow update
npx @multileaf/ai-workflow update --add=skills/research

# Daily task workflow (each Git branch / worktree keeps isolated state under .aiw/workflows/<branch>/)
# Auto-classify light vs full lane from risk signals, or import a GitHub issue directly:
npx @multileaf/ai-workflow task start --auto --ticket=TEAM-7 --title="Fix README typo"
npx @multileaf/ai-workflow task start --issue=42 --auto
npx @multileaf/ai-workflow workflow list

# Inspect or execute the exact next step (never auto-approves human gates non-interactively):
npx @multileaf/ai-workflow next
npx @multileaf/ai-workflow next --run [--dry-run]

# Explicit light lane for small, understood changes (resumable from request + git diff):
npx @multileaf/ai-workflow task start --ticket=TEAM-7 --lane=light --lane-reason="small fix, resumable from request"
npx @multileaf/ai-workflow task evidence --validation="npm test: passed"
npx @multileaf/ai-workflow workflow complete
# If scope grows: aiw task escalate --reason=...

# Open or update a GitHub PR with risk assessment, traceability, and workflow stage summary:
npx @multileaf/ai-workflow pr --open [--base=main] [--draft] [--dry-run]

# Stage artifacts live under workflow-scoped paths
# (.aiw/generated/<kind>/<workflowId>/…) so concurrent or sequential workflows
# never overwrite each other; legacy fixed paths are still read with an advisory,
# and completion archives the workflow's artifacts to
# .aiw/checkpoints/workflow-<id>-artifacts/.

# Completion prints a usage/cost summary (tokens, models, cost attribution when
# a traceability graph exists, stage timeline) and writes a durable report to
# .aiw/generated/reports/usage-<workflowId>.md. With no recorded usage it says
# so and suggests `aiw usage record --workflow=<id-or-ticket>`.

# Classify the risk of current changes (read-only; content, not size).
npx @multileaf/ai-workflow risk assess [--base-ref=<ref>] [--escalate-item=1-6 --escalate-reason=text] [--json]

# Or start directly from a ticket / already-clear requirement (no brainstorm needed).
npx @multileaf/ai-workflow task start --ticket=PROJ-142 --title="Add export endpoint"
npx @multileaf/ai-workflow task status
# Record accepted skips for optional discovery stages, then link the specification to the ticket:
npx @multileaf/ai-workflow skip brainstorming --reason="Requirement provided by ticket PROJ-142"
npx @multileaf/ai-workflow skip product-requirements --reason="Scope defined in ticket PROJ-142"
npx @multileaf/ai-workflow spec --ticket=PROJ-142 --title="Add export endpoint"
npx @multileaf/ai-workflow brainstorm --title="Feature name"
npx @multileaf/ai-workflow gate brainstorming
# Present evidence and wait for a human reply before each approve command.
npx @multileaf/ai-workflow approve brainstorming
# Optional PRD stage (or skip with `aiw skip product-requirements --reason="..."`).
npx @multileaf/ai-workflow prd --title="Feature PRD"
npx @multileaf/ai-workflow gate product-requirements
npx @multileaf/ai-workflow approve product-requirements
npx @multileaf/ai-workflow spec --title="Feature requirements"
npx @multileaf/ai-workflow gate specification
npx @multileaf/ai-workflow approve specification
npx @multileaf/ai-workflow adr --id=001 --title="Technical decision"
npx @multileaf/ai-workflow gate technical-design
npx @multileaf/ai-workflow approve technical-design
npx @multileaf/ai-workflow plan --title="Implementation plan"
npx @multileaf/ai-workflow gate plan
npx @multileaf/ai-workflow approve plan
# After implementation, write implementation-report.md and pass its gate.
npx @multileaf/ai-workflow gate implementation
npx @multileaf/ai-workflow approve implementation
# Write verification-report.md and code-review.md before their gates.
npx @multileaf/ai-workflow gate verification
npx @multileaf/ai-workflow approve verification
npx @multileaf/ai-workflow gate review
npx @multileaf/ai-workflow approve review
npx @multileaf/ai-workflow verify
npx @multileaf/ai-workflow trace
npx @multileaf/ai-workflow gate traceability
npx @multileaf/ai-workflow approve traceability
# Scaffold pr-readiness.md, complete host-side git/PR steps, then gate and approve
# (or skip with `aiw skip pr --reason="..."`); workflow complete requires pr to be approved or skipped.
npx @multileaf/ai-workflow pr --title="Feature PR"
npx @multileaf/ai-workflow gate pr
npx @multileaf/ai-workflow approve pr
npx @multileaf/ai-workflow workflow complete
```

Scaffold commands write deterministic files at fixed paths and a repeated invocation replaces that scaffold. Each applicable workflow stage requires two separate checks: its automated quality gate (when available), then explicit human approval. When the host provides a blocking question widget, the agent must use it with unselected approve, request-changes, and reject choices; it must wait for an actual submission before invoking the next skill, command, scaffold, or implementation action. A numbered chat prompt is only the fallback when no blocking widget exists. A passing `aiw gate` validates artifact completeness only; it never records or implies human approval. Requirements use stable identifiers and Given/When/Then acceptance criteria. Plans link tasks to requirements, tests, risks, dependencies, and expected evidence. `verify` checks that the specification has acceptance criteria and the plan links requirements to validation; it does not execute project test commands. `trace` records declared links between requirements, decisions, tasks, code, tests, and evidence. Code review is performed with the `code-review` skill when installed; there is no separate review gate command, but the human must accept the review outcome before completion.

## Project intelligence

Analysis uses two complementary layers:

1. Deterministic detectors identify observable facts such as languages, package managers, workspaces, frameworks, scripts, tests, linters, CI, and configuration files.
2. An optional provider-neutral AI interpreter examines a filtered context to suggest architecture conventions and capabilities.

Detected facts cannot be replaced by conflicting AI output. Inferred facts remain unconfirmed until the user accepts, rejects, or edits them. Context selection excludes known sensitive filenames, binaries, dependencies, Git internals, generated output, and checkpoints, then applies pattern-based redaction. This is a defense-in-depth filter, not a general secret scanner; review eligible text before enabling an external AI provider.

The interpreter accepts an injected provider from a host application, or a built-in OpenAI-compatible provider configured through an `ai` section in `.aiw/settings.yml` — for example a local Ollama model such as `gpt-oss:20b` — so scans can interpret projects without any host integration. Without the section, scans stay deterministic and offline. See [Project Intelligence](docs/project-intelligence.md).

## Optional local models

AI Workflow can use local models served by an OpenAI-compatible endpoint (Ollama by default) for three opt-in capabilities, all gated by `.aiw/settings.yml` sections and disabled by default:

- **Semantic mapping** (`semantic` section): `aiw scan` builds a versioned chunk index with batched embedding requests, skipping lockfiles and generated vendor manifests; `aiw semantic query` returns ranked matches and can optionally re-rank them with the decision model (`--rerank`). When an index exists, the AI interpreter's context is scoped to deterministic key files plus the top semantically relevant files, reducing token usage. See [Semantic Mapping](docs/semantic-mapping.md).
- **Advisory decision triage** (`decision` section): `aiw decision triage` returns advisory evidence-completeness and gate decisions with confidence, and `aiw recommend` orders capability recommendations by decision-model relevance to the confirmed profile. Ranking is advisory and never changes evidence states or bypasses human approval. See [Decision Model Evaluation](docs/decision-model-evaluation.md).
- **Built-in AI interpretation** (`ai` section): the scoped project interpreter works without a host-injected provider.

All model-driven features verify model availability before use and degrade to fully deterministic behavior when unconfigured. Every `aiw scan` reports which models were actually used — embedding (chunks indexed or retrieval queries) and interpreter (facts inferred, estimated tokens) — and records token estimates in `.aiw/checkpoints/usage-sidecar.yml`, inspectable with `aiw usage tokens`, `aiw usage report`, and `aiw usage cost`. Token accounting is local project state; telemetry never carries token counts or any content.

## Local MCP server (`aiw mcp`)

AI Workflow ships a local stdio Model Context Protocol (MCP) server exposing 9 read-focused tools (`aiw_semantic_query`, `aiw_read_slice`, `aiw_next`, `aiw_status`, `aiw_workflow_summary`, `aiw_risk_assess`, `aiw_stage_digest`, `aiw_gate_check`, `aiw_standards`) and 3 native resources (`aiw://profile`, `aiw://workflow`, `aiw://standards`). `aiw_semantic_query` caches the schema-v2 index in memory and lazily auto-refreshes changed files by content hash (with graceful lexical BM25 fallback when offline).

```bash
npx @multileaf/ai-workflow mcp install --target=claude
npx @multileaf/ai-workflow mcp status
```

## Resource packages, stack packs, and recommendations

Core bundled resources (`resources/package.yaml`) are stack-agnostic. Optional stack packs (**NestJS**, **Prisma**, **Vite**, **Python**, **Go**) live in the curated registry (`registry/index.json`) and can be browsed, installed, SHA-256 verified, updated, or removed independently:

```bash
npx @multileaf/ai-workflow registry --stacks
npx @multileaf/ai-workflow registry --remote --stacks
npx @multileaf/ai-workflow pack install prisma
npx @multileaf/ai-workflow pack install rust --remote --allow=network:external
npx @multileaf/ai-workflow pack list
npx @multileaf/ai-workflow pack update
npx @multileaf/ai-workflow skills search --query=react

# Validate, audit, and resolve local or external packages:
npx @multileaf/ai-workflow package audit --package=resources/package.yaml
npx @multileaf/ai-workflow package resolve --package=resources/package.yaml
npx @multileaf/ai-workflow policy check --package=resources/package.yaml
```

The registry can combine local packages, configured private registries, and Vercel Skills metadata. Vercel operations invoke the external `npx skills` CLI and therefore require network access outside AI Workflow's package-permission gate. Lock entries record the provider, reported version, source, permissions, and available integrity metadata. Local package entries contain a SHA-256 digest of the manifest and declared resource bytes; upstream providers may use their own integrity format.

## Switching AI targets

The neutral state can be rendered for another supported agent:

```bash
npx @multileaf/ai-workflow target claude --dry-run
npx @multileaf/ai-workflow target claude
```

Migration provides a deterministic dry-run, reports malformed neutral resources and conflicts, writes a rollback checkpoint, and handles the active `ai-init` transition. Neutral package resources are rendered to the destination adapter. It removes obsolete target files only when `.aiw/ownership.yml` proves AIW created them and their bytes are unchanged; unowned or modified files are preserved and reported. Older installations without ownership records cannot safely clean up legacy target files, so review the dry-run and resolve conflicts before migrating. If needed:

```bash
npx @multileaf/ai-workflow rollback
```

Use `capabilities --target=<target>` to inspect aggregate supported resource types, lifecycle events, and whether the target uses fallback compatibility. See [Adapter Model](docs/adapter-model.md) for the native and compatibility path matrix.

## Health, recovery, and visibility

```bash
npx @multileaf/ai-workflow status
npx @multileaf/ai-workflow doctor
npx @multileaf/ai-workflow repair
npx @multileaf/ai-workflow uninstall --dry-run
npx @multileaf/ai-workflow uninstall
npx @multileaf/ai-workflow ui
```

Install records hashes for the neutral and target resources it creates in `.aiw/ownership.yml`. Uninstall's dry-run lists files it would remove and modified or unsafe files it would preserve. Uninstall deletes only resources whose current bytes still match the inventory, removes the migration rollback checkpoint, then removes AIW state; modified resources are preserved and reported. For older installations without an ownership inventory, uninstall refuses to delete target resources because their ownership cannot be established. The local dashboard binds only to `127.0.0.1`, reads project state from `.aiw/`, and requires the exact `MIGRATE` confirmation before changing targets. `doctor` checks the required installation structure, ownership inventory, manifest schema, and active target. `repair` recreates a defined subset of required directories and files; it does not repair arbitrary malformed profile or lock content, and a missing profile may still require reinstallation or regeneration.

## Multi-agent orchestration

AI Workflow can preview and execute a strict, versioned task graph:

Create `orchestration.yml` using the schema in [Multi-agent Orchestration](docs/orchestration.md), then preview it:

```bash
npx @multileaf/ai-workflow orchestrate --plan=orchestration.yml
npx @multileaf/ai-workflow orchestrate --plan=orchestration.yml --execute --runner=cli --isolate --max-parallel=4
```

Preview is deterministic and read-only. Execution is opt-in: pass `--runner=cli` (with optional `--timeout-ms=<ms>`) to run tasks directly through local CLI harnesses (`codex`, `claude`, `gemini`, `antigravity`/`agy`) via `execFile`, or inject a custom `AgentOrchestrator` from an application host. Dependencies, bounded concurrency, failure propagation, replay protection, and checkpoint evidence are handled by the orchestration domain. The typed contract and CLI runner are exported from `@multileaf/ai-workflow/orchestration`.

## Plugins and SDK

Create portable extensions without coupling them to the CLI implementation:

```bash
npx @multileaf/ai-workflow plugin create \
  --directory=plugins/plugin-name \
  --id=owner/plugin-name \
  --version=1.0.0 \
  --description="Provide a portable workflow."
npx @multileaf/ai-workflow plugin validate --directory=plugins/plugin-name
```

The typed SDK is available from `@multileaf/ai-workflow/plugin-sdk`. It exports scaffold and validation helpers that accept an injected filesystem boundary. Those helpers validate project-relative paths and preflight scaffold conflicts; AI Workflow does not currently host arbitrary plugin runtime code or inject a filesystem into executing plugins. See [Plugin Authoring](docs/plugin-authoring.md).

## Privacy and security

Telemetry is disabled by default and requires explicit consent — offered once during interactive installation with an explicit default of No. Each event contains only the command name and its outcome; never arguments, file paths, or file contents. When telemetry is enabled but no host transport is configured, events accumulate in a rotated local buffer (`.aiw/telemetry-buffer.jsonl`, 200-event cap) that `aiw telemetry status --verbose` can inspect and `aiw telemetry disable` purges.

```bash
npx @multileaf/ai-workflow telemetry show             # summarized by command and outcome
npx @multileaf/ai-workflow telemetry show --verbose   # events verbatim
npx @multileaf/ai-workflow telemetry enable
npx @multileaf/ai-workflow telemetry disable
```

Package contracts, declared permissions, and organization policy are validated at documented workflow boundaries, but not every external subprocess is covered by one global preflight. In particular, Vercel Skills delegates to `npx skills`, and Git sources may be checked out before their package manifest can be inspected. Treat third-party sources as untrusted and review dry-runs and package audits. Published npm releases include registry signatures and SLSA provenance that consumers can verify with `npm audit signatures`. See [Security and Trust](docs/security.md), [Trust Boundaries](docs/trust-boundaries.md), and [Telemetry and Privacy](docs/telemetry.md).

## Developing this repository

This project uses itself to validate its own workflow. Product changes follow TDD, pass the complete quality pipeline, run against this repository, and produce ticket-specific checkpoint evidence.

```bash
npm ci
npm run check
node dist/cli.js self-validate --ticket=TYPE-000
```

Release candidates additionally require:

```bash
npm run release:check
```

## Documentation

- [Documentation index](docs/README.md)
- [v1.0 Stability contracts](docs/v1-contracts.md)
- [Product vision](docs/product-vision.md)
- [Product requirements](docs/product-requirements.md)
- [Architecture](docs/architecture.md)
- [Project intelligence](docs/project-intelligence.md)
- [Package and resource model](docs/package-model.md)
- [Adapter model](docs/adapter-model.md)
- [Quality and testing](docs/quality.md)
- [Token efficiency](docs/token-efficiency.md)
- [Multi-agent orchestration](docs/orchestration.md)
- [Semantic mapping](docs/semantic-mapping.md)
- [Decision model evaluation](docs/decision-model-evaluation.md)
- [Telemetry and privacy](docs/telemetry.md)
- [Release process](docs/release-process.md)

## License

[MIT](LICENSE) © 2026 MultiLeaf
