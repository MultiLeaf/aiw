# Token Efficiency

Token efficiency is a runtime concern, not only a prompt-writing concern.

## Strategies

- Store facts, decisions, and conversation summaries separately.
- Load context by task and dependency rather than sending the whole repository.
- Use stable identifiers for requirements and decisions.
- Send deltas after the first context load.
- Cache project profiles and generated summaries.
- Track context freshness and invalidate stale summaries.
- Apply budgets by workflow stage.
- Measure tokens per agent, package, task, and verification cycle.

The runtime should prefer references such as `AUTH-REQ-04` and retrieve their content only when needed.

## Standing-context benchmark

`aiw context bench` measures the persistent context AI Workflow renders into every agent session — deterministically, offline, and with zero API cost. It reports, per category (root context file, skills, rules, agents, hooks, templates, context layers): file count, measured characters, and estimated tokens (characters/4, always labeled `estimated`). A content hash pins the exact fixture behind every number, and the output contains no timestamps, so unchanged projects produce byte-identical reports.

```bash
aiw context bench --save                      # record a checkpoint under .aiw/checkpoints/
aiw context bench --baseline=<checkpoint.yml> # exit 1 on any token regression
aiw context bench --with-mcp                  # include MCP standing schema overhead vs CLI-first
```

Any token increase against the baseline is a regression and fails the command (the parity-harness rule). This is the quality gate for context changes: optimize freely, but standing context may not silently grow.

## CLI-first vs MCP standing schema overhead

Every MCP tool definition registered with an agent host is serialized into the prompt on **every turn** of a conversation, whether or not any tool is called. Even with AI Workflow's concise v1.x schemas (`9` read-focused tools), exposing MCP adds **~911 estimated standing tokens per turn** (~22,800 tokens over 25 turns, ~45,600 over 50 turns).

In contrast, invoking `aiw` CLI commands from the harness shell (`aiw next`, `aiw status`, `aiw gate`, `aiw digest`, `aiw semantic query`, `aiw risk assess`) carries **0 standing tokens/turn** and pays tokens only on demand. For that reason:

- **`aiw setup` defaults to CLI-first** (MCP is opt-in via `--with-mcp` or `[y/N]` interactively).
- Enable MCP only when your agent host lacks shell execution or you specifically want persistent in-memory semantic index caching and native `aiw://` resources.
- Inspect exact standing schema overhead anytime with `aiw context bench --with-mcp`.

## Embedding & decision model benchmarks

Measure real token consumption (`measured` when Ollama `/api/embed` `prompt_eval_count` or OpenAI `usage` is returned, `estimated` offline) alongside retrieval quality and SDD process impact:

```bash
# Offline reproducible baseline (full-read vs BM25 lexical vs hybrid RRF + incremental re-index reuse)
npx @multileaf/ai-workflow semantic bench
npx @multileaf/ai-workflow decision bench

# Live benchmarks against your configured Ollama / OpenAI-compatible models
npx @multileaf/ai-workflow semantic bench --live --json
npx @multileaf/ai-workflow decision bench --live --json

# Run both offline baselines from this repository
npm run bench:models
```

- **Embedding benchmark** (`src/models/model-benchmark.ts`) compares `full-read`, `lexical-bm25` (0 embedding tokens), and `hybrid-rrf` on Recall@K, Hit@1, MRR, index/query tokens, agent context token reduction, latency, and incremental hash-based re-index reuse.
- **When local embeddings pay off**: our 37-run [v1.4.0 empirical benchmark](embedding-benchmark-v1.4.md) showed that for small and medium repositories (<300–500 source files), zero-cost BM25 (`--mode=lexical`) plus native harness search (`rg`/glob) already keeps token overhead low without paying index build latency or disk space. Reserve local embeddings as an advanced opt-in for large (>300–500 source files) or opaque legacy codebases where conceptual recall reduces multi-file exploration.
- **Proportional workflow lanes**: keep standing and workflow overhead proportional to task risk — use `aiw task start --auto` (selecting `light` lane for small, well-understood changes and `full` lane for multi-file features, contract changes, or security/migration work).
- **Decision benchmark** evaluates `evidence-triage`, `findings-triage`, and `lane-scope-watch` ground-truth cases, measuring accuracy, real prompt/completion tokens, p95 latency, and net frontier coding-agent tokens saved.
- **Decision prompt budgets**: `buildEvidenceTriageRequest` bounds oversized states to 12,000 chars (preserving head + tail verification summaries), and recommendation/rerank builders keep shared profile/query context once in `state` rather than duplicating it per candidate.

