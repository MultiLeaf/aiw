import { APPROVAL_STAGES } from "../sdd/human-approval.js";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Concise v1.x MCP tool schemas.
 * Tool names, parameter names, types, enums, and required fields are frozen in
 * docs/v1-contracts.md; descriptions stay terse to minimize per-turn standing
 * schema token overhead when MCP is enabled.
 */
export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "aiw_semantic_query",
    description:
      "Hybrid BM25 + vector repo search (falls back to lexical BM25 when offline). Verify matches against files.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query or code terms." },
        mode: {
          type: "string",
          enum: ["hybrid", "vector", "lexical"],
          description: "Mode (default: hybrid).",
        },
        refresh: {
          type: "boolean",
          description: "Auto-refresh changed files (default: true; false skips refresh).",
        },
        rerank: {
          type: "boolean",
          description: "Rerank with decision model if enabled (default: false).",
        },
        topK: { type: "integer", minimum: 1, maximum: 50, description: "Max matches." },
        path: { type: "string", description: "Path prefix or glob (e.g. `src/**/*.ts`)." },
        excludeTests: { type: "boolean", description: "Exclude test files (default: false)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "aiw_next",
    description: "Return the next required stage, artifact, gate, or human approval command.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "aiw_status",
    description: "Return AIW installation status, active workflow summary, and index freshness.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "aiw_workflow_summary",
    description: "Return active SDD stage tree, artifact paths, gate states, and next action.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "aiw_risk_assess",
    description: "Classify changed files into risk tier, rationale, and recommended next command.",
    inputSchema: {
      type: "object",
      properties: {
        baseRef: { type: "string", description: "Optional Git base ref (e.g. HEAD or main)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "aiw_read_slice",
    description:
      "Read a bounded 1-based line slice of a repo file (pairs with semantic query line ranges).",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Repo-relative file path." },
        startLine: { type: "integer", minimum: 1, description: "1-based start line (default: 1)." },
        endLine: {
          type: "integer",
          minimum: 1,
          description: "1-based inclusive end line (max 400 lines).",
        },
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "aiw_stage_digest",
    description: "Read compact fingerprint-bound digests of approved SDD stage artifacts.",
    inputSchema: {
      type: "object",
      properties: {
        stage: {
          type: "string",
          enum: [...APPROVAL_STAGES],
          description: "Optional stage name; omit to list all digests.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "aiw_gate_check",
    description: "Run a read-only (--observe) quality gate check for an SDD stage.",
    inputSchema: {
      type: "object",
      properties: {
        stage: { type: "string", enum: [...APPROVAL_STAGES], description: "Stage to inspect." },
        triage: {
          type: "boolean",
          description: "Include advisory decision triage (default: false).",
        },
      },
      required: ["stage"],
      additionalProperties: false,
    },
  },
  {
    name: "aiw_standards",
    description: "Read repository standards from `.aiw/standards/`, filtered by status.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["confirmed", "inferred", "rejected", "all"],
          description: "Status filter (default: confirmed).",
        },
        includeContent: {
          type: "boolean",
          description: "Include full markdown bodies (default: true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "aiw_load_skill",
    description: "Load an on-demand AIW skill by name with scope/permission guardrails.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill ID." },
        stage: { type: "string", description: "Optional SDD stage." },
        lane: { type: "string", enum: ["light", "adaptive", "full"] },
        paths: { type: "array", items: { type: "string" } },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
];

export type McpOverheadReport = {
  toolCount: number;
  characters: number;
  estimatedTokensPerTurn: number;
  projected10Turns: number;
  projected25Turns: number;
  projected50Turns: number;
  cliStandingTokensPerTurn: 0;
};

/** Measure the standing token overhead of exposing MCP_TOOLS on every turn vs CLI-first (0 standing tokens). */
export function measureMcpToolOverhead(): McpOverheadReport {
  const serialized = JSON.stringify(MCP_TOOLS);
  const characters = serialized.length;
  const estimatedTokensPerTurn = Math.ceil(characters / 4);
  return {
    toolCount: MCP_TOOLS.length,
    characters,
    estimatedTokensPerTurn,
    projected10Turns: estimatedTokensPerTurn * 10,
    projected25Turns: estimatedTokensPerTurn * 25,
    projected50Turns: estimatedTokensPerTurn * 50,
    cliStandingTokensPerTurn: 0,
  };
}
