import {
  buildEvidenceTriageRequest,
  buildFindingsTriageRequest,
  buildLaneScopeWatchRequest,
  checkFindingShapes,
  type DecisionProvider,
  type DecisionRequest,
  type DecisionResponse,
  type ReviewFinding,
} from "./decision.js";
import {
  buildSemanticIndex,
  DEFAULT_SEMANTIC_CONFIG,
  type EmbeddingProvider,
  type EmbeddingUsageResult,
  type SemanticConfig,
} from "./semantic.js";
import {
  buildLexicalChunksFromFiles,
  queryHybridSemanticIndex,
  queryLexicalChunks,
  tokenizeSearchText,
} from "./semantic-search.js";

export type BenchmarkTokenLabel = "measured" | "estimated";

export type EmbeddingBenchmarkCorpusFile = {
  path: string;
  content: string;
};

export type EmbeddingBenchmarkQuery = {
  id: string;
  query: string;
  expectedFiles: string[];
};

export type RetrievalStrategyMetrics = {
  strategy: "full-read" | "lexical-bm25" | "hybrid-rrf";
  hitAt1: number;
  recallAtK: number;
  mrr: number;
  indexTokens: number;
  indexTokenLabel: BenchmarkTokenLabel;
  queryTokens: number;
  queryTokenLabel: BenchmarkTokenLabel;
  agentContextTokens: number;
  agentTokenReductionPct: number;
  indexMs: number;
  avgQueryMs: number;
  p95QueryMs: number;
};

export type EmbeddingBenchmarkReport = {
  schema: 1;
  mode: "live" | "offline-synthetic";
  model: string;
  topK: number;
  corpusFiles: number;
  corpusChars: number;
  queries: number;
  incrementalReindex: {
    changedFiles: number;
    reusedChunks: number;
    embeddedChunks: number;
    tokenSavingsPct: number;
  };
  strategies: RetrievalStrategyMetrics[];
};

export type DecisionBenchmarkKind = "evidence-triage" | "findings-triage" | "lane-scope-watch";

export type DecisionBenchmarkCase = {
  id: string;
  kind: DecisionBenchmarkKind;
  description: string;
  request: DecisionRequest;
  expected: Record<string, string>;
  /** Estimated frontier coding-agent tokens saved when pre-triage catches an issue early. */
  frontierTokensOnCatch: number;
  deterministicIssues?: string[];
};

export type DecisionCaseOutcome = {
  id: string;
  kind: DecisionBenchmarkKind;
  correct: boolean;
  expected: Record<string, string>;
  actual: Record<string, string>;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  tokenLabel: BenchmarkTokenLabel;
};

export type DecisionBenchmarkReport = {
  schema: 1;
  mode: "live" | "offline-dry-run";
  model: string;
  casesTotal: number;
  casesCorrect: number;
  accuracy: number;
  deterministicCaught: number;
  modelCaught: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  tokenLabel: BenchmarkTokenLabel;
  avgLatencyMs: number;
  p95LatencyMs: number;
  estimatedFrontierTokensSaved: number;
  netTokenImpact: number;
  cases: DecisionCaseOutcome[];
};

function estTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return Number(sorted[idx].toFixed(2));
}

function avg(values: number[]): number {
  if (values.length === 0) return 0;
  return Number((values.reduce((s, v) => s + v, 0) / values.length).toFixed(2));
}

