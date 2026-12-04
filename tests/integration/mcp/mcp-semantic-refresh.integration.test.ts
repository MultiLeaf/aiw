import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { nodeFileSystem } from "../../../src/core/files.js";
import {
  createSemanticIndexCache,
  handleMcpRequest,
  type McpServerContext,
} from "../../../src/mcp/server.js";
import type { EmbeddingProvider } from "../../../src/models/semantic.js";
import { runCommand } from "../../../src/workflow.js";

function createTestContext(
  cwd: string,
  provider: EmbeddingProvider,
  cache = createSemanticIndexCache(),
): McpServerContext {
  const services = { embeddingProvider: provider };
  return {
    root: cwd,
    aiw: join(cwd, ".aiw"),
    fs: nodeFileSystem,
    services,
    version: "1.1.0-test",
    runSubcommand: (args) => runCommand(args, cwd, nodeFileSystem, services),
    cache,
  };
}

function keywordVector(text: string): number[] {
  return [
    text.includes("billing") || text.includes("invoice") ? 1 : 0,
    text.includes("session") || text.includes("token") ? 1 : 0,
    text.includes("shipping") || text.includes("parcel") ? 1 : 0,
    0.1,
  ];
}

describe("MCP semantic lazy incremental auto-refresh", () => {
  it("lazily builds missing index, incrementally re-embeds only changed files, and serves warm cache hits when clean", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v110-003-"));
    try {
      await run(["install", "--target=codex", "--non-interactive"], cwd);
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(
        join(cwd, "src/session.ts"),
        "export const validateSessionToken = () => true;\n",
      );
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "semantic:\n  enabled: true\n  model: test-embed\n  baseUrl: http://localhost:11434\n",
      );

      const embeddedBatches: string[][] = [];
      const provider: EmbeddingProvider = {
        available: async () => true,
        embed: async (texts) => {
          embeddedBatches.push([...texts]);
          return texts.map(keywordVector);
        },
      };

      const cache = createSemanticIndexCache();
      const ctx = createTestContext(cwd, provider, cache);

      // 1. No index.json yet -> default aiw_semantic_query lazily builds the index automatically
      const res1 = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "aiw_semantic_query", arguments: { query: "validateSessionToken" } },
        },
        ctx,
      );
      const out1 = res1?.result as {
        isError: boolean;
        structuredContent: {
          advisories: string[];
          matches: { file: string }[];
        };
      };
      expect(out1.isError).toBe(false);
      expect(out1.structuredContent.matches[0]?.file).toBe("src/session.ts");
      expect(
        out1.structuredContent.advisories.some((a) => a.includes("Index auto-refreshed")),
      ).toBe(true);

      // 2. Unchanged query -> zero re-embed calls and warm index + query-vector cache hit
      const batchesAfterInit = embeddedBatches.length;
      const res2 = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "aiw_semantic_query", arguments: { query: "validateSessionToken" } },
        },
        ctx,
      );
      const out2 = res2?.result as {
        isError: boolean;
        structuredContent: { advisories: string[]; matches: { file: string }[] };
      };
      expect(out2.isError).toBe(false);
      expect(embeddedBatches.length).toBe(batchesAfterInit);
      expect(cache.stats().indexHits).toBe(1);
      expect(cache.stats().queryVectorHits).toBe(1);
      expect(out2.structuredContent.advisories).toEqual([]);

      // 3. Add a new file on disk -> default MCP query auto-refreshes ONLY that 1 file
      await writeFile(
        join(cwd, "src/billing.ts"),
        "export function calculateBillingInvoice(cents: number) { return cents; }\n",
      );
      embeddedBatches.length = 0;

      const res3 = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "aiw_semantic_query", arguments: { query: "billing invoice" } },
        },
        ctx,
      );
      const out3 = res3?.result as {
        isError: boolean;
        structuredContent: { advisories: string[]; matches: { file: string }[] };
      };
      expect(out3.isError).toBe(false);
      expect(out3.structuredContent.matches[0]?.file).toBe("src/billing.ts");
      expect(
        out3.structuredContent.advisories.some((a) =>
          a.includes("Index auto-refreshed: 1 embedded"),
        ),
      ).toBe(true);
      // Batch 0 is the 1 new file chunk; Batch 1 is the query vector
      expect(embeddedBatches[0]).toHaveLength(1);
      expect(embeddedBatches[0]?.[0]).toContain("calculateBillingInvoice");

      // 4. Delete billing.ts -> refresh:false skips auto-refresh and warns, default prunes it
      await unlink(join(cwd, "src/billing.ts"));
      embeddedBatches.length = 0;

      const optOut = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "aiw_semantic_query",
            arguments: { query: "billing invoice", refresh: false },
          },
        },
        ctx,
      );
      const optOutContent = optOut?.result as {
        isError: boolean;
        structuredContent: { advisories: string[]; matches: { file: string }[] };
      };
      expect(optOutContent.isError).toBe(false);
      expect(
        optOutContent.structuredContent.advisories.some((a) =>
          a.includes("changed since last index"),
        ),
      ).toBe(true);
      expect(embeddedBatches).toHaveLength(0); // cached query vector + skipped refresh

      // Now run default query -> auto-refreshes and prunes deleted file
      const pruned = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "aiw_semantic_query", arguments: { query: "billing invoice" } },
        },
        ctx,
      );
      const prunedContent = pruned?.result as {
        isError: boolean;
        structuredContent: { matches: { file: string }[] };
      };
      expect(prunedContent.isError).toBe(false);
      expect(prunedContent.structuredContent.matches.some((m) => m.file === "src/billing.ts")).toBe(
        false,
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("degrades gracefully when embedding provider is offline or fails mid-refresh", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v110-003-offline-"));
    try {
      await run(["install", "--target=codex", "--non-interactive"], cwd);
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/shipping.ts"), "export const trackParcel = () => 'ok';\n");
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "semantic:\n  enabled: true\n  model: test-embed\n  baseUrl: http://localhost:11434\n",
      );

      // 1. Provider offline -> lexical BM25 fallback succeeds without MCP error
      const offlineProvider: EmbeddingProvider = {
        available: async () => false,
        embed: async () => {
          throw new Error("should not be called");
        },
      };
      const offlineRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "aiw_semantic_query", arguments: { query: "trackParcel" } },
        },
        createTestContext(cwd, offlineProvider),
      );
      const offlineOut = offlineRes?.result as {
        isError: boolean;
        structuredContent: { degraded: boolean; mode: string; matches: { file: string }[] };
      };
      expect(offlineOut.isError).toBe(false);
      expect(offlineOut.structuredContent.degraded).toBe(true);
      expect(offlineOut.structuredContent.mode).toBe("lexical");
      expect(offlineOut.structuredContent.matches[0]?.file).toBe("src/shipping.ts");

      // 2. Build initial index, then fail mid-refresh on file edit -> serves cached index cleanly
      let failFileEmbed = false;
      const flakyProvider: EmbeddingProvider = {
        available: async () => true,
        embed: async (texts) => {
          if (failFileEmbed && texts.some((t) => t.includes("newShippingHelper"))) {
            throw new Error("transient Ollama timeout");
          }
          return texts.map(keywordVector);
        },
      };
      const ctx = createTestContext(cwd, flakyProvider);
      expect(
        (
          await handleMcpRequest(
            {
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: "aiw_semantic_query", arguments: { query: "trackParcel" } },
            },
            ctx,
          )
        )?.result,
      ).toMatchObject({ isError: false });

      failFileEmbed = true;
      await writeFile(
        join(cwd, "src/shipping.ts"),
        "export const trackParcel = () => 'ok';\nexport const newShippingHelper = () => 1;\n",
      );

      const degradedRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "aiw_semantic_query", arguments: { query: "trackParcel" } },
        },
        ctx,
      );
      const degradedOut = degradedRes?.result as {
        isError: boolean;
        structuredContent: { advisories: string[]; matches: { file: string }[] };
      };
      expect(degradedOut.isError).toBe(false);
      expect(degradedOut.structuredContent.matches[0]?.file).toBe("src/shipping.ts");
      expect(
        degradedOut.structuredContent.advisories.some((a) =>
          a.includes("automatic index refresh failed"),
        ),
      ).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
