import { join, relative, resolve, sep } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import {
  detectTarget,
  isTarget,
  normalizeTarget,
  renderAiInit,
  renderAiInitPath,
} from "../adapters/adapter.js";
import { describeBlockingReason, formatBlockingOutput } from "../core/blocking-reasons.js";
import { BASE_DIRECTORIES, WORKFLOW_DIRECTORY } from "../core/constants.js";
import { debugLog } from "../core/debug.js";
import { assertSafeProjectPath, writeProjectFilesAtomically } from "../core/files.js";
import {
  HOOK_HARNESS_TARGETS,
  inspectHarnessHooks,
  installHarnessHooks,
  normalizeHookTarget,
} from "../adapters/hook-installer.js";
import {
  inspectMcpConfig,
  installMcpConfig,
  MCP_TARGETS,
  normalizeMcpTarget,
} from "../mcp/server.js";
import {
  detectStageListDrift,
  effectiveLane,
  parseApprovalLedgerLenient,
  parseWorkflowSession,
  processStages,
  recordDriftSkip,
  serializeApprovalLedger,
  stageDefinition,
  type StageListDrift,
} from "../sdd/human-approval.js";
import { detectLegacyState } from "../intelligence/legacy-migration.js";
import { parseManifest } from "../core/manifest.js";
import { configureOptionalModels } from "../models/model-onboarding.js";
import { listManagedWorktrees } from "../orchestration/engine.js";
import {
  createOwnedFile,
  parseOwnership,
  serializeOwnership,
  type OwnershipMetadata,
} from "../packages/ownership.js";
import { checksumPackage } from "../packages/package-integrity.js";
import { loadSemanticConfig, parseSemanticIndex, SEMANTIC_INDEX_PATH } from "../models/semantic.js";
import { parsePrivateRegistries, parseTeamPreset } from "../packages/team-configuration.js";
import {
  loadTelemetryConfig,
  maybeOfferTelemetryConsent,
  offerTelemetryConsent,
  parseTelemetryConfig,
} from "../observability/telemetry.js";
import type { CommandResult, FileSystem } from "../core/types.js";
import { formatInlineUpdateNotice, UPDATE_CACHE_FILE } from "../packages/update-checker.js";
import { EMPTY_LOCKFILE } from "./shared.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { runAutoUpdateCheck } from "./update-cmd.js";
import { readWorkflowState, workflowNextAction } from "../sdd/workflow-state.js";

export async function offerMcpAndHooksOnboarding(
  fs: FileSystem,
  root: string,
  target: string,
  answer: (question: string) => Promise<string>,
): Promise<{ mcpPath?: string; hooksPath?: string }> {
  const result: { mcpPath?: string; hooksPath?: string } = {};
  const mcpTarget = normalizeMcpTarget(target);
  if (mcpTarget && inspectMcpConfig(fs, root, mcpTarget).state === "missing") {
    const reply = (
      await answer(
        `Configure local MCP server (ai-workflow) for ${mcpTarget} (optional; CLI-first uses 0 standing schema tokens)? [y/N] `,
      )
    )
      .trim()
      .toLowerCase();
    if (reply === "y" || reply === "yes") {
      const installed = installMcpConfig(fs, root, mcpTarget);
      if (installed.changed) result.mcpPath = installed.configPath;
    }
  }
  const hookTarget = normalizeHookTarget(target);
  if (hookTarget && inspectHarnessHooks(fs, root, hookTarget).state === "missing") {
    const reply = (await answer(`Install harness heartbeat hooks for ${hookTarget}? [y/N] `))
      .trim()
      .toLowerCase();
    if (reply === "y" || reply === "yes") {
      const installed = installHarnessHooks(fs, root, hookTarget);
      if (installed.added.length > 0) result.hooksPath = installed.configPath;
    }
  }
  return result;
}

