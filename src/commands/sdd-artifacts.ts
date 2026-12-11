import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { normalizeTarget } from "../adapters/adapter.js";
import { serializeAdapterCapabilities } from "../adapters/adapter-contract.js";
import { resolveStageArtifact } from "../sdd/artifact-paths.js";
import { parseProjectProfile } from "../intelligence/profile.js";
import { resolveScopedVerificationCommands } from "../intelligence/workspaces.js";
import {
  detectRunner,
  persistRawCheckLog,
  trimCommandOutput,
  type TrimmedOutputReport,
  type TrimRunner,
} from "../sdd/output-trimmer.js";
import { BlockingError, describeBlockingReason } from "../core/blocking-reasons.js";
import { debugLog } from "../core/debug.js";
import {
  buildEvidenceTriageRequest,
  buildFindingsTriageRequest,
  createOllamaDecisionProvider,
  loadDecisionConfig,
  parseReviewFindings,
} from "../models/decision.js";
import { composeWorkflowPrSummary, nodeGitHubBridge } from "../intelligence/github-bridge.js";
import { suggestRepoMapContext } from "../intelligence/repo-map.js";
import {
  buildStageDigestContext,
  computeDigestSavings,
  digestFreshness,
  digestPath,
  formatDigestLine,
  UPSTREAM_DIGEST_STAGES,
} from "../sdd/digest.js";
import {
  APPROVAL_STAGES,
  beginStageApproval,
  effectiveLane,
  processStages,
  recordPendingScopeEscalation,
  serializeApprovalLedger,
  stageDefinition,
  stageFingerprint,
  validateTaskTicket,
} from "../sdd/human-approval.js";
import { evaluateDeterministicScope, loadAdaptiveScopeConfig } from "../sdd/adaptive-scope.js";
import {
  forecastIntegration,
  parseOrchestrationPlan,
  parseOrchestrationResults,
} from "../orchestration/engine.js";
import {
  evaluateQualityGate,
  triageAdvisories,
  type QualityGateStage,
} from "../sdd/quality-gates.js";
import { collectWorkingTreeChanges, hasCoveringTest, runRiskAssess } from "../sdd/risk-assess.js";
import { serializeSelfValidationEvidence, validateTicketId } from "../sdd/self-validation.js";
import { suggestSemanticContext } from "../models/semantic.js";
import { buildTraceabilityGraph, serializeTraceabilityGraph } from "../sdd/traceability.js";
import type { CommandResult, HumanApprovalStage } from "../core/types.js";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import { nodeCommandExecutor } from "../packages/vercel-skills.js";
import { formatConfidence, formatNoul, installationRequired } from "./shared.js";
import type { CommandContext, CommandHandler } from "./types.js";
import {
  activeWorkflowId,
  approvalArtifactPath,
  assertStageReady,
  compareVerificationPairs,
  nextAdrStamp,
  readActiveWorkflow,
  readWorkflowState,
  recordObserveDecision,
  stageArtifactWritePath,
} from "../sdd/workflow-state.js";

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
  // Unix-time (ms) default: chronological sequence, collision-resistant.
  // A monotonic guard guarantees distinct ids even within the same
  // millisecond; same-ms creations bump until the path is free.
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

const VALID_TRIM_RUNNERS = new Set<string>([
  "vitest",
  "jest",
  "node-test",
  "pytest",
  "go-test",
  "eslint",
  "tsc",
  "generic",
]);

