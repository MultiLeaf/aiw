import { execFileSync } from "node:child_process";
import type { AgentOrchestrator, OrchestrationAgent, OrchestrationTask } from "./engine.js";

/**
 * Bounded Adversarial Review Loop & Subtask Circuit Breakers (V160-004).
 *
 * Executes an isolated subtask through a deterministic bounded cycle:
 *   Implementer -> Mechanical Pre-Filter (`aiw gate` / tests) ->
 *   Clean-Context Adversarial Reviewer (structured JSON) -> Fix
 *
 * Guarantees:
 * - Mechanical failures short-circuit before spending reviewer tokens.
 * - The adversarial reviewer never sees the implementer's chat history.
 * - Only `blocker` findings trigger a fix iteration; `warning`/`nit` stay advisory.
 * - Exceeding `maxIterations` halts the loop and escalates to human approval.
 * - Per-subtask token/time budgets and repetitive-failure circuit breakers abort stuck loops.
 */

export type ReviewFindingSeverity = "blocker" | "warning" | "nit";

export type AdversarialReviewFinding = {
  file: string;
  line?: number;
  specCriterion?: string;
  severity: ReviewFindingSeverity;
  message: string;
};

export type AdversarialReviewVerdict = {
  verdict: "PASS" | "BLOCK";
  summary?: string;
  findings: AdversarialReviewFinding[];
};

export type RoleModelTier = "fast" | "balanced" | "reasoning";

export type CircuitBreakerReason =
  | "token_budget_exceeded"
  | "time_budget_exceeded"
  | "repetitive_failure_loop"
  | "review_iterations_exhausted";

export type MechanicalGateRunner = (context: {
  task: OrchestrationTask;
  cwd: string;
  iteration: number;
}) => Promise<{ passed: boolean; summary: string }>;

export type DiffCollector = (context: {
  task: OrchestrationTask;
  cwd: string;
  baseCommit?: string;
}) => string;

export type SubtaskUsageEvent = {
  taskId: string;
  phase: "implement" | "review";
  role: string;
  modelTier: RoleModelTier;
  agent: OrchestrationAgent;
  estimatedTokens: number;
  durationMs: number;
};

export type ReviewLoopOptions = {
  /** Maximum implement-review iterations (clamped 1..3, default 2). */
  maxIterations?: number;
  /** Consecutive identical mechanical/implementer failure threshold (default 3). */
  maxRepeatedFailures?: number;
  /** Optional per-subtask token ceiling across implement + review turns. */
  maxTokensPerTask?: number;
  /** Optional per-subtask wall-clock ceiling in milliseconds. */
  maxDurationMsPerTask?: number;
  /** Optional explicit reviewer agent; defaults to a distinct agent from the implementer. */
  reviewerAgent?: OrchestrationAgent;
  /** Neutral reviewer role (default `quality-reviewer`). */
  reviewerRole?: string;
  /** Approved spec / requirements excerpt for clean-context review. */
  specContext?: string;
  /** Repository standards / policy excerpt for clean-context review. */
  standardsContext?: string;
  /** Mandatory mechanical pre-filter run before invoking the adversarial reviewer. */
  runMechanicalGate?: MechanicalGateRunner;
  /** Custom diff collector (defaults to `git diff` in the task cwd). */
  collectDiff?: DiffCollector;
  /** Optional usage observer hooked into `aiw usage` / sidecar accounting. */
  onUsage?: (event: SubtaskUsageEvent) => void;
};

export type ReviewLoopOutcome = {
  status: "passed" | "failed" | "blocked";
  detail: string;
  iterations: number;
  reviewVerdict: "PASS" | "BLOCK" | "SKIPPED";
  reviewerAgent?: OrchestrationAgent;
  blockerCount: number;
  findings: AdversarialReviewFinding[];
  estimatedTokens: number;
  circuitBreaker?: CircuitBreakerReason;
  escalatedToHuman?: boolean;
  escalationCommand?: string;
};

const VALID_SEVERITIES = new Set<string>(["blocker", "warning", "nit"]);
const DEFAULT_MAX_ITERATIONS = 2;
const DEFAULT_MAX_REPEATED_FAILURES = 3;
const MAX_DIFF_CHARS = 8000;

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/** Route neutral orchestration roles to proportional model tiers. */
export function resolveRoleModelTier(role?: string): RoleModelTier {
  const normalized = (role ?? "").trim().toLowerCase();
  if (
    normalized.includes("research") ||
    normalized.includes("explorer") ||
    normalized.includes("digest") ||
    normalized.includes("scope-assessor") ||
    normalized.includes("documentation")
  ) {
    return "fast";
  }
  if (
    normalized.includes("review") ||
    normalized.includes("security") ||
    normalized.includes("architect") ||
    normalized.includes("judge") ||
    normalized.includes("refuter")
  ) {
    return "reasoning";
  }
  return "balanced";
}

