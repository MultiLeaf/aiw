import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRuleDocument, renderResourcePath, renderRuleForTarget } from "./adapter.js";
import { loadBundledResources } from "./bundled-resources.js";
import { run } from "./cli.js";
import { recommendCapabilities } from "./recommendations.js";
import type { ProjectProfile } from "./profile.js";

async function approveSync(cwd: string): Promise<void> {
  const preview = await run(["sync", "--preview"], cwd);
  expect(preview.exitCode).toBe(0);
  const { fingerprint } = JSON.parse(preview.output ?? "{}") as { fingerprint: string };
  const synced = await run(["sync", `--approve-plan=${fingerprint}`], cwd);
  expect(synced.exitCode).toBe(0);
}

describe("V25-003 file-scoped rule frontmatter and consolidated rule packs", () => {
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

    // Cursor (.mdc): description + globs + alwaysApply: false
    const cursorScoped = renderRuleForTarget("cursor", "data-access-policy", scopedRule);
    expect(cursorScoped).toContain('description: "Database schema and migration guardrails."');
    expect(cursorScoped).toContain('globs:\n  - "**/prisma/**"\n  - "**/*.sql"');
    expect(cursorScoped).toContain("alwaysApply: false");

    // Claude Code (.claude/rules/*.md): paths frontmatter
    const claudeScoped = renderRuleForTarget("claude", "data-access-policy", scopedRule);
    expect(claudeScoped.startsWith('---\npaths:\n  - "**/prisma/**"\n  - "**/*.sql"\n---')).toBe(
      true,
    );
    expect(claudeScoped).not.toContain("alwaysApply");

    // Antigravity (.agents/rules/*.md): trigger: glob + globs
    const agyScoped = renderRuleForTarget("antigravity", "data-access-policy", scopedRule);
    expect(agyScoped).toContain("trigger: glob");
    expect(agyScoped).toContain('globs:\n  - "**/prisma/**"\n  - "**/*.sql"');

    // Codex & universal: clean markdown body without target-specific frontmatter
    const codexScoped = renderRuleForTarget("codex", "data-access-policy", scopedRule);
    expect(codexScoped).toMatch(/^# Data Access Policy/);
    expect(codexScoped).not.toContain("---");

    // Always-on global rule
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

    // Generated rule fallback defaults (tdd-project-policy is file-scoped by default)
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
      schema: 1,
      status: "scanned",
      runtime: { languages: ["typescript"] },
      frameworks: ["prisma"],
      packageManager: "npm",
      testing: { name: "vitest", command: "vitest run" },
      quality: {},
      ci: [],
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

  it.each([
    {
      target: "cursor",
      tddPath: ".cursor/rules/tdd-policy.mdc",
      corePath: ".cursor/rules/core-workflow-standards.mdc",
      expectTdd: ["globs:", "alwaysApply: false"],
      expectCore: ["alwaysApply: true"],
      forbidCore: ["globs:"],
    },
    {
      target: "claude",
      tddPath: ".claude/rules/tdd-policy.md",
      corePath: ".claude/rules/core-workflow-standards.md",
      expectTdd: ["paths:", "**/*.test.*"],
      expectCore: ["# Core Workflow Standards"],
      forbidCore: ["paths:"],
    },
    {
      target: "antigravity",
      tddPath: ".agents/rules/tdd-policy.md",
      corePath: ".agents/rules/core-workflow-standards.md",
      expectTdd: ["trigger: glob", "globs:"],
      expectCore: ["trigger: always_on"],
      forbidCore: ["globs:"],
    },
  ] as const)(
    "syncs target-native rule frontmatter for $target with zero false drift on aiw update",
    async ({ target, tddPath, corePath, expectTdd, expectCore, forbidCore }) => {
      const cwd = await mkdtemp(join(tmpdir(), `aiw-v25-003-${target}-`));
      try {
        await writeFile(
          join(cwd, "package.json"),
          JSON.stringify({
            scripts: { test: "vitest run" },
            devDependencies: { vitest: "^4.0.0" },
          }),
        );
        await run(["install", `--target=${target}`], cwd);
        await run(["scan"], cwd);
        await run(["recommend", "--select=brainstorming,tdd-development"], cwd);
        await approveSync(cwd);

        const tddContent = await readFile(join(cwd, tddPath), "utf8");
        for (const snippet of expectTdd) expect(tddContent).toContain(snippet);
        expect(tddContent).toContain("Test command: `vitest run`");

        const coreContent = await readFile(join(cwd, corePath), "utf8");
        for (const snippet of expectCore) expect(coreContent).toContain(snippet);
        for (const forbidden of forbidCore) expect(coreContent).not.toContain(forbidden);

        // Neutral mirror stays clean markdown without target-specific frontmatter
        const neutralTdd = await readFile(
          join(cwd, renderResourcePath("universal", "rules", "tdd-policy")),
          "utf8",
        );
        expect(neutralTdd).toMatch(/^# TDD Policy/);

        // Running `aiw update --dry-run` immediately after sync reports zero updates and zero conflicts!
        const updateDry = await run(["update", "--dry-run"], cwd);
        expect(updateDry.exitCode).toBe(0);
        expect(updateDry.output).toContain("updated: 0");
        expect(updateDry.output).not.toContain("conflicts");
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );
});
