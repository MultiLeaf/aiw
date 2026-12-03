---
description: Modular architecture boundaries, explicit interfaces, and dependency inversion for source code.
globs:
  - "src/**"
  - "lib/**"
  - "app/**"
  - "packages/**"
alwaysApply: false
---

# Architecture Policy

- Keep domain logic independent from CLI parsing, transport layers, and infrastructure adapters.
- Prefer cohesive single-responsibility modules with explicit TypeScript/domain interfaces and dependency inversion.
- Keep individual source modules focused and readable; split growing files along domain boundaries rather than accumulating catch-all utilities.
- Record consequential architectural trade-offs as ADRs linked from technical design artifacts.
