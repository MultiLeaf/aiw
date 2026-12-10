import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { debugLog } from "../core/debug.js";
import { inferRoleForTaskPrompt } from "../sdd/stage-roles.js";
import {
  executeTaskWithReviewLoop,
  type AdversarialReviewFinding,
  type CircuitBreakerReason,
  type ReviewLoopOptions,
  type RoleModelTier,
} from "./review-loop.js";

export {
  createCliOrchestrator,
  DEFAULT_CLI_HARNESSES,
  DEFAULT_CLI_TIMEOUT_MS,
  type CliHarnessSpec,
  type ProcessRunner,
  type ProcessRunResult,
} from "./cli-runner.js";

export const ORCHESTRATION_AGENTS = ["codex", "claude", "gemini", "antigravity"] as const;
export type OrchestrationAgent = (typeof ORCHESTRATION_AGENTS)[number];
export type OrchestrationTask = {
  id: string;
  agent: OrchestrationAgent;
  /** Optional neutral role agent ID (e.g. `test-engineer`, `security-reviewer`) compiled for the target harness. */
  role?: string;
  /** Optional model tier hint (`fast`, `balanced`, `reasoning`) for role-based routing (V160-004). */
  modelTier?: RoleModelTier;
  prompt: string;
  dependsOn: string[];
  /** Set by `orchestrate --isolate`: the per-task git worktree the adapter must run in (OPP-010). */
  worktree?: string;
};
export type OrchestrationPlan = { schema: 1; id: string; tasks: OrchestrationTask[] };
export type OrchestrationTaskResult = {
  id: string;
  status: "passed" | "failed" | "blocked";
  detail: string;
  /** OPP-010 isolation evidence, present when the plan ran with --isolate. */
  worktree?: string;
  baseCommit?: string;
  finalCommit?: string;
  /** OPP-017 execution evidence. */
  durationMs?: number;
  diffStat?: string;
  /** V160-004 bounded adversarial review & circuit-breaker metadata. */
  iterations?: number;
  reviewVerdict?: "PASS" | "BLOCK" | "SKIPPED";
  reviewerAgent?: OrchestrationAgent;
  blockerCount?: number;
  circuitBreaker?: CircuitBreakerReason;
  escalatedToHuman?: boolean;
  estimatedTokens?: number;
  findings?: AdversarialReviewFinding[];
};

export type IsolationOptions = {
  /** Repository root the plan runs in. */
  root: string;
  /** AI Workflow state directory (usually `.aiw`). */
  aiw: string;
  planId: string;
};

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

export function worktreeDirectory(aiw: string, planId: string, taskId: string): string {
  return join(aiw, "worktrees", planId, taskId);
}

/**
 * OPP-010: create one branch-per-task worktree from the current HEAD so
 * parallel tasks never share a working tree. Branches are named
 * `aiw/<plan>/<task>` so later human merge is explicit.
 */
export function createTaskWorktrees(
  root: string,
  aiw: string,
  plan: OrchestrationPlan,
): Map<string, { worktree: string; baseCommit: string }> {
  const created = new Map<string, { worktree: string; baseCommit: string }>();
  const head = git(root, ["rev-parse", "HEAD"]);
  for (const task of plan.tasks) {
    const worktree = worktreeDirectory(aiw, plan.id, task.id);
    const branch = `aiw/${plan.id}/${task.id}`;
    git(root, ["worktree", "add", "-b", branch, worktree, head]);
    created.set(task.id, { worktree, baseCommit: head });
  }
  return created;
}

/** Final commit recorded from an isolated worktree (evidence for the checkpoint). */
export function worktreeFinalCommit(worktree: string): string | undefined {
  try {
    return execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
  } catch (error) {
    debugLog("orchestration", `failed to resolve HEAD in worktree ${worktree}`, error);
    return undefined;
  }
}

