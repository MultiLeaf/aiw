import { parseDocument } from "yaml";
import type { HumanApprovalStage, Target } from "../core/types.js";

export type SkillExposure = "core" | "on-demand";
export type SkillAccessMode = "read-only" | "write";
export type SkillLane = "light" | "adaptive" | "full";
export type SkillExposureConfigMode = "core" | "all";

export interface SkillScopeMetadata {
  lanes?: SkillLane[];
  stages?: HumanApprovalStage[];
  paths?: string[];
}

export interface SkillPermissionsMetadata {
  mode?: SkillAccessMode;
  allowedTools?: string[];
  allowedMcp?: string[];
}

export interface SkillLimitsMetadata {
  maxTokens?: number;
}

export interface SkillMetadata {
  name?: string;
  description?: string;
  exposure?: SkillExposure;
  scope?: SkillScopeMetadata;
  permissions?: SkillPermissionsMetadata;
  limits?: SkillLimitsMetadata;
}

export interface ParsedSkillDocument {
  metadata: SkillMetadata;
  body: string;
}

const VALID_EXPOSURES = new Set<string>(["core", "on-demand"]);
const VALID_ACCESS_MODES = new Set<string>(["read-only", "write"]);
const VALID_LANES = new Set<string>(["light", "adaptive", "full"]);

/**
 * Core entry skills exposed directly to the target harness by default.
 * All other skills remain in `.aiw/resources/skills/` and are loaded on demand
 * via `aiw skills load <name>` / `aiw next` to eliminate startup index bloat.
 */
export const CORE_SKILL_IDS: ReadonlySet<string> = new Set([
  "ai-init",
  "ticket",
  "bugfix-diagnosis",
  "research",
]);

const CLAUDE_CAPABILITY_MAP: Readonly<Record<string, string[]>> = {
  read: ["Read"],
  search: ["Grep", "Glob"],
  edit: ["Edit", "Write", "MultiEdit"],
  execute: ["Bash"],
  web: ["WebFetch", "WebSearch"],
};

/**
 * Default declarative scoping, permissions, and exposure metadata for bundled skills.
 * Explicit YAML frontmatter inside a skill document always overrides these defaults.
 */
