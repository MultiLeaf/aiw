import {
  assertHash,
  assertTimestamp,
  assertWorkflowId,
  getUnresolvedPrerequisites,
  processStages,
  stageDefinition,
  type AcknowledgedScope,
  type ApprovalLedger,
  type HumanApprovalStage,
  type PendingScopeEscalation,
  type QualityGateResult,
  type ScopeRevisionEntry,
  type StageApprovalRecord,
  type StoredWorkflowLane,
  type WorkflowProcess,
} from "./approval-codec.js";

export * from "./approval-codec.js";

export const MAX_SCOPE_REVISIONS = 25;

export function createApprovalLedger(
  workflowId: string,
  options: {
    lane?: StoredWorkflowLane;
    laneReason?: string;
    process?: WorkflowProcess;
    rejectionBudget?: number;
    activeStages?: HumanApprovalStage[];
  } = {},
): ApprovalLedger {
  assertWorkflowId(workflowId);
  if (options.lane === "light" && !options.laneReason)
    throw new Error("Light-lane ledgers require a recorded lane reason.");
  return {
    schema: 1,
    workflowId,
    stages: {},
    ...(options.lane === "light" && options.laneReason
      ? { lane: "light" as const, laneReason: options.laneReason }
      : options.lane === "adaptive"
        ? {
            lane: "adaptive" as const,
            ...(options.laneReason ? { laneReason: options.laneReason } : {}),
          }
        : {}),
    ...(options.process && options.process !== "feature" ? { process: options.process } : {}),
    ...(options.rejectionBudget !== undefined ? { rejectionBudget: options.rejectionBudget } : {}),
    ...(options.lane === "adaptive" && options.activeStages && options.activeStages.length > 0
      ? { activeStages: [...new Set(options.activeStages)] }
      : {}),
  };
}

export type StageListDrift = {
  stage: HumanApprovalStage;
  unresolvedPrerequisites: HumanApprovalStage[];
};

/**
 * AIW-001 / REQ-001: stages that carry a decision while their prerequisites
 * (per the current process list) are unresolved — the signature of a ledger
 * written before the stage list changed. Generic over any PROCESSES change.
 */
export function detectStageListDrift(ledger: ApprovalLedger): StageListDrift[] {
  return processStages(ledger).flatMap((stage) => {
    const status = ledger.stages[stage]?.status;
    if (
      status !== "pending-human" &&
      status !== "approved" &&
      status !== "rejected" &&
      status !== "skipped"
    )
      return [];
    const unresolved = getUnresolvedPrerequisites(ledger, stage);
    return unresolved.length ? [{ stage, unresolvedPrerequisites: unresolved }] : [];
  });
}

export function beginStageApproval(
  ledger: ApprovalLedger,
  stage: HumanApprovalStage,
  input: { artifactHash: string; qualityGate: QualityGateResult; updatedAt: string },
): ApprovalLedger {
  assertHash(input.artifactHash);
  assertTimestamp(input.updatedAt);
  assertPrerequisitesResolved(ledger, stage);
  const definition = stageDefinition(stage);
  if (definition.requiresQualityGate && input.qualityGate !== "passed")
    throw new Error(`The ${stage} quality gate must pass before human review.`);
  if (!definition.requiresQualityGate && input.qualityGate !== "not-applicable")
    throw new Error(`The ${stage} stage has no automated quality gate; use not-applicable.`);

  const existing = ledger.stages[stage];
  if (existing?.status === "approved" && existing.artifactHash === input.artifactHash)
    return ledger;
  const reset =
    existing && (existing.artifactHash !== input.artifactHash || existing.status === "skipped")
      ? invalidateStageAndDescendants(ledger, stage, input.updatedAt)
      : ledger;
  return withStage(reset, stage, {
    status: "pending-human",
    qualityGate: input.qualityGate,
    artifactHash: input.artifactHash,
    updatedAt: input.updatedAt,
    ...(existing?.rejectionCount === undefined ? {} : { rejectionCount: existing.rejectionCount }),
    ...(existing?.rejectionReasons === undefined
      ? {}
      : { rejectionReasons: existing.rejectionReasons }),
    ...(existing?.escalated === undefined ? {} : { escalated: existing.escalated }),
  });
}

