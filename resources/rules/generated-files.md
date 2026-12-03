---
description: Drift-safe ownership and manual-override preservation for generated AI target files (consolidated in core-workflow-standards).
globs:
  - ".aiw/**"
  - ".agents/**"
  - ".claude/**"
  - ".cursor/**"
  - ".gemini/**"
  - ".github/copilot-instructions.md"
alwaysApply: false
---

# Generated Files

> Consolidated into `rules/core-workflow-standards`. Kept for backward compatibility with explicit selections.

- Generated target files are derived artifacts. Preserve manual overrides, detect drift via `.aiw/ownership.yml`, and never overwrite user changes silently.
