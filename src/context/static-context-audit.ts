import { join } from "node:path";
import type { FileSystem } from "../core/types.js";
import { parseRuleDocument } from "../adapters/rule-frontmatter.js";
import { parseSkillDocument, resolveSkillExposure } from "../adapters/skill-compiler.js";
import { estimateTokens } from "./context-benchmark.js";

/**
 * Static Context Budget Auditor & Prompt-Cache Stability Checker (V160-002).
 *
 * Quantifies the fixed per-turn startup context tax injected into coding-agent
 * harnesses before the first user prompt (root instruction files, global rules,
 * harness-indexed skill metadata, and configured MCP server tool schemas),
 * flags context-rot anti-patterns, and detects prompt-cache-busting volatile
 * fields in static instruction files.
 */

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000;
export const DEFAULT_STATIC_BUDGET_PCT = 5;
export const OVERSIZED_GLOBAL_RULE_LINES = 150;
export const MAX_RECOMMENDED_HARNESS_SKILLS = 5;

const ROOT_INSTRUCTION_CANDIDATES = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".github/copilot-instructions.md",
  ".cursorrules",
] as const;

const HARNESS_RULE_DIRS = [
  ".claude/rules",
  ".cursor/rules",
  ".agents/rules",
  ".gemini/rules",
  ".github/instructions",
] as const;

const HARNESS_SKILL_DIRS = [
  ".claude/skills",
  ".agents/skills",
  ".cursor/skills",
  ".gemini/skills",
  ".github/skills",
] as const;

const MCP_CONFIG_CANDIDATES: ReadonlyArray<{
  path: string;
  format: "json-mcpServers" | "json-vscode" | "toml-codex";
}> = [
  { path: ".mcp.json", format: "json-mcpServers" },
  { path: ".cursor/mcp.json", format: "json-mcpServers" },
  { path: ".agents/mcp.json", format: "json-mcpServers" },
  { path: ".gemini/settings.json", format: "json-mcpServers" },
  { path: ".vscode/mcp.json", format: "json-vscode" },
  { path: ".codex/config.toml", format: "toml-codex" },
];

/** Conservative estimated standing schema tokens for well-known MCP servers. */
const KNOWN_MCP_TOKEN_ESTIMATES: Readonly<
  Record<string, { tokens: number; cliAlternative?: string }>
> = {
  "ai-workflow": { tokens: 990, cliAlternative: "aiw CLI via bash (0 standing tokens)" },
  github: { tokens: 3500, cliAlternative: "gh CLI via bash" },
  gitlab: { tokens: 2500, cliAlternative: "glab CLI via bash" },
  git: { tokens: 1500, cliAlternative: "git CLI via bash" },
  docker: { tokens: 2000, cliAlternative: "docker CLI via bash" },
  kubernetes: { tokens: 2400, cliAlternative: "kubectl CLI via bash" },
  k8s: { tokens: 2400, cliAlternative: "kubectl CLI via bash" },
  filesystem: { tokens: 1500, cliAlternative: "native harness file tools" },
  postgres: { tokens: 1800 },
  postgresql: { tokens: 1800 },
  supabase: { tokens: 2400, cliAlternative: "supabase CLI via bash" },
  sqlite: { tokens: 1400 },
  playwright: { tokens: 2800 },
  puppeteer: { tokens: 2400 },
  linear: { tokens: 2200 },
  jira: { tokens: 2400 },
  notion: { tokens: 2200 },
  slack: { tokens: 2000 },
};

const DEFAULT_UNKNOWN_MCP_TOKENS = 1800;

/** Patterns indicating prose rules that duplicate mechanical formatter/linter checks (0-token rule). */
const MECHANICAL_RULE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  {
    label: "indentation/spacing style",
    pattern: /\b(?:2|4)\s+spaces?\b|\buse\s+(?:tabs|spaces)\s+for\s+indent/i,
  },
  {
    label: "semicolon style",
    pattern: /\b(?:always|never)\s+use\s+semicolons\b|\bno\s+semicolons\b/i,
  },
  { label: "quote style", pattern: /\b(?:always\s+use|prefer)\s+(?:single|double)\s+quotes\b/i },
  { label: "trailing commas", pattern: /\btrailing\s+commas?\b/i },
  {
    label: "max line length",
    pattern:
      /\b(?:max(?:imum)?\s+line\s+length|lines?\s+(?:must|should)\s+not\s+exceed\s+\d+\s+char)/i,
  },
  { label: "import sorting", pattern: /\b(?:sort|alphabetize)\s+imports\b|\bimport\s+order\b/i },
  { label: "unused variables/imports", pattern: /\bno\s+unused\s+(?:variables|imports)\b/i },
];

