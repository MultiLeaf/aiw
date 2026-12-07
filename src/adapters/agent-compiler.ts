import { parseDocument } from "yaml";
import type { HumanApprovalStage, Target } from "../core/types.js";

export type AgentAccessMode = "read-only" | "write";
export type AgentModelTier = "fast" | "balanced" | "reasoning" | "inherit";
export type AgentToolCapability = "read" | "search" | "edit" | "execute" | "web";

const VALID_ACCESS_MODES = new Set<string>(["read-only", "write"]);
const VALID_MODEL_TIERS = new Set<string>(["fast", "balanced", "reasoning", "inherit"]);
const VALID_TOOLS = new Set<string>(["read", "search", "edit", "execute", "web"]);

export interface AgentRoleMetadata {
  name?: string;
  description?: string;
  role?: string;
  stages?: HumanApprovalStage[];
  access?: AgentAccessMode;
  tools?: AgentToolCapability[];
  modelTier?: AgentModelTier;
  disallowedActions?: string[];
}

export interface ParsedAgentDocument {
  metadata: AgentRoleMetadata;
  body: string;
}

const CLAUDE_TOOL_MAP: Readonly<Record<AgentToolCapability, string[]>> = {
  read: ["Read"],
  search: ["Grep", "Glob"],
  edit: ["Edit", "Write", "MultiEdit"],
  execute: ["Bash"],
  web: ["WebFetch", "WebSearch"],
};

const CLAUDE_MODEL_MAP: Readonly<Record<AgentModelTier, string>> = {
  fast: "haiku",
  balanced: "sonnet",
  reasoning: "opus",
  inherit: "inherit",
};

const GEMINI_TOOL_MAP: Readonly<Record<AgentToolCapability, string[]>> = {
  read: ["read_file"],
  search: ["grep_search", "glob"],
  edit: ["replace", "write_file"],
  execute: ["run_shell_command"],
  web: ["web_fetch"],
};

const COPILOT_TOOL_MAP: Readonly<Record<AgentToolCapability, string[]>> = {
  read: ["read"],
  search: ["search"],
  edit: ["edit"],
  execute: ["execute"],
  web: ["web"],
};

function normalizeStringList(value: unknown): string[] | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    const cleaned = value
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    return cleaned.length > 0 ? cleaned : undefined;
  }
  return undefined;
}

/** Parse optional neutral role YAML frontmatter from an agent markdown document. */
export function parseAgentDocument(content: string): ParsedAgentDocument {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { metadata: {}, body: content };
  const rawFrontmatter = match[1];
  const body = content.slice(match[0].length).replace(/^\r?\n+/, "");
  try {
    const doc = parseDocument(rawFrontmatter);
    const parsed = doc.toJS() as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { metadata: {}, body };
    }
    const record = parsed as Record<string, unknown>;
    const name =
      typeof record.name === "string" && record.name.trim().length > 0
        ? record.name.trim()
        : undefined;
    const description =
      typeof record.description === "string" && record.description.trim().length > 0
        ? record.description.trim()
        : undefined;
    const role =
      typeof record.role === "string" && record.role.trim().length > 0
        ? record.role.trim()
        : undefined;
    const stages = normalizeStringList(record.stages) as HumanApprovalStage[] | undefined;
    const access =
      typeof record.access === "string" && VALID_ACCESS_MODES.has(record.access)
        ? (record.access as AgentAccessMode)
        : undefined;
    const rawTools = normalizeStringList(record.tools);
    const tools = rawTools?.filter((t): t is AgentToolCapability => VALID_TOOLS.has(t));
    const modelTier =
      typeof record.modelTier === "string" && VALID_MODEL_TIERS.has(record.modelTier)
        ? (record.modelTier as AgentModelTier)
        : undefined;
    const disallowedActions = normalizeStringList(record.disallowedActions);
    return {
      metadata: {
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
        ...(role ? { role } : {}),
        ...(stages && stages.length > 0 ? { stages } : {}),
        ...(access ? { access } : {}),
        ...(tools && tools.length > 0 ? { tools } : {}),
        ...(modelTier ? { modelTier } : {}),
        ...(disallowedActions && disallowedActions.length > 0 ? { disallowedActions } : {}),
      },
      body,
    };
  } catch {
    return { metadata: {}, body: content };
  }
}

function deriveDescription(id: string, body: string): string {
  const paragraph = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("-"));
  if (paragraph) return paragraph.slice(0, 180);
  const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  return heading ? `AI Workflow specialist role: ${heading}` : `AI Workflow role agent: ${id}`;
}

function effectiveTools(meta: AgentRoleMetadata): AgentToolCapability[] {
  const base: AgentToolCapability[] =
    meta.tools && meta.tools.length > 0
      ? [...meta.tools]
      : meta.access === "read-only"
        ? ["read", "search"]
        : ["read", "search", "edit", "execute"];
  return meta.access === "read-only" ? base.filter((tool) => tool !== "edit") : base;
}

function mapTools(
  tools: readonly AgentToolCapability[],
  mapping: Readonly<Record<AgentToolCapability, string[]>>,
): string[] {
  return [...new Set(tools.flatMap((cap) => mapping[cap] ?? []))];
}

