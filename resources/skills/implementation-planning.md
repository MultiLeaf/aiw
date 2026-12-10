---
name: implementation-planning
description: Break an approved design into independently verifiable implementation tasks.
exposure: on-demand
scope:
  lanes: [adaptive, full]
  stages: [plan]
permissions:
  mode: write
limits:
  maxTokens: 2000
---

# Implementation Planning

For every approval, rejection, or optional skip, use the host's native blocking question widget, not a prose-only prompt when the widget is available. Leave choices unselected and offer “Approve and continue”, “Request changes”, and “Reject/stop”; for a skip, offer “Accept skip” or “Do not skip”. Wait for an actual submission before running `aiw approve`, `aiw reject`, or `aiw skip` or proceeding. Collect revision/skip reasons in a follow-up free-text widget. If the host has no blocking widget, use a numbered chat prompt and end the turn until an explicit reply arrives. The CLI records the decision but cannot verify that a widget was used.

Create small ordered tasks. Each task must reference requirements, affected modules, tests, commands, dependencies, and completion evidence. Include a QA test matrix in a `## Test Plan` section: one line per case (`TC-###: <case> (REQ-###)`), every case linked to at least one requirement; the plan gate enforces it and the verification gate later requires executed-case evidence. Each task that touches existing behavior declares a regression line (`Regression: <behavior> → <test>`) pinning a test that proves the previous behavior still holds; `aiw verify` reports tasks missing it as advisory.

Scaffold and write the workflow-scoped plan printed by `aiw plan` (under `.aiw/generated/plans/<workflowId>/implementation-plan.md`) with ordered tasks, requirement links, affected modules, tests, validation, dependencies, risks, and completion evidence. After `aiw gate plan` passes, present the exact plan to the human and ask for explicit approval. Stop and wait; a gate pass is not approval. Do not edit implementation files until approval arrives and `aiw approve plan` succeeds. If changes are requested, first record `aiw reject plan --reason=<feedback>`, then revise the plan, rerun its gate, and ask again. After approval, implement in task order (or generate a parallel task graph with `aiw orchestrate --from-plan`). Use `tdd-development` when installed and the project has a test workflow; otherwise use existing validation. When implementation is complete, write the workflow-scoped implementation report (under `.aiw/generated/reports/<workflowId>/implementation-report.md`) with changed files, tests, validation results, and deviations; run `aiw gate implementation`, present the diff and evidence to the human, stop, and wait for explicit approval. Record approval with `aiw approve implementation` before verification. Invoke CLI commands through `npx --yes --package=@multileaf/ai-workflow -- aiw <command>` when no global binary exists.