async function handleInstall({ args, root, aiw, fs }: CommandContext): Promise<CommandResult> {
  const flag = args.indexOf("--target");
  const equalsFlag = args.find((arg) => arg.startsWith("--target="));
  const positionalTarget =
    flag < 0 && !equalsFlag && args[1] && !args[1].startsWith("-") ? args[1] : undefined;
  const rawRequestedTarget =
    flag >= 0
      ? args[flag + 1]
      : equalsFlag
        ? equalsFlag.slice("--target=".length)
        : positionalTarget;
  const requestedTarget = rawRequestedTarget ? normalizeTarget(rawRequestedTarget) : undefined;
  const target = requestedTarget || detectTarget(root, fs) || "codex";
  if (!isTarget(target)) throw new Error(`Unsupported target: ${target}`);
  const manifestPath = join(aiw, "manifest.yml");
  assertSafeProjectPath(fs, root, manifestPath);
  if (fs.pathType?.(manifestPath) === "file") {
    const manifest = fs.read(manifestPath);
    const active = manifest.match(/^\s*active:\s*(.+)$/m)?.[1]?.trim() ?? "unknown";
    const legacyHint = detectLegacyState(aiw, fs)
      ? "\nLegacy pre-ownership state detected. Run `aiw migrate --dry-run` to review, then `aiw migrate` to upgrade to the current state layout."
      : "";
    let optionalModels: string[] = [];
    let telemetryEnabled: boolean | undefined;
    const nonInteractive = args.includes("--non-interactive");
    const shouldConfigureModels =
      args.includes("--configure-models") || !fs.exists(join(aiw, "settings.yml"));
    if (!nonInteractive && stdin.isTTY && shouldConfigureModels) {
      const terminal = createInterface({ input: stdin, output: stdout });
      try {
        optionalModels = await configureOptionalModels(fs, aiw, (question) =>
          terminal.question(question),
        );
        telemetryEnabled = await offerTelemetryConsent(fs, aiw, (question) =>
          terminal.question(question),
        );
      } finally {
        terminal.close();
      }
    }
    return {
      exitCode: 0,
      output:
        `AI Workflow is already installed for target: ${active}. Existing state preserved.${legacyHint}` +
        (optionalModels.length
          ? ` Optional models enabled: ${optionalModels.join(", ")}. They activate once the models are available.`
          : "") +
        (telemetryEnabled !== undefined
          ? telemetryEnabled
            ? " Telemetry enabled (command name and outcome only); disable anytime with `aiw telemetry disable`."
            : " Telemetry disabled; enable anytime with `aiw telemetry enable`."
          : ""),
    };
  }
  const aiInitPath = join(root, renderAiInitPath(target));
  const neutralAiInitPath = join(aiw, "resources/skills/ai-init.md");
  const aiInitContent = renderAiInit(target);
  const desiredResources = new Map<string, string>([[aiInitPath, aiInitContent]]);
  const ownershipMetadata = new Map<string, OwnershipMetadata>();
  ownershipMetadata.set(aiInitPath, {
    kind: "ai-init",
    target,
    resourceType: "skills",
    resourceId: "ai-init",
  });
  if (neutralAiInitPath !== aiInitPath) {
    desiredResources.set(neutralAiInitPath, aiInitContent);
    ownershipMetadata.set(neutralAiInitPath, {
      kind: "neutral-resource",
      target: "universal",
      resourceType: "skills",
      resourceId: "ai-init",
    });
  }
  const conflicts: string[] = [];
  const pendingWrites = new Map<string, string>();
  const inspectDesiredFile = (path: string, content: string, allowExisting = false): void => {
    assertSafeProjectPath(fs, root, path);
    const type = fs.pathType?.(path);
    if (type === "missing") {
      pendingWrites.set(path, content);
      return;
    }
    if (type === "file" && (allowExisting || fs.read(path) === content)) return;
    conflicts.push(path);
  };

  for (const [path, content] of desiredResources) inspectDesiredFile(path, content);
  if (conflicts.length)
    return {
      exitCode: 1,
      error: `Installation would overwrite an existing file: ${conflicts.join(", ")}. Move it or merge its contents, then retry.`,
    };

  inspectDesiredFile(join(aiw, "profile.yml"), "schema: 1\nstatus: pending-scan\n");
  inspectDesiredFile(join(aiw, "lock.yml"), EMPTY_LOCKFILE);
  inspectDesiredFile(manifestPath, "");
  const adrIndex = join(root, ".context/adrs/INDEX.md");
  assertSafeProjectPath(fs, root, adrIndex);
  if (fs.pathType?.(adrIndex) === "missing")
    pendingWrites.set(adrIndex, "# Architecture Decision Records\n\n");

  const ownershipPath = join(aiw, "ownership.yml");
  assertSafeProjectPath(fs, root, ownershipPath);
  if (fs.exists(ownershipPath)) conflicts.push(ownershipPath);
  if (conflicts.length)
    return {
      exitCode: 1,
      error: `Installation found conflicting project state: ${conflicts.join(", ")}. Review and move it before retrying.`,
    };
  const ownedPaths = new Set(desiredResources.keys());
  if (pendingWrites.has(adrIndex)) ownedPaths.add(adrIndex);
  const ownedFiles = [...ownedPaths]
    .filter((path) => pendingWrites.has(path))
    .map((path) =>
      createOwnedFile(
        relative(root, path).split(sep).join("/"),
        pendingWrites.get(path)!,
        ownershipMetadata.get(path) ?? { kind: "supporting-file" },
      ),
    );
  pendingWrites.set(ownershipPath, serializeOwnership(ownedFiles));
  pendingWrites.delete(manifestPath);
  pendingWrites.set(
    manifestPath,
    `schema: 1\nproject:\n  name: ${root.split("/").pop()}\ntarget:\n  active: ${target}\npolicies:\n  artifact_language: en\n`,
  );
  writeProjectFilesAtomically(
    fs,
    root,
    [...pendingWrites].map(([path, content]) => ({ path, content })),
    [...BASE_DIRECTORIES.map((directory) => join(aiw, directory)), join(root, ".context/adrs")],
  );
  let optionalModels: string[] = [];
  let telemetryEnabled: boolean | undefined;
  let integrations: { mcpPath?: string; hooksPath?: string } = {};
  if (!args.includes("--non-interactive") && stdin.isTTY) {
    const terminal = createInterface({ input: stdin, output: stdout });
    try {
      optionalModels = await configureOptionalModels(fs, aiw, (question) =>
        terminal.question(question),
      );
      telemetryEnabled = await offerTelemetryConsent(fs, aiw, (question) =>
        terminal.question(question),
      );
      integrations = await offerMcpAndHooksOnboarding(fs, root, target, (question) =>
        terminal.question(question),
      );
    } finally {
      terminal.close();
    }
  }
  return {
    exitCode: 0,
    output:
      `AI Workflow initialized for target: ${target} with only the ai-init skill. Run /ai-init to scan the project and choose which resources to install.` +
      (optionalModels.length
        ? ` Optional models enabled: ${optionalModels.join(", ")}. They activate once the models are available.`
        : "") +
      (telemetryEnabled !== undefined
        ? telemetryEnabled
          ? " Telemetry enabled (command name and outcome only); disable anytime with `aiw telemetry disable`."
          : " Telemetry disabled; enable anytime with `aiw telemetry enable`."
        : "") +
      (integrations.mcpPath ? ` MCP server configured in ${integrations.mcpPath}.` : "") +
      (integrations.hooksPath ? ` Harness hooks installed in ${integrations.hooksPath}.` : ""),
  };
}

