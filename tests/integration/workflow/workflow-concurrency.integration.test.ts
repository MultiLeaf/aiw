import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { nodeFileSystem } from "../../../src/core/files.js";
import { planCheckpointPrune } from "../../../src/sdd/workflow-lifecycle.js";
import { detectWorkflowScope } from "../../../src/sdd/workflow-scope.js";

function initGitRepo(cwd: string): void {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd });
  execFileSync("git", ["commit", "--allow-empty", "-qm", "initial"], { cwd });
}

describe("concurrent multi-workflow state keyed by Git branch and worktree", () => {
  it("runs independent concurrent workflows across Git branches and lists all via aiw workflow list", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-wf-branches-"));
    try {
      initGitRepo(cwd);
      await run(["install", "--target=codex"], cwd);

      execFileSync("git", ["checkout", "-qb", "feat/alpha"], { cwd });
      const startAlpha = await run(
        ["task", "start", "--ticket=TEAM-101", "--title=Alpha feature"],
        cwd,
      );
      expect(startAlpha.exitCode).toBe(0);
      expect(existsSync(join(cwd, ".aiw/workflows/feat--alpha/workflow.yml"))).toBe(true);
      expect(existsSync(join(cwd, ".aiw/workflows/feat--alpha/approvals.yml"))).toBe(true);
      expect(existsSync(join(cwd, ".aiw/workflow.yml"))).toBe(false);

      const skipAlpha = await run(
        ["skip", "brainstorming", "--reason=alpha ticket has clear scope"],
        cwd,
      );
      expect(skipAlpha.exitCode).toBe(0);

      execFileSync("git", ["checkout", "-qb", "feat/beta"], { cwd });
      const startBeta = await run(
        ["task", "start", "--ticket=TEAM-202", "--title=Beta feature"],
        cwd,
      );
      expect(startBeta.exitCode).toBe(0);
      expect(existsSync(join(cwd, ".aiw/workflows/feat--beta/workflow.yml"))).toBe(true);

      const listJson = await run(["workflow", "list", "--json"], cwd);
      expect(listJson.exitCode).toBe(0);
      const parsed = JSON.parse(listJson.output ?? "{}") as {
        workflows: {
          branch?: string;
          scopeKey: string;
          ticket?: string;
          current: boolean;
          status: string;
        }[];
      };
      expect(parsed.workflows).toHaveLength(2);
      const alphaEntry = parsed.workflows.find((w) => w.scopeKey === "feat--alpha");
      const betaEntry = parsed.workflows.find((w) => w.scopeKey === "feat--beta");
      expect(alphaEntry).toMatchObject({
        branch: "feat/alpha",
        ticket: "TEAM-101",
        current: false,
        status: "active",
      });
      expect(betaEntry).toMatchObject({
        branch: "feat/beta",
        ticket: "TEAM-202",
        current: true,
        status: "active",
      });

      const listText = await run(["workflow", "list"], cwd);
      expect(listText.exitCode).toBe(0);
      expect(listText.output).toContain("* [feat/beta]");
      expect(listText.output).toContain("  [feat/alpha]");

      const betaStatus = await run(["workflow", "status"], cwd);
      expect(betaStatus.output).toContain("- brainstorming: not-started");

      execFileSync("git", ["checkout", "-q", "feat/alpha"], { cwd });
      const alphaStatus = await run(["workflow", "status"], cwd);
      expect(alphaStatus.output).toContain("- brainstorming: skipped");
      const alphaNext = JSON.parse((await run(["next", "--json"], cwd)).output ?? "{}") as {
        stage?: string;
      };
      expect(alphaNext.stage).toBe("product-requirements");

      const duplicateOnSameBranch = await run(["workflow", "start"], cwd);
      expect(duplicateOnSameBranch.exitCode).toBe(1);
      expect(duplicateOnSameBranch.error).toContain("workflow_still_active");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("detects linked Git worktrees (orchestrate --isolate layout) and isolates their workflow state", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-wf-wt-main-"));
    const wtRoot = await mkdtemp(join(tmpdir(), "aiw-wf-wt-linked-"));
    const wtPath = join(wtRoot, "task-001");
    try {
      initGitRepo(cwd);
      await writeFile(join(cwd, "README.md"), "# repo\n");
      execFileSync("git", ["add", "README.md"], { cwd });
      execFileSync("git", ["commit", "-qm", "add readme"], { cwd });
      await run(["install", "--target=codex"], cwd);
      await run(["workflow", "start"], cwd);

      execFileSync("git", ["worktree", "add", "-q", "-b", "aiw/plan1/TASK-001", wtPath, "HEAD"], {
        cwd,
      });

      const scope = detectWorkflowScope(wtPath);
      expect(scope).toEqual({
        branch: "aiw/plan1/TASK-001",
        scopeKey: "aiw--plan1--TASK-001",
        isWorktree: true,
        source: "git-branch",
      });

      await run(["install", "--target=codex"], wtPath);
      const wtStart = await run(
        ["task", "start", "--lane=light", "--lane-reason=isolated task", "--ticket=TASK-1"],
        wtPath,
      );
      expect(wtStart.exitCode).toBe(0);
      expect(existsSync(join(wtPath, ".aiw/workflows/aiw--plan1--TASK-001/workflow.yml"))).toBe(
        true,
      );
      expect(existsSync(join(cwd, ".aiw/workflows/main/workflow.yml"))).toBe(true);
    } finally {
      try {
        execFileSync("git", ["worktree", "remove", "--force", wtPath], { cwd, stdio: "ignore" });
      } catch {
        // Ignore cleanup errors if already removed.
      }
      await rm(cwd, { recursive: true, force: true });
      await rm(wtRoot, { recursive: true, force: true });
    }
  });

  it("allocates unique LOCAL-### tickets and protects active checkpoints across all branches", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-wf-prune-"));
    try {
      initGitRepo(cwd);
      await run(["install", "--target=codex"], cwd);

      execFileSync("git", ["checkout", "-qb", "feat/one"], { cwd });
      const oneStart = await run(["task", "start", "--lane=light", "--lane-reason=small one"], cwd);
      expect(oneStart.exitCode).toBe(0);
      expect(oneStart.output).toContain("LOCAL-001");
      await run(["task", "evidence", "--validation=vitest passed"], cwd);

      const oneSession = await readFile(join(cwd, ".aiw/workflows/feat--one/workflow.yml"), "utf8");
      const oneId = /^workflowId:\s*(\S+)/m.exec(oneSession)?.[1];
      expect(oneId).toBeTruthy();

      execFileSync("git", ["checkout", "-qb", "feat/two"], { cwd });
      const twoStart = await run(["task", "start", "--lane=light", "--lane-reason=small two"], cwd);
      expect(twoStart.exitCode).toBe(0);
      expect(twoStart.output).toContain("LOCAL-002");

      await mkdir(join(cwd, ".aiw/checkpoints"), { recursive: true });
      await writeFile(
        join(cwd, ".aiw/checkpoints/task-light-00000000-0000-0000-0000-000000000000.yml"),
        "schema: 1\n",
      );
      const plan = planCheckpointPrune(nodeFileSystem, join(cwd, ".aiw"), { keep: 0 });
      expect(plan.protectedEntries).toContain(`task-light-${oneId}.yml`);
      expect(plan.prunedGroups.map((g) => g.workflowId)).toContain(
        "00000000-0000-0000-0000-000000000000",
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
