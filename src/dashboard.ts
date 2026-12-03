import { createServer, type Server } from "node:http";
import { isAbsolute, join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { workflowNextAction } from "./commands/workflow-state.js";
import { escapeHtml, renderDashboard } from "./dashboard-render.js";
import {
  HOOK_HARNESS_TARGETS,
  inspectHarnessHooks,
  type HarnessHookStatus,
} from "./hook-installer.js";
import { effectiveLane, parseApprovalLedger, parseWorkflowSession } from "./human-approval.js";
import { parseManifest } from "./manifest.js";
import { inspectMcpConfig, MCP_TARGETS, type McpInstallStatus } from "./mcp.js";
import { parseProjectProfile } from "./profile.js";
import { loadSemanticConfig, parseSemanticIndex, SEMANTIC_INDEX_PATH } from "./semantic.js";
import {
  readTelemetryBuffer,
  summarizeTelemetryEvents,
  type TelemetrySummary,
} from "./telemetry.js";
import { parseTraceabilityGraph } from "./traceability.js";
import type { FileSystem, Target } from "./types.js";
import { TARGETS } from "./types.js";
import {
  parseUsageSidecar,
  summarizeUsageSidecar,
  USAGE_SIDECAR_PATH,
  USAGE_TIERS,
  type UsageSidecarSummary,
} from "./usage-sidecar.js";
import { buildWorkflowSummary, type WorkflowSummaryModel } from "./workflow-lifecycle.js";
import { listWorkflowSessions, resolveWorkflowFiles } from "./workflow-scope.js";

export { renderDashboard };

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
export type DashboardActiveWorkflow = WorkflowSummaryModel & {
  branch?: string;
  scopeKey?: string;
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
export type DashboardHandle = { url: string; close(): Promise<void> };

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

export function buildDashboardModel(root: string, fs: FileSystem): DashboardModel {
  const projectRoot = fs.realpath?.(root) ?? root;
  const read = (path: string): string => {
    if (!fs.exists(path)) return "";
    if (fs.pathType?.(path) === "symlink")
      throw new Error(`Dashboard input cannot be a symbolic link: ${path}`);
    const realPath = fs.realpath?.(path) ?? path;
    if (!isInside(projectRoot, realPath))
      throw new Error(`Dashboard input must stay inside the project: ${path}`);
    return fs.read(path);
  };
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
      workflow = {
        ...wfSummary,
        ...(session.branch ? { branch: session.branch } : {}),
        ...(session.scopeKey ? { scopeKey: session.scopeKey } : {}),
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

export async function startDashboard(
  root: string,
  fs: FileSystem,
  execute: DashboardCommand,
  port = 0,
): Promise<DashboardHandle> {
  if (!fs.exists(join(root, ".aiw/manifest.yml"))) throw new Error("Run `aiw install` first.");
  let notice = "";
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
    if (request.method === "GET" && request.url === "/api/dashboard") {
      try {
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.end(JSON.stringify(buildDashboardModel(root, fs)));
      } catch {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: "Dashboard project state is unsafe or unreadable." }));
      }
      return;
    }
    if (request.method === "POST" && request.url === "/migrate") {
      try {
        if (request.headers.origin !== expectedOrigin)
          throw new Error("Migration requests must originate from this dashboard.");
        if (
          !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(
            request.headers["content-type"] ?? "",
          )
        )
          throw new Error("Migration request content type is invalid.");
        const params = parseForm(await requestBody(request));
        const target = params.target;
        if (!TARGETS.includes(target as Target) || params.confirmation !== "MIGRATE")
          throw new Error("Select a supported target and type MIGRATE to confirm.");
        const result = await execute(["target", target]);
        notice = result.output ?? result.error ?? "Migration finished.";
        if (result.exitCode !== 0) {
          renderResponse(response, 409, safeDashboardHtml(root, fs, notice));
          notice = "";
          return;
        }
        response.statusCode = 303;
      } catch (error) {
        notice = error instanceof Error ? error.message : String(error);
        renderResponse(response, 400, safeDashboardHtml(root, fs, notice));
        notice = "";
        return;
      }
      response.setHeader("Location", "/");
      response.end();
      return;
    }
    if (request.method !== "GET" || request.url !== "/") {
      response.statusCode = 404;
      response.end("Not found");
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    try {
      response.end(renderDashboard(buildDashboardModel(root, fs), notice));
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
  return { url: `http://127.0.0.1:${address.port}`, close: () => closeServer(server) };
}

async function requestBody(request: import("node:http").IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const value = Buffer.from(chunk);
    size += value.length;
    if (size > 4096) throw new Error("Request body is too large.");
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

function parseForm(body: string): { target: string; confirmation: string } {
  const values = new Map<string, string>();
  for (const pair of body.split("&")) {
    const separator = pair.indexOf("=");
    if (!pair || separator <= 0 || separator !== pair.lastIndexOf("="))
      throw new Error("Migration request form is malformed.");
    const decode = (value: string): string => decodeURIComponent(value.replaceAll("+", " "));
    const key = decode(pair.slice(0, separator));
    const value = decode(pair.slice(separator + 1));
    if (!(["target", "confirmation"] as string[]).includes(key) || values.has(key))
      throw new Error("Migration request fields are invalid or duplicated.");
    values.set(key, value);
  }
  if (values.size !== 2 || !values.has("target") || !values.has("confirmation"))
    throw new Error("Migration request fields are incomplete.");
  return { target: values.get("target") ?? "", confirmation: values.get("confirmation") ?? "" };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

function renderResponse(
  response: import("node:http").ServerResponse,
  status: number,
  html: string,
): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(html);
}

function safeDashboardHtml(root: string, fs: FileSystem, notice: string): string {
  try {
    return renderDashboard(buildDashboardModel(root, fs), notice);
  } catch {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI Workflow</title></head><body><main><h1>AI Workflow</h1><p role="alert">${escapeHtml(notice)}</p><p>Dashboard project state is unsafe or unreadable.</p></main></body></html>`;
  }
}

function isInside(root: string, destination: string): boolean {
  const path = relative(root, destination);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}