## Task parity contract (library)

`src/sdd/task-parity.ts` provides a programmatic parity check verifying that critical facts, completion markers, and `REQ-###` / `TASK-###` patterns survive just-in-time context retrieval without silent context loss. (The legacy top-level `aiw parity` CLI command was retired in `v1.0.0`.)

## Usage sidecar

`aiw usage` records per-run token usage with billing tiers, measurement labels, and harness attribution, stored as a versioned ledger at `.aiw/checkpoints/usage-sidecar.yml` (sequence-ordered, no timestamps, capped at 500 entries). Four tiers are kept separate because naive `tokens x price` accounting overstates savings on cache-heavy agents:

```bash
# record a run (measured by default; pass --estimated when values are derived)
aiw usage record --command=session.plan --model=sonnet --harness=claude-code \
  --cache-read=48000 --fresh-input=6000 --cache-write=2000 --output=3100

aiw usage report   # tier totals, cache hit rate, attribution by model and harness
```

Every entry carries `measured` or `estimated`, and aggregates propagate the label pessimistically: one estimated entry makes the reported total estimated. The report's `cache_hit_rate` (cache-read over billable input) is the single most economically meaningful ratio, since cached reads bill at a fraction of fresh input. Dollar conversion is deliberately not built in — provider prices rot, and unlabeled dollars would be dishonest by default.

`aiw scan` auto-records sidecar entries for interpreter and embedding usage with their real measurement label, so the ledger fills without manual effort.

### Importing harness session logs

`aiw usage import` turns local harness session logs into measured entries — the same lifecycle coverage as the manual `record`, without friction. Formats were validated against real logs:

```bash
aiw usage import --from=claude-code   # ~/.claude/projects/<this-project>
aiw usage import --from=codex         # ~/.codex/sessions (sessions scoped by cwd)
aiw usage import --from=gemini        # ~/.gemini/antigravity-cli/brain transcripts
```

- **Claude Code**: per-message usage with all four tiers (including cache), model and CLI version, deduplicated by message id.
- **Codex**: `token_usage_record` entries; cached input is separated from fresh; sessions are scoped to this project via `session_meta.cwd`.
- **Gemini**: planner responses with input/cache-read/output. Transcripts do not record a working directory, so Gemini imports cannot be scoped per project (the command says so).

Import is idempotent: every event derives a stable identity (`import.<source>.<hash>`) and already-present events are skipped, so reruns never double-count. Entries land with label `measured` and full harness attribution. Cursor and GitHub Copilot remain outside this coverage: they do not expose per-request usage to the user, so for them the estimate stays the ceiling.

## Session heartbeat (cache-TTL management)

Provider prompt caches expire on a TTL (typically 5 minutes); the cost lands when a session is resumed after expiry, because the next request rebuilds the whole prefix at full input price. Keeping a cache alive with provider pings has its own economics and AIW is not in the call path — but the gap can be measured for free on every event:

```bash
aiw hooks install --target=claude-code   # wires Stop + UserPromptSubmit to `aiw heartbeat`
aiw heartbeat --session=<id>              # what the hooks call; also accepts hook JSON on stdin
```

Each beat measures the gap since the previous one and decides:

- gap < warn (default 4 min): active session, nothing to do;
- warn ≤ gap < TTL: the cache is still warm (this request just read it at cache price) — a compact checkpoint is saved now, so an idle past the TTL resumes cheap;
- gap ≥ TTL: the cache expired and this request paid the rebuild — a compact checkpoint is saved so the _next_ gap hurts an order of magnitude less.

No timers and no keep-alive pings: the decision always happens on the next beat, which costs nothing locally. The guarantee is that a session never pays the full-price prefix rebuild twice in a row on the same context. Thresholds are configurable (`--warn=seconds --ttl=seconds`), state lives in `.aiw/heartbeats.yml` (capped to the 50 most recently active sessions), and every action writes an inspectable checkpoint under `.aiw/checkpoints/` (enriched with compact active-workflow recovery pointers and digest paths, capped to the 3 newest checkpoints per session). Hook installers are project-scoped, merge without touching foreign hook entries, and are idempotent; Codex (`notify`) and Gemini (`hooks.json`) adapters follow the same command.

