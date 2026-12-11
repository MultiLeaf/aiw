import { join } from "node:path";
import { parseDocument, stringify } from "yaml";
import {
  parseSkillDocument,
  resolveSkillExposure,
  type SkillAccessMode,
  type SkillExposure,
  type SkillLane,
  type SkillLimitsMetadata,
  type SkillPermissionsMetadata,
  type SkillScopeMetadata,
} from "../adapters/skill-compiler.js";
import type { FileSystem, HumanApprovalStage } from "../core/types.js";
import { loadBundledResources } from "../packages/bundled-resources.js";
import { loadInstalledPackSkills } from "../packages/pack-manager.js";

export type CatalogSkill = {
  id: string;
  name: string;
  description: string;
  exposure: SkillExposure;
  scope?: SkillScopeMetadata;
  permissions?: SkillPermissionsMetadata;
  limits?: SkillLimitsMetadata;
  source: "installed" | "bundled";
  path: string;
  body: string;
  estimatedTokens: number;
};

export type SkillFilter = {
  lane?: SkillLane;
  stage?: HumanApprovalStage;
  paths?: string[];
  exposure?: SkillExposure | "all";
  query?: string;
};

export type SkillIndexOverhead = {
  totalSkills: number;
  coreCount: number;
  onDemandCount: number;
  allIndexTokens: number;
  coreIndexTokens: number;
  savedTokensPerTurn: number;
  savingsPct: number;
};

export type LoadedSkillResult = {
  skill: CatalogSkill;
  withinBudget: boolean;
  scopeWarnings: string[];
  permissionSummary: string;
};

export type ActiveSkillGuard = {
  schema: 1;
  skill: string;
  mode: SkillAccessMode;
  allowedTools?: string[];
  allowedMcp?: string[];
  paths?: string[];
  loadedAt: string;
};

export type ToolPermissionRequest = {
  tool: string;
  mode?: "read" | "write";
  path?: string;
};

export type ToolPermissionDecision = {
  decision: "allow" | "deny";
  skill?: string;
  tool: string;
  inferredCapability: string;
  reason: string;
};

export const ACTIVE_SKILL_CHECKPOINT_REL = "checkpoints/active-skill.yml";

/** Primary on-demand skill IDs mapped per SDD stage for `aiw next` suggestions. */
export const STAGE_PRIMARY_SKILLS: Readonly<Record<HumanApprovalStage, readonly string[]>> = {
  brainstorming: ["brainstorming"],
  "product-requirements": ["product-requirements"],
  assessment: ["resource-evaluator"],
  specification: ["requirements-specification"],
  diagnosis: ["bugfix-diagnosis"],
  "technical-design": ["technical-design"],
  plan: ["implementation-planning"],
  implementation: ["tdd-development"],
  verification: ["verification"],
  review: ["code-review", "security-review"],
  traceability: ["documentation-maintenance"],
  pr: ["pr-submission"],
};

function normalizePosix(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .trim();
}