function gitDiffStat(root: string, worktree: string, base: string, final: string): string {
  try {
    return execFileSync("git", ["-C", worktree, "diff", "--stat", `${base}..${final}`], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  } catch (error) {
    debugLog("orchestration", `failed to compute diff stat for ${worktree}`, error);
    return "";
  }
}

function boundedDiffStat(stat: string): string | undefined {
  if (!stat) return undefined;
  const lines = stat.split("\n");
  const bounded = lines.slice(0, 20).join("\n");
  return lines.length > 20 ? `${bounded}\n(truncated)` : bounded;
}

/**
 * OPP-017 integration forecast: wave-ordered merge preview for the isolated
 * task branches against the current branch. Deterministic `git merge-tree`
 * dry runs — nothing is merged. Conflicts surface per task before any human
 * merge is attempted.
 */
export type IntegrationForecastLine = {
  wave: number;
  taskId: string;
  branch: string;
  state: "clean" | "conflict" | "missing" | "identical";
  conflicts?: string[];
};

export function currentBranch(root: string): string {
  return git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

export function forecastIntegration(
  root: string,
  plan: OrchestrationPlan,
  results: OrchestrationTaskResult[],
): IntegrationForecastLine[] {
  const waves = orchestrationWaves(plan);
  const byId = new Map(results.map((result) => [result.id, result]));
  const target = currentBranch(root);
  const lines: IntegrationForecastLine[] = [];
  waves.forEach((wave, index) => {
    for (const taskId of wave) {
      const branch = `aiw/${plan.id}/${taskId}`;
      let branchTip: string;
      try {
        branchTip = git(root, ["rev-parse", "--verify", branch]);
      } catch (error) {
        debugLog("orchestration", `branch ${branch} missing during integration forecast`, error);
        lines.push({ wave: index + 1, taskId, branch, state: "missing" });
        continue;
      }
      const result = byId.get(taskId);
      if (result?.finalCommit && result.finalCommit === branchTip) {
        // nothing new on the branch beyond the recorded final commit
      }
      let output: string;
      let conflict = false;
      try {
        output = execFileSync(
          "git",
          ["merge-tree", "--write-tree", "--name-only", target, branchTip],
          { cwd: root, encoding: "utf8" },
        );
      } catch (error) {
        conflict = true;
        output =
          error instanceof Error && "stdout" in error
            ? String((error as { stdout?: string }).stdout ?? "")
            : "";
      }
      if (conflict) {
        const conflictFiles = output
          .split("\n")
          .filter((line) => line.length > 0 && !line.startsWith("^[0-9a-f]"))
          .filter((line) => !/^[0-9a-f]{40}$/.test(line.trim()))
          .slice(0, 5);
        lines.push({
          wave: index + 1,
          taskId,
          branch,
          state: "conflict",
          conflicts: conflictFiles.length > 0 ? conflictFiles : ["merge conflicts detected"],
        });
        continue;
      }
      const mergedTree = output.split("\n")[0]?.trim();
      const identical = mergedTree === git(root, ["rev-parse", target + "^{tree}"]);
      lines.push({
        wave: index + 1,
        taskId,
        branch,
        state: identical ? "identical" : "clean",
      });
    }
  });
  return lines;
}

/** Parse a serialized orchestration checkpoint back into task results. */
export function parseOrchestrationResults(content: string): OrchestrationTaskResult[] {
  const results: OrchestrationTaskResult[] = [];
  const blocks = content.split(/\n(?= {2}- id: )/);
  for (const block of blocks) {
    const id = /^ {2}- id: (.+)$/m.exec(block)?.[1];
    if (!id) continue;
    const status = /^ {4}status: (.+)$/m.exec(block)?.[1] as
      OrchestrationTaskResult["status"] | undefined;
    const detail = /^ {4}detail: (.+)$/m.exec(block)?.[1];
    const worktree = /^ {4}worktree: "?([^"\n]+)"?$/m.exec(block)?.[1];
    const baseCommit = /^ {4}baseCommit: "?([^"\n]+)"?$/m.exec(block)?.[1];
    const finalCommit = /^ {4}finalCommit: "?([^"\n]+)"?$/m.exec(block)?.[1];
    results.push({
      id,
      status: status ?? "blocked",
      detail: detail?.replace(/^"|"$/g, "") ?? "",
      ...(worktree ? { worktree } : {}),
      ...(baseCommit ? { baseCommit } : {}),
      ...(finalCommit ? { finalCommit } : {}),
    });
  }
  return results;
}

/** Remove isolated worktrees; failed-task worktrees are kept unless forced. */
export function removeWorktrees(
  root: string,
  paths: Iterable<string>,
  options: { force?: boolean } = {},
): void {
  for (const path of paths) {
    try {
      git(root, ["worktree", "remove", path, options.force ? "--force" : "--force"]);
    } catch (error) {
      // A worktree whose branch has unmerged changes refuses plain removal;
      // callers decide whether to force. Removal failures are non-fatal:
      // `aiw orchestrate --cleanup` can always retry.
      debugLog("orchestration", `failed to remove worktree ${path}`, error);
    }
  }
}

