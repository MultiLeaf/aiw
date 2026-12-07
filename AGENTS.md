# AI Workflow Project Context

Managed by AI Workflow (`.aiw/profile.yml`, `.aiw/checkpoints/`).

- Stack: javascript, typescript | pkg: npm
- Lint: `eslint .`
- Format: `prettier --write "src/**/*.{ts,js}" "docs/**/*.md" "*.{json,js}"`
- Tests (project): `vitest run`

Run the quality commands above before completing changes. Keep edits proportional: for localized code-only tasks, touch only relevant source and test files (avoid unprompted doc/changelog churn).

## Context recovery (managed by AI Workflow)

After compaction/reset/handoff, run `npx --yes --package=@multileaf/ai-workflow -- aiw task status` and read active stage artifacts under `.aiw/generated/`; do not rely on compacted chat.
