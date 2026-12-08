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
export type StoredWorkflowLane = "light" | "adaptive";
export type EffectiveWorkflowLane = "full" | "light" | "adaptive";
export type AdaptiveScopePhase = "intake" | "pre-edit" | "post-edit";
export type AdaptiveScopeZone = "green" | "gray" | "red";
export type AdaptiveScopeEvaluator =
  "deterministic" | "decision-model" | "fast-subagent" | "human-fallback";
export type AdaptiveReviewDepth = "none" | "standard" | "adversarial";

export type AcknowledgedScope = {
  acknowledgedAt: string;
  files: string[];
  modules: string[];
  riskCategories: string[];
  reason: string;
};

export type PendingScopeEscalation = {
  proposedAt: string;
  phase: AdaptiveScopePhase;
  zone: "gray" | "red";
  evaluator: AdaptiveScopeEvaluator;
  files: string[];
  modules: string[];
  riskTier: "passive" | "medium" | "high";
  riskCategories: string[];
  reasons: string[];
  suggestedStages: HumanApprovalStage[];
  reviewDepth?: AdaptiveReviewDepth;
  requiresPlanRevision?: boolean;
};

export type ScopeRevisionEntry = {
  recordedAt: string;
  action: "accepted" | "kept";
  phase: AdaptiveScopePhase;
  addedStages?: HumanApprovalStage[];
  reason: string;
  filesCount: number;
  modulesCount: number;
};

