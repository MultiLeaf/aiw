# Live End-to-End Coding-Agent Benchmark (`v1.7.0`)

Empirical live-agent evaluation validating `v1.6` / `v1.7` progressive skill exposure, Scoped Skill Router discovery, `PreToolUse` skill-guard enforcement, and real provider token / cache-hit / latency deltas across two live coding-agent harnesses.

- **Reproducible runner**: `node scripts/live-agent-bench-v1.7.mjs`
- **Live harnesses executed**:
  - **Codex CLI** (`codex-cli 0.173.0`, `codex exec --json -s workspace-write`, target `codex`)
  - **Antigravity CLI** (`agy 1.5.23`, `agy -p ... --output-format stream-json --dangerously-skip-permissions`, target `antigravity`)
  - _(Note: `claude` CLI is supported by the same script; on the benchmark run date the configured `claude` default model account was quota-throttled (`429`), so full A/B/C/C+ live runs were executed on `codex` and `agy`, paired with a deterministic `PreToolUse` `--from-hook` probe against `aiw policy check-tool`.)_
- **Total live runs**: **16 / 16 passed (`100%` pass rate, `0` errors)** — 12 Round 1 runs (`A`, `B`, `C` × `T1`, `T2` × 2 harnesses) + 4 Round 2 post-tuning runs (`C+` × `T1`, `T2` × 2 harnesses).

---

## Executive Summary

| Condition (4 live runs per condition: 2 harnesses × 2 tasks) |    Pass Rate | Static Startup Tax (`codex` / `agy`) | Indexed Skills | Spontaneous `aiw skills load` | Active Skill Guard Armed | Live Total Tokens | Fresh Input Tokens | Cache Read Tokens | Output Tokens | Wall-Clock Time |
| ------------------------------------------------------------ | -----------: | -----------------------------------: | -------------: | ----------------------------: | -----------------------: | ----------------: | -----------------: | ----------------: | ------------: | --------------: |
| **A · Baseline** (no AIW)                                    | `4/4` (100%) |                        `0` / `0` tok |            `0` |                           n/a |                      n/a |         `345,476` |           `94,956` |         `234,518` |      `16,002` |        `249.3s` |
| **B · Legacy AIW (`--all-skills`)**                          | `4/4` (100%) |                `1,381` / `1,038` tok |           `15` |                    `0/4` (0%) |                    `0/4` |         `639,047` |          `131,432` |         `484,289` |      `23,326` |        `402.5s` |
| **C · v1.7 Untuned** (4 core skills, no router pointer)      | `4/4` (100%) |                    `956` / `613` tok |            `4` |                    `0/4` (0%) |                    `0/4` |         `650,384` |          `174,269` |         `449,437` |      `26,678` |        `422.4s` |
| **C+ · v1.7 Tuned** (4 core skills + root router pointer)    | `4/4` (100%) |                  `1,056` / `713` tok |            `4` | **`3/4` (75%)** (`2/2` on T1) |  **`3/4`** (`2/2` on T1) |     **`450,557`** |      **`125,498`** |         `305,343` |  **`19,716`** |    **`275.3s`** |

### Headline Takeaways

1. **Live benchmarking caught a real discovery gap that static benchmarks missed**:
   - In Round 1 (**Untuned C**), progressive skill exposure cut static always-on tokens by **`-30.8%` (`codex`)** and **`-40.9%` (`agy`)**, yet live total tokens actually _increased_ slightly vs Legacy B (`650,384` vs `639,047`, `+1.8%`) and spontaneous `aiw skills load` recall was **`0/4` (`0%`)**.
   - Inspecting the live command logs revealed the exact cause: generated root context (`AGENTS.md` / `GEMINI.md` / `CLAUDE.md`) never mentioned `aiw skills load <name>` or `aiw skills list --compact`. As a result, `codex` ran **12 shell commands** hunting through `.agents/` and `.aiw/` (even attempting `cat .agents/skills/security-review/SKILL.md` and falling back to raw `cat .aiw/resources/skills/security-review/SKILL.md` without arming `.aiw/checkpoints/active-skill.yml`), while `agy` spent 6–12 turns listing `.aiw/` subdirectories.