/** Select a distinct reviewer agent to reduce shared-model confirmation bias. */
export function selectDistinctReviewerAgent(
  implementerAgent: OrchestrationAgent,
  preferred?: OrchestrationAgent,
): OrchestrationAgent {
  if (preferred) return preferred;
  if (implementerAgent === "claude") return "codex";
  return "claude";
}

/** Normalize failure messages into a stable signature for repetitive-failure detection. */
export function normalizeFailureSignature(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\b20\d{2}-\d{2}-\d{2}t\d{2}:\d{2}[^\s]*/g, "<ts>")
    .replace(/\b\d+ms\b/g, "<ms>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function extractJsonObject(raw: string): string | undefined {
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(raw);
  if (fenced?.[1]) return fenced[1].trim();
  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return raw.slice(firstBrace, lastBrace + 1).trim();
  }
  return undefined;
}

/**
 * Parse a structured JSON adversarial review verdict.
 * Only `blocker` findings produce an effective `BLOCK` verdict; `warning`/`nit` stay advisory.
 */
export function parseAdversarialReviewVerdict(rawOutput: string): AdversarialReviewVerdict {
  const jsonText = extractJsonObject(rawOutput);
  if (!jsonText) {
    const looksPass = /\bPASS\b/i.test(rawOutput) && !/\bBLOCK(?:ER)?\b/i.test(rawOutput);
    if (looksPass) {
      return { verdict: "PASS", summary: rawOutput.trim().slice(0, 200), findings: [] };
    }
    return {
      verdict: "BLOCK",
      summary: "Adversarial reviewer did not return valid JSON findings.",
      findings: [
        {
          file: "<review-output>",
          severity: "blocker",
          message: `Unparseable reviewer response: ${rawOutput.trim().slice(0, 200) || "empty output"}`,
        },
      ],
    };
  }

  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
    const findings: AdversarialReviewFinding[] = [];
    for (const item of rawFindings) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const file = typeof rec.file === "string" && rec.file.trim() ? rec.file.trim() : "<unknown>";
      const rawSeverity =
        typeof rec.severity === "string" ? rec.severity.trim().toLowerCase() : "warning";
      const severity: ReviewFindingSeverity = VALID_SEVERITIES.has(rawSeverity)
        ? (rawSeverity as ReviewFindingSeverity)
        : "warning";
      const message =
        typeof rec.message === "string" && rec.message.trim()
          ? rec.message.trim()
          : typeof rec.reason === "string" && rec.reason.trim()
            ? rec.reason.trim()
            : "Unspecified review finding.";
      const line =
        typeof rec.line === "number" && Number.isInteger(rec.line) && rec.line > 0
          ? rec.line
          : undefined;
      const specCriterion =
        typeof rec.specCriterion === "string" && rec.specCriterion.trim()
          ? rec.specCriterion.trim()
          : typeof rec.spec_criterion === "string" && rec.spec_criterion.trim()
            ? rec.spec_criterion.trim()
            : undefined;
      findings.push({
        file,
        ...(line !== undefined ? { line } : {}),
        ...(specCriterion ? { specCriterion } : {}),
        severity,
        message,
      });
    }

    const hasBlocker = findings.some((f) => f.severity === "blocker");
    const declaredBlock =
      typeof parsed.verdict === "string" && parsed.verdict.trim().toUpperCase() === "BLOCK";
    // Only blockers block the loop; if reviewer declared BLOCK with no findings, synthesize one blocker.
    if (declaredBlock && !hasBlocker && findings.length === 0) {
      findings.push({
        file: "<diff>",
        severity: "blocker",
        message:
          typeof parsed.summary === "string" && parsed.summary.trim()
            ? parsed.summary.trim()
            : "Reviewer returned BLOCK verdict without detailed findings.",
      });
    }
    const effectiveVerdict: "PASS" | "BLOCK" = findings.some((f) => f.severity === "blocker")
      ? "BLOCK"
      : "PASS";

    return {
      verdict: effectiveVerdict,
      ...(typeof parsed.summary === "string" && parsed.summary.trim()
        ? { summary: parsed.summary.trim() }
        : {}),
      findings,
    };
  } catch {
    return {
      verdict: "BLOCK",
      summary: "Adversarial reviewer returned malformed JSON.",
      findings: [
        {
          file: "<review-output>",
          severity: "blocker",
          message: `Malformed reviewer JSON: ${rawOutput.trim().slice(0, 200)}`,
        },
      ],
    };
  }
}

