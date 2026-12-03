---
description: Dependency evaluation, lockfile discipline, and CVE audit policy (consolidated in security-and-dependencies).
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
alwaysApply: false
---

# Dependency Policy

> Consolidated into `rules/security-and-dependencies`. Kept for backward compatibility with explicit selections.

- Evaluate dependency health and license before adding packages, commit lockfiles with manifest updates, and reject known critical or high vulnerabilities unless risk is explicitly documented.
