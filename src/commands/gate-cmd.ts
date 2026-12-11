import { join } from "node:path";
import { BlockingError, describeBlockingReason } from "../core/blocking-reasons.js";
import { debugLog } from "../core/debug.js";
import type { CommandResult, HumanApprovalStage } from "../core/types.js";
import {
  buildEvidenceTriageRequest,
  buildFindingsTriageRequest,
  createOllamaDecisionProvider,
  loadDecisionConfig,
  parseReviewFindings,
} from "../models/decision.js";
import {
  forecastIntegration,
  parseOrchestrationPlan,
  parseOrchestrationResults,
} from "../orchestration/engine.js";
import { evaluateDeterministicScope, loadAdaptiveScopeConfig } from "../sdd/adaptive-scope.js";
import { resolveStageArtifact } from "../sdd/artifact-paths.js";
import {
  APPROVAL_STAGES,
  beginStageApproval,
  effectiveLane,
  processStages,
  recordPendingScopeEscalation,
  serializeApprovalLedger,
  stageDefinition,
  stageFingerprint,
} from "../sdd/human-approval.js";
import type { TrimmedOutputReport } from "../sdd/output-trimmer.js";
import {
  evaluateQualityGate,
  triageAdvisories,
  type QualityGateStage,
} from "../sdd/quality-gates.js";
import { collectWorkingTreeChanges, hasCoveringTest } from "../sdd/risk-assess.js";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import {
  activeWorkflowId,
  approvalArtifactPath,
  assertStageReady,
  compareVerificationPairs,
  readActiveWorkflow,
  recordObserveDecision,
  stageArtifactWritePath,
} from "../sdd/workflow-state.js";
import { formatConfidence, formatNoul, installationRequired } from "./shared.js";
import type { CommandContext } from "./types.js";
import { executeTrimmedCheck } from "./verify-cmd.js";

export async function handleGate({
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
