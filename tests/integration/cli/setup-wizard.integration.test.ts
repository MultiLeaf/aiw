import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeFileSystem } from "../../../src/core/files.js";
import { inspectHarnessHooks } from "../../../src/adapters/hook-installer.js";
import { inspectMcpConfig } from "../../../src/mcp/server.js";
import { runCommand } from "../../../src/workflow.js";

function createDemoRepo(pkg: Record<string, unknown>): string {
  const cwd = mkdtempSync(join(tmpdir(), "aiw-v110-001-"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "package.json"), JSON.stringify(pkg, null, 2));
  writeFileSync(join(cwd, "src/index.ts"), "export const answer = 42;\n");
  return cwd;
}

describe("guided one-step aiw setup", () => {
  it("runs a zero-mutation --dry-run preview with --json on an uninitialized repo", async () => {
    const cwd = createDemoRepo({
      name: "setup-dry-run-demo",
      dependencies: { "@prisma/client": "^5.0.0" },
      devDependencies: { typescript: "^5.0.0", vitest: "^4.0.0" },
      scripts: { test: "vitest run" },
    });

    const res = await runCommand(
      ["setup", "--target=claude", "--dry-run", "--json"],
      cwd,
      nodeFileSystem,
    );
    expect(res.exitCode).toBe(0);
    expect(existsSync(join(cwd, ".aiw"))).toBe(false);

    const parsed = JSON.parse(res.output!) as {
      target: string;
      dryRun: boolean;
      applied: boolean;
      profile: { languages: string[]; frameworks: string[] };
      stackPacks: string[];
      mcp: string;
      hooks: string;
      semantic: string;
    };
    expect(parsed.target).toBe("claude");
    expect(parsed.dryRun).toBe(true);
    expect(parsed.applied).toBe(false);
    expect(parsed.profile.frameworks).toContain("prisma");
    expect(parsed.stackPacks).toContain("multileaf/pack-prisma");
    expect(parsed.mcp).toContain("CLI-first default");
    expect(parsed.hooks).toContain("planned");
    expect(parsed.semantic).toContain("BM25 + native search default");
  });

  it("completes full end-to-end setup in one command with --yes (CLI-first by default; --with-mcp opts into MCP)", async () => {
    const cwd = createDemoRepo({
      name: "setup-yes-demo",
      dependencies: { "@prisma/client": "^5.0.0" },
      devDependencies: { typescript: "^5.0.0", vitest: "^4.0.0" },
      scripts: { test: "vitest run" },
    });

    const res = await runCommand(
      ["setup", "--target=claude", "--yes", "--json"],
      cwd,
      nodeFileSystem,
    );
    expect(res.exitCode, res.error ?? res.output).toBe(0);

    const report = JSON.parse(res.output!) as {
      target: string;
      applied: boolean;
      stackPacks: string[];
      sync: { changes: number; conflicts: string[] };
      mcp: string;
      hooks: string;
      doctor: string;
    };
    expect(report.target).toBe("claude");
    expect(report.applied).toBe(true);
    expect(report.stackPacks).toContain("multileaf/pack-prisma");
    expect(report.sync.changes).toBeGreaterThan(0);
    expect(report.sync.conflicts).toEqual([]);
    expect(report.mcp).toContain("CLI-first default");
    expect(report.hooks).toContain("installed");
    expect(report.doctor).toBe("ok");

    // Verify real files materialized on disk (CLI-first: no MCP config installed by default)
    expect(existsSync(join(cwd, ".aiw/manifest.yml"))).toBe(true);
    expect(existsSync(join(cwd, ".aiw/profile.yml"))).toBe(true);
    expect(existsSync(join(cwd, ".aiw/recommendations.yml"))).toBe(true);
    expect(existsSync(join(cwd, ".aiw/resources/skills/prisma-data-access/SKILL.md"))).toBe(true);
    expect(existsSync(join(cwd, ".claude/skills/prisma-data-access/SKILL.md"))).toBe(false);
    expect(existsSync(join(cwd, ".claude/skills/ticket/SKILL.md"))).toBe(true);
    expect(existsSync(join(cwd, ".claude/rules/data-access-policy.md"))).toBe(true);
    expect(inspectMcpConfig(nodeFileSystem, cwd, "claude").state).toBe("missing");
    expect(inspectHarnessHooks(nodeFileSystem, cwd, "claude-code").state).toBe("installed");

    // Opting in with --with-mcp installs MCP cleanly and remains idempotent on rerun
    const withMcp = await runCommand(
      ["setup", "--target=claude", "--yes", "--with-mcp", "--json"],
      cwd,
      nodeFileSystem,
    );
    expect(withMcp.exitCode).toBe(0);
    expect(inspectMcpConfig(nodeFileSystem, cwd, "claude").state).toBe("installed");

    // Re-running setup --yes is idempotent (0 changes, already installed preserved)
    const rerun = await runCommand(
      ["setup", "--target=claude", "--yes", "--json"],
      cwd,
      nodeFileSystem,
    );
    expect(rerun.exitCode).toBe(0);
    const rerunReport = JSON.parse(rerun.output!) as {
      alreadyInstalled: boolean;
      sync: { changes: number };
      mcp: string;
      hooks: string;
    };
    expect(rerunReport.alreadyInstalled).toBe(true);
    expect(rerunReport.sync.changes).toBe(0);
    expect(rerunReport.mcp).toContain("already installed");
    expect(rerunReport.hooks).toContain("already installed");
  });

  it("supports interactive guided prompts and allows declining sync or customizing capabilities", async () => {
    const cwd = createDemoRepo({
      name: "setup-interactive-demo",
      devDependencies: { typescript: "^5.0.0" },
    });

    const answers = [
      "cursor", // target agent
      "brainstorming,requirements-specification", // custom capabilities
      "y", // apply sync
      "y", // install MCP
      "n", // skip hooks
    ];
    const asked: string[] = [];
    const prompt = async (question: string): Promise<string> => {
      asked.push(question);
      return answers.shift() ?? "";
    };

    const res = await runCommand(["setup"], cwd, nodeFileSystem, { prompt });
    expect(res.exitCode, res.error ?? res.output).toBe(0);
    expect(asked.length).toBe(5);
    expect(res.output).toContain("AI Workflow setup complete — target: cursor");
    expect(res.output).toContain("capabilities (2): brainstorming, requirements-specification");
    expect(res.output).toContain("mcp: installed");
    expect(res.output).toContain("hooks: skipped");
    expect(existsSync(join(cwd, ".cursor/rules/core-workflow-standards.mdc"))).toBe(true);
    expect(readFileSync(join(cwd, ".cursor/mcp.json"), "utf8")).toContain("ai-workflow");
  });

  it("fails closed in non-interactive mode without --yes/--dry-run and rejects unknown options", async () => {
    const cwd = createDemoRepo({ name: "setup-guard-demo" });
    const missingFlag = await runCommand(["setup", "--target=codex"], cwd, nodeFileSystem);
    expect(missingFlag.exitCode).toBe(1);
    expect(missingFlag.error).toContain("--yes");

    const badFlag = await runCommand(
      ["setup", "--target=codex", "--yes", "--bogus"],
      cwd,
      nodeFileSystem,
    );
    expect(badFlag.exitCode).toBe(1);
    expect(badFlag.error).toContain("Unknown option: --bogus");
  });
});
