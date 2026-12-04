import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isAbsolute, join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { resolveStageArtifact } from "../sdd/artifact-paths.js";
import { workflowNextAction } from "../sdd/workflow-state.js";
import { escapeHtml, renderDashboard, type DashboardRenderOptions } from "./dashboard-render.js";
import {
  HOOK_HARNESS_TARGETS,
  inspectHarnessHooks,
  type HarnessHookStatus,
} from "../adapters/hook-installer.js";
import {
  APPROVAL_STAGES,
  effectiveLane,
  parseApprovalLedger,
  parseWorkflowSession,
} from "../sdd/human-approval.js";
import { parseManifest } from "../core/manifest.js";
import { inspectMcpConfig, MCP_TARGETS, type McpInstallStatus } from "../mcp/server.js";
import { parseProjectProfile } from "../intelligence/profile.js";
import { loadSemanticConfig, parseSemanticIndex, SEMANTIC_INDEX_PATH } from "../models/semantic.js";
import {
  readTelemetryBuffer,
  summarizeTelemetryEvents,
  type TelemetrySummary,
} from "../observability/telemetry.js";
import { parseTraceabilityGraph } from "../sdd/traceability.js";
import type { FileSystem, HumanApprovalStage, Target } from "../core/types.js";
import { TARGETS } from "../core/types.js";
import {
  parseUsageSidecar,
  summarizeUsageSidecar,
  USAGE_SIDECAR_PATH,
  USAGE_TIERS,
  type UsageSidecarSummary,
} from "../observability/usage-sidecar.js";
import { buildWorkflowSummary, type WorkflowSummaryModel } from "../sdd/workflow-lifecycle.js";
import { listWorkflowSessions, resolveWorkflowFiles } from "../sdd/workflow-scope.js";

export { renderDashboard };
export type { DashboardRenderOptions };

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
  lane: "full" | "light";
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
  integrations?: DashboardIntegrations;
};
export type DashboardCommand = (
  args: string[],
) => Promise<{ exitCode: number; output?: string; error?: string }>;
export type DashboardHandle = { url: string; csrfToken: string; close(): Promise<void> };

const INLINE_ARTIFACT_PREVIEW_BYTES = 4096;
const API_ARTIFACT_MAX_BYTES = 32768;

class HttpRouteError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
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

function readStageArtifact(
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

  // Active & concurrent workflows (real domain parsers)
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

  // Traceability
  const scopedTraceability = workflowId
    ? read(join(aiw, "generated/artifacts", workflowId, "traceability.yml"))
    : "";
  const traceability = parseDashboardTraceability(
    scopedTraceability || read(join(aiw, "generated/artifacts/traceability.yml")),
  );

  // Usage sidecar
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

  // Local telemetry
  const telemetry = summarizeTelemetryEvents(readTelemetryBuffer(fs, aiw));

  // Integrations: harness hooks, MCP configs, semantic index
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
  };
}

function parseSyncPreviewOutput(raw: string): DashboardSyncPreview {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpRouteError(409, "Sync preview output could not be parsed.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new HttpRouteError(409, "Sync preview output was malformed.");
  }
  const rootObj = parsed as Record<string, unknown>;
  const plan = rootObj.plan as Record<string, unknown> | undefined;
  const fingerprint = typeof rootObj.fingerprint === "string" ? rootObj.fingerprint : "";
  if (!plan || !/^sha256-[a-f0-9]{64}$/i.test(fingerprint)) {
    throw new HttpRouteError(409, "Sync preview did not include a valid plan fingerprint.");
  }
  const rawChanges = Array.isArray(plan.changes) ? plan.changes : [];
  const changes: DashboardSyncChange[] = rawChanges
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === "object"),
    )
    .map((entry) => ({
      path: String(entry.path ?? ""),
      action: entry.action === "add" ? "add" : "update",
      ...(typeof entry.contentFingerprint === "string"
        ? { contentFingerprint: entry.contentFingerprint }
        : {}),
    }));
  const conflicts = Array.isArray(plan.conflicts) ? plan.conflicts.map(String) : [];
  const preservedCount = Array.isArray(plan.preserved) ? plan.preserved.length : 0;
  const selected = Array.isArray(plan.selected) ? plan.selected.map(String) : [];
  const externalPending = Array.isArray(plan.externalPending)
    ? plan.externalPending.map((item) =>
        item && typeof item === "object" && "id" in item
          ? String((item as Record<string, unknown>).id)
          : String(item),
      )
    : [];
  return {
    target: typeof plan.target === "string" ? plan.target : "unknown",
    fingerprint,
    selected,
    changes,
    preservedCount,
    conflicts,
    externalPending,
    generatedAt: new Date().toISOString(),
  };
}