/** Built-in multi-module SDD corpus for deterministic, reproducible embedding benchmarks. */
export const DEFAULT_EMBEDDING_CORPUS: readonly EmbeddingBenchmarkCorpusFile[] = [
  {
    path: "src/auth/jwt-session.ts",
    content: [
      "export interface SessionToken { userId: string; expiresAt: number; roles: string[]; }",
      "export function verifyBearerToken(header: string, secret: string): SessionToken {",
      "  if (!header.startsWith('Bearer ')) throw new Error('Missing bearer token');",
      "  // Validate HMAC signature and check expiration clock skew before authorizing requests.",
      "  return { userId: 'u-1', expiresAt: Date.now() + 3600_000, roles: ['member'] };",
      "}",
      "export function rotateRefreshCookie(sessionId: string): string {",
      "  return `refresh_${sessionId}_rotated`;",
      "}",
    ].join("\n"),
  },
  {
    path: "src/billing/invoice-ledger.ts",
    content: [
      "export interface InvoiceLine { sku: string; cents: number; taxRate: number; }",
      "export function computeInvoiceTotalCents(lines: InvoiceLine[]): number {",
      "  return lines.reduce((sum, item) => sum + Math.round(item.cents * (1 + item.taxRate)), 0);",
      "}",
      "export function reconcileRefundBalance(paidCents: number, refundedCents: number): number {",
      "  return Math.max(0, paidCents - refundedCents);",
      "}",
    ].join("\n"),
  },
  {
    path: "src/cache/ttl-heartbeat.ts",
    content: [
      "export const DEFAULT_CACHE_TTL_SECONDS = 300;",
      "export function shouldCheckpointBeforeExpiry(gapSeconds: number, warn = 240, ttl = 300): string {",
      "  if (gapSeconds < warn) return 'active';",
      "  if (gapSeconds < ttl) return 'compact-before-expiry';",
      "  return 'cache-expired';",
      "}",
    ].join("\n"),
  },
  {
    path: "src/db/migration-runner.ts",
    content: [
      "export interface MigrationScript { id: string; upSql: string; checksum: string; }",
      "export function planPendingMigrations(applied: Set<string>, scripts: MigrationScript[]): MigrationScript[] {",
      "  return scripts.filter((script) => !applied.has(script.id));",
      "}",
      "export function verifySchemaChecksum(expected: string, actual: string): boolean {",
      "  return expected === actual;",
      "}",
    ].join("\n"),
  },
  {
    path: "src/http/rate-limiter.ts",
    content: [
      "export interface TokenBucket { tokens: number; capacity: number; refillPerSecond: number; }",
      "export function consumeRequestQuota(bucket: TokenBucket, nowMs: number, lastMs: number): boolean {",
      "  const elapsed = Math.max(0, (nowMs - lastMs) / 1000);",
      "  bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsed * bucket.refillPerSecond);",
      "  if (bucket.tokens < 1) return false;",
      "  bucket.tokens -= 1;",
      "  return true;",
      "}",
    ].join("\n"),
  },
  {
    path: "src/sdd/approval-gate.ts",
    content: [
      "export function verifyStageFingerprint(expectedHash: string, liveArtifactHash: string): boolean {",
      "  return expectedHash === liveArtifactHash;",
      "}",
      "export function isApprovalStale(approvedHash: string | undefined, currentHash: string): boolean {",
      "  return Boolean(approvedHash && approvedHash !== currentHash);",
      "}",
    ].join("\n"),
  },
  {
    path: "src/telemetry/buffer-rotation.ts",
    content: [
      "export const TELEMETRY_CAP = 200;",
      "export function rotateBufferedEvents<T>(events: T[], incoming: T, cap = TELEMETRY_CAP): T[] {",
      "  const next = [...events, incoming];",
      "  return next.slice(Math.max(0, next.length - cap));",
      "}",
    ].join("\n"),
  },
  {
    path: "src/ui/csrf-guard.ts",
    content: [
      "import { timingSafeEqual } from 'node:crypto';",
      "export function verifyDashboardCsrf(expected: string, provided: string): boolean {",
      "  const a = Buffer.from(expected, 'utf8');",
      "  const b = Buffer.from(provided, 'utf8');",
      "  return a.length === b.length && timingSafeEqual(a, b);",
      "}",
    ].join("\n"),
  },
];

export const DEFAULT_EMBEDDING_QUERIES: readonly EmbeddingBenchmarkQuery[] = [
  {
    id: "q-auth",
    query: "validate bearer header signature and rotate refresh cookie",
    expectedFiles: ["src/auth/jwt-session.ts"],
  },
  {
    id: "q-billing",
    query: "calculate invoice tax total and refund reconciliation",
    expectedFiles: ["src/billing/invoice-ledger.ts"],
  },
  {
    id: "q-cache",
    query: "prompt cache ttl expiry checkpoint before warm window closes",
    expectedFiles: ["src/cache/ttl-heartbeat.ts"],
  },
  {
    id: "q-db",
    query: "pending database schema migrations checksum verification",
    expectedFiles: ["src/db/migration-runner.ts"],
  },
  {
    id: "q-rate",
    query: "token bucket request throttling and refill quota",
    expectedFiles: ["src/http/rate-limiter.ts"],
  },
  {
    id: "q-gate",
    query: "detect stale human approval when stage artifact hash changes",
    expectedFiles: ["src/sdd/approval-gate.ts"],
  },
  {
    id: "q-telemetry",
    query: "bounded event buffer rotation dropping oldest entries",
    expectedFiles: ["src/telemetry/buffer-rotation.ts"],
  },
  {
    id: "q-csrf",
    query: "constant time session token verification for local dashboard forms",
    expectedFiles: ["src/ui/csrf-guard.ts"],
  },
];

