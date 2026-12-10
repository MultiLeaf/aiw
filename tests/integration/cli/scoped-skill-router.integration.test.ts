import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { project, syncWithApproval } from "../../../src/fixtures/cli-test-helpers.js";
import { nodeFileSystem } from "../../../src/core/files.js";
import { handleMcpRequest } from "../../../src/mcp/server.js";

describe("progressive skill exposure, scoped skill router, and runtime enforcement (CLI + MCP)", () => {
  it("exposes only core skills to the harness on default sync while keeping all skills in the neutral router catalog", async () => {
    const cwd = await project();
    await run(["install", "--target", "claude"], cwd);
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({
        scripts: { test: "vitest run", lint: "eslint ." },
        devDependencies: { typescript: "latest", vitest: "latest", eslint: "latest" },
      }),
    );
    await run(["scan"], cwd);
    await run(["recommend", "--select=all"], cwd);

    const synced = await syncWithApproval(cwd);
    expect(synced.exitCode).toBe(0);
    expect(synced.output).toContain("on-demand catalog skill(s)");

    const harnessSkills = (await readdir(join(cwd, ".claude/skills"))).sort();
    expect(harnessSkills).toEqual(["ai-init", "bugfix-diagnosis", "research", "ticket"]);

    // Compiled Claude core skills strip AIW-only frontmatter and map permissions to allowed-tools
    const bugfixSkill = await readFile(
      join(cwd, ".claude/skills/bugfix-diagnosis/SKILL.md"),
      "utf8",
    );
    expect(bugfixSkill).toContain("name: bugfix-diagnosis");
    expect(bugfixSkill).toContain("allowed-tools: Read, Grep, Glob, Bash");
    expect(bugfixSkill).not.toContain("exposure:");
    expect(bugfixSkill).not.toContain("scope:");
    expect(bugfixSkill).not.toContain("maxTokens:");

    // Neutral catalog keeps all on-demand skills with full declarative metadata
    const neutralReview = await readFile(
      join(cwd, ".aiw/resources/skills/code-review/SKILL.md"),
      "utf8",
    );
    expect(neutralReview).toContain("exposure: on-demand");
    expect(neutralReview).toContain("mode: read-only");
    expect(existsSync(join(cwd, ".claude/skills/code-review/SKILL.md"))).toBe(false);

    // Opting in with --all-skills materializes every skill to the harness cleanly compiled
    const allSync = await syncWithApproval(cwd, ["--all-skills"]);
    expect(allSync.exitCode).toBe(0);
    const allHarnessSkills = await readdir(join(cwd, ".claude/skills"));
    expect(allHarnessSkills.length).toBeGreaterThanOrEqual(15);
    const claudeReview = await readFile(join(cwd, ".claude/skills/code-review/SKILL.md"), "utf8");
    expect(claudeReview).toContain("allowed-tools: Read, Grep, Glob, Bash");
    expect(claudeReview).not.toContain("exposure:");
  });

  it("lists, filters, loads on-demand skills, and enforces runtime tool permissions via aiw policy check-tool", async () => {
    const cwd = await project();
    await run(["install", "--target", "codex"], cwd);

    const listJson = await run(["skills", "list", "--stage=review", "--json"], cwd);
    expect(listJson.exitCode).toBe(0);
    const parsedList = JSON.parse(listJson.output!) as {
      overhead: { savingsPct: number; coreCount: number; onDemandCount: number };
      skills: { id: string }[];
    };
    expect(parsedList.overhead.savingsPct).toBeGreaterThanOrEqual(70);
    expect(parsedList.skills.map((s) => s.id)).toContain("code-review");
    expect(parsedList.skills.map((s) => s.id)).not.toContain("tdd-development");

    const listCompact = await run(["skills", "list", "--compact"], cwd);
    expect(listCompact.exitCode).toBe(0);
    expect(listCompact.output).toContain("index_savings=-");

    // Load read-only skill on demand -> activates guardrail checkpoint
    const loaded = await run(["skills", "load", "security-review", "--compact"], cwd);
    expect(loaded.exitCode).toBe(0);
    expect(loaded.output).toContain("[skill:security-review]");
    expect(loaded.output).toContain("mode=read-only");
    expect(existsSync(join(cwd, ".aiw/checkpoints/active-skill.yml"))).toBe(true);

    // Runtime policy check denies Edit and Bash, allows Read
    const editBlocked = await run(["policy", "check-tool", "--tool=Edit", "--json"], cwd);
    expect(editBlocked.exitCode).toBe(1);
    expect(editBlocked.error).toContain("read-only");

    const bashBlocked = await run(["policy", "check-tool", "--tool=Bash"], cwd);
    expect(bashBlocked.exitCode).toBe(1);
    expect(bashBlocked.error).toContain("restricts tools");

    const readAllowed = await run(["policy", "check-tool", "--tool=Read", "--json"], cwd);
    expect(readAllowed.exitCode).toBe(0);
    expect(readAllowed.output).toContain('"decision": "allow"');

    // Explicit --skill checks path-scoped boundaries without mutating active guard
    const outOfScope = await run(
      [
        "policy",
        "check-tool",
        "--tool=Edit",
        "--path=src/auth/token.ts",
        "--skill=documentation-maintenance",
      ],
      cwd,
    );
    expect(outOfScope.exitCode).toBe(1);
    expect(outOfScope.error).toContain("outside scope");

    const inScope = await run(
      [
        "policy",
        "check-tool",
        "--tool=Edit",
        "--path=docs/quickstart.md",
        "--skill=documentation-maintenance",
      ],
      cwd,
    );
    expect(inScope.exitCode).toBe(0);

    // Clearing active skill restores unrestricted tool access
    const cleared = await run(["skills", "clear"], cwd);
    expect(cleared.exitCode).toBe(0);
    const editNowAllowed = await run(["policy", "check-tool", "--tool=Edit"], cwd);
    expect(editNowAllowed.exitCode).toBe(0);
  });

  it("surfaces stage-matched on-demand skills in aiw next, installs PreToolUse skill guard hook, and exposes aiw_load_skill over MCP", async () => {
    const cwd = await project();
    await run(["install", "--target", "claude"], cwd);
    await run(
      [
        "workflow",
        "start",
        "--id=router-demo",
        "--skip=brainstorming,product-requirements",
        "--skip-reason=direct spec",
      ],
      cwd,
    );

    const nextCompact = await run(["next", "--compact"], cwd);
    expect(nextCompact.exitCode).toBe(0);
    expect(nextCompact.output).toContain("skill=requirements-specification");

    const nextJson = await run(["next", "--json"], cwd);
    expect(nextJson.exitCode).toBe(0);
    const advice = JSON.parse(nextJson.output!) as {
      recommendedSkills?: string[];
      skillLoadCommand?: string;
    };
    expect(advice.recommendedSkills).toEqual(["requirements-specification"]);
    expect(advice.skillLoadCommand).toBe("aiw skills load requirements-specification");

    // Optional PreToolUse skill-guard hook installation for Claude Code
    const hooks = await run(
      ["hooks", "install", "--target=claude-code", "--with-skill-guard"],
      cwd,
    );
    expect(hooks.exitCode).toBe(0);
    const claudeSettings = await readFile(join(cwd, ".claude/settings.json"), "utf8");
    expect(claudeSettings).toContain("PreToolUse");
    expect(claudeSettings).toContain("aiw policy check-tool --from-hook");

    // MCP aiw_load_skill tool loads skill cleanly and returns structured metadata + body
    const mcpRes = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "aiw_load_skill",
          arguments: { name: "tdd-development", stage: "implementation", lane: "adaptive" },
        },
      },
      {
        root: cwd,
        aiw: join(cwd, ".aiw"),
        fs: nodeFileSystem,
        services: {},
        version: "1.6.0-test",
        runSubcommand: (args) => run(args, cwd),
      },
    );
    const result = mcpRes?.result as {
      isError: boolean;
      structuredContent: { id: string; exposure: string; body: string };
    };
    expect(result.isError).toBe(false);
    expect(result.structuredContent.id).toBe("tdd-development");
    expect(result.structuredContent.exposure).toBe("on-demand");
    expect(result.structuredContent.body).toContain("TDD Development");
  });
});
