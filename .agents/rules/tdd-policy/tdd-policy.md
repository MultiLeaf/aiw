# TDD Policy

- Start every behavior change or bug fix with a failing behavioral test that reproduces the requirement or defect.
- Implement the smallest cohesive change needed to turn the test green before refactoring.
- Keep unit tests fast, deterministic, and isolated from external network services; cover error paths and boundary conditions.
- Run both targeted tests and the full repository test suite before reporting completion.

## Detected project context

- Languages: javascript, typescript
- Test runner: vitest
- Test command: `vitest run`
- Linter: eslint
- Lint command: `eslint .`
- Formatter: prettier
- Format command: `prettier --write "src/**/*.{ts,js}" "docs/**/*.md" "*.{json,js}"`