async function handleStatus(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs } = ctx;
  const compact = args.slice(1).includes("--compact");
  const extra = args.slice(1).filter((arg) => arg !== "--compact" && arg !== "--no-update-check");
  if (extra.length > 0)
    return { exitCode: 1, error: "Usage: aiw status [--compact] [--no-update-check]" };
  if (!fs.exists(join(aiw, "manifest.yml"))) {
    return {
      exitCode: 0,
      output: compact ? "installed=false | cmd: aiw setup" : "AI Workflow is not installed.",
    };
  }
  try {
    const manifest = fs.read(join(aiw, "manifest.yml"));
    const parsedManifest = parseManifest(manifest);
    let updateNotice: string | undefined;
    try {
      const report = await runAutoUpdateCheck(ctx);
      updateNotice = formatInlineUpdateNotice(report);
    } catch {
      // Non-fatal: update notices must never break `aiw status`.
    }
    const { sessionPath: workflowPath } = resolveWorkflowFiles(aiw, fs, { root });
    if (!fs.exists(workflowPath)) {
      if (compact) {
        const suffix = updateNotice ? " | updates=available" : "";
        return {
          exitCode: 0,
          output: `installed=true | target=${parsedManifest.target.active} | wf=none${suffix}\ncmd: aiw task start --auto`,
        };
      }
      return {
        exitCode: 0,
        output: updateNotice ? `${manifest.trimEnd()}\n${updateNotice}` : manifest,
      };
    }
    const { session, ledger } = readWorkflowState(aiw, fs, false);
    const stages = processStages(ledger);
    const resolved = stages.filter(
      (stage) =>
        ledger.stages[stage]?.status === "approved" || ledger.stages[stage]?.status === "skipped",
    ).length;
    const processName = ledger.process ?? "feature";
    const lane = effectiveLane(session);
    if (compact) {
      const nextStage = stages.find(
        (stage) =>
          ledger.stages[stage]?.status !== "approved" && ledger.stages[stage]?.status !== "skipped",
      );
      const header = [
        `wf=${session.workflowId}`,
        `status=${session.status}`,
        `lane=${lane}`,
        `process=${processName}`,
        `progress=${resolved}/${stages.length}`,
        ...(session.ticket ? [`ticket=${session.ticket}`] : []),
        ...(ledger.pendingEscalation ? ["escalation=pending"] : []),
        ...(updateNotice ? ["updates=available"] : []),
      ].join(" | ");
      const nextLine = ledger.pendingEscalation
        ? "next: aiw scope accept | aiw scope keep --reason=..."
        : nextStage
          ? `stage=${nextStage}(${ledger.stages[nextStage]?.status ?? "not-started"}) | cmd: aiw next --compact`
          : "stage=complete | cmd: aiw workflow complete";
      return { exitCode: 0, output: `${header}\n${nextLine}` };
    }
    const ticketSuffix = session.ticket ? ` · ticket: ${session.ticket}` : "";
    const noticeSuffix = updateNotice ? `\n${updateNotice}` : "";
    return {
      exitCode: 0,
      output: `${manifest}\nSDD workflow ${session.workflowId} (${session.status})\nProcess: ${processName} · Lane: ${lane}${ticketSuffix} · Progress: ${resolved}/${stages.length} stages\n${workflowNextAction(ledger)}${noticeSuffix}`,
    };
  } catch (error) {
    return { exitCode: 1, error: error instanceof Error ? error.message : String(error) };
  }
}

