# Adaptive Workflow & Structural Context Benchmark (`v1.5.0`)

> **Reproducibility**: All deterministic measurements in this report are generated directly against the built CLI (`dist/cli.js`) via `node scripts/adaptive-bench-v2.mjs --json` (regression-guarded by `node --test scripts/adaptive-bench-v2.node-test.mjs`). The live gray-zone decision probe was executed via `node scripts/adaptive-bench-v2.mjs --live-decision --json` against local Ollama `clef-flash:latest`.

## Setup

- **Conditions compared (3)**:
  - **Baseline (`no AIW`)**: no workflow checkpoints, no risk/scope gates, no structural Repo Map, no stage digests.
  - **AIW `adaptive` (`v1.5.0`)**: starts lightweight (`implementation`, `verification`), runs zero-Ollama structural Repo Map (`aiw map`), evaluates real scope/risk evidence via `aiw scope check` with human-in-the-loop escalation (`accept` / `keep`), uses `--compact` CLI output, and auto-injects upstream stage digests into scaffolds and subagent briefs.
  - **AIW `full` (verbose)**: full 10-stage SDD workflow upfront with verbose CLI output and full upstream artifact re-reads.
- **Scenarios (4)**:
  - **S1 — Ambiguous Multi-Module Feature**: 7 source files across 4 modules (`src/core`, `src/auth`, `src/api`, `src/billing`).
  - **S2 — Forced Compaction Recovery**: simulated mid-implementation context reset after `specification` and `plan` approval.
  - **S3 — Seeded Bugs & Security Defects**: 4 defects (auth/security mutation, untested shared core regression with cross-module blast radius, repeated post-edit test failures, and incomplete specification gate violation).
  - **S4 — Localized Negative Control**: 1-file formatting fix with covering unit test (`src/billing/format.ts`).

## 1. Summary Results Across Conditions

| Scenario                                 | Metric                                           | Baseline (no AIW) |                            AIW `adaptive` (`v1.5.0`) | AIW `full` (verbose) |
| ---------------------------------------- | ------------------------------------------------ | ----------------: | ---------------------------------------------------: | -------------------: |
| **S1 · Multi-Module (7 files / 4 mods)** | Initial active stages                            |                 0 |               **2** (escalates to **6** on evidence) |      10 (+8 upfront) |
| **S1 · Multi-Module**                    | CLI check cycle tokens (`status`+`next`+`scope`) |                 — |                    **176** (`--compact`, **-58.0%**) |        419 (verbose) |
| **S1 · Multi-Module**                    | Structural Repo Map refresh (zero-Ollama)        |                 — |              **82.3 ms** (10f) / **123.0 ms** (161f) |                    — |
| **S2 · Forced Compaction Recovery**      | State continuity after context reset             |                0% |                                             **100%** |                 100% |
| **S2 · Forced Compaction Recovery**      | Recovery context tokens                          |             1,235 | **392** (**-56.0%** vs full, **-68.3%** vs baseline) |                  891 |
| **S3 · Seeded Bugs & Security Defects**  | Structural/security/gate defects caught          |        0 / 4 (0%) |                                     **4 / 4 (100%)** |         4 / 4 (100%) |
| **S4 · Localized 1-File Control**        | Active stages & escalation                       |                 0 |       **2 stages** (`green` / `stay`, `review=none`) |   10 (**8 avoided**) |
| **S4 · Localized 1-File Control**        | Compact CLI overhead (`status`+`next`+`scope`)   |                 0 |                                  **140 est. tokens** |                    — |

## 2. Live Local Decision Model Probe (Gray Zone)

- **Scenario**: 3 tested non-critical files across 2 modules (`src/catalog/item.ts`, `src/catalog/filter.ts`, `src/orders/cart.ts`), hitting the deterministic gray zone (`3–4` files / `2` modules).
- **Model**: local Ollama `clef-flash:latest` (`/v1/systemone`).
- **Outcome**: `evaluator: "decision-model"`, `zone: "gray"`, `action: "stay"` (avoided false-positive escalation at 0 cloud LLM tokens).
- **Measured CLI Latency**:
  - Cold model load (first call, loading 12 GB weights into RAM): **27.7 s**
  - Warm inference (model resident in RAM): **215.6 ms** end-to-end CLI runtime.
- **Fallback Cascade**: when Ollama is offline or disabled, `aiw scope check` degrades cleanly to the bundled read-only `scope-assessor` (`modelTier: fast`) subagent directive, and with `--no-subagent` degrades directly to human confirmation with deterministic evidence (`blastRadius` + risk categories + footprint).

## 3. Empirical Takeaways & Defect Caught During Benchmarking

1. **Adaptive matches `full` defect detection (`4/4`) without upfront tax on localized work**: on S4 (1-file fix), `adaptive` stays at 2 stages (`140` tokens total overhead) instead of imposing 10 stages upfront, while on S1/S3 it automatically pauses and escalates with `adversarial` review and `blastRadius` evidence when real complexity or security risk appears.
2. **Compaction recovery is the single clearest token win**: combining `--compact` output, fingerprint-verified upstream stage digests, and focused `aiw map --focus=...` cuts post-compaction recovery tokens by **56.0% vs verbose `full`** and **68.3% vs Baseline** while maintaining **100% workflow & requirement continuity**.
3. **Real bug surfaced and fixed by Benchmark v2**: running S3 initially flagged `repeatedTestFailureEscalation: false` because `computeSuggestedStages` in `src/sdd/adaptive-scope.ts` did not receive the `repeatedTestFailures` signal during `post-edit` on 1-file diffs. Fixing this ensures repeated verification loops (`--test-failures=2`) immediately propose `plan` + `review` with `requiresPlanRevision: true`.
