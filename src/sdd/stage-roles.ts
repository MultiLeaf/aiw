import { join } from "node:path";
import type { FileSystem, HumanApprovalStage, Target } from "../core/types.js";
import { describeResource, isTarget } from "../adapters/adapter.js";

export type StageRoleAssignment = {
  /** Primary neutral role agent IDs owning this SDD stage. */
  primary: readonly string[];
  /** Optional supporting role agent IDs for specialized scope. */
  supporting: readonly string[];
  /** Whether the stage role should operate read-only or with write access. */
  access: "read-only" | "write";
  /** Concise delegation guidance for the harness orchestrator. */
  guidance: string;
};

/**
 * Canonical mapping from every SDD stage to neutral role-based agents.
 * Each target adapter compiles these neutral roles into native harness agents.
 */
export const STAGE_ROLE_MAP: Readonly<Record<HumanApprovalStage, StageRoleAssignment>> = {
  brainstorming: {
    primary: ["requirements-analyst"],
    supporting: ["technical-architect"],
    access: "write",
    guidance: "Clarify goals, constraints, assumptions, and open questions before scoping.",
  },
  "product-requirements": {
    primary: ["requirements-analyst"],
    supporting: [],
    access: "write",
    guidance: "Define user problem, success metrics, and bounded product scope.",
  },
  assessment: {
    primary: ["requirements-analyst", "technical-architect"],
    supporting: [],
    access: "read-only",
    guidance: "Assess feasibility, blast radius, and go/no-go risks without editing code.",
  },
  specification: {
    primary: ["requirements-analyst"],
    supporting: ["technical-architect"],
    access: "write",
    guidance: "Author testable REQ-### requirements and Given/When/Then acceptance criteria.",
  },
  diagnosis: {
    primary: ["bugfix-investigator"],
    supporting: ["test-engineer"],
    access: "read-only",
    guidance: "Reproduce deterministically and isolate file:line root cause before patching.",
  },
  "technical-design": {
    primary: ["technical-architect"],
    supporting: ["security-reviewer"],
    access: "write",
    guidance: "Design module boundaries, compare alternatives, and record ADRs.",
  },
  plan: {
    primary: ["technical-architect"],
    supporting: ["test-engineer", "scope-assessor"],
    access: "write",
    guidance: "Break approved requirements into ordered, independently verifiable TASK-### items.",
  },
  implementation: {
    primary: ["typescript-engineer", "test-engineer"],
    supporting: ["frontend-engineer", "adapter-engineer"],
    access: "write",
    guidance: "Implement approved tasks test-first with strict module boundaries.",
  },
  verification: {
    primary: ["test-engineer"],
    supporting: ["quality-reviewer"],
    access: "write",
    guidance: "Run project quality/test commands and map concrete evidence to every REQ-###.",
  },
  review: {
    primary: ["quality-reviewer", "security-reviewer"],
    supporting: [],
    access: "read-only",
    guidance: "Run blind read-only diff review; report prioritized evidence-backed findings.",
  },
  traceability: {
    primary: ["documentation-writer", "requirements-analyst"],
    supporting: [],
    access: "write",
    guidance: "Verify complete REQ → ADR → TASK → verification evidence links.",
  },
  pr: {
    primary: ["documentation-writer"],
    supporting: ["security-reviewer"],
    access: "write",
    guidance: "Prepare concise PR summary with risk tier, verification results, and traceability.",
  },
};

export function getStageRoleAssignment(stage: HumanApprovalStage): StageRoleAssignment {
  return STAGE_ROLE_MAP[stage];
}

export type ResolvedStageRoles = {
  stage: HumanApprovalStage;
  recommended: string[];
  installed: string[];
  access: "read-only" | "write";
  guidance: string;
};

function readActiveTarget(fs: FileSystem, aiw: string): Target | undefined {
  const manifestPath = join(aiw, "manifest.yml");
  if (!fs.exists(manifestPath)) return undefined;
  const active = fs.read(manifestPath).match(/^\s*active:\s*(\S+)/m)?.[1];
  return active && isTarget(active) ? active : undefined;
}

/**
 * Resolve recommended role agents for an SDD stage and detect which ones are
 * materialized in the workspace for the active target (or neutral `.aiw/resources/agents/`).
 */
export function resolveStageRoles(
  fs: FileSystem,
  root: string,
  aiw: string,
  stage: HumanApprovalStage,
): ResolvedStageRoles {
  const assignment = STAGE_ROLE_MAP[stage];
  const target = readActiveTarget(fs, aiw);
  const candidates = [...assignment.primary, ...assignment.supporting];
  const installed = candidates.filter((agentId) => {
    if (target) {
      const targetPath = join(root, describeResource(target, "agents", agentId).path);
      if (fs.exists(targetPath)) return true;
    }
    const neutralPath = join(root, describeResource("universal", "agents", agentId).path);
    return fs.exists(neutralPath);
  });
  return {
    stage,
    recommended: [...assignment.primary],
    installed,
    access: assignment.access,
    guidance: assignment.guidance,
  };
}

/** Infer the best neutral role agent ID for an implementation plan task prompt. */
export function inferRoleForTaskPrompt(prompt: string): string {
  const lower = prompt.toLowerCase();
  if (/\b(security|vuln|cve|auth|csrf|xss|injection|trust boundary|audit)\b/.test(lower)) {
    return "security-reviewer";
  }
  if (/\b(docs?|readme|guides?|changelog|documentation|backlog)\b/.test(lower)) {
    return "documentation-writer";
  }
  if (
    /\b(adapters?|claude-layout|codex-layout|cursor-layout|gemini-layout|copilot-layout)\b/.test(
      lower,
    )
  ) {
    return "adapter-engineer";
  }
  if (/\b(ui|dashboard|frontend|react|css|html|components?|layouts?|browser)\b/.test(lower)) {
    return "frontend-engineer";
  }
  if (/\b(bugs?|fix(?:es)?|reproduce|regression|root cause|diagnos\w*|crash)\b/.test(lower)) {
    return "bugfix-investigator";
  }
  if (
    /\b(tests?|specs?|vitest|jest|pytest|coverage|verify|verification|e2e|integration tests?)\b/.test(
      lower,
    )
  ) {
    return "test-engineer";
  }
  return "typescript-engineer";
}