/** Patterns that bust LLM provider prompt caches when emitted into static instruction files. */
const CACHE_VOLATILE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  {
    label: "ISO-8601 timestamp",
    pattern: /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/,
  },
  {
    label: "volatile generated/updated date header",
    pattern: /^\s*(?:last[ _-]?updated|generated[ _-]?at|updated[ _-]?at|timestamp)\s*[:=]\s*\S+/im,
  },
  {
    label: "volatile turn/run/session counter",
    pattern:
      /^\s*(?:turn[ _-]?count|run[ _-]?id|session[ _-]?id|invocation[ _-]?count)\s*[:=]\s*\S+/im,
  },
  {
    label: "UUID token in static context",
    pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i,
  },
];

export type StaticAuditFileMetric = {
  path: string;
  lines: number;
  characters: number;
  estimatedTokens: number;
  scoped?: boolean;
  exposure?: "core" | "on-demand";
};

export type StaticAuditMcpServer = {
  name: string;
  configPath: string;
  estimatedTokens: number;
  cliAlternative?: string;
};

export type StaticContextFindingCode =
  | "static_budget_exceeded"
  | "static_budget_warning"
  | "oversized_global_rule"
  | "mechanical_rule_duplication"
  | "unscoped_on_demand_skills"
  | "redundant_cli_mcp"
  | "cache_volatile_content";

export type StaticContextFinding = {
  code: StaticContextFindingCode;
  severity: "error" | "warn" | "info";
  category: "budget" | "rules" | "skills" | "mcp" | "cache";
  path?: string;
  message: string;
  remediation: string;
  estimatedSavingsTokens?: number;
};

export type CacheStabilityIssue = {
  path: string;
  label: string;
  sample: string;
};

export type StaticContextAuditReport = {
  schema: 1;
  windowTokens: number;
  budgetPct: number;
  budgetTokens: number;
  status: "pass" | "warn" | "exceeded";
  totals: {
    fixedStartupTokens: number;
    fixedStartupPct: number;
    conditionalScopedRuleTokens: number;
    rootTokens: number;
    globalRuleTokens: number;
    skillIndexTokens: number;
    mcpSchemaTokens: number;
  };
  layers: {
    root: StaticAuditFileMetric[];
    globalRules: StaticAuditFileMetric[];
    scopedRules: StaticAuditFileMetric[];
    harnessSkills: StaticAuditFileMetric[];
    mcpServers: StaticAuditMcpServer[];
  };
  cacheStability: {
    stable: boolean;
    checkedFiles: number;
    issues: CacheStabilityIssue[];
  };
  findings: StaticContextFinding[];
};

export type StaticContextAuditOptions = {
  windowTokens?: number;
  budgetPct?: number;
  /** Exact standing schema tokens for the `ai-workflow` MCP server (when provided by caller). */
  aiwMcpTokens?: number;
};

function countLines(content: string): number {
  if (!content) return 0;
  return content.split(/\r?\n/).length;
}

function listMarkdownFilesRecursive(fs: FileSystem, baseDir: string, relPrefix: string): string[] {
  if (!fs.exists(baseDir)) return [];
  const results: string[] = [];
  if (fs.listFiles) {
    for (const rel of fs.listFiles(baseDir)) {
      const normalized = rel.replace(/\\/g, "/");
      if (normalized.endsWith(".md") || normalized.endsWith(".mdc")) {
        results.push(`${relPrefix}/${normalized}`);
      }
    }
    return results.sort();
  }
  const walk = (dir: string, prefix: string): void => {
    for (const entry of [...(fs.list?.(dir) ?? [])].sort()) {
      const full = join(dir, entry);
      const nextRel = `${prefix}/${entry}`;
      const type = fs.pathType?.(full);
      if (type === "directory") walk(full, nextRel);
      else if ((!type || type === "file") && (entry.endsWith(".md") || entry.endsWith(".mdc"))) {
        results.push(nextRel);
      }
    }
  };
  walk(baseDir, relPrefix);
  return results.sort();
}