export function approveStage(
  ledger: ApprovalLedger,
  stage: HumanApprovalStage,
  input: { artifactHash: string; updatedAt: string },
): ApprovalLedger {
  assertHash(input.artifactHash);
  assertTimestamp(input.updatedAt);
  assertPrerequisitesResolved(ledger, stage);
  const current = ledger.stages[stage];
  if (!current || current.status !== "pending-human")
    throw new Error(`The ${stage} stage is not pending human approval.`);
  if (current.artifactHash !== input.artifactHash)
    throw new Error(`The ${stage} artifact changed after review; request approval again.`);

  const { rejectionCount, rejectionReasons, escalated, ...currentWithoutRejections } = current;
  void rejectionCount;
  void rejectionReasons;
  void escalated;
  return withStage(ledger, stage, {
    ...currentWithoutRejections,
    status: "approved",
    updatedAt: input.updatedAt,
  });
}

/** REQ-002: consecutive-rejection budget for a stage; ledger override or default 3. */
export function rejectionBudgetFor(ledger: ApprovalLedger): number {
  return ledger.rejectionBudget ?? 3;
}

/** REQ-002: clear escalation and reset the rejection budget counters for a stage. */
export function authorizeRetry(
  ledger: ApprovalLedger,
  stage: HumanApprovalStage,
  updatedAt: string,
): ApprovalLedger {
  assertTimestamp(updatedAt);
  const current = ledger.stages[stage];
  if (!current)
    throw new Error(`The ${stage} stage has no recorded state to authorize a retry for.`);
  const {
    rejectionCount: _count,
    rejectionReasons: _reasons,
    escalated: _escalated,
    ...rest
  } = current;
  void _count;
  void _reasons;
  void _escalated;
  return withStage(ledger, stage, { ...rest, updatedAt });
}

export function rejectStage(
  ledger: ApprovalLedger,
  stage: HumanApprovalStage,
  reason: string,
  updatedAt: string,
): ApprovalLedger {
  assertTimestamp(updatedAt);
  if (!ledger.stages[stage] || ledger.stages[stage].status !== "pending-human")
    throw new Error(`The ${stage} stage is not pending human approval.`);
  if (!reason.trim()) throw new Error("A reason is required when rejecting a stage.");
  const existing = ledger.stages[stage]!;
  const rejectionCount = (existing.rejectionCount ?? 0) + 1;
  const rejectionReasons = [...(existing.rejectionReasons ?? []), reason.trim()].slice(-10);
  const budget = rejectionBudgetFor(ledger);
  const escalated = rejectionCount >= budget;
  const invalidated = invalidateStageAndDescendants(ledger, stage, updatedAt);
  const prior = invalidated.stages[stage] ?? existing;
  return withStage(invalidated, stage, {
    ...prior,
    status: "rejected",
    reason: reason.trim(),
    updatedAt,
    rejectionCount,
    rejectionReasons,
    ...(escalated ? { escalated: true } : {}),
  });
}

/**
 * AIW-001 (REQ-002): insert a drift-skip record for a stage with no record of
 * its own. Never overwrites an existing record and never invents approvals.
 */
export function recordDriftSkip(
  ledger: ApprovalLedger,
  stage: HumanApprovalStage,
  reason: string,
  updatedAt: string,
): ApprovalLedger {
  assertTimestamp(updatedAt);
  if (ledger.stages[stage])
    throw new Error(`The ${stage} stage already has a record; refusing to overwrite it.`);
  if (!reason.trim()) throw new Error("A reason is required to record a drift skip.");
  return withStage(ledger, stage, {
    status: "skipped",
    qualityGate: "not-applicable",
    reason: reason.trim(),
    updatedAt,
  });
}