export const DEFAULT_SKILL_METADATA: Readonly<Record<string, SkillMetadata>> = {
  "ai-init": {
    exposure: "core",
    scope: { lanes: ["light", "adaptive", "full"] },
    permissions: { mode: "write" },
    limits: { maxTokens: 4500 },
  },
  ticket: {
    exposure: "core",
    scope: { lanes: ["light", "adaptive", "full"] },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "bugfix-diagnosis": {
    exposure: "core",
    scope: { lanes: ["adaptive", "full"], stages: ["diagnosis"] },
    permissions: { mode: "read-only", allowedTools: ["read", "search", "execute"] },
    limits: { maxTokens: 2000 },
  },
  research: {
    exposure: "core",
    scope: { lanes: ["light", "adaptive", "full"] },
    permissions: { mode: "read-only", allowedTools: ["read", "search", "web"] },
    limits: { maxTokens: 2000 },
  },
  brainstorming: {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["brainstorming"] },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "product-requirements": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["product-requirements"] },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "requirements-specification": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["specification"] },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "technical-design": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["technical-design"] },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "implementation-planning": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["plan"] },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "tdd-development": {
    exposure: "on-demand",
    scope: { lanes: ["light", "adaptive", "full"], stages: ["implementation"] },
    permissions: { mode: "write" },
    limits: { maxTokens: 2500 },
  },
  verification: {
    exposure: "on-demand",
    scope: { lanes: ["light", "adaptive", "full"], stages: ["verification"] },
    permissions: { mode: "write", allowedTools: ["read", "search", "execute", "edit"] },
    limits: { maxTokens: 2000 },
  },
  "code-review": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["review"] },
    permissions: { mode: "read-only", allowedTools: ["read", "search", "execute"] },
    limits: { maxTokens: 2000 },
  },
  "security-review": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["review", "technical-design"] },
    permissions: { mode: "read-only", allowedTools: ["read", "search"] },
    limits: { maxTokens: 2000 },
  },
  "review-judge-a": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["review"] },
    permissions: { mode: "read-only", allowedTools: ["read", "search"] },
    limits: { maxTokens: 2000 },
  },
  "review-judge-b": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["review"] },
    permissions: { mode: "read-only", allowedTools: ["read", "search"] },
    limits: { maxTokens: 2000 },
  },
  "review-refuter": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["review"] },
    permissions: { mode: "read-only", allowedTools: ["read", "search", "execute"] },
    limits: { maxTokens: 2000 },
  },
  "pr-submission": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["pr"] },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "documentation-maintenance": {
    exposure: "on-demand",
    scope: {
      lanes: ["adaptive", "full"],
      stages: ["traceability", "pr"],
      paths: ["docs/**", "README.md", "CHANGELOG.md"],
    },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "adapter-development": {
    exposure: "on-demand",
    scope: {
      lanes: ["adaptive", "full"],
      stages: ["technical-design", "implementation"],
      paths: ["src/adapters/**"],
    },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "skill-authoring": {
    exposure: "on-demand",
    scope: {
      lanes: ["adaptive", "full"],
      stages: ["implementation"],
      paths: ["resources/skills/**", ".aiw/resources/skills/**"],
    },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "resource-evaluator": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"], stages: ["assessment"] },
    permissions: { mode: "read-only", allowedTools: ["read", "search"] },
    limits: { maxTokens: 2000 },
  },
  "project-init": {
    exposure: "on-demand",
    scope: { lanes: ["adaptive", "full"] },
    permissions: { mode: "write" },
    limits: { maxTokens: 2000 },
  },
  "release-management": {
    exposure: "on-demand",
    scope: {
      lanes: ["full"],
      stages: ["pr"],
      paths: ["package.json", "CHANGELOG.md", ".github/workflows/**"],
    },
    permissions: { mode: "write" },
    limits: { maxTokens: 2500 },
  },
};

function normalizeStringList(value: unknown): string[] | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    const items = value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  if (Array.isArray(value)) {
    const items = value
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseScope(raw: unknown): SkillScopeMetadata | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const lanesRaw = normalizeStringList(rec.lanes);
  const lanes = lanesRaw?.filter((item): item is SkillLane => VALID_LANES.has(item));
  const stages = normalizeStringList(rec.stages) as HumanApprovalStage[] | undefined;
  const paths = normalizeStringList(rec.paths) ?? normalizeStringList(rec.globs);
  const scope: SkillScopeMetadata = {
    ...(lanes && lanes.length > 0 ? { lanes } : {}),
    ...(stages && stages.length > 0 ? { stages } : {}),
    ...(paths && paths.length > 0 ? { paths } : {}),
  };
  return Object.keys(scope).length > 0 ? scope : undefined;
}

function parsePermissions(raw: unknown): SkillPermissionsMetadata | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const mode =
    typeof rec.mode === "string" && VALID_ACCESS_MODES.has(rec.mode.trim())
      ? (rec.mode.trim() as SkillAccessMode)
      : undefined;
  const allowedTools =
    normalizeStringList(rec.allowedTools) ?? normalizeStringList(rec["allowed-tools"]);
  const allowedMcp = normalizeStringList(rec.allowedMcp) ?? normalizeStringList(rec["allowed-mcp"]);
  const permissions: SkillPermissionsMetadata = {
    ...(mode ? { mode } : {}),
    ...(allowedTools ? { allowedTools } : {}),
    ...(allowedMcp ? { allowedMcp } : {}),
  };
  return Object.keys(permissions).length > 0 ? permissions : undefined;
}

function parseLimits(raw: unknown): SkillLimitsMetadata | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const rawMax = rec.maxTokens ?? rec["max-tokens"];
  const maxTokens =
    typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
      ? Math.floor(rawMax)
      : undefined;
  return maxTokens !== undefined ? { maxTokens } : undefined;
}

function mergeMetadata(base: SkillMetadata | undefined, parsed: SkillMetadata): SkillMetadata {
  if (!base) return parsed;
  const scope: SkillScopeMetadata | undefined =
    base.scope || parsed.scope
      ? {
          ...(base.scope ?? {}),
          ...(parsed.scope ?? {}),
        }
      : undefined;
  const permissions: SkillPermissionsMetadata | undefined =
    base.permissions || parsed.permissions
      ? {
          ...(base.permissions ?? {}),
          ...(parsed.permissions ?? {}),
        }
      : undefined;
  const limits: SkillLimitsMetadata | undefined =
    base.limits || parsed.limits
      ? {
          ...(base.limits ?? {}),
          ...(parsed.limits ?? {}),
        }
      : undefined;
  return {
    ...(base.name ? { name: base.name } : {}),
    ...(base.description ? { description: base.description } : {}),
    ...(base.exposure ? { exposure: base.exposure } : {}),
    ...parsed,
    ...(scope ? { scope } : {}),
    ...(permissions ? { permissions } : {}),
    ...(limits ? { limits } : {}),
  };
}

/**
 * Parse a neutral skill markdown document with optional additive AIW YAML frontmatter
 * (`name`, `description`, `exposure`, `scope`, `permissions`, `limits`), merged with
 * bundled defaults when `id` is known.
 */