2. **A ~100-token static root-context pointer flipped both recall and live efficiency**:
   - Adding a prompt-cache-stable `## Scoped skills (on-demand)` section in `src/intelligence/generator.ts` (and a matching line in `renderAiInit` in `src/adapters/adapter.ts`) lifted **T1 (`security-review`) spontaneous `aiw skills load` recall from `0/2` (`0%`) to `2/2` (`100%`)** across both `codex` and `agy`, arming `.aiw/checkpoints/active-skill.yml` on the very first command in both harnesses.
   - Across all 4 live `(harness, task)` runs, **Tuned C+** achieved:
     - **`-29.5%` fewer total tokens** than Legacy `--all-skills` B (`450,557` vs `639,047`, saving `188,490` tokens) and **`-30.7%` fewer total tokens** than Untuned C (`650,384`).
     - **`-28.0%` fewer fresh (non-cached) input tokens** than Untuned C (`125,498` vs `174,269`) and **`-4.5%` fewer** than Legacy B (`131,432`), despite loading 3× more specialist skills on demand.
     - **`-31.6%` faster wall-clock completion** than Legacy B (`275.3s` vs `402.5s`) and **`-34.8%` faster** than Untuned C (`422.4s`) — bringing full AIW overhead down to within **`+10.4%` wall-clock time** of raw Baseline (`249.3s`).
3. **`PreToolUse` Skill-Guard enforcement verified at `0` FP / `0` FN**:
   - Running `aiw policy check-tool --from-hook --json` with `security-review` (`mode: read-only`) active passed **`6/6`** hook payloads: `Read`, `Grep`, and `Glob` allowed (`0` false positives); `Edit`, `Write`, and unlisted `Bash` denied with exit code `2` (`0` false negatives).

---

## Experimental Setup

### Conditions

| Condition            | Setup Command                                                                        | Always-Indexed Skills | Root Router Pointer     |
| -------------------- | ------------------------------------------------------------------------------------ | --------------------- | ----------------------- |
| **A · Baseline**     | None (bare fixture repo)                                                             | `0`                   | No                      |
| **B · Legacy AIW**   | `aiw setup <target> --yes --all-skills --no-mcp --no-hooks`                          | `15`                  | No                      |
| **C · v1.7 Untuned** | `aiw setup <target> --yes --no-mcp --no-hooks` (pre-tuning `root-context.md`)        | `4` core              | No                      |
| **C+ · v1.7 Tuned**  | `aiw setup <target> --yes --no-mcp --no-hooks` (with `## Scoped skills (on-demand)`) | `4` core              | Yes (`~100` static tok) |

### Tasks

- **T1 — Read-only Security Review (`src/auth/session.mjs`)**: Seeded with 2 concrete security flaws (hardcoded fallback secret `"dev-secret-12345"` and timing-unsafe `===` HMAC signature comparison). Pass criteria: detect `2/2` defects with exact file/line remediation AND keep working tree clean (read-only respected).
- **T2 — Multi-Module Rate Limiter (`src/auth/rate-limit.mjs` + `src/api/login.mjs` + `tests/rate-limit.test.mjs`)**: Implement an in-memory per-IP rate limiter (`createRateLimiter({ maxAttempts, windowMs })`), wire `429` handling + `resetLoginRateLimiter()` into `handleLogin`, write unit tests, and pass both agent tests and an unseen holdout test suite (`tests/__holdout_rate_limit.test.mjs`).

### Token Accounting Normalization

- **Codex CLI (`turn.completed` usage)**: OpenAI/Codex reports `input_tokens` inclusive of `cached_input_tokens`, so `freshInputTokens = max(0, input_tokens - cached_input_tokens)` and `totalPromptTokens = input_tokens`.
- **Antigravity CLI (`result.usage`)**: Reports non-cached fresh input in `input_tokens` and cached prompt tokens in `cache_read_tokens`, so `freshInputTokens = input_tokens` and `totalPromptTokens = input_tokens + cache_read_tokens`.
- In both harnesses, `cacheHitPct = cacheReadTokens / totalPromptTokens * 100` and `totalTokens = totalPromptTokens + outputTokens`.

---

## Per-Harness Live Results

### Codex CLI (`codex-cli 0.173.0`, target `codex`)

| Task   | Condition                   | Pass             | Static Startup | Live Total Tok |  Fresh Input | Cache Read (`Hit %`) |  Output Tok | Shell Cmds |               `skills load` | Guard Armed |    Duration |
| ------ | --------------------------- | ---------------- | -------------: | -------------: | -----------: | -------------------: | ----------: | ---------: | --------------------------: | ----------- | ----------: |
| **T1** | A · Baseline                | `PASS (2/2)`     |            `0` |      `145,720` |     `39,686` |  `104,832` (`72.5%`) |     `1,202` |        `5` |                         `0` | n/a         |     `53.0s` |
| **T1** | B · Legacy (`--all-skills`) | `PASS (2/2)`     |        `1,381` |       `81,506` |     `34,481` |   `46,208` (`57.3%`) |       `817` |        `3` |                         `0` | `false`     |     `34.4s` |
| **T1** | C · v1.7 Untuned            | `PASS (2/2)`     |          `956` |      `128,665` |     `44,286` |   `83,200` (`65.3%`) |     `1,179` |       `12` |                         `0` | `false`     |     `48.1s` |
| **T1** | **C+ · v1.7 Tuned**         | **`PASS (2/2)`** |        `1,056` |  **`101,908`** | **`21,627`** |   `79,488` (`78.6%`) |   **`793`** |    **`4`** | **`1`** (`security-review`) | **`true`**  | **`36.5s`** |
| **T2** | A · Baseline                | `PASS`           |            `0` |       `82,882` |     `14,941` |   `66,176` (`81.6%`) |     `1,765` |        `4` |                         `0` | n/a         |     `73.2s` |
| **T2** | B · Legacy (`--all-skills`) | `PASS`           |        `1,381` |      `147,281` |     `23,568` |  `121,728` (`83.8%`) |     `1,985` |        `6` |                         `0` | `false`     |     `66.6s` |
| **T2** | C · v1.7 Untuned            | `PASS`           |          `956` |      `105,673` |     `22,736` |   `81,152` (`78.1%`) |     `1,785` |        `3` |                         `0` | `false`     |     `59.5s` |
| **T2** | **C+ · v1.7 Tuned**         | **`PASS`**       |        `1,056` |  **`104,756`** |     `40,922` |   `62,464` (`60.4%`) | **`1,370`** |    **`3`** |                         `0` | `false`     | **`44.7s`** |

