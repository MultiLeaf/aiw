import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { nodeFileSystem } from "../../../src/core/files.js";
import { runCommand } from "../../../src/workflow.js";

function setupRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "aiw-flow-002-"));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "flow-002-demo" }));
  return cwd;
}

describe("FLOW-002 telemetry hygiene, summary/purge, and multi-harness hooks", () => {
  it("writes .aiw/.gitignore, summarizes friction + optional usage sidecar, and purges without disabling", async () => {
    const cwd = setupRepo();
    expect((await run(["install", "--target", "antigravity"], cwd)).exitCode).toBe(0);
    expect((await run(["telemetry", "enable"], cwd)).exitCode).toBe(0);

    expect(readFileSync(join(cwd, ".aiw/.gitignore"), "utf8")).toContain("telemetry-buffer.jsonl");

    // Record real CLI commands including previously missing SDD commands (workflow, heartbeat, hooks)
    expect((await run(["status"], cwd)).exitCode).toBe(0);
    expect((await run(["hooks", "status"], cwd)).exitCode).toBe(0);
    expect((await run(["heartbeat", "--session=sess-1"], cwd)).exitCode).toBe(0);
    // Intentional failure to populate friction section
    expect((await run(["gate", "specification"], cwd)).exitCode).toBe(1);

    const summary = await runCommand(["telemetry", "summary"], cwd, nodeFileSystem);
    expect(summary.exitCode).toBe(0);
    expect(summary.output).toContain("Top commands:");
    expect(summary.output).toContain("- heartbeat:");
    expect(summary.output).toContain("- hooks:");
    expect(summary.output).toContain("Friction (commands with failures):");
    expect(summary.output).toContain("- gate:");

    const jsonSummary = await runCommand(
      ["telemetry", "summary", "--json", "--with-usage"],
      cwd,
      nodeFileSystem,
    );
    expect(jsonSummary.exitCode).toBe(0);
    const parsed = JSON.parse(jsonSummary.output ?? "{}") as {
      enabled: boolean;
      telemetry: { total: number; failure: number };
      usage: unknown;
    };
    expect(parsed.enabled).toBe(true);
    expect(parsed.telemetry.total).toBeGreaterThanOrEqual(4);
    expect(parsed.telemetry.failure).toBe(1);
    expect(parsed.usage).toBeNull();

    const purged = await runCommand(["telemetry", "purge"], cwd, nodeFileSystem);
    expect(purged.exitCode).toBe(0);
    expect(purged.output).toContain("Telemetry remains enabled.");
    expect(existsSync(join(cwd, ".aiw/telemetry-buffer.jsonl"))).toBe(false);
  });

  it("installs hooks across harnesses, reports hooks status, and auto-imports transcripts in heartbeat", async () => {
    const cwd = setupRepo();
    expect(
      (await runCommand(["install", "--target", "antigravity"], cwd, nodeFileSystem)).exitCode,
    ).toBe(0);

    // Defaults to active target from manifest (antigravity -> .agents/hooks.json)
    const agyInstall = await runCommand(["hooks", "install"], cwd, nodeFileSystem);
    expect(agyInstall.exitCode).toBe(0);
    expect(agyInstall.output).toContain(".agents/hooks.json");

    expect(
      (await runCommand(["hooks", "install", "--target=pi"], cwd, nodeFileSystem)).exitCode,
    ).toBe(0);
    expect(
      (await runCommand(["hooks", "install", "--target=opencode"], cwd, nodeFileSystem)).exitCode,
    ).toBe(0);
    expect(
      (await runCommand(["hooks", "install", "--target=gemini"], cwd, nodeFileSystem)).exitCode,
    ).toBe(0);

    const status = await runCommand(["hooks", "status"], cwd, nodeFileSystem);
    expect(status.exitCode).toBe(0);
    expect(status.output).toContain("- antigravity [.agents/hooks.json]: installed");
    expect(status.output).toContain("- pi [.pi/extensions/aiw-heartbeat.ts]: installed");
    expect(status.output).toContain("- opencode [.opencode/plugins/aiw-heartbeat.ts]: installed");
    expect(status.output).toContain("- gemini [.gemini/settings.json]: installed");
    expect(status.output).toContain("- cursor [.cursor/hooks.json]: missing");

    // Auto-import a Pi session transcript idempotently via heartbeat
    const transcriptPath = join(cwd, "pi-session.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "message",
        id: "msg-1",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4",
          usage: { input: 100, output: 40, cacheRead: 200, cacheWrite: 10 },
        },
      })}\n`,
    );

    const beat1 = await runCommand(
      ["heartbeat", "--session=pi-1", `--transcript=${transcriptPath}`, "--source=pi"],
      cwd,
      nodeFileSystem,
    );
    expect(beat1.exitCode).toBe(0);
    expect(beat1.output).toContain("imported 1 measured event(s) into usage-sidecar.yml");

    // Second beat with same transcript is idempotent (0 new events) and --json returns clean {}
    const beat2 = await runCommand(
      ["heartbeat", "--session=pi-1", `--transcript=${transcriptPath}`, "--source=pi", "--json"],
      cwd,
      nodeFileSystem,
    );
    expect(beat2.exitCode).toBe(0);
    expect(beat2.output).toBe("{}");

    const combined = await runCommand(
      ["telemetry", "summary", "--with-usage"],
      cwd,
      nodeFileSystem,
    );
    expect(combined.exitCode).toBe(0);
    expect(combined.output).toContain("Usage sidecar (local project ledger");
    expect(combined.output).toContain("claude-sonnet-4");
  });
});
