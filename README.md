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

## Daily workflow (inside your harness)

Once configured, you work **inside your AI harness** — not manually in the terminal:

1. **Start from chat or a skill** in Claude Code, Codex, Cursor, Gemini CLI, Antigravity, or Copilot:
   - Have a ticket or GitHub issue? Use `/ticket` (or ask your agent to work on issue `#42`).
   - Exploring an idea or debugging? Use `/brainstorming`, `/bugfix-diagnosis`, or `/research`.
2. **Scale ceremony to risk** (`aiw task start --auto`): use the fast **`light` lane** (or direct harness edits) for small, well-understood fixes; use the **`full` lane** with specifications, plans, and human gates for multi-file features, public contract changes, and high-risk work.
3. **Your agent drives `aiw` under the hood** as a deterministic state & verification engine (per-branch ledgers in `.aiw/workflows/<branch>/`, mechanical `aiw gate` checks, risk scoring, TDD verification, traceability, and compact digests for context recovery).
4. **You review and approve gates** in chat, in the local dashboard (`npx @multileaf/ai-workflow ui`), or via terminal (`aiw approve` / `aiw next`).

> Need to inspect state or approve a gate manually? Run `npx @multileaf/ai-workflow next`, `npx @multileaf/ai-workflow ui`, or see the full [SDD Workflow Guide](docs/sdd-workflow.md) for the complete stage and CLI reference.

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