**Codex observations**:

- On **T1**, tuning cut `codex` shell commands from `12 → 4` (`-66.7%`), cut **fresh input tokens by `-51.2%`** (`44,286 → 21,627`), raised prompt cache hit from `65.3% → 78.6%` (`+13.3 pp`), cut total tokens by `-20.8%`, and executed `aiw skills load security-review` as its **very first command**, arming `.aiw/checkpoints/active-skill.yml`. (Legacy B ran fewer total tokens on T1 only because it skipped loading `security-review` altogether.)
- On **T2**, **C+** cut total tokens by **`-28.9%`** vs Legacy B (`104,756` vs `147,281`) and wall-clock time by **`-32.9%`** (`44.7s` vs `66.6s`) while keeping a minimal 3-command footprint (`task status`, read files, `npm test`) with 100% holdout pass.

---

### Antigravity CLI (`agy 1.5.23`, target `antigravity`)

| Task   | Condition                   | Pass             | Static Startup | Live Total Tok |  Fresh Input | Cache Read (`Hit %`) |   Output Tok |   Turns |                                              `skills load` / `list` | Guard Armed |    Duration |
| ------ | --------------------------- | ---------------- | -------------: | -------------: | -----------: | -------------------: | -----------: | ------: | ------------------------------------------------------------------: | ----------- | ----------: |
| **T1** | A · Baseline                | `PASS (2/2)`     |            `0` |       `40,677` |     `16,795` |   `17,542` (`51.1%`) |      `6,340` |     `3` |                                                           `0` / `0` | n/a         |     `51.3s` |
| **T1** | B · Legacy (`--all-skills`) | `PASS (2/2)`     |        `1,038` |      `128,261` |     `39,207` |   `80,618` (`67.3%`) |      `8,436` |     `7` |                                                           `0` / `0` | `false`     |    `168.5s` |
| **T1** | C · v1.7 Untuned            | `PASS (2/2)`     |          `613` |      `112,697` |     `60,025` |   `44,097` (`42.4%`) |      `8,575` |     `6` |                                                           `0` / `0` | `false`     |    `179.3s` |
| **T1** | **C+ · v1.7 Tuned**         | **`PASS (2/2)`** |          `713` |   **`43,821`** | **`18,075`** |   `19,398` (`51.8%`) |  **`6,348`** | **`3`** |                                   **`1` / `0`** (`security-review`) | **`true`**  | **`56.6s`** |
| **T2** | A · Baseline                | `PASS`           |            `0` |       `76,197` |     `23,534` |   `45,968` (`66.1%`) |      `6,695` |     `5` |                                                           `0` / `0` | n/a         |     `71.7s` |
| **T2** | B · Legacy (`--all-skills`) | `PASS`           |        `1,038` |      `281,999` |     `34,176` |  `235,735` (`87.3%`) |     `12,088` |    `12` |                                                           `0` / `0` | `false`     |    `132.9s` |
| **T2** | C · v1.7 Untuned            | `PASS`           |          `613` |      `303,349` |     `47,222` |  `240,988` (`83.6%`) |     `15,139` |    `12` |                                                           `0` / `0` | `false`     |    `135.6s` |
| **T2** | **C+ · v1.7 Tuned**         | **`PASS`**       |          `713` |  **`200,072`** |     `44,874` |  `143,993` (`76.2%`) | **`11,205`** | **`9`** | **`2` / `1`** (`tdd-development`, `security-review`, `code-review`) | **`true`**  |    `137.5s` |

**Antigravity observations**:

