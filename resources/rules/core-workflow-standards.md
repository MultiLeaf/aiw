---
description: Core AI Workflow standards covering artifact language, mandatory quality gates, and drift-safe generated files.
alwaysApply: true
---

# Core Workflow Standards

Consolidates repository-wide workflow guardrails (language policy, quality gates, and generated-file hygiene).

## Artifact Language

- Write all skills, rules, agents, hooks, templates, specifications, architecture decisions, generated context, and technical documentation in English unless the user explicitly requests another language.

## Quality Gates

- A change is complete only when formatting, linting, strict type checking, relevant unit/integration tests, full test suite, and security checks pass with recorded evidence.
- Never claim completion on partial or skipped checks without explicitly disclosing the gap.

## Generated Files & Drift Safety

- Generated target files (`.agents/`, `.claude/`, `.cursor/`, `.gemini/`, `.github/copilot-instructions.md`) are derived artifacts owned by `.aiw/`.
- Preserve manual user overrides, detect drift via ownership checksums, and never overwrite modified user files silently.
