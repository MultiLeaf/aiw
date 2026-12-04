import { APPROVAL_STAGES } from "../sdd/human-approval.js";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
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
