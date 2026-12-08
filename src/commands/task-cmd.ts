import { join } from "node:path";
import { stringify } from "yaml";
import {
  formatImportedIssueMarkdown,
  issueTicketId,
  nodeGitHubBridge,
  parseIssueNumber,
} from "../intelligence/github-bridge.js";
import type { CommandResult, HumanApprovalStage } from "../core/types.js";
import {
  APPROVAL_STAGES,
  PROCESS_IDS,
  assertWorkflowId,
  effectiveLane,
  isWorkflowProcess,
  processStages,
  serializeWorkflowSession,
  validateTaskTicket,
} from "../sdd/human-approval.js";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import {
  beginWorkflowSession,
  laneAdvisory,
  nextLocalTicket,
  parseLightEvidence,
  readWorkflowState,
} from "../sdd/workflow-state.js";
import { classifyAutoLane } from "./next-runner.js";
import { installationRequired, parseNamedOptions } from "./shared.js";
import type { CommandContext } from "./types.js";

export function parseBatchSkipStages(rawSkip: string | undefined): {
  stages?: HumanApprovalStage[];
  error?: string;
} {
  if (rawSkip === undefined) return {};
  const parts = rawSkip
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return { error: "--skip must list at least one optional stage (comma-separated)." };
  }
  const unknown = parts.filter((stage) => !APPROVAL_STAGES.includes(stage as HumanApprovalStage));
  if (unknown.length > 0) {
    return {
      error: `Unknown stage(s) in --skip: ${unknown.join(", ")}. Known stages: ${APPROVAL_STAGES.join(", ")}.`,
    };
  }
  return { stages: parts as HumanApprovalStage[] };
}