function parseConfiguredMcpServers(
  content: string,
  configPath: string,
  format: "json-mcpServers" | "json-vscode" | "toml-codex",
  aiwMcpTokens?: number,
): StaticAuditMcpServer[] {
  const names: string[] = [];
  if (format === "toml-codex") {
    for (const match of content.matchAll(
      /^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+))\]/gm,
    )) {
      const name = match[1] ?? match[2] ?? match[3];
      if (name) names.push(name);
    }
  } else {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      const key = format === "json-vscode" ? "servers" : "mcpServers";
      const container = parsed?.[key];
      if (container && typeof container === "object" && !Array.isArray(container)) {
        for (const name of Object.keys(container)) names.push(name);
      }
    } catch {
      return [];
    }
  }

  return [...new Set(names)].sort().map((name) => {
    const lower = name.toLowerCase();
    const known = KNOWN_MCP_TOKEN_ESTIMATES[lower];
    const estimatedTokens =
      lower === "ai-workflow" && aiwMcpTokens !== undefined
        ? aiwMcpTokens
        : (known?.tokens ?? DEFAULT_UNKNOWN_MCP_TOKENS);
    return {
      name,
      configPath,
      estimatedTokens,
      ...(known?.cliAlternative ? { cliAlternative: known.cliAlternative } : {}),
    };
  });
}

/**
 * Inspect static instruction files for prompt-cache-busting volatile patterns
 * (ISO timestamps, volatile date headers, run/session counters, UUIDs).
 */
export function checkStaticContentCacheStability(
  files: ReadonlyArray<{ path: string; content: string }>,
): { stable: boolean; checkedFiles: number; issues: CacheStabilityIssue[] } {
  const issues: CacheStabilityIssue[] = [];
  for (const file of files) {
    for (const { label, pattern } of CACHE_VOLATILE_PATTERNS) {
      const match = pattern.exec(file.content);
      if (match) {
        issues.push({
          path: file.path,
          label,
          sample: match[0].trim().slice(0, 80),
        });
      }
    }
  }
  return {
    stable: issues.length === 0,
    checkedFiles: files.length,
    issues,
  };
}

/**
 * Audit the repository's fixed startup static context tax and prompt-cache stability.
 */
