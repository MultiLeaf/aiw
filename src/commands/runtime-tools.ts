import { join, relative, resolve, sep } from "node:path";
import { stdin } from "node:process";
import { resolveStageArtifact } from "../artifact-paths.js";
import { BlockingError, describeBlockingReason } from "../blocking-reasons.js";
import { debugLog } from "../debug.js";
import { harvestApprovalObservations, monitorSession } from "../eval/monitor.js";
import { assertSafeProjectPath } from "../files.js";
import { createEmptyStore, parseProposalStore, serializeProposalStore } from "../eval/proposals.js";
import {
  HEARTBEAT_STATE_PATH,
  HEARTBEAT_TTL_SECONDS,
  HEARTBEAT_WARN_SECONDS,
  describeHeartbeatOutcome,
  emptyHeartbeatState,
  parseHeartbeatState,
  recordBeat,
  serializeHeartbeatCheckpoint,
  serializeHeartbeatState,
  validateHeartbeatThresholds,
} from "../heartbeat.js";
import {
  HOOK_HARNESS_TARGETS,
  inspectHarnessHooks,
  installHarnessHooks,
  normalizeHookTarget,
} from "../hook-installer.js";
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
} from "../orchestration.js";
import {
  createPluginScaffold,
  validatePluginDirectory,
  writePluginScaffold,
} from "../plugin-sdk.js";
import { saveSettingsSection } from "../settings.js";
import {
  DEFAULT_TELEMETRY_CONFIG,
  TELEMETRY_BUFFER_CAP,
  TELEMETRY_BUFFER_FILE,
  ensureTelemetryBufferIgnored,
  loadTelemetryConfig,
  purgeTelemetryBuffer,
  readTelemetryBuffer,
  serializeTelemetryMapping,
  summarizeTelemetryEvents,
} from "../telemetry.js";
import type { CommandResult, FileSystem } from "../types.js";
import {
  mergeImportedEvents,
  parseAntigravityTranscript,
  parseClaudeCodeTranscript,
  parseCodexSession,
  parseGeminiTranscript,
  parsePiSession,
  type ImportSource,
  type ImportedUsageEvent,
} from "../usage-import.js";
import {
  USAGE_SIDECAR_PATH,
  parseUsageSidecar,
  serializeUsageSidecar,
  serializeUsageSidecarSummary,
  summarizeUsageSidecar,
} from "../usage-sidecar.js";
import { installationRequired, parseNamedOptions, readStdin, safeProjectFile } from "./shared.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { activeWorkflowId } from "./workflow-state.js";

async function handleUi({ args, root, aiw, fs, services }: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const parsed = parseNamedOptions(args.slice(1), ["port"]);
  if (!parsed || (parsed.port !== undefined && !/^\d+$/.test(parsed.port)))
    return { exitCode: 1, error: "Usage: aiw ui [--port=number]" };
  const port = parsed.port === undefined ? 0 : Number(parsed.port);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
    return { exitCode: 1, error: "Dashboard port must be between 0 and 65535." };
  if (!services.dashboard) return { exitCode: 1, error: "Dashboard service is unavailable." };
  const dashboard = await services.dashboard.start(root, port);
  return { exitCode: 0, output: `AI Workflow dashboard: ${dashboard.url}` };
}

