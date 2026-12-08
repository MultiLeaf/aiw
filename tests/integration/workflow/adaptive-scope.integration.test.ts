import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeFileSystem } from "../../../src/core/files.js";
import type { DecisionProvider } from "../../../src/models/decision.js";
import { buildDashboardModel, renderDashboard, startDashboard } from "../../../src/ui/dashboard.js";
import { runCommand } from "../../../src/workflow.js";

function createGitProject(): string {
  const cwd = mkdtempSync(join(tmpdir(), "aiw-adaptive-scope-"));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd });
  writeFileSync(join(cwd, "README.md"), "# Adaptive Demo\n");
  mkdirSync(join(cwd, "src/core"), { recursive: true });
  writeFileSync(join(cwd, "src/core/format.ts"), "export const fmt = (s: string) => s.trim();\n");
  writeFileSync(
    join(cwd, "src/core/format.test.ts"),
    "import { fmt } from './format'; fmt('x');\n",
  );
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });
  return cwd;
}

describe("adaptive scope CLI, workflow lifecycle, and dashboard integration", () => {
  it("runs adaptive lane end-to-end: --auto -> scope check -> gray cascade -> keep (no loop) -> new risk -> accept", async () => {
    const cwd = createGitProject();
    try {
      expect(
        (await runCommand(["install", "--target=claude", "--non-interactive"], cwd, nodeFileSystem))
          .exitCode,
      ).toBe(0);

      // 1. Clean repo + normal feature title with --auto selects adaptive lane
      const started = await runCommand(
        ["task", "start", "--auto", "--ticket=ADAPT-1", "--title=Add CSV export helper"],
        cwd,
        nodeFileSystem,
      );
      expect(started.exitCode, started.error).toBe(0);
      expect(started.output).toContain("(adaptive lane)");
      expect(started.output).toContain("Auto-lane decision: adaptive");

      // 2. Green pre-edit check: <=2 files in 1 module -> stay (0 LLM calls)
      const green = await runCommand(
        ["scope", "check", "--files=src/core/format.ts,src/core/format.test.ts", "--json"],
        cwd,
        nodeFileSystem,
      );
      expect(green.exitCode, green.error).toBe(0);
      const greenJson = JSON.parse(green.output!) as {
        zone: string;
        action: string;
        evaluator: string;
        recorded: boolean;
      };
      expect(greenJson.zone).toBe("green");
      expect(greenJson.action).toBe("stay");
      expect(greenJson.evaluator).toBe("deterministic");
      expect(greenJson.recorded).toBe(false);

      // 3. Gray-zone pre-edit check: 3 files across 2 modules
      // 3a. With no decision provider -> delegates to `scope-assessor` (`modelTier: fast`)
      const grayDelegate = await runCommand(
        ["scope", "check", "--files=src/core/format.ts,src/core/csv.ts,src/ui/export.ts", "--json"],
        cwd,
        nodeFileSystem,
      );
      expect(grayDelegate.exitCode).toBe(0);
      const grayDelegateJson = JSON.parse(grayDelegate.output!) as {
        zone: string;
        action: string;
        evaluator: string;
        fastAssessor?: { agentId: string; modelTier: string };
      };
      expect(grayDelegateJson.zone).toBe("gray");
      expect(grayDelegateJson.action).toBe("delegate_fast_assessor");
      expect(grayDelegateJson.fastAssessor?.agentId).toBe("scope-assessor");
      expect(grayDelegateJson.fastAssessor?.modelTier).toBe("fast");

      // 3b. With decisionProvider saying stay -> stays cleanly
      const stayDecision: DecisionProvider = {
        available: async (): Promise<boolean> => true,
        decide: async () => ({
          model: "qwen2.5:3b",
          answers: {
            scope_action: { type: "choice", choice: "stay" },
            needs_design: { type: "choice", choice: "no" },
          },
        }),
      };
      const grayStay = await runCommand(
        ["scope", "check", "--files=src/core/format.ts,src/core/csv.ts,src/ui/export.ts", "--json"],
        cwd,
        nodeFileSystem,
        { decisionProvider: stayDecision },
      );
      expect(grayStay.exitCode).toBe(0);
      expect(JSON.parse(grayStay.output!).action).toBe("stay");
      expect(JSON.parse(grayStay.output!).evaluator).toBe("decision-model");

      // 4. Red pre-edit check: 5 files across 3 modules -> records pendingEscalation
      const redCheck = await runCommand(
        [
          "scope",
          "check",
          "--files=src/a/1.ts,src/b/2.ts,src/c/3.ts,src/c/4.ts,src/c/5.ts",
          "--json",
        ],
        cwd,
        nodeFileSystem,
      );
      expect(redCheck.exitCode).toBe(0);
      const redJson = JSON.parse(redCheck.output!) as {
        zone: string;
        action: string;
        recorded: boolean;
        suggestedStages: string[];
      };
      expect(redJson.zone).toBe("red");
      expect(redJson.action).toBe("propose_escalation");
      expect(redJson.recorded).toBe(true);
      expect(redJson.suggestedStages).toContain("plan");

      // `aiw next` surfaces `scope-escalation-pending` and `aiw gate` blocks until decided
      const nextPending = await runCommand(["next", "--json"], cwd, nodeFileSystem);
      expect(nextPending.exitCode).toBe(0);
      expect(JSON.parse(nextPending.output!).state).toBe("scope-escalation-pending");

      const blockedGate = await runCommand(["gate", "implementation"], cwd, nodeFileSystem);
      expect(blockedGate.exitCode).toBe(1);
      expect(blockedGate.error).toContain("lane_escalation_required");

      // 5. Human chooses `scope keep` -> records acknowledgedScope; same check no longer re-triggers
      const kept = await runCommand(
        ["scope", "keep", "--reason=Mechanical refactor across 5 internal files", "--json"],
        cwd,
        nodeFileSystem,
      );
      expect(kept.exitCode, kept.error).toBe(0);
      expect(JSON.parse(kept.output!).action).toBe("kept");

      const recheckSame = await runCommand(
        [
          "scope",
          "check",
          "--files=src/a/1.ts,src/b/2.ts,src/c/3.ts,src/c/4.ts,src/c/5.ts",
          "--json",
        ],
        cwd,
        nodeFileSystem,
      );
      expect(recheckSame.exitCode).toBe(0);
      expect(JSON.parse(recheckSame.output!).acknowledgedBaselineHeld).toBe(true);
      expect(JSON.parse(recheckSame.output!).action).toBe("stay");

      // 6. New security-sensitive file appears in git diff -> re-triggers escalation with adversarial review
      mkdirSync(join(cwd, "src/auth"), { recursive: true });
      writeFileSync(join(cwd, "src/auth/token.ts"), "export const verifyToken = () => true;\n");
      const postRed = await runCommand(["scope", "check", "--json"], cwd, nodeFileSystem);
      expect(postRed.exitCode).toBe(0);
      const postRedJson = JSON.parse(postRed.output!) as {
        phase: string;
        zone: string;
        reviewDepth: string;
        suggestedStages: string[];
        recorded: boolean;
      };
      expect(postRedJson.phase).toBe("post-edit");
      expect(postRedJson.zone).toBe("red");
      expect(postRedJson.reviewDepth).toBe("adversarial");
      expect(postRedJson.suggestedStages).toContain("review");
      expect(postRedJson.suggestedStages).toContain("traceability");
      expect(postRedJson.recorded).toBe(true);

      // 7. Dashboard HTML renders Scope Escalation Proposed banner and accepts POST /workflow/scope-accept
      const model = buildDashboardModel(cwd, nodeFileSystem);
      expect(model.workflow?.pendingEscalation?.zone).toBe("red");
      const html = renderDashboard(model, undefined, { csrfToken: "test-csrf" });
      expect(html).toContain("Scope Escalation Proposed");
      expect(html).toContain("/workflow/scope-accept");
      expect(html).toContain("/workflow/scope-keep");

      const server = await startDashboard(
        cwd,
        nodeFileSystem,
        (cmdArgs) => runCommand(cmdArgs, cwd, nodeFileSystem),
        0,
      );
      try {
        const homeHtml = await (await fetch(server.url)).text();
        const csrfMatch = /name="csrf" value="([a-f0-9]+)"/.exec(homeHtml);
        expect(csrfMatch?.[1]).toBeTruthy();
        const res = await fetch(`${server.url}/workflow/scope-accept`, {
          method: "POST",
          headers: {
            origin: server.url,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ csrf: csrfMatch![1] }).toString(),
          redirect: "manual",
        });
        expect(res.status).toBe(303);
        const afterModel = buildDashboardModel(cwd, nodeFileSystem);
        expect(afterModel.workflow?.pendingEscalation).toBeUndefined();
        expect(afterModel.workflow?.stages.map((s) => s.stage)).toContain("review");
        expect(afterModel.workflow?.stages.map((s) => s.stage)).toContain("traceability");
      } finally {
        await server.close();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
