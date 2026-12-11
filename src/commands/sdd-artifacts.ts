import { join } from "node:path";
import { normalizeTarget } from "../adapters/adapter.js";
import { serializeAdapterCapabilities } from "../adapters/adapter-contract.js";
import type { CommandResult, HumanApprovalStage } from "../core/types.js";
import { composeWorkflowPrSummary, nodeGitHubBridge } from "../intelligence/github-bridge.js";
import { suggestRepoMapContext } from "../intelligence/repo-map.js";
import { suggestSemanticContext } from "../models/semantic.js";
import { resolveStageArtifact } from "../sdd/artifact-paths.js";
import {
  buildStageDigestContext,
  computeDigestSavings,
  digestFreshness,
  digestPath,
  formatDigestLine,
  UPSTREAM_DIGEST_STAGES,
} from "../sdd/digest.js";
import { APPROVAL_STAGES, processStages, validateTaskTicket } from "../sdd/human-approval.js";
import { buildTraceabilityGraph, serializeTraceabilityGraph } from "../sdd/traceability.js";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import {
  activeWorkflowId,
  approvalArtifactPath,
  assertStageReady,
  nextAdrStamp,
  readWorkflowState,
  stageArtifactWritePath,
} from "../sdd/workflow-state.js";
import { handleGate } from "./gate-cmd.js";
import { installationRequired } from "./shared.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { handleRisk, handleSelfValidate, handleVerify } from "./verify-cmd.js";