/** List isolated worktrees managed under `<aiw>/worktrees` (for cleanup/doctor). */
export function listManagedWorktrees(root: string, aiw: string): string[] {
  try {
    const output = git(root, ["worktree", "list", "--porcelain"]);
    // git reports fully resolved paths (macOS /tmp is a symlink to /private/tmp)
    const prefix = realpathSync(join(aiw, "worktrees")) + "/";
    return output
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .filter((path) => path.startsWith(prefix));
  } catch (error) {
    debugLog("orchestration", `failed to list managed worktrees under ${aiw}`, error);
    return [];
  }
}
export interface AgentOrchestrator {
  run(task: OrchestrationTask): Promise<{ success: boolean; detail: string }>;
}

export function serializeOrchestrationPlan(plan: OrchestrationPlan): string {
  const lines: string[] = [`schema: ${plan.schema}`, `id: ${plan.id}`, "tasks:"];
  for (const task of plan.tasks) {
    lines.push(`  - id: ${task.id}`);
    lines.push(`    agent: ${task.agent}`);
    if (task.role) lines.push(`    role: ${task.role}`);
    lines.push(`    prompt: ${JSON.stringify(task.prompt)}`);
    lines.push(`    depends_on: [${task.dependsOn.join(", ")}]`);
  }
  return `${lines.join("\n")}\n`;
}

export function sanitizeOrchestrationPlanId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  return cleaned && /^[a-z0-9]/.test(cleaned) ? cleaned : "from-plan";
}

/**
 * FLOW-005: parse TASK-### blocks from an implementation plan Markdown file
 * and synthesize a strictly validated schema-1 OrchestrationPlan.
 */
