import { debugLog } from "../core/debug.js";
import { loadSettings } from "../core/settings.js";
import type { FileSystem, HumanApprovalStage } from "../core/types.js";
import {
  buildAdaptiveScopeDecisionRequest,
  type DecisionProvider,
  type DecisionTokenUsage,
} from "../models/decision.js";
import type {
  AcknowledgedScope,
  AdaptiveReviewDepth,
  AdaptiveScopeEvaluator,
  AdaptiveScopePhase,
  AdaptiveScopeZone,
  PendingScopeEscalation,
} from "./approval-codec.js";
import { assessRisk, type RiskAssessment, type RiskCategoryCode } from "./risk-assess.js";

/**
 * Configurable thresholds for the hybrid adaptive scope engine (V150-001).
 * Loaded from `.aiw/settings.yml` under the optional `adaptive` section.
 */
export type AdaptiveScopeConfig = {
  /** Maximum non-test files in a single module that stay clearly green (default: 2). */
  maxGreenFiles: number;
  /** Maximum logical modules that stay clearly green (default: 1). */
  maxGreenModules: number;
  /** Minimum non-test files that deterministically trigger escalation (default: 5). */
  minRedFiles: number;
  /** Minimum logical modules that deterministically trigger escalation (default: 3). */
  minRedModules: number;
  /** Repeated test/gate failures that trigger escalation (default: 2). */
  maxTestFailuresBeforeEscalate: number;
  /** Whether any critical risk category deterministically triggers escalation (default: true). */
  escalateOnHighRisk: boolean;
  /** Whether Layer 2 may query a configured `decision` provider on gray-zone cases (default: true). */
  useDecisionModel: boolean;
};

export const DEFAULT_ADAPTIVE_SCOPE_CONFIG: AdaptiveScopeConfig = {
  maxGreenFiles: 2,
  maxGreenModules: 1,
  minRedFiles: 5,
  minRedModules: 3,
  maxTestFailuresBeforeEscalate: 2,
  escalateOnHighRisk: true,
  useDecisionModel: true,
};

export const DEFAULT_ADAPTIVE_INITIAL_STAGES: readonly HumanApprovalStage[] = [
  "implementation",
  "verification",
] as const;

const CRITICAL_RISK_CATEGORIES = new Set<RiskCategoryCode>([
  "data_irreversible",
  "security",
  "consumed_contract",
  "concurrency",
  "delivery_environment",
]);

const DESIGN_RISK_CATEGORIES = new Set<RiskCategoryCode>([
  "data_irreversible",
  "consumed_contract",
  "concurrency",
]);

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:test|spec|node-test)\.[a-z0-9]+$/i;

const CLEAR_SMALL_TITLE_PATTERN =
  /\b(typo|docs?|readme|comment|formatting|format|lint|copyedit|changelog|rename)\b/i;

export type AdaptiveScopeInput = {
  phase: AdaptiveScopePhase;
  title?: string;
  description?: string;
  /** Planned files (pre-edit) or actual changed git paths (post-edit). */
  files: string[];
  /** Optional compact diff summary (`git diff --stat` or brief notes) for gray-zone evaluation. */
  diffSummary?: string;
  /** Optional pre-computed risk assessment; computed from `files` when omitted. */
  riskAssessment?: RiskAssessment;
  /** Optional covering-test predicate used when computing `riskAssessment`. */
  hasCoveringTest?: (path: string) => boolean;
  /** Stages already active in the workflow ledger (filtered from newly suggested stages). */
  currentActiveStages?: readonly HumanApprovalStage[];
  /** Previously human-acknowledged scope baseline (prevents repeat re-escalation loops). */
  acknowledgedScope?: AcknowledgedScope;
  /** Number of consecutive verification/test failures observed in this task. */
  testFailures?: number;
  /** Downstream monorepo workspace packages that depend on the changed files (from repo-map blast radius). */
  crossPackageDependents?: string[];
};

export type AdaptiveScopeAction = "stay" | "propose_escalation" | "delegate_fast_assessor";

