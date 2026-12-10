import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { renderResourceContentForTarget } from "../adapters/adapter.js";
import type { FileSystem } from "../core/types.js";
import type { DecisionProvider } from "../models/decision.js";
import {
  DEFAULT_ADAPTIVE_SCOPE_CONFIG,
  deriveModuleKey,
  evaluateAdaptiveScope,
  evaluateDeterministicScope,
  loadAdaptiveScopeConfig,
  parseAdaptiveScopeConfig,
} from "./adaptive-scope.js";
import {
  acceptScopeEscalation,
  createApprovalLedger,
  detectStageListDrift,
  effectiveLane,
  keepCurrentScope,
  parseApprovalLedger,
  parseWorkflowSession,
  processStages,
  recordPendingScopeEscalation,
  serializeApprovalLedger,
  serializeWorkflowSession,
  type WorkflowSession,
} from "./human-approval.js";

function memoryFs(files: Record<string, string>): FileSystem {
  return {
    exists: (path): boolean => path in files,
    read: (path): string => {
      if (!(path in files)) throw new Error(`missing: ${path}`);
      return files[path];
    },
    write: (path, content): void => {
      files[path] = content;
    },
    mkdir: (): void => {},
  };
}

describe("adaptive scope configuration & module derivation", () => {
  it("parses defaults and validates custom thresholds from settings.yml", () => {
    const defaults = loadAdaptiveScopeConfig(memoryFs({}), "/repo/.aiw");
    expect(defaults).toEqual(DEFAULT_ADAPTIVE_SCOPE_CONFIG);

    const custom = loadAdaptiveScopeConfig(
      memoryFs({
        "/repo/.aiw/settings.yml": [
          "schema: 1",
          "adaptive:",
          "  maxGreenFiles: 3",
          "  minRedFiles: 6",
          "  maxGreenModules: 1",
          "  minRedModules: 4",
          "  useDecisionModel: false",
          "",
        ].join("\n"),
      }),
      "/repo/.aiw",
    );
    expect(custom.maxGreenFiles).toBe(3);
    expect(custom.minRedFiles).toBe(6);
    expect(custom.minRedModules).toBe(4);
    expect(custom.useDecisionModel).toBe(false);

    expect(() => parseAdaptiveScopeConfig({ maxGreenFiles: 5, minRedFiles: 5 })).toThrow(
      /minRedFiles/,
    );
    expect(() => parseAdaptiveScopeConfig({ maxGreenModules: 3, minRedModules: 2 })).toThrow(
      /minRedModules/,
    );
    expect(() => parseAdaptiveScopeConfig({ maxGreenFiles: 0 })).toThrow(/maxGreenFiles/);
  });

  it("derives stable logical modules across src, packages, tests, and root files", () => {
    expect(deriveModuleKey("src/sdd/adaptive-scope.ts")).toBe("src/sdd");
    expect(deriveModuleKey("packages/api/src/routes/users.ts")).toBe("packages/api");
    expect(deriveModuleKey("tests/integration/cli/scope.integration.test.ts")).toBe(
      "tests/integration",
    );
    expect(deriveModuleKey("package.json")).toBe("<root>");
  });
});