function yamlQuoted(value: string): string {
  return JSON.stringify(value);
}

function renderContractBlock(
  target: Target,
  name: string,
  meta: AgentRoleMetadata,
  tools: readonly AgentToolCapability[],
): string {
  const access = meta.access ?? "write";
  const modelTier = meta.modelTier ?? "inherit";
  const stages = meta.stages && meta.stages.length > 0 ? meta.stages.join(", ") : "on-demand";
  const delegationHint =
    target === "antigravity"
      ? "Invoke as an isolated subagent role via `invoke_subagent` with task-scoped context."
      : target === "codex"
        ? "Delegate this role with bounded task scope and verify outputs via `npx --yes --package=@multileaf/ai-workflow -- aiw gate`."
        : target === "cursor"
          ? "Reference this role card in Cursor chat/composer when executing its assigned SDD stages."
          : "Use this role contract when delegating SDD stage work.";
  return [
    "## Role Contract",
    `- Role: ${meta.role ?? name}`,
    `- SDD Stages: ${stages}`,
    `- Access: ${access}${access === "read-only" ? " (must not edit production files)" : ""}`,
    `- Capabilities: ${tools.join(", ")}`,
    `- Model Tier: ${modelTier}`,
    `- Harness Note: ${delegationHint}`,
  ].join("\n");
}

/**
 * Compile a neutral role-based agent definition into a target harness's native agent format:
 * - `claude` (`.claude/agents/<id>.md`): native Claude Code subagent frontmatter (`name`, `description`, `tools`, `disallowedTools`, `model`)
 * - `copilot` (`.github/agents/<id>.md`): native GitHub Copilot custom agent frontmatter (`name`, `description`, `tools`)
 * - `gemini` (`.gemini/agents/<id>.md`): native Gemini CLI local agent frontmatter (`name`, `description`, `kind: local`, `tools`)
 * - `codex` / `cursor` / `antigravity`: portable role frontmatter + compact Role Contract block
 * - `universal`: preserves the canonical neutral agent document unchanged
 */
export function renderAgentForTarget(target: Target, id: string, content: string): string {
  if (target === "universal") {
    const trimmed = content.trimStart();
    return trimmed.endsWith("\n") ? trimmed : `${trimmed}\n`;
  }

  const parsed = parseAgentDocument(content);
  const meta = parsed.metadata;
  const name = meta.name ?? id;
  const description = meta.description ?? deriveDescription(id, parsed.body);
  const access = meta.access ?? "write";
  const modelTier = meta.modelTier ?? "inherit";
  const tools = effectiveTools(meta);
  const body = parsed.body.trimStart();
  const normalizedBody = body.endsWith("\n") ? body : `${body}\n`;

  if (target === "claude") {
    const claudeTools = mapTools(tools, CLAUDE_TOOL_MAP);
    const frontmatter = [
      "---",
      `name: ${name}`,
      `description: ${yamlQuoted(description)}`,
      `tools: ${claudeTools.join(", ")}`,
      ...(access === "read-only" ? ["disallowedTools: Edit, Write, MultiEdit"] : []),
      `model: ${CLAUDE_MODEL_MAP[modelTier]}`,
      "---",
      "",
    ].join("\n");
    const stagesLine =
      meta.stages && meta.stages.length > 0 ? `\nSDD Stages: ${meta.stages.join(", ")}\n` : "";
    return `${frontmatter}\n${normalizedBody}${stagesLine}`;
  }

  if (target === "copilot") {
    const copilotTools = mapTools(tools, COPILOT_TOOL_MAP);
    const frontmatter = [
      "---",
      `name: ${name}`,
      `description: ${yamlQuoted(description)}`,
      `tools: [${copilotTools.map((t) => `'${t}'`).join(", ")}]`,
      "---",
      "",
    ].join("\n");
    const contract = renderContractBlock(target, name, meta, tools);
    return `${frontmatter}\n${normalizedBody}\n${contract}\n`;
  }

  if (target === "gemini") {
    const geminiTools = mapTools(tools, GEMINI_TOOL_MAP);
    const frontmatter = [
      "---",
      `name: ${name}`,
      `description: ${yamlQuoted(description)}`,
      "kind: local",
      "tools:",
      ...geminiTools.map((tool) => `  - ${tool}`),
      "---",
      "",
    ].join("\n");
    const contract = renderContractBlock(target, name, meta, tools);
    return `${frontmatter}\n${normalizedBody}\n${contract}\n`;
  }

  // Codex, Cursor, Antigravity: structured portable role frontmatter + Role Contract block.
  const frontmatter = [
    "---",
    `name: ${name}`,
    `description: ${yamlQuoted(description)}`,
    `role: ${meta.role ?? name}`,
    ...(meta.stages && meta.stages.length > 0 ? [`stages: [${meta.stages.join(", ")}]`] : []),
    `access: ${access}`,
    `modelTier: ${modelTier}`,
    "---",
    "",
  ].join("\n");
  const contract = renderContractBlock(target, name, meta, tools);
  return `${frontmatter}\n${normalizedBody}\n${contract}\n`;
}
