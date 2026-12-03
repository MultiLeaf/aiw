import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "./cli.js";
import {
  createTelemetryEvent,
  extractBlockingReasonCode,
  readTelemetryBuffer,
  summarizeTelemetryEvents,
  type TelemetryConfig,
} from "./telemetry.js";
import { parseUsageSidecar, USAGE_SIDECAR_PATH } from "./usage-sidecar.js";
import { nodeFileSystem } from "./files.js";

const enabled: TelemetryConfig = {
  schema: 1,
  enabled: true,
  includeCommand: true,
  includeOutcome: true,
};

describe("V24-003 enriched local telemetry, unified usage sidecar, and modularized commands", () => {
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

    // Disallowed target/reasonCode values are silently stripped to preserve privacy.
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
  });

  it("records durationMs, target, and reasonCode locally through `run()` and displays them in `telemetry summary`", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v24-003-tel-"));
    try {
      await run(["install", "--target=claude"], cwd);
      await run(["telemetry", "enable"], cwd);
      await run(["status"], cwd);
      await run(["workflow", "start"], cwd);
      // Triggers BlockingError with reason code gate_evidence_missing
      const blocked = await run(["gate", "brainstorming"], cwd);
      expect(blocked.exitCode).toBe(1);

      const events = readTelemetryBuffer(nodeFileSystem, join(cwd, ".aiw"));
      const statusEvent = events.find((e) => e.command === "status");
      expect(statusEvent?.target).toBe("claude");
      expect(typeof statusEvent?.durationMs).toBe("number");
      const gateEvent = events.find((e) => e.command === "gate" && e.outcome === "failure");
      expect(gateEvent?.reasonCode).toBe("gate_evidence_missing");

      const summary = await run(["telemetry", "summary"], cwd);
      expect(summary.exitCode).toBe(0);
      expect(summary.output).toContain("Latency (");
      expect(summary.output).toContain("Top blocking reasons:");
      expect(summary.output).toContain("gate_evidence_missing");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("mirrors `aiw token-usage` records into usage-sidecar.yml and renders unified sidecar entries", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v24-003-usage-"));
    try {
      await run(["install", "--target=codex"], cwd);
      const rec = await run(
        ["usage", "tokens", "--stage=planning", "--budget=4000", "--used=1250"],
        cwd,
      );
      expect(rec.exitCode).toBe(0);

      const sidecarRaw = await readFile(join(cwd, ".aiw", USAGE_SIDECAR_PATH), "utf8");
      const sidecar = parseUsageSidecar(sidecarRaw);
      expect(sidecar).toHaveLength(1);
      expect(sidecar[0].command).toBe("token-usage:planning");
      expect(sidecar[0].tiers["fresh-input"]).toBe(1250);

      // Viewing `aiw token-usage` surfaces both legacy usage.yml and unified sidecar ledger.
      const report = await run(["usage", "tokens"], cwd);
      expect(report.exitCode).toBe(0);
      expect(report.output).toContain("Unified usage sidecar");
      expect(report.output).toContain("fresh-input: 1,250 tokens");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps modularized intelligence and runtime-tools command modules under 450 LOC", async () => {
    const modules = [
      "src/commands/intelligence.ts",
      "src/commands/scan.ts",
      "src/commands/decision-cmd.ts",
      "src/commands/semantic-cmd.ts",
      "src/commands/semantic-query.ts",
      "src/commands/runtime-tools.ts",
      "src/commands/orchestrate-cmd.ts",
      "src/commands/telemetry-cmd.ts",
      "src/commands/hooks-heartbeat.ts",
      "src/commands/ui-plugin.ts",
    ];
    for (const file of modules) {
      const lines = (await readFile(file, "utf8")).split("\n").length;
      expect(lines, `${file} exceeded 450 LOC (${lines})`).toBeLessThanOrEqual(450);
    }
  });
});
