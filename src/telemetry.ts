import { debugLog } from "./debug.js";
import type { CommandResult, FileSystem } from "./types.js";
import { loadSettings, saveSettingsSection } from "./settings.js";

export type TelemetryConfig = {
  schema: 1;
  enabled: boolean;
  includeCommand: boolean;
  includeOutcome: boolean;
};

export type TelemetryEvent = {
  schema: 1;
  command?: string;
  outcome?: "success" | "failure";
};

export interface TelemetryClient {
  record(event: TelemetryEvent): Promise<void>;
}

export const DEFAULT_TELEMETRY_CONFIG: TelemetryConfig = {
  schema: 1,
  enabled: false,
  includeCommand: true,
  includeOutcome: true,
};

export const TELEMETRY_CONSENT_PROMPT =
  "Enable anonymous telemetry? Each event contains only the command name and its outcome (success or failure) - never arguments, file paths, or file contents. [y/N] ";

export async function offerTelemetryConsent(
  fs: FileSystem,
  aiwPath: string,
  answer: (question: string) => Promise<string>,
): Promise<boolean> {
  const settings = loadSettings(fs, aiwPath);
  if (settings !== undefined && "telemetry" in settings)
    return loadTelemetryConfig(fs, aiwPath).enabled;
  const response = (await answer(TELEMETRY_CONSENT_PROMPT)).trim().toLowerCase();
  const enabled = response === "y" || response === "yes";
  saveSettingsSection(
    fs,
    aiwPath,
    "telemetry",
    serializeTelemetryMapping({
      schema: 1,
      enabled,
      includeCommand: true,
      includeOutcome: true,
    }),
  );
  return enabled;
}

export function isTelemetryConfigured(fs: FileSystem, aiwPath: string): boolean {
  const settings = loadSettings(fs, aiwPath);
  return (
    (settings !== undefined && "telemetry" in settings) || fs.exists(`${aiwPath}/telemetry.yml`)
  );
}

/** FRIC-004: prompt once (interactive only) when telemetry consent is unset. */
export async function maybeOfferTelemetryConsent(
  fs: FileSystem,
  aiwPath: string,
  isTty: boolean,
  answer: (question: string) => Promise<string>,
): Promise<{ prompted: boolean; enabled: boolean }> {
  if (isTelemetryConfigured(fs, aiwPath))
    return { prompted: false, enabled: loadTelemetryConfig(fs, aiwPath).enabled };
  if (!isTty) return { prompted: false, enabled: false };
  return { prompted: true, enabled: await offerTelemetryConsent(fs, aiwPath, answer) };
}

export const TELEMETRY_COMMANDS: ReadonlySet<string> = new Set([
  "adr",
  "approve",
  "assess",
  "audit-package",
  "brainstorm",
  "capabilities",
  "confirm",
  "context",
  "context-bench",
  "context-quality",
  "context-summary",
  "cost-report",
  "ctx",
  "decision",
  "diagnosis",
  "digest",
  "doctor",
  "eval",
  "evaluate",
  "gate",
  "generate",
  "heartbeat",
  "hooks",
  "install",
  "mcp",
  "migrate",
  "next",
  "orchestrate",
  "organization-policy",
  "parity",
  "plan",
  "plugin",
  "policy",
  "policy-check",
  "pr",
  "prd",
  "preset",
  "proposals",
  "recommend",
  "registry",
  "reject",
  "repair",
  "resolve",
  "risk",
  "rollback",
  "routing",
  "rules-candidates",
  "scan",
  "self-validate",
  "semantic",
  "skills",
  "skip",
  "spec",
  "standards",
  "status",
  "sync",
  "target",
  "task",
  "task-usage",
  "telemetry",
  "token-usage",
  "trace",
  "ui",
  "uninstall",
  "update",
  "usage-sidecar",
  "validate",
  "verify",
  "verify-package",
  "workflow",
]);

