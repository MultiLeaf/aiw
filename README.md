# AI Workflow

Portable, adaptive spec-driven development for AI coding agents. Configure **Codex**, **Claude Code**, **Cursor**, **Gemini CLI**, **Antigravity (`agy`)**, **GitHub Copilot**, or a **universal** layout from one provider-neutral source of truth (`.aiw/`).

Requires **Node.js >= 20.19.0**.

## 3-Step Human Surface (Zero-Friction Onboarding)

AI Workflow ships a 30+ subcommand deterministic engine under the hood — **your agent runs those commands**, while you only interact with three simple touchpoints:

1. **Set up once** (guided install, scan, structural Repo Map, progressive 4-core-skill sync, optional hooks, and health check):

   ```bash
   npx @multileaf/ai-workflow setup --target claude
   ```

   - Preview without writes: `npx @multileaf/ai-workflow setup --target claude --dry-run`
   - Non-interactive setup: `npx @multileaf/ai-workflow setup --target claude --yes`
   - Scaffold GitHub Actions CI: `npx @multileaf/ai-workflow ci init`

2. **Work inside your chat harness** using 3–4 core entry skills (`/ticket`, `/bugfix-diagnosis`, `/research`, `/ai-init`):
   - **Adaptive ceremony (`aiw task start --auto`)**: starts lightweight (2 stages) and scales stages on real diff, blast-radius (`aiw map`), and risk evidence via `aiw scope check` — pausing for your decision (`aiw scope accept` / `aiw scope keep`) only when complexity actually grows.
   - **Scoped Skill Router (`-81%` startup index tokens)**: only 4 core entry skills sit in the harness index; specialist stage skills load on demand via `aiw skills load` with runtime `read-only` / path guardrails (`aiw policy check-tool`).
   - **Context hygiene by default**: `--compact` 2-line outputs, automatic upstream stage digests, deterministic test/lint output trimming (`aiw verify --cmd=...`), static startup tax auditing (`aiw context audit`), and prompt-cache-stable generated files.

3. **Review and approve gates** in chat, in the local dashboard (`npx @multileaf/ai-workflow ui`), or via terminal (`aiw approve` / `aiw next`).

> Prefer granular installation or agent-driven `/ai-init`? See [Quickstart & Installation](docs/quickstart.md).

## Agent Engine at a Glance

The CLI surface below powers your agent's deterministic state, verification, and multi-agent guardrails:

| Area | Key commands | Guide |
| --- | --- | --- |
| **Setup & targets** | `aiw setup`, `aiw install`, `aiw target`, `aiw rollback`, `aiw doctor`, `aiw update` | [Quickstart & Installation](docs/quickstart.md) |
| **Adaptive SDD & GitHub** | `aiw task`, `aiw scope`, `aiw workflow`, `aiw next`, `aiw gate`, `aiw verify`, `aiw approve`, `aiw risk assess`, `aiw pr` | [SDD Workflow](docs/sdd-workflow.md) |
| **Scoped Skills & Policy** | `aiw skills` (`list`/`load`/`test`), `aiw pack`, `aiw registry`, `aiw package`, `aiw policy` (`check`/`check-tool`) | [Package & Resource Model](docs/package-model.md) |
| **Context Hygiene & Map** | `aiw map`, `aiw context` (`audit`/`bench`), `aiw usage`, `aiw heartbeat`, `aiw telemetry` | [Token Efficiency](docs/token-efficiency.md) · [Telemetry](docs/telemetry.md) |
| **Intelligence & Models** | `aiw scan`, `aiw recommend`, `aiw semantic`, `aiw decision`, `aiw standards` | [Project Intelligence](docs/project-intelligence.md) |
| **Bounded Orchestration** | `aiw orchestrate` (`--isolate`, `--review-loop`, `--gate-cmd`, `--max-tokens`), `aiw plugin` | [Orchestration](docs/orchestration.md) · [Plugin Authoring](docs/plugin-authoring.md) |
| **Local UI, MCP & CI** | `aiw ui`, `aiw mcp status`, `aiw hooks`, `aiw ci init` | [Local UI, MCP & CI](docs/local-ui-and-mcp.md) |

## Empirical Benchmarks

- [Adaptive Workflow Engine Benchmark (`v1.5.0`)](docs/adaptive-benchmark-v1.5.md) — adaptive escalation, compaction recovery (`-56%` to `-68%` tokens at `100%` continuity), and `4/4` seeded defect detection.
- [Context Hygiene & Skill Router Benchmark (`v1.6.0`)](docs/context-hygiene-benchmark-v1.6.md) — `v1.5.0` vs `v1.6.0` startup static context tax (`-81%` skill index), deterministic output trimming (`>=70%` failure log reduction), and bounded adversarial review loop quality.

## Developing this repository

```bash
npm ci
npm run check          # format, lint, typecheck, build, unit + integration tests, skills:test, audit
npm run test:unit      # src/**/*.test.ts
npm run test:integration  # tests/integration/**/*.integration.test.ts
npm run release:check  # full check + policy gate + release gate tests + tarball smoke test
```

## Documentation

Browse the full index in [docs/README.md](docs/README.md), including [Architecture](docs/architecture.md), [v1.x Stability Contracts](docs/v1-contracts.md), [Quality & Testing](docs/quality.md), and [Security & Trust](docs/security.md).

## License

MIT