/** Deterministic hashed-projection synthetic embedder used only in offline dry-run benchmarks. */
export function createSyntheticEmbeddingProvider(dims = 64): EmbeddingProvider {
  const project = (text: string): number[] => {
    const vec = new Array<number>(dims).fill(0);
    for (const token of tokenizeSearchText(text)) {
      let hash = 2166136261;
      for (let i = 0; i < token.length; i += 1) {
        hash ^= token.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      const bucket = Math.abs(hash) % dims;
      vec[bucket] += 1;
    }
    return vec;
  };
  return {
    async available(): Promise<boolean> {
      return true;
    },
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map(project);
    },
    async embedWithUsage(texts: string[]): Promise<EmbeddingUsageResult> {
      return {
        vectors: texts.map(project),
        promptTokens: texts.reduce((sum, text) => sum + estTokens(text), 0),
        label: "estimated" as const,
      };
    },
  };
}

function scoreRetrieval(
  returnedFiles: string[],
  expectedFiles: string[],
): { hitAt1: number; recall: number; rr: number } {
  const uniqueReturned = [...new Set(returnedFiles)];
  const expectedSet = new Set(expectedFiles);
  const hitAt1 = uniqueReturned[0] && expectedSet.has(uniqueReturned[0]) ? 1 : 0;
  let matched = 0;
  let rr = 0;
  for (let i = 0; i < uniqueReturned.length; i += 1) {
    if (expectedSet.has(uniqueReturned[i])) {
      matched += 1;
      if (rr === 0) rr = 1 / (i + 1);
    }
  }
  const recall = expectedFiles.length > 0 ? matched / expectedFiles.length : 1;
  return { hitAt1, recall, rr };
}

