import { createInterface } from "node:readline";
import { executeSemanticQuery } from "../commands/intelligence.js";
import type { WorkflowServices } from "../commands/types.js";
import { APPROVAL_STAGES, type HumanApprovalStage } from "../sdd/human-approval.js";
import { formatLoadedSkill, loadScopedSkill, writeActiveSkillGuard } from "../sdd/skill-router.js";
import type { SkillLane } from "../adapters/adapter.js";
import {
  createSemanticIndexCache,
  readProjectSlice,
  type SemanticIndexCache,
  type SemanticIndexCacheStats,
} from "./cache.js";
import {
  MCP_RESOURCES,
  readMcpResource,
  readProjectStandards,
  readStageDigests,
  type McpResourceDefinition,
} from "./resources.js";
import { MCP_SERVER_NAME } from "./config.js";
import { MCP_TOOLS, type McpToolDefinition } from "./tools.js";
import type { StandardStatus } from "../intelligence/standards.js";
import type { CommandResult, FileSystem } from "../core/types.js";

export {
  createSemanticIndexCache,
  MCP_RESOURCES,
  MCP_TOOLS,
  type McpResourceDefinition,
  type McpToolDefinition,
  type SemanticIndexCache,
  type SemanticIndexCacheStats,
};
export * from "./config.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";

export interface McpJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpJsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpServerContext {
  root: string;
  aiw: string;
  fs: FileSystem;
  services: WorkflowServices;
  version: string;
  runSubcommand: (args: string[]) => Promise<CommandResult>;
  /** Optional in-memory cache for semantic index and query embeddings across requests. */
  cache?: SemanticIndexCache;
}