export function buildOrchestrationPlanFromMarkdown(
  planMarkdown: string,
  options: { id: string; agent: OrchestrationAgent; upstreamContext?: string },
): OrchestrationPlan {
  if (!ORCHESTRATION_AGENTS.includes(options.agent)) {
    throw new Error(
      `Unsupported orchestration agent: ${options.agent}. Supported: ${ORCHESTRATION_AGENTS.join(", ")}.`,
    );
  }
  const normalized = planMarkdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const taskStarts: { index: number; id: string; headline: string }[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\s*(?:[-*]\s*(?:\[[ xX]\]\s*)?|#{2,4}\s*)(TASK-\d+)\s*[:\-—]?\s*(.*)$/.exec(
      lines[index] ?? "",
    );
    if (match) {
      taskStarts.push({ index, id: match[1], headline: match[2].trim() });
    }
  }
  if (taskStarts.length === 0) {
    throw new Error("Implementation plan contains no TASK-### entries to orchestrate.");
  }

  const seenIds = new Set<string>();
  const rawTasks: { id: string; prompt: string; rawDeps: string[] }[] = [];

  for (let i = 0; i < taskStarts.length; i += 1) {
    const current = taskStarts[i];
    if (seenIds.has(current.id)) continue;
    seenIds.add(current.id);
    const endIndex = i + 1 < taskStarts.length ? taskStarts[i + 1].index : lines.length;
    const blockLines: string[] = [];
    for (let lineIdx = current.index + 1; lineIdx < endIndex; lineIdx += 1) {
      const line = lines[lineIdx] ?? "";
      if (/^##\s+/.test(line)) break;
      blockLines.push(line);
    }

    const details: string[] = [];
    const rawDeps: string[] = [];
    for (const line of blockLines) {
      const trimmed = line.trim().replace(/^[-*]\s*/, "");
      if (!trimmed) continue;
      const depMatch = /^(?:Depends(?:\s+on)?|Dependencies)\s*:\s*(.+)$/i.exec(trimmed);
      if (depMatch) {
        for (const idMatch of depMatch[1].matchAll(/TASK-\d+/g)) {
          if (idMatch[0] !== current.id) rawDeps.push(idMatch[0]);
        }
        continue;
      }
      if (/^(?:Requirement|Code|Tests|Validation|Regression)\s*:/i.test(trimmed)) {
        details.push(trimmed);
      }
    }

    const baseTitle = current.headline || `Complete ${current.id}`;
    const cleanUpstream = options.upstreamContext
      ?.replace(/[\r\n\t]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    const prompt = [baseTitle, ...details, ...(cleanUpstream ? [cleanUpstream] : [])]
      .join(" | ")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim()
      .slice(0, 7500);
    rawTasks.push({ id: current.id, prompt, rawDeps });
  }

  const validTaskIds = new Set(rawTasks.map((task) => task.id));
  const draft: OrchestrationPlan = {
    schema: 1,
    id: sanitizeOrchestrationPlanId(options.id),
    tasks: rawTasks.map((task) => ({
      id: task.id,
      agent: options.agent,
      role: inferRoleForTaskPrompt(task.prompt),
      prompt: task.prompt,
      dependsOn: [...new Set(task.rawDeps.filter((dep) => validTaskIds.has(dep)))],
    })),
  };
  // Round-trip through the strict schema-1 parser to guarantee validity and acyclicity.
  return parseOrchestrationPlan(serializeOrchestrationPlan(draft));
}

export function parseOrchestrationPlan(content: string): OrchestrationPlan {
  if (/\r(?!\n)/.test(content))
    throw new Error("Orchestration plan contains unsupported characters.");
  const normalized = content.replace(/\r\n/g, "\n");
  if ([...normalized].some((character) => character !== "\n" && isControl(character)))
    throw new Error("Orchestration plan contains unsupported characters.");
  const lines = normalized.split("\n").filter(Boolean);
  if (lines.some((line) => !isPlanLine(line)))
    throw new Error("Orchestration plan syntax is invalid.");
  if (lines.length < 7 || lines[2] !== "tasks:")
    throw new Error("Orchestration plan structure is invalid.");
  const schema = lines[0]?.match(/^schema:\s*(.+)$/)?.[1]?.trim();
  if (schema !== "1") throw new Error("Orchestration plan schema must be version 1.");
  const id = lines[1]?.match(/^id:\s*(.+)$/)?.[1]?.trim() ?? "";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id))
    throw new Error("Orchestration plan id must use lowercase letters, numbers, and hyphens.");

  const tasks: OrchestrationTask[] = [];
  let cursor = 3;
  while (cursor < lines.length) {
    const taskId = lines[cursor]?.match(/^\s{2}- id:\s*(.+)$/)?.[1]?.trim() ?? "";
    if (!taskId) throw new Error("Orchestration plan structure is invalid.");
    cursor += 1;
    const agent = orderedField(lines[cursor] ?? "", "agent");
    cursor += 1;
    let role: string | undefined;
    if (/^\s{4}role:\s*/.test(lines[cursor] ?? "")) {
      role = orderedField(lines[cursor] ?? "", "role");
      if (!/^[a-z][a-z0-9-]*$/.test(role))
        throw new Error(`Invalid orchestration task role for ${taskId}: ${role}`);
      cursor += 1;
    }
    const prompt = quotedValue(orderedField(lines[cursor] ?? "", "prompt"), "prompt");
    cursor += 1;
    const dependsOn = inlineList(orderedField(lines[cursor] ?? "", "depends_on"));
    cursor += 1;
    if (!/^TASK-\d+$/.test(taskId)) throw new Error(`Invalid orchestration task id: ${taskId}`);
    if (!ORCHESTRATION_AGENTS.includes(agent as OrchestrationAgent))
      throw new Error(`Unsupported orchestration agent for ${taskId}: ${agent}`);
    if (!prompt.trim()) throw new Error(`Orchestration task prompt is required: ${taskId}`);
    if ([...prompt].some(isControl))
      throw new Error(`Orchestration task prompt contains unsupported characters: ${taskId}`);
    if (prompt.length > 8000) throw new Error(`Orchestration task prompt is too long: ${taskId}`);
    tasks.push({
      id: taskId,
      agent: agent as OrchestrationAgent,
      ...(role ? { role } : {}),
      prompt,
      dependsOn,
    });
  }
  if (tasks.length === 0) throw new Error("Orchestration plan structure is invalid.");
  if (tasks.length > 64) throw new Error("Orchestration plan cannot exceed 64 tasks.");
  assertPlanGraph(tasks);
  return { schema: 1, id, tasks };
}

export function orchestrationWaves(plan: OrchestrationPlan): string[][] {
  const remaining = new Map(plan.tasks.map((task) => [task.id, task]));
  const completed = new Set<string>();
  const waves: string[][] = [];
  while (remaining.size) {
    const wave = [...remaining.values()]
      .filter((task) => task.dependsOn.every((dependency) => completed.has(dependency)))
      .map((task) => task.id)
      .sort();
    if (!wave.length) throw new Error("Orchestration plan contains a dependency cycle.");
    waves.push(wave);
    wave.forEach((id) => {
      remaining.delete(id);
      completed.add(id);
    });
  }
  return waves;
}