/**
 * Build a clean-context adversarial review prompt containing ONLY the spec,
 * standards, git diff, and mechanical gate result — never the implementer's chat.
 */
export function buildCleanReviewerPrompt(params: {
  taskId: string;
  specContext?: string;
  standardsContext?: string;
  diff: string;
  gateSummary?: string;
  iteration: number;
}): string {
  const boundedDiff =
    params.diff.length > MAX_DIFF_CHARS
      ? `${params.diff.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated at ${MAX_DIFF_CHARS} chars]`
      : params.diff;

  return [
    `Adversarial Read-Only Review for ${params.taskId} (iteration ${params.iteration}).`,
    "You have NO implementer chat context by design. Audit ONLY the evidence below for spec violations, edge cases, regressions, and security risks.",
    params.specContext ? `\n## Approved Spec Context\n${params.specContext.trim()}` : "",
    params.standardsContext ? `\n## Project Standards\n${params.standardsContext.trim()}` : "",
    params.gateSummary ? `\n## Mechanical Pre-Filter Result\n${params.gateSummary.trim()}` : "",
    `\n## Git Diff\n${boundedDiff.trim() || "(no git diff available)"}`,
    "\n## Required Output Format (strict JSON only, no prose)",
    '{"verdict":"PASS"|"BLOCK","summary":"...","findings":[{"file":"path","line":1,"specCriterion":"REQ-001","severity":"blocker"|"warning"|"nit","message":"..."}]}',
  ]
    .filter(Boolean)
    .join("\n");
}

function formatBlockersForFix(
  basePrompt: string,
  iteration: number,
  blockers: readonly AdversarialReviewFinding[],
): string {
  const list = blockers
    .map(
      (b, idx) =>
        `${idx + 1}. ${b.file}${b.line ? `:${b.line}` : ""}${b.specCriterion ? ` [${b.specCriterion}]` : ""}: ${b.message}`,
    )
    .join("\n");
  return `${basePrompt}\n\n[Adversarial Review Fix Pass ${iteration}] Resolve ONLY these blocker findings:\n${list}`;
}