function verifyCsrfToken(expected: string, provided: string | undefined): void {
  if (!provided) throw new HttpRouteError(403, "Dashboard session token is missing.");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new HttpRouteError(403, "Dashboard session token is invalid.");
  }
}

function assertSameOriginPost(
  request: IncomingMessage,
  expectedOrigin: string,
  label: string,
): void {
  if (request.headers.origin !== expectedOrigin) {
    throw new HttpRouteError(400, `${label} requests must originate from this dashboard.`);
  }
  if (
    !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(
      request.headers["content-type"] ?? "",
    )
  ) {
    throw new HttpRouteError(400, `${label} request content type is invalid.`);
  }
}

function parseStrictForm(
  body: string,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
  label: string,
): Record<string, string> {
  const allowedSet = new Set(allowedKeys);
  const values = new Map<string, string>();
  if (body.length > 0) {
    for (const pair of body.split("&")) {
      const separator = pair.indexOf("=");
      if (!pair || separator <= 0 || separator !== pair.lastIndexOf("=")) {
        throw new HttpRouteError(400, `${label} request form is malformed.`);
      }
      const decode = (value: string): string => decodeURIComponent(value.replaceAll("+", " "));
      let key: string;
      let value: string;
      try {
        key = decode(pair.slice(0, separator));
        value = decode(pair.slice(separator + 1));
      } catch {
        throw new HttpRouteError(400, `${label} request form encoding is invalid.`);
      }
      if (!allowedSet.has(key) || values.has(key)) {
        throw new HttpRouteError(400, `${label} request fields are invalid or duplicated.`);
      }
      values.set(key, value);
    }
  }
  for (const required of requiredKeys) {
    if (!values.has(required)) {
      throw new HttpRouteError(400, `${label} request fields are incomplete.`);
    }
  }
  const result: Record<string, string> = {};
  for (const [key, value] of values) result[key] = value;
  return result;
}

function assertApprovalStage(stage: string | undefined): HumanApprovalStage {
  if (!stage || !APPROVAL_STAGES.includes(stage as HumanApprovalStage)) {
    throw new HttpRouteError(400, "Select a valid workflow stage.");
  }
  return stage as HumanApprovalStage;
}

