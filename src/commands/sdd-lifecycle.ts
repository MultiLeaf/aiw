import { join } from "node:path";
import { BlockingError, describeBlockingReason } from "../core/blocking-reasons.js";
import type { CommandResult, HumanApprovalStage } from "../core/types.js";
import { digestPath, extractDigest, serializeDigest } from "../sdd/digest.js";
import {
  APPROVAL_STAGES,
  approveStage,
  effectiveLane,
  invalidateStageAndDescendants,
  rejectStage,
  rejectionBudgetFor,
  serializeApprovalLedger,
  skipOptionalStage,
  stageFingerprint,
} from "../sdd/human-approval.js";
import {
  formatNextStep,
  formatNextStepCompact,
  resolveNextStep,
} from "../sdd/workflow-lifecycle.js";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import {
  approvalArtifactPath,
  readActiveWorkflow,
  stageArtifactWritePath,
} from "../sdd/workflow-state.js";
import { formatNextDriftHint } from "../packages/update-checker.js";
import { runNextStep } from "./next-runner.js";
import { handleScope } from "./scope-cmd.js";
import { parseNamedOptions } from "./shared.js";
import { handleTask } from "./task-cmd.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { runAutoUpdateCheck } from "./update-cmd.js";
import { handleWorkflow } from "./workflow-cmd.js";

function handleApprovalDecision(
  command: "approve" | "reject" | "skip",
  { args, aiw, fs }: CommandContext,
): CommandResult {
  const stage = args[1];
  if (!stage || !APPROVAL_STAGES.includes(stage as HumanApprovalStage))
    return { exitCode: 1, error: `Usage: aiw ${command} <workflow-stage> [options]` };
  const rest = args.slice(2).filter((argument) => argument !== "--json");
  const { ledgerPath } = resolveWorkflowFiles(aiw, fs);
  const { session, ledger } = readActiveWorkflow(aiw, fs);
  if (effectiveLane(session) === "light")
    throw new BlockingError(
      describeBlockingReason("lane_escalation_required", {
        detail: `Light-lane workflow ${session.workflowId} does not approve stages; escalate to the full lane to continue.`,
      }),
    );
  const workflowStage = stage as HumanApprovalStage;
  if (command === "skip") {
    const options = parseNamedOptions(rest, ["reason"]);
    if (!options?.reason)
      return {
        exitCode: 1,
        error: "Usage: aiw skip <optional-stage> --reason=human-approved-reason",
      };
    const updated = skipOptionalStage(ledger, workflowStage, {
      reason: options.reason,
      humanAccepted: true,
      updatedAt: new Date().toISOString(),
    });
    fs.write(ledgerPath, serializeApprovalLedger(updated));
    return { exitCode: 0, output: `Human-approved skip recorded for ${workflowStage}.` };
  }
  const artifact = approvalArtifactPath(fs, aiw, workflowStage);
  if (!artifact || !fs.exists(artifact))
    throw new BlockingError(
      describeBlockingReason("approval_evidence_missing", {
        stage: workflowStage,
        artifactPath: stageArtifactWritePath(fs, aiw, workflowStage),
        detail: `Approval evidence is missing for ${workflowStage}.`,
      }),
    );
  const artifactHash = stageFingerprint(fs.read(artifact));
  if (command === "approve") {
    if (ledger.stages[workflowStage]?.artifactHash !== artifactHash) {
      const invalidated = invalidateStageAndDescendants(
        ledger,
        workflowStage,
        new Date().toISOString(),
      );
      fs.write(ledgerPath, serializeApprovalLedger(invalidated));
      const existing = ledger.stages[workflowStage];
      if (existing)
        throw new BlockingError(
          describeBlockingReason("approval_stale", {
            stage: workflowStage,
            artifactPath: artifact,
            detail: `The ${workflowStage} artifact changed after review; its approval is stale. Rerun the quality gate and request approval again.`,
          }),
        );
      throw new BlockingError(
        describeBlockingReason("approval_gate_missing", {
          stage: workflowStage,
          artifactPath: artifact,
          detail: `No passing quality gate recorded for ${workflowStage}. Run aiw gate ${workflowStage} before approving.`,
        }),
      );
    }
    const updated = approveStage(ledger, workflowStage, {
      artifactHash,
      updatedAt: new Date().toISOString(),
    });
    fs.write(ledgerPath, serializeApprovalLedger(updated));
    fs.mkdir(join(aiw, "digests"));
    fs.write(
      digestPath(aiw, workflowStage),
      serializeDigest(extractDigest(workflowStage, fs.read(artifact), artifactHash)),
    );
    return {
      exitCode: 0,
      output: `Human approval recorded for ${workflowStage}. Digest available: aiw digest --stage=${workflowStage}`,
    };
  }
  const options = parseNamedOptions(rest, ["reason"]);
  if (!options?.reason)
    return { exitCode: 1, error: "Usage: aiw reject <stage> --reason=human-feedback" };
  const updated = rejectStage(ledger, workflowStage, options.reason, new Date().toISOString());
  fs.write(ledgerPath, serializeApprovalLedger(updated));
  const updatedRecord = updated.stages[workflowStage];
  const budget = rejectionBudgetFor(ledger);
  const escalation = updatedRecord?.escalated
    ? `\nEscalation: ${workflowStage} has now been rejected ${updatedRecord.rejectionCount} consecutive time(s) (budget ${budget}). Further gates for this stage are blocked until you either approve a revision or authorize a new attempt with aiw resolve --stage=${workflowStage}. Rejection reasons: ${(updatedRecord.rejectionReasons ?? []).join(" | ")}`
    : `\nRejection ${updatedRecord?.rejectionCount ?? 1} of ${budget} for ${workflowStage} before escalation.`;
  return {
    exitCode: 0,
    output: `Human rejection recorded for ${workflowStage}. Revise this stage.${escalation}`,
  };
}

