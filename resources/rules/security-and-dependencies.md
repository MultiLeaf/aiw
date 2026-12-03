---
description: Security least-privilege guardrails and dependency/supply-chain hygiene for code, manifests, and lockfiles.
globs:
  - "package.json"
  - "package-lock.json"
  - "pnpm-lock.yaml"
  - "yarn.lock"
  - "pyproject.toml"
  - "requirements*.txt"
  - "go.mod"
  - "go.sum"
  - "Cargo.toml"
  - "Cargo.lock"
  - "src/**"
  - "lib/**"
  - "app/**"
  - "packages/**"
  - ".env*"
  - ".github/**"
alwaysApply: false
---

# Security & Dependency Standards

Consolidates security and supply-chain guardrails for application code, configuration, and dependencies.

## Security & Least Privilege

- Enforce least privilege across files, network access, hooks, and MCP servers; require explicit approval for privileged operations.
- Never store secrets, tokens, or credentials in source code, tests, logs, `.aiw/` state, or generated AI instructions.
- Validate all external inputs, confine file paths to the repository root, and avoid unsafe shell interpolation or dynamic code execution.

## Dependency & Supply-Chain Hygiene

- Evaluate maintenance health, license, and transitive footprint before adding any new dependency; prefer zero-dependency standard-library solutions when practical.
- Always commit lockfiles alongside manifest updates and verify `npm audit` / security checks pass with zero unacknowledged critical or high vulnerabilities.
