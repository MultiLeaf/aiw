---
name: product-requirements
description: Define a concise, testable Product Requirements Document (PRD) capturing the problem, users, outcomes, non-goals, and success signals before writing technical specifications.
exposure: on-demand
scope:
  lanes: [adaptive, full]
  stages: [product-requirements]
permissions:
  mode: write
limits:
  maxTokens: 2000
---

# Product Requirements (PRD)

Use this skill for the optional `product-requirements` stage when a feature needs explicit product framing before writing `REQ-###` technical requirements.

## Steps

1. Scaffold the artifact with `npx --yes --package=@multileaf/ai-workflow -- aiw prd --title="<feature title>"`.
2. Fill every required section in `.aiw/generated/specs/<workflow>/product-requirements.md` with grounded evidence (never invented metrics):
   - **Problem**: the concrete user or operational pain observed today.
   - **Users**: primary and secondary personas affected.
   - **Outcomes**: measurable behavioral changes expected after shipping.
   - **Non-goals**: explicit scope boundaries to prevent silent creep.
   - **Success Signals**: observable criteria that confirm the outcome is met.
3. Validate the artifact with `npx --yes --package=@multileaf/ai-workflow -- aiw gate product-requirements`.
4. Present the PRD summary to the human and ask for explicit approval before recording `aiw approve product-requirements` and advancing to `specification`.