async function handleDoctor(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs } = ctx;
  const fixRequested = args.includes("--fix");
  const doctorFlags = args
    .slice(1)
    .filter((arg) => arg !== "--fix" && arg !== "--no-update-check" && arg !== "--non-interactive");
  if (doctorFlags.length > 0)
    return { exitCode: 1, error: "Usage: aiw doctor [--fix] [--no-update-check]" };
  const required = ["manifest.yml", "profile.yml", "lock.yml", "ownership.yml"];
  const missing = required.filter((file) => !fs.exists(join(aiw, file)));
  if (missing.length) {
    if (detectLegacyState(aiw, fs))
      return {
        exitCode: 1,
        error:
          formatBlockingOutput(
            describeBlockingReason("migration_required", {
              detail: "Legacy pre-ownership state detected; review the migration plan first.",
            }),
          ) + "\nNext: run `aiw migrate --dry-run`, then `aiw migrate`.",
      };
    return { exitCode: 1, error: `Missing AI Workflow files: ${missing.join(", ")}` };
  }
  const leakedWorktrees = listManagedWorktrees(root, aiw);
  if (leakedWorktrees.length > 0)
    return {
      exitCode: 1,
      error: formatBlockingOutput(
        describeBlockingReason("worktrees_leaked", {
          detail: `${leakedWorktrees.length} managed orchestration worktree(s) leaked: ${leakedWorktrees.join(", ")}`,
        }),
      ),
    };
  try {
    parseManifest(fs.read(join(aiw, "manifest.yml")));
    parseOwnership(fs.read(join(aiw, "ownership.yml")));
    if (fs.exists(join(aiw, "team-preset.yml")))
      parseTeamPreset(fs.read(join(aiw, "team-preset.yml")));
    if (fs.exists(join(aiw, "registries.yml")))
      parsePrivateRegistries(fs.read(join(aiw, "registries.yml")));
    if (fs.exists(join(aiw, "telemetry.yml")))
      parseTelemetryConfig(fs.read(join(aiw, "telemetry.yml")));
    loadTelemetryConfig(fs, aiw);
  } catch (error) {
    return { exitCode: 1, error: error instanceof Error ? error.message : String(error) };
  }
  // AIW-001 (REQ-001): diagnose stage-list drift in the active workflow.
  const { sessionPath: doctorSessionPath, ledgerPath: doctorLedgerPath } = resolveWorkflowFiles(
    aiw,
    fs,
    { root },
  );
  if (fs.exists(doctorSessionPath)) {
    const session = parseWorkflowSession(fs.read(doctorSessionPath));
    if (session.status === "active" && fs.exists(doctorLedgerPath)) {
      let drift: StageListDrift[];
      try {
        drift = detectStageListDrift(parseApprovalLedgerLenient(fs.read(doctorLedgerPath)));
      } catch (error) {
        return {
          exitCode: 1,
          error: `Approval ledger is unreadable: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (drift.length > 0) {
        const lines = drift.map(
          (entry) =>
            `- ${entry.stage} is decided but its prerequisites are unresolved: ${entry.unresolvedPrerequisites.join(", ")}`,
        );
        // AIW-001 (REQ-002): the fix records skips for optional prerequisites only.
        const blockedRequired = [
          ...new Set(
            drift.flatMap((entry) =>
              entry.unresolvedPrerequisites.filter(
                (prerequisite) => !stageDefinition(prerequisite).optional,
              ),
            ),
          ),
        ];
        if (fixRequested) {
          if (blockedRequired.length > 0)
            return {
              exitCode: 1,
              error: `aiw doctor --fix cannot skip required stage(s): ${blockedRequired.join(", ")}. Run them with the normal stage commands; only optional prerequisites can be repaired with a recorded skip.`,
            };
          let ledger = parseApprovalLedgerLenient(fs.read(doctorLedgerPath));
          const repaired: string[] = [];
          for (const entry of drift)
            for (const prerequisite of entry.unresolvedPrerequisites) {
              if (ledger.stages[prerequisite]) continue; // never overwrite an existing record
              ledger = recordDriftSkip(
                ledger,
                prerequisite,
                `Stage introduced after ${entry.stage} was decided (process list drift); recorded by aiw doctor --fix`,
                new Date().toISOString(),
              );
              repaired.push(prerequisite);
            }
          fs.write(doctorLedgerPath, serializeApprovalLedger(ledger));
          const remaining = detectStageListDrift(ledger);
          if (remaining.length > 0)
            return {
              exitCode: 1,
              error: `Repair left drift unresolved: ${remaining
                .map((entry) => `${entry.stage} (${entry.unresolvedPrerequisites.join(", ")})`)
                .join("; ")}`,
            };
          return {
            exitCode: 0,
            output: `Stage-list drift repaired: recorded skips for ${repaired.join(", ")}. No decided stage was modified and no approval was invented.`,
          };
        }
        return {
          exitCode: 1,
          error: `Stage-list drift detected (the workflow was started with an older process stage list):\n${lines.join("\n")}\nNext: ${blockedRequired.length === 0 ? "run `aiw doctor --fix` to record the missing prerequisite skips, or record them yourself with `aiw skip <stage> --reason=...`" : `at least one unresolved prerequisite is a required stage (${blockedRequired.join(", ")}); run it with the normal stage commands (it cannot be auto-skipped)`}`,
        };
      }
    }
  }
  // FLOW-004: verify installed project harness hooks remain valid and in sync.
  const hookStatuses = HOOK_HARNESS_TARGETS.map((target) => inspectHarnessHooks(fs, root, target));
  const invalidHooks = hookStatuses.filter((status) => status.state === "invalid");
  if (invalidHooks.length > 0) {
    return {
      exitCode: 1,
      error: `Invalid harness hook configuration detected:\n${invalidHooks
        .map(
          (status) => `- ${status.target} [${status.configPath}]: ${status.detail ?? "malformed"}`,
        )
        .join(
          "\n",
        )}\nFix or remove the malformed hook file, then rerun \`aiw hooks install --target=<harness>\`.`,
    };
  }
  const partialHooks = hookStatuses.filter((status) => status.state === "partial");
  let hookNote = "";
  if (partialHooks.length > 0) {
    if (fixRequested) {
      const repairedHooks: string[] = [];
      for (const status of partialHooks) {
        const repaired = installHarnessHooks(fs, root, status.target);
        repairedHooks.push(`${status.target} (${repaired.added.join(", ")})`);
      }
      hookNote = `\nRepaired partial harness hooks: ${repairedHooks.join("; ")}.`;
    } else {
      hookNote =
        `\nAdvisory: partial harness hooks detected:\n` +
        partialHooks
          .map(
            (status) =>
              `- ${status.target} [${status.configPath}]: missing ${status.missingEvents.join(", ")}`,
          )
          .join("\n") +
        `\nRun \`aiw doctor --fix\` or \`aiw hooks install --target=<harness>\` to repair.`;
    }
  }
  // V24-002: verify installed project MCP configurations are well-formed.
  const seenMcpPaths = new Set<string>();
  const invalidMcp: ReturnType<typeof inspectMcpConfig>[] = [];
  for (const mcpTarget of MCP_TARGETS) {
    const status = inspectMcpConfig(fs, root, mcpTarget);
    if (seenMcpPaths.has(status.configPath)) continue;
    seenMcpPaths.add(status.configPath);
    if (status.state === "invalid") invalidMcp.push(status);
  }
  if (invalidMcp.length > 0) {
    return {
      exitCode: 1,
      error: `Invalid MCP configuration detected:\n${invalidMcp
        .map(
          (status) => `- ${status.target} [${status.configPath}]: ${status.detail ?? "malformed"}`,
        )
        .join(
          "\n",
        )}\nFix or remove the malformed MCP file, then rerun \`aiw mcp install --target=<target>\`.`,
    };
  }
  let semanticNote = "";
  let mcpNote = "";
  try {
    const semanticConfig = loadSemanticConfig(fs, aiw);
    if (semanticConfig?.enabled) {
      const indexPath = join(aiw, SEMANTIC_INDEX_PATH);
      if (!fs.exists(indexPath)) {
        semanticNote =
          "\nAdvisory: semantic mapping is enabled but index is missing; run `aiw semantic index` to build it.";
      } else {
        const index = parseSemanticIndex(fs.read(indexPath));
        if (!index.fileHashes) {
          semanticNote =
            "\nAdvisory: semantic index predates incremental hashing; run `aiw semantic index` to upgrade.";
        }
      }
      const activeTarget = normalizeMcpTarget(
        parseManifest(fs.read(join(aiw, "manifest.yml"))).target.active,
      );
      if (activeTarget) {
        const mcpStatus = inspectMcpConfig(fs, root, activeTarget);
        if (mcpStatus.state === "missing") {
          mcpNote = `\nAdvisory: MCP server is not configured for ${activeTarget} (${mcpStatus.configPath}); run \`aiw mcp install --target=${activeTarget}\` to expose \`aiw_semantic_query\` and workflow tools.`;
        }
      }
    }
  } catch (error) {
    debugLog("models", "semantic doctor check skipped", error);
  }
  // FRIC-004: interactive doctor offers telemetry consent once when unset.
  let telemetryNote = "";
  if (!args.includes("--non-interactive") && stdin.isTTY) {
    const terminal = createInterface({ input: stdin, output: stdout });
    try {
      const consent = await maybeOfferTelemetryConsent(fs, aiw, true, (question) =>
        terminal.question(question),
      );
      if (consent.prompted)
        telemetryNote = consent.enabled
          ? "\nTelemetry enabled. Disable anytime with `aiw telemetry disable`."
          : "\nTelemetry remains disabled. Enable anytime with `aiw telemetry enable`.";
    } finally {
      terminal.close();
    }
  }
  let updateNote = "";
  try {
    const updateReport = await runAutoUpdateCheck(ctx);
    const notice = formatInlineUpdateNotice(updateReport);
    if (notice) updateNote = `\n${notice}`;
  } catch {
    // Non-fatal: update notices must never fail `aiw doctor`.
  }
  return {
    exitCode: 0,
    output: `AI Workflow health check passed.${hookNote}${semanticNote}${mcpNote}${telemetryNote}${updateNote}`,
  };
}

function handleRepair({ root, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml")))
    return { exitCode: 1, error: "AI Workflow is not installed." };
  BASE_DIRECTORIES.forEach((dir) => fs.mkdir(join(aiw, dir)));
  if (!fs.exists(join(root, ".context/adrs/INDEX.md")))
    fs.write(join(root, ".context/adrs/INDEX.md"), "# Architecture Decision Records\n\n");
  return { exitCode: 0, output: "AI Workflow state repaired." };
}

function handleUninstall({ args, root, aiw, fs }: CommandContext): CommandResult {
  const manifestPath = join(aiw, "manifest.yml");
  assertSafeProjectPath(fs, root, manifestPath);
  if (!fs.exists(manifestPath)) return { exitCode: 1, error: "AI Workflow is not installed." };
  const ownershipPath = join(aiw, "ownership.yml");
  assertSafeProjectPath(fs, root, ownershipPath);
  if (!fs.exists(ownershipPath))
    return {
      exitCode: 1,
      error:
        "AIW ownership inventory is missing; refusing to remove resources whose ownership cannot be verified.",
    };
  if (fs.pathType?.(ownershipPath) !== "file")
    throw new Error("AIW ownership inventory is not a regular in-project file.");
  const ownedFiles = parseOwnership(fs.read(ownershipPath));
  const stateFiles = [
    "manifest.yml",
    "profile.yml",
    "lock.yml",
    "overrides.yml",
    "settings.yml",
    "recommendations.yml",
    "team-preset.yml",
    "registries.yml",
    "telemetry.yml",
    "telemetry-buffer.jsonl",
    UPDATE_CACHE_FILE,
    "checkpoints/migration-backup.yml",
  ];
  const dryRun = args.includes("--dry-run");
  if (!dryRun && !fs.remove)
    return { exitCode: 1, error: "Filesystem cannot remove AIW-owned files." };
  const removable: string[] = [];
  const conflicts: string[] = [];
  for (const file of ownedFiles) {
    const path = resolve(root, file.path);
    try {
      assertSafeProjectPath(fs, root, path);
      if (!fs.exists(path)) continue;
      if (fs.pathType?.(path) !== "file") {
        conflicts.push(file.path);
        continue;
      }
      const actual = `sha256-${checksumPackage(fs.readBytes?.(path) ?? fs.read(path))}`;
      if (actual === file.checksum) removable.push(path);
      else conflicts.push(file.path);
    } catch (error) {
      debugLog("setup", `uninstall ownership check failed for ${file.path}`, error);
      conflicts.push(file.path);
    }
  }
  const statePaths: string[] = [];
  for (const file of stateFiles) {
    const path = join(aiw, file);
    if (!fs.exists(path)) continue;
    assertSafeProjectPath(fs, root, path);
    if (fs.pathType?.(path) !== "file") conflicts.push(`${WORKFLOW_DIRECTORY}/${file}`);
    else statePaths.push(path);
  }
  const uniqueConflicts = [...new Set(conflicts)].sort();
  const allRemovable = [...new Set([...removable, ...statePaths, ownershipPath])];
  const relativeRemovable = allRemovable
    .map((path) => relative(root, path).split(sep).join("/"))
    .sort();
  if (dryRun) {
    const report = [`Would remove: ${relativeRemovable.join(", ") || "none"}`];
    if (uniqueConflicts.length)
      report.push(`Would preserve modified/conflicting files: ${uniqueConflicts.join(", ")}`);
    return { exitCode: uniqueConflicts.length ? 1 : 0, output: report.join("\n") };
  }
  removable.forEach((path) => fs.remove?.(path));
  statePaths
    .filter((path) => !path.endsWith(`${sep}manifest.yml`))
    .forEach((path) => fs.remove?.(path));
  if (statePaths.includes(manifestPath)) fs.remove?.(manifestPath);
  fs.remove?.(ownershipPath);
  const removed = relativeRemovable.filter((path) => !uniqueConflicts.includes(path));
  return {
    exitCode: uniqueConflicts.length ? 1 : 0,
    output: [
      `AI Workflow-owned files removed: ${removed.join(", ") || "none"}.`,
      ...(uniqueConflicts.length
        ? [`Preserved modified/conflicting files: ${uniqueConflicts.join(", ")}`]
        : []),
    ].join("\n"),
  };
}

export const setupCommands: Record<string, CommandHandler> = {
  install: handleInstall,
  status: handleStatus,
  doctor: handleDoctor,
  repair: handleRepair,
  uninstall: handleUninstall,
};
