import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeFileSystem } from "../../../src/core/files.js";
import { parseOrchestrationPlan } from "../../../src/orchestration/engine.js";
import { runCommand } from "../../../src/workflow.js";

function setupRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "aiw-flow-005-"));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "flow-005-demo" }));
  return cwd;
}

describe("FLOW-005 aiw next, batch --skip, and orchestrate --from-plan", () => {
  it("guides the exact next command across not-installed, batch-skipped feature, bugfix, and light lane", async () => {
    const cwd = setupRepo();

    // 1. Not installed
    const notInstalled = await runCommand(["next", "--json"], cwd, nodeFileSystem);
    expect(notInstalled.exitCode).toBe(0);
    expect(JSON.parse(notInstalled.output ?? "{}")).toMatchObject({
      state: "not-installed",
      command: "aiw install",
    });

    // 2. Installed, no active workflow
    expect(
      (await runCommand(["install", "--target", "antigravity"], cwd, nodeFileSystem)).exitCode,
    ).toBe(0);
    const noWorkflow = await runCommand(["next"], cwd, nodeFileSystem);
    expect(noWorkflow.exitCode).toBe(0);
    expect(noWorkflow.output).toContain("Next command: aiw task start");

    // 3. Batch-skip rejects required stages & missing --skip-reason without creating workflow
    const badRequired = await runCommand(
      ["workflow", "start", "--skip=specification", "--skip-reason=too fast"],
      cwd,
      nodeFileSystem,
    );
    expect(badRequired.exitCode).toBe(1);
    expect(badRequired.error).toContain("required and cannot be skipped");
    expect(existsSync(join(cwd, ".aiw/workflow.yml"))).toBe(false);

    const missingReason = await runCommand(
      ["workflow", "start", "--skip=brainstorming"],
      cwd,
      nodeFileSystem,
    );
    expect(missingReason.exitCode).toBe(1);
    expect(missingReason.error).toContain("--skip-reason");

    // 4. Batch-skip optional stages even in reverse order -> jumps straight to specification
    const started = await runCommand(
      [
        "workflow",
        "start",
        "--id=00000000-0000-4000-8000-000000000501",
        "--skip=product-requirements,brainstorming",
        "--skip-reason=Ticket already specifies problem and goals",
      ],
      cwd,
      nodeFileSystem,
    );
    expect(started.exitCode).toBe(0);
    expect(started.output).toContain(
      "Skipped optional stage(s): brainstorming, product-requirements.",
    );

    const nextSpec = await runCommand(["next", "--json"], cwd, nodeFileSystem);
    expect(JSON.parse(nextSpec.output ?? "{}")).toMatchObject({
      state: "artifact-missing",
      stage: "specification",
      command: 'aiw spec --title="<feature>"',
    });

    // Create spec -> aiw next transitions to ready-for-gate
    const specRes = await runCommand(["spec", "--title=Auth refresh"], cwd, nodeFileSystem);
    expect(specRes.exitCode).toBe(0);
    const specPath = specRes.output?.replace("Specification artifact created: ", "").trim() ?? "";
    const nextGate = await runCommand(["next", "--json"], cwd, nodeFileSystem);
    expect(JSON.parse(nextGate.output ?? "{}")).toMatchObject({
      state: "ready-for-gate",
      stage: "specification",
      command: "aiw gate specification",
    });

    // Pass gate -> aiw next transitions to awaiting-human-approval
    writeFileSync(
      specPath,
      "# Auth refresh\n\n## Context\nRefresh tokens.\n\n## Requirements\n\n### REQ-001: Rotate tokens\n\n- **Description:** Rotate tokens safely.\n- **Acceptance criteria:**\n  - Given an active session\n  - When refresh runs\n  - Then a new token is issued\n\n## Non-functional Requirements\n- Fast\n\n## Constraints\n- Zero downtime\n\n## Open Questions\n- None\n",
    );
    expect((await runCommand(["gate", "specification"], cwd, nodeFileSystem)).exitCode).toBe(0);
    const nextApprove = await runCommand(["next", "--json"], cwd, nodeFileSystem);
    expect(JSON.parse(nextApprove.output ?? "{}")).toMatchObject({
      state: "awaiting-human-approval",
      stage: "specification",
      command: "aiw approve specification",
    });

    // Abandon and test light lane next guidance
    expect(
      (await runCommand(["workflow", "abandon", "--reason=switch to light"], cwd, nodeFileSystem))
        .exitCode,
    ).toBe(0);
    const lightRejectSkip = await runCommand(
      [
        "task",
        "start",
        "--ticket=FIX-1",
        "--lane=light",
        "--lane-reason=small tweak",
        "--skip=brainstorming",
        "--skip-reason=n/a",
      ],
      cwd,
      nodeFileSystem,
    );
    expect(lightRejectSkip.exitCode).toBe(1);
    expect(lightRejectSkip.error).toContain("cannot be combined with --lane=light");

    expect(
      (
        await runCommand(
          ["task", "start", "--ticket=FIX-2", "--lane=light", "--lane-reason=tiny copy tweak"],
          cwd,
          nodeFileSystem,
        )
      ).exitCode,
    ).toBe(0);
    expect(
      JSON.parse((await runCommand(["next", "--json"], cwd, nodeFileSystem)).output ?? "{}"),
    ).toMatchObject({
      state: "light-evidence-needed",
      lane: "light",
    });

    expect(
      (
        await runCommand(
          ["task", "evidence", "--validation=npm test -> exit 0"],
          cwd,
          nodeFileSystem,
        )
      ).exitCode,
    ).toBe(0);
    expect(
      JSON.parse((await runCommand(["next", "--json"], cwd, nodeFileSystem)).output ?? "{}"),
    ).toMatchObject({
      state: "ready-to-complete",
      command: "aiw workflow complete",
    });
  });

  it("generates a validated schema-1 orchestration plan from an implementation plan via --from-plan", async () => {
    const cwd = setupRepo();
    expect(
      (await runCommand(["install", "--target", "antigravity"], cwd, nodeFileSystem)).exitCode,
    ).toBe(0);

    const planPath = join(cwd, "custom-plan.md");
    writeFileSync(
      planPath,
      [
        "# Feature Implementation Plan",
        "",
        "## Tasks",
        "",
        "- [ ] TASK-001: Implement token parser",
        "  - Requirement: REQ-001",
        "  - Code: src/token.ts",
        "  - Tests: src/token.test.ts",
        "  - Validation: npm test → exit 0",
        "",
        "- [ ] TASK-002: Wire token parser into CLI",
        "  - Requirement: REQ-002",
        "  - Depends on: TASK-001",
        "  - Code: src/cli.ts",
        "  - Validation: npm run check → exit 0",
        "",
        "## Validation Commands",
        "- npm run check",
        "",
      ].join("\n"),
    );

    // Preview to stdout (default agent inferred from manifest active target: antigravity)
    const preview = await runCommand(
      ["orchestrate", "--from-plan", "--source=custom-plan.md", "--id=auth-rollout"],
      cwd,
      nodeFileSystem,
    );
    expect(preview.exitCode).toBe(0);
    const parsedPreview = parseOrchestrationPlan(preview.output ?? "");
    expect(parsedPreview.id).toBe("auth-rollout");
    expect(parsedPreview.tasks).toHaveLength(2);
    expect(parsedPreview.tasks[0]).toMatchObject({
      id: "TASK-001",
      agent: "antigravity",
      dependsOn: [],
    });
    expect(parsedPreview.tasks[1]).toMatchObject({
      id: "TASK-002",
      agent: "antigravity",
      dependsOn: ["TASK-001"],
    });

    // Write to disk and verify `aiw orchestrate --plan=orchestration.yml` accepts it cleanly
    const written = await runCommand(
      [
        "orchestrate",
        "--from-plan",
        "--source=custom-plan.md",
        "--out=orchestration.yml",
        "--agent=claude",
        "--id=auth-rollout",
      ],
      cwd,
      nodeFileSystem,
    );
    expect(written.exitCode).toBe(0);
    expect(readFileSync(join(cwd, "orchestration.yml"), "utf8")).toContain("agent: claude");

    // Refuses overwrite without --force
    const blocked = await runCommand(
      ["orchestrate", "--from-plan", "--source=custom-plan.md", "--out=orchestration.yml"],
      cwd,
      nodeFileSystem,
    );
    expect(blocked.exitCode).toBe(1);
    expect(blocked.error).toContain("--force");

    // Previewing the generated orchestration.yml through the standard orchestrate command works
    const orchPreview = await runCommand(
      ["orchestrate", "--plan=orchestration.yml"],
      cwd,
      nodeFileSystem,
    );
    expect(orchPreview.exitCode).toBe(0);
    expect(orchPreview.output).toContain("TASK-001");
    expect(orchPreview.output).toContain("TASK-002");
  });
});