export function auditStaticContext(
  root: string,
  fs: FileSystem,
  options: StaticContextAuditOptions = {},
): StaticContextAuditReport {
  const windowTokens =
    options.windowTokens && options.windowTokens > 0
      ? Math.floor(options.windowTokens)
      : DEFAULT_CONTEXT_WINDOW_TOKENS;
  const budgetPct =
    options.budgetPct && options.budgetPct > 0 ? options.budgetPct : DEFAULT_STATIC_BUDGET_PCT;
  const budgetTokens = Math.max(1, Math.floor((windowTokens * budgetPct) / 100));

  const rootFiles: StaticAuditFileMetric[] = [];
  const globalRules: StaticAuditFileMetric[] = [];
  const scopedRules: StaticAuditFileMetric[] = [];
  const harnessSkills: StaticAuditFileMetric[] = [];
  const mcpServers: StaticAuditMcpServer[] = [];
  const cacheChecked: Array<{ path: string; content: string }> = [];
  const findings: StaticContextFinding[] = [];

  // 1. Root instruction files
  for (const rel of ROOT_INSTRUCTION_CANDIDATES) {
    const full = join(root, rel);
    if (!fs.exists(full) || (fs.pathType && fs.pathType(full) !== "file")) continue;
    const content = fs.read(full);
    const lines = countLines(content);
    const estimatedTokens = estimateTokens(content);
    rootFiles.push({ path: rel, lines, characters: content.length, estimatedTokens });
    cacheChecked.push({ path: rel, content });

    if (lines > OVERSIZED_GLOBAL_RULE_LINES) {
      findings.push({
        code: "oversized_global_rule",
        severity: "warn",
        category: "rules",
        path: rel,
        message: `Root context file ${rel} has ${lines} lines (~${estimatedTokens} tok), exceeding the ${OVERSIZED_GLOBAL_RULE_LINES}-line guideline.`,
        remediation: `Trim ${rel} below ${OVERSIZED_GLOBAL_RULE_LINES} lines; move domain guidance into path-scoped rules or on-demand skills.`,
        estimatedSavingsTokens: Math.round(estimatedTokens * 0.5),
      });
    }
    const mechanicalMatches = MECHANICAL_RULE_PATTERNS.filter(({ pattern }) =>
      pattern.test(content),
    );
    if (mechanicalMatches.length > 0) {
      findings.push({
        code: "mechanical_rule_duplication",
        severity: "warn",
        category: "rules",
        path: rel,
        message: `${rel} encodes mechanical style rules (${mechanicalMatches.map((m) => m.label).join(", ")}) that belong in linters/formatters (0 tokens).`,
        remediation: `Enforce these checks via ESLint/Prettier/typecheck or \`aiw gate\` and remove them from ${rel}.`,
        estimatedSavingsTokens: Math.min(estimatedTokens, mechanicalMatches.length * 40),
      });
    }
  }

  // 2. Active harness standing rules (global vs path-scoped)
  const seenRulePaths = new Set<string>();
  for (const dirRel of HARNESS_RULE_DIRS) {
    const files = listMarkdownFilesRecursive(fs, join(root, dirRel), dirRel);
    for (const rel of files) {
      if (seenRulePaths.has(rel)) continue;
      seenRulePaths.add(rel);
      const content = fs.read(join(root, rel));
      cacheChecked.push({ path: rel, content });
      const parsed = parseRuleDocument(content);
      const hasTriggerGlob = /^\s*trigger:\s*glob\b/m.test(content);
      const hasApplyTo = /^\s*applyTo\s*:/m.test(content);
      const isScoped =
        parsed.metadata.alwaysApply !== true &&
        ((Array.isArray(parsed.metadata.globs) && parsed.metadata.globs.length > 0) ||
          hasTriggerGlob ||
          hasApplyTo);
      const lines = countLines(content);
      const estimatedTokens = estimateTokens(content);
      const metric: StaticAuditFileMetric = {
        path: rel,
        lines,
        characters: content.length,
        estimatedTokens,
        scoped: isScoped,
      };
      if (isScoped) {
        scopedRules.push(metric);
      } else {
        globalRules.push(metric);
        if (lines > OVERSIZED_GLOBAL_RULE_LINES) {
          findings.push({
            code: "oversized_global_rule",
            severity: "warn",
            category: "rules",
            path: rel,
            message: `Global rule ${rel} has ${lines} lines (~${estimatedTokens} tok) loaded on every turn.`,
            remediation: `Scope ${rel} with \`globs:\`/\`paths:\` frontmatter or split specialist guidance into an on-demand skill.`,
            estimatedSavingsTokens: Math.round(estimatedTokens * 0.7),
          });
        }
      }
      const mechanicalMatches = MECHANICAL_RULE_PATTERNS.filter(({ pattern }) =>
        pattern.test(parsed.body),
      );
      if (mechanicalMatches.length > 0) {
        findings.push({
          code: "mechanical_rule_duplication",
          severity: "warn",
          category: "rules",
          path: rel,
          message: `Rule ${rel} duplicates mechanical checks (${mechanicalMatches.map((m) => m.label).join(", ")}).`,
          remediation: `Move mechanical checks to ESLint/Prettier/typecheck or \`aiw gate\` (0 standing tokens).`,
          estimatedSavingsTokens: Math.min(estimatedTokens, mechanicalMatches.length * 40),
        });
      }
    }
  }

  // 3. Harness-indexed skills (standing metadata index cost)
  const seenSkillPaths = new Set<string>();
  const exposedOnDemandSkills: StaticAuditFileMetric[] = [];
  for (const dirRel of HARNESS_SKILL_DIRS) {
    const absDir = join(root, dirRel);
    if (!fs.exists(absDir) || !fs.list) continue;
    for (const entry of [...fs.list(absDir)].sort()) {
      const skillRel = `${dirRel}/${entry}/SKILL.md`;
      const skillFull = join(root, skillRel);
      if (!fs.exists(skillFull) || (fs.pathType && fs.pathType(skillFull) !== "file")) continue;
      if (seenSkillPaths.has(skillRel)) continue;
      seenSkillPaths.add(skillRel);
      const content = fs.read(skillFull);
      cacheChecked.push({ path: skillRel, content });
      const parsed = parseSkillDocument(content, entry);
      const exposure = resolveSkillExposure(entry, parsed.metadata);
      const description = parsed.metadata.description ?? `AI Workflow skill: ${entry}`;
      const indexLine = `- ${parsed.metadata.name ?? entry} (${skillRel}): ${description}`;
      const metric: StaticAuditFileMetric = {
        path: skillRel,
        lines: countLines(content),
        characters: indexLine.length,
        estimatedTokens: estimateTokens(indexLine),
        exposure,
      };
      harnessSkills.push(metric);
      if (exposure === "on-demand") exposedOnDemandSkills.push(metric);
    }
  }

  if (exposedOnDemandSkills.length > 0 || harnessSkills.length > MAX_RECOMMENDED_HARNESS_SKILLS) {
    const savings = exposedOnDemandSkills.reduce((sum, item) => sum + item.estimatedTokens, 0);
    findings.push({
      code: "unscoped_on_demand_skills",
      severity: "warn",
      category: "skills",
      message: `${harnessSkills.length} skill(s) are directly exposed in harness directories (${exposedOnDemandSkills.length} on-demand skill(s) adding ~${savings} standing index tok/turn).`,
      remediation:
        "Use progressive skill exposure (`aiw sync`, default core mode) so only core entry skills stay in the harness index and specialist skills load on demand via `aiw skills load <name>`.",
      estimatedSavingsTokens: savings,
    });
  }

  // 4. Configured MCP servers
  const seenMcp = new Set<string>();
  for (const candidate of MCP_CONFIG_CANDIDATES) {
    const full = join(root, candidate.path);
    if (!fs.exists(full) || (fs.pathType && fs.pathType(full) !== "file")) continue;
    const content = fs.read(full);
    const servers = parseConfiguredMcpServers(
      content,
      candidate.path,
      candidate.format,
      options.aiwMcpTokens,
    );
    for (const server of servers) {
      const dedupeKey = `${server.configPath}:${server.name}`;
      if (seenMcp.has(dedupeKey)) continue;
      seenMcp.add(dedupeKey);
      mcpServers.push(server);
      if (server.cliAlternative) {
        findings.push({
          code: "redundant_cli_mcp",
          severity: "warn",
          category: "mcp",
          path: server.configPath,
          message: `MCP server '${server.name}' (${server.configPath}) adds ~${server.estimatedTokens} est. schema tok/turn while a CLI alternative exists (${server.cliAlternative}).`,
          remediation: `Prefer ${server.cliAlternative} over a standing MCP schema unless native MCP resources/tools are specifically needed.`,
          estimatedSavingsTokens: server.estimatedTokens,
        });
      }
    }
  }

  // 5. Also include `.aiw/context/*.md` in prompt-cache stability check
  const contextDir = join(root, ".aiw/context");
  if (fs.exists(contextDir) && fs.list) {
    for (const entry of [...fs.list(contextDir)].sort()) {
      if (!entry.endsWith(".md")) continue;
      const full = join(contextDir, entry);
      if (fs.pathType && fs.pathType(full) !== "file") continue;
      cacheChecked.push({ path: `.aiw/context/${entry}`, content: fs.read(full) });
    }
  }

  const cacheStability = checkStaticContentCacheStability(cacheChecked);
  for (const issue of cacheStability.issues) {
    findings.push({
      code: "cache_volatile_content",
      severity: "warn",
      category: "cache",
      path: issue.path,
      message: `Static file ${issue.path} contains a prompt-cache-busting ${issue.label} ("${issue.sample}").`,
      remediation: `Remove volatile timestamps, counters, or UUIDs from static prefix file ${issue.path} so provider prompt caches stay warm across turns.`,
    });
  }

  // 6. Totals & budget evaluation
  const rootTokens = rootFiles.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const globalRuleTokens = globalRules.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const conditionalScopedRuleTokens = scopedRules.reduce(
    (sum, item) => sum + item.estimatedTokens,
    0,
  );
  const skillIndexTokens = harnessSkills.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const mcpSchemaTokens = mcpServers.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const fixedStartupTokens = rootTokens + globalRuleTokens + skillIndexTokens + mcpSchemaTokens;
  const fixedStartupPct = Number(((fixedStartupTokens / windowTokens) * 100).toFixed(2));

  let status: "pass" | "warn" | "exceeded" = "pass";
  if (fixedStartupTokens > budgetTokens) {
    status = "exceeded";
    findings.unshift({
      code: "static_budget_exceeded",
      severity: "error",
      category: "budget",
      message: `Fixed startup context tax (~${fixedStartupTokens} est. tok, ${fixedStartupPct}% of ${windowTokens}) exceeds the ${budgetPct}% budget (${budgetTokens} tok).`,
      remediation:
        "Reduce MCP schemas (prefer CLIs), switch to progressive skill exposure (`aiw sync`), and path-scope or trim global rules.",
      estimatedSavingsTokens: fixedStartupTokens - budgetTokens,
    });
  } else if (fixedStartupTokens >= Math.floor(budgetTokens * 0.8)) {
    status = "warn";
    findings.unshift({
      code: "static_budget_warning",
      severity: "warn",
      category: "budget",
      message: `Fixed startup context tax (~${fixedStartupTokens} est. tok, ${fixedStartupPct}%) is approaching the ${budgetPct}% budget (${budgetTokens} tok).`,
      remediation:
        "Review findings below before adding new standing rules, skills, or MCP servers.",
    });
  } else if (findings.length > 0) {
    status = "warn";
  }

  return {
    schema: 1,
    windowTokens,
    budgetPct,
    budgetTokens,
    status,
    totals: {
      fixedStartupTokens,
      fixedStartupPct,
      conditionalScopedRuleTokens,
      rootTokens,
      globalRuleTokens,
      skillIndexTokens,
      mcpSchemaTokens,
    },
    layers: {
      root: rootFiles,
      globalRules,
      scopedRules,
      harnessSkills,
      mcpServers,
    },
    cacheStability,
    findings,
  };
}

