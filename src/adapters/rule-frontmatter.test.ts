import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRuleDocument, renderRuleForTarget } from "./adapter.js";
import { loadBundledResources } from "../packages/bundled-resources.js";
import type { ProjectProfile } from "../intelligence/profile.js";
import { recommendCapabilities } from "../intelligence/recommendations.js";

describe("file-scoped rule frontmatter and consolidated rule packs", () => {
  it("renders file-scoped and global rule frontmatter natively for Cursor, Claude, Antigravity, and neutral targets", () => {
    const scopedRule = [
      "---",
      "description: Database schema and migration guardrails.",
      "globs:",
      '  - "**/prisma/**"',
      '  - "**/*.sql"',
      "alwaysApply: false",
      "---",
      "",
      "# Data Access Policy",
      "",
      "- Review migrations before applying.",
      "",
    ].join("\n");

    const parsed = parseRuleDocument(scopedRule);
    expect(parsed.metadata).toEqual({
      description: "Database schema and migration guardrails.",
      globs: ["**/prisma/**", "**/*.sql"],
      alwaysApply: false,
    });
    expect(parsed.body).toMatch(/^# Data Access Policy/);

    const cursorScoped = renderRuleForTarget("cursor", "data-access-policy", scopedRule);
    expect(cursorScoped).toContain('description: "Database schema and migration guardrails."');
    expect(cursorScoped).toContain('globs:\n  - "**/prisma/**"\n  - "**/*.sql"');
    expect(cursorScoped).toContain("alwaysApply: false");

    const claudeScoped = renderRuleForTarget("claude", "data-access-policy", scopedRule);
    expect(claudeScoped.startsWith('---\npaths:\n  - "**/prisma/**"\n  - "**/*.sql"\n---')).toBe(
      true,
    );
    expect(claudeScoped).not.toContain("alwaysApply");

    const agyScoped = renderRuleForTarget("antigravity", "data-access-policy", scopedRule);
    expect(agyScoped).toContain("trigger: glob");
    expect(agyScoped).toContain('globs:\n  - "**/prisma/**"\n  - "**/*.sql"');

    const codexScoped = renderRuleForTarget("codex", "data-access-policy", scopedRule);
    expect(codexScoped).toMatch(/^# Data Access Policy/);
    expect(codexScoped).not.toContain("---");

    const globalRule = [
      "---",
      "description: Core workflow rules.",
      "alwaysApply: true",
      "---",
      "",
      "# Core Workflow Standards",
      "",
      "- Keep artifacts in English.",
      "",
    ].join("\n");

    const cursorGlobal = renderRuleForTarget("cursor", "core-workflow-standards", globalRule);
    expect(cursorGlobal).toContain("alwaysApply: true");
    expect(cursorGlobal).not.toContain("globs:");

    const claudeGlobal = renderRuleForTarget("claude", "core-workflow-standards", globalRule);
    expect(claudeGlobal).toMatch(/^# Core Workflow Standards/);
    expect(claudeGlobal).not.toContain("paths:");

    const agyGlobal = renderRuleForTarget("antigravity", "core-workflow-standards", globalRule);
    expect(agyGlobal).toContain("trigger: always_on");
    expect(agyGlobal).not.toContain("globs:");

    const generatedTdd = renderRuleForTarget(
      "claude",
      "tdd-project-policy",
      "# TDD Project Policy\n\n- Run vitest.\n",
    );
    expect(generatedTdd).toContain("paths:");
    expect(generatedTdd).toContain('"**/*.test.*"');
  });

  it("consolidates micro-rules into substantial packs (>=200 B) and recommends cohesive packs", async () => {
    const rulesDir = resolve("resources/rules");
    const files = (await readdir(rulesDir)).filter((name) => name.endsWith(".md"));
    expect(files.length).toBeGreaterThanOrEqual(10);

    for (const file of files) {
      const info = await stat(join(rulesDir, file));
      expect(info.size, `Rule ${file} should be >= 200 bytes`).toBeGreaterThanOrEqual(200);
    }

    const bundledRules = loadBundledResources("cursor")
      .filter((r) => r.type === "rules")
      .map((r) => r.id);
    expect(bundledRules).toContain("core-workflow-standards");
    expect(bundledRules).toContain("security-and-dependencies");

    const profile: ProjectProfile = {
      runtime: { languages: ["typescript"] },
      frameworks: ["prisma"],
      packageManager: "npm",
      testing: { name: "vitest", command: "vitest run" },
      quality: {},
      ci: [],
      workspaces: [],
      facts: [],
    };
    const recs = recommendCapabilities(profile);
    const recommendedRuleIds = [
      ...new Set(
        recs.flatMap((rec) =>
          rec.resources.filter((res) => res.type === "rules").map((res) => res.id),
        ),
      ),
    ];
    expect(recommendedRuleIds).toContain("core-workflow-standards");
    expect(recommendedRuleIds).toContain("security-and-dependencies");
    expect(recommendedRuleIds).not.toContain("language-policy");
    expect(recommendedRuleIds).not.toContain("quality-gates");
    expect(recommendedRuleIds).not.toContain("dependency-policy");
    expect(recommendedRuleIds).not.toContain("security-policy");
  });

  it("scopes documentation-policy strictly to doc paths and keeps generated rules file-scoped", async () => {
    const docPolicyRaw = await readFile(resolve("resources/rules/documentation-policy.md"), "utf8");
    const docPolicy = parseRuleDocument(docPolicyRaw);
    expect(docPolicy.metadata.alwaysApply).toBe(false);
    expect(docPolicy.metadata.globs).toEqual(["docs/**", "README.md", "CHANGELOG.md"]);
    expect(docPolicy.metadata.globs).not.toContain("**/*.md");

    const securityLegacyRaw = await readFile(resolve("resources/rules/security-policy.md"), "utf8");
    const securityLegacy = parseRuleDocument(securityLegacyRaw);
    expect(securityLegacy.metadata.alwaysApply).toBe(false);
    expect(securityLegacy.metadata.globs?.length).toBeGreaterThan(0);

    for (const generatedId of ["project-quality", "semantic-retrieval"] as const) {
      const renderedCursor = renderRuleForTarget(
        "cursor",
        generatedId,
        "# Rule\n\n- Keep clean.\n",
      );
      expect(renderedCursor).toContain("alwaysApply: false");
      expect(renderedCursor).toContain("globs:");
      const renderedClaude = renderRuleForTarget(
        "claude",
        generatedId,
        "# Rule\n\n- Keep clean.\n",
      );
      expect(renderedClaude).toContain("paths:");
      const renderedAgy = renderRuleForTarget(
        "antigravity",
        generatedId,
        "# Rule\n\n- Keep clean.\n",
      );
      expect(renderedAgy).toContain("trigger: glob");
    }
  });
});
