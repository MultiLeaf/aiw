# Quickstart & Installation

AI Workflow requires **Node.js 20.19.0 or newer**. Every command uses the same entry point (`npx @multileaf/ai-workflow <command>`) and supports seven targets: `codex`, `claude`, `cursor`, `gemini`, `antigravity` (alias `agy`), `copilot`, and `universal`.

## 1. Guided setup (recommended)

```bash
npx @multileaf/ai-workflow setup --target claude
```

`aiw setup` runs the complete onboarding flow in one session without copying sync fingerprints manually:

1. `install` — writes `.aiw/` neutral state and target `ai-init` bootstrap.
2. `scan` — detects languages, frameworks, package manager, scripts, linters, tests, and builds the zero-Ollama structural Repo Map (`.aiw/repo-map.yml`, queryable via `aiw map`).
3. `recommend` — suggests evidence-backed capabilities and curated stack packs.
4. `sync` — previews and applies drift-safe target files using **progressive skill exposure** by default (only 4 core entry skills—`ai-init`, `ticket`, `bugfix-diagnosis`, `research`—are exposed to the harness index, saving `-81%` startup skill tokens while keeping specialist skills in `.aiw/resources/skills/` for on-demand `aiw skills load <name>`; pass `--all-skills` to opt into exposing every skill directly).
5. Optional `hooks install` (enabled by default; add `--with-skill-guard` on Claude Code for `PreToolUse` skill permission enforcement), plus opt-in `mcp install` (CLI-first default: 0 standing tokens) and `semantic index` (advanced opt-in for large >300–500 file or opaque legacy repos; small/medium repos default to zero-cost `aiw map` + BM25 + native search).
6. `doctor` — verifies project health.

Useful flags:

- `--dry-run` — preview planned changes with zero disk writes.
- `--yes` — accept defaults non-interactively (ideal for CI or dotfiles).
- `--select=id,id` — pick explicit recommendation IDs.
- `--all-skills` — expose all selected skills directly into the harness directory instead of progressive core-only exposure.
- `--with-mcp` / `--no-mcp`, `--with-hooks` / `--no-hooks`, `--with-semantic`, `--json`.

After setup, audit your repository's static startup context tax and skill contracts anytime:

```bash
npx @multileaf/ai-workflow context audit --compact
npx @multileaf/ai-workflow skills test --compact
```

## 2. Granular installation

If you prefer manual control or agent-driven onboarding via `/ai-init`:

```bash
npx @multileaf/ai-workflow install --target codex
npx @multileaf/ai-workflow scan
npx @multileaf/ai-workflow recommend
npx @multileaf/ai-workflow sync --preview
npx @multileaf/ai-workflow sync --approve-plan=<sha256-fingerprint>
```

Interactive `aiw install` also offers optional local or OpenAI-compatible models (embeddings, advisory decisions, interpreter), MCP/hook installation, and opt-in telemetry (default **No**). Non-interactive installs skip all prompts.

## What gets created

For a Codex installation, the base layout is:

```text
.agents/skills/ai-init/SKILL.md   # Target bootstrap skill
.context/adrs/INDEX.md            # Architecture Decision Records index
.aiw/
├── checkpoints/                  # Reviewable workflow & validation checkpoints
├── context/                      # Layered project/task context
├── generated/                    # Working specs, plans, reports, artifacts
├── lock.yml                      # Package & stack-pack integrity lockfile
├── manifest.yml                  # Project name & active target
├── ownership.yml                 # Checksums of AIW-managed files
└── profile.yml                   # Confirmed & detected project facts
```

Syncing a non-empty capability selection also generates the root context file for the active target (`AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`) containing confirmed profile facts and quality commands. Existing hand-written root context files are preserved and reported as conflicts.

> Add `.aiw/generated/` to `.gitignore` if you want working specifications and plans to stay local. Keep `.aiw/checkpoints/` tracked for reviewable audit history.

## Updating resources

Bring installed bundled resources up to date without overwriting manual edits:

```bash
npx @multileaf/ai-workflow update --dry-run
npx @multileaf/ai-workflow update
npx @multileaf/ai-workflow update --add=skills/research
```

## Switching targets & rollback

Migrate neutral `.aiw/` resources to another coding agent safely:

```bash
npx @multileaf/ai-workflow target claude --dry-run
npx @multileaf/ai-workflow target claude
npx @multileaf/ai-workflow rollback
```

Migration writes a rollback checkpoint and removes obsolete target files only when `.aiw/ownership.yml` proves AI Workflow created them and their bytes are unchanged. Inspect target capabilities with `aiw capabilities --target=<target>` or see [Adapter Model](adapter-model.md).

## Health, repair, and uninstall

```bash
npx @multileaf/ai-workflow status
npx @multileaf/ai-workflow doctor
npx @multileaf/ai-workflow repair
npx @multileaf/ai-workflow uninstall --dry-run
npx @multileaf/ai-workflow uninstall
```

`uninstall` deletes only unmodified files tracked in `.aiw/ownership.yml`, then removes AI Workflow state; modified or unowned files are preserved and reported.
