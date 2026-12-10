import { describe, expect, it } from "vitest";
import {
  boundDecisionState,
  buildEvidenceTriageRequest,
  buildRecommendationRankingRequest,
  createOllamaDecisionProvider,
  parseOpenAiDecisionCompletion,
  type DecisionProvider,
} from "./decision.js";
import {
  formatDecisionBenchmarkReport,
  formatEmbeddingBenchmarkReport,
  runDecisionBenchmark,
  runEmbeddingBenchmark,
} from "./model-benchmark.js";
import { createOllamaEmbeddingProvider, type EmbeddingProvider } from "./semantic-config.js";
import { computeDigestSavings } from "../sdd/digest.js";
import { measureMcpToolOverhead } from "../mcp/tools.js";

describe("embedding & decision model benchmark harness", () => {
  it("runs offline embedding benchmark comparing full-read, lexical BM25, hybrid RRF, and incremental reuse", async () => {
    const report = await runEmbeddingBenchmark({ topK: 3 });
    expect(report.mode).toBe("offline-synthetic");
    expect(report.strategies.map((s) => s.strategy)).toEqual([
      "full-read",
      "lexical-bm25",
      "hybrid-rrf",
    ]);
    const bm25 = report.strategies.find((s) => s.strategy === "lexical-bm25")!;
    const hybrid = report.strategies.find((s) => s.strategy === "hybrid-rrf")!;
    expect(bm25.recallAtK).toBeGreaterThanOrEqual(0.75);
    expect(bm25.indexTokens).toBe(0);
    expect(bm25.agentTokenReductionPct).toBeGreaterThan(30);
    expect(hybrid.recallAtK).toBeGreaterThanOrEqual(0.75);
    expect(report.incrementalReindex.reusedChunks).toBeGreaterThan(0);
    expect(report.incrementalReindex.tokenSavingsPct).toBeGreaterThan(50);

    const text = formatEmbeddingBenchmarkReport(report);
    expect(text).toContain("Embedding & Retrieval Benchmark");
    expect(text).toContain("Incremental re-index");
  });

  it("propagates measured token counts when a live embedding provider reports usage", async () => {
    const liveProvider: EmbeddingProvider = {
      available: async () => true,
      embed: async (texts) => texts.map(() => [1, 0, 0, 0]),
      embedWithUsage: async (texts) => ({
        vectors: texts.map((_, idx) => [idx + 1, 1, 0, 0]),
        promptTokens: texts.length * 42,
        label: "measured",
      }),
    };
    const report = await runEmbeddingBenchmark({
      provider: liveProvider,
      config: { model: "nomic-embed-text" },
      live: true,
      topK: 2,
    });
    expect(report.mode).toBe("live");
    expect(report.model).toBe("nomic-embed-text");
    const hybrid = report.strategies.find((s) => s.strategy === "hybrid-rrf")!;
    expect(hybrid.indexTokenLabel).toBe("measured");
    expect(hybrid.queryTokenLabel).toBe("measured");
    expect(hybrid.indexTokens).toBeGreaterThan(0);
    expect(hybrid.queryTokens).toBe(report.queries * 42);
  });

  it("extracts measured token usage from Ollama /api/embed and OpenAI /v1/embeddings", async () => {
    const ollama = createOllamaEmbeddingProvider(
      {
        enabled: true,
        model: "nomic-embed-text",
        baseUrl: "http://localhost:11434",
        chunkChars: 1200,
        topK: 5,
        excludeLockfiles: true,
      },
      async () =>
        new Response(JSON.stringify({ embeddings: [[0.5, 0.5]], prompt_eval_count: 19 }), {
          status: 200,
        }),
    );
    const ollamaUsage = await ollama.embedWithUsage!(["hello world"]);
    expect(ollamaUsage).toEqual({ vectors: [[0.5, 0.5]], promptTokens: 19, label: "measured" });

    const external = createOllamaEmbeddingProvider(
      {
        enabled: true,
        model: "text-embedding-3-small",
        baseUrl: "https://api.example.com",
        apiKeyEnv: "API_KEY",
        chunkChars: 1200,
        topK: 5,
        excludeLockfiles: true,
      },
      async () =>
        new Response(
          JSON.stringify({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 27 } }),
          { status: 200 },
        ),
      { API_KEY: "test-key" },
    );
    const externalUsage = await external.embedWithUsage!(["hello world"]);
    expect(externalUsage).toEqual({ vectors: [[1, 0]], promptTokens: 27, label: "measured" });
  });

  it("runs offline and live decision benchmarks with measured token accounting and SDD impact", async () => {
    const offline = await runDecisionBenchmark({});
    expect(offline.mode).toBe("offline-dry-run");
    expect(offline.casesTotal).toBe(6);
    expect(offline.accuracy).toBe(1);
    expect(offline.tokenLabel).toBe("estimated");
    expect(offline.estimatedFrontierTokensSaved).toBeGreaterThan(offline.totalTokens);
    expect(formatDecisionBenchmarkReport(offline)).toContain("Decision Model Benchmark");

    const liveProvider: DecisionProvider = {
      available: async () => true,
      decide: async (request) => {
        const answers: Record<
          string,
          { type: "choice" | "noul" | "score"; choice?: string; noul?: number; confidence: number }
        > = {};
        for (const [id, q] of Object.entries(request.questions)) {
          if (q.type === "choice") {
            const keys = Object.keys(q.criteria);
            answers[id] = { type: "choice", choice: keys[0], confidence: 0.85 };
          } else {
            answers[id] = { type: "noul", noul: 0.9, confidence: 0.85 };
          }
        }
        return {
          model: "qwen2.5:3b",
          answers,
          usage: { promptTokens: 120, completionTokens: 25, totalTokens: 145, label: "measured" },
        };
      },
    };
    const live = await runDecisionBenchmark({ provider: liveProvider, live: true });
    expect(live.mode).toBe("live");
    expect(live.model).toBe("qwen2.5:3b");
    expect(live.tokenLabel).toBe("measured");
    expect(live.promptTokens).toBe(6 * 120);
    expect(live.completionTokens).toBe(6 * 25);
    expect(live.totalTokens).toBe(6 * 145);
  });

  it("parses measured usage from OpenAI decision completions and optimizes decision prompt size", async () => {
    const req = buildEvidenceTriageRequest("A".repeat(20_000));
    expect(req.state.length).toBeLessThanOrEqual(12_000);
    expect(req.state).toContain("truncated for decision budget");
    expect(boundDecisionState("short", 100)).toBe("short");

    const rankReq = buildRecommendationRankingRequest("TypeScript + Vitest + ESLint monorepo", [
      { id: "cap-1", rationale: "r1", evidence: ["e1"] },
      { id: "cap-2", rationale: "r2", evidence: ["e2"] },
    ]);
    // Profile summary appears once in state, not duplicated in every question instruction
    expect(rankReq.state).toContain("TypeScript + Vitest + ESLint monorepo");
    expect(rankReq.questions["cap-1"].instructions).not.toContain(
      "TypeScript + Vitest + ESLint monorepo",
    );

    const parsed = parseOpenAiDecisionCompletion(
      JSON.stringify({
        model: "qwen2.5:3b",
        choices: [
          {
            message: {
              content: JSON.stringify({
                answers: {
                  evidence_complete: { type: "noul", noul: 0.9, confidence: 0.9 },
                  gate: { type: "choice", choice: "ready", confidence: 0.9 },
                },
              }),
            },
          },
        ],
        usage: { prompt_tokens: 210, completion_tokens: 38, total_tokens: 248 },
      }),
      buildEvidenceTriageRequest("Verification passed."),
      "fallback",
    );
    expect(parsed.usage).toEqual({
      promptTokens: 210,
      completionTokens: 38,
      totalTokens: 248,
      label: "measured",
    });

    const provider = createOllamaDecisionProvider(
      { enabled: true, model: "qwen2.5:3b", baseUrl: "http://localhost:11434" },
      async () =>
        new Response(
          JSON.stringify({
            model: "qwen2.5:3b",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    answers: {
                      evidence_complete: { type: "noul", noul: 0.8, confidence: 0.8 },
                      gate: { type: "choice", choice: "ready", confidence: 0.8 },
                    },
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 99, completion_tokens: 21 },
          }),
          { status: 200 },
        ),
    );
    const liveRes = await provider.decide(buildEvidenceTriageRequest("All tests passed."));
    expect(liveRes.usage).toEqual({
      promptTokens: 99,
      completionTokens: 21,
      totalTokens: 120,
      label: "measured",
    });
  });

  it("quantifies digest savings and bounded MCP standing schema overhead", () => {
    const savings = computeDigestSavings("x".repeat(4000), "y".repeat(400));
    expect(savings.artifactEstimatedTokens).toBe(1000);
    expect(savings.digestEstimatedTokens).toBe(100);
    expect(savings.savedTokens).toBe(900);
    expect(savings.savedPercent).toBe(90);

    const mcp = measureMcpToolOverhead();
    expect(mcp.toolCount).toBe(10);
    expect(mcp.cliStandingTokensPerTurn).toBe(0);
    expect(mcp.estimatedTokensPerTurn).toBeLessThan(1050);
    expect(mcp.projected25Turns).toBe(mcp.estimatedTokensPerTurn * 25);
  });
});
