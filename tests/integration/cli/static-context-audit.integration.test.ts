import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { project, syncWithApproval } from "../../../src/fixtures/cli-test-helpers.js";

describe("aiw context audit CLI and prompt-cache static file stability", () => {
  it("produces byte-identical static files across repeated sync runs and passes prompt-cache stability audit", async () => {
    const createSyncedRepo = async (): Promise<string> => {
      const cwd = await project();
      await writeFile(
        join(cwd, "package.json"),
        JSON.stringify({
          name: "cache-stable-demo",
          scripts: { test: "vitest run", lint: "eslint ." },
          devDependencies: { typescript: "latest", vitest: "latest", eslint: "latest" },
        }),
      );
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/index.ts"), "export const ok = true;\n");
      expect((await run(["install", "--target", "claude"], cwd)).exitCode).toBe(0);
      expect((await run(["scan"], cwd)).exitCode).toBe(0);
      expect((await run(["recommend", "--select=all"], cwd)).exitCode).toBe(0);
      expect((await syncWithApproval(cwd)).exitCode).toBe(0);
      return cwd;
    };

    const first = await createSyncedRepo();
    const second = await createSyncedRepo();

    const staticPaths = [
      "CLAUDE.md",
      ".claude/skills/ai-init/SKILL.md",
      ".claude/skills/ticket/SKILL.md",
      ".claude/skills/bugfix-diagnosis/SKILL.md",
      ".claude/skills/research/SKILL.md",
      ".claude/rules/project-quality.md",
      ".claude/rules/tdd-project-policy.md",
      ".aiw/generated/context/root-context.md",
    ];

    for (const rel of staticPaths) {
      const a = await readFile(join(first, rel), "utf8");
      const b = await readFile(join(second, rel), "utf8");
      expect(a, `Non-deterministic static output in ${rel}`).toBe(b);
    }

    const auditJson = await run(["context", "audit", "--json"], first);
    expect(auditJson.exitCode).toBe(0);
    const parsed = JSON.parse(auditJson.output!) as {
      status: string;
      cacheStability: { stable: boolean; issues: unknown[] };
      totals: { fixedStartupTokens: number; mcpSchemaTokens: number };
      layers: { harnessSkills: unknown[] };
    };
    expect(parsed.cacheStability.stable).toBe(true);
    expect(parsed.cacheStability.issues).toEqual([]);
    expect(parsed.layers.harnessSkills).toHaveLength(4);
    expect(parsed.totals.mcpSchemaTokens).toBe(0);
    expect(parsed.totals.fixedStartupTokens).toBeLessThan(3000);
  });

  it("audits uninstalled repositories, supports --compact and --strict budget enforcement, and flags volatile cache patterns", async () => {
    const cwd = await project();
    await writeFile(
      join(cwd, "AGENTS.md"),
      "# Repo\nGenerated at: 2026-12-10T10:00:00Z\nAlways use single quotes and 2 spaces for indentation.\n",
    );
    await writeFile(
      join(cwd, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
          docker: { command: "npx", args: ["-y", "docker-mcp"] },
        },
      }),
    );

    const compact = await run(["context", "audit", "--compact"], cwd);
    expect(compact.exitCode).toBe(0);
    expect(compact.output).toContain("cache=volatile");
    expect(compact.output).toContain("mcp=");

    const strictFail = await run(
      ["context", "audit", "--window=50000", "--budget-pct=5", "--strict"],
      cwd,
    );
    expect(strictFail.exitCode).toBe(1);
    expect(strictFail.error).toContain("Static context budget exceeded");
    expect(strictFail.output).toContain("[static_budget_exceeded]");
    expect(strictFail.output).toContain("[cache_volatile_content]");
    expect(strictFail.output).toContain("[redundant_cli_mcp]");
  });
});
