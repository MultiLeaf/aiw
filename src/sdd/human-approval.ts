import { createHash } from "node:crypto";
import { parseDocument, stringify } from "yaml";
import {
  HUMAN_APPROVAL_STAGES,
  PROCESS_IDS,
  PROCESSES,
  type HumanApprovalStage,
  type WorkflowProcess,
} from "../core/types.js";
export type { HumanApprovalStage };
export { PROCESS_IDS };
export type { WorkflowProcess };

export const APPROVAL_STAGES = HUMAN_APPROVAL_STAGES;

export type ApprovalStatus =
  "draft" | "pending-human" | "approved" | "rejected" | "skipped" | "stale";
export type QualityGateResult = "not-run" | "passed" | "failed" | "not-applicable";
export type StageApprovalRecord = {
  status: ApprovalStatus;
  qualityGate: QualityGateResult;
  artifactHash?: string;
  reason?: string;
  updatedAt: string;
  /** REQ-002: consecutive rejections since the last approval; reset on approval. */
  rejectionCount?: number;
  /** REQ-002: reasons for the consecutive rejections (capped). */
  rejectionReasons?: string[];
  /** REQ-002: set once the rejection budget is exhausted; requires explicit human action. */
  escalated?: boolean;
};
export type ApprovalLedger = {
  schema: 1;
  workflowId: string;
  stages: Partial<Record<HumanApprovalStage, StageApprovalRecord>>;
  /** REQ-002: consecutive-rejection budget per stage; default 3 when absent. */
  rejectionBudget?: number;
  /** Light-lane provenance so audits see the rationale instead of missing approvals. */
  lane?: "light";
  laneReason?: string;
  /** OPP-009: which process governs this workflow's stage list; absent means feature. */
  process?: WorkflowProcess;
};
export type WorkflowSession = {
  schema: 1;
  workflowId: string;
  status: "active" | "complete" | "abandoned";
  startedAt: string;
  updatedAt: string;
  ticket?: string;
  title?: string;
  /** Light lane marker; absent means the full lane (REQ-OPP-001). */
  lane?: "light";
  /** Recorded rationale for using the light lane (the resume-test call). */
  laneReason?: string;
  /** Presence means the workflow escalated to the full lane (effective lane: full). */
  laneEscalatedAt?: string;
  laneEscalationReason?: string;
  /** Set when the workflow is archived via `aiw workflow abandon`. */
  abandonedReason?: string;
  /** Git branch or explicit scope label for concurrent multi-workflow isolation (V26-001). */
  branch?: string;
  /** Sanitized scope directory key under `.aiw/workflows/<scopeKey>/` (V26-001). */
  scopeKey?: string;
};

/** The lane that currently governs stage commands: escalation moves light → full. */
export function effectiveLane(session: WorkflowSession): "full" | "light" {
  return session.lane === "light" && !session.laneEscalatedAt ? "light" : "full";
}

export function validateTaskTicket(ticket: string): void {
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(ticket))
    throw new Error("Task ticket must match TEAM-123, for example PROJ-142.");
}
export type ApprovalStageDefinition = {
  optional: boolean;
  requiresQualityGate: boolean;
};

const STAGE_DEFINITIONS: Record<HumanApprovalStage, ApprovalStageDefinition> = {
  brainstorming: { optional: true, requiresQualityGate: true },
  "product-requirements": { optional: true, requiresQualityGate: true },
  specification: { optional: false, requiresQualityGate: true },
  "technical-design": { optional: true, requiresQualityGate: true },
  plan: { optional: false, requiresQualityGate: true },
  implementation: { optional: false, requiresQualityGate: true },
  verification: { optional: false, requiresQualityGate: true },
  review: { optional: false, requiresQualityGate: true },
  traceability: { optional: false, requiresQualityGate: true },
  pr: { optional: true, requiresQualityGate: true },
  diagnosis: { optional: false, requiresQualityGate: true },
  assessment: { optional: false, requiresQualityGate: true },
};

