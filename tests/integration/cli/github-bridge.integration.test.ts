import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeFileSystem } from "../../../src/core/files.js";
import type { GitHubBridgeClient, GitHubPrInput } from "../../../src/intelligence/github-bridge.js";
import { parseIssueNumber } from "../../../src/intelligence/github-bridge.js";
import { runCommand } from "../../../src/workflow.js";

function createGitRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "aiw-v120-002-"));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd });
  writeFileSync(join(cwd, "README.md"), "# Demo\n");
  execFileSync("git", ["add", "README.md"], { cwd });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });
  return cwd;
}

describe("native GitHub bridge (aiw task start --issue & aiw pr --open)", () => {
  it("imports a GitHub issue with --issue=<N>, saves local issue context, and integrates with --auto", async () => {
    const cwd = createGitRepo();
    expect(
      (await runCommand(["install", "--target=codex", "--non-interactive"], cwd, nodeFileSystem))
        .exitCode,
    ).toBe(0);

    const fetchedNumbers: number[] = [];
    const github: GitHubBridgeClient = {
      fetchIssue: (num) => {
        fetchedNumbers.push(num);
        return {
          number: num,
          title: "Fix typo in installation docs",
          body: "Line 12 has a typo in the README.",
          url: `https://github.com/MultiLeaf/aiw/issues/${num}`,
          labels: ["documentation"],
          state: "OPEN",
        };
      },
      openOrUpdatePr: () => ({
        url: "https://github.com/MultiLeaf/aiw/pull/99",
        action: "created",
      }),
    };

    const res = await runCommand(["task", "start", "--issue=#42", "--auto"], cwd, nodeFileSystem, {
      github,
    });
    expect(res.exitCode, res.error).toBe(0);
    expect(fetchedNumbers).toEqual([42]);
    expect(res.output).toContain("Task started for ticket GH-42");
    expect(res.output).toContain('titled "Fix typo in installation docs"');
    expect(res.output).toContain("(light lane)");
    expect(res.output).toContain("Imported GitHub issue #42");

    // Imported issue markdown snapshot persisted under .aiw/generated/artifacts/<workflowId>/
    const match = res.output!.match(/→ (.+github-issue-42\.md)/);
    expect(match?.[1]).toBeTruthy();
    expect(existsSync(match![1])).toBe(true);
    const saved = readFileSync(match![1], "utf8");
    expect(saved).toContain("# Issue #42: Fix typo in installation docs");
    expect(saved).toContain("Line 12 has a typo in the README.");

    // Rejects invalid issue numbers and conflicting flags
    expect(() => parseIssueNumber("abc")).toThrow(/Invalid GitHub issue number/);
    const conflict = await runCommand(
      ["task", "start", "--issue=42", "--ticket=TEAM-1"],
      cwd,
      nodeFileSystem,
      { github },
    );
    expect(conflict.exitCode).toBe(1);
    expect(conflict.error).toContain("--issue cannot be combined with --ticket");
  });

  it("composes risk, evidence, and Closes #N in aiw pr --open (--dry-run and live create/update)", async () => {
    const cwd = createGitRepo();
    expect(
      (await runCommand(["install", "--target=codex", "--non-interactive"], cwd, nodeFileSystem))
        .exitCode,
    ).toBe(0);

    const submitted: GitHubPrInput[] = [];
    let callCount = 0;
    const github: GitHubBridgeClient = {
      fetchIssue: (num) => ({
        number: num,
        title: "Harden auth token validation",
        body: "Reject expired session tokens.",
        url: `https://github.com/MultiLeaf/aiw/issues/${num}`,
        labels: ["security"],
        state: "OPEN",
      }),
      openOrUpdatePr: (input) => {
        submitted.push(input);
        callCount += 1;
        return {
          url: "https://github.com/MultiLeaf/aiw/pull/101",
          action: callCount === 1 ? "created" : "updated",
        };
      },
    };

    expect(
      (
        await runCommand(["task", "start", "--issue=77", "--auto"], cwd, nodeFileSystem, {
          github,
        })
      ).exitCode,
    ).toBe(0);

    // Add a high-risk changed file so Risk Assessment reflects it
    mkdirSync(join(cwd, "src/auth"), { recursive: true });
    writeFileSync(join(cwd, "src/auth/token.ts"), "export const verifyToken = () => true;\n");

    // 1. Dry-run previews body without invoking GitHub bridge
    const preview = await runCommand(
      ["pr", "--open", "--base=main", "--draft", "--dry-run"],
      cwd,
      nodeFileSystem,
      { github },
    );
    expect(preview.exitCode, preview.error).toBe(0);
    expect(submitted).toHaveLength(0);
    expect(preview.output).toContain("Title: Harden auth token validation");
    expect(preview.output).toContain("Base: main");
    expect(preview.output).toContain("Draft: true");
    expect(preview.output).toContain("Closes #77");
    expect(preview.output).toContain("## Risk Assessment");
    expect(preview.output).toContain("`high`");
    expect(preview.output).toContain("## SDD Workflow Stages");

    // 2. Live open creates PR, second call updates it
    const created = await runCommand(["pr", "--open", "--base=main"], cwd, nodeFileSystem, {
      github,
    });
    expect(created.exitCode, created.error).toBe(0);
    expect(created.output).toContain(
      "GitHub PR created: https://github.com/MultiLeaf/aiw/pull/101",
    );
    expect(submitted[0]?.base).toBe("main");
    expect(submitted[0]?.body).toContain("Closes #77");

    const updated = await runCommand(["pr", "--open"], cwd, nodeFileSystem, { github });
    expect(updated.exitCode, updated.error).toBe(0);
    expect(updated.output).toContain(
      "GitHub PR updated: https://github.com/MultiLeaf/aiw/pull/101",
    );
  });
});