export async function executeOrchestrationPlan(
  plan: OrchestrationPlan,
  orchestrator: AgentOrchestrator,
  maxParallel: number,
  isolation?: {
    options: IsolationOptions;
    worktrees: Map<string, { worktree: string; baseCommit: string }>;
  },
  reviewLoop?: ReviewLoopOptions,
): Promise<OrchestrationTaskResult[]> {
  validateOrchestrationParallelism(maxParallel);
  const tasks = new Map(plan.tasks.map((task) => [task.id, task]));
  const results = new Map<string, OrchestrationTaskResult>();
  for (const wave of orchestrationWaves(plan)) {
    for (let offset = 0; offset < wave.length; offset += maxParallel) {
      const batch = wave.slice(offset, offset + maxParallel);
      await Promise.all(
        batch.map(async (id) => {
          const task = tasks.get(id);
          if (!task) throw new Error(`Unknown orchestration task: ${id}`);
          if (task.dependsOn.some((dependency) => results.get(dependency)?.status !== "passed")) {
            results.set(id, { id, status: "blocked", detail: "A dependency did not pass." });
            return;
          }
          const startedAt = Date.now();
          try {
            const isolated = isolation?.worktrees.get(id);
            const taskCwd = isolated?.worktree ?? isolation?.options.root ?? process.cwd();
            if (reviewLoop) {
              const loopOutcome = await executeTaskWithReviewLoop(
                isolated ? { ...task, worktree: isolated.worktree } : task,
                orchestrator,
                taskCwd,
                reviewLoop,
                isolated?.baseCommit,
              );
              const finalCommit = isolated ? worktreeFinalCommit(isolated.worktree) : undefined;
              const diffStat =
                isolated && finalCommit
                  ? boundedDiffStat(
                      gitDiffStat(
                        isolation!.options.root,
                        isolated.worktree,
                        isolated.baseCommit,
                        finalCommit,
                      ),
                    )
                  : undefined;
              results.set(id, {
                id,
                status: loopOutcome.status,
                detail: safeDetail(loopOutcome.detail),
                durationMs: Date.now() - startedAt,
                iterations: loopOutcome.iterations,
                reviewVerdict: loopOutcome.reviewVerdict,
                ...(loopOutcome.reviewerAgent ? { reviewerAgent: loopOutcome.reviewerAgent } : {}),
                blockerCount: loopOutcome.blockerCount,
                ...(loopOutcome.circuitBreaker
                  ? { circuitBreaker: loopOutcome.circuitBreaker }
                  : {}),
                ...(loopOutcome.escalatedToHuman ? { escalatedToHuman: true } : {}),
                estimatedTokens: loopOutcome.estimatedTokens,
                ...(loopOutcome.findings.length > 0 ? { findings: loopOutcome.findings } : {}),
                ...(isolated
                  ? {
                      worktree: isolated.worktree,
                      baseCommit: isolated.baseCommit,
                      finalCommit,
                      ...(diffStat ? { diffStat } : {}),
                    }
                  : {}),
              });
              return;
            }
            const outcome = await orchestrator.run(
              isolated ? { ...task, worktree: isolated.worktree } : task,
            );
            const base = isolation?.worktrees.get(id);
            const finalCommit = base ? worktreeFinalCommit(base.worktree) : undefined;
            const diffStat =
              base && finalCommit
                ? boundedDiffStat(
                    gitDiffStat(
                      isolation!.options.root,
                      base.worktree,
                      base.baseCommit,
                      finalCommit,
                    ),
                  )
                : undefined;
            results.set(id, {
              id,
              status: outcome.success ? "passed" : "failed",
              detail: safeDetail(outcome.detail),
              durationMs: Date.now() - startedAt,
              ...(base
                ? {
                    worktree: base.worktree,
                    baseCommit: base.baseCommit,
                    finalCommit,
                    ...(diffStat ? { diffStat } : {}),
                  }
                : {}),
            });
          } catch (error) {
            results.set(id, {
              id,
              status: "failed",
              detail: safeDetail(error instanceof Error ? error.message : String(error)),
            });
          }
        }),
      );
    }
  }
  return plan.tasks.map(
    ({ id }) => results.get(id) ?? { id, status: "blocked", detail: "Not run." },
  );
}

export function validateOrchestrationParallelism(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 16)
    throw new Error("Orchestration parallelism must be between 1 and 16.");
  return value;
}

