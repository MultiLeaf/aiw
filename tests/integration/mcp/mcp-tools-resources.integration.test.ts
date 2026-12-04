import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { digestPath, extractDigest, serializeDigest } from "../../../src/sdd/digest.js";
import { nodeFileSystem } from "../../../src/core/files.js";
import { stageFingerprint } from "../../../src/sdd/human-approval.js";
import {
  createSemanticIndexCache,
  handleMcpRequest,
  MCP_RESOURCES,
  type McpServerContext,
} from "../../../src/mcp/server.js";
import { MAX_SLICE_LINES } from "../../../src/mcp/cache.js";
import {
  buildSemanticIndex,
  DEFAULT_SEMANTIC_CONFIG,
  SEMANTIC_INDEX_PATH,
  serializeSemanticIndex,
  type EmbeddingProvider,
} from "../../../src/models/semantic.js";
import { runCommand } from "../../../src/workflow.js";

function createTestContext(
  cwd: string,
  overrides: Partial<McpServerContext> = {},
): McpServerContext {
  const services = overrides.services ?? {};
  return {
    root: cwd,
    aiw: join(cwd, ".aiw"),
    fs: nodeFileSystem,
    services,
    version: "0.25.0-test",
    runSubcommand: (args) => runCommand(args, cwd, nodeFileSystem, services),
    ...overrides,
  };
}