export function parseTelemetryMapping(raw: unknown): TelemetryConfig {
  if (!raw || typeof raw !== "object") throw new Error("telemetry settings must be a mapping");
  const record = raw as Record<string, unknown>;
  if (typeof record.enabled !== "boolean") throw new Error("telemetry.enabled must be a boolean");
  if (typeof record.include_command !== "boolean")
    throw new Error("telemetry.include_command must be a boolean");
  if (typeof record.include_outcome !== "boolean")
    throw new Error("telemetry.include_outcome must be a boolean");
  return {
    schema: 1,
    enabled: record.enabled,
    includeCommand: record.include_command,
    includeOutcome: record.include_outcome,
  };
}

export function serializeTelemetryMapping(config: TelemetryConfig): unknown {
  return {
    enabled: config.enabled,
    include_command: config.includeCommand,
    include_outcome: config.includeOutcome,
  };
}

export function loadTelemetryConfig(fs: FileSystem, aiwPath: string): TelemetryConfig {
  const settings = loadSettings(fs, aiwPath);
  if (settings !== undefined)
    return "telemetry" in settings
      ? parseTelemetryMapping(settings.telemetry)
      : DEFAULT_TELEMETRY_CONFIG;
  const legacyPath = `${aiwPath}/telemetry.yml`;
  if (!fs.exists(legacyPath)) return DEFAULT_TELEMETRY_CONFIG;
  return parseTelemetryConfig(fs.read(legacyPath));
}

export function parseTelemetryConfig(content: string): TelemetryConfig {
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines[0] !== "schema: 1") throw new Error("Telemetry schema must be version 1.");
  if (lines.length !== 5) throw new Error("Telemetry configuration structure is invalid.");
  if (lines[2] !== "privacy:") throw new Error("Telemetry privacy section is required.");
  return {
    schema: 1,
    enabled: booleanLine(lines[1], /^enabled: (true|false)$/, "enabled"),
    includeCommand: booleanLine(
      lines[3],
      /^[ ]{2}include_command: (true|false)$/,
      "include_command",
    ),
    includeOutcome: booleanLine(
      lines[4],
      /^[ ]{2}include_outcome: (true|false)$/,
      "include_outcome",
    ),
  };
}

export function serializeTelemetryConfig(config: TelemetryConfig): string {
  return `schema: 1\nenabled: ${config.enabled}\nprivacy:\n  include_command: ${config.includeCommand}\n  include_outcome: ${config.includeOutcome}\n`;
}

export function createTelemetryEvent(
  command: string | undefined,
  result: CommandResult,
  config: TelemetryConfig,
): TelemetryEvent | undefined {
  if (!config.enabled) return undefined;
  return {
    schema: 1,
    ...(config.includeCommand ? { command: safeCommand(command) } : {}),
    ...(config.includeOutcome ? { outcome: result.exitCode === 0 ? "success" : "failure" } : {}),
  };
}

export const TELEMETRY_BUFFER_FILE = "telemetry-buffer.jsonl";
export const TELEMETRY_BUFFER_CAP = 200;

export type TelemetryCommandStats = {
  command: string;
  total: number;
  success: number;
  failure: number;
  failureRate: number;
};

export type TelemetrySummary = {
  total: number;
  cap: number;
  success: number;
  failure: number;
  successRate: number;
  topCommands: TelemetryCommandStats[];
  friction: TelemetryCommandStats[];
};

export function telemetryBufferPath(aiwPath: string): string {
  return `${aiwPath}/${TELEMETRY_BUFFER_FILE}`;
}

/** Ensure `.aiw/.gitignore` ignores `telemetry-buffer.jsonl` without disturbing existing rules. */
export function ensureTelemetryBufferIgnored(fs: FileSystem, aiwPath: string): void {
  const ignorePath = `${aiwPath}/.gitignore`;
  const existing = fs.exists(ignorePath) ? fs.read(ignorePath) : "";
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(TELEMETRY_BUFFER_FILE)) return;
  const prefix = existing.length === 0 ? "" : existing.endsWith("\n") ? existing : `${existing}\n`;
  fs.write(ignorePath, `${prefix}${TELEMETRY_BUFFER_FILE}\n`);
}