describe("hybrid adaptive scope evaluation", () => {
  it("resolves clearly green and clearly red scopes deterministically with 0 LLM calls", async () => {
    let decisionCalls = 0;
    const provider: DecisionProvider = {
      available: async (): Promise<boolean> => true,
      decide: async () => {
        decisionCalls += 1;
        return { model: "fast-local", answers: {} };
      },
    };

    const green = await evaluateAdaptiveScope(
      {
        phase: "pre-edit",
        title: "Refine date formatting helper",
        files: ["src/core/format.ts", "src/core/format.test.ts"],
        hasCoveringTest: () => true,
      },
      { decisionProvider: provider },
    );
    expect(green.zone).toBe("green");
    expect(green.action).toBe("stay");
    expect(green.evaluator).toBe("deterministic");
    expect(green.suggestedStages).toEqual([]);
    expect(decisionCalls).toBe(0);

    const redBySecurity = await evaluateAdaptiveScope(
      {
        phase: "post-edit",
        title: "Adjust session token check",
        files: ["src/auth/session.ts", "src/auth/session.test.ts"],
        hasCoveringTest: () => true,
      },
      { decisionProvider: provider, now: "2026-12-07T12:00:00Z" },
    );
    expect(redBySecurity.zone).toBe("red");
    expect(redBySecurity.action).toBe("propose_escalation");
    expect(redBySecurity.evaluator).toBe("deterministic");
    expect(redBySecurity.reviewDepth).toBe("adversarial");
    expect(redBySecurity.suggestedStages).toContain("review");
    expect(redBySecurity.suggestedStages).toContain("traceability");
    expect(redBySecurity.pendingEscalation?.proposedAt).toBe("2026-12-07T12:00:00Z");
    expect(decisionCalls).toBe(0);

    const redByFootprint = evaluateDeterministicScope({
      phase: "pre-edit",
      files: ["src/a/one.ts", "src/b/two.ts", "src/c/three.ts", "src/c/four.ts", "src/c/five.ts"],
      hasCoveringTest: () => true,
    });
    expect(redByFootprint.zone).toBe("red");
    expect(redByFootprint.suggestedStages).toContain("plan");
    expect(redByFootprint.suggestedStages).toContain("technical-design");
    expect(redByFootprint.requiresPlanRevision).toBe(true);

    const redByTestFailures = evaluateDeterministicScope({
      phase: "post-edit",
      files: ["src/core/calc.ts"],
      hasCoveringTest: () => true,
      testFailures: 2,
    });
    expect(redByTestFailures.zone).toBe("red");
    expect(redByTestFailures.reasons.join(" ")).toContain("Repeated test/verification failures");
  });

  it("cascades gray-zone cases: decisionProvider -> scope-assessor (modelTier: fast) -> human fallback", async () => {
    const grayInput = {
      phase: "pre-edit" as const,
      title: "Consolidate reporting helpers",
      files: ["src/ui/report-a.ts", "src/ui/report-b.ts", "src/observability/summary.ts"],
      hasCoveringTest: (): boolean => true,
    };

    // 1. Decision model says stay
    const stayProvider: DecisionProvider = {
      available: async (): Promise<boolean> => true,
      decide: async () => ({
        model: "qwen2.5:3b",
        answers: {
          scope_action: { type: "choice", choice: "stay" },
          needs_design: { type: "choice", choice: "no" },
        },
        usage: { promptTokens: 320, completionTokens: 24, totalTokens: 344, label: "measured" },
      }),
    };
    const stayed = await evaluateAdaptiveScope(grayInput, {
      decisionProvider: stayProvider,
      now: "2026-12-07T12:10:00Z",
    });
    expect(stayed.zone).toBe("gray");
    expect(stayed.action).toBe("stay");
    expect(stayed.evaluator).toBe("decision-model");
    expect(stayed.decisionUsage?.totalTokens).toBe(344);

    // 2. Decision model says escalate + needs_design
    const escalateProvider: DecisionProvider = {
      available: async (): Promise<boolean> => true,
      decide: async () => ({
        model: "qwen2.5:3b",
        answers: {
          scope_action: { type: "choice", choice: "escalate" },
          needs_design: { type: "choice", choice: "yes" },
        },
      }),
    };
    const escalated = await evaluateAdaptiveScope(grayInput, {
      decisionProvider: escalateProvider,
      now: "2026-12-07T12:11:00Z",
    });
    expect(escalated.action).toBe("propose_escalation");
    expect(escalated.evaluator).toBe("decision-model");
    expect(escalated.suggestedStages).toContain("technical-design");
    expect(escalated.suggestedStages).toContain("plan");
    expect(escalated.pendingEscalation?.evaluator).toBe("decision-model");

    // 3. Offline decision provider degrades to `scope-assessor` (`modelTier: fast`) subagent directive
    const offlineProvider: DecisionProvider = {
      available: async (): Promise<boolean> => false,
      decide: async (): Promise<never> => {
        throw new Error("should not be called");
      },
    };
    const delegated = await evaluateAdaptiveScope(grayInput, {
      decisionProvider: offlineProvider,
      harnessSupportsFastSubagent: true,
    });
    expect(delegated.action).toBe("delegate_fast_assessor");
    expect(delegated.evaluator).toBe("fast-subagent");
    expect(delegated.fastAssessor?.agentId).toBe("scope-assessor");
    expect(delegated.fastAssessor?.modelTier).toBe("fast");
    expect(delegated.fastAssessor?.prompt).toContain("src/ui/report-a.ts");

    // 4. No decision provider AND no subagent support degrades to direct human fallback with evidence
    const humanFallback = await evaluateAdaptiveScope(grayInput, {
      harnessSupportsFastSubagent: false,
      now: "2026-12-07T12:12:00Z",
    });
    expect(humanFallback.action).toBe("propose_escalation");
    expect(humanFallback.evaluator).toBe("human-fallback");
    expect(humanFallback.pendingEscalation?.reasons.length).toBeGreaterThan(0);
  });

  it("persists adaptive ledger state, supports accept/keep human decisions, and prevents repeat loops", async () => {
    const session: WorkflowSession = {
      schema: 1,
      workflowId: "wf-adaptive-1",
      status: "active",
      startedAt: "2026-12-07T12:00:00Z",
      updatedAt: "2026-12-07T12:00:00Z",
      lane: "adaptive",
      laneReason: "adaptive: evidence-driven workflow",
    };
    expect(effectiveLane(session)).toBe("adaptive");
    expect(parseWorkflowSession(serializeWorkflowSession(session))).toEqual(session);
    expect(
      effectiveLane({
        ...session,
        laneEscalatedAt: "2026-12-07T12:05:00Z",
        laneEscalationReason: "Full audit requested",
      }),
    ).toBe("full");

    let ledger = createApprovalLedger("wf-adaptive-1", {
      lane: "adaptive",
      laneReason: "adaptive: evidence-driven workflow",
      activeStages: ["implementation", "verification"],
    });
    expect(processStages(ledger)).toEqual(["implementation", "verification"]);
    expect(detectStageListDrift(ledger)).toEqual([]);

    const redEval = await evaluateAdaptiveScope(
      {
        phase: "pre-edit",
        files: ["src/a/one.ts", "src/b/two.ts", "src/c/three.ts", "src/c/four.ts", "src/c/five.ts"],
        hasCoveringTest: () => true,
        currentActiveStages: ledger.activeStages,
      },
      { now: "2026-12-07T12:01:00Z" },
    );
    expect(redEval.pendingEscalation).toBeDefined();

    // Human chooses "keep current plan without escalating"
    ledger = recordPendingScopeEscalation(ledger, redEval.pendingEscalation!);
    const roundTrippedPending = parseApprovalLedger(serializeApprovalLedger(ledger));
    expect(roundTrippedPending.pendingEscalation?.zone).toBe("red");

    const keptLedger = keepCurrentScope(roundTrippedPending, {
      updatedAt: "2026-12-07T12:02:00Z",
      reason: "Mechanical rename across 5 files; keep lightweight plan",
    });
    expect(keptLedger.pendingEscalation).toBeUndefined();
    expect(keptLedger.acknowledgedScope?.files).toHaveLength(5);
    expect(keptLedger.scopeRevisions?.[0]?.action).toBe("kept");
    expect(parseApprovalLedger(serializeApprovalLedger(keptLedger))).toEqual(keptLedger);

    // Re-evaluating the exact same files respects acknowledgedScope (no repeat loop)
    const recheckSame = evaluateDeterministicScope({
      phase: "post-edit",
      files: ["src/a/one.ts", "src/b/two.ts", "src/c/three.ts", "src/c/four.ts", "src/c/five.ts"],
      hasCoveringTest: () => true,
      acknowledgedScope: keptLedger.acknowledgedScope,
    });
    expect(recheckSame.zone).toBe("green");
    expect(recheckSame.action).toBe("stay");
    expect(recheckSame.acknowledgedBaselineHeld).toBe(true);

    // Adding a NEW security-sensitive file breaks the acknowledged baseline and re-triggers
    const recheckNewRisk = evaluateDeterministicScope({
      phase: "post-edit",
      files: [
        "src/a/one.ts",
        "src/b/two.ts",
        "src/c/three.ts",
        "src/c/four.ts",
        "src/c/five.ts",
        "src/auth/token.ts",
      ],
      hasCoveringTest: () => true,
      acknowledgedScope: keptLedger.acknowledgedScope,
    });
    expect(recheckNewRisk.zone).toBe("red");
    expect(recheckNewRisk.action).toBe("propose_escalation");
    expect(recheckNewRisk.riskCategories).toContain("security");

    // Human chooses "accept escalation"
    const acceptedLedger = acceptScopeEscalation(roundTrippedPending, {
      updatedAt: "2026-12-07T12:03:00Z",
      reason: "Approve expanded plan and review",
    });
    expect(acceptedLedger.pendingEscalation).toBeUndefined();
    expect(processStages(acceptedLedger)).toEqual([
      "technical-design",
      "plan",
      "implementation",
      "verification",
      "review",
    ]);
    expect(acceptedLedger.scopeRevisions?.[0]?.action).toBe("accepted");
    expect(parseApprovalLedger(serializeApprovalLedger(acceptedLedger))).toEqual(acceptedLedger);
  });

  it("compiles the bundled read-only scope-assessor agent to modelTier fast across targets", async () => {
    const raw = await readFile(resolve("resources/agents/scope-assessor.md"), "utf8");
    const claude = renderResourceContentForTarget("claude", "agents", "scope-assessor", raw);
    expect(claude).toContain("model: haiku");
    expect(claude).toContain("disallowedTools: Edit, Write, MultiEdit");

    const codex = renderResourceContentForTarget("codex", "agents", "scope-assessor", raw);
    expect(codex).toContain("Model Tier: fast");
    expect(codex).toContain("Access: read-only");
  });

  it("activates plan + review and requiresPlanRevision on repeated post-edit test failures even for a 1-file diff", () => {
    const res = evaluateDeterministicScope({
      phase: "post-edit",
      files: ["src/billing/format.ts"],
      hasCoveringTest: (): boolean => true,
      testFailures: 2,
      currentActiveStages: ["implementation", "verification"],
    });
    expect(res.zone).toBe("red");
    expect(res.action).toBe("propose_escalation");
    expect(res.requiresPlanRevision).toBe(true);
    expect(res.suggestedStages).toContain("plan");
    expect(res.suggestedStages).toContain("review");
    expect(res.reviewDepth).toBe("standard");
  });
});