describe("MCP v2 server caching, read-only tools, and resources", () => {
  it("caches semantic index by mtimeMs/size and LRU-caches query embeddings", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v25-002-cache-"));
    try {
      await run(["install", "--target=codex"], cwd);
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/alpha.ts"), "export const alphaToken = 'first';\n");
      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "semantic:\n  enabled: true\n  model: test-embed\n  baseUrl: http://localhost:11434\n",
      );

      let embedCalls = 0;
      const provider: EmbeddingProvider = {
        available: async () => true,
        embed: async (texts) => {
          embedCalls += 1;
          return texts.map((text) => (text.includes("beta") ? [0, 1] : [1, 0]));
        },
      };

      const initialIndex = await buildSemanticIndex(
        ["src/alpha.ts"],
        async (file) => nodeFileSystem.read(join(cwd, file)),
        provider,
        { ...DEFAULT_SEMANTIC_CONFIG, enabled: true, model: "test-embed" },
      );
      await mkdir(join(cwd, ".aiw/semantic"), { recursive: true });
      const indexPath = join(cwd, ".aiw", SEMANTIC_INDEX_PATH);
      await writeFile(indexPath, serializeSemanticIndex(initialIndex));
      embedCalls = 0;

      const cache = createSemanticIndexCache({ maxQueryVectors: 2 });
      const ctx = createTestContext(cwd, {
        services: { embeddingProvider: provider },
        cache,
      });

      // 1st query: index miss + query vector miss
      const res1 = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "aiw_semantic_query",
            arguments: { query: "alphaToken", mode: "vector", refresh: false },
          },
        },
        ctx,
      );
      expect((res1?.result as { isError: boolean }).isError).toBe(false);
      expect(cache.stats()).toEqual({
        indexHits: 0,
        indexMisses: 1,
        queryVectorHits: 0,
        queryVectorMisses: 1,
      });
      expect(embedCalls).toBe(1);

      // 2nd identical query: index hit + query vector hit (zero extra embed calls!)
      const res2 = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "aiw_semantic_query",
            arguments: { query: "alphaToken", mode: "vector", refresh: false },
          },
        },
        ctx,
      );
      expect((res2?.result as { isError: boolean }).isError).toBe(false);
      expect(cache.stats()).toEqual({
        indexHits: 1,
        indexMisses: 1,
        queryVectorHits: 1,
        queryVectorMisses: 1,
      });
      expect(embedCalls).toBe(1);

      // Mutate index.json on disk (different size/mtimeMs) -> cache invalidates automatically!
      await writeFile(
        join(cwd, "src/beta.ts"),
        "export const betaService = 'updated-beta-entry';\n",
      );
      const updatedIndex = await buildSemanticIndex(
        ["src/alpha.ts", "src/beta.ts"],
        async (file) => nodeFileSystem.read(join(cwd, file)),
        provider,
        { ...DEFAULT_SEMANTIC_CONFIG, enabled: true, model: "test-embed" },
      );
      await writeFile(indexPath, serializeSemanticIndex(updatedIndex));
      const embedCallsBeforeRes3 = embedCalls;

      const res3 = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "aiw_semantic_query",
            arguments: { query: "betaService", mode: "hybrid", refresh: false },
          },
        },
        ctx,
      );
      const result3 = res3?.result as {
        isError: boolean;
        structuredContent: { matches: { file: string }[] };
      };
      expect(result3.isError).toBe(false);
      expect(result3.structuredContent.matches[0]?.file).toBe("src/beta.ts");
      expect(cache.stats().indexMisses).toBe(2);
      expect(embedCalls).toBe(embedCallsBeforeRes3 + 1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("reads bounded file slices via aiw_read_slice and blocks root escapes and symlinks", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v25-002-slice-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "aiw-v25-002-outside-"));
    try {
      await mkdir(join(cwd, "src"), { recursive: true });
      const lines = Array.from({ length: 500 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
      await writeFile(join(cwd, "src/large.ts"), lines.join("\n"));
      await writeFile(join(outsideDir, "secret.txt"), "top secret\n");
      await symlink(join(outsideDir, "secret.txt"), join(cwd, "src/escape-link.txt"));

      const ctx = createTestContext(cwd);

      // Exact slice
      const sliceRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "aiw_read_slice",
            arguments: { file: "src/large.ts", startLine: 10, endLine: 12 },
          },
        },
        ctx,
      );
      const sliceResult = sliceRes?.result as {
        isError: boolean;
        content: { text: string }[];
        structuredContent: {
          file: string;
          startLine: number;
          endLine: number;
          totalLines: number;
          truncated: boolean;
          content: string;
        };
      };
      expect(sliceResult.isError).toBe(false);
      expect(sliceResult.structuredContent).toEqual({
        file: "src/large.ts",
        startLine: 10,
        endLine: 12,
        totalLines: 500,
        truncated: true,
        content:
          "export const line_10 = 10;\nexport const line_11 = 11;\nexport const line_12 = 12;",
      });
      expect(sliceResult.content[0]?.text).toContain("10: export const line_10 = 10;");

      // Huge range is capped at MAX_SLICE_LINES
      const cappedRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "aiw_read_slice",
            arguments: { file: "src/large.ts", startLine: 1, endLine: 999 },
          },
        },
        ctx,
      );
      const capped = (
        cappedRes?.result as { structuredContent: { endLine: number; truncated: boolean } }
      ).structuredContent;
      expect(capped.endLine).toBe(MAX_SLICE_LINES);
      expect(capped.truncated).toBe(true);

      // Path traversal blocked
      const traversalRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "aiw_read_slice", arguments: { file: "../outside.txt" } },
        },
        ctx,
      );
      expect((traversalRes?.result as { isError: boolean }).isError).toBe(true);

      // Absolute path blocked
      const absRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "aiw_read_slice", arguments: { file: join(outsideDir, "secret.txt") } },
        },
        ctx,
      );
      expect((absRes?.result as { isError: boolean }).isError).toBe(true);

      // Symlink escaping project root blocked
      const symRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "aiw_read_slice", arguments: { file: "src/escape-link.txt" } },
        },
        ctx,
      );
      expect((symRes?.result as { isError: boolean }).isError).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("supports aiw_stage_digest, read-only aiw_gate_check, and aiw_standards", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v25-002-tools-"));
    try {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/sample.test.ts"), "export const ok = true;\n");
      await run(["install", "--target=codex"], cwd);
      await run(["workflow", "start", "--skip=brainstorming", "--skip-reason=clear"], cwd);
      await run(["spec", "--title=Auth Spec"], cwd);

      const ctx = createTestContext(cwd);

      // 1. aiw_gate_check (read-only --observe) on scaffolded specification artifact -> reports issues cleanly without mutating workflow.yml
      const wfBefore = nodeFileSystem.read(join(cwd, ".aiw/workflow.yml"));
      const gateFailRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "aiw_gate_check", arguments: { stage: "specification" } },
        },
        ctx,
      );
      const gateFail = gateFailRes?.result as {
        isError: boolean;
        structuredContent: { stage: string; passed: boolean };
      };
      expect(gateFail.isError).toBe(false);
      expect(gateFail.structuredContent.stage).toBe("specification");
      expect(gateFail.structuredContent.passed).toBe(false);
      expect(nodeFileSystem.read(join(cwd, ".aiw/workflow.yml"))).toBe(wfBefore);

      // 2. Write a valid specification artifact, create a digest, test fresh & stale detection
      const reqContent = [
        "# Auth Spec",
        "",
        "## Functional Requirements",
        "",
        "- REQ-001: Users authenticate with OAuth tokens.",
        "",
        "## Acceptance Criteria",
        "",
        "- Given a valid code, when exchanged, then a token is issued.",
        "",
        "## Non-Functional Requirements",
        "",
        "- Token exchange completes under 200ms.",
        "",
        "## Edge Cases",
        "",
        "- Expired code returns 401.",
        "",
      ].join("\n");
      // Find active workflow specification artifact path from summary
      const wfSummary = JSON.parse(
        (await run(["workflow", "summary", "--json"], cwd)).output ?? "{}",
      ) as { stages: { stage: string; artifactPath?: string }[] };
      const reqStage = wfSummary.stages.find((s) => s.stage === "specification");
      expect(reqStage?.artifactPath).toBeTruthy();
      const reqAbsPath = join(cwd, reqStage!.artifactPath!);
      await writeFile(reqAbsPath, reqContent);

      // Gate check now passes cleanly
      const gatePassRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "aiw_gate_check", arguments: { stage: "specification" } },
        },
        ctx,
      );
      expect(
        (gatePassRes?.result as { structuredContent: { passed: boolean } }).structuredContent
          .passed,
      ).toBe(true);

      // Write digest and verify fresh
      await mkdir(join(cwd, ".aiw/digests"), { recursive: true });
      const digest = extractDigest("specification", reqContent, stageFingerprint(reqContent));
      await writeFile(digestPath(join(cwd, ".aiw"), "specification"), serializeDigest(digest));

      const freshRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "aiw_stage_digest", arguments: { stage: "specification" } },
        },
        ctx,
      );
      const fresh = (
        freshRes?.result as {
          structuredContent: {
            count: number;
            digests: { stage: string; state: string; digest?: { requirementIds: string[] } }[];
          };
        }
      ).structuredContent;
      expect(fresh.count).toBe(1);
      expect(fresh.digests[0]?.state).toBe("fresh");
      expect(fresh.digests[0]?.digest?.requirementIds).toEqual(["REQ-001"]);

      // Mutate artifact -> digest becomes stale
      await writeFile(reqAbsPath, `${reqContent}\n- REQ-002: Added after approval.\n`);
      const staleRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "aiw_stage_digest", arguments: { stage: "specification" } },
        },
        ctx,
      );
      expect(
        (staleRes?.result as { structuredContent: { digests: { state: string }[] } })
          .structuredContent.digests[0]?.state,
      ).toBe("stale");

      // 3. Standards extraction + confirmation + aiw_standards tool
      await run(["standards", "extract"], cwd);
      const confirmedEmpty = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "aiw_standards", arguments: {} },
        },
        ctx,
      );
      expect(
        (confirmedEmpty?.result as { structuredContent: { standards: unknown[]; total: number } })
          .structuredContent,
      ).toMatchObject({ total: 3, standards: [] });

      await run(["standards", "confirm", "testing"], cwd);
      const confirmedOne = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "aiw_standards", arguments: { status: "confirmed" } },
        },
        ctx,
      );
      const stdPayload = (
        confirmedOne?.result as {
          structuredContent: { standards: { topic: string; content?: string }[] };
        }
      ).structuredContent;
      expect(stdPayload.standards).toHaveLength(1);
      expect(stdPayload.standards[0]?.topic).toBe("testing");
      expect(stdPayload.standards[0]?.content).toContain("# Standard: testing");

      const allNoContent = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "aiw_standards",
            arguments: { status: "all", includeContent: false },
          },
        },
        ctx,
      );
      const allPayload = (
        allNoContent?.result as {
          structuredContent: { standards: { topic: string; content?: string }[] };
        }
      ).structuredContent;
      expect(allPayload.standards).toHaveLength(3);
      expect(allPayload.standards[0]?.content).toBeUndefined();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("advertises capabilities.resources and serves resources/list and resources/read", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v25-002-res-"));
    try {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "demo-app" }));
      await writeFile(join(cwd, "src/index.ts"), "export const x = 1;\n");
      await run(["install", "--target=codex"], cwd);
      await run(["scan"], cwd);
      await run(["workflow", "start", "--skip=brainstorming", "--skip-reason=clear"], cwd);
      await run(["standards", "extract"], cwd);
      await run(["standards", "confirm", "naming"], cwd);

      const ctx = createTestContext(cwd);

      // initialize advertises tools + resources
      const initRes = await handleMcpRequest(
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        ctx,
      );
      expect(initRes?.result).toMatchObject({
        capabilities: { tools: {}, resources: {} },
      });

      // resources/list
      const listRes = await handleMcpRequest(
        { jsonrpc: "2.0", id: 2, method: "resources/list" },
        ctx,
      );
      const listed = (listRes?.result as { resources: { uri: string }[] }).resources;
      expect(listed.map((r) => r.uri)).toEqual(MCP_RESOURCES.map((r) => r.uri));

      // aiw://profile
      const profileRes = await handleMcpRequest(
        { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "aiw://profile" } },
        ctx,
      );
      const profileContent = (
        profileRes?.result as { contents: { uri: string; mimeType: string; text: string }[] }
      ).contents[0];
      expect(profileContent?.uri).toBe("aiw://profile");
      expect(profileContent?.mimeType).toBe("text/yaml");
      expect(profileContent?.text).toContain("schema:");

      // aiw://workflow
      const wfRes = await handleMcpRequest(
        { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "aiw://workflow" } },
        ctx,
      );
      const wfContent = (
        wfRes?.result as { contents: { uri: string; mimeType: string; text: string }[] }
      ).contents[0];
      expect(wfContent?.mimeType).toBe("application/json");
      expect(JSON.parse(wfContent!.text)).toMatchObject({ status: "active" });

      // aiw://standards
      const stdRes = await handleMcpRequest(
        { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "aiw://standards" } },
        ctx,
      );
      const stdContent = (
        stdRes?.result as { contents: { uri: string; mimeType: string; text: string }[] }
      ).contents[0];
      expect(stdContent?.mimeType).toBe("text/markdown");
      expect(stdContent?.text).toContain("# Standard: naming");

      // Unknown URI -> -32002
      const unknownRes = await handleMcpRequest(
        { jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri: "aiw://unknown" } },
        ctx,
      );
      expect(unknownRes?.error?.code).toBe(-32002);

      // Missing URI -> -32602
      const missingRes = await handleMcpRequest(
        { jsonrpc: "2.0", id: 7, method: "resources/read", params: {} },
        ctx,
      );
      expect(missingRes?.error?.code).toBe(-32602);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
