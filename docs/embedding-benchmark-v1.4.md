# Empirical Benchmark Report: AI Workflow & Local Embedding Models (`v1.4.0`)

> **Measurement standard**: Every token count in this report is **`measured`** directly from harness JSON streams (`opencode --format json`, `agy --output-format stream-json`, `codex exec --json`) and Ollama `/api/embed` (`prompt_eval_count`). All 37 runs executed in isolated ephemeral `git worktree` environments pinned to commit `85e1b9a` (`@multileaf/ai-workflow@1.4.0`, 460 files / 1,012 tests), evaluated deterministically against hidden **holdout acceptance tests**, `tsc --noEmit`, `eslint .`, `vitest run src`, and `src/architecture.test.ts`.

## Setup

- **Models evaluated (3)**: `GLM 5.4` (`opencode`), `Claude Sonnet 5.5` (`agy`), `GPT 6 Luna` (`codex`)
- **Embedding model**: `embeddinggemma-2:latest` (Ollama local, 768 dims, schema v2 Base64 Float32)
- **Conditions (3 + MCP bonus)**:
  - **A · Baseline (`no AIW`)**: clean repository stripped of `.aiw/`, target rules/skills/agents, and root context files.
  - **B · `AIW without embeddings` (BM25)**: `aiw setup --yes --no-mcp --no-hooks` with `semantic.enabled: false`.
  - **C · `AIW with embeddings` (Hybrid RRF)**: same as B plus pre-built schema-v2 `embeddinggemma-2:latest` index.
  - **D · `AIW + embeddings + MCP` (bonus on T1)**: same as C with MCP installed.
- **Tasks (4 archetypes)**:
  - **T1**: Conceptual cross-module feature without file paths in prompt (`telemetry summary --since-last-failure`).
  - **T2**: Scoped feature respecting architecture boundaries (`semantic query --min-score`).
  - **T3**: Cross-cutting workflow output format (`next --format=compact`).
  - **T4**: Localized 1-file negative control (`computeDigestSavings` `compressionRatio`).

## 1. Overall Results by Condition

| Condition                            | Runs |   Avg Quality | Holdout Pass | Avg Total Tok (Δ vs A) | Fresh Input | Cache Read | Cache Hit | Output+Think | Turns |   Tools (SemQ) | Noise Ratio |   Time (s) |
| ------------------------------------ | ---: | ------------: | -----------: | ---------------------: | ----------: | ---------: | --------: | -----------: | ----: | -------------: | ----------: | ---------: |
| A · Baseline (no AIW)                |   12 |      98.8/100 |       100.0% |     **810,441** (base) |  **52,218** |    747,148 |     88.8% |       11,075 |  12.3 |     27.0 (0.4) |       62.5% | **155.5s** |
| B · AIW without embeddings (BM25)    |   12 |      94.2/100 |        91.7% |        822,429 (+1.5%) |      55,410 |    756,499 | **89.9%** |   **10,521** |  12.4 | **26.2** (0.4) |       60.9% |     164.0s |
| C · AIW with embeddings (Hybrid RRF) |   12 | **100.0/100** |   **100.0%** |   1,410,072 (+74.0%)\* |      67,917 |  1,328,118 |     89.7% |       14,037 |  14.9 | 34.8 (**0.6**) |   **57.0%** |     188.4s |

> \* The global Condition C token average (+74.0%) is skewed by a single 420s timeout retry loop (`T2__C__gpt-6-luna`: 4.06M tokens after hitting `exit=127` on bare `aiw task status`) and extra doc/changelog turns taken by `GLM 5.4` under global `documentation-policy`. On `Claude Sonnet 5.5` (12/12 clean runs), total tokens were **+5.1%** in B and **+10.3%** in C (**+4.9%** / **+5.7%** fresh input).

## 2. Live Embedding Micro-Benchmark (`embeddinggemma-2:latest`)

- **Full repo index build (`460` files, `2,744` chunks)**: **814,578 measured Ollama tokens**, **84.7s**, **13.9 MB** on disk. Approximately **42%** of indexed files were non-code files (`resources: 71`, `docs: 46`, `registry: 16`, `tests: 38`).
- **Controlled retrieval (`aiw semantic bench --live --json`)**:
  - `full-read`: `Hit@1 = 12.5%`, `MRR = 0.125`, `5,552` est. agent context tokens.
  - `lexical-bm25`: `Hit@1 = 87.5%`, `MRR = 0.938`, `0` embedding tokens, `0.20ms` avg query, `-85.6%` context tokens.
  - **`hybrid-rrf` (`embeddinggemma-2`)**: **`Hit@1 = 100.0%`**, **`MRR = 1.000`**, `781` index + `78` query measured tokens, `11.1ms` avg (`20.1ms` p95), `87.5%` incremental re-index chunk reuse.

