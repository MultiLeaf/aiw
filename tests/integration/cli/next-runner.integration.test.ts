import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeFileSystem } from "../../../src/core/files.js";
import { runCommand } from "../../../src/workflow.js";

function createGitRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "aiw-v110-002-"));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd });
  writeFileSync(join(cwd, "README.md"), "# Demo\n");
  execFileSync("git", ["add", "README.md"], { cwd });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });
  return cwd;
}

describe("aiw next --run and aiw task start --auto", () => {
  it("classifies light vs full lane automatically in aiw task start --auto", async () => {
    // 1. Clean repo + docs/typo title -> light lane
    const docsDir = createGitRepo();
    expect(
      (
        await runCommand(
          ["install", "--target=codex", "--non-interactive"],
          docsDir,
          nodeFileSystem,
        )
      ).exitCode,
    ).toBe(0);
    const docsStart = await runCommand(
      ["task", "start", "--auto", "--ticket=DOC-1", "--title=Fix typo in README docs"],
      docsDir,
      nodeFileSystem,
    );
    expect(docsStart.exitCode, docsStart.error).toBe(0);
    expect(docsStart.output).toContain("(light lane)");
    expect(docsStart.output).toContain("Auto-lane decision: light");

    // 2. High-risk working-tree diff (auth) -> full lane
    const authDir = createGitRepo();
    expect(
      (
        await runCommand(
          ["install", "--target=codex", "--non-interactive"],
          authDir,
          nodeFileSystem,
        )
      ).exitCode,
    ).toBe(0);
    mkdirSync(join(authDir, "src/auth"), { recursive: true });
    writeFileSync(join(authDir, "src/auth/login.ts"), "export const login = () => true;\n");
    const authStart = await runCommand(
      ["task", "start", "--auto", "--ticket=SEC-1", "--title=Adjust login flow"],
      authDir,
      nodeFileSystem,
    );
    expect(authStart.exitCode, authStart.error).toBe(0);
    expect(authStart.output).not.toContain("(light lane)");
    expect(authStart.output).toContain("Auto-lane decision: full");

    // 3. Reject combining --auto and --lane=light
    const conflict = await runCommand(
      ["task", "start", "--auto", "--lane=light", "--lane-reason=small"],
      authDir,
      nodeFileSystem,
    );
    expect(conflict.exitCode).toBe(1);
    expect(conflict.error).toContain("--auto cannot be combined with --lane");
  });

  it("drives a light-lane workflow end-to-end via aiw next --run (start -> evidence -> complete)", async () => {
    const cwd = createGitRepo();
    expect(
      (await runCommand(["install", "--target=codex", "--non-interactive"], cwd, nodeFileSystem))
        .exitCode,
    ).toBe(0);

    // Dry-run preview when no workflow is active
    const dryNoWf = await runCommand(["next", "--run", "--dry-run", "--json"], cwd, nodeFileSystem);
    expect(dryNoWf.exitCode).toBe(0);
    expect(JSON.parse(dryNoWf.output!).state).toBe("no-active-workflow");

    // Step 1: interactive start via next --run
    const startAnswers = ["LOCAL-900", "Fix README typo"];
    const started = await runCommand(["next", "--run"], cwd, nodeFileSystem, {
      prompt: async () => startAnswers.shift() ?? "",
    });
    expect(started.exitCode, started.error).toBe(0);
    expect(started.output).toContain("(light lane)");

    // Step 2: interactive light evidence via next --run
    const evidenced = await runCommand(["next", "--run"], cwd, nodeFileSystem, {
      prompt: async () => "npm test passed (1/1)",
    });
    expect(evidenced.exitCode, evidenced.error).toBe(0);
    expect(evidenced.output).toContain("Validation evidence recorded");

    // Step 3: dry-run then execute workflow complete via next --run (non-interactive!)
    const dryComplete = await runCommand(
      ["next", "--run", "--dry-run", "--json"],
      cwd,
      nodeFileSystem,
    );
    expect(dryComplete.exitCode).toBe(0);
    expect(JSON.parse(dryComplete.output!).plannedArgs).toEqual(["workflow", "complete"]);

    const completed = await runCommand(["next", "--run"], cwd, nodeFileSystem);
    expect(completed.exitCode, completed.error).toBe(0);
    expect(completed.output).toContain("completed");
  });

  it("executes scaffold and gate via aiw next --run but never auto-approves human gates without explicit prompt", async () => {
    const cwd = createGitRepo();
    expect(
      (await runCommand(["install", "--target=codex", "--non-interactive"], cwd, nodeFileSystem))
        .exitCode,
    ).toBe(0);
    expect(
      (
        await runCommand(
          [
            "task",
            "start",
            "--ticket=FEAT-10",
            "--title=Add checkout service",
            "--skip=brainstorming,product-requirements",
            "--skip-reason=requirements provided",
          ],
          cwd,
          nodeFileSystem,
        )
      ).exitCode,
    ).toBe(0);

    // 1. Artifact missing -> aiw next --run scaffolds specification
    const scaffolded = await runCommand(["next", "--run"], cwd, nodeFileSystem);
    expect(scaffolded.exitCode, scaffolded.error).toBe(0);
    expect(scaffolded.output).toContain("Specification");

    // 2. Replace specification scaffold with valid spec content so gate passes
    const advice = JSON.parse(
      (await runCommand(["next", "--json"], cwd, nodeFileSystem)).output!,
    ) as { state: string; artifactPath: string };
    expect(advice.state).toBe("ready-for-gate");
    writeFileSync(
      join(cwd, advice.artifactPath),
      [
        "# Specification: Add checkout service",
        "",
        "## Problem",
        "Customers need a reliable checkout endpoint.",
        "",
        "## Goals",
        "- Process orders deterministically.",
        "",
        "## Non-goals",
        "- Billing UI redesign.",
        "",
        "## Requirements",
        "- REQ-001: Validate cart items before charging.",
        "",
        "## Acceptance Criteria",
        "- Given an empty cart, when checkout is requested, then it returns HTTP 400.",
        "",
        "## Verification",
        "- Run vitest run.",
        "",
      ].join("\n"),
    );

    // 3. Ready for gate -> aiw next --run runs `aiw gate specification`
    const gated = await runCommand(["next", "--run"], cwd, nodeFileSystem);
    expect(gated.exitCode, gated.error).toBe(0);
    expect(gated.output).toContain("passed");

    // 4. Awaiting human approval -> non-interactive refuses to auto-approve!
    const blocked = await runCommand(["next", "--run"], cwd, nodeFileSystem);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.error).toContain("explicit human approval");

    // 5. Interactive human approval succeeds cleanly
    const approved = await runCommand(["next", "--run"], cwd, nodeFileSystem, {
      prompt: async () => "approve",
    });
    expect(approved.exitCode, approved.error).toBe(0);
    expect(approved.output).toContain("Human approval recorded for specification");
  });
});