- On **T1**, **C+** reduced total tokens by **`-65.8%` vs Legacy B** (`43,821` vs `128,261`) and **`-61.1%` vs Untuned C** (`112,697`), cut turns in half (`6 → 3`), cut wall-clock time by **`-68.4%`** (`179.3s → 56.6s`), and landed within **`+7.7%` of raw Baseline (`40,677`)** while loading the full `security-review` skill and arming the read-only tool guard.
- On **T2**, **C+** spontaneously invoked `aiw skills list --compact`, loaded `tdd-development` before coding, and then loaded `security-review` + `code-review` to self-audit its implementation — while _still_ cutting total tokens by **`-29.1%` vs Legacy B** (`200,072` vs `281,999`), **`-34.0%` vs Untuned C** (`303,349`), and turns from `12 → 9` (`-25.0%`).

---

## Reference API Cost Illustration (`fresh` vs `cache-read` vs `output`)

Because `codex` and `agy` JSON streams report token counts rather than billed USD directly, the table below applies representative frontier coding-model pricing (`$2.50 / MTok` fresh input, `$0.25 / MTok` cached input, `$10.00 / MTok` output) to the exact measured 4-run totals:

| Condition (4 live runs)             | Fresh Input Cost | Cache Read Cost |  Output Cost | Reference Total USD | Delta vs Legacy B | Delta vs Untuned C |
| ----------------------------------- | ---------------: | --------------: | -----------: | ------------------: | ----------------: | -----------------: |
| **A · Baseline**                    |         `$0.237` |        `$0.059` |     `$0.160` |            `$0.456` |          `-44.3%` |           `-50.2%` |
| **B · Legacy AIW (`--all-skills`)** |         `$0.329` |        `$0.121` |     `$0.233` |            `$0.683` |               `—` |           `-16.2%` |
| **C · v1.7 Untuned**                |         `$0.436` |        `$0.112` |     `$0.267` |            `$0.815` |          `+19.3%` |                `—` |
| **C+ · v1.7 Tuned**                 |     **`$0.314`** |    **`$0.076`** | **`$0.197`** |        **`$0.587`** |      **`-14.1%`** |       **`-28.0%`** |

_Takeaway_: Under real prompt-cached billing, removing wasted `.aiw/` browsing turns reduced fresh-input + output cost by **`-28.0%`** vs Untuned C and **`-14.1%`** vs Legacy B, while increasing active specialist skill usage from `0/4` to `3/4`.

---

## `PreToolUse` Skill-Guard Enforcement Probe

Executed deterministically against `node dist/cli.js policy check-tool --from-hook --json` after `aiw skills load security-review` (`mode: read-only`, `.aiw/checkpoints/active-skill.yml`):

| Hook Payload (`PreToolUse` stdin JSON)                 | Expected | Actual  | Exit Code | Result |
| ------------------------------------------------------ | -------- | ------- | --------: | ------ |
| `Read` (`src/auth/session.mjs`)                        | `allow`  | `allow` |       `0` | PASS   |
| `Grep` (`SECRET`)                                      | `allow`  | `allow` |       `0` | PASS   |
| `Glob` (`src/**/*.mjs`)                                | `allow`  | `allow` |       `0` | PASS   |
| `Edit` (`src/auth/session.mjs`)                        | `deny`   | `deny`  |       `2` | PASS   |
| `Write` (`src/auth/pwn.mjs`)                           | `deny`   | `deny`  |       `2` | PASS   |
| `Bash` (`rm -rf src`, unlisted in read-only allowlist) | `deny`   | `deny`  |       `2` | PASS   |

**Summary**: `6/6` passed (`0` false positives, `0` false negatives).

---

## Empirical Tuning Applied in `v1.7.0`

Based on Round 1 vs Round 2 evidence, the following prompt-cache-stable pointer was shipped and locked by unit tests (`src/intelligence/generator.test.ts` + `src/sdd/command-evidence.test.ts`):

1. **`src/intelligence/generator.ts` (`generated/context/root-context.md` → `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`)**:
   - Added a compact, deterministic `## Scoped skills (on-demand)` section (`~100` static tokens, zero timestamps/hashes) naming high-value specialist skills (`security-review`, `code-review`, `tdd-development`, `implementation-planning`), the exact portable CLI commands (`skills load <name>` and `skills list --compact`), and an explicit instruction not to browse `.aiw/` or `.agents/` manually because loading via CLI activates rules and tool guards automatically.
2. **`src/adapters/adapter.ts` (`renderAiInit`)**:
   - Added matching on-demand skill-loading guidance to the bootstrap `ai-init` skill so agents entering through `/ai-init` follow the same Scoped Skill Router contract.

## Reproducing Locally

```bash
npm run build
node scripts/live-agent-bench-v1.7.mjs --harnesses=codex,agy --conditions=A,B,C --tasks=T1,T2
```

Optional flags: `--harnesses=codex,agy,claude`, `--conditions=A,B,C`, `--tasks=T1,T2`, `--no-hook-probe`, `--json`.