export function parseSkillDocument(content: string, id?: string): ParsedSkillDocument {
  const defaults = id ? DEFAULT_SKILL_METADATA[id] : undefined;
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) {
    return { metadata: defaults ? { ...defaults } : {}, body: content };
  }
  const rawFrontmatter = match[1];
  const body = content.slice(match[0].length).replace(/^\r?\n+/, "");
  try {
    const doc = parseDocument(rawFrontmatter);
    const parsed = doc.toJS() as unknown;
    const record = asRecord(parsed);
    if (!record) {
      return { metadata: defaults ? { ...defaults } : {}, body };
    }
    const name =
      typeof record.name === "string" && record.name.trim().length > 0
        ? record.name.trim()
        : undefined;
    const description =
      typeof record.description === "string" && record.description.trim().length > 0
        ? record.description.trim()
        : undefined;
    const exposure =
      typeof record.exposure === "string" && VALID_EXPOSURES.has(record.exposure.trim())
        ? (record.exposure.trim() as SkillExposure)
        : undefined;
    const scope = parseScope(record.scope);
    const permissions = parsePermissions(record.permissions);
    // Support top-level `allowed-tools` alias if authored directly in Claude-style frontmatter
    const topAllowedTools = normalizeStringList(record["allowed-tools"]);
    const mergedPermissions =
      permissions || topAllowedTools
        ? { ...(topAllowedTools ? { allowedTools: topAllowedTools } : {}), ...(permissions ?? {}) }
        : undefined;
    const limits = parseLimits(record.limits);
    const extracted: SkillMetadata = {
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
      ...(exposure ? { exposure } : {}),
      ...(scope ? { scope } : {}),
      ...(mergedPermissions ? { permissions: mergedPermissions } : {}),
      ...(limits ? { limits } : {}),
    };
    return {
      metadata: mergeMetadata(defaults, extracted),
      body,
    };
  } catch {
    return { metadata: defaults ? { ...defaults } : {}, body: content };
  }
}

/**
 * Determine whether a skill should be exposed directly to the target harness (`core`)
 * or kept in the internal `.aiw/resources/skills/` catalog (`on-demand`).
 */
export function resolveSkillExposure(id: string, metadata?: SkillMetadata): SkillExposure {
  if (metadata?.exposure) return metadata.exposure;
  return CORE_SKILL_IDS.has(id) ? "core" : "on-demand";
}

function yamlValue(value: string): string {
  // Keep clean plain single-line YAML when safe, JSON-quoted when special chars exist.
  if (
    /^[A-Za-z0-9][A-Za-z0-9 _.,/()-]*$/.test(value) &&
    !value.includes(": ") &&
    !value.startsWith("- ")
  ) {
    return value;
  }
  return JSON.stringify(value);
}

function deriveDescription(id: string, body: string): string {
  const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  return heading || `AI Workflow skill: ${id}`;
}

function mapClaudeAllowedTools(permissions?: SkillPermissionsMetadata): string[] {
  if (!permissions) return [];
  const rawTools = permissions.allowedTools;
  if (rawTools && rawTools.length > 0) {
    const mapped = new Set<string>();
    for (const tool of rawTools) {
      const capability = CLAUDE_CAPABILITY_MAP[tool.toLowerCase()];
      if (capability) {
        for (const nativeTool of capability) mapped.add(nativeTool);
      } else {
        mapped.add(tool);
      }
    }
    return [...mapped];
  }
  if (permissions.mode === "read-only") {
    return ["Read", "Grep", "Glob"];
  }
  return [];
}

/**
 * Compile a neutral skill document for a specific agent harness target:
 * - `universal`: preserves the full neutral YAML frontmatter (`scope`, `permissions`, `exposure`, `limits`)
 *   so `.aiw/resources/skills/<id>.md` remains the authoritative router source.
 * - `claude`: keeps `name`, `description`, and maps `permissions` to Claude's native `allowed-tools`,
 *   stripping unsupported AIW SDD keys (`exposure`, `scope`, `limits`, `permissions`).
 * - `codex`, `antigravity`, `cursor`, `gemini`, `copilot`: emits only portable `name` + `description`
 *   frontmatter, stripping AIW-only metadata cleanly so harnesses never pay raw YAML token bloat.
 */
export function renderSkillForTarget(target: Target, id: string, content: string): string {
  const normalizedOriginal = content.endsWith("\n") ? content : `${content}\n`;
  if (target === "universal") {
    return normalizedOriginal;
  }

  const parsed = parseSkillDocument(content, id);
  const name = parsed.metadata.name ?? id;
  const description = parsed.metadata.description ?? deriveDescription(id, parsed.body);
  const body = parsed.body.trimStart();
  const normalizedBody = body.endsWith("\n") ? body : `${body}\n`;

  const frontmatterLines = [
    "---",
    `name: ${yamlValue(name)}`,
    `description: ${yamlValue(description)}`,
  ];

  if (target === "claude") {
    const allowedTools = mapClaudeAllowedTools(parsed.metadata.permissions);
    if (allowedTools.length > 0) {
      frontmatterLines.push(`allowed-tools: ${allowedTools.join(", ")}`);
    }
  }

  frontmatterLines.push("---", "");
  return `${frontmatterLines.join("\n")}\n${normalizedBody}`;
}
