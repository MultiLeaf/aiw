import { describe, expect, it } from "vitest";
import type { FileSystem } from "../core/types.js";
import {
  clearActiveSkillGuard,
  discoverCatalogSkills,
  evaluateSkillToolPermission,
  filterCatalogSkills,
  loadScopedSkill,
  measureSkillIndexOverhead,
  parseHookToolPayload,
  readActiveSkillGuard,
  resolveStageSkills,
  skillGlobMatches,
  writeActiveSkillGuard,
} from "./skill-router.js";

function createMemoryFs(initial: Record<string, string> = {}): FileSystem {
  const files = new Map<string, string>(Object.entries(initial));
  const normalize = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");

  const hasDirectoryPrefix = (dir: string): boolean => {
    const prefix = `${normalize(dir)}/`;
    for (const key of files.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  return {
    exists(path: string): boolean {
      const n = normalize(path);
      return files.has(n) || hasDirectoryPrefix(n);
    },
    read(path: string): string {
      const value = files.get(normalize(path));
      if (value === undefined) throw new Error(`ENOENT: ${path}`);
      return value;
    },
    write(path: string, content: string): void {
      files.set(normalize(path), content);
    },
    remove(path: string): void {
      files.delete(normalize(path));
    },
    pathType(path: string): "file" | "directory" | "symlink" | "missing" {
      const n = normalize(path);
      if (files.has(n)) return "file";
      if (hasDirectoryPrefix(n)) return "directory";
      return "missing";
    },
    list(dir: string): string[] {
      const prefix = `${normalize(dir)}/`;
      const entries = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const first = rest.split("/")[0];
        if (first) entries.add(first);
      }
      return [...entries].sort();
    },
  };
}

describe("scoped skill router and runtime permission guardrails", () => {
  it("cuts startup harness skill index overhead by >=70% when exposing only core skills", () => {
    const fs = createMemoryFs();
    const catalog = discoverCatalogSkills(fs, "/repo/.aiw", { includeBundled: true });
    const overhead = measureSkillIndexOverhead(catalog);

    expect(overhead.coreCount).toBeLessThanOrEqual(4);
    expect(overhead.onDemandCount).toBeGreaterThanOrEqual(15);
    expect(overhead.savingsPct).toBeGreaterThanOrEqual(70);
    expect(overhead.coreIndexTokens).toBeLessThan(overhead.allIndexTokens);
  });

  it("discovers installed neutral skills in both nested SKILL.md and flat .md layouts", () => {
    const fs = createMemoryFs({
      "/repo/.aiw/resources/skills/custom-db/SKILL.md": `---
name: custom-db
description: Custom database review skill.
exposure: on-demand
scope:
  lanes: [full]
  stages: [review]
  paths: ["migrations/**/*.sql"]
permissions:
  mode: read-only
  allowedTools: [read, search]
---

# Custom DB Review
`,
      "/repo/.aiw/resources/skills/flat-helper.md": `---
name: flat-helper
description: Flat neutral helper skill.
exposure: on-demand
---

# Flat Helper
`,
    });

    const installed = discoverCatalogSkills(fs, "/repo/.aiw", { includeBundled: false });
    expect(installed.map((s) => s.id)).toEqual(["custom-db", "flat-helper"]);
    expect(installed[0].source).toBe("installed");
    expect(installed[0].scope?.paths).toEqual(["migrations/**/*.sql"]);
  });

  it("filters catalog skills accurately by lane, stage, paths, exposure, and query", () => {
    const fs = createMemoryFs();
    const catalog = discoverCatalogSkills(fs, "/repo/.aiw", { includeBundled: true });

    const reviewSkills = filterCatalogSkills(catalog, { stage: "review", exposure: "on-demand" });
    expect(reviewSkills.map((s) => s.id)).toContain("code-review");
    expect(reviewSkills.map((s) => s.id)).toContain("security-review");
    expect(reviewSkills.map((s) => s.id)).not.toContain("tdd-development");

    const lightSkills = filterCatalogSkills(catalog, { lane: "light" });
    expect(lightSkills.map((s) => s.id)).toContain("ticket");
    expect(lightSkills.map((s) => s.id)).not.toContain("release-management");

    expect(skillGlobMatches("docs/**", "docs/architecture.md")).toBe(true);
    expect(skillGlobMatches("docs/**", "docs/sub/guide.md")).toBe(true);
    expect(skillGlobMatches("docs/**", "src/main.ts")).toBe(false);

    const docSkills = filterCatalogSkills(catalog, {
      stage: "pr",
      paths: ["docs/quickstart.md"],
    });
    expect(docSkills.map((s) => s.id)).toContain("documentation-maintenance");
    expect(docSkills.map((s) => s.id)).not.toContain("adapter-development");
  });

  it("resolves stage-specific and path-scoped on-demand skills for aiw next", () => {
    const fs = createMemoryFs();
    expect(resolveStageSkills(fs, "/repo/.aiw", "implementation", { lane: "adaptive" })).toEqual([
      "tdd-development",
    ]);
    expect(
      resolveStageSkills(fs, "/repo/.aiw", "implementation", {
        lane: "adaptive",
        paths: ["src/adapters/claude-layout.ts"],
      }),
    ).toEqual(["tdd-development", "adapter-development"]);
    expect(resolveStageSkills(fs, "/repo/.aiw", "review", { lane: "full" })).toEqual([
      "code-review",
      "security-review",
    ]);
  });

  it("loads scoped skills with warnings when invoked outside declared stage/lane/path scope", () => {
    const fs = createMemoryFs();
    const loaded = loadScopedSkill(fs, "/repo/.aiw", "code-review", {
      lane: "light",
      stage: "implementation",
    });
    expect(loaded).toBeDefined();
    expect(loaded!.scopeWarnings.length).toBe(2);
    expect(loaded!.permissionSummary).toContain("mode=read-only");
    expect(loaded!.withinBudget).toBe(true);
  });

  it("enforces read-only, allowedTools, allowedMcp, and path boundaries at runtime", () => {
    const fs = createMemoryFs({
      "/repo/.aiw/resources/skills/sql-audit/SKILL.md": `---
name: sql-audit
description: Read-only SQL audit.
exposure: on-demand
scope:
  paths: ["migrations/**/*.sql"]
permissions:
  mode: read-only
  allowedTools: [read, search]
  allowedMcp: [postgres-readonly]
---

# SQL Audit
`,
      "/repo/.aiw/resources/skills/docs-only/SKILL.md": `---
name: docs-only
description: Docs writer.
exposure: on-demand
scope:
  paths: ["docs/**"]
permissions:
  mode: write
---

# Docs Writer
`,
    });

    const sqlSkill = loadScopedSkill(fs, "/repo/.aiw", "sql-audit")!.skill;
    const guard = writeActiveSkillGuard(fs, "/repo/.aiw", sqlSkill, "2026-12-10T00:00:00Z");
    expect(readActiveSkillGuard(fs, "/repo/.aiw")).toEqual(guard);

    expect(evaluateSkillToolPermission(guard, { tool: "Read" }).decision).toBe("allow");
    expect(evaluateSkillToolPermission(guard, { tool: "Edit", path: "src/app.ts" }).decision).toBe(
      "deny",
    );
    expect(evaluateSkillToolPermission(guard, { tool: "Bash" }).decision).toBe("deny");
    expect(
      evaluateSkillToolPermission(guard, { tool: "mcp__postgres-readonly__query" }).decision,
    ).toBe("allow");
    expect(evaluateSkillToolPermission(guard, { tool: "mcp__github__create_issue" }).decision).toBe(
      "deny",
    );

    const docsSkill = loadScopedSkill(fs, "/repo/.aiw", "docs-only")!.skill;
    const docsGuard = writeActiveSkillGuard(fs, "/repo/.aiw", docsSkill, "2026-12-10T00:00:00Z");
    expect(
      evaluateSkillToolPermission(docsGuard, { tool: "Edit", path: "docs/guide.md" }).decision,
    ).toBe("allow");
    expect(
      evaluateSkillToolPermission(docsGuard, { tool: "Edit", path: "src/server.ts" }).decision,
    ).toBe("deny");

    expect(clearActiveSkillGuard(fs, "/repo/.aiw")).toBe(true);
    expect(readActiveSkillGuard(fs, "/repo/.aiw")).toBeUndefined();
    expect(evaluateSkillToolPermission(undefined, { tool: "Edit" }).decision).toBe("allow");
  });

  it("parses PreToolUse JSON payloads from harness hooks", () => {
    const payload = parseHookToolPayload(
      JSON.stringify({
        tool_name: "Edit",
        tool_input: { file_path: "src/auth/login.ts" },
      }),
    );
    expect(payload).toEqual({ tool: "Edit", path: "src/auth/login.ts" });
    expect(parseHookToolPayload("not json")).toBeUndefined();
  });
});
