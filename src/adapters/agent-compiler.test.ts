import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseAgentDocument,
  renderAgentForTarget,
  renderResourceContentForTarget,
} from "./adapter.js";
import { TARGETS } from "../core/types.js";
import { APPROVAL_STAGES } from "../sdd/human-approval.js";
import {
  getStageRoleAssignment,
  inferRoleForTaskPrompt,
  resolveStageRoles,
} from "../sdd/stage-roles.js";
import {
  buildOrchestrationPlanFromMarkdown,
  createCliOrchestrator,
  parseOrchestrationPlan,
} from "../orchestration/engine.js";
import { memoryFileSystem } from "../fixtures/plugin-files.js";

const READ_ONLY_REVIEWER = `---
name: quality-reviewer
description: Read-only reviewer inspecting diffs for correctness and tests.
role: reviewer
stages: [review]
access: read-only
tools: [read, search, execute]
modelTier: reasoning
disallowedActions: [edit-production-files]
---

# Quality Reviewer

Review the diff read-only and cite file:line proof.
`;

describe("role-based agent compiler", () => {
  it("compiles a neutral read-only role agent into native harness formats across all 7 targets", () => {
    const parsed = parseAgentDocument(READ_ONLY_REVIEWER);
    expect(parsed.metadata).toMatchObject({
      name: "quality-reviewer",
      role: "reviewer",
      stages: ["review"],
      access: "read-only",
      tools: ["read", "search", "execute"],
      modelTier: "reasoning",
    });

    const claude = renderAgentForTarget("claude", "quality-reviewer", READ_ONLY_REVIEWER);
    expect(claude).toContain("name: quality-reviewer");
    expect(claude).toContain("tools: Read, Grep, Glob, Bash");
    expect(claude).toContain("disallowedTools: Edit, Write, MultiEdit");
    expect(claude).toContain("model: opus");
    expect(claude).toContain("SDD Stages: review");

    const copilot = renderAgentForTarget("copilot", "quality-reviewer", READ_ONLY_REVIEWER);
    expect(copilot).toContain("name: quality-reviewer");
    expect(copilot).toContain("tools: ['read', 'search', 'execute']");
    expect(copilot).toContain("## Role Contract");

    const gemini = renderAgentForTarget("gemini", "quality-reviewer", READ_ONLY_REVIEWER);
    expect(gemini).toContain("kind: local");
    expect(gemini).toContain("  - read_file");
    expect(gemini).toContain("  - grep_search");
    expect(gemini).toContain("  - run_shell_command");
    expect(gemini).not.toContain("write_file");

    const codex = renderAgentForTarget("codex", "quality-reviewer", READ_ONLY_REVIEWER);
    expect(codex).toContain("access: read-only");
    expect(codex).toContain("## Role Contract");

    const antigravity = renderAgentForTarget("antigravity", "quality-reviewer", READ_ONLY_REVIEWER);
    expect(antigravity).toContain("invoke_subagent");

    const cursor = renderAgentForTarget("cursor", "quality-reviewer", READ_ONLY_REVIEWER);
    expect(cursor).toContain("modelTier: reasoning");

    const universal = renderResourceContentForTarget(
      "universal",
      "agents",
      "quality-reviewer",
      READ_ONLY_REVIEWER,
    );
    expect(universal).toBe(READ_ONLY_REVIEWER);
  });

  it("validates all bundled neutral role agents compile cleanly across all targets", async () => {
    const agentsDir = resolve("resources/agents");
    const files = (await readdir(agentsDir)).filter((f) => f.endsWith(".md")).sort();
    expect(files.length).toBeGreaterThanOrEqual(10);

    for (const file of files) {
      const id = file.replace(/\.md$/, "");
      const content = await readFile(join(agentsDir, file), "utf8");
      const parsed = parseAgentDocument(content);
      expect(parsed.metadata.name, `${file} must declare name`).toBe(id);
      expect(parsed.metadata.description, `${file} must declare description`).toBeTruthy();
      expect(parsed.metadata.role, `${file} must declare role`).toBeTruthy();
      expect(parsed.metadata.stages?.length, `${file} must declare SDD stages`).toBeGreaterThan(0);
      expect(parsed.metadata.access, `${file} must declare access`).toMatch(/^(read-only|write)$/);
      expect(parsed.metadata.tools?.length, `${file} must declare tools`).toBeGreaterThan(0);
      expect(parsed.metadata.modelTier, `${file} must declare modelTier`).toBeTruthy();

      for (const target of TARGETS) {
        const rendered = renderResourceContentForTarget(target, "agents", id, content);
        expect(rendered.length).toBeGreaterThan(50);
        if (target === "claude" && parsed.metadata.access === "read-only") {
          expect(rendered).toContain("disallowedTools: Edit, Write, MultiEdit");
        }
        if (target === "codex") {
          expect(rendered).toContain("npx --yes --package=@multileaf/ai-workflow -- aiw gate");
          expect(rendered).not.toContain("`aiw ");
        }
      }
    }
  });

  it("maps every SDD stage to role agents, detects installed target agents, and assigns roles in orchestration", async () => {
    for (const stage of APPROVAL_STAGES) {
      const assignment = getStageRoleAssignment(stage);
      expect(assignment.primary.length).toBeGreaterThan(0);
      expect(assignment.guidance.length).toBeGreaterThan(10);
    }

    const fs = memoryFileSystem({
      "/repo/.aiw/manifest.yml": "schema: 1\nproject:\n  name: demo\ntarget:\n  active: claude\n",
      "/repo/.claude/agents/quality-reviewer.md": "# Quality Reviewer\n",
    });
    const reviewRoles = resolveStageRoles(fs, "/repo", "/repo/.aiw", "review");
    expect(reviewRoles.recommended).toEqual(["quality-reviewer", "security-reviewer"]);
    expect(reviewRoles.installed).toEqual(["quality-reviewer"]);
    expect(reviewRoles.access).toBe("read-only");

    expect(inferRoleForTaskPrompt("Add Vitest unit tests for auth token expiry")).toBe(
      "security-reviewer",
    );
    expect(inferRoleForTaskPrompt("Add unit test coverage for parser")).toBe("test-engineer");
    expect(inferRoleForTaskPrompt("Update README and architecture docs")).toBe(
      "documentation-writer",
    );
    expect(inferRoleForTaskPrompt("Render dashboard CSS bar charts")).toBe("frontend-engineer");

    const plan = buildOrchestrationPlanFromMarkdown(
      [
        "# Plan",
        "## Tasks",
        "- TASK-001: Implement CSV exporter module",
        "- TASK-002: Write unit tests for CSV exporter",
        "  Depends on: TASK-001",
      ].join("\n"),
      { id: "csv-plan", agent: "claude" },
    );
    expect(plan.tasks[0]?.role).toBe("typescript-engineer");
    expect(plan.tasks[1]?.role).toBe("test-engineer");

    // Backward compatibility: legacy 4-line plans without `role:` still parse cleanly
    const legacy = parseOrchestrationPlan(
      [
        "schema: 1",
        "id: legacy-plan",
        "tasks:",
        "  - id: TASK-001",
        "    agent: codex",
        '    prompt: "Implement feature"',
        "    depends_on: []",
      ].join("\n"),
    );
    expect(legacy.tasks[0]?.role).toBeUndefined();

    const capturedArgs: string[][] = [];
    const cli = createCliOrchestrator({
      root: "/repo",
      exec: async (_cmd, args) => {
        capturedArgs.push(args);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });
    await cli.run(plan.tasks[1]!);
    expect(capturedArgs[0]?.[1]).toContain("[Role: test-engineer]");
  });
});