export type ApprovalLedger = {
  schema: 1;
  workflowId: string;
  stages: Partial<Record<HumanApprovalStage, StageApprovalRecord>>;
  /** REQ-002: consecutive-rejection budget per stage; default 3 when absent. */
  rejectionBudget?: number;
  /** Lane provenance (`light` or `adaptive`; absent means `full`). */
  lane?: StoredWorkflowLane;
  laneReason?: string;
  /** OPP-009: which process governs this workflow's stage list; absent means feature. */
  process?: WorkflowProcess;
  /** V150-001: active subset of stages when running in the adaptive lane. */
  activeStages?: HumanApprovalStage[];
  /** V150-001: active escalation proposal awaiting human accept/keep decision. */
  pendingEscalation?: PendingScopeEscalation;
  /** V150-001: human-acknowledged scope baseline preventing repeat re-escalation loops. */
  acknowledgedScope?: AcknowledgedScope;
  /** V150-001: bounded audit log of accepted escalations and keep-plan overrides. */
  scopeRevisions?: ScopeRevisionEntry[];
};
export type WorkflowSession = {
  schema: 1;
  workflowId: string;
  status: "active" | "complete" | "abandoned";
  startedAt: string;
  updatedAt: string;
  ticket?: string;
  title?: string;
  /** Lane marker (`light` or `adaptive`); absent means the full lane (REQ-OPP-001, V150-001). */
  lane?: StoredWorkflowLane;
  /** Recorded rationale for using the light or adaptive lane. */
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

/** The lane that currently governs stage commands: escalation moves light/adaptive → full. */
export function effectiveLane(session: WorkflowSession): EffectiveWorkflowLane {
  if (session.laneEscalatedAt) return "full";
  if (session.lane === "light") return "light";
  if (session.lane === "adaptive") return "adaptive";
  return "full";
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
  "activeStages",
  "pendingEscalation",
  "acknowledgedScope",
  "scopeRevisions",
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

/** The ordered stage list for the ledger's process (OPP-009, V150-001); feature when absent. */
export function processStages(ledger: {
  process?: WorkflowProcess;
  lane?: StoredWorkflowLane;
  activeStages?: HumanApprovalStage[];
}): HumanApprovalStage[] {
  const canonical =
    !ledger.process || ledger.process === "feature"
      ? [...APPROVAL_STAGES].filter((stage) => stage !== "diagnosis" && stage !== "assessment")
      : ([...PROCESSES[ledger.process].stages] as HumanApprovalStage[]);
  if (ledger.lane === "adaptive" && ledger.activeStages && ledger.activeStages.length > 0) {
    const active = new Set(ledger.activeStages);
    const ordered = canonical.filter((stage) => active.has(stage));
    if (ordered.length > 0) return ordered;
  }
  return canonical;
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
  if (lane !== undefined && lane !== "light" && lane !== "adaptive")
    throw new Error("Workflow session lane must be light or adaptive when present.");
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
  const ordered = processStages(ledger);
  const index = ordered.indexOf(stage);
  if (index <= 0) return [];
  return ordered.slice(0, index).filter((prerequisite) => {
    const status = ledger.stages[prerequisite]?.status;
    return status !== "approved" && status !== "skipped";
  });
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
        : ledger.lane === "adaptive"
          ? { lane: ledger.lane, ...(ledger.laneReason ? { laneReason: ledger.laneReason } : {}) }
          : {}),
      ...(ledger.process && ledger.process !== "feature" ? { process: ledger.process } : {}),
      ...(ledger.rejectionBudget !== undefined ? { rejectionBudget: ledger.rejectionBudget } : {}),
      ...(ledger.activeStages && ledger.activeStages.length > 0
        ? { activeStages: ledger.activeStages }
        : {}),
      ...(ledger.pendingEscalation ? { pendingEscalation: ledger.pendingEscalation } : {}),
      ...(ledger.acknowledgedScope ? { acknowledgedScope: ledger.acknowledgedScope } : {}),
      ...(ledger.scopeRevisions && ledger.scopeRevisions.length > 0
        ? { scopeRevisions: ledger.scopeRevisions }
        : {}),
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
  const parsedLane = value.lane === undefined ? undefined : value.lane;
  if (parsedLane !== undefined && parsedLane !== "light" && parsedLane !== "adaptive")
    throw new Error("Approval ledger lane must be light or adaptive when present.");
  const activeStages = parseStageList(value.activeStages, "activeStages");
  const pendingEscalation = parsePendingEscalation(value.pendingEscalation);
  const acknowledgedScope = parseAcknowledgedScope(value.acknowledgedScope);
  const scopeRevisions = parseScopeRevisions(value.scopeRevisions);
  const ledger: ApprovalLedger = {
    schema: 1,
    workflowId: value.workflowId,
    stages,
    ...(process && process !== "feature" ? { process: process as WorkflowProcess } : {}),
    ...(rejectionBudget !== undefined ? { rejectionBudget } : {}),
    ...(parsedLane === "light" && typeof value.laneReason === "string"
      ? { lane: "light" as const, laneReason: value.laneReason }
      : parsedLane === "adaptive"
        ? {
            lane: "adaptive" as const,
            ...(typeof value.laneReason === "string" ? { laneReason: value.laneReason } : {}),
          }
        : {}),
    ...(activeStages ? { activeStages } : {}),
    ...(pendingEscalation ? { pendingEscalation } : {}),
    ...(acknowledgedScope ? { acknowledgedScope } : {}),
    ...(scopeRevisions ? { scopeRevisions } : {}),
  };
  validateLedger(ledger, { lenientOrder: options.lenientOrder });
  return ledger;
}

export function assertHash(value: string): void {
  if (!/^sha256-[a-f0-9]{64}$/.test(value))
    throw new Error("Stage artifact fingerprint must be a SHA-256 hash.");
}

export function assertTimestamp(value: string): void {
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
  if (session.lane !== undefined && session.lane !== "light" && session.lane !== "adaptive")
    throw new Error("Workflow session lane must be light or adaptive when present.");
  if (session.lane === "light" && !session.laneReason)
    throw new Error("Light-lane sessions require a lane reason.");
  if (session.laneEscalatedAt !== undefined) {
    assertTimestamp(session.laneEscalatedAt);
    if (session.lane !== "light" && session.lane !== "adaptive")
      throw new Error("Lane escalation is only meaningful on light or adaptive sessions.");
    if (!session.laneEscalationReason) throw new Error("Lane escalation requires a reason.");
  }
  if (session.status === "abandoned" && !session.abandonedReason)
    throw new Error("Abandoned sessions require an abandonment reason.");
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
  if (ledger.lane !== undefined && ledger.lane !== "light" && ledger.lane !== "adaptive")
    throw new Error("Approval ledger lane must be light or adaptive when present.");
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

const ADAPTIVE_PHASES = new Set<AdaptiveScopePhase>(["intake", "pre-edit", "post-edit"]);
const ADAPTIVE_EVALUATORS = new Set<AdaptiveScopeEvaluator>([
  "deterministic",
  "decision-model",
  "fast-subagent",
  "human-fallback",
]);
const ADAPTIVE_REVIEW_DEPTHS = new Set<AdaptiveReviewDepth>(["none", "standard", "adversarial"]);
const RISK_TIERS = new Set(["passive", "medium", "high"]);

function parseStringArrayField(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error(`Approval ledger ${fieldName} must be an array of strings.`);
  return [...value];
}

function parseStageList(value: unknown, fieldName: string): HumanApprovalStage[] | undefined {
  if (value === undefined) return undefined;
  const items = parseStringArrayField(value, fieldName);
  for (const item of items) {
    if (!isApprovalStage(item))
      throw new Error(`Approval ledger ${fieldName} contains unknown stage: ${item}.`);
  }
  return items as HumanApprovalStage[];
}

function parseAcknowledgedScope(value: unknown): AcknowledgedScope | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("Approval ledger acknowledgedScope must be a mapping.");
  if (typeof value.acknowledgedAt !== "string")
    throw new Error("Approval ledger acknowledgedScope requires acknowledgedAt.");
  assertTimestamp(value.acknowledgedAt);
  if (typeof value.reason !== "string" || !value.reason.trim())
    throw new Error("Approval ledger acknowledgedScope requires a non-empty reason.");
  return {
    acknowledgedAt: value.acknowledgedAt,
    files: parseStringArrayField(value.files, "acknowledgedScope.files"),
    modules: parseStringArrayField(value.modules, "acknowledgedScope.modules"),
    riskCategories: parseStringArrayField(value.riskCategories, "acknowledgedScope.riskCategories"),
    reason: value.reason,
  };
}

function parsePendingEscalation(value: unknown): PendingScopeEscalation | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("Approval ledger pendingEscalation must be a mapping.");
  if (typeof value.proposedAt !== "string")
    throw new Error("Approval ledger pendingEscalation requires proposedAt.");
  assertTimestamp(value.proposedAt);
  if (typeof value.phase !== "string" || !ADAPTIVE_PHASES.has(value.phase as AdaptiveScopePhase))
    throw new Error("Approval ledger pendingEscalation has invalid phase.");
  if (value.zone !== "gray" && value.zone !== "red")
    throw new Error("Approval ledger pendingEscalation zone must be gray or red.");
  if (
    typeof value.evaluator !== "string" ||
    !ADAPTIVE_EVALUATORS.has(value.evaluator as AdaptiveScopeEvaluator)
  )
    throw new Error("Approval ledger pendingEscalation has invalid evaluator.");
  if (typeof value.riskTier !== "string" || !RISK_TIERS.has(value.riskTier))
    throw new Error("Approval ledger pendingEscalation has invalid riskTier.");
  const suggestedStages = parseStageList(
    value.suggestedStages,
    "pendingEscalation.suggestedStages",
  );
  if (!suggestedStages)
    throw new Error("Approval ledger pendingEscalation requires suggestedStages.");
  if (
    value.reviewDepth !== undefined &&
    (typeof value.reviewDepth !== "string" ||
      !ADAPTIVE_REVIEW_DEPTHS.has(value.reviewDepth as AdaptiveReviewDepth))
  )
    throw new Error("Approval ledger pendingEscalation has invalid reviewDepth.");
  if (value.requiresPlanRevision !== undefined && typeof value.requiresPlanRevision !== "boolean")
    throw new Error("Approval ledger pendingEscalation requiresPlanRevision must be a boolean.");
  return {
    proposedAt: value.proposedAt,
    phase: value.phase as AdaptiveScopePhase,
    zone: value.zone,
    evaluator: value.evaluator as AdaptiveScopeEvaluator,
    files: parseStringArrayField(value.files, "pendingEscalation.files"),
    modules: parseStringArrayField(value.modules, "pendingEscalation.modules"),
    riskTier: value.riskTier as "passive" | "medium" | "high",
    riskCategories: parseStringArrayField(value.riskCategories, "pendingEscalation.riskCategories"),
    reasons: parseStringArrayField(value.reasons, "pendingEscalation.reasons"),
    suggestedStages,
    ...(value.reviewDepth !== undefined
      ? { reviewDepth: value.reviewDepth as AdaptiveReviewDepth }
      : {}),
    ...(value.requiresPlanRevision !== undefined
      ? { requiresPlanRevision: value.requiresPlanRevision }
      : {}),
  };
}