export function formatStaticContextAudit(report: StaticContextAuditReport): string {
  const { totals, layers, cacheStability, findings } = report;
  const lines: string[] = [
    `Static Context Audit — status: ${report.status.toUpperCase()}`,
    `Fixed startup tax: ~${totals.fixedStartupTokens} est. tokens (${totals.fixedStartupPct}% of ${report.windowTokens} window; budget ${report.budgetPct}% = ${report.budgetTokens} tok)`,
    "",
    "Layer breakdown (estimated tokens/turn):",
    `- Root context files (${layers.root.length}): ~${totals.rootTokens} tok`,
    `- Global always-on rules (${layers.globalRules.length}): ~${totals.globalRuleTokens} tok`,
    `- Path-scoped rules (${layers.scopedRules.length}, conditional): ~${totals.conditionalScopedRuleTokens} tok (not counted in fixed startup tax)`,
    `- Harness-indexed skills (${layers.harnessSkills.length}): ~${totals.skillIndexTokens} tok`,
    `- Configured MCP server schemas (${layers.mcpServers.length}): ~${totals.mcpSchemaTokens} tok`,
    "",
    `Prompt-cache stability: ${cacheStability.stable ? "STABLE" : `VOLATILE (${cacheStability.issues.length} issue(s))`} across ${cacheStability.checkedFiles} static file(s)`,
  ];

  if (findings.length === 0) {
    lines.push("", "Findings: none — static context is lean and prompt-cache safe.");
  } else {
    lines.push("", `Findings (${findings.length}):`);
    for (const finding of findings) {
      const savings =
        finding.estimatedSavingsTokens && finding.estimatedSavingsTokens > 0
          ? ` [est. save ~${finding.estimatedSavingsTokens} tok/turn]`
          : "";
      lines.push(
        `- [${finding.severity.toUpperCase()}][${finding.code}] ${finding.message}${savings}`,
        `  Fix: ${finding.remediation}`,
      );
    }
  }
  return lines.join("\n");
}

export function formatStaticContextAuditCompact(report: StaticContextAuditReport): string {
  const { totals, layers, cacheStability, findings } = report;
  const header = [
    `static_tax=${totals.fixedStartupTokens}tok (${totals.fixedStartupPct}%/${report.budgetPct}% ${report.status})`,
    `root=${totals.rootTokens}`,
    `rules=${totals.globalRuleTokens}(scoped=${totals.conditionalScopedRuleTokens})`,
    `skills=${totals.skillIndexTokens}(${layers.harnessSkills.length})`,
    `mcp=${totals.mcpSchemaTokens}(${layers.mcpServers.length})`,
    `cache=${cacheStability.stable ? "stable" : `volatile(${cacheStability.issues.length})`}`,
    `findings=${findings.length}`,
  ].join(" | ");
  const top = findings[0] ? `top: [${findings[0].code}] ${findings[0].remediation}` : "top: clean";
  return `${header}\n${top}`;
}
