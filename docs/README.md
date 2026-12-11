# AI Workflow Documentation

AI Workflow is a portable, spec-driven development system for AI coding agents. It maintains a provider-neutral source of truth in `.aiw/` and compiles target-native configuration across 7 coding agents.

## Getting started

- [Quickstart & Installation](quickstart.md) — `aiw setup`, granular install, layout, updates, target migration, and recovery.
- [SDD Workflow](sdd-workflow.md) — light vs full lanes, `aiw next --run`, human gates, GitHub issues/PRs, and concurrent branch workflows.
- [Local UI, MCP & CI](local-ui-and-mcp.md) — interactive `aiw ui`, `aiw mcp`, and `aiw ci init` scaffolding.

## Core design & capabilities

- [Architecture](architecture.md) — modular `src/` domain layout, dependency boundaries, and SDD state flow.
- [v1.x Stability Contracts](v1-contracts.md) — frozen schemas, public exports, blocking reason codes, and MCP surface.
- [Adapter Model](adapter-model.md) — target layout matrix across Codex, Claude Code, Cursor, Gemini CLI, Antigravity, Copilot, and Universal.
- [Package & Resource Model](package-model.md) — stack packs (`aiw pack`), registry, permissions, lockfile integrity, and organization policy.
- [Project Intelligence](project-intelligence.md) — deterministic scanning, confirmation overrides, and optional AI interpretation.
- [Semantic Mapping](semantic-mapping.md) — schema-v2 binary index, hybrid BM25 + vector search, and incremental auto-refresh.
- [Decision Model Evaluation](decision-model-evaluation.md) — universal OpenAI-JSON & Clef advisory triage driver.
- [Multi-agent Orchestration](orchestration.md) — task DAGs, worktree isolation, and CLI runners.
- [Plugin Authoring](plugin-authoring.md) — portable plugin packages and `@multileaf/ai-workflow/plugin-sdk`.

## Efficiency, quality & governance

- [Token Efficiency](token-efficiency.md) — standing-context benchmarks, `aiw context audit`, usage sidecar, heartbeat cache-TTL, and cost attribution.
- [Live End-to-End Coding-Agent Benchmark (`v1.7.0`)](live-agent-benchmark-v1.7.md) — 16-run live evaluation across Codex and Antigravity validating progressive skill exposure, Scoped Skill Router tuning, `PreToolUse` skill-guard enforcement, and real token/cache-hit/latency deltas.
- [Context Hygiene & Skill Router Benchmark (`v1.6.0`)](context-hygiene-benchmark-v1.6.md) — empirical `v1.5.0` vs `v1.6.0` evaluation of startup static context tax, skill router savings, trimmed verification loops, and bounded adversarial review.
- [Adaptive Workflow Engine Benchmark (`v1.5.0`)](adaptive-benchmark-v1.5.md) — empirical comparison of Baseline vs `adaptive` vs `full` lanes, compaction recovery, and seeded defect detection.
- [Embedding & AIW Empirical Benchmark (`v1.4.0`)](embedding-benchmark-v1.4.md) — 37-run cross-model evaluation (`GLM 5.4`, `Claude Sonnet 5.5`, `GPT 6 Luna`) comparing baseline, AIW+BM25, and AIW+embeddings.
- [Token Efficiency Research](token-efficiency-research.md) & [Study Notes](token-efficiency-study-notes.md) — empirical background.
- [Quality & Testing](quality.md) — unit vs integration test layout, command-evidence ratchet, friction budget, and behavioral evals.
- [Telemetry & Privacy](telemetry.md) — opt-in local telemetry, latency/blocker metrics, and strict privacy bounds.
- [Security & Trust](security.md) & [Trust Boundaries](trust-boundaries.md) — threat model, supply-chain verification, and sandbox rules.
- [Continuation Inventory](continuation-inventory.md) — blocking reason codes and exact recovery commands.

## Product & planning

- [Product Vision](product-vision.md) & [Product Requirements](product-requirements.md)
- [Release Process](release-process.md) & [Release Backlog](release-backlog.md)
- [Workflow Proportionality Opportunities](opportunities/README.md) & [Backlog](backlog.md)

All generated AI Workflow artifacts are written in English unless the user explicitly requests another language.
