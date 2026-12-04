# Local Dashboard (`aiw ui`), MCP Server & CI Scaffolding

## Interactive local dashboard (`aiw ui`)

Start a loopback-only local control panel bound strictly to `127.0.0.1`:

```bash
npx @multileaf/ai-workflow ui
npx @multileaf/ai-workflow ui --port=4310
```

Security and design guarantees:

- **Zero external assets and zero inline JavaScript**: strict `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`.
- **CSRF and same-origin enforcement**: every interactive action requires matching `Host`, `Origin`, `application/x-www-form-urlencoded`, and a per-session 32-byte random CSRF token verified with `timingSafeEqual`.
- **Path confinement**: all `.aiw/` files and stage artifacts reject symlinks and paths resolving outside the project root.

What you can do from the browser:

- **Inspect stage artifacts**: expand inline previews (`<details>`) or view bounded JSON via `GET /api/artifact?stage=<stage>`.
- **Drive human gates**: run quality gates (`POST /workflow/gate`), approve (`POST /workflow/approve`), or reject with feedback (`POST /workflow/reject`).
- **Review and apply sync diffs**: run `POST /sync/preview` to inspect additions, updates, preserved files, and conflicts, then apply with fingerprint verification (`POST /sync/apply`).
- **Analyze telemetry & token usage**: inspect local telemetry status, buffer fill, latency (`p50`/`p95`/`max`), command volume/failure bars, friction hotspots, blocking reasons, target breakdown, and recent events (`GET /api/telemetry`, plus CSRF-protected `POST /telemetry/toggle` and `POST /telemetry/purge`), alongside the 4-tier token usage breakdown (`cache-read`, `fresh-input`, `cache-write`, `output`) by model, harness/provider, and workflow/command.
- **Monitor state**: view concurrent workflows, harness hooks, MCP configs, semantic index status, profile facts, and traceability.
- **Migrate targets**: switch agent targets with explicit `MIGRATE` confirmation (`POST /migrate`).

## Local MCP server (`aiw mcp`) — optional (CLI-first recommended)

> **Token efficiency tip:** Every MCP tool schema stays loaded in the agent's prompt on every turn (**~911 est. tokens/turn** for AI Workflow's 9 tools, or ~22.8K tokens across a 25-turn session), whereas running the equivalent `aiw` CLI commands via the harness shell costs **0 standing tokens/turn**. `aiw setup` therefore defaults to **CLI-first**; opt into MCP with `--with-mcp` or `aiw mcp install` when your host lacks shell access or you want persistent in-memory semantic index caching and `aiw://` resources. Measure exact overhead with `aiw context bench --with-mcp`.

AI Workflow ships a local stdio Model Context Protocol (MCP) server for agent hosts:

```bash
npx @multileaf/ai-workflow mcp install --target=claude
npx @multileaf/ai-workflow mcp status
npx @multileaf/ai-workflow mcp config --target=cursor
```

Exposed read-focused surface (frozen in [v1.x Contracts](v1-contracts.md)):

- **9 tools**: `aiw_semantic_query`, `aiw_read_slice`, `aiw_next`, `aiw_status`, `aiw_workflow_summary`, `aiw_risk_assess`, `aiw_stage_digest`, `aiw_gate_check`, `aiw_standards`.
- **3 native resources**: `aiw://profile`, `aiw://workflow`, `aiw://standards`.

`aiw_semantic_query` caches the schema-v2 index in memory (invalidated by file `mtimeMs`/`size`), lazily auto-refreshes changed files by content hash by default (`refresh: false` to opt out), and degrades cleanly to lexical BM25 when embeddings are offline.

## Turnkey GitHub Actions CI (`aiw ci init`)

Scaffold a least-privilege PR workflow tailored to your detected repository profile:

```bash
npx @multileaf/ai-workflow ci init --dry-run
npx @multileaf/ai-workflow ci init --node=20,22,24 --with-verify
```

Generated workflow (`.github/workflows/ai-workflow-ci.yml`) defaults:

- `permissions: { contents: read }` and branch concurrency cancellation.
- Pinned `actions/checkout@v5` and `actions/setup-node@v5` (plus `pnpm`, `yarn`, `bun`, Python, and Go setup when detected).
- Detected quality commands (automatically converting `prettier --write` to `--check`).
- `npx --yes @multileaf/ai-workflow doctor`, automatic `policy check` when `.aiw/organization.yml` exists (or `--with-policy` / `--no-policy`), and optional `verify` (`--with-verify`).
- Refuses to overwrite an existing workflow unless `--force` is passed.
