import { describe, expect, it } from "vitest";
import type { AgentOrchestrator, OrchestrationTask } from "./engine.js";
import {
  buildCleanReviewerPrompt,
  executeTaskWithReviewLoop,
  parseAdversarialReviewVerdict,
  resolveRoleModelTier,
  selectDistinctReviewerAgent,
} from "./review-loop.js";

const BASE_TASK: OrchestrationTask = {
  id: "TASK-001",
  agent: "claude",
  role: "typescript-engineer",
  prompt: "Implement REQ-001 token refresh validation.",
  dependsOn: [],
};

describe("bounded adversarial review loop and circuit breakers", () => {
  it("routes roles to proportional model tiers and selects a distinct reviewer agent", () => {
    expect(resolveRoleModelTier("research-explorer")).toBe("fast");
    expect(resolveRoleModelTier("scope-assessor")).toBe("fast");
    expect(resolveRoleModelTier("typescript-engineer")).toBe("balanced");
    expect(resolveRoleModelTier("quality-reviewer")).toBe("reasoning");
    expect(resolveRoleModelTier("security-reviewer")).toBe("reasoning");

    expect(selectDistinctReviewerAgent("claude")).toBe("codex");
    expect(selectDistinctReviewerAgent("codex")).toBe("claude");
    expect(selectDistinctReviewerAgent("claude", "gemini")).toBe("gemini");
  });

  it("treats warning/nit findings as PASS and only blocks on blocker severity", () => {
    const advisoryOnly = parseAdversarialReviewVerdict(
      JSON.stringify({
        verdict: "BLOCK",
        summary: "Minor nits only",
        findings: [
          { file: "src/a.ts", line: 10, severity: "warning", message: "Consider renaming helper" },
          { file: "src/a.ts", line: 22, severity: "nit", message: "Tighten comment" },
        ],
      }),
    );
    expect(advisoryOnly.verdict).toBe("PASS");
    expect(advisoryOnly.findings).toHaveLength(2);

    const withBlocker = parseAdversarialReviewVerdict(
      '```json\n{"verdict":"BLOCK","findings":[{"file":"src/auth.ts","line":44,"specCriterion":"REQ-001","severity":"blocker","message":"Missing signature verification"}]}\n```',
    );
    expect(withBlocker.verdict).toBe("BLOCK");
    expect(withBlocker.findings[0].specCriterion).toBe("REQ-001");
  });

  it("short-circuits mechanical gate failures before spending reviewer tokens and strips implementer chat from clean reviewer context", async () => {
    const calls: OrchestrationTask[] = [];
    let gateAttempts = 0;

    const orchestrator: AgentOrchestrator = {
      async run(task) {
        calls.push(task);
        if (task.id.includes("-review-")) {
          return {
            success: true,
            detail: JSON.stringify({ verdict: "PASS", findings: [] }),
          };
        }
        return {
          success: true,
          detail: "IMPLEMENTER_PRIVATE_REASONING_DO_NOT_LEAK",
        };
      },
    };

    const outcome = await executeTaskWithReviewLoop(BASE_TASK, orchestrator, "/repo", {
      maxIterations: 2,
      specContext: "REQ-001: Verify JWT signature on every refresh.",
      collectDiff: () => "+ verifySignature(token);",
      runMechanicalGate: async () => {
        gateAttempts += 1;
        if (gateAttempts === 1) {
          return { passed: false, summary: "FAIL [vitest] token.test.ts:12 expected 401" };
        }
        return { passed: true, summary: "PASS [vitest] 10 passed" };
      },
    });

    expect(outcome.status).toBe("passed");
    expect(outcome.iterations).toBe(1);
    expect(outcome.reviewVerdict).toBe("PASS");
    // 2 implementer turns (1st failed gate, 2nd passed gate) + 1 clean reviewer turn
    expect(calls).toHaveLength(3);
    expect(calls[0].id).toBe("TASK-001");
    expect(calls[1].id).toBe("TASK-001");
    expect(calls[2].id).toBe("TASK-001-review-1");
    expect(calls[2].agent).toBe("codex");
    expect(calls[2].modelTier).toBe("reasoning");
    // Reviewer prompt MUST NOT contain implementer private reasoning
    expect(calls[2].prompt).not.toContain("IMPLEMENTER_PRIVATE_REASONING_DO_NOT_LEAK");
    expect(calls[2].prompt).toContain("REQ-001: Verify JWT signature");
    expect(calls[2].prompt).toContain("+ verifySignature(token);");
  });

  it("loops on blocker findings up to maxIterations and escalates cleanly when blockers persist", async () => {
    const implPrompts: string[] = [];
    const orchestrator: AgentOrchestrator = {
      async run(task) {
        if (task.id.includes("-review-")) {
          return {
            success: true,
            detail: JSON.stringify({
              verdict: "BLOCK",
              findings: [
                {
                  file: "src/auth/token.ts",
                  line: 51,
                  specCriterion: "REQ-001",
                  severity: "blocker",
                  message: "Replay window not bounded",
                },
              ],
            }),
          };
        }
        implPrompts.push(task.prompt);
        return { success: true, detail: "Updated token.ts" };
      },
    };

    const outcome = await executeTaskWithReviewLoop(BASE_TASK, orchestrator, "/repo", {
      maxIterations: 2,
      collectDiff: () => "+ checkWindow();",
    });

    expect(outcome.status).toBe("blocked");
    expect(outcome.iterations).toBe(2);
    expect(outcome.reviewVerdict).toBe("BLOCK");
    expect(outcome.blockerCount).toBe(1);
    expect(outcome.circuitBreaker).toBe("review_iterations_exhausted");
    expect(outcome.escalatedToHuman).toBe(true);
    expect(outcome.escalationCommand).toContain("aiw approve");
    expect(implPrompts).toHaveLength(2);
    expect(implPrompts[1]).toContain("Replay window not bounded");
  });

  it("trips repetitive_failure_loop circuit breaker after 3 identical mechanical gate failures without calling reviewer", async () => {
    let reviewerCalls = 0;
    const orchestrator: AgentOrchestrator = {
      async run(task) {
        if (task.id.includes("-review-")) reviewerCalls += 1;
        return { success: true, detail: "Edited src/a.ts" };
      },
    };

    const outcome = await executeTaskWithReviewLoop(BASE_TASK, orchestrator, "/repo", {
      maxIterations: 2,
      maxRepeatedFailures: 3,
      runMechanicalGate: async () => ({
        passed: false,
        summary: "FAIL [tsc] src/a.ts:10 TS2345 type mismatch",
      }),
    });

    expect(outcome.status).toBe("failed");
    expect(outcome.circuitBreaker).toBe("repetitive_failure_loop");
    expect(outcome.reviewVerdict).toBe("SKIPPED");
    expect(reviewerCalls).toBe(0);
  });

  it("trips token_budget_exceeded and time_budget_exceeded circuit breakers cleanly", async () => {
    const orchestrator: AgentOrchestrator = {
      async run() {
        return { success: true, detail: "x".repeat(400) };
      },
    };

    const tokenTripped = await executeTaskWithReviewLoop(BASE_TASK, orchestrator, "/repo", {
      maxIterations: 2,
      maxTokensPerTask: 50,
      collectDiff: () => "+ change",
    });
    expect(tokenTripped.status).toBe("failed");
    expect(tokenTripped.circuitBreaker).toBe("token_budget_exceeded");

    const slowOrchestrator: AgentOrchestrator = {
      async run() {
        await new Promise((r) => setTimeout(r, 25));
        return { success: true, detail: "ok" };
      },
    };
    const timeTripped = await executeTaskWithReviewLoop(BASE_TASK, slowOrchestrator, "/repo", {
      maxIterations: 2,
      maxDurationMsPerTask: 10,
      collectDiff: () => "+ change",
    });
    expect(timeTripped.status).toBe("failed");
    expect(timeTripped.circuitBreaker).toBe("time_budget_exceeded");
  });

  it("builds a clean reviewer prompt containing strict JSON contract", () => {
    const prompt = buildCleanReviewerPrompt({
      taskId: "TASK-009",
      specContext: "REQ-009",
      diff: "+ export const x = 1;",
      gateSummary: "PASS [vitest]",
      iteration: 1,
    });
    expect(prompt).toContain("NO implementer chat context");
    expect(prompt).toContain('"verdict":"PASS"|"BLOCK"');
  });
});
