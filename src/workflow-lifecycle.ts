import { join, relative, sep } from "node:path";
import { resolveStageArtifact } from "./artifact-paths.js";
import { debugLog } from "./debug.js";
import {
  effectiveLane,
  parseWorkflowSession,
  processStages,
  type ApprovalLedger,
  type WorkflowSession,
} from "./human-approval.js";
import type { FileSystem, HumanApprovalStage } from "./types.js";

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
  const sessionPath = join(aiw, "workflow.yml");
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
    if (activeId && workflowId === activeId) {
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
  rejectionCount?: number;
  escalated?: boolean;
};

export type WorkflowSummaryModel = {
  workflowId: string;
  status: WorkflowSession["status"];
  process: string;
  lane: "full" | "light";
  escalatedFromLight: boolean;
  ticket?: string;
  title?: string;
  resolvedStages: number;
  totalStages: number;
  historicalCheckpoints: number;
  stages: WorkflowStageOverview[];
  nextAction: string;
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
    return {
      stage,
      status: record?.status ?? "not-started",
      qualityGate: record?.qualityGate ?? "not-run",
      artifactPath: relPath,
      artifactState,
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