export function readTelemetryBuffer(fs: FileSystem, aiwPath: string): TelemetryEvent[] {
  const path = telemetryBufferPath(aiwPath);
  if (!fs.exists(path)) return [];
  const events: TelemetryEvent[] = [];
  for (const line of fs.read(path).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as TelemetryEvent;
      if (parsed.schema !== 1) {
        debugLog("telemetry", "skipped buffered telemetry event with unsupported schema");
        continue;
      }
      events.push(parsed);
    } catch (error) {
      debugLog("telemetry", "skipped malformed telemetry buffer line", error);
    }
  }
  return events;
}

export function appendTelemetryBuffer(
  fs: FileSystem,
  aiwPath: string,
  event: TelemetryEvent,
): void {
  ensureTelemetryBufferIgnored(fs, aiwPath);
  const buffered = [...readTelemetryBuffer(fs, aiwPath), event];
  const rotated = buffered.slice(Math.max(0, buffered.length - TELEMETRY_BUFFER_CAP));
  fs.write(
    telemetryBufferPath(aiwPath),
    `${rotated.map((item) => JSON.stringify(item)).join("\n")}\n`,
  );
}

export function summarizeTelemetryEvents(events: TelemetryEvent[]): TelemetrySummary {
  const byCommand = new Map<string, { success: number; failure: number }>();
  let totalSuccess = 0;
  let totalFailure = 0;
  for (const event of events) {
    const command = event.command ?? "unknown";
    const entry = byCommand.get(command) ?? { success: 0, failure: 0 };
    if (event.outcome === "failure") {
      entry.failure += 1;
      totalFailure += 1;
    } else {
      entry.success += 1;
      totalSuccess += 1;
    }
    byCommand.set(command, entry);
  }
  const stats: TelemetryCommandStats[] = [...byCommand.entries()].map(([command, counts]) => {
    const total = counts.success + counts.failure;
    return {
      command,
      total,
      success: counts.success,
      failure: counts.failure,
      failureRate: total > 0 ? Number((counts.failure / total).toFixed(4)) : 0,
    };
  });
  const topCommands = [...stats].sort((a, b) =>
    b.total !== a.total ? b.total - a.total : a.command.localeCompare(b.command),
  );
  const friction = stats
    .filter((entry) => entry.failure > 0)
    .sort((a, b) =>
      b.failure !== a.failure
        ? b.failure - a.failure
        : b.failureRate !== a.failureRate
          ? b.failureRate - a.failureRate
          : a.command.localeCompare(b.command),
    );
  const total = events.length;
  return {
    total,
    cap: TELEMETRY_BUFFER_CAP,
    success: totalSuccess,
    failure: totalFailure,
    successRate: total > 0 ? Number((totalSuccess / total).toFixed(4)) : 1,
    topCommands,
    friction,
  };
}

export function purgeTelemetryBuffer(fs: FileSystem, aiwPath: string): void {
  const path = telemetryBufferPath(aiwPath);
  if (fs.exists(path) && fs.remove) fs.remove(path);
}

export async function recordConfiguredTelemetry(
  fs: FileSystem,
  aiwPath: string,
  client: TelemetryClient | undefined,
  command: string | undefined,
  result: CommandResult,
): Promise<void> {
  if (!client) {
    try {
      const config = loadTelemetryConfig(fs, aiwPath);
      if (isTelemetryConfigured(fs, aiwPath)) {
        const event = createTelemetryEvent(command, result, config);
        if (event) appendTelemetryBuffer(fs, aiwPath, event);
      }
    } catch (error) {
      // Telemetry must never affect the requested workflow operation.
      debugLog("telemetry", "failed to append local telemetry buffer", error);
    }
    return;
  }
  try {
    const config = loadTelemetryConfig(fs, aiwPath);
    if (!isTelemetryConfigured(fs, aiwPath)) return;
    const event = createTelemetryEvent(command, result, config);
    if (event) await client.record(event);
  } catch (error) {
    // Telemetry must never affect the requested workflow operation.
    debugLog("telemetry", "host telemetry client recording failed", error);
  }
}

function safeCommand(command: string | undefined): string {
  return command && TELEMETRY_COMMANDS.has(command) ? command : "unknown";
}

function booleanLine(line: string | undefined, pattern: RegExp, key: string): boolean {
  const parsed = line?.match(pattern)?.[1];
  if (!parsed) throw new Error(`Telemetry field '${key}' must be true or false.`);
  return parsed === "true";
}