function defaultCollectDiff(cwd: string, baseCommit?: string): string {
  try {
    const args = baseCommit ? ["diff", `${baseCommit}..HEAD`] : ["diff"];
    const diff = execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    if (diff) return diff;
    return execFileSync("git", ["status", "--short"], { cwd, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

export function validateMaxReviewIterations(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 3) {
    throw new Error("Orchestration --max-iterations must be an integer between 1 and 3.");
  }
  return value;
}

/**
 * Execute a single orchestration task inside a bounded implement -> mechanical gate ->
 * clean-context adversarial review -> fix loop with token/time budgets and circuit breakers.
 */
export async function executeTaskWithReviewLoop(
  task: OrchestrationTask,
  orchestrator: AgentOrchestrator,
  cwd: string,
  options: ReviewLoopOptions,
  baseCommit?: string,
): Promise<ReviewLoopOutcome> {
  const maxIterations = validateMaxReviewIterations(
    options.maxIterations ?? DEFAULT_MAX_ITERATIONS,
  );
  const maxRepeatedFailures = Math.max(
    1,
    options.maxRepeatedFailures ?? DEFAULT_MAX_REPEATED_FAILURES,
  );
  const reviewerAgent = selectDistinctReviewerAgent(task.agent, options.reviewerAgent);
  const reviewerRole = options.reviewerRole ?? "quality-reviewer";
  const implRole = task.role ?? "typescript-engineer";
  const implTier = task.modelTier ?? resolveRoleModelTier(implRole);
  const reviewTier = resolveRoleModelTier(reviewerRole);

  const startedAt = Date.now();
  let totalTokens = 0;
  let lastFailureSignature: string | undefined;
  let consecutiveSameFailure = 0;
  let currentPrompt = task.prompt;
  let lastFindings: AdversarialReviewFinding[] = [];
  let iterationsCompleted = 0;
  let mechanicalFixAttempts = 0;
  const maxTotalAttempts = maxIterations + maxRepeatedFailures;

  const checkBudgets = (): CircuitBreakerReason | undefined => {
    if (
      options.maxDurationMsPerTask !== undefined &&
      Date.now() - startedAt > options.maxDurationMsPerTask
    ) {
      return "time_budget_exceeded";
    }
    if (options.maxTokensPerTask !== undefined && totalTokens > options.maxTokensPerTask) {
      return "token_budget_exceeded";
    }
    return undefined;
  };

  const trackFailure = (rawReason: string): boolean => {
    const sig = normalizeFailureSignature(rawReason);
    if (sig && sig === lastFailureSignature) {
      consecutiveSameFailure += 1;
    } else {
      lastFailureSignature = sig;
      consecutiveSameFailure = 1;
    }
    return consecutiveSameFailure >= maxRepeatedFailures;
  };

  for (let attempt = 1; attempt <= maxTotalAttempts; attempt += 1) {
    const budgetTrip = checkBudgets();
    if (budgetTrip) {
      return {
        status: "failed",
        detail: `Subtask ${task.id} halted by circuit breaker (${budgetTrip}).`,
        iterations: iterationsCompleted,
        reviewVerdict: "SKIPPED",
        reviewerAgent,
        blockerCount: lastFindings.filter((f) => f.severity === "blocker").length,
        findings: lastFindings,
        estimatedTokens: totalTokens,
        circuitBreaker: budgetTrip,
      };
    }

    // 1. Implementer turn
    const implStart = Date.now();
    const implTask: OrchestrationTask = {
      ...task,
      role: implRole,
      modelTier: implTier,
      prompt: currentPrompt,
      worktree: cwd,
    };
    const implResult = await orchestrator.run(implTask);
    const implTokens = estimateTokens(currentPrompt) + estimateTokens(implResult.detail);
    totalTokens += implTokens;
    options.onUsage?.({
      taskId: task.id,
      phase: "implement",
      role: implRole,
      modelTier: implTier,
      agent: task.agent,
      estimatedTokens: implTokens,
      durationMs: Date.now() - implStart,
    });

    const postImplBudget = checkBudgets();
    if (postImplBudget) {
      return {
        status: "failed",
        detail: `Subtask ${task.id} halted by circuit breaker (${postImplBudget}) after implementer turn.`,
        iterations: iterationsCompleted,
        reviewVerdict: "SKIPPED",
        reviewerAgent,
        blockerCount: 0,
        findings: lastFindings,
        estimatedTokens: totalTokens,
        circuitBreaker: postImplBudget,
      };
    }

    if (!implResult.success) {
      if (trackFailure(`impl:${implResult.detail}`)) {
        return {
          status: "failed",
          detail: `Circuit breaker (repetitive_failure_loop): implementer repeated the same failure ${consecutiveSameFailure} times: ${implResult.detail}`,
          iterations: iterationsCompleted,
          reviewVerdict: "SKIPPED",
          reviewerAgent,
          blockerCount: 0,
          findings: lastFindings,
          estimatedTokens: totalTokens,
          circuitBreaker: "repetitive_failure_loop",
        };
      }
      mechanicalFixAttempts += 1;
      if (mechanicalFixAttempts >= maxRepeatedFailures) {
        return {
          status: "failed",
          detail: `Implementer failed after ${mechanicalFixAttempts} attempt(s): ${implResult.detail}`,
          iterations: iterationsCompleted,
          reviewVerdict: "SKIPPED",
          reviewerAgent,
          blockerCount: 0,
          findings: lastFindings,
          estimatedTokens: totalTokens,
        };
      }
      currentPrompt = `${task.prompt}\n\n[Retry after implementer failure] ${implResult.detail}`;
      continue;
    }

    // 2. Mandatory Mechanical Pre-Filter (short-circuits BEFORE spending reviewer tokens)
    let gateSummary: string | undefined;
    if (options.runMechanicalGate) {
      const gateResult = await options.runMechanicalGate({
        task: implTask,
        cwd,
        iteration: iterationsCompleted + 1,
      });
      gateSummary = gateResult.summary;
      if (!gateResult.passed) {
        if (trackFailure(`gate:${gateResult.summary}`)) {
          return {
            status: "failed",
            detail: `Circuit breaker (repetitive_failure_loop): mechanical gate failed identically ${consecutiveSameFailure} times (reviewer skipped): ${gateResult.summary}`,
            iterations: iterationsCompleted,
            reviewVerdict: "SKIPPED",
            reviewerAgent,
            blockerCount: 0,
            findings: lastFindings,
            estimatedTokens: totalTokens,
            circuitBreaker: "repetitive_failure_loop",
          };
        }
        mechanicalFixAttempts += 1;
        if (mechanicalFixAttempts >= maxRepeatedFailures) {
          return {
            status: "failed",
            detail: `Mechanical pre-filter failed after ${mechanicalFixAttempts} attempt(s) (reviewer skipped): ${gateResult.summary}`,
            iterations: iterationsCompleted,
            reviewVerdict: "SKIPPED",
            reviewerAgent,
            blockerCount: 0,
            findings: lastFindings,
            estimatedTokens: totalTokens,
          };
        }
        currentPrompt = `${task.prompt}\n\n[Mechanical Gate Pre-Filter Failed] Fix these deterministic check errors before review:\n${gateResult.summary}`;
        continue;
      }
    }

    // Mechanical gate passed -> reset consecutive failure streak and run clean-context review
    lastFailureSignature = undefined;
    consecutiveSameFailure = 0;
    iterationsCompleted += 1;

    const preReviewBudget = checkBudgets();
    if (preReviewBudget) {
      return {
        status: "failed",
        detail: `Subtask ${task.id} halted by circuit breaker (${preReviewBudget}) before adversarial review.`,
        iterations: iterationsCompleted,
        reviewVerdict: "SKIPPED",
        reviewerAgent,
        blockerCount: 0,
        findings: lastFindings,
        estimatedTokens: totalTokens,
        circuitBreaker: preReviewBudget,
      };
    }

    // 3. Clean-Context Adversarial Review (no implementer chat history)
    const diff = options.collectDiff
      ? options.collectDiff({ task, cwd, baseCommit })
      : defaultCollectDiff(cwd, baseCommit);
    const reviewPrompt = buildCleanReviewerPrompt({
      taskId: task.id,
      specContext: options.specContext,
      standardsContext: options.standardsContext,
      diff,
      gateSummary,
      iteration: iterationsCompleted,
    });
    const reviewStart = Date.now();
    const reviewTask: OrchestrationTask = {
      id: `${task.id}-review-${iterationsCompleted}`,
      agent: reviewerAgent,
      role: reviewerRole,
      modelTier: reviewTier,
      prompt: reviewPrompt,
      dependsOn: [],
      worktree: cwd,
    };
    const reviewRes = await orchestrator.run(reviewTask);
    const reviewTokens = estimateTokens(reviewPrompt) + estimateTokens(reviewRes.detail);
    totalTokens += reviewTokens;
    options.onUsage?.({
      taskId: task.id,
      phase: "review",
      role: reviewerRole,
      modelTier: reviewTier,
      agent: reviewerAgent,
      estimatedTokens: reviewTokens,
      durationMs: Date.now() - reviewStart,
    });

    const verdict = parseAdversarialReviewVerdict(reviewRes.detail);
    lastFindings = verdict.findings;
    const blockers = verdict.findings.filter((f) => f.severity === "blocker");

    if (verdict.verdict === "PASS" || blockers.length === 0) {
      const advisoryCount = verdict.findings.length;
      return {
        status: "passed",
        detail: `Passed adversarial review (${reviewerAgent}) in ${iterationsCompleted} iteration(s)${advisoryCount > 0 ? ` with ${advisoryCount} advisory finding(s)` : ""}.`,
        iterations: iterationsCompleted,
        reviewVerdict: "PASS",
        reviewerAgent,
        blockerCount: 0,
        findings: verdict.findings,
        estimatedTokens: totalTokens,
      };
    }

    // Blockers remain
    if (iterationsCompleted >= maxIterations) {
      return {
        status: "blocked",
        detail: `Escalated to human approval after ${iterationsCompleted} review iteration(s): ${blockers.length} blocker finding(s) remain (${blockers.map((b) => `${b.file}: ${b.message}`).join("; ")}).`,
        iterations: iterationsCompleted,
        reviewVerdict: "BLOCK",
        reviewerAgent,
        blockerCount: blockers.length,
        findings: verdict.findings,
        estimatedTokens: totalTokens,
        circuitBreaker: "review_iterations_exhausted",
        escalatedToHuman: true,
        escalationCommand: "aiw approve review  # or inspect findings in aiw ui",
      };
    }

    currentPrompt = formatBlockersForFix(task.prompt, iterationsCompleted + 1, blockers);
  }

  return {
    status: "blocked",
    detail: `Subtask ${task.id} exhausted maximum attempts (${maxTotalAttempts}) and requires human review.`,
    iterations: iterationsCompleted,
    reviewVerdict: "BLOCK",
    reviewerAgent,
    blockerCount: lastFindings.filter((f) => f.severity === "blocker").length,
    findings: lastFindings,
    estimatedTokens: totalTokens,
    circuitBreaker: "review_iterations_exhausted",
    escalatedToHuman: true,
    escalationCommand: "aiw approve review  # or inspect findings in aiw ui",
  };
}
