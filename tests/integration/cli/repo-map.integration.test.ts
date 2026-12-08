import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { advanceWorkflowTo } from "../../../src/fixtures/cli-test-helpers.js";
import { parseRepoMap } from "../../../src/intelligence/repo-map.js";

async function seedMultiModuleRepo(cwd: string): Promise<void> {
  await mkdir(join(cwd, "src/auth"), { recursive: true });
  await mkdir(join(cwd, "src/api"), { recursive: true });
  await mkdir(join(cwd, "src/billing"), { recursive: true });
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({ name: "demo-repo", version: "1.0.0" }, null, 2),
  );
  await writeFile(
    join(cwd, "src/auth/token.ts"),
    "export function issueToken(userId: string) {\n  return `tok_${userId}`;\n}\nexport interface TokenPayload { userId: string; }\n",
  );
  await writeFile(
    join(cwd, "src/api/session.ts"),
    "import { issueToken } from '../auth/token.js';\nexport function createSession(id: string) {\n  return issueToken(id);\n}\n",
  );
  await writeFile(
    join(cwd, "src/billing/invoice.ts"),
    "import { issueToken } from '../auth/token.js';\nexport function signInvoice(id: string) {\n  return issueToken(id);\n}\n",
  );
}

describe("structural repo map CLI integration", () => {
  it("builds .aiw/repo-map.yml during scan, serves aiw map queries, and enriches scope check + plan/diagnosis", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-repo-map-cli-"));
    try {
      await seedMultiModuleRepo(cwd);
      expect((await run(["install", "--target=codex"], cwd)).exitCode).toBe(0);
      expect((await run(["scan"], cwd)).exitCode).toBe(0);

      const diskMap = parseRepoMap(await readFile(join(cwd, ".aiw/repo-map.yml"), "utf8"));
      expect(diskMap.fileCount).toBe(3);
      expect(diskMap.modules.find((m) => m.module === "src/auth")?.dependedOnBy).toEqual([
        "src/api",
        "src/billing",
      ]);

      const cachedMap = await run(
        ["map", "--focus=src/auth/token.ts", "--budget=2000", "--json"],
        cwd,
      );
      expect(cachedMap.exitCode).toBe(0);
      const parsedMap = JSON.parse(cachedMap.output ?? "{}") as {
        refreshed: boolean;
        focusModules: string[];
        matchedFiles: { path: string; symbols: string[] }[];
      };
      expect(parsedMap.refreshed).toBe(false);
      expect(parsedMap.focusModules).toEqual(["src/auth"]);
      expect(parsedMap.matchedFiles[0]?.path).toBe("src/auth/token.ts");
      expect(parsedMap.matchedFiles[0]?.symbols).toContain("fn issueToken");

      const refreshedMap = await run(["map", "--refresh", "--json"], cwd);
      expect(refreshedMap.exitCode).toBe(0);
      expect((JSON.parse(refreshedMap.output ?? "{}") as { refreshed: boolean }).refreshed).toBe(
        true,
      );

      const badBudget = await run(["map", "--budget=100"], cwd);
      expect(badBudget.exitCode).toBe(1);
      expect(badBudget.error).toContain("--budget");

      const scopeJson = await run(
        ["scope", "check", "--phase=pre-edit", "--files=src/auth/token.ts", "--json"],
        cwd,
      );
      expect(scopeJson.exitCode).toBe(0);
      const parsedScope = JSON.parse(scopeJson.output ?? "{}") as {
        blastRadius?: {
          directModules: string[];
          dependentModules: string[];
          dependentFiles: string[];
          summary: string;
        };
      };
      expect(parsedScope.blastRadius?.directModules).toEqual(["src/auth"]);
      expect(parsedScope.blastRadius?.dependentModules).toEqual(["src/api", "src/billing"]);
      expect(parsedScope.blastRadius?.dependentFiles).toEqual([
        "src/api/session.ts",
        "src/billing/invoice.ts",
      ]);

      const scopeText = await run(
        ["scope", "check", "--phase=pre-edit", "--files=src/auth/token.ts"],
        cwd,
      );
      expect(scopeText.exitCode).toBe(0);
      expect(scopeText.output).toContain("Blast radius: src/auth -> depended on by 2 module(s)");

      const startBugfix = await run(["workflow", "start", "--process=bugfix"], cwd);
      expect(startBugfix.exitCode).toBe(0);

      const diagWithMap = await run(["diagnosis", "--title=issueToken regression"], cwd);
      expect(diagWithMap.exitCode).toBe(0);
      const diagPath = diagWithMap.output?.replace("Diagnosis artifact created: ", "").trim() ?? "";
      const diagText = await readFile(diagPath, "utf8");
      expect(diagText).toContain("## Structural Repo Map (Advisory — Zero-Ollama)");
      expect(diagText).toContain("src/auth/token.ts");

      const diagWithoutMap = await run(["diagnosis", "--title=No map diag", "--no-map"], cwd);
      expect(diagWithoutMap.exitCode).toBe(0);
      const diagNoMapText = await readFile(diagPath, "utf8");
      expect(diagNoMapText).not.toContain("## Structural Repo Map");

      expect((await run(["workflow", "abandon", "--reason=test plan stage"], cwd)).exitCode).toBe(
        0,
      );
      await advanceWorkflowTo(cwd, "plan");

      const planWithMap = await run(["plan", "--title=Refresh issueToken flow"], cwd);
      expect(planWithMap.exitCode).toBe(0);
      const planPath =
        planWithMap.output?.replace("Implementation plan created: ", "").trim() ?? "";
      const planText = await readFile(planPath, "utf8");
      expect(planText).toContain("## Structural Repo Map (Advisory — Zero-Ollama)");
      expect(planText).toContain("src/auth/token.ts: fn issueToken");

      const planWithoutMap = await run(["plan", "--title=No map plan", "--no-map"], cwd);
      expect(planWithoutMap.exitCode).toBe(0);
      const planNoMapText = await readFile(planPath, "utf8");
      expect(planNoMapText).not.toContain("## Structural Repo Map");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