async function handleOrchestrate({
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
    const fromPlanNamed = parseNamedOptions(
      args.slice(1).filter((arg) => arg !== "--from-plan" && arg !== "--force"),
      ["source", "out", "agent", "id"],
    );
    if (!fromPlanNamed) {
      return {
        exitCode: 1,
        error:
          "Usage: aiw orchestrate --from-plan [--source=path] [--out=path] [--agent=codex|claude|gemini|antigravity] [--id=plan-id] [--force]",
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
    let drafted;
    try {
      drafted = buildOrchestrationPlanFromMarkdown(fs.read(sourcePath), {
        id: planId,
        agent: requestedAgent as OrchestrationAgent,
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

function handleTelemetry({ args, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const usage =
    "Usage: aiw telemetry <status|show|summary|purge|enable|disable> [--verbose] [--json] [--with-usage] [--commands=include|exclude] [--outcomes=include|exclude]";
  const action = args[1];
  if (!action) return { exitCode: 1, error: usage };
  const telemetryConfig = loadTelemetryConfig(fs, aiw);
  const actionArgs = args
    .slice(2)
    .filter((arg) => arg !== "--verbose" && arg !== "--json" && arg !== "--with-usage");
  const verbose = args.includes("--verbose");
  const jsonOutput = args.includes("--json");
  const withUsage = args.includes("--with-usage");
  if (action === "summary") {
    if (actionArgs.length !== 0) return { exitCode: 1, error: usage };
    const buffered = readTelemetryBuffer(fs, aiw);
    const summary = summarizeTelemetryEvents(buffered);
    const sidecarPath = join(aiw, USAGE_SIDECAR_PATH);
    const usageSummary =
      withUsage && fs.exists(sidecarPath)
        ? summarizeUsageSidecar(parseUsageSidecar(fs.read(sidecarPath)))
        : undefined;
    if (jsonOutput) {
      return {
        exitCode: 0,
        output: JSON.stringify(
          {
            enabled: telemetryConfig.enabled,
            telemetry: summary,
            ...(withUsage ? { usage: usageSummary ?? null } : {}),
          },
          null,
          2,
        ),
      };
    }
    const pct = (rate: number): string => `${(rate * 100).toFixed(1)}%`;
    const lines = [
      `Telemetry summary (${telemetryConfig.enabled ? "enabled" : "disabled"}): ${summary.total}/${summary.cap} events`,
      `Outcomes: ${summary.success} success, ${summary.failure} failure (success rate ${pct(summary.successRate)})`,
    ];
    if (summary.topCommands.length > 0) {
      lines.push("Top commands:");
      for (const item of summary.topCommands.slice(0, 10)) {
        lines.push(
          `- ${item.command}: ${item.total} total (${item.success} success, ${item.failure} failure)`,
        );
      }
    }
    if (summary.friction.length > 0) {
      lines.push("Friction (commands with failures):");
      for (const item of summary.friction.slice(0, 10)) {
        lines.push(
          `- ${item.command}: ${item.failure}/${item.total} failed (${pct(item.failureRate)})`,
        );
      }
    } else if (summary.total > 0) {
      lines.push("Friction: none (0 failed commands in local buffer).");
    }
    if (withUsage) {
      lines.push("");
      lines.push("Usage sidecar (local project ledger — never sent with anonymous telemetry):");
      lines.push(
        usageSummary
          ? serializeUsageSidecarSummary(usageSummary)
          : "No usage sidecar entries recorded yet.",
      );
    }
    return { exitCode: 0, output: lines.join("\n") };
  }
  if (action === "purge") {
    if (actionArgs.length !== 0) return { exitCode: 1, error: usage };
    const before = readTelemetryBuffer(fs, aiw).length;
    purgeTelemetryBuffer(fs, aiw);
    return {
      exitCode: 0,
      output: `Telemetry buffer purged (${before} event${before === 1 ? "" : "s"} removed). Telemetry remains ${telemetryConfig.enabled ? "enabled" : "disabled"}.`,
    };
  }
  if (action === "show") {
    if (actionArgs.length !== 0 || jsonOutput || withUsage) return { exitCode: 1, error: usage };
    const buffered = readTelemetryBuffer(fs, aiw);
    const byCommand = new Map<string, { success: number; failure: number }>();
    for (const event of buffered) {
      const key = event.command ?? "unknown";
      const entry = byCommand.get(key) ?? { success: 0, failure: 0 };
      if (event.outcome === "failure") entry.failure += 1;
      else entry.success += 1;
      byCommand.set(key, entry);
    }
    const lines = [
      `Telemetry is ${telemetryConfig.enabled ? "enabled" : "disabled"}.`,
      `Buffered events: ${buffered.length}/${TELEMETRY_BUFFER_CAP} (.aiw/${TELEMETRY_BUFFER_FILE}).`,
    ];
    if (buffered.length > 0) {
      lines.push("By command:");
      for (const [command, { success, failure }] of [...byCommand].sort((a, b) =>
        a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
      ))
        lines.push(`- ${command}: ${success} success, ${failure} failure`);
    }
    if (verbose && buffered.length > 0) {
      lines.push("Events:");
      lines.push(...buffered.map((event) => `- ${JSON.stringify(event)}`));
    }
    if (!telemetryConfig.enabled)
      lines.push(
        "Note: telemetry is disabled, so no new events are recorded; the buffer keeps previously collected events until purged.",
      );
    return { exitCode: 0, output: lines.join("\n") };
  }
  if (action === "status") {
    if (actionArgs.length !== 0 || jsonOutput || withUsage) return { exitCode: 1, error: usage };
    const config = telemetryConfig;
    const buffered = verbose ? readTelemetryBuffer(fs, aiw) : undefined;
    return {
      exitCode: 0,
      output:
        `Telemetry is ${config.enabled ? "enabled" : "disabled"}. Command collection: ${config.includeCommand ? "included" : "excluded"}. Outcome collection: ${config.includeOutcome ? "included" : "excluded"}.` +
        (buffered !== undefined
          ? `\nLocal buffer: ${buffered.length} event${buffered.length === 1 ? "" : "s"} (cap ${TELEMETRY_BUFFER_CAP}, .aiw/${TELEMETRY_BUFFER_FILE}).` +
            (buffered.length > 0
              ? `\n${buffered.map((event) => `- ${JSON.stringify(event)}`).join("\n")}`
              : "")
          : ""),
    };
  }
  if (action === "disable") {
    if (actionArgs.length !== 0 || jsonOutput || withUsage) return { exitCode: 1, error: usage };
    purgeTelemetryBuffer(fs, aiw);
    saveSettingsSection(fs, aiw, "telemetry", serializeTelemetryMapping(DEFAULT_TELEMETRY_CONFIG));
    return { exitCode: 0, output: "Telemetry disabled." };
  }
  if (action === "enable") {
    if (jsonOutput || withUsage) return { exitCode: 1, error: usage };
    const options = args.slice(2).filter((arg) => arg !== "--verbose");
    if (
      options.some((option) => !/^--(?:commands|outcomes)=(?:include|exclude)$/.test(option)) ||
      new Set(options.map((option) => option.slice(0, option.indexOf("=")))).size !== options.length
    )
      return { exitCode: 1, error: usage };
    const privacyValue = (name: string): boolean => !options.includes(`--${name}=exclude`);
    ensureTelemetryBufferIgnored(fs, aiw);
    saveSettingsSection(
      fs,
      aiw,
      "telemetry",
      serializeTelemetryMapping({
        schema: 1,
        enabled: true,
        includeCommand: privacyValue("commands"),
        includeOutcome: privacyValue("outcomes"),
      }),
    );
    return { exitCode: 0, output: "Telemetry enabled with explicit privacy preferences." };
  }
  return {
    exitCode: 1,
    error: usage,
  };
}

function handlePlugin({ args, root, fs }: CommandContext): CommandResult {
  const usage =
    "Usage: aiw plugin create --directory=path --id=owner/name --version=1.0.0 --description=text | aiw plugin validate --directory=path";
  const action = args[1];
  const options = args.slice(2);
  if (action === "create") {
    const allowed = ["directory", "id", "version", "description"];
    const parsed = parseNamedOptions(options, allowed);
    if (!parsed || allowed.some((name) => !parsed[name])) return { exitCode: 1, error: usage };
    const scaffold = createPluginScaffold(root, parsed.directory, {
      id: parsed.id,
      version: parsed.version,
      description: parsed.description,
    });
    writePluginScaffold(fs, scaffold);
    return { exitCode: 0, output: `Plugin scaffold created: ${scaffold.root}` };
  }
  if (action === "validate") {
    const parsed = parseNamedOptions(options, ["directory"]);
    if (!parsed?.directory) return { exitCode: 1, error: usage };
    const contract = validatePluginDirectory(fs, root, parsed.directory);
    return {
      exitCode: 0,
      output: `Plugin package is valid: ${contract.id}@${contract.version}`,
    };
  }
  return { exitCode: 1, error: usage };
}

function inferTranscriptSource(
  transcriptPath: string,
  declaredSource?: string,
): ImportSource | undefined {
  const normalized = declaredSource?.trim().toLowerCase();
  if (normalized === "claude-code" || normalized === "claude") return "claude-code";
  if (normalized === "antigravity" || normalized === "agy") return "antigravity";
  if (normalized === "gemini") return "gemini";
  if (normalized === "pi") return "pi";
  if (normalized === "codex") return "codex";
  const lower = transcriptPath.toLowerCase();
  if (lower.includes("antigravity")) return "antigravity";
  if (lower.includes(".claude")) return "claude-code";
  if (lower.includes(".pi/")) return "pi";
  if (lower.includes(".codex")) return "codex";
  if (lower.includes(".gemini")) return "gemini";
  return undefined;
}

function importTranscriptBestEffort(
  fs: FileSystem,
  aiw: string,
  root: string,
  transcriptPath: string,
  declaredSource?: string,
): number {
  if (!fs.exists(transcriptPath)) return 0;
  const source = inferTranscriptSource(transcriptPath, declaredSource);
  if (!source) return 0;
  const content = fs.read(transcriptPath);
  let events: ImportedUsageEvent[];
  if (source === "claude-code") events = parseClaudeCodeTranscript(content);
  else if (source === "antigravity") events = parseAntigravityTranscript(content);
  else if (source === "gemini") events = parseGeminiTranscript(content);
  else if (source === "pi") events = parsePiSession(content);
  else events = parseCodexSession(content, root) ?? [];
  if (events.length === 0) return 0;
  const sidecarPath = join(aiw, USAGE_SIDECAR_PATH);
  const existing = fs.exists(sidecarPath) ? parseUsageSidecar(fs.read(sidecarPath)) : [];
  const merged = mergeImportedEvents(existing, events);
  if (merged.imported > 0) fs.write(sidecarPath, serializeUsageSidecar(merged.ledger));
  return merged.imported;
}

async function handleHeartbeat({ args, root, aiw, fs }: CommandContext): Promise<CommandResult> {
  const jsonOutput = args.includes("--json");
  const optionArgs = args.slice(1).filter((arg) => arg !== "--json");
  const parsed = parseNamedOptions(optionArgs, ["session", "warn", "ttl", "transcript", "source"]);
  if (!parsed)
    return {
      exitCode: 1,
      error:
        "Usage: aiw heartbeat --session=id [--warn=seconds] [--ttl=seconds] [--transcript=path] [--source=harness] [--json]",
    };
  const warnSeconds = parsed.warn === undefined ? HEARTBEAT_WARN_SECONDS : Number(parsed.warn);
  const ttlSeconds = parsed.ttl === undefined ? HEARTBEAT_TTL_SECONDS : Number(parsed.ttl);
  try {
    validateHeartbeatThresholds(warnSeconds, ttlSeconds);
  } catch (error) {
    return { exitCode: 1, error: (error as Error).message };
  }
  let session = parsed.session;
  let transcriptPath = parsed.transcript;
  let payloadSource = parsed.source;
  let effectiveRoot = root;
  let effectiveAiw = aiw;
  if (!session && !stdin.isTTY) {
    // Harness hooks deliver a JSON payload on stdin (Claude Code, Antigravity, Gemini, Cursor, Pi, OpenCode, Codex).
    try {
      const raw = await readStdin();
      if (raw.trim().length > 0) {
        const payload: unknown = JSON.parse(raw);
        if (payload && typeof payload === "object") {
          const record = payload as Record<string, unknown>;
          if (!session) {
            const candidate =
              record.session_id ??
              record.conversationId ??
              record.conversation_id ??
              record.sessionID ??
              record["thread-id"];
            if (typeof candidate === "string" && candidate.trim().length > 0) session = candidate;
          }
          if (!transcriptPath) {
            const candidate = record.transcript_path ?? record.transcriptPath;
            if (typeof candidate === "string" && candidate.trim().length > 0)
              transcriptPath = candidate;
          }
          if (!payloadSource && typeof record.source === "string") payloadSource = record.source;
          if (
            !fs.exists(join(effectiveAiw, "manifest.yml")) &&
            typeof record.cwd === "string" &&
            fs.exists(join(record.cwd, ".aiw", "manifest.yml"))
          ) {
            effectiveRoot = record.cwd;
            effectiveAiw = join(record.cwd, ".aiw");
          }
        }
      }
    } catch (error) {
      debugLog("telemetry", "heartbeat stdin payload could not be parsed", error);
    }
  }
  if (!fs.exists(join(effectiveAiw, "manifest.yml"))) return installationRequired();
  if (!session)
    return {
      exitCode: 1,
      error:
        "A session id is required: pass --session=id or pipe a harness hook JSON payload on stdin.",
    };
  const statePath = join(effectiveAiw, HEARTBEAT_STATE_PATH);
  const state = fs.exists(statePath)
    ? parseHeartbeatState(fs.read(statePath))
    : emptyHeartbeatState();
  const { state: nextState, outcome } = recordBeat(
    state,
    session,
    new Date(),
    warnSeconds,
    ttlSeconds,
  );
  fs.write(statePath, serializeHeartbeatState(nextState));
  const lines = [describeHeartbeatOutcome(outcome)];
  if (transcriptPath) {
    try {
      const imported = importTranscriptBestEffort(
        fs,
        effectiveAiw,
        effectiveRoot,
        transcriptPath,
        payloadSource,
      );
      if (imported > 0)
        lines.push(`usage: imported ${imported} measured event(s) into usage-sidecar.yml`);
    } catch (error) {
      debugLog("telemetry", "heartbeat best-effort transcript import failed", error);
    }
  }
  // REQ-003 wiring: a new session is the boundary where the previous
  // session's rejections become monitor occurrences. Monitor failures
  // must never break the heartbeat.
  if (outcome.decision === "session-start") {
    try {
      const ledgerPath = join(effectiveAiw, "approvals.yml");
      if (fs.exists(ledgerPath)) {
        const artifacts = harvestApprovalObservations(fs.read(ledgerPath));
        if (artifacts.length > 0) {
          const proposalsPath = join(effectiveAiw, "proposals.yml");
          const store = fs.exists(proposalsPath)
            ? parseProposalStore(fs.read(proposalsPath))
            : createEmptyStore();
          const { surfaced } = monitorSession(store, artifacts);
          fs.write(proposalsPath, serializeProposalStore(store));
          if (surfaced.length > 0)
            lines.push(
              `monitor: ${surfaced.length} recurring pattern(s) crossed the proposal threshold — run aiw proposals list`,
            );
        }
      }
    } catch (error) {
      // observation is best-effort; heartbeat stays authoritative
      debugLog("telemetry", "heartbeat session-start monitor failed", error);
    }
  }
  if (outcome.checkpoint) {
    const checkpointPath = join(
      effectiveAiw,
      `checkpoints/heartbeat-${session}-${outcome.checkpoint.index}.yml`,
    );
    fs.write(
      checkpointPath,
      serializeHeartbeatCheckpoint(outcome.checkpoint, outcome.gapSeconds ?? 0, ttlSeconds),
    );
    lines.push(`checkpoint: ${relative(effectiveRoot, checkpointPath).split(sep).join("/")}`);
  }
  if (jsonOutput) return { exitCode: 0, output: "{}" };
  return { exitCode: 0, output: lines.join("\n") };
}

function handleHooks({ args, root, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const usage = `Usage: aiw hooks <install|status> [--target=${HOOK_HARNESS_TARGETS.join("|")}]`;
  const action = args[1];
  if (action !== "install" && action !== "status") return { exitCode: 1, error: usage };
  const parsed = parseNamedOptions(args.slice(2), ["target"]);
  if (!parsed) return { exitCode: 1, error: usage };

  if (action === "status") {
    const resolved = parsed.target ? normalizeHookTarget(parsed.target) : undefined;
    if (parsed.target && !resolved) {
      return {
        exitCode: 1,
        error: `Unsupported hook harness target: ${parsed.target}. Supported: ${HOOK_HARNESS_TARGETS.join(", ")}.`,
      };
    }
    const targets = resolved ? [resolved] : [...HOOK_HARNESS_TARGETS];
    const statuses = targets.map((target) => inspectHarnessHooks(fs, root, target));
    const lines = [
      "Harness heartbeat hooks status:",
      ...statuses.map((status) => {
        const suffix =
          status.state === "invalid" && status.detail
            ? ` (${status.detail})`
            : status.state === "partial"
              ? ` (missing: ${status.missingEvents.join(", ")})`
              : status.state === "installed"
                ? ` (${status.installedEvents.join(", ")})`
                : "";
        return `- ${status.target} [${status.configPath}]: ${status.state}${suffix}`;
      }),
    ];
    return { exitCode: 0, output: lines.join("\n") };
  }

  const rawTarget =
    parsed.target ??
    fs
      .read(join(aiw, "manifest.yml"))
      .match(/^\s*active:\s*(.+)$/m)?.[1]
      ?.trim();
  if (!rawTarget) return { exitCode: 1, error: usage };
  const target = normalizeHookTarget(rawTarget);
  if (!target)
    return {
      exitCode: 1,
      error: `Harness hook adapter not available yet for: ${rawTarget}. Supported: ${HOOK_HARNESS_TARGETS.join(", ")}.`,
    };
  let result;
  try {
    result = installHarnessHooks(fs, root, target);
  } catch (error) {
    return {
      exitCode: 1,
      error: `Failed to install hooks for ${target}: ${(error as Error).message}`,
    };
  }
  return {
    exitCode: 0,
    output:
      `Heartbeat hooks installed into ${result.configPath} (project-scoped):\n` +
      [...result.added, ...result.alreadyPresent]
        .map(
          (event) =>
            `- ${event}: ${result.added.includes(event) ? "added" : "already present"} → aiw heartbeat on every event`,
        )
        .join("\n") +
      "\nSessions now record beats; idle gaps inside the warn window save a compact checkpoint while the cache is still warm.",
  };
}

export const runtimeToolsCommands: Record<string, CommandHandler> = {
  ui: handleUi,
  orchestrate: handleOrchestrate,
  telemetry: handleTelemetry,
  plugin: handlePlugin,
  heartbeat: handleHeartbeat,
  hooks: handleHooks,
};
