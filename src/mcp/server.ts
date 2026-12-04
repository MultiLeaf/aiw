import { join } from "node:path";
import { createInterface } from "node:readline";
import { normalizeTarget } from "../adapters/adapter.js";
import { executeSemanticQuery } from "../commands/intelligence.js";
import type { WorkflowServices } from "../commands/types.js";
import { APPROVAL_STAGES, type HumanApprovalStage } from "../sdd/human-approval.js";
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
import type { StandardStatus } from "../intelligence/standards.js";
import type { CommandResult, FileSystem } from "../core/types.js";

export {
  createSemanticIndexCache,
  MCP_RESOURCES,
  type McpResourceDefinition,
  type SemanticIndexCache,
  type SemanticIndexCacheStats,
};

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const MCP_SERVER_NAME = "ai-workflow";
export const MCP_TARGETS = [
  "claude",
  "cursor",
  "codex",
  "gemini",
  "antigravity",
  "copilot",
  "universal",
] as const;
export type McpTarget = (typeof MCP_TARGETS)[number];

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

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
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

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "aiw_semantic_query",
    description:
      "Search the repository using hybrid BM25 lexical + semantic vector retrieval (Reciprocal Rank Fusion). Falls back gracefully to BM25 lexical search when embeddings are disabled or Ollama is offline. Results are retrieval aids; verify against files before relying on them.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Natural-language question or code terms to locate in the repository.",
        },
        mode: {
          type: "string",
          enum: ["hybrid", "vector", "lexical"],
          description: "Retrieval mode (default: hybrid).",
        },
        refresh: {
          type: "boolean",
          description:
            "If true, force an incremental refresh before querying; if false, skip automatic stale-file refresh (default: auto-refresh incrementally when files change).",
        },
        rerank: {
          type: "boolean",
          description:
            "If true and a decision model is enabled, rerank top candidates (default: false).",
        },
        topK: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum number of matches to return.",
        },
        path: {
          type: "string",
          description:
            "Optional project-relative path prefix or glob filter (e.g. `src/` or `src/**/*.ts`).",
        },
        excludeTests: {
          type: "boolean",
          description: "If true, exclude test/spec files from matches (default: false).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "aiw_next",
    description:
      "Inspect the active AI Workflow session and return the exact next required stage, artifact, gate, or human approval command.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "aiw_status",
    description:
      "Return the repository's AI Workflow installation status, active workflow summary, and semantic index freshness.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "aiw_workflow_summary",
    description:
      "Return the structured stage tree, artifact paths, gate states, and next action for the active SDD workflow.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "aiw_risk_assess",
    description:
      "Run read-only content-based risk classification on changed repository files and return the risk tier, rationale, and recommended next command.",
    inputSchema: {
      type: "object",
      properties: {
        baseRef: {
          type: "string",
          description:
            "Optional Git base ref (for example HEAD or main) to compare changes against.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "aiw_read_slice",
    description:
      "Read a bounded 1-based inclusive line slice of a project-relative file (pairs with `startLine`/`endLine` returned by `aiw_semantic_query` to minimize token usage). Confined strictly to the repository root.",
    inputSchema: {
      type: "object",
      properties: {
        file: {
          type: "string",
          description: "Project-relative file path (for example `src/mcp.ts`).",
        },
        startLine: {
          type: "integer",
          minimum: 1,
          description: "1-based starting line number (default: 1).",
        },
        endLine: {
          type: "integer",
          minimum: 1,
          description:
            "1-based inclusive ending line number (default: startLine + 119; capped at 400 lines per call).",
        },
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "aiw_stage_digest",
    description:
      "Read compact, fingerprint-bound digests of approved workflow stage artifacts instead of re-reading full markdown documents.",
    inputSchema: {
      type: "object",
      properties: {
        stage: {
          type: "string",
          enum: [...APPROVAL_STAGES],
          description:
            "Optional workflow stage name. Omit to list all available digests for the active workflow.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "aiw_gate_check",
    description:
      "Run a read-only (`--observe`) quality gate check for a workflow stage to inspect missing sections, evidence, or ADR links without mutating workflow state.",
    inputSchema: {
      type: "object",
      properties: {
        stage: {
          type: "string",
          enum: [...APPROVAL_STAGES],
          description: "Workflow stage to inspect with the quality gate.",
        },
        triage: {
          type: "boolean",
          description:
            "If true and a decision model is enabled, include advisory pre-triage output (default: false).",
        },
      },
      required: ["stage"],
      additionalProperties: false,
    },
  },
  {
    name: "aiw_standards",
    description:
      "Read repository standards and conventions recorded under `.aiw/standards/`, filtered by confirmation status.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["confirmed", "inferred", "rejected", "all"],
          description: "Filter standards by status (default: confirmed).",
        },
        includeContent: {
          type: "boolean",
          description:
            "If true, include full markdown content of each matching standard (default: true).",
        },
      },
      additionalProperties: false,
    },
  },
];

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

export function normalizeMcpTarget(raw: string): McpTarget | undefined {
  const normalized = normalizeTarget(raw.trim().toLowerCase());
  if ((MCP_TARGETS as readonly string[]).includes(normalized)) return normalized as McpTarget;
  return undefined;
}

export interface McpConfigDescriptor {
  target: McpTarget;
  configPath: string;
  format: "json-mcpServers" | "json-vscode" | "toml-codex";
}

export function describeMcpConfig(target: McpTarget): McpConfigDescriptor {
  if (target === "cursor")
    return { target, configPath: ".cursor/mcp.json", format: "json-mcpServers" };
  if (target === "gemini")
    return { target, configPath: ".gemini/settings.json", format: "json-mcpServers" };
  if (target === "antigravity")
    return { target, configPath: ".agents/mcp.json", format: "json-mcpServers" };
  if (target === "copilot")
    return { target, configPath: ".vscode/mcp.json", format: "json-vscode" };
  if (target === "codex") return { target, configPath: ".codex/config.toml", format: "toml-codex" };
  return { target, configPath: ".mcp.json", format: "json-mcpServers" };
}

const STANDARD_SERVER_ENTRY = {
  command: "npx",
  args: ["-y", "@multileaf/ai-workflow", "mcp"],
};

const VSCODE_SERVER_ENTRY = {
  type: "stdio",
  command: "npx",
  args: ["-y", "@multileaf/ai-workflow", "mcp"],
};

const CODEX_TOML_BLOCK = [
  "[mcp_servers.ai-workflow]",
  'command = "npx"',
  'args = ["-y", "@multileaf/ai-workflow", "mcp"]',
].join("\n");

export function renderMcpConfigSnippet(target: McpTarget): string {
  const descriptor = describeMcpConfig(target);
  if (descriptor.format === "toml-codex") return `${CODEX_TOML_BLOCK}\n`;
  if (descriptor.format === "json-vscode") {
    return `${JSON.stringify({ servers: { [MCP_SERVER_NAME]: VSCODE_SERVER_ENTRY } }, null, 2)}\n`;
  }
  return `${JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: STANDARD_SERVER_ENTRY } }, null, 2)}\n`;
}

export interface McpInstallStatus {
  target: McpTarget;
  configPath: string;
  state: "installed" | "missing" | "invalid";
  detail?: string;
}

export function inspectMcpConfig(
  fs: FileSystem,
  root: string,
  target: McpTarget,
): McpInstallStatus {
  const descriptor = describeMcpConfig(target);
  const fullPath = join(root, descriptor.configPath);
  if (!fs.exists(fullPath)) {
    return { target, configPath: descriptor.configPath, state: "missing" };
  }
  const content = fs.read(fullPath);
  if (descriptor.format === "toml-codex") {
    const installed = /^\s*\[mcp_servers\.(?:"ai-workflow"|ai-workflow)\]/m.test(content);
    return {
      target,
      configPath: descriptor.configPath,
      state: installed ? "installed" : "missing",
    };
  }
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        target,
        configPath: descriptor.configPath,
        state: "invalid",
        detail: "root must be a JSON object",
      };
    }
    const containerKey = descriptor.format === "json-vscode" ? "servers" : "mcpServers";
    const container = parsed[containerKey];
    if (
      container &&
      typeof container === "object" &&
      !Array.isArray(container) &&
      Object.hasOwn(container, MCP_SERVER_NAME)
    ) {
      return { target, configPath: descriptor.configPath, state: "installed" };
    }
    return { target, configPath: descriptor.configPath, state: "missing" };
  } catch (error) {
    return {
      target,
      configPath: descriptor.configPath,
      state: "invalid",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function installMcpConfig(
  fs: FileSystem,
  root: string,
  target: McpTarget,
  dryRun = false,
): { configPath: string; changed: boolean; content: string } {
  const descriptor = describeMcpConfig(target);
  const fullPath = join(root, descriptor.configPath);
  const exists = fs.exists(fullPath);

  if (descriptor.format === "toml-codex") {
    const existing = exists ? fs.read(fullPath) : "";
    if (/^\s*\[mcp_servers\.(?:"ai-workflow"|ai-workflow)\]/m.test(existing)) {
      return { configPath: descriptor.configPath, changed: false, content: existing };
    }
    const prefix = existing.trimEnd();
    const updated = prefix ? `${prefix}\n\n${CODEX_TOML_BLOCK}\n` : `${CODEX_TOML_BLOCK}\n`;
    if (!dryRun) fs.write(fullPath, updated);
    return { configPath: descriptor.configPath, changed: true, content: updated };
  }

  let rootObj: Record<string, unknown> = {};
  if (exists) {
    const parsed = JSON.parse(fs.read(fullPath)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Existing ${descriptor.configPath} must contain a JSON object.`);
    }
    rootObj = parsed as Record<string, unknown>;
  }
  const containerKey = descriptor.format === "json-vscode" ? "servers" : "mcpServers";
  const existingContainer = rootObj[containerKey];
  if (
    existingContainer !== undefined &&
    (typeof existingContainer !== "object" ||
      existingContainer === null ||
      Array.isArray(existingContainer))
  ) {
    throw new Error(`Field \`${containerKey}\` in ${descriptor.configPath} must be an object.`);
  }
  const container: Record<string, unknown> = existingContainer
    ? { ...(existingContainer as Record<string, unknown>) }
    : {};
  const entry = descriptor.format === "json-vscode" ? VSCODE_SERVER_ENTRY : STANDARD_SERVER_ENTRY;
  const alreadyMatches = JSON.stringify(container[MCP_SERVER_NAME]) === JSON.stringify(entry);
  if (alreadyMatches) {
    return {
      configPath: descriptor.configPath,
      changed: false,
      content: `${JSON.stringify(rootObj, null, 2)}\n`,
    };
  }
  container[MCP_SERVER_NAME] = entry;
  const updatedObj = { ...rootObj, [containerKey]: container };
  const updated = `${JSON.stringify(updatedObj, null, 2)}\n`;
  if (!dryRun) fs.write(fullPath, updated);
  return { configPath: descriptor.configPath, changed: true, content: updated };
}