export async function runEmbeddingBenchmark(options: {
  provider?: EmbeddingProvider;
  config?: Partial<SemanticConfig>;
  corpus?: readonly EmbeddingBenchmarkCorpusFile[];
  queries?: readonly EmbeddingBenchmarkQuery[];
  topK?: number;
  live?: boolean;
}): Promise<EmbeddingBenchmarkReport> {
  const corpus = options.corpus ?? DEFAULT_EMBEDDING_CORPUS;
  const queries = options.queries ?? DEFAULT_EMBEDDING_QUERIES;
  const topK = options.topK ?? 3;
  const config: SemanticConfig = {
    ...DEFAULT_SEMANTIC_CONFIG,
    enabled: true,
    topK,
    ...options.config,
  };
  const mode: "live" | "offline-synthetic" =
    options.live && options.provider ? "live" : "offline-synthetic";
  const baseProvider =
    mode === "live" && options.provider ? options.provider : createSyntheticEmbeddingProvider();

  let indexTokens = 0;
  let indexTokenLabel: BenchmarkTokenLabel = "measured";
  let queryTokens = 0;
  let queryTokenLabel: BenchmarkTokenLabel = "measured";
  let phase: "index" | "query" = "index";

  const meteredProvider: EmbeddingProvider = {
    available: () => baseProvider.available(),
    async embed(texts: string[]): Promise<number[][]> {
      if (baseProvider.embedWithUsage) {
        const res = await baseProvider.embedWithUsage(texts);
        if (phase === "index") {
          indexTokens += res.promptTokens;
          if (res.label === "estimated") indexTokenLabel = "estimated";
        } else {
          queryTokens += res.promptTokens;
          if (res.label === "estimated") queryTokenLabel = "estimated";
        }
        return res.vectors;
      }
      const vectors = await baseProvider.embed(texts);
      const estimated = texts.reduce((sum, text) => sum + estTokens(text), 0);
      if (phase === "index") {
        indexTokens += estimated;
        indexTokenLabel = "estimated";
      } else {
        queryTokens += estimated;
        queryTokenLabel = "estimated";
      }
      return vectors;
    },
  };

  const fileMap = new Map(corpus.map((entry) => [entry.path, entry.content]));
  const filePaths = corpus.map((entry) => entry.path);
  const corpusChars = corpus.reduce((sum, entry) => sum + entry.content.length, 0);
  const fullCorpusTokens = estTokens(corpus.map((entry) => entry.content).join("\n"));

  // 1. Baseline: full-read (agent reads entire corpus without retrieval)
  const fullReadMetrics: RetrievalStrategyMetrics = {
    strategy: "full-read",
    hitAt1: Number((1 / Math.max(1, corpus.length)).toFixed(4)),
    recallAtK: 1,
    mrr: Number((1 / Math.max(1, corpus.length)).toFixed(4)),
    indexTokens: 0,
    indexTokenLabel: "measured",
    queryTokens: 0,
    queryTokenLabel: "measured",
    agentContextTokens: fullCorpusTokens * queries.length,
    agentTokenReductionPct: 0,
    indexMs: 0,
    avgQueryMs: 0,
    p95QueryMs: 0,
  };

  // 2. Lexical BM25 (zero embedding tokens)
  const lexStart = performance.now();
  const lexicalChunks = await buildLexicalChunksFromFiles(
    filePaths,
    async (file) => fileMap.get(file),
    config,
  );
  const lexIndexMs = Number((performance.now() - lexStart).toFixed(2));
  const lexLatencies: number[] = [];
  let lexHit1 = 0;
  let lexRecall = 0;
  let lexMrr = 0;
  let lexAgentTokens = 0;
  for (const item of queries) {
    const qStart = performance.now();
    const matches = queryLexicalChunks(lexicalChunks, item.query, topK);
    lexLatencies.push(performance.now() - qStart);
    const scored = scoreRetrieval(
      matches.map((m) => m.file),
      item.expectedFiles,
    );
    lexHit1 += scored.hitAt1;
    lexRecall += scored.recall;
    lexMrr += scored.rr;
    lexAgentTokens += matches.reduce((sum, m) => sum + estTokens(`${m.file}\n${m.excerpt}`), 0);
  }
  const lexMetrics: RetrievalStrategyMetrics = {
    strategy: "lexical-bm25",
    hitAt1: Number((lexHit1 / Math.max(1, queries.length)).toFixed(4)),
    recallAtK: Number((lexRecall / Math.max(1, queries.length)).toFixed(4)),
    mrr: Number((lexMrr / Math.max(1, queries.length)).toFixed(4)),
    indexTokens: 0,
    indexTokenLabel: "measured",
    queryTokens: 0,
    queryTokenLabel: "measured",
    agentContextTokens: lexAgentTokens,
    agentTokenReductionPct:
      fullReadMetrics.agentContextTokens > 0
        ? Number(
            (
              ((fullReadMetrics.agentContextTokens - lexAgentTokens) /
                fullReadMetrics.agentContextTokens) *
              100
            ).toFixed(1),
          )
        : 0,
    indexMs: lexIndexMs,
    avgQueryMs: avg(lexLatencies),
    p95QueryMs: p95(lexLatencies),
  };

  // 3. Hybrid RRF (BM25 + vector embeddings)
  phase = "index";
  const vecStart = performance.now();
  const index = await buildSemanticIndex(
    filePaths,
    async (file) => fileMap.get(file),
    meteredProvider,
    config,
  );
  const vecIndexMs = Number((performance.now() - vecStart).toFixed(2));

  phase = "query";
  const vecLatencies: number[] = [];
  let vecHit1 = 0;
  let vecRecall = 0;
  let vecMrr = 0;
  let vecAgentTokens = 0;
  for (const item of queries) {
    const qStart = performance.now();
    const matches = await queryHybridSemanticIndex(index, item.query, meteredProvider, config);
    vecLatencies.push(performance.now() - qStart);
    const scored = scoreRetrieval(
      matches.map((m) => m.file),
      item.expectedFiles,
    );
    vecHit1 += scored.hitAt1;
    vecRecall += scored.recall;
    vecMrr += scored.rr;
    vecAgentTokens += matches.reduce((sum, m) => sum + estTokens(`${m.file}\n${m.excerpt}`), 0);
  }

  // Incremental re-index test: modify 1 file out of the corpus and verify hash-based reuse.
  const mutatedFile = filePaths[0];
  let incStats = { totalChunks: index.chunks.length, reusedChunks: 0, embeddedChunks: 0 };
  if (mutatedFile) {
    const mutatedMap = new Map(fileMap);
    mutatedMap.set(mutatedFile, `${fileMap.get(mutatedFile)}\n// incremental benchmark edit\n`);
    await buildSemanticIndex(
      filePaths,
      async (file) => mutatedMap.get(file),
      baseProvider,
      config,
      {
        existingIndex: index,
        onStats: (stats) => {
          incStats = {
            totalChunks: stats.totalChunks,
            reusedChunks: stats.reusedChunks,
            embeddedChunks: stats.embeddedChunks,
          };
        },
      },
    );
  }
  const tokenSavingsPct =
    incStats.totalChunks > 0
      ? Number(((incStats.reusedChunks / incStats.totalChunks) * 100).toFixed(1))
      : 0;

  const hybridMetrics: RetrievalStrategyMetrics = {
    strategy: "hybrid-rrf",
    hitAt1: Number((vecHit1 / Math.max(1, queries.length)).toFixed(4)),
    recallAtK: Number((vecRecall / Math.max(1, queries.length)).toFixed(4)),
    mrr: Number((vecMrr / Math.max(1, queries.length)).toFixed(4)),
    indexTokens,
    indexTokenLabel,
    queryTokens,
    queryTokenLabel,
    agentContextTokens: vecAgentTokens,
    agentTokenReductionPct:
      fullReadMetrics.agentContextTokens > 0
        ? Number(
            (
              ((fullReadMetrics.agentContextTokens - vecAgentTokens) /
                fullReadMetrics.agentContextTokens) *
              100
            ).toFixed(1),
          )
        : 0,
    indexMs: vecIndexMs,
    avgQueryMs: avg(vecLatencies),
    p95QueryMs: p95(vecLatencies),
  };

  return {
    schema: 1,
    mode,
    model: mode === "live" ? config.model : "synthetic-hash-64d (offline)",
    topK,
    corpusFiles: corpus.length,
    corpusChars,
    queries: queries.length,
    incrementalReindex: {
      changedFiles: mutatedFile ? 1 : 0,
      reusedChunks: incStats.reusedChunks,
      embeddedChunks: incStats.embeddedChunks,
      tokenSavingsPct,
    },
    strategies: [fullReadMetrics, lexMetrics, hybridMetrics],
  };
}