/** Deterministic glob matcher supporting `**`, `*`, and `?` on POSIX relative paths. */
export function skillGlobMatches(pattern: string, filePath: string): boolean {
  const normPattern = normalizePosix(pattern);
  const normFile = normalizePosix(filePath);
  if (!normPattern || !normFile) return false;
  if (normPattern === normFile) return true;
  let regex = "^";
  for (let i = 0; i < normPattern.length; i += 1) {
    const ch = normPattern[i];
    if (ch === "*") {
      if (normPattern[i + 1] === "*") {
        if (normPattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex).test(normFile);
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function buildCatalogEntry(
  id: string,
  rawContent: string,
  source: "installed" | "bundled",
  path: string,
): CatalogSkill {
  const parsed = parseSkillDocument(rawContent, id);
  const body = parsed.body.trim();
  const description =
    parsed.metadata.description ??
    (/^#\s+(.+)$/m.exec(body)?.[1]?.trim() || `AI Workflow skill: ${id}`);
  return {
    id,
    name: parsed.metadata.name ?? id,
    description,
    exposure: resolveSkillExposure(id, parsed.metadata),
    ...(parsed.metadata.scope ? { scope: parsed.metadata.scope } : {}),
    ...(parsed.metadata.permissions ? { permissions: parsed.metadata.permissions } : {}),
    ...(parsed.metadata.limits ? { limits: parsed.metadata.limits } : {}),
    source,
    path,
    body,
    estimatedTokens: estimateTokens(body),
  };
}

/**
 * Discover skills from the repository's neutral catalog (`.aiw/resources/skills/*.md`)
 * and optionally supplement with bundled catalog skills not yet synced.
 */
export function discoverCatalogSkills(
  fs: FileSystem,
  aiw: string,
  options: { includeBundled?: boolean } = {},
): CatalogSkill[] {
  const includeBundled = options.includeBundled !== false;
  const byId = new Map<string, CatalogSkill>();
  const neutralSkillsDir = join(aiw, "resources", "skills");

  if (fs.exists(neutralSkillsDir) && fs.list) {
    for (const entry of [...fs.list(neutralSkillsDir)].sort()) {
      const fullEntry = join(neutralSkillsDir, entry);
      const entryType = fs.pathType?.(fullEntry);
      if (entry.endsWith(".md") && (!entryType || entryType === "file")) {
        const id = entry.slice(0, -3);
        const content = fs.read(fullEntry);
        byId.set(id, buildCatalogEntry(id, content, "installed", `.aiw/resources/skills/${entry}`));
        continue;
      }
      const nestedSkill = join(fullEntry, "SKILL.md");
      if (fs.exists(nestedSkill) && (!fs.pathType || fs.pathType(nestedSkill) === "file")) {
        const content = fs.read(nestedSkill);
        byId.set(
          entry,
          buildCatalogEntry(entry, content, "installed", `.aiw/resources/skills/${entry}/SKILL.md`),
        );
      }
    }
  }

  for (const packSkill of loadInstalledPackSkills(fs, aiw)) {
    if (byId.has(packSkill.id)) continue;
    byId.set(
      packSkill.id,
      buildCatalogEntry(packSkill.id, packSkill.content, "installed", packSkill.path),
    );
  }

  if (includeBundled) {
    for (const resource of loadBundledResources("universal")) {
      if (resource.type !== "skills") continue;
      if (byId.has(resource.id)) continue;
      byId.set(
        resource.id,
        buildCatalogEntry(resource.id, resource.content, "bundled", resource.path),
      );
    }
  }

  return [...byId.values()].sort((a, b) => {
    if (a.exposure !== b.exposure) return a.exposure === "core" ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

export function filterCatalogSkills(
  skills: readonly CatalogSkill[],
  filter: SkillFilter = {},
): CatalogSkill[] {
  const query = filter.query?.trim().toLowerCase();
  const paths = (filter.paths ?? []).map(normalizePosix).filter(Boolean);

  return skills.filter((skill) => {
    if (filter.exposure && filter.exposure !== "all" && skill.exposure !== filter.exposure) {
      return false;
    }
    if (
      filter.lane &&
      skill.scope?.lanes &&
      skill.scope.lanes.length > 0 &&
      !skill.scope.lanes.includes(filter.lane)
    ) {
      return false;
    }
    if (
      filter.stage &&
      skill.scope?.stages &&
      skill.scope.stages.length > 0 &&
      !skill.scope.stages.includes(filter.stage)
    ) {
      return false;
    }
    if (paths.length > 0 && skill.scope?.paths && skill.scope.paths.length > 0) {
      const anyPathMatch = paths.some((file) =>
        skill.scope!.paths!.some((pattern) => skillGlobMatches(pattern, file)),
      );
      if (!anyPathMatch) return false;
    }
    if (query) {
      const haystack = `${skill.id} ${skill.name} ${skill.description}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

/**
 * Resolve recommended on-demand skills for an active SDD stage (plus any path-scoped matches).
 */
export function resolveStageSkills(
  fs: FileSystem,
  aiw: string,
  stage: HumanApprovalStage,
  options: { lane?: SkillLane; paths?: string[] } = {},
): string[] {
  const catalog = discoverCatalogSkills(fs, aiw, { includeBundled: true });
  const byId = new Map(catalog.map((s) => [s.id, s]));
  const result: string[] = [];

  for (const primaryId of STAGE_PRIMARY_SKILLS[stage] ?? []) {
    const entry = byId.get(primaryId);
    if (!entry) continue;
    // Core skills are already in the harness index; suggest on-demand skills here.
    if (entry.exposure === "on-demand") {
      if (options.lane && entry.scope?.lanes && !entry.scope.lanes.includes(options.lane)) continue;
      result.push(entry.id);
    }
  }

  const changedPaths = (options.paths ?? []).map(normalizePosix).filter(Boolean);
  if (changedPaths.length > 0) {
    for (const skill of catalog) {
      if (skill.exposure !== "on-demand") continue;
      if (result.includes(skill.id)) continue;
      if (!skill.scope?.paths || skill.scope.paths.length === 0) continue;
      if (skill.scope.stages && !skill.scope.stages.includes(stage)) continue;
      if (options.lane && skill.scope.lanes && !skill.scope.lanes.includes(options.lane)) continue;
      if (
        changedPaths.some((file) =>
          skill.scope!.paths!.some((pattern) => skillGlobMatches(pattern, file)),
        )
      ) {
        result.push(skill.id);
      }
    }
  }

  return result;
}

export function formatPermissionSummary(permissions?: SkillPermissionsMetadata): string {
  const mode = permissions?.mode ?? "write";
  const parts = [`mode=${mode}`];
  if (permissions?.allowedTools && permissions.allowedTools.length > 0) {
    parts.push(`allowedTools=${permissions.allowedTools.join(",")}`);
  }
  if (permissions?.allowedMcp && permissions.allowedMcp.length > 0) {
    parts.push(`allowedMcp=${permissions.allowedMcp.join(",")}`);
  }
  return parts.join(" | ");
}

/**
 * Load a single skill on demand by ID/name and check scope/budget compatibility against
 * the caller's active lane, stage, and paths.
 */
export function loadScopedSkill(
  fs: FileSystem,
  aiw: string,
  name: string,
  context: { lane?: SkillLane; stage?: HumanApprovalStage; paths?: string[] } = {},
): LoadedSkillResult | undefined {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/^skills\//, "");
  const catalog = discoverCatalogSkills(fs, aiw, { includeBundled: true });
  const skill = catalog.find(
    (item) => item.id.toLowerCase() === normalized || item.name.toLowerCase() === normalized,
  );
  if (!skill) return undefined;

  const scopeWarnings: string[] = [];
  if (
    context.lane &&
    skill.scope?.lanes &&
    skill.scope.lanes.length > 0 &&
    !skill.scope.lanes.includes(context.lane)
  ) {
    scopeWarnings.push(
      `Skill '${skill.id}' is scoped to lanes [${skill.scope.lanes.join(", ")}] (current lane: ${context.lane}).`,
    );
  }
  if (
    context.stage &&
    skill.scope?.stages &&
    skill.scope.stages.length > 0 &&
    !skill.scope.stages.includes(context.stage)
  ) {
    scopeWarnings.push(
      `Skill '${skill.id}' is scoped to stages [${skill.scope.stages.join(", ")}] (current stage: ${context.stage}).`,
    );
  }
  const paths = (context.paths ?? []).map(normalizePosix).filter(Boolean);
  if (paths.length > 0 && skill.scope?.paths && skill.scope.paths.length > 0) {
    const anyMatch = paths.some((file) =>
      skill.scope!.paths!.some((pattern) => skillGlobMatches(pattern, file)),
    );
    if (!anyMatch) {
      scopeWarnings.push(
        `Skill '${skill.id}' is path-scoped to [${skill.scope.paths.join(", ")}] (none matched: ${paths.join(", ")}).`,
      );
    }
  }

  const maxTokens = skill.limits?.maxTokens;
  const withinBudget = maxTokens === undefined || skill.estimatedTokens <= maxTokens;
  if (!withinBudget && maxTokens !== undefined) {
    scopeWarnings.push(
      `Skill '${skill.id}' estimated body (${skill.estimatedTokens} tok) exceeds declared limits.maxTokens (${maxTokens} tok).`,
    );
  }

  return {
    skill,
    withinBudget,
    scopeWarnings,
    permissionSummary: formatPermissionSummary(skill.permissions),
  };
}

function indexEntryLine(skill: CatalogSkill): string {
  return `- ${skill.name} (${skill.path}): ${skill.description}`;
}

/**
 * Measure the standing harness index token cost of exposing all skills vs only `core` skills.
 */
export function measureSkillIndexOverhead(skills: readonly CatalogSkill[]): SkillIndexOverhead {
  const coreSkills = skills.filter((skill) => skill.exposure === "core");
  const allText = skills.map(indexEntryLine).join("\n");
  const coreText = coreSkills.map(indexEntryLine).join("\n");
  const allIndexTokens = skills.length > 0 ? estimateTokens(allText) : 0;
  const coreIndexTokens = coreSkills.length > 0 ? estimateTokens(coreText) : 0;
  const savedTokensPerTurn = Math.max(0, allIndexTokens - coreIndexTokens);
  const savingsPct =
    allIndexTokens > 0 ? Math.round((savedTokensPerTurn / allIndexTokens) * 1000) / 10 : 0;

  return {
    totalSkills: skills.length,
    coreCount: coreSkills.length,
    onDemandCount: skills.length - coreSkills.length,
    allIndexTokens,
    coreIndexTokens,
    savedTokensPerTurn,
    savingsPct,
  };
}

export function serializeActiveSkillGuard(guard: ActiveSkillGuard): string {
  return stringify(guard);
}

export function parseActiveSkillGuard(content: string): ActiveSkillGuard | undefined {
  try {
    const doc = parseDocument(content);
    const parsed = doc.toJS() as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.skill !== "string" || !rec.skill.trim()) return undefined;
    const mode: SkillAccessMode = rec.mode === "read-only" ? "read-only" : "write";
    const allowedTools = Array.isArray(rec.allowedTools)
      ? rec.allowedTools.filter((v): v is string => typeof v === "string")
      : undefined;
    const allowedMcp = Array.isArray(rec.allowedMcp)
      ? rec.allowedMcp.filter((v): v is string => typeof v === "string")
      : undefined;
    const paths = Array.isArray(rec.paths)
      ? rec.paths.filter((v): v is string => typeof v === "string")
      : undefined;
    return {
      schema: 1,
      skill: rec.skill.trim(),
      mode,
      ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {}),
      ...(allowedMcp && allowedMcp.length > 0 ? { allowedMcp } : {}),
      ...(paths && paths.length > 0 ? { paths } : {}),
      loadedAt: typeof rec.loadedAt === "string" ? rec.loadedAt : "",
    };
  } catch {
    return undefined;
  }
}

export function writeActiveSkillGuard(
  fs: FileSystem,
  aiw: string,
  skill: CatalogSkill,
  now = new Date().toISOString(),
): ActiveSkillGuard {
  const guard: ActiveSkillGuard = {
    schema: 1,
    skill: skill.id,
    mode: skill.permissions?.mode ?? "write",
    ...(skill.permissions?.allowedTools ? { allowedTools: skill.permissions.allowedTools } : {}),
    ...(skill.permissions?.allowedMcp ? { allowedMcp: skill.permissions.allowedMcp } : {}),
    ...(skill.scope?.paths ? { paths: skill.scope.paths } : {}),
    loadedAt: now,
  };
  fs.write(join(aiw, ACTIVE_SKILL_CHECKPOINT_REL), serializeActiveSkillGuard(guard));
  return guard;
}

export function readActiveSkillGuard(fs: FileSystem, aiw: string): ActiveSkillGuard | undefined {
  const guardPath = join(aiw, ACTIVE_SKILL_CHECKPOINT_REL);
  if (!fs.exists(guardPath)) return undefined;
  return parseActiveSkillGuard(fs.read(guardPath));
}

export function clearActiveSkillGuard(fs: FileSystem, aiw: string): boolean {
  const guardPath = join(aiw, ACTIVE_SKILL_CHECKPOINT_REL);
  if (!fs.exists(guardPath)) return false;
  if (fs.remove) {
    fs.remove(guardPath);
    return true;
  }
  fs.write(guardPath, "");
  return true;
}

const WRITE_TOOL_NAMES = new Set([
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
]);

const READ_TOOL_NAMES = new Set(["read", "read_file", "view_file", "view_file_outline"]);
const SEARCH_TOOL_NAMES = new Set(["grep", "glob", "grep_search", "find_by_name", "list_dir"]);
const EXEC_TOOL_NAMES = new Set(["bash", "run_command", "shell", "execute"]);
const WEB_TOOL_NAMES = new Set(["webfetch", "websearch", "search_web", "read_url_content"]);

export function inferToolCapability(toolName: string): {
  capability: string;
  isWrite: boolean;
  mcpServer?: string;
} {
  const trimmed = toolName.trim();
  const lower = trimmed.toLowerCase();
  const mcpMatch = /^mcp__([^_][^_]*?)__/i.exec(trimmed);
  if (mcpMatch) {
    return { capability: "mcp", isWrite: false, mcpServer: mcpMatch[1].toLowerCase() };
  }
  if (WRITE_TOOL_NAMES.has(lower)) return { capability: "edit", isWrite: true };
  if (READ_TOOL_NAMES.has(lower)) return { capability: "read", isWrite: false };
  if (SEARCH_TOOL_NAMES.has(lower)) return { capability: "search", isWrite: false };
  if (EXEC_TOOL_NAMES.has(lower)) return { capability: "execute", isWrite: false };
  if (WEB_TOOL_NAMES.has(lower)) return { capability: "web", isWrite: false };
  return { capability: lower, isWrite: false };
}

/**
 * Enforce declared skill permissions (`read-only`, `allowedTools`, `allowedMcp`, `scope.paths`)
 * at runtime for `aiw policy check-tool` and harness `PreToolUse` hooks.
 */
export function evaluateSkillToolPermission(
  guard: ActiveSkillGuard | undefined,
  request: ToolPermissionRequest,
): ToolPermissionDecision {
  const info = inferToolCapability(request.tool);
  const isWriteAction = request.mode === "write" || (request.mode !== "read" && info.isWrite);

  if (!guard) {
    return {
      decision: "allow",
      tool: request.tool,
      inferredCapability: info.capability,
      reason: "No active scoped skill guardrail is set.",
    };
  }

  if (guard.mode === "read-only" && isWriteAction) {
    return {
      decision: "deny",
      skill: guard.skill,
      tool: request.tool,
      inferredCapability: info.capability,
      reason: `Active skill '${guard.skill}' is read-only; write tool '${request.tool}' is denied.`,
    };
  }

  if (info.mcpServer && guard.allowedMcp && guard.allowedMcp.length > 0) {
    const allowedMcp = new Set(guard.allowedMcp.map((item) => item.toLowerCase()));
    if (!allowedMcp.has(info.mcpServer)) {
      return {
        decision: "deny",
        skill: guard.skill,
        tool: request.tool,
        inferredCapability: info.capability,
        reason: `Active skill '${guard.skill}' restricts MCP servers to [${guard.allowedMcp.join(", ")}]; server '${info.mcpServer}' is denied.`,
      };
    }
  }

  if (!info.mcpServer && guard.allowedTools && guard.allowedTools.length > 0) {
    const allowedSet = new Set(guard.allowedTools.map((item) => item.toLowerCase()));
    const toolLower = request.tool.trim().toLowerCase();
    const matches =
      allowedSet.has(info.capability) ||
      allowedSet.has(toolLower) ||
      [...allowedSet].some((allowed) => toolLower.startsWith(`${allowed} `));
    if (!matches) {
      return {
        decision: "deny",
        skill: guard.skill,
        tool: request.tool,
        inferredCapability: info.capability,
        reason: `Active skill '${guard.skill}' restricts tools to [${guard.allowedTools.join(", ")}]; '${request.tool}' (${info.capability}) is denied.`,
      };
    }
  }

  if (isWriteAction && request.path && guard.paths && guard.paths.length > 0) {
    const targetPath = normalizePosix(request.path);
    const matchesPath = guard.paths.some((pattern) => skillGlobMatches(pattern, targetPath));
    if (!matchesPath) {
      return {
        decision: "deny",
        skill: guard.skill,
        tool: request.tool,
        inferredCapability: info.capability,
        reason: `Active skill '${guard.skill}' restricts edits to [${guard.paths.join(", ")}]; '${targetPath}' is outside scope.`,
      };
    }
  }

  return {
    decision: "allow",
    skill: guard.skill,
    tool: request.tool,
    inferredCapability: info.capability,
    reason: `Allowed by active skill '${guard.skill}' (${guard.mode}).`,
  };
}

/**
 * Parse a Claude Code / Antigravity `PreToolUse` JSON payload from stdin into a tool permission request.
 */
export function parseHookToolPayload(raw: string): ToolPermissionRequest | undefined {
  if (!raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const tool =
      (typeof parsed.tool_name === "string" && parsed.tool_name) ||
      (typeof parsed.toolName === "string" && parsed.toolName) ||
      (typeof parsed.tool === "string" && parsed.tool);
    if (!tool) return undefined;
    const input =
      parsed.tool_input && typeof parsed.tool_input === "object"
        ? (parsed.tool_input as Record<string, unknown>)
        : parsed.toolInput && typeof parsed.toolInput === "object"
          ? (parsed.toolInput as Record<string, unknown>)
          : undefined;
    const rawPath =
      (typeof input?.file_path === "string" && input.file_path) ||
      (typeof input?.path === "string" && input.path) ||
      (typeof input?.TargetFile === "string" && input.TargetFile) ||
      (typeof input?.Path === "string" && input.Path) ||
      undefined;
    return {
      tool,
      ...(rawPath ? { path: rawPath } : {}),
    };
  } catch {
    return undefined;
  }
}

export function formatSkillList(
  skills: readonly CatalogSkill[],
  overhead: SkillIndexOverhead,
  compact = false,
): string {
  if (compact) {
    const header = `skills=${skills.length} (core=${overhead.coreCount}, on-demand=${overhead.onDemandCount}) | index_savings=-${overhead.savingsPct}% (${overhead.coreIndexTokens} vs ${overhead.allIndexTokens} tok/turn)`;
    const items = skills
      .map(
        (s) =>
          `${s.id}[${s.exposure === "core" ? "core" : "od"},${s.permissions?.mode ?? "write"}${s.scope?.stages ? `,${s.scope.stages.join("+")}` : ""}]`,
      )
      .join(", ");
    return `${header}\n${items || "none"}`;
  }

  const lines = [
    `Catalog skills (${skills.length}): ${overhead.coreCount} core harness-indexed, ${overhead.onDemandCount} on-demand router catalog`,
    `Startup index overhead: ~${overhead.coreIndexTokens} tok/turn (vs ~${overhead.allIndexTokens} tok/turn if all exposed; saves ~${overhead.savedTokensPerTurn} tok/turn, -${overhead.savingsPct}%)`,
    "",
  ];
  for (const skill of skills) {
    const scopeParts = [
      skill.scope?.stages ? `stages=${skill.scope.stages.join(",")}` : "",
      skill.scope?.lanes ? `lanes=${skill.scope.lanes.join(",")}` : "",
      skill.scope?.paths ? `paths=${skill.scope.paths.join(",")}` : "",
    ].filter(Boolean);
    lines.push(
      `- ${skill.id} [${skill.exposure}] (${skill.permissions?.mode ?? "write"}, ~${skill.estimatedTokens} tok${scopeParts.length ? `; ${scopeParts.join("; ")}` : ""}) — ${skill.description}`,
    );
  }
  lines.push("", "Load any skill on demand: aiw skills load <name>");
  return lines.join("\n");
}

export function formatLoadedSkill(loaded: LoadedSkillResult, compact = false): string {
  const { skill, scopeWarnings, permissionSummary } = loaded;
  const headerLines = [
    `[skill:${skill.id}] exposure=${skill.exposure} | ${permissionSummary} | ~${skill.estimatedTokens} tok`,
    ...(skill.scope?.paths ? [`[scope-paths] ${skill.scope.paths.join(", ")}`] : []),
    ...scopeWarnings.map((warning) => `[scope-warning] ${warning}`),
  ];
  if (compact) {
    return `${headerLines.join("\n")}\n---\n${skill.body}`;
  }
  return `${headerLines.join("\n")}\n\n${skill.body}`;
}
