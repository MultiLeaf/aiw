import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "./cli.js";
import {
  buildSemanticIndex,
  chunkTextWithLines,
  decodeFloat32Base64,
  DEFAULT_SEMANTIC_CONFIG,
  encodeFloat32Base64,
  normalizeVectorFloat32,
  parseSemanticIndex,
  parseSemanticQueryArgs,
  serializeSemanticIndex,
  type EmbeddingProvider,
  type SemanticIndex,
} from "./semantic.js";
import { filterBySearchPath } from "./semantic-search.js";

describe("V25-001 semantic engine v2 (schema:2 binary vectors, line ranges, overlap, filters)", () => {
  it("encodes unit-normalized Float32 base64 vectors much smaller than raw JSON arrays and round-trips cleanly", () => {
    const raw = Array.from({ length: 768 }, (_, i) => Math.sin(i * 0.137));
    const normalized = normalizeVectorFloat32(raw);
    const norm = Math.sqrt(normalized.reduce((acc, v) => acc + v * v, 0));
    expect(norm).toBeCloseTo(1, 5);

    const b64 = encodeFloat32Base64(normalized);
    expect(decodeFloat32Base64(b64)).toEqual(normalized);
    // Float32 base64 (~4.1 KB for 768 dims) is dramatically smaller than JSON float64 arrays (~15 KB).
    expect(b64.length).toBeLessThan(JSON.stringify(raw).length / 3);
  });

  it("chunks text with accurate 1-based startLine/endLine and boundary overlap", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
    const content = lines.join("\n");
    const chunks = chunkTextWithLines(content, 240, 3);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0].startLine).toBe(1);
    expect(chunks[0].endLine).toBeGreaterThan(1);
    // Second chunk overlaps the end of the first chunk by up to 3 lines while making forward progress.
    expect(chunks[1].startLine).toBeLessThanOrEqual(chunks[0].endLine);
    expect(chunks[1].startLine).toBeGreaterThan(chunks[0].startLine);
    expect(chunks[chunks.length - 1].endLine).toBe(30);
  });

  it("serializes schema:2 indexes with vectorB64 and remains backward-compatible with schema:1", async () => {
    const provider: EmbeddingProvider = {
      available: async (): Promise<boolean> => true,
      embed: async (texts): Promise<number[][]> => texts.map(() => [3, 4, 0]),
    };
    const index = await buildSemanticIndex(
      ["src/a.ts"],
      async () => "line1\nline2\nline3",
      provider,
      { ...DEFAULT_SEMANTIC_CONFIG, enabled: true },
    );
    expect(index.schema).toBe(2);
    expect(index.chunks[0].startLine).toBe(1);
    expect(index.chunks[0].endLine).toBe(3);

    const serialized = serializeSemanticIndex(index);
    const rawJson = JSON.parse(serialized) as {
      schema: number;
      chunks: { vectorB64?: string; vector?: number[]; startLine?: number; endLine?: number }[];
    };
    expect(rawJson.schema).toBe(2);
    expect(typeof rawJson.chunks[0].vectorB64).toBe("string");
    expect(rawJson.chunks[0].vector).toBeUndefined();
    expect(parseSemanticIndex(serialized)).toEqual(index);

    // Schema v1 legacy JSON index still parses cleanly.
    const legacyV1: SemanticIndex = {
      schema: 1,
      model: "nomic-embed-text",
      chunks: [{ file: "src/legacy.ts", text: "export const legacy = 1;", vector: [1, 0] }],
    };
    expect(parseSemanticIndex(JSON.stringify(legacyV1))).toEqual(legacyV1);
  });

  it("filters chunks by path prefix, glob, and --exclude-tests", () => {
    const items = [
      { file: "src/auth/login.ts" },
      { file: "src/auth/login.test.ts" },
      { file: "src/billing/invoice.ts" },
      { file: "docs/auth.md" },
    ];
    expect(filterBySearchPath(items, { pathFilter: "src/auth" }).map((i) => i.file)).toEqual([
      "src/auth/login.ts",
      "src/auth/login.test.ts",
    ]);
    expect(
      filterBySearchPath(items, { pathFilter: "src/**/*.ts", excludeTests: true }).map(
        (i) => i.file,
      ),
    ).toEqual(["src/auth/login.ts", "src/billing/invoice.ts"]);
    expect(filterBySearchPath(items, { excludeTests: true }).map((i) => i.file)).not.toContain(
      "src/auth/login.test.ts",
    );
  });

  it("parses --path and --exclude-tests and outputs file:startLine-endLine in CLI and JSON", async () => {
    expect(
      parseSemanticQueryArgs(["login", "--path=src/auth", "--exclude-tests", "--json"]),
    ).toEqual({
      text: "login",
      rerank: false,
      refresh: false,
      mode: "hybrid",
      json: true,
      pathFilter: "src/auth",
      excludeTests: true,
    });
    expect(parseSemanticQueryArgs(["login", "--path="])).toBeUndefined();

    const cwd = await mkdtemp(join(tmpdir(), "aiw-v25-001-"));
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

      // Confirm on-disk index uses schema 2 vectorB64.
      const diskIndex = JSON.parse(
        await readFile(join(cwd, ".aiw/semantic/index.json"), "utf8"),
      ) as { schema: number; chunks: { vectorB64?: string }[] };
      expect(diskIndex.schema).toBe(2);
      expect(typeof diskIndex.chunks[0]?.vectorB64).toBe("string");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