export function skipOptionalStage(
  ledger: ApprovalLedger,
  stage: HumanApprovalStage,
  input: { reason: string; humanAccepted: boolean; updatedAt: string },
): ApprovalLedger {
  assertTimestamp(input.updatedAt);
  if (!stageDefinition(stage).optional)
    throw new Error(`The ${stage} stage is required and cannot be skipped.`);
  if (!input.humanAccepted)
    throw new Error(`Explicit human acceptance is required to skip ${stage}.`);
  if (!input.reason.trim()) throw new Error(`A reason is required to skip ${stage}.`);
  assertPrerequisitesResolved(ledger, stage);
  const invalidated = invalidateStageAndDescendants(ledger, stage, input.updatedAt);
  return withStage(invalidated, stage, {
    status: "skipped",
    qualityGate: "not-applicable",
    reason: input.reason.trim(),
    updatedAt: input.updatedAt,
  });
}

export function invalidateStageAndDescendants(
  ledger: ApprovalLedger,
  stage: HumanApprovalStage,
  updatedAt: string,
): ApprovalLedger {
  assertTimestamp(updatedAt);
  const stages = { ...ledger.stages };
  const ordered = processStages(ledger);
  const stageIndex = ordered.indexOf(stage);
  for (const affected of ordered.slice(stageIndex)) {
    const record = stages[affected];
    if (record && record.status !== "draft")
      stages[affected] = { ...record, status: "stale", updatedAt };
  }
  return {
    ...preserveLedgerMetadata(ledger),
    stages,
  };
}

function assertPrerequisitesResolved(ledger: ApprovalLedger, stage: HumanApprovalStage): void {
  const unresolved = getUnresolvedPrerequisites(ledger, stage);
  if (unresolved.length)
    throw new Error(
      `The ${stage} stage is blocked until these stages are approved or explicitly skipped: ${unresolved.join(", ")}.`,
    );
}

function preserveLedgerMetadata(ledger: ApprovalLedger): Omit<ApprovalLedger, "stages"> {
  return {
    schema: 1,
    workflowId: ledger.workflowId,
    ...(ledger.rejectionBudget !== undefined ? { rejectionBudget: ledger.rejectionBudget } : {}),
    // Preserve lane/process/adaptive provenance across every stage transition.
    ...(ledger.lane === "light" && ledger.laneReason
      ? { lane: ledger.lane, laneReason: ledger.laneReason }
      : ledger.lane === "adaptive"
        ? { lane: ledger.lane, ...(ledger.laneReason ? { laneReason: ledger.laneReason } : {}) }
        : {}),
    ...(ledger.process && ledger.process !== "feature" ? { process: ledger.process } : {}),
    ...(ledger.activeStages && ledger.activeStages.length > 0
      ? { activeStages: [...ledger.activeStages] }
      : {}),
    ...(ledger.pendingEscalation ? { pendingEscalation: ledger.pendingEscalation } : {}),
    ...(ledger.acknowledgedScope ? { acknowledgedScope: ledger.acknowledgedScope } : {}),
    ...(ledger.scopeRevisions && ledger.scopeRevisions.length > 0
      ? { scopeRevisions: [...ledger.scopeRevisions] }
      : {}),
  };
}

function withStage(
  ledger: ApprovalLedger,
  stage: HumanApprovalStage,
  record: StageApprovalRecord,
): ApprovalLedger {
  return {
    ...preserveLedgerMetadata(ledger),
    stages: { ...ledger.stages, [stage]: record },
  };
}

/**
 * Record an active adaptive scope escalation proposal awaiting explicit human
 * decision (`acceptScopeEscalation` or `keepCurrentScope`).
 */
export function recordPendingScopeEscalation(
  ledger: ApprovalLedger,
  proposal: PendingScopeEscalation,
): ApprovalLedger {
  assertTimestamp(proposal.proposedAt);
  return {
    ...preserveLedgerMetadata(ledger),
    stages: { ...ledger.stages },
    pendingEscalation: {
      ...proposal,
      files: [...new Set(proposal.files)].sort(),
      modules: [...new Set(proposal.modules)].sort(),
      riskCategories: [...new Set(proposal.riskCategories)].sort(),
      reasons: [...proposal.reasons],
      suggestedStages: [...new Set(proposal.suggestedStages)],
    },
  };
}