export async function startDashboard(
  root: string,
  fs: FileSystem,
  execute: DashboardCommand,
  port = 0,
): Promise<DashboardHandle> {
  if (!fs.exists(join(root, ".aiw/manifest.yml"))) throw new Error("Run `aiw install` first.");
  const csrfToken = randomBytes(32).toString("hex");
  let notice = "";
  let latestSyncPreview: DashboardSyncPreview | null = null;

  const renderOptions = (): DashboardRenderOptions => ({
    csrfToken,
    syncPreview: latestSyncPreview,
  });

  const handleActionError = (response: ServerResponse, error: unknown): void => {
    const status = error instanceof HttpRouteError ? error.statusCode : 400;
    const message = error instanceof Error ? error.message : String(error);
    renderResponse(response, status, safeDashboardHtml(root, fs, message, renderOptions()));
  };

  const server = createServer(async (request, response) => {
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");
    const address = server.address();
    const expectedOrigin =
      address && typeof address !== "string" ? `http://127.0.0.1:${address.port}` : "";
    if (request.headers.host !== expectedOrigin.slice("http://".length)) {
      response.statusCode = 400;
      response.end("Invalid host");
      return;
    }

    const parsedUrl = new URL(request.url ?? "/", expectedOrigin || "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    if (request.method === "GET" && pathname === "/api/dashboard") {
      try {
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.end(JSON.stringify(buildDashboardModel(root, fs)));
      } catch {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: "Dashboard project state is unsafe or unreadable." }));
      }
      return;
    }

    if (request.method === "GET" && pathname === "/api/artifact") {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      const stageParam = parsedUrl.searchParams.get("stage") ?? undefined;
      if (!stageParam || !APPROVAL_STAGES.includes(stageParam as HumanApprovalStage)) {
        response.statusCode = 400;
        response.end(
          JSON.stringify({ error: "Query parameter `stage` must be a valid workflow stage." }),
        );
        return;
      }
      try {
        const artifact = readStageArtifact(
          root,
          fs,
          stageParam as HumanApprovalStage,
          API_ARTIFACT_MAX_BYTES,
        );
        if (!artifact) {
          response.statusCode = 404;
          response.end(
            JSON.stringify({
              error: `No artifact found for stage "${stageParam}" in active workflow.`,
            }),
          );
          return;
        }
        response.end(JSON.stringify({ exists: true, ...artifact }));
      } catch {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: "Stage artifact is unsafe or unreadable." }));
      }
      return;
    }

    if (request.method === "GET" && pathname === "/api/sync-preview") {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.end(
        JSON.stringify(
          latestSyncPreview
            ? { available: true, preview: latestSyncPreview }
            : { available: false },
        ),
      );
      return;
    }

    if (request.method === "POST" && pathname === "/migrate") {
      try {
        assertSameOriginPost(request, expectedOrigin, "Migration");
        const params = parseStrictForm(
          await requestBody(request),
          ["target", "confirmation"],
          ["target", "confirmation"],
          "Migration",
        );
        const target = params.target;
        if (!TARGETS.includes(target as Target) || params.confirmation !== "MIGRATE")
          throw new HttpRouteError(400, "Select a supported target and type MIGRATE to confirm.");
        const result = await execute(["target", target]);
        notice = result.output ?? result.error ?? "Migration finished.";
        if (result.exitCode !== 0) {
          renderResponse(response, 409, safeDashboardHtml(root, fs, notice, renderOptions()));
          notice = "";
          return;
        }
        latestSyncPreview = null;
        response.statusCode = 303;
      } catch (error) {
        handleActionError(response, error);
        notice = "";
        return;
      }
      response.setHeader("Location", "/");
      response.end();
      return;
    }

    if (request.method === "POST" && pathname === "/workflow/gate") {
      try {
        assertSameOriginPost(request, expectedOrigin, "Workflow gate");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "stage"],
          ["csrf", "stage"],
          "Workflow gate",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const stage = assertApprovalStage(params.stage);
        const result = await execute(["gate", stage]);
        notice = result.output ?? result.error ?? `Quality gate completed for ${stage}.`;
        if (result.exitCode !== 0) {
          renderResponse(response, 409, safeDashboardHtml(root, fs, notice, renderOptions()));
          notice = "";
          return;
        }
        response.statusCode = 303;
      } catch (error) {
        handleActionError(response, error);
        notice = "";
        return;
      }
      response.setHeader("Location", "/");
      response.end();
      return;
    }

    if (request.method === "POST" && pathname === "/workflow/approve") {
      try {
        assertSameOriginPost(request, expectedOrigin, "Workflow approval");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "stage"],
          ["csrf", "stage"],
          "Workflow approval",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const stage = assertApprovalStage(params.stage);
        const result = await execute(["approve", stage]);
        notice = result.output ?? result.error ?? `Approved stage ${stage}.`;
        if (result.exitCode !== 0) {
          renderResponse(response, 409, safeDashboardHtml(root, fs, notice, renderOptions()));
          notice = "";
          return;
        }
        response.statusCode = 303;
      } catch (error) {
        handleActionError(response, error);
        notice = "";
        return;
      }
      response.setHeader("Location", "/");
      response.end();
      return;
    }

    if (request.method === "POST" && pathname === "/workflow/reject") {
      try {
        assertSameOriginPost(request, expectedOrigin, "Workflow rejection");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "stage", "reason"],
          ["csrf", "stage", "reason"],
          "Workflow rejection",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const stage = assertApprovalStage(params.stage);
        const reason = params.reason.trim();
        if (!reason || reason.length > 500 || /[\r\n]/.test(reason)) {
          throw new HttpRouteError(
            400,
            "Rejection reason must be a non-empty single line of at most 500 characters.",
          );
        }
        const result = await execute(["reject", stage, `--reason=${reason}`]);
        notice = result.output ?? result.error ?? `Rejected stage ${stage}.`;
        if (result.exitCode !== 0) {
          renderResponse(response, 409, safeDashboardHtml(root, fs, notice, renderOptions()));
          notice = "";
          return;
        }
        response.statusCode = 303;
      } catch (error) {
        handleActionError(response, error);
        notice = "";
        return;
      }
      response.setHeader("Location", "/");
      response.end();
      return;
    }

    if (request.method === "POST" && pathname === "/sync/preview") {
      try {
        assertSameOriginPost(request, expectedOrigin, "Sync preview");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf"],
          ["csrf"],
          "Sync preview",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const result = await execute(["sync", "--preview"]);
        if (result.exitCode !== 0 || !result.output) {
          latestSyncPreview = null;
          const message = result.error ?? result.output ?? "Sync preview failed.";
          renderResponse(response, 409, safeDashboardHtml(root, fs, message, renderOptions()));
          return;
        }
        latestSyncPreview = parseSyncPreviewOutput(result.output);
        notice = `Sync preview ready for ${latestSyncPreview.target}: ${latestSyncPreview.changes.length} change(s), ${latestSyncPreview.conflicts.length} conflict(s).`;
        response.statusCode = 303;
      } catch (error) {
        handleActionError(response, error);
        notice = "";
        return;
      }
      response.setHeader("Location", "/");
      response.end();
      return;
    }

    if (request.method === "POST" && pathname === "/sync/apply") {
      try {
        assertSameOriginPost(request, expectedOrigin, "Sync apply");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "fingerprint"],
          ["csrf", "fingerprint"],
          "Sync apply",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        if (!/^sha256-[a-f0-9]{64}$/i.test(params.fingerprint)) {
          throw new HttpRouteError(
            400,
            "Sync plan fingerprint must match sha256-<64-hex-characters>.",
          );
        }
        const result = await execute(["sync", `--approve-plan=${params.fingerprint}`]);
        notice = result.output ?? result.error ?? "Sync completed.";
        if (result.exitCode !== 0) {
          renderResponse(response, 409, safeDashboardHtml(root, fs, notice, renderOptions()));
          notice = "";
          return;
        }
        latestSyncPreview = null;
        response.statusCode = 303;
      } catch (error) {
        handleActionError(response, error);
        notice = "";
        return;
      }
      response.setHeader("Location", "/");
      response.end();
      return;
    }

    if (request.method !== "GET" || pathname !== "/") {
      response.statusCode = 404;
      response.end("Not found");
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    try {
      response.end(renderDashboard(buildDashboardModel(root, fs), notice, renderOptions()));
    } catch {
      response.statusCode = 500;
      response.end("Dashboard project state is unsafe or unreadable.");
    }
    notice = "";
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Dashboard address is unavailable.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    csrfToken,
    close: () => closeServer(server),
  };
}

async function requestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const value = Buffer.from(chunk);
    size += value.length;
    if (size > 4096) throw new HttpRouteError(400, "Request body is too large.");
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

function renderResponse(response: ServerResponse, status: number, html: string): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(html);
}

function safeDashboardHtml(
  root: string,
  fs: FileSystem,
  notice: string,
  options?: DashboardRenderOptions,
): string {
  try {
    return renderDashboard(buildDashboardModel(root, fs), notice, options);
  } catch {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI Workflow</title></head><body><main><h1>AI Workflow</h1><p role="alert">${escapeHtml(notice)}</p><p>Dashboard project state is unsafe or unreadable.</p></main></body></html>`;
  }
}

function isInside(root: string, destination: string): boolean {
  const path = relative(root, destination);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}
