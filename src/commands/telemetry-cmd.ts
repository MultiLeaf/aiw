import { join } from "node:path";
import { saveSettingsSection } from "../core/settings.js";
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
} from "../observability/telemetry.js";
import type { CommandResult } from "../core/types.js";
import {
  USAGE_SIDECAR_PATH,
  parseUsageSidecar,
  serializeUsageSidecarSummary,
  summarizeUsageSidecar,
} from "../observability/usage-sidecar.js";
import { installationRequired } from "./shared.js";
import type { CommandContext } from "./types.js";

export function handleTelemetry({ args, aiw, fs }: CommandContext): CommandResult {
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
    const unrecordedSuffix =
      summary.unrecordedOutcome > 0 ? `, ${summary.unrecordedOutcome} unrecorded` : "";
    const lines = [
      `Telemetry summary (${telemetryConfig.enabled ? "enabled" : "disabled"}): ${summary.total}/${summary.cap} events`,
      `Outcomes: ${summary.success} success, ${summary.failure} failure${unrecordedSuffix} (success rate ${pct(summary.successRate)})`,
    ];
    if (summary.latency) {
      lines.push(
        `Latency (${summary.latency.count} timed): p50 ${summary.latency.p50Ms}ms · p95 ${summary.latency.p95Ms}ms · max ${summary.latency.maxMs}ms`,
      );
    }
    if (summary.byTarget.length > 0) {
      lines.push(
        `By target: ${summary.byTarget.map((item) => `${item.target} (${item.total})`).join(", ")}`,
      );
    }
    if (summary.topCommands.length > 0) {
      lines.push("Top commands:");
      for (const item of summary.topCommands.slice(0, 10)) {
        const latencySuffix = item.avgMs !== undefined ? `, avg ${item.avgMs}ms` : "";
        lines.push(
          `- ${item.command}: ${item.total} total (${item.success} success, ${item.failure} failure${latencySuffix})`,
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
    if (summary.topBlockers.length > 0) {
      lines.push("Top blocking reasons:");
      for (const blocker of summary.topBlockers.slice(0, 10)) {
        lines.push(`- ${blocker.reasonCode}: ${blocker.count}`);
      }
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