function toolSuccess(payload: unknown, text?: string): Record<string, unknown> {
  return {
    content: [
      {
        type: "text",
        text: text ?? JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload,
    isError: false,
  };
}

function toolError(message: string): Record<string, unknown> {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

async function executeToolCall(
  name: string,
  args: Record<string, unknown>,
  ctx: McpServerContext,
): Promise<Record<string, unknown>> {
  if (name === "aiw_semantic_query") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return toolError("Parameter `query` must be a non-empty string.");
    const rawMode = args.mode ?? "hybrid";
    if (rawMode !== "hybrid" && rawMode !== "vector" && rawMode !== "lexical") {
      return toolError("Parameter `mode` must be one of: hybrid, vector, lexical.");
    }
    const refresh = args.refresh === true;
    const autoRefreshIfStale = args.refresh !== false;
    const rerank = args.rerank === true;
    let topK: number | undefined;
    if (args.topK !== undefined) {
      if (typeof args.topK !== "number" || !Number.isInteger(args.topK) || args.topK <= 0) {
        return toolError("Parameter `topK` must be a positive integer.");
      }
      topK = Math.min(args.topK, 50);
    }
    const pathFilter =
      typeof args.path === "string" && args.path.trim().length > 0 ? args.path.trim() : undefined;
    const excludeTests = args.excludeTests === true;
    const result = await executeSemanticQuery(
      {
        args: ["semantic", "query"],
        root: ctx.root,
        aiw: ctx.aiw,
        fs: ctx.fs,
        services: ctx.services,
      },
      {
        text: query,
        mode: rawMode,
        refresh,
        rerank,
        json: true,
        ...(topK !== undefined ? { topK } : {}),
        ...(pathFilter !== undefined ? { pathFilter } : {}),
        ...(excludeTests ? { excludeTests: true } : {}),
      },
      {
        allowLexicalFallbackWhenDisabled: true,
        autoRefreshIfStale,
        ...(ctx.cache ? { indexCache: ctx.cache } : {}),
      },
    );
    if (result.error) return toolError(result.error);
    return toolSuccess({
      query: result.query,
      mode: result.mode,
      degraded: result.degraded,
      advisories: result.advisories,
      matches: result.matches,
    });
  }

  if (name === "aiw_next") {
    const result = await ctx.runSubcommand(["next", "--json"]);
    if (result.exitCode !== 0 && !result.output) {
      return toolError(result.error ?? "Failed to resolve next step.");
    }
    const raw = result.output ?? "";
    try {
      const parsed = JSON.parse(raw);
      return toolSuccess(parsed, raw);
    } catch {
      return toolSuccess({ output: raw }, raw);
    }
  }

  if (name === "aiw_workflow_summary") {
    const result = await ctx.runSubcommand(["workflow", "summary", "--json"]);
    if (result.exitCode !== 0 && !result.output) {
      return toolError(result.error ?? "Failed to compute workflow summary.");
    }
    const raw = result.output ?? "";
    try {
      const parsed = JSON.parse(raw);
      return toolSuccess(parsed, raw);
    } catch {
      return toolSuccess({ output: raw }, raw);
    }
  }

  if (name === "aiw_status") {
    const [statusResult, semanticResult] = await Promise.all([
      ctx.runSubcommand(["status"]),
      ctx.runSubcommand(["semantic", "status"]),
    ]);
    if (statusResult.exitCode !== 0) {
      return toolError(statusResult.error ?? "Failed to read AI Workflow status.");
    }
    const payload = {
      status: statusResult.output ?? "",
      semantic: semanticResult.output ?? semanticResult.error ?? "",
    };
    return toolSuccess(payload, `${payload.status}\n\n${payload.semantic}`.trim());
  }

  if (name === "aiw_risk_assess") {
    const cmd = ["risk", "assess", "--json"];
    if (args.baseRef !== undefined) {
      if (typeof args.baseRef !== "string" || args.baseRef.trim().length === 0) {
        return toolError("Parameter `baseRef` must be a non-empty string.");
      }
      cmd.push(`--base-ref=${args.baseRef.trim()}`);
    }
    const result = await ctx.runSubcommand(cmd);
    if (result.exitCode !== 0 && !result.output) {
      return toolError(result.error ?? "Risk assessment failed.");
    }
    const raw = result.output ?? "";
    try {
      const parsed = JSON.parse(raw);
      return toolSuccess(parsed, raw);
    } catch {
      return toolSuccess({ output: raw }, raw);
    }
  }

  if (name === "aiw_read_slice") {
    const file = typeof args.file === "string" ? args.file : "";
    if (!file.trim()) return toolError("Parameter `file` must be a non-empty string.");
    let startLine: number | undefined;
    if (args.startLine !== undefined) {
      if (typeof args.startLine !== "number" || !Number.isInteger(args.startLine)) {
        return toolError("Parameter `startLine` must be a positive integer.");
      }
      startLine = args.startLine;
    }
    let endLine: number | undefined;
    if (args.endLine !== undefined) {
      if (typeof args.endLine !== "number" || !Number.isInteger(args.endLine)) {
        return toolError("Parameter `endLine` must be a positive integer.");
      }
      endLine = args.endLine;
    }
    const result = readProjectSlice(ctx.fs, ctx.root, file, startLine, endLine);
    if (!result.ok) return toolError(result.error);
    const { formattedText, ...structured } = result.slice;
    return toolSuccess(structured, formattedText);
  }

  if (name === "aiw_stage_digest") {
    let stage: HumanApprovalStage | undefined;
    if (args.stage !== undefined) {
      if (
        typeof args.stage !== "string" ||
        !(APPROVAL_STAGES as readonly string[]).includes(args.stage)
      ) {
        return toolError(`Parameter \`stage\` must be one of: ${APPROVAL_STAGES.join(", ")}.`);
      }
      stage = args.stage as HumanApprovalStage;
    }
    const result = readStageDigests(ctx.aiw, ctx.fs, stage);
    const { text, ...structured } = result;
    return toolSuccess(structured, text);
  }

  if (name === "aiw_gate_check") {
    const stage = typeof args.stage === "string" ? args.stage : "";
    if (!(APPROVAL_STAGES as readonly string[]).includes(stage)) {
      return toolError(`Parameter \`stage\` must be one of: ${APPROVAL_STAGES.join(", ")}.`);
    }
    const cmd = ["gate", stage, "--observe"];
    if (args.triage === true) cmd.push("--triage");
    const result = await ctx.runSubcommand(cmd);
    const payload = {
      stage,
      passed: result.exitCode === 0,
      exitCode: result.exitCode,
      output: result.output ?? "",
      ...(result.error ? { error: result.error } : {}),
    };
    const text = [result.output, result.error].filter(Boolean).join("\n").trim();
    return toolSuccess(payload, text || JSON.stringify(payload, null, 2));
  }

  if (name === "aiw_standards") {
    const rawStatus = args.status ?? "confirmed";
    if (
      rawStatus !== "confirmed" &&
      rawStatus !== "inferred" &&
      rawStatus !== "rejected" &&
      rawStatus !== "all"
    ) {
      return toolError("Parameter `status` must be one of: confirmed, inferred, rejected, all.");
    }
    const includeContent = args.includeContent !== false;
    const result = readProjectStandards(
      ctx.aiw,
      ctx.fs,
      rawStatus as StandardStatus | "all",
      includeContent,
    );
    const { text, ...structured } = result;
    return toolSuccess(structured, text);
  }

  if (name === "aiw_load_skill") {
    const skillName = typeof args.name === "string" ? args.name.trim() : "";
    if (!skillName) return toolError("Parameter `name` must be a non-empty string.");
    let stage: HumanApprovalStage | undefined;
    if (args.stage !== undefined) {
      if (
        typeof args.stage !== "string" ||
        !(APPROVAL_STAGES as readonly string[]).includes(args.stage)
      ) {
        return toolError(`Parameter \`stage\` must be one of: ${APPROVAL_STAGES.join(", ")}.`);
      }
      stage = args.stage as HumanApprovalStage;
    }
    let lane: SkillLane | undefined;
    if (args.lane !== undefined) {
      if (args.lane !== "light" && args.lane !== "adaptive" && args.lane !== "full") {
        return toolError("Parameter `lane` must be one of: light, adaptive, full.");
      }
      lane = args.lane;
    }
    const paths = Array.isArray(args.paths)
      ? args.paths.filter((item): item is string => typeof item === "string" && item.trim() !== "")
      : undefined;
    const loaded = loadScopedSkill(ctx.fs, ctx.aiw, skillName, {
      ...(stage ? { stage } : {}),
      ...(lane ? { lane } : {}),
      ...(paths && paths.length > 0 ? { paths } : {}),
    });
    if (!loaded) return toolError(`Skill not found: ${skillName}`);
    if (ctx.fs.exists(`${ctx.aiw}/manifest.yml`)) {
      writeActiveSkillGuard(ctx.fs, ctx.aiw, loaded.skill);
    }
    const payload = {
      id: loaded.skill.id,
      name: loaded.skill.name,
      exposure: loaded.skill.exposure,
      scope: loaded.skill.scope,
      permissions: loaded.skill.permissions,
      limits: loaded.skill.limits,
      estimatedTokens: loaded.skill.estimatedTokens,
      withinBudget: loaded.withinBudget,
      scopeWarnings: loaded.scopeWarnings,
      permissionSummary: loaded.permissionSummary,
      body: loaded.skill.body,
    };
    return toolSuccess(payload, formatLoadedSkill(loaded, true));
  }

  return toolError(`Unknown tool: ${name}`);
}

/**
 * Pure JSON-RPC 2.0 MCP request handler.
 * Returns undefined for notifications (requests without `id`).
 */
export async function handleMcpRequest(
  request: McpJsonRpcRequest,
  ctx: McpServerContext,
): Promise<McpJsonRpcResponse | undefined> {
  const hasId = request.id !== undefined;
  const id = request.id ?? null;

  if (!request || typeof request !== "object" || typeof request.method !== "string") {
    if (!hasId) return undefined;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC request" },
    };
  }

  const { method, params = {} } = request;

  // Notifications carry no `id` and must not emit a response.
  if (!hasId && method.startsWith("notifications/")) return undefined;

  if (method === "initialize") {
    const clientVersion =
      typeof params.protocolVersion === "string" && params.protocolVersion.trim().length > 0
        ? params.protocolVersion
        : MCP_PROTOCOL_VERSION;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: MCP_SERVER_NAME,
          version: ctx.version,
        },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOLS,
      },
    };
  }

  if (method === "tools/call") {
    const name = typeof params.name === "string" ? params.name : "";
    if (!name) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Missing required parameter: name" },
      };
    }
    const toolArgs =
      params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    try {
      const result = await executeToolCall(name, toolArgs, ctx);
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        result: toolError(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  if (method === "resources/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        resources: MCP_RESOURCES,
      },
    };
  }

  if (method === "resources/read") {
    const uri = typeof params.uri === "string" ? params.uri.trim() : "";
    if (!uri) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Missing required parameter: uri" },
      };
    }
    const resource = await readMcpResource(uri, ctx);
    if (!resource) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32002, message: `Resource not found: ${uri}` },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      result: resource,
    };
  }

  if (!hasId) return undefined;
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

/** Run the MCP JSON-RPC 2.0 server over newline-delimited stdio streams. */
export async function runMcpStdioServer(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  ctx: McpServerContext,
): Promise<void> {
  const effectiveCtx: McpServerContext = ctx.cache
    ? ctx
    : { ...ctx, cache: createSemanticIndexCache() };
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: McpJsonRpcRequest;
    try {
      parsed = JSON.parse(line) as McpJsonRpcRequest;
    } catch {
      const err: McpJsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      };
      output.write(`${JSON.stringify(err)}\n`);
      continue;
    }
    const response = await handleMcpRequest(parsed, effectiveCtx);
    if (response !== undefined) {
      output.write(`${JSON.stringify(response)}\n`);
    }
  }
}
