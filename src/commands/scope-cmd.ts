import { join } from "node:path";
import type { CommandResult } from "../core/types.js";
import {
  computeBlastRadius,
  loadRepoMap,
  type RepoMapBlastRadius,
} from "../intelligence/repo-map.js";
import { createOllamaDecisionProvider, loadDecisionConfig } from "../models/decision.js";
import {
  evaluateAdaptiveScope,
  loadAdaptiveScopeConfig,
  type AdaptiveScopeEvaluation,
} from "../sdd/adaptive-scope.js";
import { buildStageDigestContext, UPSTREAM_DIGEST_STAGES } from "../sdd/digest.js";
import {
  acceptScopeEscalation,
  effectiveLane,
  keepCurrentScope,
  parseApprovalLedger,
  processStages,
  recordPendingScopeEscalation,
  serializeApprovalLedger,
  type AdaptiveScopePhase,
} from "../sdd/human-approval.js";
import { collectWorkingTreeChanges, hasCoveringTest } from "../sdd/risk-assess.js";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import { approvalArtifactPath, readActiveWorkflow } from "../sdd/workflow-state.js";
import { installationRequired, parseNamedOptions } from "./shared.js";
import type { CommandContext } from "./types.js";

const USAGE =
  "Usage: aiw scope check [--phase=intake|pre-edit|post-edit] [--files=a.ts,b.ts] [--title=text] [--test-failures=N] [--no-decision] [--no-subagent] [--no-digests] [--record] [--compact] [--json] | aiw scope accept [--reason=text] [--json] | aiw scope keep --reason=text [--json]";

const VALID_PHASES = new Set<AdaptiveScopePhase>(["intake", "pre-edit", "post-edit"]);

function formatScopeEvaluationCompact(
  evaluation: AdaptiveScopeEvaluation,
  recorded: boolean,
  blastRadius?: RepoMapBlastRadius,
): string {
  const line1 = [
    `scope=${evaluation.phase}`,
    `zone=${evaluation.zone}`,
    `action=${evaluation.action}`,
    `eval=${evaluation.evaluator}`,
    `files=${evaluation.nonTestFiles.length}/${evaluation.files.length}`,
    `mods=${evaluation.modules.length}`,
    `risk=${evaluation.riskTier}`,
    `review=${evaluation.reviewDepth}`,
    ...(blastRadius
      ? [
          `blast=${blastRadius.dependentModules.length}m/${blastRadius.dependentFiles.length}f`,
          ...(blastRadius.crossPackage
            ? [
                `pkgs=${blastRadius.directPackages?.length ?? 0}+${blastRadius.dependentPackages?.length ?? 0}`,
              ]
            : []),
        ]
      : []),
  ].join(" | ");
  if (evaluation.action === "propose_escalation") {
    const line2 = [
      `escalate=[${evaluation.suggestedStages.join(",")}]`,
      `recorded=${recorded ? "yes" : "no"}`,
      'decide: aiw scope accept | aiw scope keep --reason="..."',
    ].join(" | ");
    return `${line1}\n${line2}`;
  }
  if (evaluation.action === "delegate_fast_assessor" && evaluation.fastAssessor) {
    return `${line1}\ndelegate=${evaluation.fastAssessor.agentId}(${evaluation.fastAssessor.modelTier}) | fallback=--no-subagent`;
  }
  return line1;
}

function formatScopeEvaluation(
  evaluation: AdaptiveScopeEvaluation,
  recorded: boolean,
  blastRadius?: RepoMapBlastRadius,
): string {
  const lines = [
    `Adaptive scope check (${evaluation.phase}): zone=${evaluation.zone} | action=${evaluation.action} | evaluator=${evaluation.evaluator}`,
    `  footprint: ${evaluation.nonTestFiles.length} source file(s) (${evaluation.files.length} total) across ${evaluation.modules.length} module(s)${evaluation.modules.length ? ` [${evaluation.modules.join(", ")}]` : ""}`,
    `  risk: ${evaluation.riskTier}${evaluation.riskCategories.length ? ` (${evaluation.riskCategories.join(", ")})` : ""} | review depth: ${evaluation.reviewDepth}`,
    ...(blastRadius ? [`  ${blastRadius.summary}`] : []),
  ];
  if (evaluation.reasons.length > 0) {
    lines.push("  reasons:");
    for (const reason of evaluation.reasons) lines.push(`    - ${reason}`);
  }
  if (evaluation.suggestedStages.length > 0) {
    lines.push(`  proposed stages: ${evaluation.suggestedStages.join(", ")}`);
  }
  if (evaluation.requiresPlanRevision) {
    lines.push("  plan revision: recommended before further edits");
  }
  if (evaluation.action === "propose_escalation") {
    lines.push(
      recorded
        ? "  status: paused for human scope decision (recorded on active workflow ledger)."
        : "  status: escalation proposed (human confirmation required).",
    );
    lines.push(
      '  decide: `aiw scope accept` (apply proposed stages & review plan) OR `aiw scope keep --reason="<why>"` (keep current plan without escalating).',
    );
  } else if (evaluation.action === "delegate_fast_assessor" && evaluation.fastAssessor) {
    lines.push(
      `  next: delegate gray-zone triage to read-only agent \`${evaluation.fastAssessor.agentId}\` (modelTier: ${evaluation.fastAssessor.modelTier}), or rerun with \`--no-subagent\` to ask the human directly.`,
    );
  } else {
    lines.push("  status: clear to continue on the current plan.");
  }
  return lines.join("\n");
}

