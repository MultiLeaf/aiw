import { join, relative, sep } from "node:path";
import { resolveStageArtifact } from "./artifact-paths.js";
import { debugLog } from "../core/debug.js";
import { listWorkflowSessions, resolveWorkflowFiles } from "./workflow-scope.js";
import {
  effectiveLane,
  parseApprovalLedger,
  parseWorkflowSession,
  processStages,
  stageDefinition,
  type AcknowledgedScope,
  type ApprovalLedger,
  type EffectiveWorkflowLane,
  type PendingScopeEscalation,
  type WorkflowSession,
} from "./human-approval.js";
import { evaluateDeterministicScope, loadAdaptiveScopeConfig } from "./adaptive-scope.js";
import { collectWorkingTreeChanges, hasCoveringTest } from "./risk-assess.js";
import type { FileSystem, HumanApprovalStage } from "../core/types.js";
import { getStageRoleAssignment, resolveStageRoles } from "./stage-roles.js";
import { resolveStageSkills } from "./skill-router.js";

export type CheckpointGroup = {
  workflowId: string;
  entries: string[];
  latestTimestamp: string;
};

export type CheckpointPrunePlan = {
  activeWorkflowId?: string;
  protectedEntries: string[];
  keptGroups: CheckpointGroup[];
  prunedGroups: CheckpointGroup[];
  prunedHeartbeats: string[];
};

const WORKFLOW_GROUP_PATTERNS: RegExp[] = [
  /^workflow-(.+)-approvals\.yml$/,
  /^workflow-(.+)-session\.yml$/,
  /^workflow-(.+)-observe\.(?:yml|json)$/,
  /^workflow-(.+)-artifacts$/,
  /^task-light-(.+)\.yml$/,
];