const APPROVAL_STATUSES = ["draft", "pending-human", "approved", "rejected", "skipped", "stale"];
const QUALITY_GATE_RESULTS = ["not-run", "passed", "failed", "not-applicable"];
const APPROVAL_RECORD_KEYS = new Set([
  "status",
  "qualityGate",
  "artifactHash",
  "reason",
  "updatedAt",
  "rejectionCount",
  "rejectionReasons",
  "escalated",
]);
const LEDGER_KEYS = new Set([
  "schema",
  "workflowId",
  "stages",
  "lane",
  "laneReason",
  "process",
  "rejectionBudget",
]);
const SESSION_KEYS = new Set([
  "schema",
  "workflowId",
  "status",
  "startedAt",
  "updatedAt",
  "ticket",
  "title",
  "lane",
  "laneReason",
  "laneEscalatedAt",
  "laneEscalationReason",
  "abandonedReason",
  "branch",
  "scopeKey",
]);

export function createApprovalLedger(
  workflowId: string,
  options: {
    lane?: "light";
    laneReason?: string;
    process?: WorkflowProcess;
    rejectionBudget?: number;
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
      : {}),
    ...(options.process && options.process !== "feature" ? { process: options.process } : {}),
    ...(options.rejectionBudget !== undefined ? { rejectionBudget: options.rejectionBudget } : {}),
  };
}

/** The ordered stage list for the ledger's process (OPP-009); feature when absent. */
export function processStages(ledger: { process?: WorkflowProcess }): HumanApprovalStage[] {
  if (!ledger.process || ledger.process === "feature")
    return [...APPROVAL_STAGES].filter((stage) => stage !== "diagnosis" && stage !== "assessment");
  return [...PROCESSES[ledger.process].stages] as HumanApprovalStage[];
}

export function isWorkflowProcess(value: string): value is WorkflowProcess {
  return (PROCESS_IDS as string[]).includes(value);
}

export function serializeWorkflowSession(session: WorkflowSession): string {
  validateWorkflowSession(session);
  return stringify(session, { lineWidth: 0 });
}

export function parseWorkflowSession(content: string): WorkflowSession {
  const document = parseDocument(content, { uniqueKeys: true, strict: true });
  if (document.errors.length) throw new Error("Workflow session contains invalid YAML.");
  const value: unknown = document.toJS();
  if (!isRecord(value) || value.schema !== 1)
    throw new Error("Workflow session schema must be version 1.");
  for (const key of Object.keys(value))
    if (!SESSION_KEYS.has(key)) throw new Error(`Workflow session has unknown field: ${key}.`);
  if (typeof value.workflowId !== "string")
    throw new Error("Workflow session requires a workflowId.");
  if (value.status !== "active" && value.status !== "complete" && value.status !== "abandoned")
    throw new Error("Workflow session status must be active, complete, or abandoned.");
  if (typeof value.startedAt !== "string" || typeof value.updatedAt !== "string")
    throw new Error("Workflow session requires start and update timestamps.");
  if (value.ticket !== undefined && typeof value.ticket !== "string")
    throw new Error("Workflow session ticket must be a string.");
  if (value.title !== undefined && typeof value.title !== "string")
    throw new Error("Workflow session title must be a string.");
  if (typeof value.ticket === "string") validateTaskTicket(value.ticket);
  const lane = value.lane === undefined ? undefined : value.lane;
  if (lane !== undefined && lane !== "light")
    throw new Error("Workflow session lane must be light when present.");
  const laneReason = value.laneReason;
  if (laneReason !== undefined && typeof laneReason !== "string")
    throw new Error("Workflow session lane reason must be a string.");
  if (lane === "light" && !laneReason)
    throw new Error("Light-lane sessions require a lane reason.");
  const laneEscalatedAt = value.laneEscalatedAt;
  if (laneEscalatedAt !== undefined && typeof laneEscalatedAt !== "string")
    throw new Error("Workflow session lane escalation timestamp must be a string.");
  const laneEscalationReason = value.laneEscalationReason;
  if (laneEscalationReason !== undefined && typeof laneEscalationReason !== "string")
    throw new Error("Workflow session lane escalation reason must be a string.");
  const abandonedReason = value.abandonedReason;
  if (abandonedReason !== undefined && typeof abandonedReason !== "string")
    throw new Error("Workflow session abandonment reason must be a string.");
  const branch = value.branch;
  if (branch !== undefined && typeof branch !== "string")
    throw new Error("Workflow session branch must be a string.");
  const scopeKey = value.scopeKey;
  if (scopeKey !== undefined && typeof scopeKey !== "string")
    throw new Error("Workflow session scopeKey must be a string.");
  const session: WorkflowSession = {
    schema: 1,
    workflowId: value.workflowId,
    status: value.status,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
    ...(value.ticket === undefined ? {} : { ticket: value.ticket }),
    ...(value.title === undefined ? {} : { title: value.title }),
    ...(lane === undefined ? {} : { lane }),
    ...(laneReason === undefined ? {} : { laneReason }),
    ...(laneEscalatedAt === undefined ? {} : { laneEscalatedAt }),
    ...(laneEscalationReason === undefined ? {} : { laneEscalationReason }),
    ...(abandonedReason === undefined ? {} : { abandonedReason }),
    ...(branch === undefined ? {} : { branch }),
    ...(scopeKey === undefined ? {} : { scopeKey }),
  };
  validateWorkflowSession(session);
  return session;
}