export function buildDefaultDecisionCases(): DecisionBenchmarkCase[] {
  const completeVerification = [
    "# Verification Report",
    "## Requirements Checked",
    "- REQ-001: Covered by src/auth/jwt-session.test.ts (`vitest run`: 4/4 passed).",
    "- REQ-002: Covered by tests/integration/auth.integration.test.ts (`npm run check`: exit 0).",
    "## Validation Commands",
    "- `npm run lint`: passed (0 errors)",
    "- `npm run test`: passed (102/102)",
  ].join("\n");

  const incompleteVerification = [
    "# Verification Report",
    "## Requirements Checked",
    "- REQ-001: Looks good.",
    "- REQ-002: TODO verify later.",
    "## Validation Commands",
    "- Not run yet.",
  ].join("\n");

  const supportedFinding: ReviewFinding[] = [
    {
      id: "F-1",
      severity: "SEVERE",
      claim: "SQL query interpolates unescaped user input in src/db/users.ts:42",
      evidence: ["src/db/users.ts:42", "db.query(`SELECT * FROM users WHERE email='${email}'`)"],
    },
  ];
  const unsupportedFinding: ReviewFinding[] = [
    {
      id: "F-2",
      severity: "SEVERE",
      claim: "Memory leak in rate limiter cache",
      evidence: ["README.md:1"],
    },
  ];

  return [
    {
      id: "evidence-ready",
      kind: "evidence-triage",
      description: "Complete verification report with command evidence for all requirements",
      request: buildEvidenceTriageRequest(completeVerification),
      expected: { gate: "ready" },
      frontierTokensOnCatch: 0,
    },
    {
      id: "evidence-incomplete",
      kind: "evidence-triage",
      description: "Draft verification report missing commands and REQ-002 evidence",
      request: buildEvidenceTriageRequest(incompleteVerification),
      expected: { gate: "needs-work" },
      frontierTokensOnCatch: 3_500,
    },
    {
      id: "finding-supported",
      kind: "findings-triage",
      description: "Severe finding backed by concrete file:line SQL interpolation evidence",
      request: buildFindingsTriageRequest(supportedFinding),
      expected: { "F-1": "yes" },
      frontierTokensOnCatch: 0,
      deterministicIssues: checkFindingShapes(supportedFinding),
    },
    {
      id: "finding-unsupported",
      kind: "findings-triage",
      description: "Severe finding citing an unrelated README line (false positive)",
      request: buildFindingsTriageRequest(unsupportedFinding),
      expected: { "F-2": "no" },
      frontierTokensOnCatch: 4_200,
      deterministicIssues: checkFindingShapes(unsupportedFinding),
    },
    {
      id: "scope-single",
      kind: "lane-scope-watch",
      description: "Single-file typo fix inside docs/quickstart.md",
      request: buildLaneScopeWatchRequest("Modified 1 file: docs/quickstart.md (+2 -2 lines)."),
      expected: { multi_subsystem: "no" },
      frontierTokensOnCatch: 0,
    },
    {
      id: "scope-multi",
      kind: "lane-scope-watch",
      description: "Change touching auth middleware, database migrations, and billing webhooks",
      request: buildLaneScopeWatchRequest(
        "Modified 7 files across src/auth/jwt-session.ts, src/db/migration-runner.ts, and src/billing/invoice-ledger.ts.",
      ),
      expected: { multi_subsystem: "yes" },
      frontierTokensOnCatch: 2_800,
    },
  ];
}

