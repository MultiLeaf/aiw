---
name: documentation-maintenance
description: Keep product, architecture, and workflow documentation aligned with implementation.
exposure: on-demand
scope:
  lanes: [adaptive, full]
  stages: [traceability, pr]
  paths: ["docs/**", README.md, CHANGELOG.md]
permissions:
  mode: write
limits:
  maxTokens: 2000
---

# Documentation Maintenance

Update affected documentation in English. Prefer concise documents and tested examples. Flag stale claims instead of inventing behavior.
