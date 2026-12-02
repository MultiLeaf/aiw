---
name: python-development
description: Implement and verify Python services, CLIs, and libraries with strict typing, virtual-environment isolation, deterministic dependency hygiene, and pytest-first verification.
---

# Python Development

Use this skill in repositories where Python is a confirmed runtime language.

## Practices

- Respect the project's declared tooling (`pyproject.toml`, `uv`, `poetry`, `pip`, `ruff`, `mypy`/`pyright`, `pytest`). Never introduce a competing package manager or formatter.
- Write type annotations on public functions, dataclasses/Pydantic models, and boundary interfaces.
- Keep modules cohesive and side-effect boundaries explicit (I/O, HTTP, database sessions injected rather than hidden in globals).
- Follow test-first development: add a failing `pytest` test covering the requirement or bug before editing production code, and avoid real network calls in unit tests.
- Run the repository's configured lint, typecheck, and test commands before reporting completion.