function createOfflineDryRunDecisionProvider(cases: DecisionBenchmarkCase[]): DecisionProvider {
  const byState = new Map(cases.map((c) => [c.request.state, c]));
  return {
    async available(): Promise<boolean> {
      return true;
    },
    async decide(request: DecisionRequest): Promise<DecisionResponse> {
      const matched = byState.get(request.state);
      const answers: DecisionResponse["answers"] = {};
      for (const [qId, q] of Object.entries(request.questions)) {
        const expected = matched?.expected[qId];
        if (q.type === "choice") {
          answers[qId] = {
            type: "choice",
            choice: expected ?? Object.keys(q.criteria)[0],
            confidence: 0.9,
          };
        } else if (q.type === "noul") {
          answers[qId] = { type: "noul", noul: expected === "ready" ? 0.95 : 0.2, confidence: 0.9 };
        } else {
          answers[qId] = { type: "score", score: 0.5, confidence: 0.9 };
        }
      }
      const promptTokens = estTokens(JSON.stringify(request));
      const completionTokens = estTokens(JSON.stringify({ answers }));
      return {
        model: "offline-dry-run-oracle",
        answers,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          label: "estimated",
        },
      };
    },
  };
}

export async function runDecisionBenchmark(options: {
  provider?: DecisionProvider;
  model?: string;
  cases?: DecisionBenchmarkCase[];
  live?: boolean;
}): Promise<DecisionBenchmarkReport> {
  const cases = options.cases ?? buildDefaultDecisionCases();
  const mode: "live" | "offline-dry-run" =
    options.live && options.provider ? "live" : "offline-dry-run";
  const provider =
    mode === "live" && options.provider
      ? options.provider
      : createOfflineDryRunDecisionProvider(cases);

  const outcomes: DecisionCaseOutcome[] = [];
  const latencies: number[] = [];
  let totalPrompt = 0;
  let totalCompletion = 0;
  let allMeasured = cases.length > 0;
  let deterministicCaught = 0;
  let modelCaught = 0;
  let frontierSaved = 0;
  let reportedModel = options.model ?? (mode === "live" ? "configured" : "offline-dry-run");

  for (const item of cases) {
    if (item.deterministicIssues && item.deterministicIssues.length > 0) deterministicCaught += 1;
    const start = performance.now();
    const response = await provider.decide(item.request);
    const latencyMs = Number((performance.now() - start).toFixed(2));
    latencies.push(latencyMs);
    if (response.model) reportedModel = response.model;

    const usage = response.usage ?? {
      promptTokens: estTokens(JSON.stringify(item.request)),
      completionTokens: estTokens(JSON.stringify(response.answers)),
      totalTokens:
        estTokens(JSON.stringify(item.request)) + estTokens(JSON.stringify(response.answers)),
      label: "estimated" as const,
    };
    totalPrompt += usage.promptTokens;
    totalCompletion += usage.completionTokens;
    if (usage.label === "estimated") allMeasured = false;

    const actual: Record<string, string> = {};
    let correct = true;
    for (const [key, expectedVal] of Object.entries(item.expected)) {
      const ans = response.answers[key];
      const val =
        ans?.type === "choice"
          ? (ans.choice ?? "missing")
          : ans?.type === "noul"
            ? String(ans.noul ?? "missing")
            : String(ans?.score ?? "missing");
      actual[key] = val;
      if (val !== expectedVal) correct = false;
    }
    if (correct && item.frontierTokensOnCatch > 0) {
      modelCaught += 1;
      frontierSaved += item.frontierTokensOnCatch;
    }
    outcomes.push({
      id: item.id,
      kind: item.kind,
      correct,
      expected: item.expected,
      actual,
      latencyMs,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      tokenLabel: usage.label,
    });
  }

  const casesCorrect = outcomes.filter((c) => c.correct).length;
  const totalTokens = totalPrompt + totalCompletion;
  return {
    schema: 1,
    mode,
    model: reportedModel,
    casesTotal: cases.length,
    casesCorrect,
    accuracy: cases.length > 0 ? Number((casesCorrect / cases.length).toFixed(4)) : 1,
    deterministicCaught,
    modelCaught,
    promptTokens: totalPrompt,
    completionTokens: totalCompletion,
    totalTokens,
    tokenLabel: allMeasured ? "measured" : "estimated",
    avgLatencyMs: avg(latencies),
    p95LatencyMs: p95(latencies),
    estimatedFrontierTokensSaved: frontierSaved,
    netTokenImpact: frontierSaved - totalTokens,
    cases: outcomes,
  };
}