export function stageDefinition(stage: HumanApprovalStage): ApprovalStageDefinition {
  return STAGE_DEFINITIONS[stage];
}

export function stageFingerprint(content: string | Uint8Array): string {
  return `sha256-${createHash("sha256").update(content).digest("hex")}`;
}

export function getUnresolvedPrerequisites(
  ledger: ApprovalLedger,
  stage: HumanApprovalStage,
): HumanApprovalStage[] {
  const stages = processStages(ledger);
  const stageIndex = stages.indexOf(stage);
  return stages.slice(0, stageIndex).filter((prerequisite) => {
    const status = ledger.stages[prerequisite]?.status;
    return status !== "approved" && status !== "skipped";
  });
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
    schema: 1,
    workflowId: ledger.workflowId,
    stages,
    ...(ledger.rejectionBudget !== undefined ? { rejectionBudget: ledger.rejectionBudget } : {}),
    ...(ledger.lane === "light" && ledger.laneReason
      ? { lane: ledger.lane, laneReason: ledger.laneReason }
      : {}),
    ...(ledger.process && ledger.process !== "feature" ? { process: ledger.process } : {}),
  };
}

export function serializeApprovalLedger(ledger: ApprovalLedger): string {
  validateLedger(ledger);
  const stages = Object.fromEntries(
    APPROVAL_STAGES.flatMap((stage) =>
      ledger.stages[stage] ? [[stage, ledger.stages[stage]]] : [],
    ),
  );
  return stringify(
    {
      schema: 1,
      workflowId: ledger.workflowId,
      stages,
      ...(ledger.lane === "light" && ledger.laneReason
        ? { lane: ledger.lane, laneReason: ledger.laneReason }
        : {}),
      ...(ledger.process && ledger.process !== "feature" ? { process: ledger.process } : {}),
      ...(ledger.rejectionBudget !== undefined ? { rejectionBudget: ledger.rejectionBudget } : {}),
    },
    { lineWidth: 0 },
  );
}

/**
 * AIW-001: lenient ledger load — identical to parseApprovalLedger except the
 * cross-stage order check is deferred, so drifted ledgers can be inspected
 * (detectStageListDrift) and repaired (aiw doctor --fix) instead of throwing.
 */
export function parseApprovalLedgerLenient(content: string): ApprovalLedger {
  return parseApprovalLedger(content, { lenientOrder: true });
}

export function parseApprovalLedger(
  content: string,
  options: { lenientOrder?: boolean } = {},
): ApprovalLedger {
  const document = parseDocument(content, { uniqueKeys: true, strict: true });
  if (document.errors.length) throw new Error("Approval ledger contains invalid YAML.");
  const value: unknown = document.toJS();
  if (!isRecord(value) || value.schema !== 1)
    throw new Error("Approval ledger schema must be version 1.");
  for (const key of Object.keys(value))
    if (!LEDGER_KEYS.has(key)) throw new Error(`Approval ledger has unknown field: ${key}.`);
  if (typeof value.workflowId !== "string")
    throw new Error("Approval ledger requires a workflowId.");
  assertWorkflowId(value.workflowId);
  if (!isRecord(value.stages)) throw new Error("Approval ledger stages must be a mapping.");

  const stages: Partial<Record<HumanApprovalStage, StageApprovalRecord>> = {};
  for (const [stageName, record] of Object.entries(value.stages)) {
    if (!isApprovalStage(stageName))
      throw new Error(`Approval ledger has unknown workflow stage: ${stageName}.`);
    stages[stageName] = parseStageRecord(stageName, record);
  }
  const process = value.process === undefined ? undefined : String(value.process);
  if (process !== undefined && !isWorkflowProcess(process))
    throw new Error("Approval ledger process must be a known workflow process.");
  const rejectionBudget =
    value.rejectionBudget === undefined ? undefined : Number(value.rejectionBudget);
  if (
    rejectionBudget !== undefined &&
    (!Number.isSafeInteger(rejectionBudget) || rejectionBudget < 1)
  )
    throw new Error("Approval ledger rejectionBudget must be an integer of at least 1.");
  const ledger: ApprovalLedger = {
    schema: 1,
    workflowId: value.workflowId,
    stages,
    ...(process && process !== "feature" ? { process: process as WorkflowProcess } : {}),
    ...(rejectionBudget !== undefined ? { rejectionBudget } : {}),
    ...(value.lane === "light" && typeof value.laneReason === "string"
      ? { lane: "light" as const, laneReason: value.laneReason }
      : {}),
  };
  validateLedger(ledger, { lenientOrder: options.lenientOrder });
  return ledger;
}

