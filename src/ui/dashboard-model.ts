import { isAbsolute, join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  HOOK_HARNESS_TARGETS,
  inspectHarnessHooks,
  type HarnessHookStatus,
} from "../adapters/hook-installer.js";
import { parseManifest } from "../core/manifest.js";
import type { FileSystem, HumanApprovalStage } from "../core/types.js";
import { parseProjectProfile } from "../intelligence/profile.js";
import { inspectMcpConfig, MCP_TARGETS, type McpInstallStatus } from "../mcp/server.js";
import { loadSemanticConfig, parseSemanticIndex, SEMANTIC_INDEX_PATH } from "../models/semantic.js";
import {
  DEFAULT_TELEMETRY_CONFIG,
  isTelemetryConfigured,
  loadTelemetryConfig,
  readTelemetryBuffer,
  summarizeTelemetryEvents,
  type TelemetryEvent,
  type TelemetrySummary,
} from "../observability/telemetry.js";
import {
  parseUsageSidecar,
  summarizeUsageSidecar,
  USAGE_SIDECAR_PATH,
  USAGE_TIERS,
  type UsageSidecarSummary,
} from "../observability/usage-sidecar.js";
import { resolveStageArtifact } from "../sdd/artifact-paths.js";
import {
  effectiveLane,
  parseApprovalLedger,
  parseWorkflowSession,
  type EffectiveWorkflowLane,
} from "../sdd/human-approval.js";
import { parseTraceabilityGraph } from "../sdd/traceability.js";
import { buildWorkflowSummary, type WorkflowSummaryModel } from "../sdd/workflow-lifecycle.js";
import { listWorkflowSessions, resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import { workflowNextAction } from "../sdd/workflow-state.js";
import type { StaticContextAuditReport } from "../context/static-context-audit.js";
import {
  API_LOG_MAX_BYTES,
  buildContextHygieneModel,
  buildReviewLoopsModel,
  buildSkillRouterModel,
  buildUpdatesStateModel,
  isValidLogFilename,
  listRawLogs,
  readRawLogFile,
  type DashboardRawLogEntry,
  type DashboardReviewLoopRun,
  type DashboardReviewLoopTask,
  type DashboardSkillRouter,
  type DashboardSkillSummary,
  type DashboardUpdatePreview,
  type DashboardUpdatesState,
} from "./dashboard-hygiene-model.js";

export {
  API_LOG_MAX_BYTES,
  isValidLogFilename,
  readRawLogFile,
  type DashboardRawLogEntry,
  type DashboardReviewLoopRun,
  type DashboardReviewLoopTask,
  type DashboardSkillRouter,
  type DashboardSkillSummary,
  type DashboardUpdatePreview,
  type DashboardUpdatesState,
};

export type DashboardFact = { key: string; value: string; state: string; confidence: string };
export type DashboardRecommendation = { id: string; provider: string; selected: boolean };
export type DashboardTrace = {
  requirement: string;
  decisions: string[];
  tasks: string[];
  evidence: string[];
};
export type DashboardWorkflowListItem = {
  workflowId: string;
  status: string;
  scopeKey: string;
  branch?: string;
  current: boolean;
  lane: EffectiveWorkflowLane;
  ticket?: string;
  title?: string;
};
export type DashboardStageArtifactPreview = {
  path: string;
  preview: string;
  truncated: boolean;
  bytes: number;
};
export type DashboardActiveWorkflow = WorkflowSummaryModel & {
  branch?: string;
  scopeKey?: string;
  artifacts?: Partial<Record<HumanApprovalStage, DashboardStageArtifactPreview>>;
};
export type DashboardSyncChange = {
  path: string;
  action: "add" | "update";
  contentFingerprint?: string;
};
export type DashboardSyncPreview = {
  target: string;
  fingerprint: string;
  selected: string[];
  changes: DashboardSyncChange[];
  preservedCount: number;
  conflicts: string[];
  externalPending: string[];
  generatedAt: string;
};
export type DashboardUsage = UsageSidecarSummary & { totalTokens: number };
export type DashboardTelemetryState = {
  enabled: boolean;
  configured: boolean;
  includeCommand: boolean;
  includeOutcome: boolean;
  recentEvents: TelemetryEvent[];
};
export type DashboardIntegrations = {
  hooks: HarnessHookStatus[];
  mcp: McpInstallStatus[];
  semantic: {
    enabled: boolean;
    model?: string;
    indexed: boolean;
    schema?: 1 | 2;
    chunks: number;
  };
};
export type DashboardProfileSummary = {
  languages: string[];
  frameworks: string[];
  packageManager?: string;
  testing?: string;
  linter?: string;
  formatter?: string;
};
export type DashboardModel = {
  project: string;
  target: string;
  profileSummary?: DashboardProfileSummary;
  facts: DashboardFact[];
  recommendations: DashboardRecommendation[];
  traceability: DashboardTrace[];
  workflow?: DashboardActiveWorkflow | null;
  workflows?: DashboardWorkflowListItem[];
  usage?: DashboardUsage;
  telemetry?: TelemetrySummary;
  telemetryState?: DashboardTelemetryState;
  integrations?: DashboardIntegrations;
  contextHygiene?: StaticContextAuditReport;
  skillRouter?: DashboardSkillRouter;
  reviewLoops?: DashboardReviewLoopRun[];
  rawLogs?: DashboardRawLogEntry[];
  updates?: DashboardUpdatesState;
};
export type DashboardCommand = (
  args: string[],
) => Promise<{ exitCode: number; output?: string; error?: string }>;
export type DashboardHandle = { url: string; csrfToken: string; close(): Promise<void> };

export const INLINE_ARTIFACT_PREVIEW_BYTES = 4096;
export const API_ARTIFACT_MAX_BYTES = 32768;

function isInside(root: string, destination: string): boolean {
  const path = relative(root, destination);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function safeParseYamlObject(content: string): Record<string, unknown> | undefined {
  if (!content.trim()) return undefined;
  try {
    const parsed: unknown = parseYaml(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed YAML when falling back.
  }
  return undefined;
}

function parseDashboardManifest(
  content: string,
  root: string,
): { project: string; target: string } {
  const fallbackProject = root.split("/").at(-1) ?? root;
  if (!content.trim()) return { project: fallbackProject, target: "not configured" };
  try {
    const parsed = parseManifest(content);
    return { project: parsed.project.name, target: parsed.target.active };
  } catch {
    const raw = safeParseYamlObject(content);
    const projectObj = raw?.project as Record<string, unknown> | undefined;
    const targetObj = raw?.target as Record<string, unknown> | undefined;
    return {
      project:
        typeof projectObj?.name === "string" && projectObj.name.trim()
          ? projectObj.name.trim()
          : fallbackProject,
      target:
        typeof targetObj?.active === "string" && targetObj.active.trim()
          ? targetObj.active.trim()
          : "not configured",
    };
  }
}

function parseDashboardProfile(content: string): {
  summary?: DashboardProfileSummary;
  facts: DashboardFact[];
} {
  if (!content.trim()) return { facts: [] };
  let summary: DashboardProfileSummary | undefined;
  try {
    const profile = parseProjectProfile(content);
    summary = {
      languages: profile.runtime.languages,
      frameworks: profile.frameworks,
      packageManager: profile.packageManager,
      ...(profile.testing?.name ? { testing: profile.testing.name } : {}),
      ...(profile.quality.linter?.name ? { linter: profile.quality.linter.name } : {}),
      ...(profile.quality.formatter?.name ? { formatter: profile.quality.formatter.name } : {}),
    };
  } catch {
    // Profile may be unscanned or a minimal fixture; still extract facts via YAML parser.
  }
  const raw = safeParseYamlObject(content);
  const rawFacts = Array.isArray(raw?.facts) ? raw.facts : [];
  const facts: DashboardFact[] = rawFacts
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === "object"),
    )
    .map((entry) => ({
      key: String(entry.key ?? "unknown"),
      value: String(entry.value ?? "unknown"),
      state: String(entry.state ?? "unknown"),
      confidence: String(entry.confidence ?? "unknown"),
    }));
  return { ...(summary ? { summary } : {}), facts };
}

function parseDashboardRecommendations(content: string): DashboardRecommendation[] {
  const raw = safeParseYamlObject(content);
  const items = Array.isArray(raw?.recommendations) ? raw.recommendations : [];
  return items
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === "object"),
    )
    .map((entry) => ({
      id: String(entry.id ?? "unknown"),
      provider: String(entry.provider ?? "unknown"),
      selected: entry.selected === true,
    }));
}

