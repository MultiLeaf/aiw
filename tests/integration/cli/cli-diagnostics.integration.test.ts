import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { offerMcpAndHooksOnboarding } from "../../../src/commands/setup.js";
import { nodeFileSystem } from "../../../src/core/files.js";
import { readTelemetryBuffer } from "../../../src/observability/telemetry.js";
import { parseUsageSidecar, USAGE_SIDECAR_PATH } from "../../../src/observability/usage-sidecar.js";

describe("CLI diagnostics, onboarding, telemetry, and usage sidecar integration", () => {
  it("reports resolved decision transport in `aiw decision status`", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-diag-dec-"));
    try {
      await run(["install", "--target=codex"], cwd);
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "schema: 1\ndecision:\n  enabled: true\n  model: qwen2.5:3b\n  baseUrl: http://localhost:11434\n",
      );
      const statusOpenAi = await run(["decision", "status"], cwd);
      expect(statusOpenAi.exitCode).toBe(0);
      expect(statusOpenAi.output).toContain("transport: openai-json");

      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "schema: 1\ndecision:\n  enabled: true\n  model: clef-flash:latest\n  baseUrl: http://localhost:11434\n",
      );
      const statusClef = await run(["decision", "status"], cwd);
      expect(statusClef.exitCode).toBe(0);
      expect(statusClef.output).toContain("transport: systemone");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("fails `aiw doctor` on malformed MCP config and advises when semantic is enabled without MCP", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-diag-doc-"));
    try {
      await run(["install", "--target=claude"], cwd);
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "schema: 1\nsemantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );

      const missingMcp = await run(["doctor"], cwd);
      expect(missingMcp.exitCode).toBe(0);
      expect(missingMcp.output).toContain(
        "Advisory: MCP server is not configured for claude (.mcp.json)",
      );

      await writeFile(join(cwd, ".mcp.json"), "{ invalid-json");
      const brokenMcp = await run(["doctor"], cwd);
      expect(brokenMcp.exitCode).toBe(1);
      expect(brokenMcp.error).toContain("Invalid MCP configuration detected");
      expect(brokenMcp.error).toContain(".mcp.json");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("offers opt-in MCP and harness hooks setup during interactive onboarding", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-diag-onb-"));
    try {
      await run(["install", "--target=claude"], cwd);
      const questions: string[] = [];
      const installed = await offerMcpAndHooksOnboarding(
        nodeFileSystem,
        cwd,
        "claude",
        async (question) => {
          questions.push(question);
          return "y";
        },
      );
      expect(questions).toHaveLength(2);
      expect(installed.mcpPath).toBe(".mcp.json");
      expect(installed.hooksPath).toBe(".claude/settings.json");

      const againQuestions: string[] = [];
      const again = await offerMcpAndHooksOnboarding(
        nodeFileSystem,
        cwd,
        "claude",
        async (question) => {
          againQuestions.push(question);
          return "y";
        },
      );
      expect(againQuestions).toEqual([]);
      expect(again).toEqual({});
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("records durationMs, target, and reasonCode locally through `run()` and displays them in `telemetry summary`", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-diag-tel-"));
    try {
      await run(["install", "--target=claude"], cwd);
      await run(["telemetry", "enable"], cwd);
      await run(["status"], cwd);
      await run(["workflow", "start"], cwd);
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

  it("mirrors `aiw usage tokens` records into usage-sidecar.yml and renders unified sidecar entries", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-diag-usage-"));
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

      const report = await run(["usage", "tokens"], cwd);
      expect(report.exitCode).toBe(0);
      expect(report.output).toContain("Unified usage sidecar");
      expect(report.output).toContain("fresh-input: 1,250 tokens");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
