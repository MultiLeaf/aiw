import { join } from "node:path";
import { debugLog } from "../core/debug.js";
import {
  buildSemanticRerankRequest,
  createOllamaDecisionProvider,
  loadDecisionConfig,
} from "../models/decision.js";
import { scanProject } from "../intelligence/scanner.js";
import {
  buildSemanticIndex,
  createOllamaEmbeddingProvider,
  DEFAULT_SEMANTIC_CONFIG,
  inspectSemanticIndexFreshness,
  loadSemanticConfig,
  parseSemanticIndex,
  querySemanticIndex,
  rerankSemanticMatches,
  SEMANTIC_INDEX_PATH,
  serializeSemanticIndex,
  type EmbeddingProvider,
  type RerankedMatch,
  type SemanticConfig,
  type SemanticIndex,
  type SemanticIndexBuildStats,
  type SemanticQueryArgs,
  type SemanticQueryMode,
} from "../models/semantic.js";
import {
  buildLexicalChunksFromFiles,
  filterBySearchPath,
  queryHybridSemanticIndex,
  queryLexicalChunks,
  type HybridSemanticMatch,
  type SearchFilterOptions,
} from "../models/semantic-search.js";
import type { SemanticIndexCache } from "../mcp/cache.js";
import type { CommandContext } from "./types.js";

export function readIndexableFile(
  fs: CommandContext["fs"],
  root: string,
  file: string,
): string | undefined {
  const absolute = join(root, file);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      fs.readBytes?.(absolute) ?? Buffer.from(fs.read(absolute), "utf8"),
    );
  } catch {
    return undefined;
  }
}

export async function buildAndSaveSemanticIndex(
  ctx: CommandContext,
  semanticConfig: SemanticConfig,
  provider: EmbeddingProvider,
  full: boolean,
): Promise<{ index: SemanticIndex; stats?: SemanticIndexBuildStats }> {
  const { root, aiw, fs, services } = ctx;
  const indexPath = join(aiw, SEMANTIC_INDEX_PATH);
  let existingIndex: SemanticIndex | undefined;
  if (!full && fs.exists(indexPath)) {
    try {
      existingIndex = parseSemanticIndex(fs.read(indexPath));
    } catch (error) {
      debugLog("models", "existing semantic index unreadable; rebuilding from scratch", error);
    }
  }
  let stats: SemanticIndexBuildStats | undefined;
  const scanFiles = await (services.scanner?.scan(root) ?? scanProject(root));
  const index = await buildSemanticIndex(
    scanFiles.files,
    async (file) => readIndexableFile(fs, root, file),
    provider,
    semanticConfig,
    {
      existingIndex,
      onStats: (recorded) => {
        stats = recorded;
      },
    },
  );
  fs.mkdir(join(aiw, "semantic"));
  fs.write(indexPath, serializeSemanticIndex(index));
  return { index, stats };
}

export interface SemanticQueryExecutionResult {
  query: string;
  mode: SemanticQueryMode;
  degraded: boolean;
  advisories: string[];
  matches: (RerankedMatch & { vectorScore?: number; lexicalScore?: number })[];
  error?: string;
}