export type FastAssessorDirective = {
  agentId: "scope-assessor";
  modelTier: "fast";
  prompt: string;
  fallbackAction: "ask_human";
};

export type AdaptiveScopeEvaluation = {
  phase: AdaptiveScopePhase;
  zone: AdaptiveScopeZone;
  action: AdaptiveScopeAction;
  evaluator: AdaptiveScopeEvaluator;
  files: string[];
  nonTestFiles: string[];
  modules: string[];
  riskTier: "passive" | "medium" | "high";
  riskCategories: string[];
  reasons: string[];
  suggestedStages: HumanApprovalStage[];
  reviewDepth: AdaptiveReviewDepth;
  requiresPlanRevision: boolean;
  acknowledgedBaselineHeld: boolean;
  /** Populated when `action === "delegate_fast_assessor"` (gray zone with no local decision model). */
  fastAssessor?: FastAssessorDirective;
  /** Populated when Layer 2 `decisionProvider` ran and reported usage. */
  decisionUsage?: DecisionTokenUsage;
  /** Ready-to-persist pending escalation payload when `action === "propose_escalation"`. */
  pendingEscalation?: PendingScopeEscalation;
};

export type EvaluateAdaptiveScopeOptions = {
  config?: Partial<AdaptiveScopeConfig>;
  decisionProvider?: DecisionProvider;
  /** Whether the host harness supports delegating to the `scope-assessor` (`modelTier: fast`) role. */
  harnessSupportsFastSubagent?: boolean;
  /** Override timestamp for deterministic testing. */
  now?: string;
};

function parsePositiveInt(raw: unknown, field: string, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1)
    throw new Error(`adaptive.${field} must be a positive integer`);
  return raw;
}

function parseBool(raw: unknown, field: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== "boolean") throw new Error(`adaptive.${field} must be a boolean`);
  return raw;
}

export function parseAdaptiveScopeConfig(raw: unknown): AdaptiveScopeConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("adaptive must be a YAML mapping");
  const record = raw as Record<string, unknown>;
  const config: AdaptiveScopeConfig = {
    maxGreenFiles: parsePositiveInt(
      record.maxGreenFiles,
      "maxGreenFiles",
      DEFAULT_ADAPTIVE_SCOPE_CONFIG.maxGreenFiles,
    ),
    maxGreenModules: parsePositiveInt(
      record.maxGreenModules,
      "maxGreenModules",
      DEFAULT_ADAPTIVE_SCOPE_CONFIG.maxGreenModules,
    ),
    minRedFiles: parsePositiveInt(
      record.minRedFiles,
      "minRedFiles",
      DEFAULT_ADAPTIVE_SCOPE_CONFIG.minRedFiles,
    ),
    minRedModules: parsePositiveInt(
      record.minRedModules,
      "minRedModules",
      DEFAULT_ADAPTIVE_SCOPE_CONFIG.minRedModules,
    ),
    maxTestFailuresBeforeEscalate: parsePositiveInt(
      record.maxTestFailuresBeforeEscalate,
      "maxTestFailuresBeforeEscalate",
      DEFAULT_ADAPTIVE_SCOPE_CONFIG.maxTestFailuresBeforeEscalate,
    ),
    escalateOnHighRisk: parseBool(
      record.escalateOnHighRisk,
      "escalateOnHighRisk",
      DEFAULT_ADAPTIVE_SCOPE_CONFIG.escalateOnHighRisk,
    ),
    useDecisionModel: parseBool(
      record.useDecisionModel,
      "useDecisionModel",
      DEFAULT_ADAPTIVE_SCOPE_CONFIG.useDecisionModel,
    ),
  };
  if (config.minRedFiles <= config.maxGreenFiles)
    throw new Error("adaptive.minRedFiles must be greater than adaptive.maxGreenFiles");
  if (config.minRedModules <= config.maxGreenModules)
    throw new Error("adaptive.minRedModules must be greater than adaptive.maxGreenModules");
  return config;
}