function assertPrerequisitesResolved(ledger: ApprovalLedger, stage: HumanApprovalStage): void {
  const unresolved = getUnresolvedPrerequisites(ledger, stage);
  if (unresolved.length)
    throw new Error(
      `The ${stage} stage is blocked until these stages are approved or explicitly skipped: ${unresolved.join(", ")}.`,
    );
}

function assertHash(value: string): void {
  if (!/^sha256-[a-f0-9]{64}$/.test(value))
    throw new Error("Stage artifact fingerprint must be a SHA-256 hash.");
}

function assertTimestamp(value: string): void {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw new Error("Approval timestamp must be a valid date-time.");
}

export function assertWorkflowId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value))
    throw new Error(
      "Workflow ID must be 1–64 characters using letters, numbers, dot, underscore, or hyphen.",
    );
}

function validateWorkflowSession(session: WorkflowSession): void {
  if (session.schema !== 1) throw new Error("Workflow session schema must be version 1.");
  assertWorkflowId(session.workflowId);
  if (
    session.status !== "active" &&
    session.status !== "complete" &&
    session.status !== "abandoned"
  )
    throw new Error("Workflow session status must be active, complete, or abandoned.");
  assertTimestamp(session.startedAt);
  assertTimestamp(session.updatedAt);
  if (session.lane !== undefined && session.lane !== "light")
    throw new Error("Workflow session lane must be light when present.");
  if (session.lane === "light" && !session.laneReason)
    throw new Error("Light-lane sessions require a lane reason.");
  if (session.laneEscalatedAt !== undefined) {
    assertTimestamp(session.laneEscalatedAt);
    if (session.lane !== "light")
      throw new Error("Lane escalation is only meaningful on light-lane sessions.");
    if (!session.laneEscalationReason) throw new Error("Lane escalation requires a reason.");
  }
  if (session.status === "abandoned" && !session.abandonedReason)
    throw new Error("Abandoned sessions require an abandonment reason.");
}

function withStage(
  ledger: ApprovalLedger,
  stage: HumanApprovalStage,
  record: StageApprovalRecord,
): ApprovalLedger {
  return {
    schema: 1,
    workflowId: ledger.workflowId,
    stages: { ...ledger.stages, [stage]: record },
    ...(ledger.rejectionBudget !== undefined ? { rejectionBudget: ledger.rejectionBudget } : {}),
    // Preserve lane/process provenance: dropping them here silently stripped
    // the process from the ledger on every stage transition (found by the
    // OPP-009 sweep — the bug made bugfix workflows gate like feature ones).
    ...(ledger.lane === "light" && ledger.laneReason
      ? { lane: ledger.lane, laneReason: ledger.laneReason }
      : {}),
    ...(ledger.process && ledger.process !== "feature" ? { process: ledger.process } : {}),
  };
}

