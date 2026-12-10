import { parseDocument } from "yaml";
import type { ResourceType } from "../packages/package-contract.js";
import type { Target } from "../core/types.js";
import { renderAgentForTarget } from "./agent-compiler.js";
import { renderSkillForTarget } from "./skill-compiler.js";

export interface RuleMetadata {
  description?: string;
  globs?: string[];
  alwaysApply?: boolean;
}

export interface ParsedRuleDocument {
  metadata: RuleMetadata;
  body: string;
}

/**
 * Default scoping metadata for dynamically generated rules (and fallback when
 * a rule file omits explicit YAML frontmatter).
 */
export const DEFAULT_RULE_METADATA: Readonly<Record<string, RuleMetadata>> = {
  "project-quality": {
    description: "Project-specific language, lint, and format quality gates.",
    globs: ["src/**", "lib/**", "app/**", "packages/**", "tests/**", "test/**", "scripts/**"],
    alwaysApply: false,
  },
  "tdd-project-policy": {
    description: "Project-specific test-first development policy and test commands.",
    globs: [
      "src/**",
      "lib/**",
      "app/**",
      "packages/**",
      "tests/**",
      "test/**",
      "**/*.test.*",
      "**/*.spec.*",
    ],
    alwaysApply: false,
  },
  "semantic-retrieval": {
    description: "Prefer hybrid semantic search and MCP tools over raw grep when exploring code.",
    globs: ["src/**", "lib/**", "app/**", "packages/**", "tests/**", "test/**"],
    alwaysApply: false,
  },
};

function normalizeGlobs(value: unknown): string[] | undefined {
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

/**
 * Parse optional leading YAML frontmatter (`description`, `globs`/`paths`, `alwaysApply`)
 * from a neutral rule markdown document.
 */
export function parseRuleDocument(content: string): ParsedRuleDocument {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) {
    return { metadata: {}, body: content };
  }
  const rawFrontmatter = match[1];
  const body = content.slice(match[0].length).replace(/^\r?\n+/, "");
  try {
    const doc = parseDocument(rawFrontmatter);
    const parsed = doc.toJS() as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { metadata: {}, body };
    }
    const record = parsed as Record<string, unknown>;
    const description =
      typeof record.description === "string" && record.description.trim().length > 0
        ? record.description.trim()
        : undefined;
    const globs = normalizeGlobs(record.globs) ?? normalizeGlobs(record.paths);
    const alwaysApply = typeof record.alwaysApply === "boolean" ? record.alwaysApply : undefined;
    return {
      metadata: {
        ...(description ? { description } : {}),
        ...(globs ? { globs } : {}),
        ...(alwaysApply !== undefined ? { alwaysApply } : {}),
      },
      body,
    };
  } catch {
    return { metadata: {}, body: content };
  }
}

function deriveDescription(id: string, body: string): string {
  const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  return heading || `AI Workflow rule: ${id}`;
}

function yamlQuoted(value: string): string {
  return JSON.stringify(value);
}

function formatYamlList(key: string, items: readonly string[]): string[] {
  return [`${key}:`, ...items.map((item) => `  - ${yamlQuoted(item)}`)];
}

/**
 * Render a neutral rule document into the target agent harness's native rule format:
 * - Cursor (`.cursor/rules/<id>.mdc`): `description`, `globs` (when file-scoped), `alwaysApply`
 * - Claude Code (`.claude/rules/<id>.md`): `paths` frontmatter only when file-scoped (omitted for global rules)
 * - Antigravity (`.agents/rules/<id>.md`): `trigger: glob` + `globs` when file-scoped, `trigger: always_on` when global
 * - Other targets (`codex`, `gemini`, `copilot`, `universal`): clean markdown body without target-specific frontmatter
 */
export function renderRuleForTarget(target: Target, id: string, content: string): string {
  const parsed = parseRuleDocument(content);
  const defaults = DEFAULT_RULE_METADATA[id];
  const description =
    parsed.metadata.description ?? defaults?.description ?? deriveDescription(id, parsed.body);
  const globs = parsed.metadata.globs ?? defaults?.globs;
  const isFileScoped =
    parsed.metadata.alwaysApply !== true && Array.isArray(globs) && globs.length > 0;
  const body = parsed.body.trimStart();
  const normalizedBody = body.endsWith("\n") ? body : `${body}\n`;

  if (target === "cursor") {
    const frontmatter = [
      "---",
      `description: ${yamlQuoted(description)}`,
      ...(isFileScoped ? formatYamlList("globs", globs) : []),
      `alwaysApply: ${isFileScoped ? "false" : "true"}`,
      "---",
      "",
    ].join("\n");
    return `${frontmatter}\n${normalizedBody}`;
  }

  if (target === "claude") {
    if (!isFileScoped) return normalizedBody;
    const frontmatter = ["---", ...formatYamlList("paths", globs), "---", ""].join("\n");
    return `${frontmatter}\n${normalizedBody}`;
  }

  if (target === "antigravity") {
    const frontmatter = [
      "---",
      `trigger: ${isFileScoped ? "glob" : "always_on"}`,
      `description: ${yamlQuoted(description)}`,
      ...(isFileScoped ? formatYamlList("globs", globs) : []),
      "---",
      "",
    ].join("\n");
    return `${frontmatter}\n${normalizedBody}`;
  }

  return normalizedBody;
}

/**
 * Render any bundled/generated resource content for a specific target.
 * Rules receive target-native scoping frontmatter; role agents are compiled into
 * target-native agent definitions; other resource types pass through unchanged.
 */
export function renderResourceContentForTarget(
  target: Target,
  type: ResourceType,
  id: string,
  content: string,
): string {
  if (type === "rules") return renderRuleForTarget(target, id, content);
  if (type === "agents") return renderAgentForTarget(target, id, content);
  if (type === "skills") return renderSkillForTarget(target, id, content);
  return content;
}