export function loadAdaptiveScopeConfig(fs: FileSystem, aiwPath: string): AdaptiveScopeConfig {
  const settings = loadSettings(fs, aiwPath);
  if (settings !== undefined && "adaptive" in settings && settings.adaptive !== undefined)
    return parseAdaptiveScopeConfig(settings.adaptive);
  return { ...DEFAULT_ADAPTIVE_SCOPE_CONFIG };
}

/**
 * Derive a stable logical module key from a repository-relative path.
 * Examples: `src/sdd/risk-assess.ts` -> `src/sdd`, `packages/api/src/a.ts` -> `packages/api`,
 * `package.json` -> `<root>`.
 */
export function deriveModuleKey(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 1) return "<root>";
  if (
    (segments[0] === "src" ||
      segments[0] === "lib" ||
      segments[0] === "app" ||
      segments[0] === "packages" ||
      segments[0] === "apps" ||
      segments[0] === "tests") &&
    segments.length >= 3
  ) {
    return `${segments[0]}/${segments[1]}`;
  }
  return segments[0];
}

const AIW_MANAGED_PATH_PATTERN =
  /^(?:\.aiw|\.agents|\.claude|\.cursor|\.gemini)\/|^\.context\/adrs\/INDEX\.md$/;

function normalizeFiles(files: readonly string[]): string[] {
  return [
    ...new Set(
      files
        .map((file) => file.trim().replaceAll("\\", "/").replace(/^\.\//, ""))
        .filter((file) => file.length > 0 && !AIW_MANAGED_PATH_PATTERN.test(file)),
    ),
  ].sort();
}

function computeSuggestedStages(params: {
  phase: AdaptiveScopePhase;
  nonTestFilesCount: number;
  modulesCount: number;
  riskTier: "passive" | "medium" | "high";
  criticalCategories: string[];
  needsDesign: boolean;
  repeatedTestFailures?: boolean;
  currentActiveStages: readonly HumanApprovalStage[];
}): {
  suggestedStages: HumanApprovalStage[];
  reviewDepth: AdaptiveReviewDepth;
  requiresPlanRevision: boolean;
} {
  const {
    phase,
    nonTestFilesCount,
    modulesCount,
    riskTier,
    criticalCategories,
    needsDesign,
    repeatedTestFailures,
  } = params;
  const active = new Set<HumanApprovalStage>(params.currentActiveStages);
  const candidates = new Set<HumanApprovalStage>();
  let reviewDepth: AdaptiveReviewDepth = "none";
  let requiresPlanRevision = false;

  const hasCritical = criticalCategories.length > 0;
  const hasDesignTrigger =
    needsDesign ||
    criticalCategories.some((code) => DESIGN_RISK_CATEGORIES.has(code as RiskCategoryCode)) ||
    modulesCount >= 3;

  if (phase === "intake") {
    candidates.add("specification");
    candidates.add("plan");
    if (hasDesignTrigger) candidates.add("technical-design");
    reviewDepth = hasCritical ? "adversarial" : "standard";
  } else if (phase === "pre-edit") {
    candidates.add("plan");
    candidates.add("verification");
    candidates.add("review");
    requiresPlanRevision = true;
    if (hasDesignTrigger) candidates.add("technical-design");
    if (hasCritical) {
      candidates.add("traceability");
      reviewDepth = "adversarial";
    } else {
      reviewDepth = "standard";
    }
  } else {
    // post-edit
    candidates.add("verification");
    if (hasCritical || riskTier === "high") {
      candidates.add("review");
      candidates.add("traceability");
      reviewDepth = "adversarial";
      if (nonTestFilesCount >= 5 || modulesCount >= 3) requiresPlanRevision = true;
    } else if (
      riskTier === "medium" ||
      nonTestFilesCount >= 3 ||
      modulesCount >= 2 ||
      repeatedTestFailures
    ) {
      candidates.add("review");
      reviewDepth = "standard";
      if (nonTestFilesCount >= 5 || modulesCount >= 3 || repeatedTestFailures) {
        if (repeatedTestFailures) candidates.add("plan");
        requiresPlanRevision = true;
      }
    }
    if (repeatedTestFailures) {
      candidates.add("plan");
      requiresPlanRevision = true;
    }
  }

  const ordered: HumanApprovalStage[] = [
    "specification",
    "technical-design",
    "plan",
    "implementation",
    "verification",
    "review",
    "traceability",
  ];
  const suggestedStages = ordered.filter((stage) => candidates.has(stage) && !active.has(stage));
  return { suggestedStages, reviewDepth, requiresPlanRevision };
}

function buildCompactEvidenceSummary(
  input: AdaptiveScopeInput,
  files: string[],
  modules: string[],
  risk: RiskAssessment,
  reasons: string[],
): string {
  const lines = [
    `phase: ${input.phase}`,
    ...(input.title ? [`title: ${input.title}`] : []),
    ...(input.description ? [`description: ${input.description.slice(0, 400)}`] : []),
    `files (${files.length}): ${files.slice(0, 20).join(", ") || "none"}`,
    `modules (${modules.length}): ${modules.join(", ") || "none"}`,
    `risk_tier: ${risk.tier}`,
    `risk_categories: ${risk.reasons.map((r) => r.code).join(", ") || "none"}`,
    `deterministic_signals: ${reasons.join("; ") || "gray-zone"}`,
    ...(input.diffSummary ? [`diff_summary:\n${input.diffSummary.slice(0, 1200)}`] : []),
  ];
  return lines.join("\n");
}

function buildFastAssessorPrompt(compactEvidence: string): string {
  return [
    "You are the read-only `scope-assessor` (modelTier: fast).",
    "Inspect ONLY the cited evidence below and decide whether this task should STAY on its current lightweight plan or PROPOSE ESCALATION to the human.",
    'Return compact JSON: {"action":"stay"|"propose_escalation","needsDesign":boolean,"reasons":["..."]}.',
    "",
    compactEvidence,
  ].join("\n");
}

/**
 * Layer 1 (deterministic, 0 tokens): classifies scope into `green`, `gray`, or `red`
 * while respecting any previously human-acknowledged scope baseline.
 */
export function evaluateDeterministicScope(
  input: AdaptiveScopeInput,
  configOverrides: Partial<AdaptiveScopeConfig> = {},
): AdaptiveScopeEvaluation {
  const config: AdaptiveScopeConfig = { ...DEFAULT_ADAPTIVE_SCOPE_CONFIG, ...configOverrides };
  const files = normalizeFiles(input.files);
  const nonTestFiles = files.filter((file) => !TEST_FILE_PATTERN.test(file));
  const modules = [...new Set(nonTestFiles.map(deriveModuleKey))].sort();
  const risk =
    input.riskAssessment ??
    assessRisk(
      files.map((path) => ({ path })),
      input.hasCoveringTest ? { hasCoveringTest: input.hasCoveringTest } : {},
    );
  const allRiskCategories = [...new Set(risk.reasons.map((reason) => reason.code))].sort();
  const criticalCategories = allRiskCategories.filter((code) =>
    CRITICAL_RISK_CATEGORIES.has(code as RiskCategoryCode),
  );
  const testFailures = input.testFailures ?? 0;
  const activeStages = input.currentActiveStages ?? DEFAULT_ADAPTIVE_INITIAL_STAGES;

  // Check human-acknowledged baseline to avoid repetitive re-escalation loops.
  if (input.acknowledgedScope) {
    const ackFiles = new Set(input.acknowledgedScope.files);
    const ackModules = new Set(input.acknowledgedScope.modules);
    const ackCategories = new Set(input.acknowledgedScope.riskCategories);
    const newFiles = files.filter((file) => !ackFiles.has(file));
    const newModules = modules.filter((mod) => !ackModules.has(mod));
    const newCritical = criticalCategories.filter((code) => !ackCategories.has(code));
    const failureEscalation = testFailures >= config.maxTestFailuresBeforeEscalate;
    const materialGrowth =
      newCritical.length > 0 || newFiles.length >= 2 || newModules.length >= 1 || failureEscalation;
    if (!materialGrowth) {
      return {
        phase: input.phase,
        zone: "green",
        action: "stay",
        evaluator: "deterministic",
        files,
        nonTestFiles,
        modules,
        riskTier: risk.tier,
        riskCategories: allRiskCategories,
        reasons: ["Scope remains within the human-acknowledged baseline."],
        suggestedStages: [],
        reviewDepth: "none",
        requiresPlanRevision: false,
        acknowledgedBaselineHeld: true,
      };
    }
  }

  // Evaluate deterministic Red triggers (clear escalation, 0 LLM tokens).
  const dependentPkgs = [...new Set((input.crossPackageDependents ?? []).filter(Boolean))].sort();
  const effectiveModules = [...new Set([...modules, ...dependentPkgs])].sort();
  const redReasons: string[] = [];
  if (config.escalateOnHighRisk && criticalCategories.length > 0) {
    redReasons.push(`High-risk category detected: ${criticalCategories.join(", ")}`);
  }
  if (nonTestFiles.length >= config.minRedFiles) {
    redReasons.push(
      `Changed/planned source files (${nonTestFiles.length}) reached red threshold (>= ${config.minRedFiles})`,
    );
  }
  if (modules.length >= config.minRedModules) {
    redReasons.push(
      `Cross-module footprint (${modules.length} modules: ${modules.join(", ")}) reached red threshold (>= ${config.minRedModules})`,
    );
  } else if (dependentPkgs.length > 0 && effectiveModules.length >= config.minRedModules) {
    redReasons.push(
      `Cross-package blast radius affects ${effectiveModules.length} package(s) (downstream: ${dependentPkgs.join(", ")})`,
    );
  }
  if (testFailures >= config.maxTestFailuresBeforeEscalate) {
    redReasons.push(
      `Repeated test/verification failures (${testFailures} >= ${config.maxTestFailuresBeforeEscalate}) indicate hidden complexity`,
    );
  }

  if (redReasons.length > 0) {
    const { suggestedStages, reviewDepth, requiresPlanRevision } = computeSuggestedStages({
      phase: input.phase,
      nonTestFilesCount: nonTestFiles.length,
      modulesCount: effectiveModules.length,
      riskTier: risk.tier,
      criticalCategories,
      needsDesign: false,
      repeatedTestFailures: testFailures >= config.maxTestFailuresBeforeEscalate,
      currentActiveStages: activeStages,
    });
    return {
      phase: input.phase,
      zone: "red",
      action: "propose_escalation",
      evaluator: "deterministic",
      files,
      nonTestFiles,
      modules,
      riskTier: risk.tier,
      riskCategories: allRiskCategories,
      reasons: redReasons,
      suggestedStages,
      reviewDepth,
      requiresPlanRevision,
      acknowledgedBaselineHeld: false,
    };
  }

  // Intake with no files yet: only green when title is clearly small/doc/typo; otherwise gray.
  if (input.phase === "intake" && files.length === 0) {
    const clearlySmall = Boolean(input.title && CLEAR_SMALL_TITLE_PATTERN.test(input.title));
    if (clearlySmall) {
      return {
        phase: input.phase,
        zone: "green",
        action: "stay",
        evaluator: "deterministic",
        files,
        nonTestFiles,
        modules,
        riskTier: "passive",
        riskCategories: [],
        reasons: ["Intake title indicates a localized docs/chore/formatting change."],
        suggestedStages: [],
        reviewDepth: "none",
        requiresPlanRevision: false,
        acknowledgedBaselineHeld: false,
      };
    }
    const { suggestedStages, reviewDepth, requiresPlanRevision } = computeSuggestedStages({
      phase: "intake",
      nonTestFilesCount: 0,
      modulesCount: 0,
      riskTier: "medium",
      criticalCategories: [],
      needsDesign: false,
      currentActiveStages: activeStages,
    });
    return {
      phase: input.phase,
      zone: "gray",
      action: "propose_escalation",
      evaluator: "deterministic",
      files,
      nonTestFiles,
      modules,
      riskTier: "medium",
      riskCategories: [],
      reasons: ["Intake request has no explored files yet and is not clearly trivial."],
      suggestedStages,
      reviewDepth,
      requiresPlanRevision,
      acknowledgedBaselineHeld: false,
    };
  }

  // Evaluate deterministic Green triggers (clear stay, 0 LLM tokens).
  const withinGreenFiles = nonTestFiles.length <= config.maxGreenFiles;
  const withinGreenModules = effectiveModules.length <= config.maxGreenModules;
  const noUntestedHigh = risk.tier !== "high";
  if (withinGreenFiles && withinGreenModules && noUntestedHigh) {
    return {
      phase: input.phase,
      zone: "green",
      action: "stay",
      evaluator: "deterministic",
      files,
      nonTestFiles,
      modules,
      riskTier: risk.tier,
      riskCategories: allRiskCategories,
      reasons: [
        `Localized scope (${nonTestFiles.length} source file(s), ${modules.length} module(s), risk: ${risk.tier}).`,
      ],
      suggestedStages: [],
      reviewDepth: "none",
      requiresPlanRevision: false,
      acknowledgedBaselineHeld: false,
    };
  }

  // Otherwise: Gray zone (3-4 files, 2 modules, cross-package blast radius, or untested_regression without critical risk).
  const grayReasons: string[] = [];
  if (!withinGreenFiles) {
    grayReasons.push(
      `Source file count (${nonTestFiles.length}) is in the gray zone (${config.maxGreenFiles + 1}-${config.minRedFiles - 1})`,
    );
  }
  if (!withinGreenModules) {
    grayReasons.push(
      dependentPkgs.length > 0
        ? `Cross-package blast radius affects downstream package(s): ${dependentPkgs.join(", ")}`
        : `Module count (${modules.length}: ${modules.join(", ")}) is in the gray zone (${config.maxGreenModules + 1}-${config.minRedModules - 1})`,
    );
  }
  if (risk.tier === "high" && criticalCategories.length === 0) {
    grayReasons.push("Changed source files lack detected covering tests (untested_regression)");
  }
  const { suggestedStages, reviewDepth, requiresPlanRevision } = computeSuggestedStages({
    phase: input.phase,
    nonTestFilesCount: nonTestFiles.length,
    modulesCount: modules.length,
    riskTier: risk.tier,
    criticalCategories,
    needsDesign: false,
    currentActiveStages: activeStages,
  });
  return {
    phase: input.phase,
    zone: "gray",
    action: "propose_escalation",
    evaluator: "deterministic",
    files,
    nonTestFiles,
    modules,
    riskTier: risk.tier,
    riskCategories: allRiskCategories,
    reasons: grayReasons,
    suggestedStages,
    reviewDepth,
    requiresPlanRevision,
    acknowledgedBaselineHeld: false,
  };
}

/**
 * Full hybrid adaptive scope evaluation (V150-001):
 * - Layer 1: deterministic classification (`green` / `red` return immediately with 0 LLM tokens).
 * - Layer 2 (only on `gray` zone): cascade `decisionProvider` -> `scope-assessor` (`modelTier: fast`)
 *   subagent directive -> direct human fallback with deterministic evidence.
 */
export async function evaluateAdaptiveScope(
  input: AdaptiveScopeInput,
  options: EvaluateAdaptiveScopeOptions = {},
): Promise<AdaptiveScopeEvaluation> {
  const config: AdaptiveScopeConfig = { ...DEFAULT_ADAPTIVE_SCOPE_CONFIG, ...options.config };
  const base = evaluateDeterministicScope(input, config);
  const now = options.now ?? new Date().toISOString();

  const attachPending = (evaluation: AdaptiveScopeEvaluation): AdaptiveScopeEvaluation => {
    if (evaluation.action !== "propose_escalation" || evaluation.zone === "green")
      return evaluation;
    return {
      ...evaluation,
      pendingEscalation: {
        proposedAt: now,
        phase: evaluation.phase,
        zone: evaluation.zone,
        evaluator: evaluation.evaluator,
        files: evaluation.files,
        modules: evaluation.modules,
        riskTier: evaluation.riskTier,
        riskCategories: evaluation.riskCategories,
        reasons: evaluation.reasons,
        suggestedStages: evaluation.suggestedStages,
        reviewDepth: evaluation.reviewDepth,
        requiresPlanRevision: evaluation.requiresPlanRevision,
      },
    };
  };

  if (base.zone === "green" || base.zone === "red") {
    return attachPending(base);
  }

  // Gray zone — Layer 2 cascade.
  const risk =
    input.riskAssessment ??
    assessRisk(
      base.files.map((path) => ({ path })),
      input.hasCoveringTest ? { hasCoveringTest: input.hasCoveringTest } : {},
    );
  const compactEvidence = buildCompactEvidenceSummary(
    input,
    base.files,
    base.modules,
    risk,
    base.reasons,
  );

  // Step 2a: configured decision model (Ollama / OpenAI-compatible).
  if (config.useDecisionModel && options.decisionProvider) {
    try {
      if (await options.decisionProvider.available()) {
        const response = await options.decisionProvider.decide(
          buildAdaptiveScopeDecisionRequest(compactEvidence),
        );
        const scopeChoice = response.answers.scope_action?.choice;
        const designChoice = response.answers.needs_design?.choice;
        if (scopeChoice === "stay") {
          return {
            ...base,
            action: "stay",
            evaluator: "decision-model",
            reasons: [
              ...base.reasons,
              `Decision model (${response.model}) assessed gray-zone scope as cohesive/low-risk -> stay.`,
            ],
            suggestedStages: [],
            reviewDepth: "none",
            requiresPlanRevision: false,
            ...(response.usage ? { decisionUsage: response.usage } : {}),
          };
        }
        if (scopeChoice === "escalate") {
          const needsDesign = designChoice === "yes";
          const recomputed = computeSuggestedStages({
            phase: input.phase,
            nonTestFilesCount: base.nonTestFiles.length,
            modulesCount: base.modules.length,
            riskTier: base.riskTier,
            criticalCategories: base.riskCategories.filter((code) =>
              CRITICAL_RISK_CATEGORIES.has(code as RiskCategoryCode),
            ),
            needsDesign,
            currentActiveStages: input.currentActiveStages ?? DEFAULT_ADAPTIVE_INITIAL_STAGES,
          });
          return attachPending({
            ...base,
            action: "propose_escalation",
            evaluator: "decision-model",
            reasons: [
              ...base.reasons,
              `Decision model (${response.model}) recommended escalating scope${needsDesign ? " (including technical-design)" : ""}.`,
            ],
            suggestedStages: recomputed.suggestedStages,
            reviewDepth: recomputed.reviewDepth,
            requiresPlanRevision: recomputed.requiresPlanRevision,
            ...(response.usage ? { decisionUsage: response.usage } : {}),
          });
        }
      }
    } catch (error) {
      debugLog("models", "adaptive scope decision provider unavailable; degrading cascade", error);
    }
  }

  // Step 2b: degrade to read-only `scope-assessor` (`modelTier: fast`) subagent directive.
  if (options.harnessSupportsFastSubagent !== false) {
    return {
      ...base,
      action: "delegate_fast_assessor",
      evaluator: "fast-subagent",
      fastAssessor: {
        agentId: "scope-assessor",
        modelTier: "fast",
        prompt: buildFastAssessorPrompt(compactEvidence),
        fallbackAction: "ask_human",
      },
    };
  }

  // Step 2c: direct human fallback with deterministic evidence.
  return attachPending({
    ...base,
    action: "propose_escalation",
    evaluator: "human-fallback",
    reasons: [
      ...base.reasons,
      "No fast evaluator available; asking human directly with deterministic evidence.",
    ],
  });
}
