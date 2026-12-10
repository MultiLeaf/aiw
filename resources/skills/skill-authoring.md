---
name: skill-authoring
description: Create focused, portable AI Workflow skills and validate their contracts.
exposure: on-demand
scope:
  lanes: [adaptive, full]
  stages: [implementation]
  paths: ["resources/skills/**", ".aiw/resources/skills/**"]
permissions:
  mode: write
limits:
  maxTokens: 2000
---

# Skill Authoring

Write concise English instructions with clear scope, constraints, and progressive disclosure. Avoid generic advice and hidden side effects. Validate frontmatter, naming, references, and representative behavior.
