---
name: bugfix-diagnosis
description: Run evidence-first bug diagnosis before editing code — reproduce the failure deterministically, isolate root cause with file:line proof, bound fix scope, and pass the diagnosis gate.
exposure: core
scope:
  lanes: [adaptive, full]
  stages: [diagnosis]
permissions:
  mode: read-only
  allowedTools: [read, search, execute]
limits:
  maxTokens: 2000
---

# Bugfix Diagnosis

Use this skill in the `bugfix` process (`aiw workflow start --process=bugfix` or `aiw task start --process=bugfix`) before modifying any production code.

## Steps

1. Scaffold the diagnosis artifact with `npx --yes --package=@multileaf/ai-workflow -- aiw diagnosis --title="<bug summary>"`.
2. Fill every required section in `.aiw/generated/reports/<workflow>/diagnosis.md` with observed proof:
   - **Reproduction**: exact `Command:` that reproduces the bug and `Observed:` output/behavior.
   - **Expected**: the intended behavior supported by spec, tests, or contract.
   - **Root Cause**: concrete causal chain citing exact `file:line` references (never unverified guesses).
   - **Scope**: explicit `In scope` files/behaviors and `Out of scope` areas that must stay untouched.
3. Run `npx --yes --package=@multileaf/ai-workflow -- aiw gate diagnosis`.
4. Present the reproduction, root cause, and bounded scope to the human. Only after explicit approval, record `aiw approve diagnosis`, write a failing regression test first, and proceed to implementation.