function extractWorkflowId(entry: string): string | undefined {
  for (const pattern of WORKFLOW_GROUP_PATTERNS) {
    const match = pattern.exec(entry);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function isProtectedStaticCheckpoint(entry: string): boolean {
  return (
    entry === "usage-sidecar.yml" ||
    entry === "migration-backup.yml" ||
    entry.startsWith("release-") ||
    entry.startsWith("self-validation-") ||
    entry.startsWith("orchestration-")
  );
}

function readLatestTimestamp(fs: FileSystem, checkpointDir: string, entries: string[]): string {
  let latest = "";
  for (const entry of entries) {
    const fullPath = join(checkpointDir, entry);
    if (fs.pathType?.(fullPath) === "directory") continue;
    try {
      const text = fs.read(fullPath);
      for (const match of text.matchAll(
        /(?:updatedAt|recordedAt|startedAt):\s*["']?(\d{4}-\d{2}-\d{2}T[^"'\s]+)["']?/g,
      )) {
        const value = match[1];
        if (value > latest) latest = value;
      }
    } catch (error) {
      debugLog("workflow", `failed to inspect checkpoint timestamp in ${entry}`, error);
    }
  }
  return latest;
}

export function detectActiveWorkflowId(fs: FileSystem, aiw: string): string | undefined {
  const { sessionPath } = resolveWorkflowFiles(aiw, fs);
  if (!fs.exists(sessionPath)) return undefined;
  try {
    const session = parseWorkflowSession(fs.read(sessionPath));
    return session.status === "active" ? session.workflowId : undefined;
  } catch (error) {
    debugLog("workflow", "failed to read active workflow during checkpoint inspection", error);
    return undefined;
  }
}

export function planCheckpointPrune(
  fs: FileSystem,
  aiw: string,
  options: { keep: number; includeHeartbeats?: boolean },
): CheckpointPrunePlan {
  const checkpointDir = join(aiw, "checkpoints");
  const activeId = detectActiveWorkflowId(fs, aiw);
  const allActiveIds = new Set<string>(
    listWorkflowSessions(aiw, fs)
      .filter((entry) => entry.session.status === "active")
      .map((entry) => entry.session.workflowId),
  );
  if (activeId) allActiveIds.add(activeId);
  if (!fs.exists(checkpointDir)) {
    return {
      ...(activeId ? { activeWorkflowId: activeId } : {}),
      protectedEntries: [],
      keptGroups: [],
      prunedGroups: [],
      prunedHeartbeats: [],
    };
  }

  const allEntries = (fs.list?.(checkpointDir) ?? []).sort();
  const protectedEntries: string[] = [];
  const grouped = new Map<string, string[]>();
  const heartbeats: string[] = [];

  for (const entry of allEntries) {
    if (isProtectedStaticCheckpoint(entry)) {
      protectedEntries.push(entry);
      continue;
    }
    if (/^heartbeat-.+\.yml$/.test(entry)) {
      if (options.includeHeartbeats) heartbeats.push(entry);
      else protectedEntries.push(entry);
      continue;
    }
    const workflowId = extractWorkflowId(entry);
    if (!workflowId) {
      protectedEntries.push(entry);
      continue;
    }
    if (allActiveIds.has(workflowId)) {
      protectedEntries.push(entry);
      continue;
    }
    const existing = grouped.get(workflowId);
    if (existing) existing.push(entry);
    else grouped.set(workflowId, [entry]);
  }

  const groups: CheckpointGroup[] = [...grouped.entries()].map(([workflowId, entries]) => ({
    workflowId,
    entries: [...entries].sort(),
    latestTimestamp: readLatestTimestamp(fs, checkpointDir, entries),
  }));

  // Newest first by internal YAML timestamp, deterministic tie-break by workflowId desc.
  groups.sort((a, b) => {
    if (a.latestTimestamp !== b.latestTimestamp)
      return a.latestTimestamp > b.latestTimestamp ? -1 : 1;
    return a.workflowId > b.workflowId ? -1 : a.workflowId < b.workflowId ? 1 : 0;
  });

  const keepCount = Math.max(0, options.keep);
  return {
    ...(activeId ? { activeWorkflowId: activeId } : {}),
    protectedEntries,
    keptGroups: groups.slice(0, keepCount),
    prunedGroups: groups.slice(keepCount),
    prunedHeartbeats: heartbeats,
  };
}

function removeEntryRecursively(
  fs: FileSystem,
  fullPath: string,
): { files: number; directories: number } {
  const type = fs.pathType?.(fullPath);
  if (type === "missing") return { files: 0, directories: 0 };
  if (type === "symlink") {
    throw new Error(`Refusing to prune symlink checkpoint entry: ${fullPath}`);
  }
  if (type === "directory") {
    let files = 0;
    let directories = 0;
    for (const child of fs.list?.(fullPath) ?? []) {
      const sub = removeEntryRecursively(fs, join(fullPath, child));
      files += sub.files;
      directories += sub.directories;
    }
    if (!fs.removeDirectory)
      throw new Error("Filesystem cannot remove archived checkpoint directories.");
    fs.removeDirectory(fullPath);
    return { files, directories: directories + 1 };
  }
  if (!fs.remove) throw new Error("Filesystem cannot remove checkpoint files.");
  fs.remove(fullPath);
  return { files: 1, directories: 0 };
}

export function applyCheckpointPrune(
  fs: FileSystem,
  aiw: string,
  plan: CheckpointPrunePlan,
): { removedFiles: number; removedDirectories: number } {
  const checkpointDir = join(aiw, "checkpoints");
  let removedFiles = 0;
  let removedDirectories = 0;
  const targets = [
    ...plan.prunedGroups.flatMap((group) => group.entries),
    ...plan.prunedHeartbeats,
  ];
  for (const entry of targets) {
    const result = removeEntryRecursively(fs, join(checkpointDir, entry));
    removedFiles += result.files;
    removedDirectories += result.directories;
  }
  return { removedFiles, removedDirectories };
}

export function formatPruneReport(
  plan: CheckpointPrunePlan,
  dryRun: boolean,
  removed?: { removedFiles: number; removedDirectories: number },
): string {
  const prunedEntries = [
    ...plan.prunedGroups.flatMap((group) => group.entries),
    ...plan.prunedHeartbeats,
  ];
  const header = dryRun
    ? "Checkpoint prune preview (dry-run — no files removed):"
    : `Checkpoint prune complete: removed ${removed?.removedFiles ?? 0} file(s) and ${removed?.removedDirectories ?? 0} directory(ies).`;
  const lines = [
    header,
    `Active workflow protected: ${plan.activeWorkflowId ?? "none"}`,
    `Kept historical workflow(s): ${plan.keptGroups.length}`,
    `Pruned historical workflow(s): ${plan.prunedGroups.length}`,
    ...(plan.prunedHeartbeats.length > 0
      ? [`Pruned heartbeat checkpoint(s): ${plan.prunedHeartbeats.length}`]
      : []),
    `Protected non-prunable entries: ${plan.protectedEntries.length}`,
  ];
  if (prunedEntries.length > 0) {
    lines.push(dryRun ? "Would remove:" : "Removed:");
    for (const entry of prunedEntries) lines.push(`- .aiw/checkpoints/${entry}`);
  } else {
    lines.push("Nothing to prune.");
  }
  return lines.join("\n");
}

export type WorkflowStageOverview = {
  stage: HumanApprovalStage;
  status: string;
  qualityGate: string;
  artifactPath: string;
  artifactState: "present" | "legacy" | "missing";
  recommendedAgents?: string[];
  rejectionCount?: number;
  escalated?: boolean;
};

export type WorkflowSummaryModel = {
  workflowId: string;
  status: WorkflowSession["status"];
  process: string;
  lane: EffectiveWorkflowLane;
  escalatedFromLight: boolean;
  ticket?: string;
  title?: string;
  resolvedStages: number;
  totalStages: number;
  historicalCheckpoints: number;
  stages: WorkflowStageOverview[];
  nextAction: string;
  pendingEscalation?: PendingScopeEscalation;
  acknowledgedScope?: AcknowledgedScope;
};

export function buildWorkflowSummary(
  fs: FileSystem,
  root: string,
  aiw: string,
  session: WorkflowSession,
  ledger: ApprovalLedger,
  nextAction: string,
): WorkflowSummaryModel {
  const stages = processStages(ledger);
  const overview: WorkflowStageOverview[] = stages.map((stage) => {
    const record = ledger.stages[stage];
    const resolved = resolveStageArtifact(fs, aiw, stage, session.workflowId);
    const exists = fs.exists(resolved.path);
    const artifactState: WorkflowStageOverview["artifactState"] = exists
      ? resolved.legacyFallback
        ? "legacy"
        : "present"
      : "missing";
    const relPath = relative(root, resolved.path).split(sep).join("/");
    const roleAssignment = getStageRoleAssignment(stage);
    return {
      stage,
      status: record?.status ?? "not-started",
      qualityGate: record?.qualityGate ?? "not-run",
      artifactPath: relPath,
      artifactState,
      recommendedAgents: [...roleAssignment.primary],
      ...(record?.rejectionCount ? { rejectionCount: record.rejectionCount } : {}),
      ...(record?.escalated ? { escalated: true } : {}),
    };
  });

  const resolvedStages = overview.filter(
    (entry) => entry.status === "approved" || entry.status === "skipped",
  ).length;
  const prunePreview = planCheckpointPrune(fs, aiw, { keep: 0 });

  return {
    workflowId: session.workflowId,
    status: session.status,
    process: ledger.process ?? "feature",
    lane: effectiveLane(session),
    escalatedFromLight: Boolean(session.lane === "light" && session.laneEscalatedAt),
    ...(session.ticket ? { ticket: session.ticket } : {}),
    ...(session.title ? { title: session.title } : {}),
    resolvedStages,
    totalStages: overview.length,
    historicalCheckpoints: prunePreview.prunedGroups.length,
    stages: overview,
    nextAction,
    ...(ledger.pendingEscalation ? { pendingEscalation: ledger.pendingEscalation } : {}),
    ...(ledger.acknowledgedScope ? { acknowledgedScope: ledger.acknowledgedScope } : {}),
  };
}

export function formatWorkflowSummary(model: WorkflowSummaryModel): string {
  const lines: string[] = [
    `Workflow: ${model.workflowId} (${model.status})`,
    `Process: ${model.process} · Lane: ${model.lane}${model.escalatedFromLight ? " (escalated from light)" : ""}`,
  ];
  if (model.ticket || model.title) {
    lines.push(`Ticket: ${model.ticket ?? "none"}${model.title ? ` — ${model.title}` : ""}`);
  }
  lines.push(`Progress: ${model.resolvedStages}/${model.totalStages} stages resolved`);
  if (model.pendingEscalation) {
    const esc = model.pendingEscalation;
    lines.push(
      `Pending scope escalation (${esc.zone}, ${esc.evaluator}): ${esc.reasons.join("; ")} — proposed stages: ${esc.suggestedStages.join(", ") || "plan review"}`,
    );
  }
  lines.push("Stages:");
  for (const item of model.stages) {
    const extras: string[] = [];
    if (item.qualityGate !== "not-run") extras.push(`gate:${item.qualityGate}`);
    if (item.rejectionCount) extras.push(`rejections:${item.rejectionCount}`);
    if (item.escalated) extras.push("ESCALATED");
    const extraSuffix = extras.length > 0 ? ` [${extras.join(", ")}]` : "";
    lines.push(
      `- ${item.stage}: ${item.status}${extraSuffix} · artifact: ${item.artifactState} (${item.artifactPath})`,
    );
  }
  lines.push(`Historical workflow checkpoints: ${model.historicalCheckpoints}`);
  lines.push(model.nextAction);
  return lines.join("\n");
}

export type NextStepState =
  | "not-installed"
  | "no-active-workflow"
  | "scope-escalation-pending"
  | "light-evidence-needed"
  | "ready-to-complete"
  | "stage-escalated"
  | "awaiting-human-approval"
  | "stage-revision-needed"
  | "artifact-missing"
  | "ready-for-gate";

export type NextStepAdvice = {
  state: NextStepState;
  workflowId?: string;
  process?: string;
  lane?: EffectiveWorkflowLane;
  stage?: HumanApprovalStage;
  artifactPath?: string;
  artifactExists?: boolean;
  recommendedAgents?: string[];
  installedAgents?: string[];
  agentAccess?: "read-only" | "write";
  agentGuidance?: string;
  recommendedSkills?: string[];
  skillLoadCommand?: string;
  command: string;
  reason: string;
  optionalSkipCommand?: string;
};

function scaffoldCommandForStage(
  stage: HumanApprovalStage,
  artifactPath: string,
  ticket?: string,
): string {
  switch (stage) {
    case "brainstorming":
      return 'aiw brainstorm --title="<topic>"';
    case "product-requirements":
      return 'aiw prd --title="<feature>"';
    case "specification":
      return ticket
        ? `aiw spec --ticket=${ticket} --title="<feature>"`
        : 'aiw spec --title="<feature>"';
    case "technical-design":
      return `Create ${artifactPath} (and ADRs via \`aiw adr --title="<decision>"\`)`;
    case "plan":
      return 'aiw plan --title="<feature>"';
    case "implementation":
      return `Implement tasks and record evidence in ${artifactPath}`;
    case "verification":
      return `Run validation checks and record results in ${artifactPath}`;
    case "review":
      return `Complete code review findings in ${artifactPath}`;
    case "traceability":
      return "aiw trace";
    case "pr":
      return 'aiw pr --title="<PR title>"';
    case "diagnosis":
      return 'aiw diagnosis --title="<bug summary>"';
    case "assessment":
      return 'aiw assess --title="<idea>"';
  }
}

export function resolveNextStep(fs: FileSystem, root: string, aiw: string): NextStepAdvice {
  if (!fs.exists(join(aiw, "manifest.yml"))) {
    return {
      state: "not-installed",
      command: "aiw install",
      reason: "AI Workflow is not installed in this repository yet.",
    };
  }
  const { sessionPath, ledgerPath } = resolveWorkflowFiles(aiw, fs, { root });
  if (!fs.exists(sessionPath) || !fs.exists(ledgerPath)) {
    return {
      state: "no-active-workflow",
      command: 'aiw task start --ticket=TEAM-123 --title="<task>"',
      reason: "No SDD workflow is currently active.",
    };
  }
  const session = parseWorkflowSession(fs.read(sessionPath));
  if (session.status !== "active") {
    return {
      state: "no-active-workflow",
      workflowId: session.workflowId,
      command: 'aiw task start --ticket=TEAM-123 --title="<task>"',
      reason: `Previous workflow ${session.workflowId} is ${session.status}. Start a new workflow when ready.`,
    };
  }
  const ledger = parseApprovalLedger(fs.read(ledgerPath));
  const lane = effectiveLane(session);
  const processName = ledger.process ?? "feature";
  if (ledger.pendingEscalation) {
    const esc = ledger.pendingEscalation;
    return {
      state: "scope-escalation-pending",
      workflowId: session.workflowId,
      process: processName,
      lane,
      command: 'aiw scope accept  # or: aiw scope keep --reason="<why current plan suffices>"',
      reason: `Scope escalation proposed (${esc.phase}, zone=${esc.zone}, risk=${esc.riskTier}): ${esc.reasons.join("; ")}. Proposed stages: ${esc.suggestedStages.join(", ") || "plan review"}.`,
    };
  }
  if (lane === "adaptive") {
    const liveChanges = collectWorkingTreeChanges(root) ?? [];
    if (liveChanges.length > 0) {
      const scopeEval = evaluateDeterministicScope(
        {
          phase: "post-edit",
          title: session.title,
          files: liveChanges,
          hasCoveringTest: hasCoveringTest(root, fs),
          currentActiveStages: processStages(ledger),
          acknowledgedScope: ledger.acknowledgedScope,
        },
        loadAdaptiveScopeConfig(fs, aiw),
      );
      if (scopeEval.zone === "red" && scopeEval.suggestedStages.length > 0) {
        return {
          state: "scope-escalation-pending",
          workflowId: session.workflowId,
          process: processName,
          lane,
          command: "aiw scope check --phase=post-edit",
          reason: `Live diff exceeded adaptive thresholds (${scopeEval.reasons.join("; ")}). Run \`aiw scope check\` to review and accept or keep the current plan.`,
        };
      }
    }
  }
  if (lane === "light") {
    const evidencePath = join(aiw, `checkpoints/task-light-${session.workflowId}.yml`);
    const hasEvidence =
      fs.exists(evidencePath) && /entries:\s*\n\s*-\s+note:/m.test(fs.read(evidencePath));
    if (!hasEvidence) {
      return {
        state: "light-evidence-needed",
        workflowId: session.workflowId,
        process: processName,
        lane,
        command: 'aiw task evidence --validation="<command and observed result>"',
        reason: "Light-lane workflows require recorded validation evidence before completion.",
      };
    }
    return {
      state: "ready-to-complete",
      workflowId: session.workflowId,
      process: processName,
      lane,
      command: "aiw workflow complete",
      reason: "Light-lane validation evidence is recorded; workflow is ready to complete.",
    };
  }

  const nextStage = processStages(ledger).find(
    (stage) =>
      ledger.stages[stage]?.status !== "approved" && ledger.stages[stage]?.status !== "skipped",
  );
  if (!nextStage) {
    return {
      state: "ready-to-complete",
      workflowId: session.workflowId,
      process: processName,
      lane,
      command: "aiw workflow complete",
      reason: "All stages in the active process are approved or explicitly skipped.",
    };
  }

  const record = ledger.stages[nextStage];
  const resolved = resolveStageArtifact(fs, aiw, nextStage, session.workflowId);
  const artifactExists = fs.exists(resolved.path);
  const relArtifact = relative(root, resolved.path).split(sep).join("/");
  const optionalSkipCommand = stageDefinition(nextStage).optional
    ? `aiw skip ${nextStage} --reason="<why this optional stage is skipped>"`
    : undefined;
  const roles = resolveStageRoles(fs, root, aiw, nextStage);
  const stageSkills = resolveStageSkills(fs, aiw, nextStage, { lane });
  const roleFields = {
    recommendedAgents: roles.recommended,
    installedAgents: roles.installed,
    agentAccess: roles.access,
    agentGuidance: roles.guidance,
    ...(stageSkills.length > 0
      ? {
          recommendedSkills: stageSkills,
          skillLoadCommand: `aiw skills load ${stageSkills[0]}`,
        }
      : {}),
  };

  if (record?.escalated) {
    return {
      state: "stage-escalated",
      workflowId: session.workflowId,
      process: processName,
      lane,
      stage: nextStage,
      artifactPath: relArtifact,
      artifactExists,
      ...roleFields,
      command: `aiw resolve --stage=${nextStage}`,
      reason: `Stage ${nextStage} reached its rejection budget (${record.rejectionCount ?? 0} rejection(s)); explicit human resolution is required.`,
    };
  }
  if (record?.status === "pending-human") {
    return {
      state: "awaiting-human-approval",
      workflowId: session.workflowId,
      process: processName,
      lane,
      stage: nextStage,
      artifactPath: relArtifact,
      artifactExists,
      ...roleFields,
      command: `aiw approve ${nextStage}`,
      reason: `Quality gate passed for ${nextStage}. Present ${relArtifact} to the human and record approval (or \`aiw reject ${nextStage} --reason="..."\`).`,
    };
  }
  if (record?.status === "rejected" || record?.status === "stale") {
    return {
      state: "stage-revision-needed",
      workflowId: session.workflowId,
      process: processName,
      lane,
      stage: nextStage,
      artifactPath: relArtifact,
      artifactExists,
      ...roleFields,
      command: `aiw gate ${nextStage}`,
      reason: `Stage ${nextStage} is ${record.status}; revise ${relArtifact} and rerun its quality gate.`,
      ...(optionalSkipCommand ? { optionalSkipCommand } : {}),
    };
  }
  if (!artifactExists) {
    return {
      state: "artifact-missing",
      workflowId: session.workflowId,
      process: processName,
      lane,
      stage: nextStage,
      artifactPath: relArtifact,
      artifactExists: false,
      ...roleFields,
      command: scaffoldCommandForStage(nextStage, relArtifact, session.ticket),
      reason: `Stage ${nextStage} has no artifact yet at ${relArtifact}.`,
      ...(optionalSkipCommand ? { optionalSkipCommand } : {}),
    };
  }
  return {
    state: "ready-for-gate",
    workflowId: session.workflowId,
    process: processName,
    lane,
    stage: nextStage,
    artifactPath: relArtifact,
    artifactExists: true,
    ...roleFields,
    command: `aiw gate ${nextStage}`,
    reason: `Artifact ${relArtifact} exists for ${nextStage}; run its quality gate next.`,
    ...(optionalSkipCommand ? { optionalSkipCommand } : {}),
  };
}

export function formatNextStep(advice: NextStepAdvice): string {
  const lines: string[] = [];
  if (advice.workflowId) {
    lines.push(
      `Workflow: ${advice.workflowId}${advice.process ? ` (${advice.process} · ${advice.lane ?? "full"} lane)` : ""}`,
    );
  }
  if (advice.stage) lines.push(`Stage: ${advice.stage} (${advice.state})`);
  if (advice.recommendedAgents && advice.recommendedAgents.length > 0) {
    const installedNote =
      advice.installedAgents && advice.installedAgents.length > 0
        ? ` [installed: ${advice.installedAgents.join(", ")}]`
        : "";
    lines.push(
      `Role agent(s): ${advice.recommendedAgents.join(", ")} (${advice.agentAccess ?? "write"})${installedNote}`,
    );
  }
  if (advice.recommendedSkills && advice.recommendedSkills.length > 0) {
    lines.push(
      `On-demand skill(s): ${advice.recommendedSkills.join(", ")}${advice.skillLoadCommand ? ` (load: ${advice.skillLoadCommand})` : ""}`,
    );
  }
  lines.push(`Why: ${advice.reason}`);
  lines.push(`Next command: ${advice.command}`);
  if (advice.optionalSkipCommand) lines.push(`Optional skip: ${advice.optionalSkipCommand}`);
  return lines.join("\n");
}

/**
 * Dense agent-oriented 2-line summary of `aiw next` (~65% fewer tokens than verbose output).
 */
export function formatNextStepCompact(advice: NextStepAdvice): string {
  const header = [
    `state=${advice.state}`,
    ...(advice.lane ? [`lane=${advice.lane}`] : []),
    `stage=${advice.stage ?? "none"}`,
    `wf=${advice.workflowId ?? "none"}`,
    ...(advice.recommendedAgents && advice.recommendedAgents.length > 0
      ? [`agents=${advice.recommendedAgents.join(",")}(${advice.agentAccess ?? "write"})`]
      : []),
    ...(advice.recommendedSkills && advice.recommendedSkills.length > 0
      ? [`skill=${advice.recommendedSkills[0]}`]
      : []),
  ].join(" | ");
  const cmdLine = [
    `cmd: ${advice.command}`,
    ...(advice.optionalSkipCommand ? [`skip: ${advice.optionalSkipCommand}`] : []),
  ].join(" | ");
  return `${header}\n${cmdLine}`;
}
