# Spec-Driven Development (SDD) Workflow

AI Workflow scales ceremony to risk. Small, well-understood changes run in a fast **light lane**; substantial or high-risk changes run the full staged approval sequence with fingerprinted human sign-off.

See [Architecture — Current flow](architecture.md#current-flow) for the full state diagram and CI enforcement layers.

## Harness-first execution model

In day-to-day work, **you stay inside your coding harness** (chat + installed skills) and let the agent operate `aiw` as its deterministic control plane:

| Actor                                   | Role in the workflow                                                                                                                      | Typical entry points                                                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **You (in harness chat)**               | Start work, clarify requirements, review artifacts, and approve human gates                                                               | `/ticket`, `/brainstorming`, `/bugfix-diagnosis`, `/research`, natural-language prompt |
| **Agent (in harness)**                  | Follows installed skills/rules, writes specs/plans/code/tests, and calls `aiw` CLI commands under the hood for state, gates, and recovery | `aiw task start`, `aiw next`, `aiw gate`, `aiw verify`, `aiw trace`, `aiw digest`      |
| **You (local UI / terminal, optional)** | Inspect stage artifacts visually, approve/reject gates, or check CI/repo health                                                           | `aiw ui`, `aiw approve`, `aiw reject`, `aiw pr`, `aiw doctor`                          |

The CLI reference below documents the exact commands your agent invokes (and that you can run directly anytime for inspection, approvals, or automation).

## Risk assessment & lane selection

Match workflow ceremony to task risk so small changes stay fast and high-risk changes stay auditable:

| Task profile                                                                                  | Recommended lane                                                 | Why                                                                                            |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Single-file fix, typo, localized refactor, or isolated unit test                              | **`light` lane** (`--lane=light`) or direct harness edit         | Avoids spec/plan overhead while still recording validation evidence (`aiw task evidence`).     |
| Multi-file feature, public CLI/API/schema change, auth/security, or cross-module architecture | **`full` lane** (`aiw task start --auto` / `aiw workflow start`) | Enforces traceable requirements, design/plan review, adversarial code review, and human gates. |

Classify current repository changes deterministically (read-only, content-based):

```bash
npx @multileaf/ai-workflow risk assess
npx @multileaf/ai-workflow risk assess --base-ref=main --json
```

Start a task with automatic lane suggestion or directly from a GitHub issue:

```bash
# Auto-classify light vs full lane from working-tree risk signals
npx @multileaf/ai-workflow task start --auto --ticket=TEAM-7 --title="Fix README typo"

# Import GitHub issue metadata into ticket GH-42 and save a local snapshot
npx @multileaf/ai-workflow task start --issue=42 --auto

# Explicit light lane (small work resumable from request + git diff)
npx @multileaf/ai-workflow task start --ticket=TEAM-7 --lane=light --lane-reason="small doc fix"
```

## Role-based agent delegation across SDD stages

AI Workflow models agents as **neutral SDD roles** (`resources/agents/*.md`) that each target adapter compiles into native harness subagents (with least-privilege `read-only` enforcement for reviewers and investigators). `aiw next`, `aiw workflow summary`, `aiw ui`, and `aiw orchestrate --from-plan` actively route stages and tasks to their owning roles:

| SDD Stage(s)                                             | Primary Role Agent(s)                                                              | Access      |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------- |
| `brainstorming`, `product-requirements`, `specification` | `requirements-analyst`                                                             | `write`     |
| `diagnosis`                                              | `bugfix-investigator`                                                              | `read-only` |
| `technical-design`, `plan`                               | `technical-architect` (+ `test-engineer`)                                          | `write`     |
| `implementation`                                         | `typescript-engineer` / `frontend-engineer` / `adapter-engineer` + `test-engineer` | `write`     |
| `verification`                                           | `test-engineer`                                                                    | `write`     |
| `review`                                                 | `quality-reviewer`, `security-reviewer`                                            | `read-only` |
| `traceability`, `pr`                                     | `documentation-writer` (+ `requirements-analyst` / `security-reviewer`)            | `write`     |

## Driving the flow with `aiw next`

`aiw next` inspects active workflow state and tells you (or runs) the exact next step:

```bash
npx @multileaf/ai-workflow next
npx @multileaf/ai-workflow next --run --dry-run
npx @multileaf/ai-workflow next --run
```

`aiw next --run` executes deterministic actions (scaffolding, quality gates, completion) and prompts interactively for human decisions — it **never** auto-approves human gates in non-interactive mode.

## Light lane lifecycle

For small, low-risk tasks, no durable spec or plan artifacts are required:

```bash
npx @multileaf/ai-workflow task evidence --validation="npm test: passed"
npx @multileaf/ai-workflow workflow complete
```

If scope grows mid-task, escalate one-way to the full lane (existing light evidence is preserved):

```bash
npx @multileaf/ai-workflow task escalate --reason="Auth middleware changes required"
```

## Full lane stages & human gates

Each required stage separates automated completeness checks (`aiw gate`) from explicit human approval (`aiw approve` / `aiw reject`):

1. **Discovery (optional)**: `brainstorming`, `product-requirements` — batch-skip up front when a ticket already defines scope:
   ```bash
   npx @multileaf/ai-workflow task start --ticket=PROJ-142 --title="Add export endpoint" \
     --skip=brainstorming,product-requirements --skip-reason="Scope defined in ticket"
   ```
2. **Specification**: `aiw spec` → `aiw gate specification` → `aiw approve specification`
3. **Technical design (optional)**: `aiw adr` → `aiw gate technical-design` → `aiw approve technical-design` (or `aiw skip technical-design --reason="..."`)
4. **Plan**: `aiw plan` → `aiw gate plan` → `aiw approve plan`
5. **Implementation (TDD)**: implement code + tests, write `implementation-report.md` → `aiw gate implementation` → `aiw approve implementation`
6. **Verification & review**: `aiw verify`, `aiw gate verification`, `aiw approve verification`, `aiw gate review`, `aiw approve review`
7. **Traceability**: `aiw trace` → `aiw gate traceability` → `aiw approve traceability`
8. **Pull request (optional)**: `aiw pr` (or `aiw pr --open`) → `aiw gate pr` → `aiw approve pr` (or `aiw skip pr --reason="..."`)
9. **Complete**: `aiw workflow complete` (archives stage artifacts under `.aiw/checkpoints/workflow-<id>-artifacts/` and writes a usage/cost summary report).

Alternative process entry points are also supported via `--process=bugfix`, `--process=refactor`, and `--process=idea-assessment` (`aiw diagnosis`, `aiw assess`).

## Opening GitHub PRs

Compose and open (or update) a GitHub PR with risk assessment, traceability counts, SDD stage status, and `Closes #<N>`:

```bash
npx @multileaf/ai-workflow pr --open --dry-run
npx @multileaf/ai-workflow pr --open --base=main --draft
```

## Concurrent branch & worktree workflows

Workflow sessions and ledgers are scoped automatically by Git branch / worktree under `.aiw/workflows/<scopeKey>/`, and stage artifacts live under `.aiw/generated/<kind>/<workflowId>/`:

```bash
npx @multileaf/ai-workflow workflow list
npx @multileaf/ai-workflow workflow summary
npx @multileaf/ai-workflow workflow prune --dry-run --keep=5
npx @multileaf/ai-workflow workflow abandon --reason="Superseded by PROJ-200"
```

## Stage digests & context recovery

Every approved stage generates a compact digest under `.aiw/digests/<stage>.yml` bound to the artifact SHA-256 hash (`aiw digest --stage=specification`). After any context reset or compaction, run `aiw task status` or `aiw workflow summary` rather than relying on compacted chat history.