function parseDashboardTraceability(content: string): DashboardTrace[] {
  if (!content.trim()) return [];
  const raw = safeParseYamlObject(content);
  if (Array.isArray(raw?.links)) {
    return raw.links
      .filter((entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === "object"),
      )
      .map((entry) => ({
        requirement: String(entry.requirement ?? "unknown"),
        decisions: Array.isArray(entry.decisions) ? entry.decisions.map(String) : [],
        tasks: Array.isArray(entry.tasks) ? entry.tasks.map(String) : [],
        evidence: Array.isArray(entry.evidence) ? entry.evidence.map(String) : [],
      }));
  }
  try {
    return parseTraceabilityGraph(content).links.map((link) => ({
      requirement: link.requirement,
      decisions: link.decisions,
      tasks: link.tasks,
      evidence: link.evidence,
    }));
  } catch {
    return [];
  }
}

function createSafeReader(root: string, fs: FileSystem): (path: string) => string {
  const projectRoot = fs.realpath?.(root) ?? root;
  return (path: string): string => {
    if (!fs.exists(path)) return "";
    if (fs.pathType?.(path) === "symlink")
      throw new Error(`Dashboard input cannot be a symbolic link: ${path}`);
    const realPath = fs.realpath?.(path) ?? path;
    if (!isInside(projectRoot, realPath))
      throw new Error(`Dashboard input must stay inside the project: ${path}`);
    return fs.read(path);
  };
}