export function handleTask({ args, root, aiw, fs, services }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const usage =
    "Usage: aiw task start --ticket=TEAM-123 [--title=text] [--id=workflow-id] [--auto | --lane=adaptive | --lane=light --lane-reason=text] [--skip=s1,s2 --skip-reason=text] | aiw task start --issue=<number> [...] | aiw task start [--no-ticket] [--title=text] ... | aiw task status | aiw task escalate --reason=text | aiw task evidence --validation=text";
  const action = args[1];
  const { sessionPath } = resolveWorkflowFiles(aiw, fs, { root });
  if (action === "start") {
    const noTicket = args.slice(2).includes("--no-ticket");
    const autoLane = args.slice(2).includes("--auto");
    const options = parseNamedOptions(
      args.slice(2).filter((argument) => argument !== "--no-ticket" && argument !== "--auto"),
      ["ticket", "issue", "title", "id", "lane", "lane-reason", "process", "skip", "skip-reason"],
    );
    if (!options || (noTicket && (options.ticket || options.issue)))
      return { exitCode: 1, error: usage };
    if (options.issue && options.ticket)
      return {
        exitCode: 1,
        error: "--issue cannot be combined with --ticket; --issue sets ticket GH-<number>.",
      };
    if (autoLane && options.lane !== undefined)
      return {
        exitCode: 1,
        error:
          "--auto cannot be combined with --lane; choose automatic or explicit lane selection.",
      };
    const parsedSkips = parseBatchSkipStages(options.skip);
    if (parsedSkips.error) return { exitCode: 1, error: parsedSkips.error };
    const importedIssue = options.issue
      ? (services.github ?? nodeGitHubBridge).fetchIssue(parseIssueNumber(options.issue), root)
      : undefined;
    // FRIC-002: no ticket given (or --no-ticket) — self-serve a local ticket.
    const resolvedTicket = importedIssue
      ? issueTicketId(importedIssue.number)
      : (options.ticket ?? nextLocalTicket(fs, aiw));
    const resolvedTitle = options.title ?? importedIssue?.title;
    validateTaskTicket(resolvedTicket);
    const processName = options.process;
    if (processName !== undefined) {
      if (!isWorkflowProcess(processName))
        return {
          exitCode: 1,
          error: `Unknown process: ${processName}. Known processes: ${PROCESS_IDS.join(", ")}.`,
        };
      if (processName === "feature")
        return {
          exitCode: 1,
          error: "The feature process is the default; omit --process for it.",
        };
    }
    if (options.lane !== undefined && options.lane !== "light" && options.lane !== "adaptive")
      return {
        exitCode: 1,
        error: "Supported --lane values are light and adaptive; omit it for the full lane.",
      };
    const autoTitleSignal = [resolvedTitle, ...(importedIssue?.labels ?? [])]
      .filter(Boolean)
      .join(" ");
    const autoDecision = autoLane ? classifyAutoLane(root, fs, autoTitleSignal) : undefined;
    const effectiveRequestedLane: "light" | "adaptive" | undefined =
      options.lane === "light" || autoDecision?.lane === "light"
        ? "light"
        : options.lane === "adaptive" || autoDecision?.lane === "adaptive"
          ? "adaptive"
          : undefined;
    const laneReason =
      options["lane-reason"] ??
      (autoDecision?.lane === "light" || autoDecision?.lane === "adaptive"
        ? autoDecision.reason
        : effectiveRequestedLane === "adaptive"
          ? "adaptive: starts lightweight and scales stages on real scope/risk evidence"
          : undefined);
    if (effectiveRequestedLane === "light") {
      if (!laneReason)
        return {
          exitCode: 1,
          error: "--lane=light requires --lane-reason: the resume-test call, recorded for audit.",
        };
      if (laneReason.length > 500 || /[\r\n]/.test(laneReason))
        return {
          exitCode: 1,
          error: "--lane-reason must be a single line of at most 500 bytes.",
        };
    }
    if (options.id !== undefined) {
      try {
        assertWorkflowId(options.id);
      } catch {
        return { exitCode: 1, error: "Workflow ID must be a UUID." };
      }
    }
    const lane = effectiveRequestedLane;
    const result = beginWorkflowSession(fs, aiw, {
      ...(options.id ? { id: options.id } : {}),
      ticket: resolvedTicket,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      ...(lane ? { lane, ...(laneReason ? { laneReason } : {}) } : {}),
      ...(processName ? { process: processName } : {}),
      ...(parsedSkips.stages ? { skipStages: parsedSkips.stages } : {}),
      ...(options["skip-reason"] ? { skipReason: options["skip-reason"] } : {}),
    });
    if (result.exitCode !== 0) return result;
    let issueArtifactNote = "";
    if (importedIssue) {
      const { session } = readWorkflowState(aiw, fs, false);
      const artifactDir = join(aiw, "generated/artifacts", session.workflowId);
      const issuePath = join(artifactDir, `github-issue-${importedIssue.number}.md`);
      fs.mkdir(artifactDir);
      fs.write(issuePath, formatImportedIssueMarkdown(importedIssue));
      issueArtifactNote = `Imported GitHub issue #${importedIssue.number} (${importedIssue.url}) → ${issuePath}\n`;
    }
    const advisory = laneAdvisory(root, fs, lane === "light");
    const autoSummary = autoDecision
      ? `Auto-lane decision: ${autoDecision.lane} (${autoDecision.reason})\n`
      : "";
    const title = resolvedTitle ? ` titled "${resolvedTitle}"` : "";
    if (lane === "light")
      return {
        exitCode: 0,
        output:
          `Task started for ticket ${resolvedTicket}${title} (light lane): ${result.output}\n` +
          issueArtifactNote +
          autoSummary +
          (advisory ? `${advisory}\n` : "") +
          "Resume test: this work is small when it is understood, risk is contained, and the work could be resumed from your request plus `git diff`.\n" +
          `Rationale recorded: ${laneReason}\n` +
          'No durable spec/plan artifacts are required. Record validation with `aiw task evidence --validation="<command and result>"`, then complete with `aiw workflow complete`. If scope grows, escalate with `aiw task escalate --reason=...`.',
      };
    if (lane === "adaptive")
      return {
        exitCode: 0,
        output:
          `Task started for ticket ${resolvedTicket}${title} (adaptive lane): ${result.output}\n` +
          issueArtifactNote +
          autoSummary +
          (advisory ? `${advisory}\n` : "") +
          "Initial active stages: implementation -> verification.\n" +
          "Next steps: explore the affected files, then run `aiw scope check --files=<a.ts,b.ts>` before editing so AIW can keep the lightweight path or pause to propose plan/design/review escalation on real evidence. Follow `aiw next` throughout.",
      };
    return {
      exitCode: 0,
      output:
        `Task started for ticket ${resolvedTicket}${title}: ${result.output}\n` +
        issueArtifactNote +
        autoSummary +
        (advisory ? `${advisory}\n` : "") +
        `Next steps: ask the user whether the requirement is clear enough to skip brainstorming (record an accepted skip with \`aiw skip brainstorming --reason="Requirement provided by ticket ${resolvedTicket}"\`), then create the specification with \`aiw spec --ticket=${resolvedTicket} --title=...\`.`,
    };
  }
  if (action === "escalate") {
    const options = parseNamedOptions(args.slice(2), ["reason"]);
    if (!options?.reason)
      return { exitCode: 1, error: "Usage: aiw task escalate --reason=why-scope-grew" };
    if (!fs.exists(sessionPath))
      return { exitCode: 1, error: "No SDD workflow is active. Start one first." };
    const { session } = readWorkflowState(aiw, fs);
    if (session.lane !== "light" && session.lane !== "adaptive")
      return {
        exitCode: 1,
        error: "Only light or adaptive workflows escalate; this one already runs the full lane.",
      };
    if (session.laneEscalatedAt)
      return {
        exitCode: 1,
        error: `Workflow ${session.workflowId} already escalated to the full lane.`,
      };
    const now = new Date().toISOString();
    fs.write(
      sessionPath,
      serializeWorkflowSession({
        ...session,
        laneEscalatedAt: now,
        laneEscalationReason: options.reason,
        updatedAt: now,
      }),
    );
    const evidencePath = join(aiw, `checkpoints/task-light-${session.workflowId}.yml`);
    return {
      exitCode: 0,
      output:
        `Workflow ${session.workflowId} escalated to the full lane.\n` +
        (fs.exists(evidencePath)
          ? `Light-lane evidence preserved and linked: ${evidencePath}\n`
          : "No light-lane evidence had been recorded yet.\n") +
        "Stages now run the full approval sequence from brainstorming.",
    };
  }
  if (action === "evidence") {
    const options = parseNamedOptions(args.slice(2), ["validation"]);
    if (!options?.validation)
      return {
        exitCode: 1,
        error: 'Usage: aiw task evidence --validation="<command and its observed result>"',
      };
    if (!fs.exists(sessionPath))
      return { exitCode: 1, error: "No SDD workflow is active. Start one first." };
    const { session } = readWorkflowState(aiw, fs);
    if (effectiveLane(session) !== "light")
      return {
        exitCode: 1,
        error:
          "Evidence entries are a light-lane command; full-lane workflows record stage artifacts and gates.",
      };
    const evidencePath = join(aiw, `checkpoints/task-light-${session.workflowId}.yml`);
    const existing = fs.exists(evidencePath)
      ? parseLightEvidence(fs.read(evidencePath))
      : {
          schema: 1 as const,
          workflowId: session.workflowId,
          ...(session.ticket ? { ticket: session.ticket } : {}),
          lane: "light" as const,
          ...(session.laneReason ? { laneReason: session.laneReason } : {}),
          entries: [],
        };
    const updated = {
      ...existing,
      entries: [
        ...existing.entries,
        { note: options.validation, recordedAt: new Date().toISOString() },
      ],
    };
    fs.mkdir(join(aiw, "checkpoints"));
    fs.write(evidencePath, stringify({ ...updated }, { lineWidth: 0 }));
    return {
      exitCode: 0,
      output: `Validation evidence recorded (${updated.entries.length} entr${updated.entries.length === 1 ? "y" : "ies"}): ${options.validation}`,
    };
  }
  if (action === "status") {
    const compact = args.slice(2).includes("--compact");
    if (!fs.exists(sessionPath))
      return {
        exitCode: 0,
        output: compact
          ? "wf=none | cmd: aiw task start --auto"
          : "No SDD workflow is active. Start one with `aiw task start --ticket=TEAM-123`.",
      };
    const { session, ledger } = readWorkflowState(aiw, fs, false);
    if (compact) {
      const stages = processStages(ledger);
      const lane = effectiveLane(session);
      const compactStages = stages
        .map((stage) => `${stage}:${ledger.stages[stage]?.status ?? "not-started"}`)
        .join(",");
      const header = [
        `wf=${session.workflowId}`,
        `status=${session.status}`,
        `lane=${lane}`,
        ...(session.ticket ? [`ticket=${session.ticket}`] : []),
        ...(ledger.pendingEscalation ? ["escalation=pending"] : []),
      ].join(" | ");
      return {
        exitCode: 0,
        output: `${header}\nstages=${compactStages}`,
      };
    }
    const lane =
      session.lane === "light"
        ? [
            `Lane: light — ${session.laneEscalatedAt ? `escalated to the full lane (${session.laneEscalationReason})` : session.laneReason}`,
          ]
        : [];
    const lines = [
      ...(session.ticket
        ? [`Ticket: ${session.ticket}${session.title ? ` — ${session.title}` : ""}`]
        : []),
      ...lane,
      `Workflow: ${session.workflowId} (${session.status})`,
      "Stages:",
      ...processStages(ledger).map(
        (stage) => `- ${stage}: ${ledger.stages[stage]?.status ?? "not-started"}`,
      ),
    ];
    if (session.status === "active" && effectiveLane(session) === "light") {
      lines.push(
        'Next: record validation with `aiw task evidence --validation="<command and result>"`, then `aiw workflow complete`. If scope grows: `aiw task escalate --reason=...`.',
      );
      return { exitCode: 0, output: lines.join("\n") };
    }
    const next = processStages(ledger).find(
      (stage) => (ledger.stages[stage]?.status ?? "not-started") === "not-started",
    );
    if (session.status === "active" && next)
      lines.push(
        `Next: ${next === "brainstorming" && session.ticket ? `decide brainstorm or record an accepted skip (ticket ${session.ticket} already provides the requirement)` : `advance ${next} (gate, approval)`}.`,
      );
    return { exitCode: 0, output: lines.join("\n") };
  }
  return { exitCode: 1, error: usage };
}
