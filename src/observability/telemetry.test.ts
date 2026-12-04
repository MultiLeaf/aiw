import { describe, expect, it } from "vitest";
import { REGISTERED_COMMANDS } from "../workflow.js";
import {
  createTelemetryEvent,
  ensureTelemetryBufferIgnored,
  extractBlockingReasonCode,
  isTelemetryConfigured,
  maybeOfferTelemetryConsent,
  purgeTelemetryBuffer,
  readTelemetryBuffer,
  recordConfiguredTelemetry,
  serializeTelemetryMapping,
  summarizeTelemetryEvents,
  TELEMETRY_BUFFER_CAP,
  TELEMETRY_COMMANDS,
  parseTelemetryConfig,
  serializeTelemetryConfig,
  type TelemetryConfig,
} from "./telemetry.js";
import type { FileSystem } from "../core/types.js";
import { saveSettingsSection } from "../core/settings.js";

const enabled: TelemetryConfig = {
  schema: 1,
  enabled: true,
  includeCommand: true,
  includeOutcome: true,
};

describe("telemetry privacy", () => {
  it("round-trips explicit telemetry preferences", () => {
    expect(parseTelemetryConfig(serializeTelemetryConfig(enabled))).toEqual(enabled);
    expect(() => parseTelemetryConfig("schema: 2\n")).toThrow("version 1");
    expect(() =>
      parseTelemetryConfig(
        "unrelated:\n  schema: 1\n  enabled: true\n  privacy:\n    include_command: true\n    include_outcome: true\n",
      ),
    ).toThrow("Telemetry");
    expect(() =>
      parseTelemetryConfig(`${serializeTelemetryConfig(enabled)}token: secret\n`),
    ).toThrow("structure");
  });

  it("creates only allowlisted aggregate fields", () => {
    expect(createTelemetryEvent("scan", { exitCode: 1, error: "secret path" }, enabled)).toEqual({
      schema: 1,
      command: "scan",
      outcome: "failure",
    });
    expect(
      createTelemetryEvent(
        "ordinary-secret",
        { exitCode: 0 },
        { ...enabled, includeOutcome: false },
      ),
    ).toEqual({ schema: 1, command: "unknown" });
    expect(
      createTelemetryEvent("semantic", { exitCode: 0 }, { ...enabled, includeOutcome: false }),
    ).toEqual({ schema: 1, command: "semantic" });
    expect(
      createTelemetryEvent("decision", { exitCode: 1 }, { ...enabled, includeCommand: false }),
    ).toEqual({ schema: 1, outcome: "failure" });
  });

  it("emits nothing unless telemetry is explicitly enabled", () => {
    expect(createTelemetryEvent("scan", { exitCode: 0 }, { ...enabled, enabled: false })).toBe(
      undefined,
    );
  });
});

