import { join, resolve } from "node:path";
import { resolveStageArtifact } from "../sdd/artifact-paths.js";
import { buildStageDigestContext, UPSTREAM_DIGEST_STAGES } from "../sdd/digest.js";
import { BlockingError, describeBlockingReason } from "../core/blocking-reasons.js";
import { assertSafeProjectPath } from "../core/files.js";
import {
  ORCHESTRATION_AGENTS,
  buildOrchestrationPlanFromMarkdown,
  createCliOrchestrator,
  createTaskWorktrees,
  currentBranch,
  executeOrchestrationPlan,
  forecastIntegration,
  listManagedWorktrees,
  parseOrchestrationPlan,
  parseOrchestrationResults,
  removeWorktrees,
  sanitizeOrchestrationPlanId,
  serializeOrchestrationPlan,
  serializeOrchestrationPreview,
  serializeOrchestrationResults,
  validateOrchestrationParallelism,
  type OrchestrationAgent,
} from "../orchestration/engine.js";
import type { CommandResult } from "../core/types.js";
import { installationRequired, parseNamedOptions, safeProjectFile } from "./shared.js";
import type { CommandContext } from "./types.js";
import { activeWorkflowId, approvalArtifactPath } from "../sdd/workflow-state.js";

export async function handleOrchestrate({
  args,
  root,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const executeCount = args.filter((arg) => arg === "--execute").length;
  if (executeCount > 1)
    return {
      exitCode: 1,
      error:
        "Usage: aiw orchestrate --plan=path [--execute] [--isolate] [--cleanup] [--max-parallel=number]",
    };
  const execute = executeCount === 1;
  const integrateRequested = args[1] === "integrate";
  if (integrateRequested) {
    const integrateParsed = parseNamedOptions(args.slice(2), ["plan"]);
    if (!integrateParsed?.plan)
      return { exitCode: 1, error: "Usage: aiw orchestrate integrate --plan=path" };
    const planPath = safeProjectFile(root, integrateParsed.plan, fs);
    const plan = parseOrchestrationPlan(fs.read(planPath));
    const checkpoint = join(aiw, `checkpoints/orchestration-${plan.id}.yml`);
    if (!fs.exists(checkpoint))
      throw new BlockingError(
        describeBlockingReason("orchestration_not_executed", {
          detail: `No checkpoint for plan ${plan.id} — the plan has not been executed yet.`,
        }),
      );
    const results = parseOrchestrationResults(fs.read(checkpoint));
    const forecast = forecastIntegration(root, plan, results);
    const lines = [`Integration forecast for plan ${plan.id} → ${currentBranch(root)}`];
    let conflicts = 0;
    for (const line of forecast) {
      if (line.state === "conflict") conflicts += 1;
      lines.push(
        line.state === "conflict"
          ? `wave ${line.wave} · ${line.taskId} (${line.branch}): CONFLICTS — ${(line.conflicts ?? []).join(", ")}`
          : line.state === "missing"
            ? `wave ${line.wave} · ${line.taskId}: branch missing (${line.branch})`
            : line.state === "identical"
              ? `wave ${line.wave} · ${line.taskId}: already integrated`
              : `wave ${line.wave} · ${line.taskId} (${line.branch}): clean merge`,
      );
    }
    lines.push(`conflicts: ${conflicts}`);
    const output = lines.join("\n");
    return conflicts > 0 ? { exitCode: 1, output, error: undefined } : { exitCode: 0, output };
  }
  const isolate = args.includes("--isolate");
  const cleanup = args.includes("--cleanup");
  const fromPlan = args.includes("--from-plan");
  if (fromPlan) {
    const force = args.includes("--force");
    const noDigests = args.includes("--no-digests");
    const fromPlanNamed = parseNamedOptions(
      args
        .slice(1)
        .filter((arg) => arg !== "--from-plan" && arg !== "--force" && arg !== "--no-digests"),
      ["source", "out", "agent", "id"],
    );
    if (!fromPlanNamed) {
      return {
        exitCode: 1,
        error:
          "Usage: aiw orchestrate --from-plan [--source=path] [--out=path] [--agent=codex|claude|gemini|antigravity] [--id=plan-id] [--no-digests] [--force]",
      };
    }
    const workflowId = activeWorkflowId(fs, aiw);
    const sourcePath = fromPlanNamed.source
      ? safeProjectFile(root, fromPlanNamed.source, fs)
      : resolveStageArtifact(fs, aiw, "plan", workflowId).path;
    if (!fs.exists(sourcePath)) {
      return {
        exitCode: 1,
        error: `Implementation plan not found at ${sourcePath}. Create one with \`aiw plan\` or pass --source=path.`,
      };
    }
    const manifestActive = fs
      .read(join(aiw, "manifest.yml"))
      .match(/^\s*active:\s*(.+)$/m)?.[1]
      ?.trim();
    const defaultAgent: OrchestrationAgent = ORCHESTRATION_AGENTS.includes(
      manifestActive as OrchestrationAgent,
    )
      ? (manifestActive as OrchestrationAgent)
      : "codex";
    const requestedAgent = fromPlanNamed.agent ?? defaultAgent;
    if (!ORCHESTRATION_AGENTS.includes(requestedAgent as OrchestrationAgent)) {
      return {
        exitCode: 1,
        error: `Unsupported orchestration agent: ${requestedAgent}. Supported: ${ORCHESTRATION_AGENTS.join(", ")}.`,
      };
    }
    const planId = fromPlanNamed.id
      ? sanitizeOrchestrationPlanId(fromPlanNamed.id)
      : sanitizeOrchestrationPlanId(workflowId ? `plan-${workflowId}` : "from-plan");
    const digestContext = noDigests
      ? undefined
      : buildStageDigestContext(
          aiw,
          fs,
          UPSTREAM_DIGEST_STAGES.implementation ?? [
            "specification",
            "technical-design",
            "plan",
            "diagnosis",
          ],
          (stage) => approvalArtifactPath(fs, aiw, stage) ?? undefined,
          480,
        );
    let drafted;
    try {
      drafted = buildOrchestrationPlanFromMarkdown(fs.read(sourcePath), {
        id: planId,
        agent: requestedAgent as OrchestrationAgent,
        ...(digestContext ? { upstreamContext: digestContext.inline } : {}),
      });
    } catch (error) {
      return { exitCode: 1, error: error instanceof Error ? error.message : String(error) };
    }
    const serialized = serializeOrchestrationPlan(drafted);
    if (!fromPlanNamed.out) {
      return { exitCode: 0, output: serialized.trimEnd() };
    }
    const destination = resolve(root, fromPlanNamed.out);
    assertSafeProjectPath(fs, root, destination);
    if (fs.exists(destination) && !force) {
      return {
        exitCode: 1,
        error: `Refusing to overwrite existing orchestration plan at ${fromPlanNamed.out}; rerun with --force to replace it.`,
      };
    }
    fs.write(destination, serialized);
    return {
      exitCode: 0,
      output: `Orchestration plan written to ${fromPlanNamed.out} (${drafted.tasks.length} task(s), agent: ${requestedAgent}). Preview with \`aiw orchestrate --plan=${fromPlanNamed.out}\`.`,
    };
  }
  if (cleanup) {
    const leaked = listManagedWorktrees(root, aiw);
    if (leaked.length === 0) return { exitCode: 0, output: "No managed worktrees to clean." };
    if (!execute)
      return {
        exitCode: 0,
        output: `Managed worktrees found:\n${leaked.map((path) => `- ${path}`).join("\n")}\nRe-run with --execute to remove them.`,
      };
    removeWorktrees(root, leaked, { force: true });
    return { exitCode: 0, output: `Removed ${leaked.length} managed worktree(s).` };
  }
  const named = args
    .slice(1)
    .filter((arg) => arg !== "--execute" && arg !== "--isolate" && arg !== "--cleanup");
  const parsed = parseNamedOptions(named, ["plan", "max-parallel", "runner", "timeout-ms"]);
  if (!parsed?.plan)
    return {
      exitCode: 1,
      error:
        "Usage: aiw orchestrate --plan=path [--execute] [--runner=cli] [--timeout-ms=ms] [--isolate] [--cleanup] [--max-parallel=number]",
    };
  if (parsed.runner !== undefined && parsed.runner !== "cli")
    return {
      exitCode: 1,
      error: `Unsupported orchestration runner: ${parsed.runner}. Supported: cli.`,
    };
  let timeoutMs: number | undefined;
  if (parsed["timeout-ms"] !== undefined) {
    if (!/^\d+$/.test(parsed["timeout-ms"]))
      return {
        exitCode: 1,
        error: "Orchestration --timeout-ms must be an integer in milliseconds.",
      };
    timeoutMs = Number(parsed["timeout-ms"]);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000)
      return { exitCode: 1, error: "Orchestration --timeout-ms must be between 1000 and 3600000." };
  }
  const planPath = safeProjectFile(root, parsed.plan, fs);
  const plan = parseOrchestrationPlan(fs.read(planPath));
  const maxParallel = validateOrchestrationParallelism(
    parsed["max-parallel"] === undefined ? 2 : Number(parsed["max-parallel"]),
  );
  if (!execute) return { exitCode: 0, output: serializeOrchestrationPreview(plan) };
  const orchestrator =
    services.orchestrator ??
    (parsed.runner === "cli" ? createCliOrchestrator({ root, timeoutMs }) : undefined);
  if (!orchestrator)
    return {
      exitCode: 1,
      error: "No multi-agent orchestrator is configured. Pass --runner=cli or inject an adapter.",
    };
  const checkpoint = join(aiw, `checkpoints/orchestration-${plan.id}.yml`);
  const reservation = `${checkpoint}.lock`;
  if (!fs.createExclusive)
    return { exitCode: 1, error: "The filesystem does not support atomic orchestration." };
  if (fs.exists(checkpoint) || !fs.createExclusive(reservation, "schema: 1\nstate: running\n"))
    return {
      exitCode: 1,
      error: `Orchestration checkpoint already exists; use a new plan id: ${checkpoint}`,
    };
  const wallClockStart = Date.now();
  try {
    const isolation = isolate
      ? {
          options: { root, aiw, planId: plan.id },
          worktrees: createTaskWorktrees(root, aiw, plan),
        }
      : undefined;
    const results = await executeOrchestrationPlan(plan, orchestrator, maxParallel, isolation);
    if (isolation) {
      const passedPaths = results
        .filter(({ status, worktree }) => status === "passed" && worktree)
        .map(({ worktree }) => worktree as string);
      removeWorktrees(root, passedPaths);
    }
    fs.write(checkpoint, serializeOrchestrationResults(plan, results, Date.now() - wallClockStart));
    const failed = results.filter(({ status }) => status !== "passed");
    return failed.length
      ? {
          exitCode: 1,
          error: `Orchestration finished with ${failed.length} failed or blocked tasks: ${checkpoint}`,
        }
      : { exitCode: 0, output: `Orchestration passed: ${checkpoint}` };
  } finally {
    fs.remove?.(reservation);
  }
}
