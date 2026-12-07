import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../cli.js";
import {
  buildSemanticIndex,
  DEFAULT_SEMANTIC_CONFIG,
  inspectSemanticIndexFreshness,
  parseSemanticQueryArgs,
  type EmbeddingProvider,
  type SemanticIndex,
} from "./semantic.js";

function createKeywordEmbedder(calls?: string[][]): EmbeddingProvider {
  return {
    available: async (): Promise<boolean> => true,
    embed: async (texts: string[]): Promise<number[][]> => {
      calls?.push(texts);
      return texts.map((text) => [
        text.toLowerCase().includes("session") ? 1 : 0,
        text.toLowerCase().includes("billing") ? 1 : 0,
        text.toLowerCase().includes("telemetry") ? 1 : 0,
      ]);
    },
  };
}

describe("semantic retrieval ergonomics", () => {
  it("parses positional and --text query arguments alongside --mode, --top-k, --refresh, --rerank, and --json", () => {
    expect(parseSemanticQueryArgs(["auth", "session", "token"])).toEqual({
      text: "auth session token",
      rerank: false,
      refresh: false,
      mode: "hybrid",
      json: false,
    });
    expect(
      parseSemanticQueryArgs([
        "--refresh",
        "billing",
        "invoice",
        "--rerank",
        "--mode=vector",
        "--top-k=3",
        "--json",
      ]),
    ).toEqual({
      text: "billing invoice",
      rerank: true,
      refresh: true,
      mode: "vector",
      json: true,
      topK: 3,
    });
    expect(parseSemanticQueryArgs(["--text=session lookup", "--mode=lexical"])).toEqual({
      text: "session lookup",
      rerank: false,
      refresh: false,
      mode: "lexical",
      json: false,
    });
    expect(parseSemanticQueryArgs([])).toBeUndefined();
    expect(parseSemanticQueryArgs(["--unknown", "query"])).toBeUndefined();
    expect(parseSemanticQueryArgs(["--mode=bogus", "query"])).toBeUndefined();
    expect(parseSemanticQueryArgs(["--top-k=0", "query"])).toBeUndefined();
    expect(parseSemanticQueryArgs(["--text=session", "extra"])).toBeUndefined();
    expect(parseSemanticQueryArgs(["--text="])).toBeUndefined();
  });

  it("inspects semantic index freshness for legacy and incremental indexes", async () => {
    const legacyIndex: SemanticIndex = {
      schema: 1,
      model: "nomic-embed-text",
      chunks: [{ file: "src/a.ts", text: "export const a = 1;", vector: [1, 0, 0] }],
    };
    const legacy = await inspectSemanticIndexFreshness(
      legacyIndex,
      ["src/a.ts"],
      async () => "export const a = 1;",
      { ...DEFAULT_SEMANTIC_CONFIG, enabled: true },
    );
    expect(legacy.incremental).toBe(false);

    const files: Record<string, string> = {
      "src/a.ts": "export const a = 1;",
      "src/b.ts": "export const b = 2;",
      "package-lock.json": '{"lockfileVersion": 3}',
    };
    const config = { ...DEFAULT_SEMANTIC_CONFIG, enabled: true };
    const saved = await buildSemanticIndex(
      ["src/a.ts", "src/b.ts", "package-lock.json"],
      async (file) => files[file],
      createKeywordEmbedder(),
      config,
    );
    const clean = await inspectSemanticIndexFreshness(
      saved,
      ["src/a.ts", "src/b.ts", "package-lock.json"],
      async (file) => files[file],
      config,
    );
    expect(clean).toEqual({
      incremental: true,
      addedFiles: 0,
      changedFiles: 0,
      removedFiles: 0,
      totalStale: 0,
    });

    const mutated: Record<string, string> = {
      "src/a.ts": "export const a = 999;",
      "src/c.ts": "export const c = 3;",
      "package-lock.json": '{"lockfileVersion": 4}',
    };
    const stale = await inspectSemanticIndexFreshness(
      saved,
      ["src/a.ts", "src/c.ts", "package-lock.json"],
      async (file) => mutated[file],
      config,
    );
    expect(stale).toEqual({
      incremental: true,
      addedFiles: 1,
      changedFiles: 1,
      removedFiles: 1,
      totalStale: 3,
    });
  });

  it("supports positional semantic queries, stale advisories, and incremental --refresh", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-sem-erg-"));
    try {
      await run(["install", "--target=codex"], cwd);
      await writeFile(
        join(cwd, ".aiw/semantic.yml"),
        "semantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(
        join(cwd, "src/session.ts"),
        "export function validateSession() { return true; }\n",
      );

      // Missing index advisory in doctor
      const doctorMissing = await run(["doctor"], cwd);
      expect(doctorMissing.exitCode).toBe(0);
      expect(doctorMissing.output).toContain("semantic mapping is enabled but index is missing");

      // Build index directly via --refresh on first positional query
      const firstCalls: string[][] = [];
      const firstQuery = await run(["semantic", "query", "validate", "session", "--refresh"], cwd, {
        embeddingProvider: createKeywordEmbedder(firstCalls),
      });
      expect(firstQuery.exitCode).toBe(0);
      expect(firstQuery.output).toContain("src/session.ts");
      expect(firstQuery.output).toContain("Index refreshed:");
      expect(firstCalls.length).toBe(2); // 1 batch for index build + 1 for query

      // Status reports up to date
      const freshStatus = await run(["semantic", "status"], cwd);
      expect(freshStatus.exitCode).toBe(0);
      expect(freshStatus.output).toContain("index freshness: up to date");

      // Add a new file on disk -> status and non-refresh query warn without re-embedding
      await writeFile(
        join(cwd, "src/billing.ts"),
        "export function chargeBilling() { return 42; }\n",
      );
      const staleStatus = await run(["semantic", "status"], cwd);
      expect(staleStatus.output).toContain("1 stale file(s)");

      const queryOnlyCalls: string[][] = [];
      const staleQuery = await run(["semantic", "query", "session"], cwd, {
        embeddingProvider: createKeywordEmbedder(queryOnlyCalls),
      });
      expect(staleQuery.exitCode).toBe(0);
      expect(queryOnlyCalls).toHaveLength(1); // query embedding only, zero re-index network calls
      expect(staleQuery.output).toContain("Advisory: 1 file(s) changed since last index");

      // --refresh embeds only the 1 new file and immediately returns it
      const refreshCalls: string[][] = [];
      const refreshedQuery = await run(["semantic", "query", "billing", "--refresh"], cwd, {
        embeddingProvider: createKeywordEmbedder(refreshCalls),
      });
      expect(refreshedQuery.exitCode).toBe(0);
      expect(refreshedQuery.output).toContain("src/billing.ts");
      expect(refreshedQuery.output).toContain("Index refreshed: 1 embedded");
      expect(refreshCalls[0]).toHaveLength(1); // only the new billing file was embedded
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("advises on legacy semantic indexes without fileHashes in doctor, status, and query", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-sem-legacy-"));
    try {
      await run(["install", "--target=codex"], cwd);
      await writeFile(
        join(cwd, ".aiw/semantic.yml"),
        "semantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );
      await mkdir(join(cwd, ".aiw/semantic"), { recursive: true });
      await writeFile(
        join(cwd, ".aiw/semantic/index.json"),
        JSON.stringify({
          schema: 1,
          model: "nomic-embed-text",
          chunks: [
            { file: "src/session.ts", text: "export const session = 1;", vector: [1, 0, 0] },
          ],
        }),
      );

      const doctor = await run(["doctor"], cwd);
      expect(doctor.exitCode).toBe(0);
      expect(doctor.output).toContain("predates incremental hashing");

      const status = await run(["semantic", "status"], cwd);
      expect(status.exitCode).toBe(0);
      expect(status.output).toContain("legacy (no file hashes");

      const query = await run(["semantic", "query", "--text=session"], cwd, {
        embeddingProvider: createKeywordEmbedder(),
      });
      expect(query.exitCode).toBe(0);
      expect(query.output).toContain("predates incremental hashing");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("renders the semantic search section into AGENTS.md when syncing with an index", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-sem-agents-"));
    try {
      await writeFile(
        join(cwd, "package.json"),
        JSON.stringify({ scripts: { test: "vitest run" }, devDependencies: { typescript: "^5" } }),
      );
      await run(["install", "--target=codex"], cwd);
      await writeFile(
        join(cwd, ".aiw/semantic.yml"),
        "semantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );
      await mkdir(join(cwd, ".aiw/semantic"), { recursive: true });
      await writeFile(
        join(cwd, ".aiw/semantic/index.json"),
        JSON.stringify({ schema: 1, model: "nomic-embed-text", fileHashes: {}, chunks: [] }),
      );
      await run(["scan"], cwd, { embeddingProvider: createKeywordEmbedder() });
      await run(["recommend", "--select=verification"], cwd);
      const preview = await run(["sync", "--preview"], cwd);
      const fp = JSON.parse(preview.output?.match(/\{[\s\S]*\}/)?.[0] ?? "{}")["fingerprint"];
      const synced = await run(["sync", `--approve-plan=${fp}`], cwd);
      expect(synced.exitCode).toBe(0);

      const agentsMd = await readFile(join(cwd, "AGENTS.md"), "utf8");
      expect(agentsMd).toContain("## Semantic search (managed by AI Workflow)");
      expect(agentsMd).toContain(
        'npx --yes --package=@multileaf/ai-workflow -- aiw semantic query "<terms>"',
      );
      expect(agentsMd).toContain("npx --yes --package=@multileaf/ai-workflow -- aiw task status");
      expect(agentsMd).not.toContain("`aiw ");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("falls back to legacy semantic.yml when settings.yml only stores unrelated sections", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-sem-fallback-"));
    try {
      await run(["install", "--target=codex"], cwd);
      await writeFile(
        join(cwd, ".aiw/semantic.yml"),
        "semantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );
      // Enabling telemetry writes .aiw/settings.yml without a semantic section.
      await run(["telemetry", "enable"], cwd);
      const status = await run(["semantic", "status"], cwd);
      expect(status.exitCode).toBe(0);
      expect(status.output).toContain("Semantic mapping enabled: model nomic-embed-text");

      // An explicit semantic section in settings.yml still overrides legacy semantic.yml.
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "schema: 1\nsemantic:\n  enabled: false\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );
      const overridden = await run(["semantic", "status"], cwd);
      expect(overridden.exitCode).toBe(0);
      expect(overridden.output).toContain("Semantic mapping disabled");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