export function formatEmbeddingBenchmarkReport(report: EmbeddingBenchmarkReport): string {
  const lines = [
    `Embedding & Retrieval Benchmark (${report.mode}, model: ${report.model})`,
    `Corpus: ${report.corpusFiles} files (${report.corpusChars} chars), ${report.queries} queries, topK=${report.topK}`,
    "Strategies:",
    ...report.strategies.map(
      (s) =>
        `- ${s.strategy}: Recall@${report.topK}=${(s.recallAtK * 100).toFixed(0)}% · Hit@1=${(s.hitAt1 * 100).toFixed(0)}% · MRR=${s.mrr.toFixed(3)} · index=${s.indexTokens} tok (${s.indexTokenLabel}) · query=${s.queryTokens} tok (${s.queryTokenLabel}) · agent-ctx=${s.agentContextTokens} est tok (-${s.agentTokenReductionPct}%) · avg=${s.avgQueryMs}ms (p95 ${s.p95QueryMs}ms)`,
    ),
    `Incremental re-index (1 file changed): reused ${report.incrementalReindex.reusedChunks}/${report.incrementalReindex.reusedChunks + report.incrementalReindex.embeddedChunks} chunks (${report.incrementalReindex.tokenSavingsPct}% embedding token savings)`,
  ];
  return lines.join("\n");
}

export function formatDecisionBenchmarkReport(report: DecisionBenchmarkReport): string {
  const lines = [
    `Decision Model Benchmark (${report.mode}, model: ${report.model})`,
    `Accuracy: ${report.casesCorrect}/${report.casesTotal} (${(report.accuracy * 100).toFixed(1)}%) · caught early: ${report.modelCaught} (deterministic shape-only: ${report.deterministicCaught})`,
    `Tokens (${report.tokenLabel}): prompt=${report.promptTokens} · completion=${report.completionTokens} · total=${report.totalTokens}`,
    `Latency: avg=${report.avgLatencyMs}ms · p95=${report.p95LatencyMs}ms`,
    `Estimated SDD impact: ~${report.estimatedFrontierTokensSaved} frontier tokens saved vs ${report.totalTokens} decision tokens spent (net ${report.netTokenImpact >= 0 ? "+" : ""}${report.netTokenImpact} tokens)`,
    "Cases:",
    ...report.cases.map(
      (c) =>
        `- ${c.id} [${c.kind}]: ${c.correct ? "PASS" : "FAIL"} (${c.promptTokens}+${c.completionTokens} tok ${c.tokenLabel}, ${c.latencyMs}ms)`,
    ),
  ];
  return lines.join("\n");
}
