import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseWorkflowSession, type WorkflowSession } from "./human-approval.js";
import type { FileSystem } from "../core/types.js";

export interface WorkflowScope {
  /** Human-readable branch or scope label (e.g. `feat/auth`, `main`, `detached-a1b2c3d4e5f6`). */
  branch: string;
  /** Filesystem-safe directory key under `.aiw/workflows/<scopeKey>/`. */
  scopeKey: string;
  /** Whether the root is a linked Git worktree (`.git` is a `gitdir:` file). */
  isWorktree: boolean;
  /** How the scope was determined. */
  source: "env" | "explicit" | "git-branch" | "git-detached";
}

export interface ResolvedWorkflowFiles {
  sessionPath: string;
  ledgerPath: string;
  scope?: WorkflowScope;
  /** True when state resides under `.aiw/workflows/<scopeKey>/` rather than legacy `.aiw/workflow.yml`. */
  scoped: boolean;
  scopeDir?: string;
}

export interface ListedWorkflowSession {
  scopeKey: string;
  branch?: string;
  scoped: boolean;
  current: boolean;
  sessionPath: string;
  ledgerPath: string;
  session: WorkflowSession;
}

export const WORKFLOWS_DIR = "workflows";

/**
 * Convert a Git branch name or explicit scope name into a safe, readable directory key
 * under `.aiw/workflows/<scopeKey>/`. Rejects traversal segments and unsafe characters.
 */
export function branchToScopeKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Workflow scope name must be non-empty.");
  const normalized = trimmed
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\//g, "--")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (!normalized || normalized === "." || normalized === "..") {
    return `scope-${createHash("sha256").update(trimmed).digest("hex").slice(0, 12)}`;
  }
  if (normalized.length <= 100) return normalized;
  const suffix = createHash("sha256").update(trimmed).digest("hex").slice(0, 10);
  return `${normalized.slice(0, 89)}-${suffix}`;
}