export async function executeSemanticQuery(
  ctx: CommandContext,
  parsed: SemanticQueryArgs,
  options: {
    allowLexicalFallbackWhenDisabled?: boolean;
    autoRefreshIfStale?: boolean;
    indexCache?: SemanticIndexCache;
  } = {},
): Promise<SemanticQueryExecutionResult> {
  const { root, aiw, fs, services } = ctx;
  const config = loadSemanticConfig(fs, aiw);
  const effectiveConfig: SemanticConfig = {
    ...(config ?? DEFAULT_SEMANTIC_CONFIG),
    ...(parsed.topK !== undefined ? { topK: parsed.topK } : {}),
  };
  const indexPath = join(aiw, SEMANTIC_INDEX_PATH);
  const hadExistingIndex = fs.exists(indexPath);
  const advisories: string[] = [];
  const filters: SearchFilterOptions = {
    ...(parsed.pathFilter ? { pathFilter: parsed.pathFilter } : {}),
    ...(parsed.excludeTests ? { excludeTests: true } : {}),
  };
  const loadCachedIndex = (): SemanticIndex =>
    options.indexCache
      ? options.indexCache.getIndex(indexPath, () => fs.read(indexPath))
      : parseSemanticIndex(fs.read(indexPath));

  const runLexicalFallback = async (degraded: boolean): Promise<SemanticQueryExecutionResult> => {
    const scanFiles = await (services.scanner?.scan(root) ?? scanProject(root));
    let chunks = await buildLexicalChunksFromFiles(
      scanFiles.files,
      async (file) => readIndexableFile(fs, root, file),
      effectiveConfig,
      filters,
    );
    if (chunks.length === 0 && hadExistingIndex) {
      chunks = filterBySearchPath(loadCachedIndex().chunks, filters);
    }
    const lexicalMatches = queryLexicalChunks(chunks, parsed.text, effectiveConfig.topK);
    return {
      query: parsed.text,
      mode: "lexical",
      degraded,
      advisories,
      matches: lexicalMatches,
    };
  };

  if (parsed.mode === "lexical") return runLexicalFallback(false);

  if (!config?.enabled) {
    if (options.allowLexicalFallbackWhenDisabled) {
      advisories.push("Advisory: semantic mapping is disabled; returning lexical BM25 matches.");
      return runLexicalFallback(true);
    }
    return {
      query: parsed.text,
      mode: parsed.mode,
      degraded: false,
      advisories,
      matches: [],
      error:
        "Semantic mapping is disabled. Set semantic.enabled=true in .aiw/settings.yml (or pass `--mode=lexical`).",
    };
  }

  const shouldBuildMissingIndex =
    !hadExistingIndex && (parsed.refresh || options.autoRefreshIfStale);
  if (!hadExistingIndex && !shouldBuildMissingIndex) {
    if (options.allowLexicalFallbackWhenDisabled) {
      advisories.push(
        "Advisory: semantic index is missing; returning lexical BM25 fallback matches (pass refresh=true or run `aiw semantic index` to build vectors).",
      );
      return runLexicalFallback(true);
    }
    return {
      query: parsed.text,
      mode: parsed.mode,
      degraded: false,
      advisories,
      matches: [],
      error:
        "Semantic index is missing. Run `aiw scan` or `aiw semantic index` first (or pass `--refresh` or `--mode=lexical`).",
    };
  }

  const provider = services.embeddingProvider ?? createOllamaEmbeddingProvider(effectiveConfig);
  if (!(await provider.available())) {
    if (parsed.mode === "hybrid") {
      advisories.push(
        `Advisory: semantic model ${effectiveConfig.model} is not available at ${effectiveConfig.baseUrl}; returning lexical BM25 fallback matches.`,
      );
      return runLexicalFallback(true);
    }
    return {
      query: parsed.text,
      mode: parsed.mode,
      degraded: false,
      advisories,
      matches: [],
      error: `Semantic model ${effectiveConfig.model} is not available at ${effectiveConfig.baseUrl}.`,
    };
  }

  let index: SemanticIndex;
  if (parsed.refresh || !hadExistingIndex) {
    const refreshed = await buildAndSaveSemanticIndex(ctx, effectiveConfig, provider, false);
    index = refreshed.index;
    options.indexCache?.setIndex(indexPath, index);
    const embedded = refreshed.stats?.embeddedChunks ?? index.chunks.length;
    const reused = refreshed.stats?.reusedChunks ?? 0;
    if (!hadExistingIndex || embedded > 0) {
      advisories.push(
        `${parsed.refresh ? "Index refreshed" : "Index auto-refreshed"}: ${embedded} embedded, ${reused} reused.`,
      );
    }
  } else {
    index = loadCachedIndex();
    try {
      const scanFiles = await (services.scanner?.scan(root) ?? scanProject(root));
      const freshness = await inspectSemanticIndexFreshness(
        index,
        scanFiles.files,
        async (file) => readIndexableFile(fs, root, file),
        effectiveConfig,
      );
      if (options.autoRefreshIfStale && (!freshness.incremental || freshness.totalStale > 0)) {
        try {
          const refreshed = await buildAndSaveSemanticIndex(ctx, effectiveConfig, provider, false);
          index = refreshed.index;
          options.indexCache?.setIndex(indexPath, index);
          const embedded = refreshed.stats?.embeddedChunks ?? index.chunks.length;
          const reused = refreshed.stats?.reusedChunks ?? 0;
          advisories.push(`Index auto-refreshed: ${embedded} embedded, ${reused} reused.`);
        } catch (refreshError) {
          debugLog("models", "lazy semantic auto-refresh failed; using cached index", refreshError);
          advisories.push(
            `Advisory: automatic index refresh failed (${refreshError instanceof Error ? refreshError.message : String(refreshError)}); querying cached index.`,
          );
        }
      } else if (!freshness.incremental) {
        advisories.push(
          "Advisory: semantic index predates incremental hashing; pass --refresh or run `aiw semantic index` to upgrade.",
        );
      } else if (freshness.totalStale > 0) {
        advisories.push(
          `Advisory: ${freshness.totalStale} file(s) changed since last index; pass --refresh or run \`aiw semantic index\` to update.`,
        );
      }
    } catch (error) {
      debugLog("models", "semantic freshness inspection skipped during query", error);
    }
  }

  const filteredIndex: SemanticIndex =
    filters.pathFilter || filters.excludeTests
      ? { ...index, chunks: filterBySearchPath(index.chunks, filters) }
      : index;

  const queryProvider = options.indexCache
    ? options.indexCache.wrapEmbeddingProvider(effectiveConfig.model, provider)
    : provider;

  const rawMatches: (HybridSemanticMatch | RerankedMatch)[] =
    parsed.mode === "vector"
      ? (await querySemanticIndex(filteredIndex, parsed.text, queryProvider, effectiveConfig)).map(
          (m) => ({
            ...m,
            vectorScore: m.score,
            matchMode: "vector" as const,
          }),
        )
      : await queryHybridSemanticIndex(filteredIndex, parsed.text, queryProvider, effectiveConfig);

  let ranked: (RerankedMatch & { vectorScore?: number; lexicalScore?: number })[] = rawMatches.map(
    (match) => ({ ...match }),
  );
  if (parsed.rerank) {
    const decisionConfig = loadDecisionConfig(fs, aiw);
    if (!decisionConfig?.enabled) {
      advisories.push(
        "Advisory: decision model is disabled; returning cosine-similarity order without rerank.",
      );
    } else {
      const decisionProvider =
        services.decisionProvider ?? createOllamaDecisionProvider(decisionConfig);
      try {
        if (!(await decisionProvider.available())) {
          advisories.push(
            `Advisory: decision model ${decisionConfig.model} is not available at ${decisionConfig.baseUrl}; returning cosine-similarity order without rerank.`,
          );
        } else {
          const outcome = await rerankSemanticMatches(
            rawMatches,
            parsed.text,
            async (query, candidates) => {
              const response = await decisionProvider.decide(
                buildSemanticRerankRequest(query, candidates),
              );
              const scores: Record<string, number | undefined> = {};
              for (const [id, answer] of Object.entries(response.answers))
                scores[id] = typeof answer.score === "number" ? answer.score : undefined;
              return scores;
            },
          );
          const metaByKey = new Map(
            rawMatches.map((m) => [
              `${m.file}\u0000${m.excerpt}`,
              {
                vectorScore: "vectorScore" in m ? m.vectorScore : undefined,
                lexicalScore: "lexicalScore" in m ? m.lexicalScore : undefined,
              },
            ]),
          );
          ranked = outcome.matches.map((match) => {
            const meta = metaByKey.get(`${match.file}\u0000${match.excerpt}`);
            return {
              ...match,
              ...(meta?.vectorScore !== undefined ? { vectorScore: meta.vectorScore } : {}),
              ...(meta?.lexicalScore !== undefined ? { lexicalScore: meta.lexicalScore } : {}),
            };
          });
          advisories.push(
            `rerank influence: ${outcome.changedPositions}/${outcome.matches.length} positions reordered (advisory; cosine recall unchanged)`,
          );
        }
      } catch (error) {
        debugLog("models", "semantic rerank degraded to cosine order", error);
        advisories.push(
          `Advisory: decision rerank failed (${error instanceof Error ? error.message : String(error)}); returning cosine-similarity order.`,
        );
      }
    }
  }
  return {
    query: parsed.text,
    mode: parsed.mode,
    degraded: false,
    advisories,
    matches: ranked,
  };
}