/**
 * Accept a pending scope escalation: merges proposed stages into `activeStages`
 * in canonical process order without invalidating already-approved stages,
 * clears `pendingEscalation`, and appends an auditable revision entry.
 */
export function acceptScopeEscalation(
  ledger: ApprovalLedger,
  input: { updatedAt: string; reason?: string },
): ApprovalLedger {
  assertTimestamp(input.updatedAt);
  const pending = ledger.pendingEscalation;
  if (!pending) throw new Error("No pending scope escalation to accept.");
  const canonical = processStages({ process: ledger.process });
  const priorActive = new Set<HumanApprovalStage>(
    ledger.activeStages && ledger.activeStages.length > 0
      ? ledger.activeStages
      : (["implementation", "verification"] as HumanApprovalStage[]),
  );
  const addedStages: HumanApprovalStage[] = [];
  for (const stage of pending.suggestedStages) {
    if (canonical.includes(stage) && !priorActive.has(stage)) {
      priorActive.add(stage);
      addedStages.push(stage);
    }
  }
  const mergedActive = canonical.filter((stage) => priorActive.has(stage));
  const revision: ScopeRevisionEntry = {
    recordedAt: input.updatedAt,
    action: "accepted",
    phase: pending.phase,
    ...(addedStages.length > 0 ? { addedStages } : {}),
    reason:
      input.reason?.trim() ||
      pending.reasons[0] ||
      "Human accepted proposed scope escalation and plan review.",
    filesCount: pending.files.length,
    modulesCount: pending.modules.length,
  };
  const nextRevisions = [...(ledger.scopeRevisions ?? []), revision].slice(-MAX_SCOPE_REVISIONS);
  const base = preserveLedgerMetadata(ledger);
  delete base.pendingEscalation;
  return {
    ...base,
    lane: ledger.lane ?? "adaptive",
    activeStages: mergedActive,
    scopeRevisions: nextRevisions,
    stages: { ...ledger.stages },
  };
}

/**
 * Keep the current plan without escalating: records the current files, modules,
 * and risk categories as `acknowledgedScope` so subsequent checks do not re-trigger
 * on the same signals unless new material scope growth occurs.
 */
export function keepCurrentScope(
  ledger: ApprovalLedger,
  input: { updatedAt: string; reason: string },
): ApprovalLedger {
  assertTimestamp(input.updatedAt);
  const trimmedReason = input.reason.trim();
  if (!trimmedReason) throw new Error("Keeping current scope requires an explicit reason.");
  const pending = ledger.pendingEscalation;
  if (!pending) throw new Error("No pending scope escalation to dismiss.");
  const prior = ledger.acknowledgedScope;
  const acknowledgedScope: AcknowledgedScope = {
    acknowledgedAt: input.updatedAt,
    files: [...new Set([...(prior?.files ?? []), ...pending.files])].sort(),
    modules: [...new Set([...(prior?.modules ?? []), ...pending.modules])].sort(),
    riskCategories: [
      ...new Set([...(prior?.riskCategories ?? []), ...pending.riskCategories]),
    ].sort(),
    reason: trimmedReason,
  };
  const revision: ScopeRevisionEntry = {
    recordedAt: input.updatedAt,
    action: "kept",
    phase: pending.phase,
    reason: trimmedReason,
    filesCount: pending.files.length,
    modulesCount: pending.modules.length,
  };
  const nextRevisions = [...(ledger.scopeRevisions ?? []), revision].slice(-MAX_SCOPE_REVISIONS);
  const base = preserveLedgerMetadata(ledger);
  delete base.pendingEscalation;
  return {
    ...base,
    acknowledgedScope,
    scopeRevisions: nextRevisions,
    stages: { ...ledger.stages },
  };
}
