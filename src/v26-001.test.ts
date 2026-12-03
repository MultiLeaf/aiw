import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "./cli.js";
import { nodeFileSystem } from "./files.js";
import { planCheckpointPrune } from "./workflow-lifecycle.js";
import { branchToScopeKey, detectWorkflowScope } from "./workflow-scope.js";

function initGitRepo(cwd: string): void {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd });
  execFileSync("git", ["commit", "--allow-empty", "-qm", "initial"], { cwd });
}

describe("V26-001 concurrent multi-workflow state keyed by Git branch / worktree", () => {
  it("sanitizes branch names into safe scope keys and detects non-Git vs Git scopes", async () => {
    expect(branchToScopeKey("feat/auth/oauth")).toBe("feat--auth--oauth");
    expect(branchToScopeKey("aiw/plan-1/TASK-001")).toBe("aiw--plan-1--TASK-001");
    expect(branchToScopeKey("../escape/branch")).not.toContain("..");
    expect(branchToScopeKey("...")).toMatch(/^scope-[0-9a-f]{12}$/);

    const nonGit = await mkdtemp(join(tmpdir(), "aiw-v26-001-nogit-"));
    try {
      expect(detectWorkflowScope(nonGit)).toBeUndefined();
    } finally {
      await rm(nonGit, { recursive: true, force: true });
    }
  });

  it("runs independent concurrent workflows across Git branches and lists all via aiw workflow list", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v26-001-branches-"));
    try {
      initGitRepo(cwd);
      await run(["install", "--target=codex"], cwd);

      // Start workflow on feat/alpha
      execFileSync("git", ["checkout", "-qb", "feat/alpha"], { cwd });
      const startAlpha = await run(
        ["task", "start", "--ticket=TEAM-101", "--title=Alpha feature"],
        cwd,
      );
      expect(startAlpha.exitCode).toBe(0);
      expect(existsSync(join(cwd, ".aiw/workflows/feat--alpha/workflow.yml"))).toBe(true);
      expect(existsSync(join(cwd, ".aiw/workflows/feat--alpha/approvals.yml"))).toBe(true);
      expect(existsSync(join(cwd, ".aiw/workflow.yml"))).toBe(false);

      // Advance brainstorming skip on feat/alpha
      const skipAlpha = await run(
        ["skip", "brainstorming", "--reason=alpha ticket has clear scope"],
        cwd,
      );
      expect(skipAlpha.exitCode).toBe(0);

      // Switch to feat/beta and start a second concurrent workflow without collision!
      execFileSync("git", ["checkout", "-qb", "feat/beta"], { cwd });
      const startBeta = await run(
        ["task", "start", "--ticket=TEAM-202", "--title=Beta feature"],
        cwd,
      );
      expect(startBeta.exitCode).toBe(0);
      expect(existsSync(join(cwd, ".aiw/workflows/feat--beta/workflow.yml"))).toBe(true);

      // `aiw workflow list --json` returns both concurrent workflows with current marker on feat/beta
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

      // Human-readable `aiw workflow list` marks current branch with `* `
      const listText = await run(["workflow", "list"], cwd);
      expect(listText.exitCode).toBe(0);
      expect(listText.output).toContain("* [feat/beta]");
      expect(listText.output).toContain("  [feat/alpha]");

      // feat/beta ledger still has brainstorming not-started
      const betaStatus = await run(["workflow", "status"], cwd);
      expect(betaStatus.output).toContain("- brainstorming: not-started");

      // Switch back to feat/alpha -> restores TEAM-101 with brainstorming already skipped!
      execFileSync("git", ["checkout", "-q", "feat/alpha"], { cwd });
      const alphaStatus = await run(["workflow", "status"], cwd);
      expect(alphaStatus.output).toContain("- brainstorming: skipped");
      const alphaNext = JSON.parse((await run(["next", "--json"], cwd)).output ?? "{}") as {
        stage?: string;
      };
      expect(alphaNext.stage).toBe("product-requirements");

      // Starting another workflow on the SAME branch still blocks with workflow_still_active
      const duplicateOnSameBranch = await run(["workflow", "start"], cwd);
      expect(duplicateOnSameBranch.exitCode).toBe(1);
      expect(duplicateOnSameBranch.error).toContain("workflow_still_active");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("detects linked Git worktrees (orchestrate --isolate layout) and isolates their workflow state", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v26-001-wt-main-"));
    const wtRoot = await mkdtemp(join(tmpdir(), "aiw-v26-001-wt-linked-"));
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

      // Main checkout's workflow on `main` is completely unaffected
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
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v26-001-prune-"));
    try {
      initGitRepo(cwd);
      await run(["install", "--target=codex"], cwd);

      // Branch A gets LOCAL-001
      execFileSync("git", ["checkout", "-qb", "feat/one"], { cwd });
      const oneStart = await run(["task", "start", "--lane=light", "--lane-reason=small one"], cwd);
      expect(oneStart.exitCode).toBe(0);
      expect(oneStart.output).toContain("LOCAL-001");
      await run(["task", "evidence", "--validation=vitest passed"], cwd);

      const oneSession = await readFile(join(cwd, ".aiw/workflows/feat--one/workflow.yml"), "utf8");
      const oneId = /^workflowId:\s*(\S+)/m.exec(oneSession)?.[1];
      expect(oneId).toBeTruthy();

      // Branch B gets LOCAL-002 (never duplicates LOCAL-001!)
      execFileSync("git", ["checkout", "-qb", "feat/two"], { cwd });
      const twoStart = await run(["task", "start", "--lane=light", "--lane-reason=small two"], cwd);
      expect(twoStart.exitCode).toBe(0);
      expect(twoStart.output).toContain("LOCAL-002");

      // Even with --keep=0 from feat/two, feat/one's active checkpoint is protected!
      await mkdir(join(cwd, ".aiw/checkpoints"), { recursive: true });
      await writeFile(
        join(cwd, `.aiw/checkpoints/task-light-00000000-0000-0000-0000-000000000000.yml`),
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