function truncateUtf8(content: string, maxBytes: number): { text: string; truncated: boolean } {
  const totalBytes = Buffer.byteLength(content, "utf8");
  if (totalBytes <= maxBytes) return { text: content, truncated: false };
  let end = Math.min(content.length, maxBytes);
  while (end > 0 && Buffer.byteLength(content.slice(0, end), "utf8") > maxBytes) {
    end -= Math.max(
      1,
      Math.floor((Buffer.byteLength(content.slice(0, end), "utf8") - maxBytes) / 2),
    );
  }
  return { text: content.slice(0, end), truncated: true };
}

export function readStageArtifact(
  root: string,
  fs: FileSystem,
  stage: HumanApprovalStage,
  maxBytes: number,
): {
  workflowId: string;
  stage: HumanApprovalStage;
  path: string;
  bytes: number;
  truncated: boolean;
  content: string;
} | null {
  const read = createSafeReader(root, fs);
  const aiw = join(root, ".aiw");
  const resolvedWf = resolveWorkflowFiles(aiw, fs, { root });
  if (!fs.exists(resolvedWf.sessionPath)) return null;
  const session = parseWorkflowSession(read(resolvedWf.sessionPath));
  const resolved = resolveStageArtifact(fs, aiw, stage, session.workflowId);
  if (!fs.exists(resolved.path)) return null;
  const full = read(resolved.path);
  const bytes = Buffer.byteLength(full, "utf8");
  const { text, truncated } = truncateUtf8(full, maxBytes);
  return {
    workflowId: session.workflowId,
    stage,
    path: relative(root, resolved.path).split(sep).join("/"),
    bytes,
    truncated,
    content: text,
  };
}

