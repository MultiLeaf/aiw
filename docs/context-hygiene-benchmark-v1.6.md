# Context Hygiene & Skill Router Benchmark Report (`v1.6.0`)

Reproducible empirical benchmark comparing AI Workflow **`v1.5.0`** defaults (`--all-skills` harness materialization, raw verification logs, unbounded review) against **`v1.6.0`** (**Progressive Skill Router**, **`aiw context audit`**, **Deterministic Output Trimming**, **Bounded Adversarial Review Loop**, and **`aiw skills test`**).

- **Harness:** `scripts/context-hygiene-bench-v3.mjs` (enforced in `npm run release:gate-test` via `scripts/context-hygiene-bench-v3.node-test.mjs`).
- **Methodology:** All token metrics are deterministic estimates (`Math.ceil(chars / 4)`) produced from real CLI invocations against isolated temporary repositories; file counts, failure counts, exit codes, and cache-stability checks are measured directly.

## Executive Summary

| Benchmark Scenario                                                      | `v1.5.0` Baseline                                    | `v1.6.0` Result                                                                          | Impact                                                                                                        |
| ----------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **B1. Startup Static Context Tax** (`claude`, `recommend --select=all`) | `1,207` est. tok/turn (`19` skills, `776` skill tok) | **`607` est. tok/turn** (`4` core skills, `176` skill tok)                               | **-77.3%** skill index (**-49.7%** total startup; **-15,000 tok** / 25 turns)                                 |
| **B2a. Failing Multi-Suite Vitest Output** (`149` lines, `2` failures)  | `1,985` est. tok (raw)                               | **`107` est. tok** (trimmed + `.aiw/logs/` raw copy)                                     | **-94.6%** log tokens, `2/2` exact `file:line` failures kept                                                  |
| **B2b. Failing ESLint Output** (`84` lines, `40` warnings + `1` error)  | `812` est. tok (raw)                                 | **`61` est. tok** (trimmed + `.aiw/logs/` raw copy)                                      | **-92.5%** log tokens, `1/1` exact error + rule ID kept                                                       |
| **B3. Bounded Adversarial Review Loop**                                 | Unbounded / shared chat context                      | Clean-context distinct reviewer (`codex`), mechanical short-circuit, circuit breakers    | **0** reviewer calls on broken build, **0** chat leakage, deterministic human escalation at `maxIterations=2` |
| **B4. Skill Regression Harness** (`aiw skills test`)                    | No automated skill trigger/budget gate               | `23/23` skills pass, `20/20` triggers (`P=1.00`, `R=1.00`), `-81%` catalog index savings | Enforced in `npm run check` & `aiw ci init`                                                                   |

---

## B1. Startup Static Context Tax (`v1.5.0 --all-skills` vs `v1.6.0 Progressive`)

Two identical TypeScript/Vitest/ESLint repositories were synced for `claude` with `recommend --select=all` and audited with `aiw context audit --json`:

| Metric                             | `v1.5.0` (`--all-skills`)         | `v1.6.0` (Progressive Default)                                | Delta                          |
| ---------------------------------- | --------------------------------- | ------------------------------------------------------------- | ------------------------------ |
| Harness-indexed skills             | `19`                              | **`4`** (`ai-init`, `ticket`, `bugfix-diagnosis`, `research`) | `-15` skills off startup index |
| Standing skill index tokens / turn | `776` est. tok                    | **`176` est. tok**                                            | **-600 tok/turn (-77.3%)**     |
| Total fixed startup tax / turn     | `1,207` est. tok                  | **`607` est. tok**                                            | **-600 tok/turn (-49.7%)**     |
| Projected 25-turn standing tax     | `30,175` est. tok                 | **`15,175` est. tok**                                         | **-15,000 est. tok saved**     |
| Prompt-cache stability             | `stable`                          | **`stable`** (byte-identical across reruns)                   | Zero volatile prefix drift     |
| Context-rot audit findings         | `1` (`unscoped_on_demand_skills`) | **`0` (`PASS`)**                                              | Clean startup surface          |

Specialist stage skills remain immediately available in `.aiw/resources/skills/` and load on demand via `aiw skills load <name>` (or `aiw_load_skill` over MCP), surfaced automatically by `aiw next --compact`.

## B2. Deterministic Output Trimming (`aiw verify --cmd`)

Simulated multi-suite failing checks executed through `aiw verify --cmd=... --json`:

- **Vitest (`140` passing suites + `2` failures, `149` raw lines):**
  - Raw: `1,985` est. tokens → Trimmed: **`107` est. tokens** (**-94.6%**).
  - Preserved exact failing test titles, `file:line:col` locations (`src/auth/token.test.ts:42:18`, `src/billing/tax.test.ts:19:14`), and assertion diffs while persisting the unmodified raw output at `.aiw/logs/verify-vitest.log`.
- **ESLint (`40` warnings + `1` error, `84` raw lines):**
  - Raw: `812` est. tokens → Trimmed: **`61` est. tokens** (**-92.5%**).
  - Preserved exact error location (`/repo/src/auth/login.ts:18:7`) and rule ID (`@typescript-eslint/no-unused-vars`) while persisting the unmodified raw output at `.aiw/logs/verify-eslint.log`.

## B3. Bounded Adversarial Review Loop & Circuit Breakers (`aiw orchestrate --review-loop`)

Verified three deterministic orchestration scenarios against the compiled `dist/orchestration.js`:

1. **Mechanical Short-Circuit & Clean Context Isolation:** Mechanical pre-filter failed on attempt 1 and short-circuited directly back to the implementer (`0` reviewer tokens spent). On attempt 2 (after mechanical gate passed), the clean-context reviewer (`codex`, distinct from implementer `claude`) ran once (`reviewerCalls=1`) with **zero implementer chat leakage** (`leakedImplReasoning=false`) and returned `PASS`.
2. **Bounded Human Escalation:** When a security `blocker` persisted across `maxIterations=2`, the loop halted deterministically (`status=blocked`, `circuitBreaker=review_iterations_exhausted`, `escalatedToHuman=true`) directing the human to `aiw approve review` / `aiw ui`.
3. **Repetitive-Failure Circuit Breaker:** Three identical consecutive `tsc` mechanical failures tripped `circuitBreaker=repetitive_failure_loop` with **`0` reviewer calls** spent.

## B4. Skill Evaluation & Regression Harness (`aiw skills test`)

Running `aiw skills test --json` against the bundled catalog verified:

- **Skills checked:** `23/23` passed (frontmatter validity, concise index budget, body `limits.maxTokens`, 7-target adapter compilation parity with zero raw YAML leaks, and runtime `read-only` / `scope.paths` permission contracts).
- **Trigger regression suite:** `20/20` passed (**Precision = `1.00`**, **Recall = `1.00`**).
- **Catalog startup index savings:** **`-81%`** (`4` core vs `23` total skills).

## Reproducing Locally

```bash
npm run build
node scripts/context-hygiene-bench-v3.mjs
node --test scripts/context-hygiene-bench-v3.node-test.mjs
```
