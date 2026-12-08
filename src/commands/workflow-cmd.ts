import { join } from "node:path";
import { stringify } from "yaml";
import { BlockingError, describeBlockingReason } from "../core/blocking-reasons.js";
import type { CommandResult } from "../core/types.js";
import {
  buildLaneScopeWatchRequest,
  createOllamaDecisionProvider,
  loadDecisionConfig,
} from "../models/decision.js";
import { archiveWorkflowArtifacts } from "../sdd/artifact-paths.js";
import {
  PROCESS_IDS,
  effectiveLane,
  isWorkflowProcess,
  processStages,
  serializeWorkflowSession,
} from "../sdd/human-approval.js";
import { collectWorkingTreeChanges } from "../sdd/risk-assess.js";
import {
  applyCheckpointPrune,
  buildWorkflowSummary,
  formatPruneReport,
  formatWorkflowSummary,
  planCheckpointPrune,
} from "../sdd/workflow-lifecycle.js";
import { listWorkflowSessions, resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import {
  beginWorkflowSession,
  laneAdvisory,
  parseLightEvidence,
  readActiveWorkflow,
  readWorkflowState,
  workflowNextAction,
  writeCompletionReport,
} from "../sdd/workflow-state.js";
import { installationRequired, parseNamedOptions } from "./shared.js";
import { parseBatchSkipStages } from "./task-cmd.js";
import type { CommandContext } from "./types.js";

export async function handleWorkflow({
  args,
  root,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const action = args[1];
  const { sessionPath, ledgerPath } = resolveWorkflowFiles(aiw, fs, { root });
  if (action === "list") {
    const jsonOutput = args.slice(2).includes("--json");
    const extra = args.slice(2).filter((argument) => argument !== "--json");
    if (extra.length > 0) return { exitCode: 1, error: "Usage: aiw workflow list [--json]" };
    const sessions = listWorkflowSessions(aiw, fs, root);
    if (jsonOutput) {
      return {
        exitCode: 0,
        output: JSON.stringify(
          {
            workflows: sessions.map((entry) => ({
              workflowId: entry.session.workflowId,
              status: entry.session.status,
              scopeKey: entry.scopeKey,
              ...(entry.branch ? { branch: entry.branch } : {}),
              scoped: entry.scoped,
              current: entry.current,
              ...(entry.session.ticket ? { ticket: entry.session.ticket } : {}),
              ...(entry.session.title ? { title: entry.session.title } : {}),
              lane: effectiveLane(entry.session),
              updatedAt: entry.session.updatedAt,
            })),
          },
          null,
          2,
        ),
      };
    }
    if (sessions.length === 0) {
      return { exitCode: 0, output: "No workflows recorded." };
    }
    const lines = sessions.map((entry) => {
      const marker = entry.current ? "* " : "  ";
      const scopeLabel = entry.branch ?? entry.scopeKey;
      const ticket = entry.session.ticket ? ` · ${entry.session.ticket}` : "";
      const title = entry.session.title ? ` — ${entry.session.title}` : "";
      return `${marker}[${scopeLabel}] ${entry.session.workflowId} (${entry.session.status}, ${effectiveLane(entry.session)})${ticket}${title}`;
    });
    return {
      exitCode: 0,
      output: `Workflows (${sessions.length}):\n${lines.join("\n")}`,
    };
  }
  if (action === "start") {
    const options = parseNamedOptions(
      args.slice(2).filter((argument) => argument !== "--json"),
      ["id", "process", "rejection-budget", "skip", "skip-reason"],
    );
    if (!options)
      return {
        exitCode: 1,
        error:
          "Usage: aiw workflow start [--id=workflow-id] [--process=bugfix|idea-assessment] [--rejection-budget=number] [--skip=s1,s2 --skip-reason=text]",
      };
    const parsedSkips = parseBatchSkipStages(options.skip);
    if (parsedSkips.error) return { exitCode: 1, error: parsedSkips.error };
    const processName = options.process;
    if (processName !== undefined && !isWorkflowProcess(processName))
      return {
        exitCode: 1,
        error: `Unknown process: ${processName}. Known processes: ${PROCESS_IDS.join(", ")}.`,
      };
    const budgetRaw = options["rejection-budget"];
    const rejectionBudget = budgetRaw === undefined ? undefined : Number(budgetRaw);
    if (
      rejectionBudget !== undefined &&
      (!Number.isSafeInteger(rejectionBudget) || rejectionBudget < 1)
    )
      return {
        exitCode: 1,
        error: "--rejection-budget must be an integer of at least 1.",
      };
    return beginWorkflowSession(fs, aiw, {
      id: options.id,
      ...(processName ? { process: processName } : {}),
      ...(rejectionBudget !== undefined ? { rejectionBudget } : {}),
      ...(parsedSkips.stages ? { skipStages: parsedSkips.stages } : {}),
      ...(options["skip-reason"] ? { skipReason: options["skip-reason"] } : {}),
    });
  }
  if (action === "status") {
    const compact = args.slice(2).includes("--compact");
    if (!fs.exists(sessionPath))
      return {
        exitCode: 0,
        output: compact ? "wf=none | cmd: aiw task start --auto" : "No SDD workflow is active.",
      };
    const { session, ledger } = readWorkflowState(aiw, fs, false);
    if (compact) {
      const stages = processStages(ledger);
      const compactStages = stages
        .map((stage) => `${stage}:${ledger.stages[stage]?.status ?? "not-started"}`)
        .join(",");
      return {
        exitCode: 0,
        output: `wf=${session.workflowId} | status=${session.status} | lane=${effectiveLane(session)}${ledger.pendingEscalation ? " | escalation=pending" : ""}\nstages=${compactStages}`,
      };
    }
    const stages = processStages(ledger).map(
      (stage) => `- ${stage}: ${ledger.stages[stage]?.status ?? "not-started"}`,
    );
    return {
      exitCode: 0,
      output: `Workflow ${session.workflowId} (${session.status})\n${stages.join("\n")}\n${workflowNextAction(ledger)}`,
    };
  }
  if (action === "summary") {
    const jsonOutput = args.slice(2).includes("--json");
    const extra = args.slice(2).filter((argument) => argument !== "--json");
    if (extra.length > 0) return { exitCode: 1, error: "Usage: aiw workflow summary [--json]" };
    if (!fs.exists(sessionPath)) {
      return jsonOutput
        ? { exitCode: 0, output: JSON.stringify({ active: false, workflow: null }, null, 2) }
        : { exitCode: 0, output: "No SDD workflow is active." };
    }
    const { session, ledger } = readWorkflowState(aiw, fs, false);
    const model = buildWorkflowSummary(fs, root, aiw, session, ledger, workflowNextAction(ledger));
    return {
      exitCode: 0,
      output: jsonOutput ? JSON.stringify(model, null, 2) : formatWorkflowSummary(model),
    };
  }
  if (action === "prune") {
    const flags = args.slice(2);
    const dryRun = flags.includes("--dry-run");
    const includeHeartbeats = flags.includes("--include-heartbeats");
    const named = parseNamedOptions(
      flags.filter((argument) => argument !== "--dry-run" && argument !== "--include-heartbeats"),
      ["keep"],
    );
    if (!named) {
      return {
        exitCode: 1,
        error: "Usage: aiw workflow prune [--dry-run] [--keep=N] [--include-heartbeats]",
      };
    }
    const keepRaw = named.keep;
    const keep = keepRaw === undefined ? 10 : Number(keepRaw);
    if (!Number.isSafeInteger(keep) || keep < 0) {
      return { exitCode: 1, error: "--keep must be a non-negative integer." };
    }
    const plan = planCheckpointPrune(fs, aiw, { keep, includeHeartbeats });
    if (dryRun) {
      return { exitCode: 0, output: formatPruneReport(plan, true) };
    }
    const removed = applyCheckpointPrune(fs, aiw, plan);
    return { exitCode: 0, output: formatPruneReport(plan, false, removed) };
  }
  if (action === "abandon") {
    const options = parseNamedOptions(args.slice(2), ["reason"]);
    if (!options?.reason)
      return { exitCode: 1, error: "Usage: aiw workflow abandon --reason=why-obsolete" };
    if (options.reason.length > 500 || /[\r\n]/.test(options.reason))
      return {
        exitCode: 1,
        error: "--reason must be a single line of at most 500 bytes.",
      };
    if (!fs.exists(sessionPath))
      return {
        exitCode: 1,
        error:
          "No SDD workflow is active; start one with `aiw workflow start` or `aiw task start --ticket=TEAM-123`. [reason: workflow_not_active] Terminal: no automatic continuation beyond starting a workflow.",
      };
    const { session } = readActiveWorkflow(aiw, fs);
    const sessionArchive = join(aiw, "checkpoints", `workflow-${session.workflowId}-session.yml`);
    const ledgerArchive = join(aiw, "checkpoints", `workflow-${session.workflowId}-approvals.yml`);
    fs.mkdir(join(aiw, "checkpoints"));
    const now = new Date().toISOString();
    const archivedSession = {
      ...session,
      status: "abandoned" as const,
      abandonedReason: options.reason,
      updatedAt: now,
    };
    fs.write(sessionArchive, serializeWorkflowSession(archivedSession));
    if (fs.exists(ledgerPath)) fs.write(ledgerArchive, fs.read(ledgerPath));
    fs.remove?.(sessionPath);
    if (fs.exists(ledgerPath)) fs.remove?.(ledgerPath);
    return {
      exitCode: 0,
      output:
        `Workflow ${session.workflowId} abandoned (${options.reason}).\n` +
        `Session archived: ${sessionArchive}\n` +
        (fs.exists(ledgerArchive) ? `Approval ledger archived: ${ledgerArchive}\n` : "") +
        "Start a new one when ready.",
    };
  }
  if (action === "complete") {
    const { session, ledger } = readActiveWorkflow(aiw, fs);
    if (effectiveLane(session) === "light") {
      const evidencePath = join(aiw, `checkpoints/task-light-${session.workflowId}.yml`);
      const hasEntries = fs.exists(evidencePath)
        ? parseLightEvidence(fs.read(evidencePath)).entries.length > 0
        : false;
      if (!hasEntries)
        throw new BlockingError(
          describeBlockingReason("light_evidence_missing", {
            detail: `Light-lane workflow ${session.workflowId} cannot complete without recorded validation evidence.`,
          }),
        );
      fs.write(
        sessionPath,
        serializeWorkflowSession({
          ...session,
          status: "complete",
          updatedAt: new Date().toISOString(),
        }),
      );
      const lightSummary = await writeCompletionReport(fs, aiw, session, ledger);
      const lightArchive = archiveWorkflowArtifacts(fs, aiw, session.workflowId);
      // OPP-007 REQ-003/004: lane mismatch note (always) + optional model scope-watch.
      const laneNotes: string[] = [];
      const mismatch = laneAdvisory(root, fs, true);
      if (mismatch) laneNotes.push(mismatch);
      const decisionConfig = loadDecisionConfig(fs, aiw);
      if (decisionConfig?.enabled) {
        const provider = services.decisionProvider ?? createOllamaDecisionProvider(decisionConfig);
        try {
          if (await provider.available()) {
            const paths = collectWorkingTreeChanges(root) ?? [];
            const response = await provider.decide(
              buildLaneScopeWatchRequest(paths.join("\n") || "no working-tree changes"),
            );
            laneNotes.push(
              `advisory scope-watch: multi_subsystem=${response.answers.multi_subsystem?.choice ?? "unclear"} (advisory-only)`,
            );
          }
        } catch {
          // Advisory flow: provider failures degrade silently.
        }
      }
      if (laneNotes.length) {
        const evidenceFile = fs.exists(evidencePath)
          ? parseLightEvidence(fs.read(evidencePath))
          : null;
        const advisories = laneNotes;
        fs.write(
          evidencePath,
          stringify(
            {
              ...(evidenceFile ?? {
                schema: 1,
                workflowId: session.workflowId,
                ...(session.ticket ? { ticket: session.ticket } : {}),
                lane: "light",
                ...(session.laneReason ? { laneReason: session.laneReason } : {}),
                entries: [],
              }),
              advisories,
            },
            { lineWidth: 0 },
          ),
        );
      }
      return {
        exitCode: 0,
        output:
          `Workflow completed (light lane): ${session.workflowId}. Evidence: ${evidencePath}\n` +
          `${lightSummary}\n` +
          `Report: ${join(aiw, `generated/reports/usage-${session.workflowId}.md`)}` +
          (lightArchive.length
            ? `\nArchived ${lightArchive.length} workflow artifact(s) to checkpoints/workflow-${session.workflowId}-artifacts/.`
            : "") +
          (laneNotes.length ? `\n${laneNotes.join("\n")}` : ""),
      };
    }
    const unresolved = processStages(ledger).filter(
      (stage) =>
        ledger.stages[stage]?.status !== "approved" && ledger.stages[stage]?.status !== "skipped",
    );
    if (unresolved.length)
      return {
        exitCode: 1,
        error: `Workflow cannot complete before every stage is approved or explicitly skipped: ${unresolved.join(", ")}.`,
      };
    fs.write(
      sessionPath,
      serializeWorkflowSession({
        ...session,
        status: "complete",
        updatedAt: new Date().toISOString(),
      }),
    );
    const fullSummary = await writeCompletionReport(fs, aiw, session, ledger);
    const fullArchive = archiveWorkflowArtifacts(fs, aiw, session.workflowId);
    return {
      exitCode: 0,
      output:
        `Workflow completed: ${session.workflowId}.\n` +
        `${fullSummary}\n` +
        `Report: ${join(aiw, `generated/reports/usage-${session.workflowId}.md`)}` +
        (fullArchive.length
          ? `\nArchived ${fullArchive.length} workflow artifact(s) to checkpoints/workflow-${session.workflowId}-artifacts/.`
          : ""),
    };
  }
  return {
    exitCode: 1,
    error: "Usage: aiw workflow <start|status|summary|list|prune|complete|abandon> [options]",
  };
}