function readGitHeadInfo(
  root: string,
): { branch: string; isWorktree: boolean; detached: boolean } | undefined {
  const dotGit = join(root, ".git");
  if (!existsSync(dotGit)) return undefined;
  let gitDir = dotGit;
  let isWorktree = false;
  try {
    const stat = statSync(dotGit);
    if (stat.isFile()) {
      const pointer = readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/i.exec(pointer);
      if (!match) return undefined;
      const target = match[1].trim();
      gitDir = isAbsolute(target) ? target : resolve(root, target);
      isWorktree = true;
    } else if (!stat.isDirectory()) {
      return undefined;
    }
    const headPath = join(gitDir, "HEAD");
    if (!existsSync(headPath)) return undefined;
    const head = readFileSync(headPath, "utf8").trim();
    if (head.startsWith("ref: refs/heads/")) {
      const branch = head.slice("ref: refs/heads/".length).trim();
      if (branch) return { branch, isWorktree, detached: false };
    }
    if (head.startsWith("ref: ")) {
      const refName = head.slice("ref: ".length).trim();
      if (refName) return { branch: refName, isWorktree, detached: false };
    }
    if (/^[0-9a-f]{7,64}$/i.test(head)) {
      return { branch: `detached-${head.slice(0, 12)}`, isWorktree, detached: true };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Detect the active workflow scope for a repository root.
 * Priority: explicit override -> `AIW_WORKFLOW_SCOPE` env var -> Git branch / worktree HEAD -> undefined (non-Git).
 */
export function detectWorkflowScope(
  root: string,
  explicitScope?: string,
): WorkflowScope | undefined {
  const chosenExplicit = explicitScope?.trim();
  if (chosenExplicit) {
    return {
      branch: chosenExplicit,
      scopeKey: branchToScopeKey(chosenExplicit),
      isWorktree: false,
      source: "explicit",
    };
  }
  const envScope = process.env.AIW_WORKFLOW_SCOPE?.trim();
  if (envScope) {
    return {
      branch: envScope,
      scopeKey: branchToScopeKey(envScope),
      isWorktree: false,
      source: "env",
    };
  }
  const gitHead = readGitHeadInfo(root);
  if (!gitHead) return undefined;
  return {
    branch: gitHead.branch,
    scopeKey: branchToScopeKey(gitHead.branch),
    isWorktree: gitHead.isWorktree,
    source: gitHead.detached ? "git-detached" : "git-branch",
  };
}

/**
 * Resolve the active workflow session and approval ledger paths for the current
 * Git branch/worktree (or legacy `.aiw/workflow.yml` outside Git / for pre-existing legacy state).
 */
export function resolveWorkflowFiles(
  aiw: string,
  fs: FileSystem,
  options: { root?: string; explicitScope?: string; forCreate?: boolean } = {},
): ResolvedWorkflowFiles {
  const root = options.root ?? dirname(aiw);
  const scope = detectWorkflowScope(root, options.explicitScope);
  const legacySession = join(aiw, "workflow.yml");
  const legacyLedger = join(aiw, "approvals.yml");

  if (!scope) {
    return {
      sessionPath: legacySession,
      ledgerPath: legacyLedger,
      scoped: false,
    };
  }

  const scopeDir = join(aiw, WORKFLOWS_DIR, scope.scopeKey);
  const scopedSession = join(scopeDir, "workflow.yml");
  const scopedLedger = join(scopeDir, "approvals.yml");

  if (fs.exists(scopedSession) || fs.exists(scopedLedger)) {
    return {
      sessionPath: scopedSession,
      ledgerPath: scopedLedger,
      scope,
      scoped: true,
      scopeDir,
    };
  }

  if (fs.exists(legacySession) || fs.exists(legacyLedger)) {
    if (!options.forCreate) {
      // Backward compatibility: pre-existing legacy `.aiw/workflow.yml` remains readable
      // unless it explicitly belongs to a different scopeKey.
      if (fs.exists(legacySession)) {
        try {
          const legacy = parseWorkflowSession(fs.read(legacySession));
          if (!legacy.scopeKey || legacy.scopeKey === scope.scopeKey) {
            return {
              sessionPath: legacySession,
              ledgerPath: legacyLedger,
              scope,
              scoped: false,
            };
          }
        } catch {
          return {
            sessionPath: legacySession,
            ledgerPath: legacyLedger,
            scope,
            scoped: false,
          };
        }
      } else {
        return {
          sessionPath: legacySession,
          ledgerPath: legacyLedger,
          scope,
          scoped: false,
        };
      }
    } else if (fs.exists(legacySession)) {
      // When starting a new workflow in a Git repo that has an existing legacy session
      // without a branch/scopeKey, preserve single-workflow guard if still active.
      try {
        const legacy = parseWorkflowSession(fs.read(legacySession));
        if (
          legacy.status === "active" &&
          (!legacy.scopeKey || legacy.scopeKey === scope.scopeKey)
        ) {
          return {
            sessionPath: legacySession,
            ledgerPath: legacyLedger,
            scope,
            scoped: false,
          };
        }
      } catch {
        // Fall through to scoped creation if legacy file is unreadable.
      }
    }
  }

  return {
    sessionPath: scopedSession,
    ledgerPath: scopedLedger,
    scope,
    scoped: true,
    scopeDir,
  };
}

/**
 * List all workflow sessions recorded across `.aiw/workflows/<scopeKey>/` and legacy `.aiw/workflow.yml`.
 */
export function listWorkflowSessions(
  aiw: string,
  fs: FileSystem,
  root?: string,
): ListedWorkflowSession[] {
  const currentResolved = resolveWorkflowFiles(aiw, fs, { root });
  const results: ListedWorkflowSession[] = [];

  const legacySession = join(aiw, "workflow.yml");
  if (fs.exists(legacySession)) {
    try {
      const session = parseWorkflowSession(fs.read(legacySession));
      results.push({
        scopeKey: session.scopeKey ?? "default",
        ...(session.branch ? { branch: session.branch } : {}),
        scoped: false,
        current: currentResolved.sessionPath === legacySession,
        sessionPath: legacySession,
        ledgerPath: join(aiw, "approvals.yml"),
        session,
      });
    } catch {
      // Ignore unreadable session files when listing.
    }
  }

  const workflowsDir = join(aiw, WORKFLOWS_DIR);
  if (fs.exists(workflowsDir) && fs.list) {
    for (const entry of (fs.list(workflowsDir) ?? []).sort()) {
      const scopeDir = join(workflowsDir, entry);
      const sessionPath = join(scopeDir, "workflow.yml");
      if (!fs.exists(sessionPath)) continue;
      try {
        const session = parseWorkflowSession(fs.read(sessionPath));
        results.push({
          scopeKey: entry,
          branch: session.branch ?? entry,
          scoped: true,
          current: currentResolved.sessionPath === sessionPath,
          sessionPath,
          ledgerPath: join(scopeDir, "approvals.yml"),
          session,
        });
      } catch {
        // Ignore unreadable session files when listing.
      }
    }
  }

  return results;
}