async function handleNext(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs } = ctx;
  const flags = args.slice(1);
  const jsonOutput = flags.includes("--json");
  const compactOutput = flags.includes("--compact");
  const runFlag = flags.includes("--run");
  const dryRunFlag = flags.includes("--dry-run");
  const noUpdateCheck = flags.includes("--no-update-check");
  const extra = flags.filter(
    (argument) =>
      argument !== "--json" &&
      argument !== "--compact" &&
      argument !== "--run" &&
      argument !== "--dry-run" &&
      argument !== "--no-update-check",
  );
  if (extra.length > 0 || (dryRunFlag && !runFlag)) {
    return {
      exitCode: 1,
      error: "Usage: aiw next [--run [--dry-run]] [--compact] [--json] [--no-update-check]",
    };
  }
  if (runFlag) {
    return await runNextStep(ctx, { dryRun: dryRunFlag, json: jsonOutput });
  }
  const advice = resolveNextStep(fs, root, aiw);
  if (jsonOutput) {
    return { exitCode: 0, output: JSON.stringify(advice, null, 2) };
  }
  let driftHint: string | undefined;
  if (!noUpdateCheck && advice.state !== "not-installed") {
    try {
      const report = await runAutoUpdateCheck(ctx, { offlineOnly: true });
      driftHint = formatNextDriftHint(report);
    } catch {
      // Non-fatal: drift hints must never disrupt `aiw next`.
    }
  }
  const base = compactOutput ? formatNextStepCompact(advice) : formatNextStep(advice);
  return {
    exitCode: 0,
    output: driftHint ? `${base}\n${driftHint}` : base,
  };
}

export const sddLifecycleCommands: Record<string, CommandHandler> = {
  next: handleNext,
  scope: handleScope,
  task: handleTask,
  workflow: handleWorkflow,
  approve: (ctx: CommandContext): CommandResult => handleApprovalDecision("approve", ctx),
  reject: (ctx: CommandContext): CommandResult => handleApprovalDecision("reject", ctx),
  skip: (ctx: CommandContext): CommandResult => handleApprovalDecision("skip", ctx),
};