function parseScopeRevisions(value: unknown): ScopeRevisionEntry[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("Approval ledger scopeRevisions must be a list.");
  return value.map((item) => {
    if (!isRecord(item)) throw new Error("Approval ledger scopeRevisions entry must be a mapping.");
    if (typeof item.recordedAt !== "string")
      throw new Error("Approval ledger scopeRevisions entry requires recordedAt.");
    assertTimestamp(item.recordedAt);
    if (item.action !== "accepted" && item.action !== "kept")
      throw new Error("Approval ledger scopeRevisions entry action must be accepted or kept.");
    if (typeof item.phase !== "string" || !ADAPTIVE_PHASES.has(item.phase as AdaptiveScopePhase))
      throw new Error("Approval ledger scopeRevisions entry has invalid phase.");
    if (typeof item.reason !== "string" || !item.reason.trim())
      throw new Error("Approval ledger scopeRevisions entry requires a non-empty reason.");
    if (typeof item.filesCount !== "number" || !Number.isInteger(item.filesCount))
      throw new Error("Approval ledger scopeRevisions entry filesCount must be an integer.");
    if (typeof item.modulesCount !== "number" || !Number.isInteger(item.modulesCount))
      throw new Error("Approval ledger scopeRevisions entry modulesCount must be an integer.");
    const addedStages = parseStageList(item.addedStages, "scopeRevisions.addedStages");
    return {
      recordedAt: item.recordedAt,
      action: item.action,
      phase: item.phase as AdaptiveScopePhase,
      ...(addedStages && addedStages.length > 0 ? { addedStages } : {}),
      reason: item.reason,
      filesCount: item.filesCount,
      modulesCount: item.modulesCount,
    };
  });
}