export function buildDashboardModel(root: string, fs: FileSystem): DashboardModel {
  const read = createSafeReader(root, fs);
  const aiw = join(root, ".aiw");
  const { project, target } = parseDashboardManifest(read(join(aiw, "manifest.yml")), root);
  const { summary: profileSummary, facts } = parseDashboardProfile(read(join(aiw, "profile.yml")));
  const recommendations = parseDashboardRecommendations(read(join(aiw, "recommendations.yml")));

  const resolvedWf = resolveWorkflowFiles(aiw, fs, { root });
  let workflow: DashboardActiveWorkflow | null = null;
  let workflowId: string | undefined;
  if (fs.exists(resolvedWf.sessionPath) && fs.exists(resolvedWf.ledgerPath)) {
    try {
      const session = parseWorkflowSession(read(resolvedWf.sessionPath));
      const ledger = parseApprovalLedger(read(resolvedWf.ledgerPath));
      workflowId = session.workflowId;
      const wfSummary = buildWorkflowSummary(
        fs,
        root,
        aiw,
        session,
        ledger,
        workflowNextAction(ledger),
      );
      const artifacts: Partial<Record<HumanApprovalStage, DashboardStageArtifactPreview>> = {};
      for (const stageItem of wfSummary.stages) {
        if (stageItem.artifactState === "missing") continue;
        const resolvedArtifact = resolveStageArtifact(fs, aiw, stageItem.stage, session.workflowId);
        if (!fs.exists(resolvedArtifact.path)) continue;
        const rawArtifact = read(resolvedArtifact.path);
        const { text, truncated } = truncateUtf8(rawArtifact, INLINE_ARTIFACT_PREVIEW_BYTES);
        artifacts[stageItem.stage] = {
          path: stageItem.artifactPath,
          preview: text,
          truncated,
          bytes: Buffer.byteLength(rawArtifact, "utf8"),
        };
      }
      workflow = {
        ...wfSummary,
        ...(session.branch ? { branch: session.branch } : {}),
        ...(session.scopeKey ? { scopeKey: session.scopeKey } : {}),
        ...(Object.keys(artifacts).length > 0 ? { artifacts } : {}),
      };
    } catch {
      // Unreadable workflow state degrades cleanly.
    }
  }
  const workflows: DashboardWorkflowListItem[] = listWorkflowSessions(aiw, fs, root).map(
    (entry) => ({
      workflowId: entry.session.workflowId,
      status: entry.session.status,
      scopeKey: entry.scopeKey,
      ...(entry.branch ? { branch: entry.branch } : {}),
      current: entry.current,
      lane: effectiveLane(entry.session),
      ...(entry.session.ticket ? { ticket: entry.session.ticket } : {}),
      ...(entry.session.title ? { title: entry.session.title } : {}),
    }),
  );

  const scopedTraceability = workflowId
    ? read(join(aiw, "generated/artifacts", workflowId, "traceability.yml"))
    : "";
  const traceability = parseDashboardTraceability(
    scopedTraceability || read(join(aiw, "generated/artifacts/traceability.yml")),
  );

  let usageSummary = summarizeUsageSidecar([]);
  const sidecarPath = join(aiw, USAGE_SIDECAR_PATH);
  if (fs.exists(sidecarPath)) {
    try {
      usageSummary = summarizeUsageSidecar(parseUsageSidecar(read(sidecarPath)));
    } catch {
      // Ignore malformed usage sidecar.
    }
  }
  const totalTokens = USAGE_TIERS.reduce((sum, tier) => sum + usageSummary.tiers[tier], 0);
  const usage: DashboardUsage = { ...usageSummary, totalTokens };
  const telemetryBuffer = readTelemetryBuffer(fs, aiw);
  const telemetry = summarizeTelemetryEvents(telemetryBuffer);
  let telemetryConfig = DEFAULT_TELEMETRY_CONFIG;
  let telemetryConfigured = false;
  try {
    telemetryConfigured = isTelemetryConfigured(fs, aiw);
    telemetryConfig = loadTelemetryConfig(fs, aiw);
  } catch {
    // Malformed telemetry settings degrade safely to defaults.
  }
  const telemetryState: DashboardTelemetryState = {
    enabled: telemetryConfig.enabled,
    configured: telemetryConfigured,
    includeCommand: telemetryConfig.includeCommand,
    includeOutcome: telemetryConfig.includeOutcome,
    recentEvents: telemetryBuffer.slice(-20).reverse(),
  };

  const hooks = HOOK_HARNESS_TARGETS.map((hookTarget) => inspectHarnessHooks(fs, root, hookTarget));
  const seenMcpPaths = new Set<string>();
  const mcp: McpInstallStatus[] = [];
  for (const mcpTarget of MCP_TARGETS) {
    const status = inspectMcpConfig(fs, root, mcpTarget);
    if (seenMcpPaths.has(status.configPath)) continue;
    seenMcpPaths.add(status.configPath);
    mcp.push(status);
  }
  const semanticConfig = loadSemanticConfig(fs, aiw);
  let semanticIndexed = false;
  let semanticSchema: 1 | 2 | undefined;
  let semanticChunks = 0;
  const semanticIndexPath = join(aiw, SEMANTIC_INDEX_PATH);
  if (fs.exists(semanticIndexPath)) {
    try {
      const idx = parseSemanticIndex(read(semanticIndexPath));
      semanticIndexed = true;
      semanticSchema = idx.schema;
      semanticChunks = idx.chunks.length;
    } catch {
      // Unreadable index reports not indexed.
    }
  }

  const contextHygiene = buildContextHygieneModel(root, fs);
  const skillRouter = buildSkillRouterModel(fs, aiw, hooks);
  const reviewLoops = buildReviewLoopsModel(fs, aiw);
  const rawLogs = listRawLogs(root, fs);
  const updates = buildUpdatesStateModel(root, fs, aiw);

  return {
    project,
    target,
    ...(profileSummary ? { profileSummary } : {}),
    facts,
    recommendations,
    traceability,
    workflow,
    workflows,
    usage,
    telemetry,
    telemetryState,
    integrations: {
      hooks,
      mcp,
      semantic: {
        enabled: semanticConfig?.enabled === true,
        ...(semanticConfig?.model ? { model: semanticConfig.model } : {}),
        indexed: semanticIndexed,
        ...(semanticSchema ? { schema: semanticSchema } : {}),
        chunks: semanticChunks,
      },
    },
    ...(contextHygiene ? { contextHygiene } : {}),
    ...(skillRouter ? { skillRouter } : {}),
    reviewLoops,
    rawLogs,
    ...(updates ? { updates } : {}),
  };
}
