import {
  chunkTextWithLines,
  cosineSimilarity,
  isDocPathFilter,
  normalizeVectorFloat32,
  shouldExcludeSemanticFile,
  type EmbeddingProvider,
  type SemanticConfig,
  type SemanticIndex,
  type SemanticIndexChunk,
  type SemanticMatch,
} from "./semantic.js";

export type HybridSearchMode = "hybrid" | "vector" | "lexical";

export interface HybridSemanticMatch extends SemanticMatch {
  vectorScore?: number;
  lexicalScore?: number;
  matchMode: HybridSearchMode;
}

export interface SearchFilterOptions {
  pathFilter?: string;
  excludeTests?: boolean;
}

const BM25_K1 = 1.5;
const BM25_B = 0.75;
const RRF_K = 60;
const TEST_FILE_FILTER_PATTERN =
  /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec|node-test)\.[a-z0-9]+$/i;

function escapeRegex(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

function compilePathFilter(pattern: string): (file: string) => boolean {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized.includes("*")) {
    const prefix = normalized.endsWith("/") ? normalized : normalized;
    return (file) => {
      const candidate = file.replaceAll("\\", "/");
      return (
        candidate === prefix ||
        candidate.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`) ||
        candidate.startsWith(prefix)
      );
    };
  }
  const regexSource = normalized
    .split("**")
    .map((segment) => segment.split("*").map(escapeRegex).join("[^/]*"))
    .join(".*");
  const regex = new RegExp(`^${regexSource}$`);
  return (file) => regex.test(file.replaceAll("\\", "/"));
}

/** Filter chunks or files by optional path prefix/glob and `--exclude-tests`. */
export function filterBySearchPath<T extends { file: string }>(
  items: readonly T[],
  options: SearchFilterOptions = {},
): T[] {
  const matchPath = options.pathFilter ? compilePathFilter(options.pathFilter) : undefined;
  return items.filter((item) => {
    if (options.excludeTests && TEST_FILE_FILTER_PATTERN.test(item.file)) return false;
    if (matchPath && !matchPath(item.file)) return false;
    return true;
  });
}

export function filterFilesBySearchPath(
  files: readonly string[],
  options: SearchFilterOptions = {},
): string[] {
  const matchPath = options.pathFilter ? compilePathFilter(options.pathFilter) : undefined;
  return files.filter((file) => {
    if (options.excludeTests && TEST_FILE_FILTER_PATTERN.test(file)) return false;
    if (matchPath && !matchPath(file)) return false;
    return true;
  });
}

/**
 * Tokenize code and prose for lexical BM25 retrieval:
 * splits camelCase/PascalCase, snake_case, kebab-case, and punctuation while
 * also retaining compound lowercased identifiers so exact symbol queries boost cleanly.
 */
export function tokenizeSearchText(text: string): string[] {
  const tokens: string[] = [];
  const rawMatches = text.match(/[A-Za-z0-9_]+/g);
  if (!rawMatches) return tokens;
  for (const raw of rawMatches) {
    const lower = raw.toLowerCase();
    if (lower.length >= 2) tokens.push(lower);
    const split = raw
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[_\s]+/);
    if (split.length > 1) {
      for (const part of split) {
        const normalized = part.toLowerCase();
        if (normalized.length >= 2 && normalized !== lower) tokens.push(normalized);
      }
    }
  }
  return tokens;
}

function makeExcerpt(text: string): string {
  return text.split("\n").slice(0, 3).join("\n").slice(0, 200);
}

/**
 * Offline BM25 lexical ranking over indexed (or on-the-fly) text chunks.
 * Boosts file-path matches (2x) and exact case-insensitive substring matches.
 */
export function queryLexicalChunks(
  chunks: readonly Pick<SemanticIndexChunk, "file" | "text" | "startLine" | "endLine">[],
  query: string,
  topK: number,
  filters: SearchFilterOptions = {},
): HybridSemanticMatch[] {
  const trimmed = query.trim();
  const filtered =
    filters.pathFilter || filters.excludeTests ? filterBySearchPath(chunks, filters) : chunks;
  if (!trimmed || filtered.length === 0 || topK <= 0) return [];
  const queryTerms = [...new Set(tokenizeSearchText(trimmed))];
  const lowerQuery = trimmed.toLowerCase();
  if (queryTerms.length === 0) return [];

  const docTermFreqs: Map<string, number>[] = [];
  const docLengths: number[] = [];
  const docFreq = new Map<string, number>();

  for (const chunk of filtered) {
    const tf = new Map<string, number>();
    const pathTokens = tokenizeSearchText(chunk.file);
    const bodyTokens = tokenizeSearchText(chunk.text);
    for (const token of pathTokens) tf.set(token, (tf.get(token) ?? 0) + 2);
    for (const token of bodyTokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    const docLen = pathTokens.length * 2 + bodyTokens.length;
    docTermFreqs.push(tf);
    docLengths.push(docLen);
    for (const term of tf.keys()) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
  }

  const totalDocs = filtered.length;
  const avgDocLen = docLengths.reduce((sum, len) => sum + len, 0) / Math.max(1, totalDocs);

  const scored: HybridSemanticMatch[] = [];
  for (let index = 0; index < filtered.length; index += 1) {
    const chunk = filtered[index];
    const tf = docTermFreqs[index];
    const docLen = docLengths[index];
    let score = 0;
    for (const term of queryTerms) {
      const freq = tf.get(term) ?? 0;
      if (freq === 0) continue;
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      const denom = freq + BM25_K1 * (1 - BM25_B + (BM25_B * docLen) / Math.max(1, avgDocLen));
      score += idf * ((freq * (BM25_K1 + 1)) / denom);
    }
    const exactInFile = chunk.file.toLowerCase().includes(lowerQuery);
    const exactInText = chunk.text.toLowerCase().includes(lowerQuery);
    if (exactInFile) score += 2.5;
    if (exactInText) score += 1.5;
    if (score > 0) {
      scored.push({
        file: chunk.file,
        ...(chunk.startLine !== undefined ? { startLine: chunk.startLine } : {}),
        ...(chunk.endLine !== undefined ? { endLine: chunk.endLine } : {}),
        score,
        lexicalScore: score,
        excerpt: makeExcerpt(chunk.text),
        matchMode: "lexical",
      });
    }
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, topK);
}

/**
 * Hybrid retrieval combining embedding cosine similarity and BM25 lexical scoring
 * via Reciprocal Rank Fusion (RRF, k = 60).
 */
export async function queryHybridSemanticIndex(
  index: SemanticIndex,
  query: string,
  provider: EmbeddingProvider,
  config: SemanticConfig,
  filters: SearchFilterOptions = {},
): Promise<HybridSemanticMatch[]> {
  if (index.model !== config.model)
    throw new Error(
      `Semantic index was built with ${index.model} but the active semantic model is ${config.model}`,
    );
  const candidateChunks =
    filters.pathFilter || filters.excludeTests
      ? filterBySearchPath(index.chunks, filters)
      : index.chunks;
  if (candidateChunks.length === 0) return [];

  const [rawVector] = await provider.embed([query]);
  const useFastDot = index.schema === 2;
  const queryVec = useFastDot ? normalizeVectorFloat32(rawVector) : rawVector;
  const poolSize = Math.max(config.topK * 4, 24);

  const vectorRanked = candidateChunks
    .map((chunk, chunkIndex) => {
      let vectorScore = 0;
      if (useFastDot) {
        for (let i = 0; i < queryVec.length && i < chunk.vector.length; i += 1) {
          vectorScore += queryVec[i] * chunk.vector[i];
        }
      } else {
        vectorScore = cosineSimilarity(queryVec, chunk.vector);
      }
      return { chunkIndex, chunk, vectorScore };
    })
    .sort((a, b) => b.vectorScore - a.vectorScore)
    .slice(0, poolSize);

  const lexicalMatches = queryLexicalChunks(candidateChunks, query, poolSize);
  const lexicalRankByKey = new Map<string, { rank: number; score: number }>();
  lexicalMatches.forEach((match, idx) => {
    const key = `${match.file}\u0000${match.startLine ?? ""}\u0000${match.excerpt}`;
    if (!lexicalRankByKey.has(key))
      lexicalRankByKey.set(key, { rank: idx + 1, score: match.score });
  });

  const fused = new Map<
    string,
    {
      file: string;
      startLine?: number;
      endLine?: number;
      excerpt: string;
      rrfScore: number;
      vectorScore?: number;
      lexicalScore?: number;
    }
  >();

  vectorRanked.forEach((entry, idx) => {
    const excerpt = makeExcerpt(entry.chunk.text);
    const key = `${entry.chunk.file}\u0000${entry.chunk.startLine ?? ""}\u0000${excerpt}`;
    const lexical = lexicalRankByKey.get(key);
    const rrfScore = 1 / (RRF_K + idx + 1) + (lexical ? 1 / (RRF_K + lexical.rank) : 0);
    const prior = fused.get(key);
    if (!prior || rrfScore > prior.rrfScore) {
      fused.set(key, {
        file: entry.chunk.file,
        startLine: entry.chunk.startLine,
        endLine: entry.chunk.endLine,
        excerpt,
        rrfScore,
        vectorScore: entry.vectorScore,
        lexicalScore: lexical?.score,
      });
    }
  });

  lexicalMatches.forEach((match, idx) => {
    const key = `${match.file}\u0000${match.startLine ?? ""}\u0000${match.excerpt}`;
    if (fused.has(key)) return;
    fused.set(key, {
      file: match.file,
      startLine: match.startLine,
      endLine: match.endLine,
      excerpt: match.excerpt,
      rrfScore: 1 / (RRF_K + idx + 1),
      lexicalScore: match.score,
    });
  });

  return [...fused.values()]
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, config.topK)
    .map((entry) => ({
      file: entry.file,
      ...(entry.startLine !== undefined ? { startLine: entry.startLine } : {}),
      ...(entry.endLine !== undefined ? { endLine: entry.endLine } : {}),
      score: entry.rrfScore,
      ...(entry.vectorScore !== undefined ? { vectorScore: entry.vectorScore } : {}),
      ...(entry.lexicalScore !== undefined ? { lexicalScore: entry.lexicalScore } : {}),
      excerpt: entry.excerpt,
      matchMode: "hybrid",
    }));
}

/** Build line-aware un-embedded text chunks from repository files for offline lexical fallback. */
export async function buildLexicalChunksFromFiles(
  files: string[],
  readContent: (file: string) => Promise<string | undefined>,
  config: Pick<SemanticConfig, "chunkChars" | "excludeLockfiles" | "includeDocs">,
  filters: SearchFilterOptions = {},
): Promise<Pick<SemanticIndexChunk, "file" | "text" | "startLine" | "endLine">[]> {
  const candidateFiles =
    filters.pathFilter || filters.excludeTests ? filterFilesBySearchPath(files, filters) : files;
  const effectiveConfig =
    filters.pathFilter && isDocPathFilter(filters.pathFilter)
      ? { ...config, includeDocs: true }
      : config;
  const result: Pick<SemanticIndexChunk, "file" | "text" | "startLine" | "endLine">[] = [];
  for (const file of candidateFiles) {
    if (shouldExcludeSemanticFile(file, effectiveConfig)) continue;
    const content = await readContent(file);
    if (content === undefined) continue;
    for (const chunk of chunkTextWithLines(content, config.chunkChars)) {
      result.push({
        file,
        text: chunk.text,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
      });
    }
  }
  return result;
}