## Harness support matrix

AI Workflow's core — the SDD workflow, quality and cost gates, token ledger, cost attribution, task-lifecycle usage, and routing — is harness-agnostic and behaves identically everywhere. What varies per harness is the edge: measured log import and live beats. The matrix declares exactly what is and is not available, because silent degradation is worse than an explicit limitation.

| Capability                                     | Pi                                                               | Claude Code                          | Codex                                | Gemini                              | Cursor                     | Copilot CLI                |
| ---------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------ | ------------------------------------ | ----------------------------------- | -------------------------- | -------------------------- |
| Neutral core (gates, ledger, reports, routing) | ✅                                                               | ✅                                   | ✅                                   | ✅                                  | ✅                         | ✅                         |
| Manual usage recording (`aiw usage record`)    | ✅                                                               | ✅                                   | ✅                                   | ✅                                  | ✅                         | ✅                         |
| Measured log import                            | ✅ all four tiers + provider per message, project-scoped         | ✅ all four tiers + model            | ✅ four tiers, project-scoped by cwd | ✅ three tiers, no project scoping  | ⚠️ local database, fragile | ❌ estimate is the ceiling |
| Live beats (heartbeat)                         | ✅✅ extensions run in-process (event handlers, commands, tools) | ✅ hooks (Stop, UserPromptSubmit, …) | ⚠️ `notify` per turn                 | ✅ hooks (Pre/PostInvocation, Stop) | ⚠️ limited                 | ❌                         |
| Multi-provider sessions                        | ✅ provider recorded per message                                 | —                                    | —                                    | —                                   | —                          | —                          |

**Recommendation: use [Pi](https://pi.dev) for the best experience.** It is the only harness where every capability is native: per-message usage with all four billing tiers _and_ the provider, sessions grouped by project, compaction recorded with token counts, and an in-process extension API rich enough that AI Workflow can eventually run inside the harness itself. Claude Code is the strongest alternative; Codex and Gemini cover measurement fully with partial beat granularity. Where a capability is missing, AI Workflow degrades honestly: manual recording with `estimated` labels, and explicit errors instead of silent gaps.

Notes:

- Codex beats fire per turn (`notify`), not per event — enough for gap detection, coarser than Claude Code or Pi.
- Gemini transcripts do not record a working directory, so their imports cover all sessions on the machine.
- Cursor and Copilot do not expose per-request usage to the user; for them the estimate stays the ceiling, and every number derived from their sessions carries the `estimated` label.

## Cost per verified requirement

`aiw usage cost` joins the usage sidecar with the traceability graph to produce the outcome-denominated cost metric — tokens per verified requirement, where verified means the graph links the requirement to evidence:

```bash
aiw usage record --command=session.verification --requirement=REQ-004 --fresh-input=9000 --output=2100
aiw trace          # builds .aiw/generated/artifacts/traceability.yml
aiw usage cost
```

Attributed and unattributed tokens are reported side by side so the ratio cannot be gamed by leaving expensive work unattributed, and the denominator counts only requirements with linked evidence — the same discipline as cost-per-merged-PR metrics, on AI Workflow's unit of value.

## Task-lifecycle token usage

`aiw usage tasks` measures the full life of one task — from `aiw task start` to the merged PR — in tokens, not dollars. Tokens are the model-invariant metric: routing part of a task to a frontier model and part to an entry-level model changes the price per token but not the input/output consumption, so lifecycle token totals stay comparable across model routing changes and harness migrations.

```bash
aiw usage record --workflow=TEAM-123 --command=session.plan --model=sonnet \
  --requirement=REQ-001 --cache-read=6000 --fresh-input=3000 --output=800
aiw usage tasks --workflow=TEAM-123   # or omit --workflow to use the active SDD task
```

All input tiers count as input tokens processed (cached reads still consume tokens; they just bill less), with the tier split and `cache_hit_rate` kept visible for cache-behavior analysis. The report shows totals, per-stage breakdown with the models each stage used, requirements touched, and harness attribution.
