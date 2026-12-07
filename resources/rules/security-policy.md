---
description: Least-privilege security, secret hygiene, and safe input/execution rules (consolidated in security-and-dependencies).
globs:
  - "src/**"
  - "lib/**"
  - "app/**"
  - "packages/**"
  - "package.json"
  - ".env*"
  - ".github/**"
alwaysApply: false
---

# Security Policy

> Consolidated into `rules/security-and-dependencies`. Kept for backward compatibility with explicit selections.

- Enforce least privilege, exclude secrets from code/logs/AI instructions, validate all external inputs, avoid unsafe command execution, and require explicit approval for privileged hooks or MCP servers.