function handleBrainstorm({ args, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  assertStageReady(aiw, fs, "brainstorming");
  const title = args.find((arg) => arg.startsWith("--title="))?.slice(8) || "Untitled Brainstorm";
  const path = stageArtifactWritePath(fs, aiw, "brainstorming");
  fs.write(
    path,
    `# ${title}\n\n## Goal\n\n## Users\n\n## Facts\n\n## Assumptions\n\n## Hypotheses\n\n## Constraints\n\n## Risks\n\n## Non-goals\n\n## Open Questions\n\n`,
  );
  return { exitCode: 0, output: `Brainstorm artifact created: ${path}` };
}

function upstreamDigestsSection(
  aiw: string,
  fs: CommandContext["fs"],
  stage: HumanApprovalStage,
  skipDigests: boolean,
): string {
  if (skipDigests) return "";
  const upstream = UPSTREAM_DIGEST_STAGES[stage];
  if (!upstream || upstream.length === 0) return "";
  return (
    buildStageDigestContext(
      aiw,
      fs,
      upstream,
      (upstreamStage) => approvalArtifactPath(fs, aiw, upstreamStage) ?? undefined,
    )?.markdown ?? ""
  );
}

function handlePrd({ args, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  assertStageReady(aiw, fs, "product-requirements");
  const title =
    args.find((argument) => argument.startsWith("--title="))?.slice(8) || "Untitled PRD";
  const skipDigests = args.includes("--no-digests");
  const path = stageArtifactWritePath(fs, aiw, "product-requirements");
  const digestSection = upstreamDigestsSection(aiw, fs, "product-requirements", skipDigests);
  fs.write(
    path,
    `# ${title}\n\n## Problem\n\n## Users\n\n## Outcomes\n\n## Non-goals\n\n## Success Signals\n\n${digestSection}`,
  );
  return { exitCode: 0, output: `Product requirements artifact created: ${path}` };
}

function handlePr({ args, root, aiw, fs, services }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const explicitTitle = args.find((argument) => argument.startsWith("--title="))?.slice(8);
  const openPr = args.includes("--open");
  if (openPr) {
    const base = args.find((argument) => argument.startsWith("--base="))?.slice(7);
    const draft = args.includes("--draft");
    const dryRun = args.includes("--dry-run");
    const summary = composeWorkflowPrSummary(fs, root, aiw, explicitTitle);
    if (dryRun) {
      return {
        exitCode: 0,
        output:
          `PR dry-run preview (not sent to GitHub):\n` +
          `Title: ${summary.title}\n` +
          (base ? `Base: ${base}\n` : "") +
          (draft ? "Draft: true\n" : "") +
          `\n${summary.body}`,
      };
    }
    const result = (services.github ?? nodeGitHubBridge).openOrUpdatePr(
      {
        title: summary.title,
        body: summary.body,
        ...(base ? { base } : {}),
        ...(draft ? { draft: true } : {}),
      },
      root,
    );
    return {
      exitCode: 0,
      output: `GitHub PR ${result.action}: ${result.url}`,
    };
  }
  assertStageReady(aiw, fs, "pr");
  const title = explicitTitle || "Pull Request";
  const skipDigests = args.includes("--no-digests");
  const path = stageArtifactWritePath(fs, aiw, "pr");
  const digestSection = upstreamDigestsSection(aiw, fs, "pr", skipDigests);
  fs.write(
    path,
    `# ${title}\n\n## PR Reference\n\n<PR number or URL, e.g. #42 or https://github.com/org/repo/pull/42>\n\n## Branch\n\n<feature branch> → <base branch>\n\n## CI Evidence\n\n<command, result, link — e.g. gh pr checks --view compact: all pass>\n\n## Review Comments\n\n<total comments, resolved evidence, and a line: unresolved: 0>\n\n## Conflict Check\n\n<merge state — clean / no conflicts, or conflicts with a resolution plan>\n\n## Merge-Ready Checklist\n\n- [ ] CI green on the PR\n- [ ] All review comments resolved (unresolved: 0)\n- [ ] No merge conflicts with the base branch\n- [ ] Human-only: branch protection and required approvals satisfied\n\n${digestSection}`,
  );
  return {
    exitCode: 0,
    output: `PR readiness artifact created: ${path}. Host-side steps (the CLI never runs these): push the branch (git push -u origin <branch>), open the PR (gh pr create --base <base> --title <title> or opt in with aiw pr --open), watch CI (gh pr checks), resolve review comments (triage: auto-fixable may be automated; judgment-required surface to the human), re-check conflicts (aiw orchestrate integrate or the forge's update-branch), then fill the report and run aiw gate pr.`,
  };
}

function handleSpec({ args, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  assertStageReady(aiw, fs, "specification");
  const title =
    args.find((arg) => arg.startsWith("--title="))?.slice(8) || "Untitled Specification";
  const ticket = args.find((arg) => arg.startsWith("--ticket="))?.slice(9);
  const skipDigests = args.includes("--no-digests");
  if (ticket !== undefined) validateTaskTicket(ticket);
  const path = stageArtifactWritePath(fs, aiw, "specification");
  const digestSection = upstreamDigestsSection(aiw, fs, "specification", skipDigests);
  fs.write(
    path,
    `# ${title}\n${ticket ? `\n> Ticket: ${ticket}\n` : ""}\n## Context\n\n## Requirements\n\n### REQ-001: Requirement title\n\n- **Description:**\n- **Acceptance criteria:**\n  - Given\n  - When\n  - Then\n\n## Non-functional Requirements\n\n## Constraints\n\n## Open Questions\n\n${digestSection}`,
  );
  return { exitCode: 0, output: `Specification artifact created: ${path}` };
}

async function handleAdr({
  args,
  root,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  assertStageReady(aiw, fs, "technical-design");
  const explicitId = args.find((arg) => arg.startsWith("--id="))?.slice(5);
  const title = args.find((arg) => arg.startsWith("--title="))?.slice(8) || "Untitled Decision";
  const skipSemantic = args.includes("--no-semantic");
  const skipDigests = args.includes("--no-digests");
  const slug = title.toLowerCase().replaceAll(" ", "-");
  let stamp = nextAdrStamp();
  if (!explicitId)
    while (fs.exists(join(root, ".context/adrs", `ADR-${stamp}-${slug}.md`)))
      stamp = nextAdrStamp();
  const id = explicitId ?? String(stamp);
  const path = join(root, ".context/adrs", `ADR-${id}-${slug}.md`);
  const contextSection = skipSemantic
    ? undefined
    : await suggestSemanticContext(fs, aiw, title, services.embeddingProvider);
  const digestSection = upstreamDigestsSection(aiw, fs, "technical-design", skipDigests);
  fs.write(
    path,
    `# ADR-${id}: ${title}\n\n- **Status:** proposed\n- **Related artifacts:**\n  - .aiw/generated/specs/\n\n## Context\n\n## Alternatives\n\n1. **Alternative A** — Description and trade-offs.\n2. **Alternative B** — Description and trade-offs.\n\n## Decision\n\n## Rationale\n\n## Consequences\n\n${contextSection ?? ""}${digestSection}`,
  );
  return { exitCode: 0, output: `Architecture decision record created: ${path}` };
}

async function handlePlan({ args, aiw, fs, services }: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  assertStageReady(aiw, fs, "plan");
  const title =
    args.find((arg) => arg.startsWith("--title="))?.slice(8) || "Untitled Implementation Plan";
  const skipSemantic = args.includes("--no-semantic");
  const skipMap = args.includes("--no-map");
  const skipDigests = args.includes("--no-digests");
  const path = stageArtifactWritePath(fs, aiw, "plan");
  const contextSection = skipSemantic
    ? undefined
    : await suggestSemanticContext(fs, aiw, title, services.embeddingProvider);
  const mapSection = skipMap ? undefined : suggestRepoMapContext(fs, aiw, title);
  const digestSection = upstreamDigestsSection(aiw, fs, "plan", skipDigests);
  fs.write(
    path,
    `# ${title}\n\n## Linked Requirements\n\n- REQ-001: Link to the specification requirement.\n\n## Tasks\n\n- [ ] TASK-001: Implement the first increment.\n  - Requirement: REQ-001\n  - Code: src/\n  - Tests: src/**/*.test.ts\n  - Validation: npm test → exit 0\n  - Regression: <optional — touched existing behavior → the test proving it holds>\n  - Evidence: Record the passing command output and changed files.\n\n## Validation Commands\n\n- npm run check\n\n## Risks and Dependencies\n\n- Dependencies: List prerequisite tasks, packages, or decisions.\n- Risks: Record delivery, compatibility, and validation risks with mitigations.\n\n## Completion Evidence\n\n- TASK-001: Link code changes, test results, and validation output.\n\n${digestSection}${contextSection ?? ""}${mapSection ?? ""}`,
  );
  return { exitCode: 0, output: `Implementation plan created: ${path}` };
}

function handleTrace({ args, root, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  assertStageReady(aiw, fs, "traceability");
  const specPath = resolveStageArtifact(fs, aiw, "specification", activeWorkflowId(fs, aiw)).path;
  const planPath = resolveStageArtifact(fs, aiw, "plan", activeWorkflowId(fs, aiw)).path;
  if (!fs.exists(specPath) || !fs.exists(planPath))
    return {
      exitCode: 1,
      error: "Traceability requires a specification and implementation plan.",
    };
  const adrDirectory = join(root, ".context/adrs");
  const decisions = (fs.list?.(adrDirectory) ?? [])
    .filter((file) => /^ADR-.+\.md$/.test(file))
    .map((file) => ({
      id: file.replace(/\.md$/, "").split("-").slice(0, 2).join("-"),
      content: fs.read(join(adrDirectory, file)),
    }));
  const graph = buildTraceabilityGraph({
    specification: fs.read(specPath),
    plan: fs.read(planPath),
    decisions,
  });
  const requirement = args.find((arg) => arg.startsWith("--requirement="))?.slice(14);
  const serialized = serializeTraceabilityGraph(graph, requirement);
  if (requirement) return { exitCode: 0, output: serialized };
  const path = stageArtifactWritePath(fs, aiw, "traceability");
  fs.write(path, serialized);
  return { exitCode: 0, output: `Traceability graph created: ${path}` };
}

function handleDigest({ args, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const stageArg = args.find((argument) => argument.startsWith("--stage="))?.slice(8);
  const stages = stageArg
    ? [stageArg as HumanApprovalStage]
    : fs.exists(resolveWorkflowFiles(aiw, fs).sessionPath)
      ? processStages(readWorkflowState(aiw, fs, false).ledger)
      : [...APPROVAL_STAGES];
  const lines: string[] = [];
  let served = 0;
  let totalArtifactTokens = 0;
  let totalDigestTokens = 0;
  for (const stage of stages) {
    const artifactPath = approvalArtifactPath(fs, aiw, stage);
    const freshness = digestFreshness(aiw, fs, stage, artifactPath ?? undefined);
    if (freshness.state === "missing") continue;
    lines.push(formatDigestLine(freshness));
    const dPath = digestPath(aiw, stage);
    if (artifactPath && fs.exists(artifactPath) && fs.exists(dPath)) {
      const savings = computeDigestSavings(fs.read(artifactPath), fs.read(dPath));
      totalArtifactTokens += savings.artifactEstimatedTokens;
      totalDigestTokens += savings.digestEstimatedTokens;
    }
    served += 1;
  }
  if (lines.length === 0)
    return {
      exitCode: 0,
      output:
        "No digests yet: digests appear when stages pass their gate and receive human approval.",
    };
  const savedPct =
    totalArtifactTokens > 0
      ? Number((((totalArtifactTokens - totalDigestTokens) / totalArtifactTokens) * 100).toFixed(1))
      : undefined;
  const savingsSuffix =
    savedPct !== undefined
      ? ` — est. ${totalDigestTokens} vs ${totalArtifactTokens} tokens (~${savedPct}% saved)`
      : "";
  lines.push(
    `served: ${served} digest${served === 1 ? "" : "s"} (full reads on demand)${savingsSuffix}`,
  );
  return { exitCode: 0, output: lines.join("\n") };
}

async function handleDiagnosis({
  args,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  assertStageReady(aiw, fs, "diagnosis");
  const title =
    args.find((argument) => argument.startsWith("--title="))?.slice(8) || "Untitled Diagnosis";
  const skipSemantic = args.includes("--no-semantic");
  const skipMap = args.includes("--no-map");
  const path = stageArtifactWritePath(fs, aiw, "diagnosis");
  const contextSection = skipSemantic
    ? undefined
    : await suggestSemanticContext(fs, aiw, title, services.embeddingProvider);
  const mapSection = skipMap ? undefined : suggestRepoMapContext(fs, aiw, title);
  fs.write(
    path,
    `# ${title}\n\n## Reproduction\n\n- Command: \`<command that reproduces the bug>\`\n- Observed: <what actually happens>\n\n## Expected\n\n- <the correct behavior>\n\n## Root Cause\n\n- <evidence-backed cause, file:line when known>\n\n## Scope\n\n- In scope: <files and behavior this fix touches>\n- Out of scope: <explicitly excluded>\n${contextSection ?? ""}${mapSection ?? ""}`,
  );
  return { exitCode: 0, output: `Diagnosis artifact created: ${path}` };
}

function handleAssess({ args, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  assertStageReady(aiw, fs, "assessment");
  const title =
    args.find((argument) => argument.startsWith("--title="))?.slice(8) || "Untitled Assessment";
  const path = stageArtifactWritePath(fs, aiw, "assessment");
  fs.write(
    path,
    `# ${title}\n\n## Evidence\n\n- <attributed evidence: source, finding>\n\n## Outcome\n\ngo | clarify | stop\n\n## Rationale\n\n- <why this outcome follows from the evidence>\n\n## Next Step\n\n- <go: recommended feature scope · clarify: the open questions · stop: conditions that would reopen>\n`,
  );
  return { exitCode: 0, output: `Assessment artifact created: ${path}` };
}

function handleCapabilities({ args }: CommandContext): CommandResult {
  const rawTarget = args.find((arg) => arg.startsWith("--target="))?.slice(9) ?? "universal";
  return { exitCode: 0, output: serializeAdapterCapabilities(normalizeTarget(rawTarget)) };
}

export const sddArtifactsCommands: Record<string, CommandHandler> = {
  brainstorm: handleBrainstorm,
  prd: handlePrd,
  pr: handlePr,
  spec: handleSpec,
  adr: handleAdr,
  plan: handlePlan,
  verify: handleVerify,
  trace: handleTrace,
  digest: handleDigest,
  diagnosis: handleDiagnosis,
  assess: handleAssess,
  risk: handleRisk,
  gate: handleGate,
  "self-validate": handleSelfValidate,
  capabilities: handleCapabilities,
};
