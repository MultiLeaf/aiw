import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { run } from "./cli.js";
import { buildDashboardModel, renderDashboard, startDashboard } from "./dashboard.js";
import { nodeFileSystem } from "./files.js";
import {
  buildSemanticIndex,
  DEFAULT_SEMANTIC_CONFIG,
  SEMANTIC_INDEX_PATH,
  serializeSemanticIndex,
} from "./semantic.js";
import { TELEMETRY_BUFFER_FILE } from "./telemetry.js";

describe("V26-003 renewed aiw ui dashboard powered by real domain parsers", () => {
  it("hydrates workflows, usage sidecar, telemetry, hooks, MCP, semantic index, and profile via domain parsers", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v26-003-dash-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
      execFileSync("git", ["config", "user.email", "t@e.c"], { cwd });
      execFileSync("git", ["config", "user.name", "Test"], { cwd });
      await writeFile(
        join(cwd, "package.json"),
        JSON.stringify({
          name: "renewed-app",
          scripts: { test: "vitest run", lint: "eslint ." },
          devDependencies: { typescript: "^5.0.0", vitest: "^4.0.0", eslint: "^9.0.0" },
        }),
      );
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/index.ts"), "export const app = 1;\n");
      execFileSync("git", ["add", "."], { cwd });
      execFileSync("git", ["commit", "-qm", "init"], { cwd });

      await run(["install", "--target=claude"], cwd);
      await run(["scan"], cwd);
      await run(["recommend"], cwd);

      // Start concurrent workflows on two branches
      execFileSync("git", ["checkout", "-qb", "feat/ui"], { cwd });
      await run(
        [
          "task",
          "start",
          "--ticket=UI-10",
          "--title=Dashboard renewal",
          "--skip=brainstorming",
          "--skip-reason=clear",
        ],
        cwd,
      );
      execFileSync("git", ["checkout", "-qb", "feat/other"], { cwd });
      await run(
        ["task", "start", "--lane=light", "--lane-reason=tiny tweak", "--ticket=UI-11"],
        cwd,
      );
      execFileSync("git", ["checkout", "-q", "feat/ui"], { cwd });

      // Record usage via grouped `aiw usage record`
      await run(
        [
          "usage",
          "record",
          "--command=implementation",
          "--model=claude-sonnet-4",
          "--workflow=UI-10",
          "--cache-read=2000",
          "--fresh-input=500",
          "--output=300",
        ],
        cwd,
      );

      // Write local telemetry buffer events
      await writeFile(
        join(cwd, ".aiw", TELEMETRY_BUFFER_FILE),
        [
          JSON.stringify({ schema: 1, command: "status", outcome: "success", durationMs: 12 }),
          JSON.stringify({
            schema: 1,
            command: "gate",
            outcome: "failure",
            durationMs: 45,
            reasonCode: "gate_evidence_missing",
          }),
        ].join("\n") + "\n",
      );

      // Install Claude MCP + Claude hooks
      await run(["mcp", "install", "--target=claude"], cwd);
      await run(["hooks", "install", "--target=claude-code"], cwd);

      // Enable semantic settings + build schema v2 index
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "semantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );
      const index = await buildSemanticIndex(
        ["src/index.ts"],
        async (file) => nodeFileSystem.read(join(cwd, file)),
        { available: async () => true, embed: async (texts) => texts.map(() => [1, 0]) },
        { ...DEFAULT_SEMANTIC_CONFIG, enabled: true, model: "nomic-embed-text" },
      );
      await mkdir(join(cwd, ".aiw/semantic"), { recursive: true });
      await writeFile(join(cwd, ".aiw", SEMANTIC_INDEX_PATH), serializeSemanticIndex(index));

      const model = buildDashboardModel(cwd, nodeFileSystem);

      expect(model.target).toBe("claude");
      expect(model.profileSummary?.languages).toContain("typescript");
      expect(model.profileSummary?.testing).toBe("vitest");

      // Active workflow + concurrent branch list
      expect(model.workflow?.branch).toBe("feat/ui");
      expect(model.workflow?.ticket).toBe("UI-10");
      expect(model.workflow?.resolvedStages).toBeGreaterThanOrEqual(1);
      expect(model.workflows).toHaveLength(2);
      expect(model.workflows.find((w) => w.scopeKey === "feat--ui")?.current).toBe(true);
      expect(model.workflows.find((w) => w.scopeKey === "feat--other")?.current).toBe(false);

      // Usage sidecar
      expect(model.usage?.entries).toBe(1);
      expect(model.usage?.totalTokens).toBe(2800);
      expect(model.usage?.cacheHitRate).toBeCloseTo(0.8, 3);
      expect(model.usage?.byModel[0]?.model).toBe("claude-sonnet-4");

      // Telemetry
      expect(model.telemetry?.total).toBe(2);
      expect(model.telemetry?.latency).toEqual({ count: 2, p50Ms: 12, p95Ms: 45, maxMs: 45 });
      expect(model.telemetry?.topBlockers).toEqual([
        { reasonCode: "gate_evidence_missing", count: 1 },
      ]);

      // Integrations
      expect(model.integrations?.hooks.find((h) => h.target === "claude-code")?.state).toBe(
        "installed",
      );
      expect(model.integrations?.mcp.find((m) => m.target === "claude")?.state).toBe("installed");
      expect(model.integrations?.semantic).toEqual({
        enabled: true,
        model: "nomic-embed-text",
        indexed: true,
        schema: 2,
        chunks: 1,
      });

      // Rendered HTML includes every renewed panel and escapes safely
      const html = renderDashboard(model);
      expect(html).toContain("Workflows");
      expect(html).toContain("feat/ui");
      expect(html).toContain("Usage &amp; Tokens");
      expect(html).toContain("claude-sonnet-4");
      expect(html).toContain("Local Telemetry");
      expect(html).toContain("gate_evidence_missing");
      expect(html).toContain("Integrations &amp; Search");
      expect(html).toContain("schema v2 (1 chunks)");

      // Live HTTP server exposes full JSON model on /api/dashboard
      const handle = await startDashboard(cwd, nodeFileSystem, vi.fn());
      try {
        const res = await fetch(`${handle.url}/api/dashboard`);
        expect(res.status).toBe(200);
        const json = (await res.json()) as typeof model;
        expect(json.workflow?.ticket).toBe("UI-10");
        expect(json.usage?.totalTokens).toBe(2800);
        expect(json.integrations?.semantic.schema).toBe(2);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