function isApprovalStage(value: string): value is HumanApprovalStage {
  return APPROVAL_STAGES.includes(value as HumanApprovalStage);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStageRecord(stage: HumanApprovalStage, value: unknown): StageApprovalRecord {
  if (!isRecord(value)) throw new Error(`Approval record for ${stage} must be a mapping.`);
  for (const key of Object.keys(value))
    if (!APPROVAL_RECORD_KEYS.has(key))
      throw new Error(`Approval record for ${stage} has unknown field: ${key}.`);
  const { status, qualityGate, artifactHash, reason, updatedAt } = value;
  const { rejectionCount, rejectionReasons, escalated } = value;
  if (typeof status !== "string" || !APPROVAL_STATUSES.includes(status))
    throw new Error(`Approval record for ${stage} has an invalid status.`);
  if (typeof qualityGate !== "string" || !QUALITY_GATE_RESULTS.includes(qualityGate))
    throw new Error(`Approval record for ${stage} has an invalid quality gate result.`);
  if (typeof updatedAt !== "string")
    throw new Error(`Approval record for ${stage} requires an updatedAt timestamp.`);
  assertTimestamp(updatedAt);
  if (artifactHash !== undefined) {
    if (typeof artifactHash !== "string")
      throw new Error(`Approval record for ${stage} has an invalid artifact fingerprint.`);
    assertHash(artifactHash);
  }
  if (reason !== undefined && typeof reason !== "string")
    throw new Error(`Approval record for ${stage} has an invalid reason.`);
  if (
    rejectionCount !== undefined &&
    (typeof rejectionCount !== "number" ||
      !Number.isSafeInteger(rejectionCount) ||
      rejectionCount < 0)
  )
    throw new Error(`Approval record for ${stage} has an invalid rejectionCount.`);
  if (
    rejectionReasons !== undefined &&
    (!Array.isArray(rejectionReasons) || rejectionReasons.some((item) => typeof item !== "string"))
  )
    throw new Error(`Approval record for ${stage} has invalid rejectionReasons.`);
  if (escalated !== undefined && typeof escalated !== "boolean")
    throw new Error(`Approval record for ${stage} has an invalid escalated flag.`);

  const record: StageApprovalRecord = {
    status: status as ApprovalStatus,
    qualityGate: qualityGate as QualityGateResult,
    updatedAt,
    ...(artifactHash === undefined ? {} : { artifactHash }),
    ...(reason === undefined ? {} : { reason }),
    ...(rejectionCount === undefined ? {} : { rejectionCount }),
    ...(rejectionReasons === undefined ? {} : { rejectionReasons }),
    ...(escalated === undefined ? {} : { escalated }),
  };
  if (record.status === "pending-human" && !record.artifactHash)
    throw new Error(`Pending approval for ${stage} requires an artifact fingerprint.`);
  if (record.status === "approved" && !record.artifactHash)
    throw new Error(`Approved stage ${stage} requires an artifact fingerprint.`);
  if (
    (record.status === "pending-human" || record.status === "approved") &&
    stageDefinition(stage).requiresQualityGate &&
    record.qualityGate !== "passed"
  )
    throw new Error(`Human-reviewed stage ${stage} must have a passing quality gate.`);
  if (!stageDefinition(stage).requiresQualityGate && record.qualityGate !== "not-applicable")
    throw new Error(`Stage ${stage} has no automated quality gate and must use not-applicable.`);
  if (record.status === "skipped") {
    if (!stageDefinition(stage).optional)
      throw new Error(`Required stage ${stage} cannot be skipped.`);
    if (!record.reason?.trim()) throw new Error(`Skipped stage ${stage} requires a reason.`);
  }
  if (record.status === "rejected" && !record.reason?.trim())
    throw new Error(`Rejected stage ${stage} requires a reason.`);
  return record;
}

function validateLedger(ledger: ApprovalLedger, options: { lenientOrder?: boolean } = {}): void {
  if (ledger.schema !== 1 || !isRecord(ledger.stages))
    throw new Error("Approval ledger schema must be version 1 with a stages mapping.");
  assertWorkflowId(ledger.workflowId);
  if (ledger.lane !== undefined && ledger.lane !== "light")
    throw new Error("Approval ledger lane must be light when present.");
  if (ledger.lane === "light" && !ledger.laneReason)
    throw new Error("Light-lane ledgers require a lane reason.");
  for (const [stage, record] of Object.entries(ledger.stages)) {
    if (!isApprovalStage(stage))
      throw new Error(`Approval ledger has unknown workflow stage: ${stage}.`);
    parseStageRecord(stage, record);
  }
  // AIW-001: lenient mode skips the cross-stage order check so drift can be
  // diagnosed and repaired instead of throwing during load.
  if (options.lenientOrder) return;
  for (const stage of processStages(ledger)) {
    const status = ledger.stages[stage]?.status;
    if (
      status === "pending-human" ||
      status === "approved" ||
      status === "rejected" ||
      status === "skipped"
    ) {
      const unresolved = getUnresolvedPrerequisites(ledger, stage);
      if (unresolved.length)
        throw new Error(
          `Approval ledger has out-of-order decision for ${stage}; unresolved stages: ${unresolved.join(", ")}.`,
        );
    }
  }
}
