---
name: adapter-development
description: Build and validate translations from neutral resources to an agent target.
exposure: on-demand
scope:
  lanes: [adaptive, full]
  stages: [technical-design, implementation]
  paths: ["src/adapters/**"]
permissions:
  mode: write
limits:
  maxTokens: 2000
---

# Adapter Development

Implement adapters against the neutral contract. Declare supported resource types and lifecycle events. Preserve unsupported resources, emit warnings, and test rendering, conflicts, idempotency, and rollback.
