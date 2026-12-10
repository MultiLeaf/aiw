# Dependency Policy

> Consolidated into `rules/security-and-dependencies`. Kept for backward compatibility with explicit selections.

- Evaluate dependency health and license before adding packages, commit lockfiles with manifest updates, and reject known critical or high vulnerabilities unless risk is explicitly documented.

## Detected project context

- Languages: javascript, typescript
- Test runner: vitest
- Test command: `vitest run`
- Linter: eslint
- Lint command: `eslint .`
- Formatter: prettier
- Format command: `prettier --write "src/**/*.{ts,js}" "docs/**/*.md" "*.{json,js}"`
