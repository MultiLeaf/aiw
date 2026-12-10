---
name: security-review
description: Review code, packages, hooks, and adapters for security and supply-chain risks.
exposure: on-demand
scope:
  lanes: [adaptive, full]
  stages: [review, technical-design]
permissions:
  mode: read-only
  allowedTools: [read, search]
limits:
  maxTokens: 2000
---

# Security Review

Inspect trust boundaries, filesystem access, command execution, network access, secrets, dependencies, and generated instructions. Apply least privilege and report exploitable findings with affected files and safe remediation.