export async function handleScope(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs, services } = ctx;
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();

  const action = args[1];
  const rest = args.slice(2);
  const jsonOutput = rest.includes("--json");
  const compactOutput = rest.includes("--compact");

  if (action === "check") {
    const noDecision = rest.includes("--no-decision");
    const noSubagent = rest.includes("--no-subagent");
    const noDigests = rest.includes("--no-digests");
    const forceRecord = rest.includes("--record");
    const namedArgs = rest.filter(
      (arg) =>
        arg !== "--json" &&
        arg !== "--compact" &&
        arg !== "--no-decision" &&
        arg !== "--no-subagent" &&
        arg !== "--no-digests" &&
        arg !== "--record",
    );
    const options = parseNamedOptions(namedArgs, [
      "phase",
      "files",
      "title",
      "description",
      "diff-summary",
      "test-failures",
    ]);
    if (!options) return { exitCode: 1, error: USAGE };

    if (options.phase !== undefined && !VALID_PHASES.has(options.phase as AdaptiveScopePhase)) {
      return {
        exitCode: 1,
        error: "Invalid --phase value. Expected one of: intake, pre-edit, post-edit.",
      };
    }

    let testFailures: number | undefined;
    if (options["test-failures"] !== undefined) {
      const parsed = Number(options["test-failures"]);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return { exitCode: 1, error: "--test-failures must be a non-negative integer." };
      }
      testFailures = parsed;
    }

    const explicitFiles = options.files
      ? options.files
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined;
    const gitFiles = explicitFiles ? undefined : (collectWorkingTreeChanges(root) ?? []);
    const files = explicitFiles ?? gitFiles ?? [];

    const phase: AdaptiveScopePhase =
      (options.phase as AdaptiveScopePhase | undefined) ??
      (explicitFiles !== undefined
        ? files.length > 0
          ? "pre-edit"
          : "intake"
        : files.length > 0
          ? "post-edit"
          : "intake");

    const { sessionPath, ledgerPath } = resolveWorkflowFiles(aiw, fs, { root });
    let activeSessionTitle: string | undefined;
    let currentActiveStages = undefined;
    let acknowledgedScope = undefined;
    let activeLane: "full" | "light" | "adaptive" | undefined;
    let activeLedger = undefined;

    if (fs.exists(sessionPath) && fs.exists(ledgerPath)) {
      try {
        const active = readActiveWorkflow(aiw, fs);
        activeSessionTitle = active.session.title;
        activeLane = effectiveLane(active.session);
        activeLedger = active.ledger;
        currentActiveStages = processStages(active.ledger);
        acknowledgedScope = active.ledger.acknowledgedScope;
      } catch {
        // Inactive or completed workflow: evaluate scope read-only without ledger state.
      }
    }

    const config = loadAdaptiveScopeConfig(fs, aiw);
    const decisionConfig = !noDecision ? loadDecisionConfig(fs, aiw) : undefined;
    const decisionProvider = noDecision
      ? undefined
      : (services.decisionProvider ??
        (decisionConfig?.enabled ? createOllamaDecisionProvider(decisionConfig) : undefined));

    const repoMap = files.length > 0 ? loadRepoMap(fs, aiw) : undefined;
    const blastRadius =
      repoMap && files.length > 0 ? computeBlastRadius(repoMap, files) : undefined;
    const digestContext = noDigests
      ? undefined
      : buildStageDigestContext(
          aiw,
          fs,
          UPSTREAM_DIGEST_STAGES.implementation ?? ["specification", "technical-design", "plan"],
          (stage) => approvalArtifactPath(fs, aiw, stage) ?? undefined,
          360,
        );
    const combinedDiffSummary = [
      options["diff-summary"],
      blastRadius?.summary,
      digestContext?.inline,
    ]
      .filter(Boolean)
      .join("\n");

    const evaluation = await evaluateAdaptiveScope(
      {
        phase,
        title: options.title ?? activeSessionTitle,
        description: options.description,
        diffSummary: combinedDiffSummary || undefined,
        files,
        hasCoveringTest: hasCoveringTest(root, fs),
        currentActiveStages,
        acknowledgedScope,
        testFailures,
        ...(blastRadius?.dependentPackages?.length
          ? { crossPackageDependents: blastRadius.dependentPackages }
          : {}),
      },
      {
        config,
        decisionProvider,
        harnessSupportsFastSubagent: !noSubagent,
      },
    );

    let recorded = false;
    if (
      evaluation.pendingEscalation &&
      activeLedger &&
      (forceRecord || activeLane === "adaptive")
    ) {
      const updated = recordPendingScopeEscalation(activeLedger, evaluation.pendingEscalation);
      fs.write(ledgerPath, serializeApprovalLedger(updated));
      recorded = true;
    }

    return {
      exitCode: 0,
      output: jsonOutput
        ? JSON.stringify(
            {
              ...evaluation,
              recorded,
              ...(blastRadius ? { blastRadius } : {}),
              ...(digestContext ? { upstreamDigests: digestContext.stages } : {}),
            },
            null,
            2,
          )
        : compactOutput
          ? formatScopeEvaluationCompact(evaluation, recorded, blastRadius)
          : formatScopeEvaluation(evaluation, recorded, blastRadius),
    };
  }

  if (action === "accept") {
    const options = parseNamedOptions(
      rest.filter((arg) => arg !== "--json"),
      ["reason"],
    );
    if (!options) return { exitCode: 1, error: USAGE };
    const { ledgerPath } = resolveWorkflowFiles(aiw, fs, { root });
    const { session, ledger } = readActiveWorkflow(aiw, fs);
    if (!ledger.pendingEscalation) {
      return {
        exitCode: 1,
        error: `Workflow ${session.workflowId} has no pending scope escalation to accept. Run \`aiw scope check\` first.`,
      };
    }
    const updated = acceptScopeEscalation(ledger, {
      updatedAt: new Date().toISOString(),
      reason: options.reason,
    });
    fs.write(ledgerPath, serializeApprovalLedger(updated));
    const latest = updated.scopeRevisions?.at(-1);
    const activeStages = processStages(updated);
    if (jsonOutput) {
      return {
        exitCode: 0,
        output: JSON.stringify(
          {
            workflowId: session.workflowId,
            action: "accepted",
            addedStages: latest?.addedStages ?? [],
            activeStages,
          },
          null,
          2,
        ),
      };
    }
    return {
      exitCode: 0,
      output:
        `Scope escalation accepted for workflow ${session.workflowId}.\n` +
        `Added stages: ${latest?.addedStages?.join(", ") || "none (already active)"}\n` +
        `Active stage sequence: ${activeStages.join(" -> ")}\n` +
        "Run `aiw next` to continue with the updated plan.",
    };
  }

  if (action === "keep") {
    const options = parseNamedOptions(
      rest.filter((arg) => arg !== "--json"),
      ["reason"],
    );
    if (!options?.reason?.trim()) {
      return {
        exitCode: 1,
        error: 'Usage: aiw scope keep --reason="<why current plan remains sufficient>" [--json]',
      };
    }
    const { ledgerPath } = resolveWorkflowFiles(aiw, fs, { root });
    const { session, ledger } = readActiveWorkflow(aiw, fs);
    if (!ledger.pendingEscalation) {
      return {
        exitCode: 1,
        error: `Workflow ${session.workflowId} has no pending scope escalation to dismiss.`,
      };
    }
    const updated = keepCurrentScope(ledger, {
      updatedAt: new Date().toISOString(),
      reason: options.reason.trim(),
    });
    fs.write(ledgerPath, serializeApprovalLedger(updated));
    const ack = parseApprovalLedger(fs.read(ledgerPath)).acknowledgedScope;
    if (jsonOutput) {
      return {
        exitCode: 0,
        output: JSON.stringify(
          {
            workflowId: session.workflowId,
            action: "kept",
            acknowledgedScope: ack,
          },
          null,
          2,
        ),
      };
    }
    return {
      exitCode: 0,
      output:
        `Keeping current plan for workflow ${session.workflowId} (override recorded).\n` +
        `Acknowledged baseline: ${ack?.files.length ?? 0} file(s), ${ack?.modules.length ?? 0} module(s), risk categories: ${ack?.riskCategories.join(", ") || "none"}.\n` +
        "Subsequent checks will stay quiet unless new material scope or risk growth occurs.",
    };
  }

  return { exitCode: 1, error: USAGE };
}