describe("local telemetry buffer", () => {
  it("accumulates events in a rotated local buffer without a host client", async () => {
    const files: Record<string, string> = {};
    const fs = memoryFs(files);
    saveSettingsSection(fs, ".aiw", "telemetry", serializeTelemetryMapping(enabled));
    await recordConfiguredTelemetry(fs, ".aiw", undefined, "scan", { exitCode: 0 });
    await recordConfiguredTelemetry(fs, ".aiw", undefined, "doctor", { exitCode: 1 });
    const buffered = readTelemetryBuffer(fs, ".aiw");
    expect(buffered).toEqual([
      { schema: 1, command: "scan", outcome: "success" },
      { schema: 1, command: "doctor", outcome: "failure" },
    ]);
  });

  it("keeps only the most recent events up to the retention cap", async () => {
    const files: Record<string, string> = {};
    const fs = memoryFs(files);
    saveSettingsSection(fs, ".aiw", "telemetry", serializeTelemetryMapping(enabled));
    for (let index = 0; index < TELEMETRY_BUFFER_CAP + 5; index += 1)
      await recordConfiguredTelemetry(fs, ".aiw", undefined, "scan", { exitCode: 0 });
    const buffered = readTelemetryBuffer(fs, ".aiw");
    expect(buffered).toHaveLength(TELEMETRY_BUFFER_CAP);
    expect(files[".aiw/telemetry-buffer.jsonl"].trim().split("\n")).toHaveLength(
      TELEMETRY_BUFFER_CAP,
    );
  });

  it("records nothing locally when telemetry is disabled or unconfigured", async () => {
    const files: Record<string, string> = {};
    const fs = memoryFs(files);
    await recordConfiguredTelemetry(fs, ".aiw", undefined, "scan", { exitCode: 0 });
    expect(fs.exists(".aiw/telemetry-buffer.jsonl")).toBe(false);
    saveSettingsSection(
      fs,
      ".aiw",
      "telemetry",
      serializeTelemetryMapping({ ...enabled, enabled: false }),
    );
    await recordConfiguredTelemetry(fs, ".aiw", undefined, "scan", { exitCode: 0 });
    expect(fs.exists(".aiw/telemetry-buffer.jsonl")).toBe(false);
  });

  it("prefers the host client and never buffers alongside it", async () => {
    const files: Record<string, string> = {};
    const fs = memoryFs(files);
    saveSettingsSection(fs, ".aiw", "telemetry", serializeTelemetryMapping(enabled));
    const recorded: unknown[] = [];
    await recordConfiguredTelemetry(
      fs,
      ".aiw",
      { record: async (e) => void recorded.push(e) },
      "scan",
      { exitCode: 0 },
    );
    expect(recorded).toEqual([{ schema: 1, command: "scan", outcome: "success" }]);
    expect(fs.exists(".aiw/telemetry-buffer.jsonl")).toBe(false);
  });

  it("purges the buffer", async () => {
    const files: Record<string, string> = {};
    const fs = memoryFs(files);
    saveSettingsSection(fs, ".aiw", "telemetry", serializeTelemetryMapping(enabled));
    await recordConfiguredTelemetry(fs, ".aiw", undefined, "scan", { exitCode: 0 });
    expect(readTelemetryBuffer(fs, ".aiw")).toHaveLength(1);
    purgeTelemetryBuffer(fs, ".aiw");
    expect(readTelemetryBuffer(fs, ".aiw")).toEqual([]);
  });

  it("offers telemetry consent once during doctor when interactive and unset", async () => {
    const files: Record<string, string> = {};
    const fs = memoryFs(files);
    const questions: string[] = [];
    const first = await maybeOfferTelemetryConsent(fs, ".aiw", true, async (question) => {
      questions.push(question);
      return "y";
    });
    expect(first.prompted).toBe(true);
    expect(first.enabled).toBe(true);
    expect(questions.length).toBe(1);
    expect(questions[0]).toContain("command name");
    expect(isTelemetryConfigured(fs, ".aiw")).toBe(true);
    const second = await maybeOfferTelemetryConsent(fs, ".aiw", true, async () => {
      throw new Error("must not prompt again");
    });
    expect(second.prompted).toBe(false);
    expect(second.enabled).toBe(true);
  });

  it("never prompts for telemetry consent in non-interactive doctor runs", async () => {
    const files: Record<string, string> = {};
    const fs = memoryFs(files);
    const result = await maybeOfferTelemetryConsent(fs, ".aiw", false, async () => {
      throw new Error("must not prompt");
    });
    expect(result.prompted).toBe(false);
    expect(result.enabled).toBe(false);
    expect(isTelemetryConfigured(fs, ".aiw")).toBe(false);
  });

  it("ignores telemetry-buffer.jsonl in .aiw/.gitignore idempotently and skips corrupted JSONL lines (FLOW-002)", async () => {
    const files: Record<string, string> = {
      ".aiw/.gitignore": "semantic/\n",
      ".aiw/telemetry-buffer.jsonl":
        '{"schema":1,"command":"scan","outcome":"success"}\n{corrupted\n{"schema":99,"command":"bad"}\n{"schema":1,"command":"gate","outcome":"failure"}\n',
    };
    const fs = memoryFs(files);
    ensureTelemetryBufferIgnored(fs, ".aiw");
    ensureTelemetryBufferIgnored(fs, ".aiw");
    expect(files[".aiw/.gitignore"]).toBe("semantic/\ntelemetry-buffer.jsonl\n");

    const parsed = readTelemetryBuffer(fs, ".aiw");
    expect(parsed).toEqual([
      { schema: 1, command: "scan", outcome: "success" },
      { schema: 1, command: "gate", outcome: "failure" },
    ]);

    const summary = summarizeTelemetryEvents([
      ...parsed,
      { schema: 1, command: "gate", outcome: "failure" },
      { schema: 1, command: "scan", outcome: "success" },
      { schema: 1, command: "scan", outcome: "success" },
    ]);
    expect(summary.total).toBe(5);
    expect(summary.success).toBe(3);
    expect(summary.failure).toBe(2);
    expect(summary.successRate).toBe(0.6);
    expect(summary.topCommands[0]?.command).toBe("scan");
    expect(summary.friction[0]).toMatchObject({ command: "gate", failure: 2, failureRate: 1 });
  });
});

function memoryFs(files: Record<string, string>): FileSystem {
  return {
    exists: (path: string): boolean => path in files,
    read: (path: string): string => files[path],
    write: (path: string, content: string): void => {
      files[path] = content;
    },
    mkdir: (): void => {},
    remove: (path: string): void => {
      delete files[path];
    },
  };
}