## 3. Breakdown by Model × Condition

| Model (Harness)               | Cond | Runs | Avg Quality | Holdout Pass | Avg Total Tok (Δ vs A) | Fresh Input | Out+Think |   Turns |   Tools (SemQ) |   Time (s) |
| ----------------------------- | :--: | ---: | ----------: | -----------: | ---------------------: | ----------: | --------: | ------: | -------------: | ---------: |
| **Claude Sonnet 5.5** (`agy`) |  A   |    4 |       100.0 |         100% |     **244,543** (base) |      32,077 |     4,463 |     9.8 |      9.5 (0.5) |  **54.5s** |
| **Claude Sonnet 5.5** (`agy`) |  B   |    4 |       100.0 |         100% |        256,943 (+5.1%) |      33,646 |     4,617 | **8.8** |  **8.5** (0.5) |      57.2s |
| **Claude Sonnet 5.5** (`agy`) |  C   |    4 |       100.0 |         100% |       269,838 (+10.3%) |      33,904 |     4,477 |     9.3 |  9.0 (**1.0**) |      57.3s |
| **GPT 6 Luna** (`codex`)      |  A   |    4 |       100.0 |         100% |     **529,440** (base) |      34,047 |     2,849 |       1 |     14.8 (0.8) |      91.5s |
| **GPT 6 Luna** (`codex`)      |  B   |    4 |       100.0 |         100% |        550,490 (+4.0%) |      42,686 |     3,164 |       1 | **13.0** (0.3) |  **91.3s** |
| **GPT 6 Luna** (`codex`)      |  C   |    4 |       100.0 |         100% |   1,309,615 (+147.4%)† |      66,665 |     5,350 |       1 |     23.8 (0.8) |    165.7s† |
| **GLM 5.4** (`opencode`)      |  A   |    4 |        96.3 |         100% |   **1,657,339** (base) |      90,528 |    25,915 |    26.0 |     56.8 (0.0) | **320.4s** |
| **GLM 5.4** (`opencode`)      |  B   |    4 |        82.5 |          75% |      1,659,855 (+0.2%) |      89,897 |    23,782 |    27.5 |     57.0 (0.5) |     343.5s |
| **GLM 5.4** (`opencode`)      |  C   |    4 |   **100.0** |     **100%** |     2,650,763 (+59.9%) |     103,183 |    32,284 |    34.5 |     71.8 (0.0) |     342.3s |

> † Excluding the single `T2__C__gpt-6-luna` timeout outlier, GPT 6 Luna Condition C averaged **391,526 tokens (-2.4% vs A)** across T1, T3, and T4.

### CLI-First (`C`) vs MCP Installed (`D`) on `T1` (`Claude Sonnet 5.5`)

- `T1__C` (CLI-first): `278,977` total tokens (`34,323` fresh input, `9` turns, `11` tools, `1` semantic query), `100/100`.
- `T1__D` (MCP installed): `220,098` total tokens (`36,399` fresh input — **+2,076 more fresh input tokens** despite 1 fewer turn, `0` semantic queries), `100/100`.

## 4. Key Takeaways & Backlog Actions (`v1.4.1`)

1. **Embeddings deliver real savings only when invoked on multi-module/conceptual search**: when agents called `semantic query`, `T2` (`Claude Sonnet 5.5`) dropped **-25.2% tokens** and **-59% files read** (`27 → 11`), `T3` (`GPT 6 Luna`) dropped **-15.5% tokens**, and `T1` (`Claude Sonnet 5.5`) cut files read from **77 → 10 (-87%)**. However, spontaneous CLI adoption was low (5/12 runs), so embeddings are not yet a net win by default on medium-sized repos (<250 code files).
2. **Proportionality matters**: for small, well-specified 1-session tasks (`T4`), frontier models achieve `100/100` directly without SDD ceremony; AIW's standing overhead is justified for ambiguous, multi-session, high-risk, or team-governed work.
3. **Concrete fixes tracked in [Release Backlog — `v1.4.1`](release-backlog.md)**:
   - `V141-001`: Exclude non-code directories (`docs/`, `resources/`, `registry/`, `CHANGELOG.md`) from `semantic index` by default.
   - `V141-002`: Replace bare `aiw` invocations in generated `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` with `npx`-safe commands.
   - `V141-003`: Scope `documentation-policy` via `globs` to avoid unprompted doc/changelog churn on code-only tasks.
   - `V141-004`: Position embeddings as an advanced opt-in for large/opaque repositories (>300–500 code files).
