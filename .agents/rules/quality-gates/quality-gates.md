# Quality Gates

> Consolidated into `rules/core-workflow-standards`. Kept for backward compatibility with explicit selections.

- A change is complete only when formatting, linting, strict type checking, relevant tests, full repository tests, and security checks pass with recorded evidence.

## Detected project context

- Languages: javascript, typescript
- Test runner: vitest
- Test command: `vitest run`
- Linter: eslint
- Lint command: `eslint .`
- Formatter: prettier
- Format command: `prettier --write "src/**/*.{ts,js}" "docs/**/*.md" "*.{json,js}"`
