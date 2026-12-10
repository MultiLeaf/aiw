import { join, relative, sep } from "node:path";
import { stdin } from "node:process";
import { debugLog } from "../core/debug.js";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import { harvestApprovalObservations, monitorSession } from "../eval/monitor.js";
import { createEmptyStore, parseProposalStore, serializeProposalStore } from "../eval/proposals.js";
import {
  HEARTBEAT_CHECKPOINTS_PER_SESSION_CAP,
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
  type HeartbeatRecoveryContext,
} from "../observability/heartbeat.js";
import { DIGEST_DIRECTORY } from "../sdd/digest.js";
import { parseApprovalLedger, parseWorkflowSession } from "../sdd/human-approval.js";
import { workflowNextAction } from "../sdd/workflow-state.js";
import {
  HOOK_HARNESS_TARGETS,
  inspectHarnessHooks,
  installHarnessHooks,
  normalizeHookTarget,
} from "../adapters/hook-installer.js";
import type { CommandResult, FileSystem } from "../core/types.js";
import {
  mergeImportedEvents,
  parseAntigravityTranscript,
  parseClaudeCodeTranscript,
  parseCodexSession,
  parseGeminiTranscript,
  parsePiSession,
  type ImportSource,
  type ImportedUsageEvent,
} from "../observability/usage-import.js";
import {
  USAGE_SIDECAR_PATH,
  parseUsageSidecar,
  serializeUsageSidecar,
} from "../observability/usage-sidecar.js";
import { installationRequired, parseNamedOptions, readStdin } from "./shared.js";
import type { CommandContext } from "./types.js";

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

export async function handleHeartbeat({
  args,
  root,
  aiw,
  fs,
}: CommandContext): Promise<CommandResult> {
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
  if (outcome.decision === "session-start") {
    try {
      const { ledgerPath } = resolveWorkflowFiles(effectiveAiw, fs);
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
      debugLog("telemetry", "heartbeat session-start monitor failed", error);
    }
  }
  if (outcome.checkpoint) {
    let recovery: HeartbeatRecoveryContext | undefined;
    try {
      const { sessionPath, ledgerPath } = resolveWorkflowFiles(effectiveAiw, fs);
      if (fs.exists(sessionPath)) {
        const wfSession = parseWorkflowSession(fs.read(sessionPath));
        const nextAction = fs.exists(ledgerPath)
          ? workflowNextAction(parseApprovalLedger(fs.read(ledgerPath)))
          : undefined;
        const digestDir = join(effectiveAiw, DIGEST_DIRECTORY);
        const digests = fs.exists(digestDir)
          ? (fs.list?.(digestDir) ?? [])
              .filter((file) => file.endsWith(".yml"))
              .sort()
              .map((file) => `.aiw/${DIGEST_DIRECTORY}/${file}`)
          : [];
        recovery = {
          workflowId: wfSession.workflowId,
          ...(nextAction ? { nextAction } : {}),
          ...(digests.length > 0 ? { digests } : {}),
        };
      }
    } catch (error) {
      debugLog("telemetry", "heartbeat recovery context enrichment skipped", error);
    }
    const checkpointPath = join(
      effectiveAiw,
      `checkpoints/heartbeat-${session}-${outcome.checkpoint.index}.yml`,
    );
    fs.write(
      checkpointPath,
      serializeHeartbeatCheckpoint(
        outcome.checkpoint,
        outcome.gapSeconds ?? 0,
        ttlSeconds,
        recovery,
      ),
    );
    // Keep only the latest HEARTBEAT_CHECKPOINTS_PER_SESSION_CAP checkpoints for this session.
    if (fs.remove && outcome.checkpoint.index > HEARTBEAT_CHECKPOINTS_PER_SESSION_CAP) {
      const pruneUpTo = outcome.checkpoint.index - HEARTBEAT_CHECKPOINTS_PER_SESSION_CAP;
      for (let i = 1; i <= pruneUpTo; i += 1) {
        const oldPath = join(effectiveAiw, `checkpoints/heartbeat-${session}-${i}.yml`);
        if (fs.exists(oldPath)) fs.remove(oldPath);
      }
    }
    lines.push(`checkpoint: ${relative(effectiveRoot, checkpointPath).split(sep).join("/")}`);
  }
  if (jsonOutput) return { exitCode: 0, output: "{}" };
  return { exitCode: 0, output: lines.join("\n") };
}

export function handleHooks({ args, root, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const usage = `Usage: aiw hooks <install|status> [--target=${HOOK_HARNESS_TARGETS.join("|")}] [--with-skill-guard]`;
  const action = args[1];
  if (action !== "install" && action !== "status") return { exitCode: 1, error: usage };
  const withSkillGuard = args.includes("--with-skill-guard");
  const filteredArgs = args.slice(2).filter((arg) => arg !== "--with-skill-guard");
  const parsed = parseNamedOptions(filteredArgs, ["target"]);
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
    result = installHarnessHooks(fs, root, target, { withSkillGuard });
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
