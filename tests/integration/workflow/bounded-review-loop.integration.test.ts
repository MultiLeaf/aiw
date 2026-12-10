import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { project } from "../../../src/fixtures/cli-test-helpers.js";
import type { AgentOrchestrator } from "../../../src/orchestration/engine.js";

const SAMPLE_PLAN = `schema: 1
id: review-loop-plan
tasks:
  - id: TASK-001
    agent: claude
    role: typescript-engineer
    prompt: "Implement REQ-001 bounded validation."
    depends_on: []
`;

describe("aiw orchestrate bounded adversarial review loop CLI integration", () => {
  it("runs implement -> mechanical gate -> clean-context review -> fix -> pass and records usage sidecar", async () => {
    const cwd = await project();
    await run(["install", "--target", "claude"], cwd);
    await writeFile(join(cwd, "orchestration.yml"), SAMPLE_PLAN);

    let reviewIteration = 0;
    const orchestrator: AgentOrchestrator = {
      async run(task) {
        if (task.id.includes("-review-")) {
          reviewIteration += 1;
          if (reviewIteration === 1) {
            return {
              success: true,
              detail: JSON.stringify({
                verdict: "BLOCK",
                findings: [
                  {
                    file: "src/validator.ts",
                    line: 14,
                    specCriterion: "REQ-001",
                    severity: "blocker",
                    message: "Missing null check",
                  },
                ],
              }),
            };
          }
          return {
            success: true,
            detail: JSON.stringify({
              verdict: "PASS",
              findings: [
                {
                  file: "src/validator.ts",
                  line: 18,
                  severity: "nit",
                  message: "Simplify comment",
                },
              ],
            }),
          };
        }
        return { success: true, detail: `implemented ${task.id}` };
      },
    };

    const res = await run(
      [
        "orchestrate",
        "--plan=orchestration.yml",
        "--execute",
        "--review-loop",
        "--max-iterations=2",
        "--gate-cmd=node -e \"console.log('ok')\"",
        "--max-tokens=50000",
      ],
      cwd,
      { orchestrator },
    );

    expect(res.exitCode).toBe(0);
    const checkpoint = await readFile(
      join(cwd, ".aiw/checkpoints/orchestration-review-loop-plan.yml"),
      "utf8",
    );
    expect(checkpoint).toContain("status: passed");
    expect(checkpoint).toContain("iterations: 2");
    expect(checkpoint).toContain("reviewVerdict: PASS");
    expect(checkpoint).toContain("reviewerAgent: codex");
    expect(checkpoint).toContain("blockerCount: 0");
    expect(existsSync(join(cwd, ".aiw/checkpoints/usage-sidecar.yml"))).toBe(true);
    const sidecar = await readFile(join(cwd, ".aiw/checkpoints/usage-sidecar.yml"), "utf8");
    expect(sidecar).toContain("orchestrate:TASK-001:implement");
    expect(sidecar).toContain("orchestrate:TASK-001:review");
  });

  it("escalates to human approval when blockers persist past --max-iterations", async () => {
    const cwd = await project();
    await run(["install", "--target", "claude"], cwd);
    await writeFile(
      join(cwd, "orchestration.yml"),
      SAMPLE_PLAN.replace("review-loop-plan", "escalate-plan"),
    );

    const orchestrator: AgentOrchestrator = {
      async run(task) {
        if (task.id.includes("-review-")) {
          return {
            success: true,
            detail: JSON.stringify({
              verdict: "BLOCK",
              findings: [
                {
                  file: "src/auth.ts",
                  line: 9,
                  severity: "blocker",
                  message: "Unvalidated redirect target",
                },
              ],
            }),
          };
        }
        return { success: true, detail: "attempted fix" };
      },
    };

    const res = await run(
      [
        "orchestrate",
        "--plan=orchestration.yml",
        "--execute",
        "--review-loop",
        "--max-iterations=2",
      ],
      cwd,
      { orchestrator },
    );

    expect(res.exitCode).toBe(1);
    expect(res.error).toContain("escalated to human review");
    expect(res.error).toContain("aiw approve review");
    const checkpoint = await readFile(
      join(cwd, ".aiw/checkpoints/orchestration-escalate-plan.yml"),
      "utf8",
    );
    expect(checkpoint).toContain("status: blocked");
    expect(checkpoint).toContain("circuitBreaker: review_iterations_exhausted");
    expect(checkpoint).toContain("escalatedToHuman: true");
  });
});
