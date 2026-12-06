import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import type { EmbeddingProvider } from "../../../src/models/semantic.js";

describe("semantic CLI indexing and filtered query integration", () => {
  it("indexes schema:2 binary vectors and outputs file:startLine-endLine with --path and --exclude-tests", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-semantic-cli-"));
    try {
      await run(["install", "--target=codex"], cwd);
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "schema: 1\nsemantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );
      await mkdir(join(cwd, "src/auth"), { recursive: true });
      await mkdir(join(cwd, "src/billing"), { recursive: true });
      await writeFile(
        join(cwd, "src/auth/login.ts"),
        "export function authenticateUser(id: string) {\n  return id.length > 0;\n}\n",
      );
      await writeFile(
        join(cwd, "src/auth/login.test.ts"),
        "import { authenticateUser } from './login';\nauthenticateUser('u1');\n",
      );
      await writeFile(
        join(cwd, "src/billing/charge.ts"),
        "export function authenticateUserBilling() { return true; }\n",
      );

      const provider: EmbeddingProvider = {
        available: async (): Promise<boolean> => true,
        embed: async (texts): Promise<number[][]> =>
          texts.map((t) => [t.includes("authenticateUser") ? 1 : 0, 0.1]),
      };
      expect(
        (await run(["semantic", "index"], cwd, { embeddingProvider: provider })).exitCode,
      ).toBe(0);

      const status = await run(["semantic", "status"], cwd);
      expect(status.exitCode).toBe(0);
      expect(status.output).toContain("schema v2, Float32 base64");

      const textRes = await run(
        ["semantic", "query", "authenticateUser", "--path=src/auth", "--exclude-tests"],
        cwd,
        { embeddingProvider: provider },
      );
      expect(textRes.exitCode).toBe(0);
      expect(textRes.output).toContain("src/auth/login.ts:1-");
      expect(textRes.output).not.toContain("login.test.ts");
      expect(textRes.output).not.toContain("src/billing/charge.ts");

      const jsonRes = await run(
        ["semantic", "query", "authenticateUser", "--path=src/auth", "--exclude-tests", "--json"],
        cwd,
        { embeddingProvider: provider },
      );
      const parsed = JSON.parse(jsonRes.output ?? "{}") as {
        matches: { file: string; startLine?: number; endLine?: number }[];
      };
      expect(parsed.matches).toHaveLength(1);
      expect(parsed.matches[0].file).toBe("src/auth/login.ts");
      expect(parsed.matches[0].startLine).toBe(1);
      expect(parsed.matches[0].endLine).toBeGreaterThanOrEqual(3);

      const diskIndex = JSON.parse(
        await readFile(join(cwd, ".aiw/semantic/index.json"), "utf8"),
      ) as { schema: number; chunks: { vectorB64?: string }[] };
      expect(diskIndex.schema).toBe(2);
      expect(typeof diskIndex.chunks[0]?.vectorB64).toBe("string");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("excludes docs, resources, registry, and CHANGELOG.md by default and allows opt-in via --include-docs or settings", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-semantic-code-only-"));
    try {
      await run(["install", "--target=codex"], cwd);
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "schema: 1\nsemantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );
      await mkdir(join(cwd, "src"), { recursive: true });
      await mkdir(join(cwd, "docs"), { recursive: true });
      await mkdir(join(cwd, "resources/skills/demo"), { recursive: true });
      await mkdir(join(cwd, "registry/packs/demo"), { recursive: true });
      await writeFile(
        join(cwd, "src/router.ts"),
        "export function routeRequest() { return 200; }\n",
      );
      await writeFile(join(cwd, "docs/router.md"), "# Router guide\n");
      await writeFile(join(cwd, "resources/skills/demo/SKILL.md"), "# Demo skill\n");
      await writeFile(join(cwd, "registry/packs/demo/pack.yml"), "name: demo\n");
      await writeFile(join(cwd, "CHANGELOG.md"), "# Changelog\n");

      const provider: EmbeddingProvider = {
        available: async (): Promise<boolean> => true,
        embed: async (texts): Promise<number[][]> => texts.map(() => [1, 0]),
      };

      const defaultIdx = await run(["semantic", "index"], cwd, { embeddingProvider: provider });
      expect(defaultIdx.exitCode).toBe(0);
      expect(defaultIdx.output).toContain("code-only");
      const defaultDisk = JSON.parse(
        await readFile(join(cwd, ".aiw/semantic/index.json"), "utf8"),
      ) as { chunks: { file: string }[] };
      expect(defaultDisk.chunks.map((c) => c.file)).toEqual(["src/router.ts"]);

      const defaultStatus = await run(["semantic", "status"], cwd);
      expect(defaultStatus.exitCode).toBe(0);
      expect(defaultStatus.output).toContain("scope: code-only (default)");
      expect(defaultStatus.output).toContain("index freshness: up to date");

      const optInFlag = await run(["semantic", "index", "--include-docs"], cwd, {
        embeddingProvider: provider,
      });
      expect(optInFlag.exitCode).toBe(0);
      expect(optInFlag.output).toContain("code+docs");
      const flagDisk = JSON.parse(
        await readFile(join(cwd, ".aiw/semantic/index.json"), "utf8"),
      ) as { chunks: { file: string }[] };
      const flagFiles = flagDisk.chunks.map((c) => c.file);
      expect(flagFiles).toContain("src/router.ts");
      expect(flagFiles).toContain("docs/router.md");
      expect(flagFiles).toContain("resources/skills/demo/SKILL.md");
      expect(flagFiles).toContain("registry/packs/demo/pack.yml");
      expect(flagFiles).toContain("CHANGELOG.md");

      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "schema: 1\nsemantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n  includeDocs: true\n",
      );
      const settingsStatus = await run(["semantic", "status"], cwd);
      expect(settingsStatus.exitCode).toBe(0);
      expect(settingsStatus.output).toContain("scope: code+docs");
      expect(settingsStatus.output).toContain("index freshness: up to date");

      const badFlag = await run(["semantic", "index", "--bogus"], cwd, {
        embeddingProvider: provider,
      });
      expect(badFlag.exitCode).toBe(1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
