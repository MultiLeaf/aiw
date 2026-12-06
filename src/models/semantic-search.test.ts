import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../cli.js";
import { DEFAULT_SEMANTIC_CONFIG, type EmbeddingProvider, type SemanticIndex } from "./semantic.js";
import {
  buildLexicalChunksFromFiles,
  filterBySearchPath,
  queryHybridSemanticIndex,
  queryLexicalChunks,
  tokenizeSearchText,
} from "./semantic-search.js";

describe("hybrid BM25 + vector search", () => {
  it("tokenizes camelCase, snake_case, and compound identifiers", () => {
    const tokens = tokenizeSearchText("parseSemanticQueryArgs snake_case_fn");
    expect(tokens).toContain("parsesemanticqueryargs");
    expect(tokens).toContain("parse");
    expect(tokens).toContain("semantic");
    expect(tokens).toContain("query");
    expect(tokens).toContain("args");
    expect(tokens).toContain("snake_case_fn");
    expect(tokens).toContain("snake");
    expect(tokens).toContain("case");
  });

  it("ranks exact symbol and file-path matches ahead of weak mentions with BM25", () => {
    const chunks = [
      {
        file: "src/docs/overview.md",
        text: "This repository includes general helpers and utilities.",
      },
      {
        file: "src/auth/token-validator.ts",
        text: "export function validateSessionToken(token: string): boolean { return token.length > 0; }",
      },
      {
        file: "src/billing/invoice.ts",
        text: "export function generateInvoice(sessionId: string) { return sessionId; }",
      },
    ];
    const matches = queryLexicalChunks(chunks, "validateSessionToken", 5);
    expect(matches.length).toBeGreaterThanOrEqual(1);
    expect(matches[0].file).toBe("src/auth/token-validator.ts");
    expect(matches[0].matchMode).toBe("lexical");
    if (matches.length > 1) {
      expect(matches[0].score).toBeGreaterThan(matches[1].score);
    }
  });

  it("fuses vector similarity and BM25 lexical ranks via RRF", async () => {
    const index: SemanticIndex = {
      schema: 1,
      model: "nomic-embed-text",
      chunks: [
        {
          file: "src/conceptual-only.ts",
          text: "handles authentication flow and user login verification",
          vector: [1, 0, 0],
        },
        {
          file: "src/both-match.ts",
          text: "export function parseJwtSession(token: string) { return verifyAuth(token); }",
          vector: [0.95, 0.1, 0],
        },
        {
          file: "src/unrelated.ts",
          text: "renders css layout grid",
          vector: [0, 1, 0],
        },
      ],
    };
    const provider: EmbeddingProvider = {
      available: async (): Promise<boolean> => true,
      embed: async (): Promise<number[][]> => [[1, 0, 0]],
    };
    const matches = await queryHybridSemanticIndex(index, "parseJwtSession", provider, {
      ...DEFAULT_SEMANTIC_CONFIG,
      enabled: true,
      model: "nomic-embed-text",
      topK: 3,
    });
    // `src/both-match.ts` appears in BOTH vector and lexical rankings, so RRF promotes it to #1.
    expect(matches[0].file).toBe("src/both-match.ts");
    expect(matches[0].matchMode).toBe("hybrid");
    expect(matches[0].vectorScore).toBeGreaterThan(0.9);
    expect(matches[0].lexicalScore).toBeGreaterThan(0);
    // Pure conceptual vector match is still retained in results.
    expect(matches.some((m) => m.file === "src/conceptual-only.ts")).toBe(true);
  });

  it("degrades hybrid CLI query to BM25 lexical fallback when Ollama is offline and supports --json and --mode=lexical", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-hybrid-cli-"));
    try {
      await run(["install", "--target=codex"], cwd);
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(
        join(cwd, "src/heartbeat-parser.ts"),
        "export function parseHeartbeatPayload(input: string) { return JSON.parse(input); }\n",
      );
      await writeFile(
        join(cwd, "src/math.ts"),
        "export function addNumbers(a: number, b: number) { return a + b; }\n",
      );

      // Pure lexical mode works even when semantic mapping is not configured and no index exists.
      const lexicalJson = await run(
        ["semantic", "query", "parseHeartbeatPayload", "--mode=lexical", "--json"],
        cwd,
      );
      expect(lexicalJson.exitCode).toBe(0);
      const parsedLexical = JSON.parse(lexicalJson.output ?? "{}") as {
        mode: string;
        degraded: boolean;
        matches: { file: string }[];
      };
      expect(parsedLexical.mode).toBe("lexical");
      expect(parsedLexical.degraded).toBe(false);
      expect(parsedLexical.matches[0]?.file).toBe("src/heartbeat-parser.ts");

      // Configure semantic mapping with an index, then query while Ollama is offline -> hybrid degrades to lexical BM25.
      await writeFile(
        join(cwd, ".aiw/semantic.yml"),
        "semantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );
      const onlineProvider: EmbeddingProvider = {
        available: async (): Promise<boolean> => true,
        embed: async (texts): Promise<number[][]> => texts.map(() => [1, 0]),
      };
      expect(
        (await run(["semantic", "index"], cwd, { embeddingProvider: onlineProvider })).exitCode,
      ).toBe(0);

      const offlineProvider: EmbeddingProvider = {
        available: async (): Promise<boolean> => false,
        embed: async (): Promise<number[][]> => {
          throw new Error("offline");
        },
      };
      const degraded = await run(["semantic", "query", "parseHeartbeatPayload", "--json"], cwd, {
        embeddingProvider: offlineProvider,
      });
      expect(degraded.exitCode).toBe(0);
      const parsedDegraded = JSON.parse(degraded.output ?? "{}") as {
        mode: string;
        degraded: boolean;
        advisories: string[];
        matches: { file: string }[];
      };
      expect(parsedDegraded.mode).toBe("lexical");
      expect(parsedDegraded.degraded).toBe(true);
      expect(parsedDegraded.advisories.join("\n")).toContain("lexical BM25 fallback");
      expect(parsedDegraded.matches[0]?.file).toBe("src/heartbeat-parser.ts");

      // Explicit --mode=vector fails closed when Ollama is offline.
      const strictVector = await run(
        ["semantic", "query", "parseHeartbeatPayload", "--mode=vector"],
        cwd,
        { embeddingProvider: offlineProvider },
      );
      expect(strictVector.exitCode).toBe(1);
      expect(strictVector.error).toContain("is not available");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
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

  it("scopes offline lexical chunking to code files by default unless includeDocs or a doc --path filter is set", async () => {
    const files: Record<string, string> = {
      "src/auth.ts": "export function checkToken() { return true; }",
      "docs/auth.md": "# Auth guide mentioning checkToken",
      "CHANGELOG.md": "Added checkToken",
      "package-lock.json": '{"name": "checkToken"}',
    };
    const defaultChunks = await buildLexicalChunksFromFiles(
      Object.keys(files),
      async (f) => files[f],
      { chunkChars: 1200, excludeLockfiles: true, includeDocs: false },
    );
    expect(defaultChunks.map((c) => c.file)).toEqual(["src/auth.ts"]);

    const explicitDocsPath = await buildLexicalChunksFromFiles(
      Object.keys(files),
      async (f) => files[f],
      { chunkChars: 1200, excludeLockfiles: true, includeDocs: false },
      { pathFilter: "docs" },
    );
    expect(explicitDocsPath.map((c) => c.file)).toEqual(["docs/auth.md"]);

    const includeDocsEnabled = await buildLexicalChunksFromFiles(
      Object.keys(files),
      async (f) => files[f],
      { chunkChars: 1200, excludeLockfiles: true, includeDocs: true },
    );
    expect(includeDocsEnabled.map((c) => c.file)).toEqual([
      "src/auth.ts",
      "docs/auth.md",
      "CHANGELOG.md",
    ]);
  });
});
