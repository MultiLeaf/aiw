import { describe, expect, it } from "vitest";
import type { FileSystem } from "../core/types.js";
import {
  auditStaticContext,
  checkStaticContentCacheStability,
  formatStaticContextAudit,
  formatStaticContextAuditCompact,
} from "./static-context-audit.js";

function createMemoryFs(initial: Record<string, string> = {}): FileSystem {
  const files = new Map<string, string>(Object.entries(initial));
  const normalize = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");

  const hasDirPrefix = (dir: string): boolean => {
    const prefix = `${normalize(dir)}/`;
    for (const key of files.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  return {
    exists(path: string): boolean {
      const n = normalize(path);
      return files.has(n) || hasDirPrefix(n);
    },
    read(path: string): string {
      const value = files.get(normalize(path));
      if (value === undefined) throw new Error(`ENOENT: ${path}`);
      return value;
    },
    write(path: string, content: string): void {
      files.set(normalize(path), content);
    },
    pathType(path: string): "file" | "directory" | "symlink" | "missing" {
      const n = normalize(path);
      if (files.has(n)) return "file";
      if (hasDirPrefix(n)) return "directory";
      return "missing";
    },
    list(dir: string): string[] {
      const prefix = `${normalize(dir)}/`;
      const entries = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const first = key.slice(prefix.length).split("/")[0];
        if (first) entries.add(first);
      }
      return [...entries].sort();
    },
  };
}

describe("static context budget auditor and prompt-cache stability checker", () => {
  it("passes cleanly on a lean, path-scoped, progressive-skill repository", () => {
    const fs = createMemoryFs({
      "/repo/AGENTS.md":
        "# Project Context\n\n- Stack: typescript | pkg: npm\n- Tests: `vitest run`\n",
      "/repo/.claude/rules/docs.md":
        '---\npaths:\n  - "docs/**"\n---\n\n# Docs Rule\n\nKeep docs accurate.\n',
      "/repo/.claude/skills/ai-init/SKILL.md":
        "---\nname: ai-init\ndescription: Initialize AI Workflow.\n---\n\n# Init\n",
      "/repo/.claude/skills/ticket/SKILL.md":
        "---\nname: ticket\ndescription: Start a ticket workflow.\n---\n\n# Ticket\n",
    });

    const report = auditStaticContext("/repo", fs);
    expect(report.status).toBe("pass");
    expect(report.findings).toEqual([]);
    expect(report.cacheStability.stable).toBe(true);
    expect(report.layers.root).toHaveLength(1);
    expect(report.layers.globalRules).toHaveLength(0);
    expect(report.layers.scopedRules).toHaveLength(1);
    expect(report.totals.globalRuleTokens).toBe(0);
    expect(report.totals.conditionalScopedRuleTokens).toBeGreaterThan(0);
    expect(report.layers.harnessSkills).toHaveLength(2);
    expect(report.totals.mcpSchemaTokens).toBe(0);

    const compact = formatStaticContextAuditCompact(report);
    expect(compact.split("\n")).toHaveLength(2);
    expect(compact).toContain("cache=stable");
    expect(compact).toContain("top: clean");
  });

  it("flags oversized global rules, mechanical rule duplication, on-demand skill bloat, redundant CLI MCPs, and budget exceedance", () => {
    const oversizedGlobal = [
      "# Giant Global Rule",
      "Always use single quotes and 2 spaces for indentation. Never use semicolons. Always use trailing commas.",
      ...Array.from({ length: 165 }, (_, i) => `- Rule detail line ${i + 1}: keep things tidy.`),
    ].join("\n");

    const fs = createMemoryFs({
      "/repo/AGENTS.md": "# Root\n\nUse `npm test`.\n",
      "/repo/.claude/rules/style.md": oversizedGlobal,
      "/repo/.claude/skills/ai-init/SKILL.md":
        "---\nname: ai-init\ndescription: Bootstrap.\n---\n# Init\n",
      "/repo/.claude/skills/code-review/SKILL.md":
        "---\nname: code-review\ndescription: Review diffs.\n---\n# Review\n",
      "/repo/.claude/skills/tdd-development/SKILL.md":
        "---\nname: tdd-development\ndescription: Test-first.\n---\n# TDD\n",
      "/repo/.mcp.json": JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
          docker: { command: "npx", args: ["-y", "docker-mcp"] },
          "ai-workflow": { command: "npx", args: ["-y", "@multileaf/ai-workflow", "mcp"] },
        },
      }),
      "/repo/.codex/config.toml": '[mcp_servers.git]\ncommand = "uvx"\nargs = ["mcp-server-git"]\n',
    });

    const report = auditStaticContext("/repo", fs, {
      windowTokens: 100_000,
      budgetPct: 5,
      aiwMcpTokens: 980,
    });

    expect(report.status).toBe("exceeded");
    const codes = report.findings.map((f) => f.code);
    expect(codes).toContain("static_budget_exceeded");
    expect(codes).toContain("oversized_global_rule");
    expect(codes).toContain("mechanical_rule_duplication");
    expect(codes).toContain("unscoped_on_demand_skills");
    expect(codes).toContain("redundant_cli_mcp");
    expect(report.layers.mcpServers.map((s) => s.name)).toEqual([
      "ai-workflow",
      "docker",
      "github",
      "git",
    ]);

    const verbose = formatStaticContextAudit(report);
    expect(verbose).toContain("Static Context Audit — status: EXCEEDED");
    expect(verbose).toContain("[static_budget_exceeded]");
    expect(verbose).toContain("[redundant_cli_mcp]");
  });

  it("detects prompt-cache-busting timestamps, volatile headers, session counters, and UUIDs", () => {
    const check = checkStaticContentCacheStability([
      {
        path: "AGENTS.md",
        content:
          "# Context\nGenerated at: 2026-12-10T14:00:00Z\nsession_id: 52814892-b116-44d8-828d-b315abc2d1ec\n",
      },
      {
        path: ".claude/rules/clean.md",
        content: "# Clean Rule\n\nDeterministic text only.\n",
      },
    ]);

    expect(check.stable).toBe(false);
    expect(check.checkedFiles).toBe(2);
    expect(check.issues.length).toBeGreaterThanOrEqual(3);
    expect(check.issues.every((issue) => issue.path === "AGENTS.md")).toBe(true);
  });
});
