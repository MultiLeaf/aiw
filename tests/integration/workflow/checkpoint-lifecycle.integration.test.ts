import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeFileSystem } from "../../../src/core/files.js";
import { runCommand } from "../../../src/workflow.js";

function setupRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "aiw-flow-003-"));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "flow-003-demo" }));
  return cwd;
}

describe("FLOW-003 workflow checkpoint pruning and unified summary", () => {
  it("previews and prunes old workflow checkpoints while protecting active and static checkpoints", async () => {
    const cwd = setupRepo();
    expect((await runCommand(["install", "--target", "codex"], cwd, nodeFileSystem)).exitCode).toBe(
      0,
    );
    expect(
      (
        await runCommand(
          ["workflow", "start", "--id=00000000-0000-4000-8000-000000000099"],
          cwd,
          nodeFileSystem,
        )
      ).exitCode,
    ).toBe(0);

    const cpDir = join(cwd, ".aiw/checkpoints");
    mkdirSync(cpDir, { recursive: true });

    // Static protected checkpoints
    writeFileSync(join(cpDir, "usage-sidecar.yml"), "schema: 1\nentries: []\n");
    writeFileSync(join(cpDir, "release-0.1.0.yml"), "schema: 1\n");
    writeFileSync(join(cpDir, "self-validation-doc-001.yml"), "schema: 1\n");
    writeFileSync(join(cpDir, "migration-backup.yml"), "schema: 1\n");
    writeFileSync(join(cpDir, "orchestration-plan-1.yml"), "schema: 1\n");

    // Active workflow checkpoint must NEVER be pruned
    writeFileSync(
      join(cpDir, "task-light-00000000-0000-4000-8000-000000000099.yml"),
      "schema: 1\nupdatedAt: 2026-01-01T00:00:00.000Z\n",
    );

    // Three historical closed workflows with distinct internal YAML timestamps
    writeFileSync(
      join(cpDir, "workflow-old-1-approvals.yml"),
      "schema: 1\nupdatedAt: 2026-01-01T00:00:00.000Z\n",
    );
    mkdirSync(join(cpDir, "workflow-old-1-artifacts/reports"), { recursive: true });
    writeFileSync(join(cpDir, "workflow-old-1-artifacts/reports/spec.md"), "# Old\n");
    writeFileSync(
      join(cpDir, "task-light-old-1.yml"),
      "schema: 1\nrecordedAt: 2026-01-01T00:00:00.000Z\n",
    );

    writeFileSync(
      join(cpDir, "workflow-mid-2-approvals.yml"),
      "schema: 1\nupdatedAt: 2026-06-01T00:00:00.000Z\n",
    );
    writeFileSync(
      join(cpDir, "workflow-new-3-approvals.yml"),
      "schema: 1\nupdatedAt: 2026-11-01T00:00:00.000Z\n",
    );
    writeFileSync(join(cpDir, "heartbeat-sess-1.yml"), "schema: 1\n");

    // Dry-run mutates nothing
    const dry = await runCommand(
      ["workflow", "prune", "--dry-run", "--keep=1"],
      cwd,
      nodeFileSystem,
    );
    expect(dry.exitCode).toBe(0);
    expect(dry.output).toContain("dry-run");
    expect(dry.output).toContain("Active workflow protected: 00000000-0000-4000-8000-000000000099");
    expect(dry.output).toContain("Kept historical workflow(s): 1");
    expect(dry.output).toContain("Pruned historical workflow(s): 2");
    expect(dry.output).toContain("workflow-old-1-artifacts");
    expect(dry.output).not.toContain("workflow-new-3-approvals.yml");
    expect(existsSync(join(cpDir, "workflow-old-1-artifacts/reports/spec.md"))).toBe(true);

    // Execute prune keeping 1 newest historical workflow + heartbeats
    const pruned = await runCommand(
      ["workflow", "prune", "--keep=1", "--include-heartbeats"],
      cwd,
      nodeFileSystem,
    );
    expect(pruned.exitCode).toBe(0);
    expect(pruned.output).toContain("Checkpoint prune complete:");

    // Old & mid removed, including recursive artifacts directory and heartbeat
    expect(existsSync(join(cpDir, "workflow-old-1-approvals.yml"))).toBe(false);
    expect(existsSync(join(cpDir, "workflow-old-1-artifacts"))).toBe(false);
    expect(existsSync(join(cpDir, "task-light-old-1.yml"))).toBe(false);
    expect(existsSync(join(cpDir, "workflow-mid-2-approvals.yml"))).toBe(false);
    expect(existsSync(join(cpDir, "heartbeat-sess-1.yml"))).toBe(false);

    // Newest kept + active + all static checkpoints untouched
    expect(existsSync(join(cpDir, "workflow-new-3-approvals.yml"))).toBe(true);
    expect(existsSync(join(cpDir, "task-light-00000000-0000-4000-8000-000000000099.yml"))).toBe(
      true,
    );
    expect(existsSync(join(cpDir, "usage-sidecar.yml"))).toBe(true);
    expect(existsSync(join(cpDir, "release-0.1.0.yml"))).toBe(true);
    expect(existsSync(join(cpDir, "self-validation-doc-001.yml"))).toBe(true);
    expect(existsSync(join(cpDir, "migration-backup.yml"))).toBe(true);
    expect(existsSync(join(cpDir, "orchestration-plan-1.yml"))).toBe(true);
  });

  it("renders unified workflow summary (--json and text) and process-aware next actions for bugfix", async () => {
    const cwd = setupRepo();
    expect((await runCommand(["install", "--target", "codex"], cwd, nodeFileSystem)).exitCode).toBe(
      0,
    );
    expect(
      (
        await runCommand(
          ["task", "start", "--ticket=BUG-42", "--title=Fix null session", "--process=bugfix"],
          cwd,
          nodeFileSystem,
        )
      ).exitCode,
    ).toBe(0);
    expect(
      (await runCommand(["diagnosis", "--title=Fix null session"], cwd, nodeFileSystem)).exitCode,
    ).toBe(0);

    // Enriched aiw status shows process, lane, ticket, progress, and bugfix-aware next action
    const status = await runCommand(["status"], cwd, nodeFileSystem);
    expect(status.exitCode).toBe(0);
    expect(status.output).toContain(
      "Process: bugfix · Lane: full · ticket: BUG-42 · Progress: 0/4 stages",
    );
    expect(status.output).toContain("Next action: prepare diagnosis evidence.");

    // Task status also respects bugfix process stages (not feature's brainstorming)
    const taskStatus = await runCommand(["task", "status"], cwd, nodeFileSystem);
    expect(taskStatus.exitCode).toBe(0);
    expect(taskStatus.output).toContain("Next: advance diagnosis (gate, approval).");

    // Workflow summary text view
    const summary = await runCommand(["workflow", "summary"], cwd, nodeFileSystem);
    expect(summary.exitCode).toBe(0);
    expect(summary.output).toContain("Process: bugfix · Lane: full");
    expect(summary.output).toContain("Ticket: BUG-42 — Fix null session");
    expect(summary.output).toContain("Progress: 0/4 stages resolved");
    expect(summary.output).toContain("- diagnosis: not-started · artifact: present");
    expect(summary.output).toContain("- implementation: not-started · artifact: missing");

    // Workflow summary JSON view
    const jsonSummary = await runCommand(["workflow", "summary", "--json"], cwd, nodeFileSystem);
    expect(jsonSummary.exitCode).toBe(0);
    const parsed = JSON.parse(jsonSummary.output ?? "{}") as {
      process: string;
      ticket: string;
      resolvedStages: number;
      totalStages: number;
      stages: { stage: string; artifactState: string }[];
    };
    expect(parsed.process).toBe("bugfix");
    expect(parsed.ticket).toBe("BUG-42");
    expect(parsed.resolvedStages).toBe(0);
    expect(parsed.totalStages).toBe(4);
    expect(parsed.stages[0]).toMatchObject({ stage: "diagnosis", artifactState: "present" });
    expect(parsed.stages[1]).toMatchObject({ stage: "implementation", artifactState: "missing" });
  });
});