function executeTrimmedCheck(
  root: string,
  aiw: string,
  fs: CommandContext["fs"],
  command: string,
  logLabel: string,
  options: { runner?: TrimRunner } = {},
): { exitCode: number; rawOutput: string; report: TrimmedOutputReport } {
  const isWin = process.platform === "win32";
  const result = spawnSync(isWin ? "cmd.exe" : "sh", [isWin ? "/c" : "-c", command], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  const exitCode = typeof result.status === "number" ? result.status : 1;
  const rawOutput = [result.stdout ?? "", result.stderr ?? ""].filter(Boolean).join("\n");
  const inferredRunner = options.runner ?? detectRunner(command, rawOutput);
  let rawLogPath: string | undefined;
  try {
    rawLogPath = persistRawCheckLog(fs, aiw, `${logLabel}-${inferredRunner}`, rawOutput);
  } catch {
    // Best-effort log persistence when `.aiw/` is unavailable.
  }
  const report = trimCommandOutput(rawOutput, {
    command,
    runner: inferredRunner,
    exitCode,
    ...(rawLogPath ? { rawLogPath } : {}),
  });
  return { exitCode, rawOutput, report };
}

function handleVerify({ args, root, aiw, fs }: CommandContext): CommandResult {
  const cmdArg = args
    .find((arg) => arg.startsWith("--cmd="))
    ?.slice(6)
    ?.trim();
  const runDetected = args.includes("--run");
  const allPackages = args.includes("--all-packages");
  const useRaw = args.includes("--raw");
  const json = args.includes("--json");
  const runnerRaw = args
    .find((arg) => arg.startsWith("--runner="))
    ?.slice(9)
    ?.trim();
  if (runnerRaw && !VALID_TRIM_RUNNERS.has(runnerRaw)) {
    return {
      exitCode: 1,
      error: `Unknown --runner value: ${runnerRaw} (expected ${[...VALID_TRIM_RUNNERS].join(", ")})`,
    };
  }
  const runner = runnerRaw as TrimRunner | undefined;

  if (cmdArg || runDetected) {
    type PlannedCheck = { command: string; cwd: string; label: string; packagePath?: string };
    const checks: PlannedCheck[] = [];
    if (cmdArg) {
      checks.push({ command: cmdArg, cwd: root, label: "verify" });
    } else {
      const profilePath = join(aiw, "profile.yml");
      if (fs.exists(profilePath)) {
        try {
          const profile = parseProjectProfile(fs.read(profilePath));
          const changed = collectWorkingTreeChanges(root) ?? [];
          const scoped = resolveScopedVerificationCommands(root, profile, changed, { allPackages });
          if (scoped && scoped.length > 0) {
            checks.push(...scoped);
          } else {
            if (profile.testing?.command) {
              checks.push({ command: profile.testing.command, cwd: root, label: "verify-test" });
            }
            if (profile.quality.linter?.command) {
              checks.push({
                command: profile.quality.linter.command,
                cwd: root,
                label: "verify-lint",
              });
            }
          }
        } catch {
          // Fall back to npm test below.
        }
      }
      if (checks.length === 0) checks.push({ command: "npm test", cwd: root, label: "verify" });
    }

    const reports: Array<TrimmedOutputReport & { packagePath?: string }> = [];
    const rawChunks: string[] = [];
    let failed = false;
    for (let i = 0; i < checks.length; i += 1) {
      const check = checks[i];
      const exec = executeTrimmedCheck(
        check.cwd,
        aiw,
        fs,
        check.command,
        checks.length === 1 ? "verify" : check.label || `verify-${i + 1}`,
        { ...(runner ? { runner } : {}) },
      );
      reports.push({
        ...exec.report,
        ...(check.packagePath ? { packagePath: check.packagePath } : {}),
      });
      rawChunks.push(exec.rawOutput);
      if (exec.exitCode !== 0) failed = true;
    }

    const scopedPackages = [
      ...new Set(reports.map((r) => r.packagePath).filter((p): p is string => Boolean(p))),
    ];
    if (json) {
      const payload =
        reports.length === 1 && scopedPackages.length === 0
          ? reports[0]
          : {
              passed: !failed,
              ...(scopedPackages.length > 0 ? { scopedPackages } : {}),
              checks: reports,
            };
      const serialized = JSON.stringify(payload, null, 2);
      return failed
        ? { exitCode: 1, output: serialized, error: `Verification command failed.` }
        : { exitCode: 0, output: serialized };
    }
    const output = useRaw
      ? rawChunks.join("\n---\n")
      : reports
          .map((r) => (r.packagePath ? `[pkg: ${r.packagePath}]\n${r.formatted}` : r.formatted))
          .join("\n\n");
    return failed
      ? { exitCode: 1, output, error: reports.find((r) => !r.passed)?.formatted ?? output }
      : { exitCode: 0, output };
  }

  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  assertStageReady(aiw, fs, "verification");
  const specPath = resolveStageArtifact(fs, aiw, "specification", activeWorkflowId(fs, aiw)).path;
  const planPath = resolveStageArtifact(fs, aiw, "plan", activeWorkflowId(fs, aiw)).path;
  const issues: string[] = [];
  let regressionNotice: string | undefined;
  let specification = "";
  if (!fs.exists(specPath)) issues.push("Specification artifact is missing.");
  else {
    specification = fs.read(specPath);
    if (!specification.toLowerCase().includes("acceptance criteria"))
      issues.push("Requirements have no acceptance criteria.");
  }
  if (!fs.exists(planPath)) issues.push("Implementation plan is missing.");
  else {
    const plan = fs.read(planPath);
    if (!plan.includes("Validation"))
      issues.push("Requirements have no linked validation commands.");
    const requirements = [...new Set([...specification.matchAll(/REQ-\d+/g)].map(String))];
    const uncovered = requirements.filter((requirement) => !plan.includes(requirement));
    if (uncovered.length > 0) issues.push(`Untested requirements: ${uncovered.join(", ")}.`);
    const validationCount = (plan.match(/Validation:/g) ?? []).length;
    const regressionCount = (plan.match(/Regression:/g) ?? []).length;
    regressionNotice =
      validationCount > regressionCount
        ? `${validationCount - regressionCount} of ${validationCount} plan tasks declare no regression coverage for touched existing behavior.`
        : undefined;
  }
  return issues.length
    ? { exitCode: 1, error: `Verification failed: ${issues.join(" ")}` }
    : {
        exitCode: 0,
        output:
          "Verification passed: requirements have acceptance criteria and validation coverage." +
          (regressionNotice ? ` Advisory: ${regressionNotice}` : ""),
      };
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

async function handleRisk({ args, root, fs, services }: CommandContext): Promise<CommandResult> {
  if (args[1] !== "assess")
    return { exitCode: 1, error: "Usage: aiw risk assess [--base-ref=ref] [--json]" };
  return runRiskAssess(args.slice(2), root, fs, services.embeddingProvider);
}

async function handleGate({
  args,
  root,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const stage = args[1];
  if (!stage || !APPROVAL_STAGES.includes(stage as HumanApprovalStage))
    return {
      exitCode: 1,
      error: `Usage: aiw gate <${APPROVAL_STAGES.join("|")}>`,
    };
  const workflowStage = stage as HumanApprovalStage;
  const observe = args.slice(2).includes("--observe");
  const triageRequested = args.slice(2).includes("--triage");
  const compact = args.slice(2).includes("--compact");
  const cmdArg = args
    .slice(2)
    .find((arg) => arg.startsWith("--cmd="))
    ?.slice(6)
    ?.trim();
  const useTrim = args.slice(2).includes("--trim") || compact || Boolean(cmdArg);
  if (!observe) assertStageReady(aiw, fs, workflowStage);
  const { session: gateSession, ledger: gateLedger } = readActiveWorkflow(aiw, fs);
  if (gateLedger.pendingEscalation && !observe) {
    throw new BlockingError(
      describeBlockingReason("lane_escalation_required", {
        stage,
        detail: `Adaptive scope escalation awaits human decision (${gateLedger.pendingEscalation.reasons.join("; ")}). Run \`aiw scope accept\` to apply proposed stages (${gateLedger.pendingEscalation.suggestedStages.join(", ")}) or \`aiw scope keep --reason="..."\` to continue on the current plan.`,
      }),
    );
  }
  const stageRecord = gateLedger.stages[workflowStage];
  if (stageRecord?.escalated && !observe)
    throw new BlockingError(
      describeBlockingReason("stage_escalated", {
        stage,
        detail: `Stage ${stage} is escalated after ${stageRecord.rejectionCount} consecutive rejection(s). The gate is blocked until a human records an explicit decision: approve a revision as-is, or authorize a new attempt with aiw resolve --stage=${stage}. Rejections so far: ${(stageRecord.rejectionReasons ?? []).join(" | ")}`,
      }),
    );
  const artifactPath = approvalArtifactPath(fs, aiw, workflowStage);
  if (!artifactPath || !fs.exists(artifactPath))
    throw new BlockingError(
      describeBlockingReason("gate_evidence_missing", {
        stage,
        artifactPath: stageArtifactWritePath(fs, aiw, workflowStage),
        detail: `Quality gate blocked: required evidence is missing for ${stage}.`,
      }),
    );
  const hasQualityGate = stageDefinition(workflowStage).requiresQualityGate;
  const gateIssues = hasQualityGate
    ? evaluateQualityGate(stage as QualityGateStage, fs.read(artifactPath))
    : [];
  // REQ-004: ADR links declared by the design must exist on disk.
  if (workflowStage === "technical-design")
    for (const match of fs.read(artifactPath).matchAll(/\.context\/adrs\/(ADR-[^\s)]+\.md)/g)) {
      const adrPath = join(root, ".context/adrs", match[1]);
      if (!fs.exists(adrPath))
        gateIssues.push(`Consequential decision links a missing ADR file: ${match[1]}`);
    }
  // REQ-001 (AIW-002): auto-consume the orchestration merge forecast for
  // the PR stage — but only from a plan whose task branches match the PR
  // report's declared branch; recorded evidence remains the fallback.
  if (workflowStage === "pr") {
    const checkpointDir = join(aiw, "checkpoints");
    const orchestrationFiles = (fs.list?.(checkpointDir) ?? []).filter(
      (file) => file.startsWith("orchestration-") && file.endsWith(".yml"),
    );
    if (orchestrationFiles.length > 0) {
      // The declared feature branch, e.g. "feature/x → main" or "aiw/plan1/TASK-001".
      const branchSection = fs
        .read(artifactPath)
        .match(/^## Branch\s*$([\s\S]*?)(?=^## |(?![\s\S]))/im)?.[1]
        ?.trim();
      const declaredBranch = branchSection?.split(/[\n\u2192]/)[0]?.trim() ?? "";
      const planIds = orchestrationFiles
        .map((file) => /^orchestration-([a-z0-9-]+)\.yml$/.exec(file)?.[1])
        .filter((id): id is string => Boolean(id));
      const planCandidates = [
        ...(fs.exists(join(root, "orchestration.yml"))
          ? [parseOrchestrationPlan(fs.read(join(root, "orchestration.yml")))]
          : []),
        ...planIds.flatMap((id) => {
          const planPath = join(root, `orchestration-${id}.yml`);
          if (!fs.exists(planPath)) return [];
          try {
            return [parseOrchestrationPlan(fs.read(planPath))];
          } catch {
            return [];
          }
        }),
      ];
      for (const plan of planCandidates) {
        // Only consume the plan whose task branches relate to the PR's branch.
        if (declaredBranch && !declaredBranch.startsWith(`aiw/${plan.id}/`)) continue;
        const checkpoint = orchestrationFiles.find(
          (file) => file === `orchestration-${plan.id}.yml`,
        );
        if (!checkpoint) continue;
        try {
          const results = parseOrchestrationResults(fs.read(join(checkpointDir, checkpoint)));
          const forecast = forecastIntegration(root, plan, results);
          const conflicts = forecast.filter((line) => line.state === "conflict");
          if (conflicts.length > 0)
            gateIssues.push(
              `Orchestration merge forecast reports conflicts: ${conflicts
                .map((line) => `${line.taskId} (${(line.conflicts ?? []).join(", ")})`)
                .join("; ")}`,
            );
        } catch {
          // Not a git repository or the checkpoint drifted: fall back to recorded evidence.
        }
      }
    }
  }
  const pairIssues =
    hasQualityGate && (workflowStage === "implementation" || workflowStage === "verification")
      ? compareVerificationPairs(aiw, fs, workflowStage)
      : [];
  let checkReport: TrimmedOutputReport | undefined;
  if (cmdArg) {
    const exec = executeTrimmedCheck(root, aiw, fs, cmdArg, `gate-${workflowStage}`);
    checkReport = exec.report;
    if (exec.exitCode !== 0) {
      gateIssues.push(
        useTrim ? exec.report.formatted : `Check command failed (${cmdArg}):\n${exec.rawOutput}`,
      );
    }
  }
  if (observe) {
    const path = recordObserveDecision(
      aiw,
      fs,
      workflowStage,
      gateIssues.length + pairIssues.length === 0 ? "pass" : "fail",
      [...gateIssues, ...pairIssues],
    );
    const findings = [...gateIssues, ...pairIssues];
    return {
      exitCode: 0,
      output: compact
        ? `gate=${stage} | mode=observe | result=${findings.length ? "fail" : "pass"} | issues=${findings.length} | log=${path}`
        : `Observe mode: gate would ${findings.length ? `fail for ${stage} (${findings.length} issue(s))` : `pass for ${stage}`}. No workflow state was changed; run aiw gate ${stage} to record the real decision. Findings logged to ${path}.`,
    };
  }
  if (gateIssues.length)
    throw new BlockingError(
      describeBlockingReason("gate_incomplete", {
        stage,
        artifactPath,
        gateIssues,
        detail: `Quality gate blocked: ${gateIssues.join(" ")}`,
      }),
    );
  if (pairIssues.length)
    throw new BlockingError(
      describeBlockingReason("gate_incomplete", {
        stage,
        artifactPath,
        gateIssues: pairIssues,
        detail: `Quality gate blocked: ${pairIssues.join(" ")}`,
      }),
    );
  const { ledger } = readActiveWorkflow(aiw, fs);
  const artifactContent = fs.read(artifactPath);
  const advisories = hasQualityGate
    ? triageAdvisories(stage as QualityGateStage, artifactContent)
    : [];
  if (triageRequested && (workflowStage === "verification" || workflowStage === "review")) {
    const decisionConfig = loadDecisionConfig(fs, aiw);
    if (!decisionConfig?.enabled) {
      advisories.push(
        "Advisory decision triage skipped: decision model is disabled in .aiw/settings.yml.",
      );
    } else {
      const provider = services.decisionProvider ?? createOllamaDecisionProvider(decisionConfig);
      try {
        if (!(await provider.available())) {
          advisories.push(
            `Advisory decision triage skipped: model ${decisionConfig.model} is not available at ${decisionConfig.baseUrl}.`,
          );
        } else if (workflowStage === "verification") {
          const decision = await provider.decide(buildEvidenceTriageRequest(artifactContent));
          advisories.push(
            `Advisory decision triage (never replaces human approval): gate=${decision.answers.gate?.choice ?? "unknown"} (confidence ${formatConfidence(decision.answers.gate?.confidence)}), evidence_complete=${formatNoul(decision.answers.evidence_complete?.noul)}.`,
          );
        } else {
          const findings = parseReviewFindings(artifactContent);
          const severeFindings = findings.filter(
            (finding) => finding.severity.toLowerCase() === "severe",
          );
          if (severeFindings.length > 0) {
            const decision = await provider.decide(buildFindingsTriageRequest(findings));
            const summary = severeFindings
              .map(
                (finding) => `${finding.id}=${decision.answers[finding.id]?.choice ?? "unclear"}`,
              )
              .join(", ");
            advisories.push(
              `Advisory decision triage (refuter still owns corroboration): ${summary}.`,
            );
          } else {
            advisories.push("Advisory decision triage: no severe findings to triage.");
          }
        }
      } catch (error) {
        debugLog("models", `gate --triage degraded for ${workflowStage}`, error);
        advisories.push(
          `Advisory decision triage degraded: ${error instanceof Error ? error.message : String(error)}.`,
        );
      }
    }
  }
  if (checkReport && checkReport.passed) {
    advisories.push(`Check passed: ${checkReport.summary}`);
  }
  let updated = beginStageApproval(ledger, workflowStage, {
    artifactHash: stageFingerprint(artifactContent),
    qualityGate: hasQualityGate ? "passed" : "not-applicable",
    updatedAt: new Date().toISOString(),
  });
  if (
    effectiveLane(gateSession) === "adaptive" &&
    (workflowStage === "implementation" || workflowStage === "verification")
  ) {
    const liveChanges = collectWorkingTreeChanges(root) ?? [];
    if (liveChanges.length > 0) {
      const postEval = evaluateDeterministicScope(
        {
          phase: "post-edit",
          title: gateSession.title,
          files: liveChanges,
          hasCoveringTest: hasCoveringTest(root, fs),
          currentActiveStages: processStages(updated),
          acknowledgedScope: updated.acknowledgedScope,
        },
        loadAdaptiveScopeConfig(fs, aiw),
      );
      if (postEval.zone === "red" && postEval.suggestedStages.length > 0) {
        const now = new Date().toISOString();
        updated = recordPendingScopeEscalation(updated, {
          proposedAt: now,
          phase: "post-edit",
          zone: "red",
          evaluator: "deterministic",
          files: postEval.files,
          modules: postEval.modules,
          riskTier: postEval.riskTier,
          riskCategories: postEval.riskCategories,
          reasons: postEval.reasons,
          suggestedStages: postEval.suggestedStages,
          reviewDepth: postEval.reviewDepth,
          requiresPlanRevision: postEval.requiresPlanRevision,
        });
        advisories.push(
          `Adaptive scope escalation proposed (risk=${postEval.riskTier}, review=${postEval.reviewDepth}): ${postEval.reasons.join("; ")}. Run \`aiw scope accept\` to add [${postEval.suggestedStages.join(", ")}] or \`aiw scope keep --reason="..."\` to keep the current plan.`,
        );
      } else if (postEval.reviewDepth !== "none") {
        advisories.push(
          `Adaptive review guidance: risk=${postEval.riskTier} -> ${postEval.reviewDepth} review.`,
        );
      }
    }
  }
  fs.write(resolveWorkflowFiles(aiw, fs).ledgerPath, serializeApprovalLedger(updated));
  if (compact) {
    const line1 = [
      `gate=${stage}`,
      `result=${hasQualityGate ? "pass" : "recorded"}`,
      "approval=required",
      ...(advisories.length ? [`advisories=${advisories.length}`] : []),
      ...(updated.pendingEscalation ? ["escalation=pending"] : []),
    ].join(" | ");
    const line2 = updated.pendingEscalation
      ? `cmd: aiw scope accept | aiw scope keep --reason="..." (then aiw approve ${stage})`
      : `cmd: aiw approve ${stage}`;
    return { exitCode: 0, output: `${line1}\n${line2}` };
  }
  return {
    exitCode: 0,
    output: `${hasQualityGate ? `Quality gate passed for ${stage}.` : `Evidence recorded for ${stage}; no automated quality gate applies.`} Human approval is still required: run aiw approve ${stage}.${resolveStageArtifact(fs, aiw, workflowStage, activeWorkflowId(fs, aiw)).legacyFallback ? ` Advisory: ${stage} artifact read from the legacy fixed path; new writes go to the workflow-scoped path.` : ""}${advisories.length ? ` ${advisories.join(" ")}` : ""}`,
  };
}

async function handleSelfValidate({
  args,
  root,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const ticket = args.find((arg) => arg.startsWith("--ticket="))?.slice(9);
  if (!ticket) return { exitCode: 1, error: "Usage: aiw self-validate --ticket=TYPE-000" };
  validateTicketId(ticket);
  const requiredState = ["manifest.yml", "profile.yml", "lock.yml"];
  const missing = requiredState.filter((path) => !fs.exists(join(aiw, path)));
  if (missing.length)
    return { exitCode: 1, error: `Self-validation state is missing: ${missing.join(", ")}` };
  const result = await (services.selfValidation ?? nodeCommandExecutor).execute([
    "npm",
    "--prefix",
    root,
    "run",
    "check",
  ]);
  const generatedRoot = join(aiw, "generated");
  const generatedArtifacts = (fs.listFiles?.(generatedRoot) ?? []).map(
    (path) => `.aiw/generated/${path}`,
  );
  const evidencePath = join(aiw, `checkpoints/self-validation-${ticket.toLowerCase()}.yml`);
  fs.write(
    evidencePath,
    serializeSelfValidationEvidence({
      ticket,
      command: "npm run check",
      exitCode: result.exitCode,
      requiredState: requiredState.map((path) => `.aiw/${path}`),
      generatedArtifacts,
    }),
  );
  return result.exitCode === 0
    ? { exitCode: 0, output: `Self-validation passed: ${evidencePath}` }
    : { exitCode: 1, error: `Self-validation failed: ${result.stdout}` };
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