describe("telemetry reason codes and latency summaries", () => {
  it("extracts allowlisted blocking reason codes and rejects arbitrary error strings", () => {
    expect(extractBlockingReasonCode("Blocked [reason: gate_evidence_missing] fix artifact")).toBe(
      "gate_evidence_missing",
    );
    expect(extractBlockingReasonCode("Error [reason: secret_user_path]")).toBeUndefined();
    expect(extractBlockingReasonCode("plain failure without reason")).toBeUndefined();

    const event = createTelemetryEvent(
      "gate",
      { exitCode: 1, error: "Blocked [reason: approval_gate_missing]" },
      enabled,
      { durationMs: 42.6, target: "codex" },
    );
    expect(event).toEqual({
      schema: 1,
      command: "gate",
      outcome: "failure",
      durationMs: 43,
      reasonCode: "approval_gate_missing",
      target: "codex",
    });

    const sanitized = createTelemetryEvent("scan", { exitCode: 1 }, enabled, {
      durationMs: -5,
      reasonCode: "not_in_allowlist",
      target: "custom-secret-host",
    });
    expect(sanitized).toEqual({ schema: 1, command: "scan", outcome: "failure" });
  });

  it("computes p50/p95/max latency and top blocking reasons in summarizeTelemetryEvents", () => {
    const summary = summarizeTelemetryEvents([
      { schema: 1, command: "status", outcome: "success", durationMs: 10, target: "codex" },
      { schema: 1, command: "status", outcome: "success", durationMs: 30, target: "codex" },
      {
        schema: 1,
        command: "gate",
        outcome: "failure",
        durationMs: 120,
        reasonCode: "gate_evidence_missing",
      },
      {
        schema: 1,
        command: "gate",
        outcome: "failure",
        durationMs: 200,
        reasonCode: "gate_evidence_missing",
      },
      {
        schema: 1,
        command: "approve",
        outcome: "failure",
        durationMs: 50,
        reasonCode: "approval_gate_missing",
      },
    ]);
    expect(summary.latency).toEqual({
      count: 5,
      p50Ms: 50,
      p95Ms: 200,
      maxMs: 200,
    });
    expect(summary.topBlockers).toEqual([
      { reasonCode: "gate_evidence_missing", count: 2 },
      { reasonCode: "approval_gate_missing", count: 1 },
    ]);
    const gateStats = summary.topCommands.find((c) => c.command === "gate");
    expect(gateStats?.avgMs).toBe(160);
    expect(gateStats?.maxMs).toBe(200);
    expect(summary.byTarget).toEqual([{ target: "codex", total: 2, success: 2, failure: 0 }]);
    expect(summary.unrecordedOutcome).toBe(0);
  });

  it("extracts allowlisted blocking reason codes from JSON --json error payloads", () => {
    expect(
      extractBlockingReasonCode(
        JSON.stringify({ blocked: true, reason_code: "gate_evidence_missing" }),
      ),
    ).toBe("gate_evidence_missing");
    expect(
      extractBlockingReasonCode(JSON.stringify({ blocked: true, reason_code: "not_allowed" })),
    ).toBeUndefined();
    const event = createTelemetryEvent(
      "gate",
      {
        exitCode: 1,
        output: JSON.stringify({ blocked: true, reason_code: "approval_gate_missing" }),
      },
      enabled,
      { durationMs: 15, target: "claude" },
    );
    expect(event).toEqual({
      schema: 1,
      command: "gate",
      outcome: "failure",
      durationMs: 15,
      reasonCode: "approval_gate_missing",
      target: "claude",
    });
  });

  it("tracks excluded outcomes honestly without inflating success count and pins TELEMETRY_COMMANDS", () => {
    const summary = summarizeTelemetryEvents([
      { schema: 1, command: "status", target: "claude" },
      { schema: 1, command: "status", outcome: "failure", target: "claude" },
      { schema: 1, command: "scan", outcome: "success", target: "codex" },
    ]);
    expect(summary.total).toBe(3);
    expect(summary.success).toBe(1);
    expect(summary.failure).toBe(1);
    expect(summary.unrecordedOutcome).toBe(1);
    expect(summary.successRate).toBe(0.5);
    expect(summary.byTarget).toEqual([
      { target: "claude", total: 2, success: 0, failure: 1 },
      { target: "codex", total: 1, success: 1, failure: 0 },
    ]);
    const statusStats = summary.topCommands.find((c) => c.command === "status");
    expect(statusStats).toMatchObject({ total: 2, success: 0, failure: 1, failureRate: 1 });

    const missing = REGISTERED_COMMANDS.filter((cmd) => !TELEMETRY_COMMANDS.has(cmd));
    expect(missing).toEqual([]);
  });
});
