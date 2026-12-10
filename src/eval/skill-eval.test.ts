import { describe, expect, it } from "vitest";
import type { FileSystem } from "../core/types.js";
import {
  evaluateSkills,
  formatSkillEvalReport,
  formatSkillEvalReportCompact,
  parseSkillTriggerSuitesYaml,
} from "./skill-eval.js";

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

describe("skill evaluation and regression harness (aiw skills test)", () => {
  it("passes all bundled skills across frontmatter, token budget, 7-target parity, permissions, and trigger precision/recall", () => {
    const fs = createMemoryFs();
    const report = evaluateSkills(fs, "/repo/.aiw", { includeBundled: true });

    expect(report.passed).toBe(true);
    expect(report.skillsChecked).toBeGreaterThanOrEqual(22);
    expect(report.skillsFailed).toBe(0);
    expect(report.triggers.total).toBeGreaterThanOrEqual(20);
    expect(report.triggers.failed).toBe(0);
    expect(report.triggers.precision).toBe(1);
    expect(report.triggers.recall).toBe(1);
    expect(report.overhead.savingsPct).toBeGreaterThanOrEqual(70);

    expect(formatSkillEvalReport(report)).toContain("AI Workflow Skills Evaluation — PASS");
    expect(formatSkillEvalReportCompact(report)).toContain("skills_test=PASS");
  });

  it("flags token budget regressions and trigger precision/recall failures on custom skills", () => {
    const fs = createMemoryFs({
      "/repo/.aiw/resources/skills/bloated-sql/SKILL.md": `---
name: bloated-sql
description: Audit SQL database migrations for zero-downtime safety.
exposure: on-demand
scope:
  lanes: [full]
  stages: [review]
  paths: ["migrations/**/*.sql"]
permissions:
  mode: read-only
  allowedTools: [read, search]
limits:
  maxTokens: 20
---

# Bloated SQL Skill

${"Check every migration carefully for table locks and index rebuilds. ".repeat(12)}
`,
    });

    const suites = parseSkillTriggerSuitesYaml(`
suites:
  - skill: bloated-sql
    shouldTrigger:
      - prompt: "Audit SQL database migrations for zero-downtime safety"
        lane: full
        stage: review
        paths: ["migrations/001_init.sql"]
      - prompt: "Completely unrelated CSS color tweak"
        lane: full
        stage: review
        paths: ["migrations/001_init.sql"]
    shouldNotTrigger:
      - prompt: "Audit SQL database migrations"
        lane: light
        stage: implementation
        paths: ["src/ui/button.tsx"]
`);

    const report = evaluateSkills(fs, "/repo/.aiw", {
      skillFilter: "bloated-sql",
      includeBundled: false,
      customSuites: suites,
    });

    expect(report.passed).toBe(false);
    expect(report.skillsFailed).toBe(1);
    const checks = report.skills[0].failures.map((f) => f.check);
    expect(checks).toContain("token_budget");
    expect(checks).toContain("trigger_regression");
    expect(report.triggers.recall).toBe(0.5);
    expect(report.triggers.precision).toBe(1);
  });
});
