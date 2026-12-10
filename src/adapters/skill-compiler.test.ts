import { describe, expect, it } from "vitest";
import { TARGETS } from "../core/types.js";
import {
  CORE_SKILL_IDS,
  parseSkillDocument,
  renderSkillForTarget,
  resolveSkillExposure,
} from "./skill-compiler.js";

const SAMPLE_SCOPED_SKILL = `---
name: db-migration-review
description: Audit SQL migrations against zero-downtime rules.
exposure: on-demand
scope:
  lanes: [full]
  stages: [review]
  paths: ["migrations/**/*.sql"]
permissions:
  mode: read-only
  allowedTools: [read, search]
  allowedMcp: [postgres-readonly]
limits:
  maxTokens: 4000
---

# DB Migration Review

Inspect every SQL migration without modifying files.
`;

describe("scoped skill metadata parser and target compiler", () => {
  it("parses declarative scope, permissions, exposure, and limits frontmatter", () => {
    const parsed = parseSkillDocument(SAMPLE_SCOPED_SKILL, "db-migration-review");
    expect(parsed.metadata).toEqual({
      name: "db-migration-review",
      description: "Audit SQL migrations against zero-downtime rules.",
      exposure: "on-demand",
      scope: {
        lanes: ["full"],
        stages: ["review"],
        paths: ["migrations/**/*.sql"],
      },
      permissions: {
        mode: "read-only",
        allowedTools: ["read", "search"],
        allowedMcp: ["postgres-readonly"],
      },
      limits: {
        maxTokens: 4000,
      },
    });
    expect(parsed.body).toContain("# DB Migration Review");
  });

  it("supports kebab-case YAML aliases (allowed-tools, allowed-mcp, max-tokens, globs)", () => {
    const raw = `---
name: custom-audit
description: Custom audit skill.
scope:
  globs: ["src/auth/**"]
permissions:
  mode: read-only
  allowed-tools: [read, search]
  allowed-mcp: [github]
limits:
  max-tokens: 1500
---

# Custom Audit
`;
    const parsed = parseSkillDocument(raw);
    expect(parsed.metadata.scope?.paths).toEqual(["src/auth/**"]);
    expect(parsed.metadata.permissions?.allowedTools).toEqual(["read", "search"]);
    expect(parsed.metadata.permissions?.allowedMcp).toEqual(["github"]);
    expect(parsed.metadata.limits?.maxTokens).toBe(1500);
  });

  it("resolves default exposure to core for entry skills and on-demand for specialist skills", () => {
    for (const id of ["ai-init", "ticket", "bugfix-diagnosis", "research"]) {
      expect(CORE_SKILL_IDS.has(id)).toBe(true);
      expect(resolveSkillExposure(id)).toBe("core");
    }
    expect(resolveSkillExposure("tdd-development")).toBe("on-demand");
    expect(resolveSkillExposure("code-review")).toBe("on-demand");
    expect(resolveSkillExposure("custom-skill", { exposure: "core" })).toBe("core");
  });

  it("preserves full neutral frontmatter for universal and strips unsupported keys for all other targets", () => {
    const universal = renderSkillForTarget("universal", "db-migration-review", SAMPLE_SCOPED_SKILL);
    expect(universal).toContain("exposure: on-demand");
    expect(universal).toContain("lanes: [full]");
    expect(universal).toContain("maxTokens: 4000");

    const claude = renderSkillForTarget("claude", "db-migration-review", SAMPLE_SCOPED_SKILL);
    expect(claude).toContain("name: db-migration-review");
    expect(claude).toContain("description: Audit SQL migrations against zero-downtime rules.");
    expect(claude).toContain("allowed-tools: Read, Grep, Glob");
    expect(claude).not.toContain("exposure:");
    expect(claude).not.toContain("scope:");
    expect(claude).not.toContain("maxTokens:");
    expect(claude).not.toContain("allowedMcp:");
    expect(claude).toContain("# DB Migration Review");

    for (const target of TARGETS.filter((t) => t !== "universal" && t !== "claude")) {
      const rendered = renderSkillForTarget(target, "db-migration-review", SAMPLE_SCOPED_SKILL);
      expect(rendered).toContain("name: db-migration-review");
      expect(rendered).toContain("description: Audit SQL migrations against zero-downtime rules.");
      expect(rendered).not.toContain("exposure:");
      expect(rendered).not.toContain("scope:");
      expect(rendered).not.toContain("permissions:");
      expect(rendered).not.toContain("limits:");
      expect(rendered).not.toContain("allowed-tools:");
      expect(rendered).toContain("# DB Migration Review");
    }
  });
});