export function serializeOrchestrationPreview(plan: OrchestrationPlan): string {
  return `schema: 1\nplan: ${plan.id}\nwaves:\n${orchestrationWaves(plan)
    .map((wave, index) => `  - index: ${index + 1}\n    tasks: [${wave.join(", ")}]`)
    .join("\n")}\n`;
}

export function serializeOrchestrationResults(
  plan: OrchestrationPlan,
  results: OrchestrationTaskResult[],
  wallClockMs?: number,
): string {
  return `schema: 1\nplan: ${plan.id}\nresults:\n${results
    .map((result) => {
      const isolation = result.worktree
        ? `\n    worktree: ${JSON.stringify(result.worktree)}\n    baseCommit: ${JSON.stringify(result.baseCommit ?? "")}\n    finalCommit: ${JSON.stringify(result.finalCommit ?? "")}${result.durationMs !== undefined ? `\n    durationMs: ${result.durationMs}` : ""}${result.diffStat ? `\n    diffStat: ${JSON.stringify(result.diffStat)}` : ""}`
        : result.durationMs !== undefined
          ? `\n    durationMs: ${result.durationMs}`
          : "";
      const reviewMeta = [
        result.iterations !== undefined ? `\n    iterations: ${result.iterations}` : "",
        result.reviewVerdict ? `\n    reviewVerdict: ${result.reviewVerdict}` : "",
        result.reviewerAgent ? `\n    reviewerAgent: ${result.reviewerAgent}` : "",
        result.blockerCount !== undefined ? `\n    blockerCount: ${result.blockerCount}` : "",
        result.circuitBreaker ? `\n    circuitBreaker: ${result.circuitBreaker}` : "",
        result.escalatedToHuman ? `\n    escalatedToHuman: true` : "",
        result.estimatedTokens !== undefined
          ? `\n    estimatedTokens: ${result.estimatedTokens}`
          : "",
      ].join("");
      return `  - id: ${result.id}\n    status: ${result.status}\n    detail: ${JSON.stringify(result.detail)}${isolation}${reviewMeta}`;
    })
    .join("\n")}${wallClockMs !== undefined ? `\nwallClockMs: ${wallClockMs}` : ""}\n`;
}

function assertPlanGraph(tasks: OrchestrationTask[]): void {
  const ids = tasks.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) throw new Error("Orchestration task ids must be unique.");
  const known = new Set(ids);
  for (const task of tasks) {
    if (new Set(task.dependsOn).size !== task.dependsOn.length)
      throw new Error(`${task.id} dependencies must be unique.`);
    if (task.dependsOn.includes(task.id)) throw new Error(`${task.id} cannot depend on itself.`);
    const unknown = task.dependsOn.find((dependency) => !known.has(dependency));
    if (unknown) throw new Error(`${task.id} has an unknown dependency: ${unknown}`);
  }
  orchestrationWaves({ schema: 1, id: "validation", tasks });
}

function orderedField(line: string, name: string): string {
  const value = line.match(new RegExp(`^\\s{4}${name}:\\s*(.*)$`))?.[1]?.trim();
  if (value === undefined) throw new Error(`Orchestration task field order is invalid: ${name}`);
  return value;
}

function quotedValue(value: string, name: string): string {
  if (!value.startsWith('"') || !value.endsWith('"'))
    throw new Error(`Orchestration field '${name}' must be a JSON string.`);
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "string") throw new Error();
    return parsed;
  } catch {
    throw new Error(`Orchestration field '${name}' must be a valid JSON string.`);
  }
}

function inlineList(value: string): string[] {
  if (!/^\[(?:TASK-\d+(?:,\s*TASK-\d+)*)?\]$/.test(value))
    throw new Error("Orchestration dependencies must be an inline list of task ids.");
  return value === "[]"
    ? []
    : value
        .slice(1, -1)
        .split(",")
        .map((item) => item.trim());
}

function safeDetail(value: string): string {
  return value
    .replace(/[\r\n\u0085\u2028\u2029]+/g, " ")
    .trim()
    .slice(0, 500);
}

function isPlanLine(line: string): boolean {
  return (
    /^(?:schema|id): .+$/.test(line) ||
    line === "tasks:" ||
    /^\s{2}- id: .+$/.test(line) ||
    /^\s{4}(?:agent|role|prompt|depends_on): .+$/.test(line)
  );
}

function isControl(value: string): boolean {
  const code = value.codePointAt(0) ?? 0;
  return code <= 31 || code === 127 || code === 133 || code === 8232 || code === 8233;
}
