# AI Workflow

Portable, spec-driven development for AI coding agents. Configure **Codex**, **Claude Code**, **Cursor**, **Gemini CLI**, **Antigravity (`agy`)**, **GitHub Copilot**, or a **universal** layout from one neutral project state (`.aiw/`).

Requires **Node.js >= 20.19.0**.

## Quickstart

Set up a repository in one guided step (install, scan, recommend, drift-safe sync, optional MCP/hooks, and health check):

```bash
npx @multileaf/ai-workflow setup --target claude
```

- Preview without writing files: `npx @multileaf/ai-workflow setup --target claude --dry-run`
- Non-interactive setup: `npx @multileaf/ai-workflow setup --target claude --yes`
- Scaffold a turnkey GitHub Actions workflow: `npx @multileaf/ai-workflow ci init`

Prefer granular steps or agent-driven `/ai-init`? See [Quickstart & Installation](docs/quickstart.md).

## Daily workflow

Each Git branch or worktree keeps isolated workflow state under `.aiw/workflows/<branch>/`:

```bash
# Start a task (auto-classifies light vs full lane, or imports a GitHub issue)
npx @multileaf/ai-workflow task start --auto --ticket=TEAM-7 --title="Fix README typo"
npx @multileaf/ai-workflow task start --issue=42 --auto

# Inspect or run the exact next step (never auto-approves human gates non-interactively)
npx @multileaf/ai-workflow next --run

# Open or update a PR with risk assessment, traceability, and SDD stage summary
npx @multileaf/ai-workflow pr --open --dry-run

# Inspect artifacts, approve/reject gates, and review sync diffs locally on 127.0.0.1
npx @multileaf/ai-workflow ui
```

Full stage-by-stage reference (light lane, full SDD gates, `risk assess`, `verify`, `trace`, concurrent workflows): [SDD Workflow Guide](docs/sdd-workflow.md).

## Capabilities at a glance

| Area | Key commands | Guide |
| --- | --- | --- |
| **Setup & targets** | `aiw setup`, `aiw install`, `aiw target`, `aiw rollback`, `aiw doctor`, `aiw update` | [Quickstart & Installation](docs/quickstart.md) |
| **SDD & GitHub** | `aiw task`, `aiw workflow`, `aiw next`, `aiw gate`, `aiw approve`, `aiw risk assess`, `aiw pr` | [SDD Workflow](docs/sdd-workflow.md) |
| **Local UI, MCP & CI** | `aiw ui`, `aiw mcp status`, `aiw hooks`, `aiw ci init` | [Local UI, MCP & CI](docs/local-ui-and-mcp.md) |
| **Stack packs & policy** | `aiw registry`, `aiw pack`, `aiw skills`, `aiw package`, `aiw policy` | [Package & Resource Model](docs/package-model.md) |
| **Intelligence & models** | `aiw scan`, `aiw recommend`, `aiw semantic`, `aiw decision`, `aiw standards` | [Project Intelligence](docs/project-intelligence.md) |
| **Tokens & telemetry** | `aiw usage`, `aiw context`, `aiw heartbeat`, `aiw telemetry` | [Token Efficiency](docs/token-efficiency.md) · [Telemetry](docs/telemetry.md) |
| **Orchestration & SDK** | `aiw orchestrate`, `aiw plugin` | [Orchestration](docs/orchestration.md) · [Plugin Authoring](docs/plugin-authoring.md) |

## Developing this repository

```bash
npm ci
npm run check          # format, lint, typecheck, build, unit + integration tests, audit
npm run test:unit      # src/**/*.test.ts
npm run test:integration  # tests/integration/**/*.integration.test.ts
npm run release:check  # full check + policy gate + friction benchmark + tarball smoke test
```

## Documentation

Browse the full index in [docs/README.md](docs/README.md), including [Architecture](docs/architecture.md), [v1.x Stability Contracts](docs/v1-contracts.md), [Quality & Testing](docs/quality.md), and [Security & Trust](docs/security.md).

## License

[MIT](LICENSE) © 2026 MultiLeaf
