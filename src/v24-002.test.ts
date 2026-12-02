import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderAiInit } from "./adapter.js";
import { run } from "./cli.js";
import { offerMcpAndHooksOnboarding } from "./commands/setup.js";
import { nodeFileSystem } from "./files.js";
import type { ProjectProfile } from "./profile.js";
import { recommendCapabilities } from "./recommendations.js";

describe("V24-002 alignment, recommendations, MCP doctor, and onboarding", () => {
  it("uses workflow-scoped artifact paths in brainstorming, spec, and planning skills", async () => {
    const brainstorming = await readFile("resources/skills/brainstorming.md", "utf8");
    const spec = await readFile("resources/skills/requirements-specification.md", "utf8");
    const plan = await readFile("resources/skills/implementation-planning.md", "utf8");

    expect(brainstorming).toContain(".aiw/generated/specs/<workflowId>/brainstorm.md");
    expect(brainstorming).not.toContain("`.aiw/generated/specs/brainstorm.md`");
    expect(spec).toContain(".aiw/generated/specs/<workflowId>/specification.md");
    expect(spec).not.toContain("`.aiw/generated/specs/specification.md`");
    expect(plan).toContain(".aiw/generated/plans/<workflowId>/implementation-plan.md");
    expect(plan).toContain(".aiw/generated/reports/<workflowId>/implementation-report.md");
    expect(plan).not.toContain("`.aiw/generated/plans/implementation-plan.md`");
  });

  it("includes aiw next, batch --skip, light lane, bugfix/assess, MCP, and hooks in ai-init", () => {
    const aiInit = renderAiInit("codex");
    expect(aiInit).toContain("aiw next");
    expect(aiInit).toContain("--skip=brainstorming,product-requirements");
    expect(aiInit).toContain("--lane=light");
    expect(aiInit).toContain("--process=bugfix");
    expect(aiInit).toContain("--process=idea-assessment");
    expect(aiInit).toContain("aiw mcp install");
    expect(aiInit).toContain("aiw hooks install");
  });

  it("recommends previously orphan adversarial-review, pr-readiness, and documentation-maintenance capabilities", () => {
    const profile: ProjectProfile = {
      runtime: { languages: ["typescript"] },
      frameworks: [],
      packageManager: "npm",
      quality: {},
      testing: { name: "vitest", command: "vitest run" },
      ci: ["github-actions"],
      workspaces: [],
      facts: [],
    };
    const recs = recommendCapabilities(profile);
    const byId = new Map(recs.map((item) => [item.id, item]));

    expect(byId.get("adversarial-review")?.resources.map((r) => `${r.type}/${r.id}`)).toEqual([
      "skills/review-judge-a",
      "skills/review-judge-b",
      "skills/review-refuter",
    ]);
    expect(byId.get("pr-readiness")?.resources.map((r) => `${r.type}/${r.id}`)).toEqual([
      "skills/pr-submission",
      "templates/pr-readiness",
    ]);
    expect(
      byId.get("documentation-maintenance")?.resources.map((r) => `${r.type}/${r.id}`),
    ).toEqual([
      "skills/documentation-maintenance",
      "rules/documentation-policy",
      "agents/documentation-writer",
    ]);
    expect(byId.get("code-review")?.resources.map((r) => `${r.type}/${r.id}`)).toContain(
      "templates/code-review",
    );
    expect(byId.get("verification")?.resources.map((r) => `${r.type}/${r.id}`)).toContain(
      "templates/implementation-evidence",
    );
  });

  it("fails `aiw doctor` on malformed MCP config and advises when semantic is enabled without MCP", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v24-002-doc-"));
    try {
      await run(["install", "--target=claude"], cwd);
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "schema: 1\nsemantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );

      const missingMcp = await run(["doctor"], cwd);
      expect(missingMcp.exitCode).toBe(0);
      expect(missingMcp.output).toContain(
        "Advisory: MCP server is not configured for claude (.mcp.json)",
      );

      await writeFile(join(cwd, ".mcp.json"), "{ invalid-json");
      const brokenMcp = await run(["doctor"], cwd);
      expect(brokenMcp.exitCode).toBe(1);
      expect(brokenMcp.error).toContain("Invalid MCP configuration detected");
      expect(brokenMcp.error).toContain(".mcp.json");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("offers opt-in MCP and harness hooks setup during interactive onboarding", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v24-002-onb-"));
    try {
      await run(["install", "--target=claude"], cwd);
      const questions: string[] = [];
      const installed = await offerMcpAndHooksOnboarding(
        nodeFileSystem,
        cwd,
        "claude",
        async (question) => {
          questions.push(question);
          return "y";
        },
      );
      expect(questions).toHaveLength(2);
      expect(installed.mcpPath).toBe(".mcp.json");
      expect(installed.hooksPath).toBe(".claude/settings.json");

      // Second run skips both prompts since both are already installed.
      const againQuestions: string[] = [];
      const again = await offerMcpAndHooksOnboarding(
        nodeFileSystem,
        cwd,
        "claude",
        async (question) => {
          againQuestions.push(question);
          return "y";
        },
      );
      expect(againQuestions).toEqual([]);
      expect(again).toEqual({});
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
