---
description: Test-first development discipline for application source and test files.
globs:
  - "src/**"
  - "lib/**"
  - "app/**"
  - "packages/**"
  - "tests/**"
  - "test/**"
  - "**/*.test.*"
  - "**/*.spec.*"
alwaysApply: false
---

# TDD Policy

- Start every behavior change or bug fix with a failing behavioral test that reproduces the requirement or defect.
- Implement the smallest cohesive change needed to turn the test green before refactoring.
- Keep unit tests fast, deterministic, and isolated from external network services; cover error paths and boundary conditions.
- Run both targeted tests and the full repository test suite before reporting completion.
