/**
 * Frozen v1.0.0 Public Stability Contracts for @multileaf/ai-workflow.
 *
 * SemVer guarantees:
 * - State file schema versions under `.aiw/` are additive-only within v1.x.
 * - `BLOCKING_REASON_CODES` entries are never removed or renamed within v1.x.
 * - MCP tool names, resource URIs, and `package.json` subpath exports are frozen for v1.x.
 */

import { BLOCKING_REASON_CODES, type BlockingReasonCode } from "./core/blocking-reasons.js";
import { MCP_RESOURCES, MCP_TOOLS } from "./mcp/server.js";

export const V1_CONTRACT_VERSION = "1.0.0" as const;

/** Frozen schema version numbers for durable `.aiw/` state and artifact files. */
export const V1_SCHEMA_VERSIONS = {
  "manifest.yml": 1,
  "profile.yml": 1,
  "workflow.yml": 1,
  "approvals.yml": 1,
  "ownership.yml": 1,
  "settings.yml": 1,
  "organization.yml": 1,
  "orchestration.yml": 1,
  "telemetry-buffer.jsonl": 1,
  "checkpoints/usage-sidecar.yml": 1,
  "digests/*.yml": 1,
  "standards/index.yml": 1,
  "semantic/index.json": 2,
} as const;

export type V1SchemaFile = keyof typeof V1_SCHEMA_VERSIONS;

/** Frozen `BlockingError` reason codes guaranteed across v1.x. */
export const V1_BLOCKING_REASON_CODES: readonly BlockingReasonCode[] = [
  ...BLOCKING_REASON_CODES,
] as const;

/** Frozen MCP tool names exposed by `aiw mcp` across v1.x. */
export const V1_MCP_TOOLS = [
  "aiw_semantic_query",
  "aiw_next",
  "aiw_status",
  "aiw_workflow_summary",
  "aiw_risk_assess",
  "aiw_read_slice",
  "aiw_stage_digest",
  "aiw_gate_check",
  "aiw_standards",
] as const;

/** Frozen MCP resource URIs exposed by `aiw mcp` across v1.x. */
export const V1_MCP_RESOURCES = ["aiw://profile", "aiw://workflow", "aiw://standards"] as const;

/** Frozen `package.json` subpath exports guaranteed across v1.x. */
export const V1_PUBLIC_EXPORTS = [
  ".",
  "./plugin-sdk",
  "./orchestration",
  "./mcp",
  "./contracts",
] as const;

/** Verify runtime MCP definitions match the frozen v1 contract. */
export function verifyV1McpSurface(): {
  missingTools: string[];
  missingResources: string[];
} {
  const activeTools = new Set(MCP_TOOLS.map((tool) => tool.name));
  const activeResources = new Set(MCP_RESOURCES.map((resource) => resource.uri));
  return {
    missingTools: V1_MCP_TOOLS.filter((name) => !activeTools.has(name)),
    missingResources: V1_MCP_RESOURCES.filter((uri) => !activeResources.has(uri)),
  };
}
